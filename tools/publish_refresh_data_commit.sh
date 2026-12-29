#!/usr/bin/env bash
# Replay a generated data commit onto the current base when that base has
# moved. Generated paths keep the bytes from the data commit. This script
# does not push.
#
# A clean ancestor check is enough when the base has not moved. When the
# base has moved, the data commit's own file changes are applied onto the
# new base tree and committed there. A file the base also changed is merged
# three ways from the commit the data was built on, so a generated receipt
# keeps both the entries the refresh rebuilt and those a merge to the base
# changed meanwhile; the pull request checks rebuild it and compare. Where the
# two changed the same lines the file is taken whole from the data commit,
# because it is a rebuilt artifact rather than hand-merged source. The replay stops after REFRESH_PUBLISH_MAX_ATTEMPTS
# (default 2) and writes .artifacts/refresh-publish-receipt.json either way.
set -euo pipefail

base_branch="${1:?a base branch is required}"
max_attempts="${REFRESH_PUBLISH_MAX_ATTEMPTS:-2}"
receipt_path="${REFRESH_PUBLISH_RECEIPT:-.artifacts/refresh-publish-receipt.json}"

if ! [[ "$max_attempts" =~ ^[1-9][0-9]*$ ]]; then
  echo "REFRESH_PUBLISH_MAX_ATTEMPTS must be a positive integer." >&2
  exit 2
fi

refresh_commit="$(git rev-parse --verify --end-of-options "HEAD^{commit}")"
content_commit="$refresh_commit"
commit_message="$(git log -1 --format=%B "$refresh_commit")"
base_before=""
base_after=""
outcome="refused"
regenerations=0
overlay_list="$(mktemp)"
merged_list="$(mktemp)"
whole_list="$(mktemp)"
merge_dir="$(mktemp -d)"
merge_json="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/merge_refresh_json.mjs"
node="${NODE:-node}"
index_tmp=""

cleanup() {
  rm -f "$overlay_list" "$merged_list" "$whole_list"
  rm -rf "$merge_dir"
  if [ -n "$index_tmp" ]; then
    rm -f "$index_tmp"
  fi
}
trap cleanup EXIT

fetch_base() {
  # The refspec is the last argument so a publication test can observe this
  # fetch specifically. --refmap= leaves the remote-tracking branch alone.
  git fetch --quiet --no-tags --refmap= origin "refs/heads/$base_branch"
  git rev-parse --verify --end-of-options "FETCH_HEAD^{commit}"
}

# Prints the blob to publish for a path the data commit modified: its own when
# the base left the path as the data was built on, and otherwise a three-way
# merge from the commit the data was built on. A text file merges by line; a
# JSON file that does not, often because it is one line, merges by value with
# tools/merge_refresh_json.mjs. When neither merges, the data commit's own
# bytes are published.
merge_with_base() {
  local content="$1" base="$2" path="$3" theirs="$4" ancestor ours
  ancestor="$(git rev-parse --verify --quiet --end-of-options "${content}^:${path}" || true)"
  ours="$(git rev-parse --verify --quiet --end-of-options "${base}:${path}" || true)"
  if [ -z "$ancestor" ] || [ -z "$ours" ] || [ "$ours" = "$ancestor" ] || [ "$ours" = "$theirs" ]; then
    printf '%s\n' "$theirs"
    return
  fi
  git cat-file blob "$ancestor" > "$merge_dir/ancestor"
  git cat-file blob "$ours" > "$merge_dir/base"
  git cat-file blob "$theirs" > "$merge_dir/data"
  rm -f "$merge_dir/merged"
  if git merge-file --quiet -p "$merge_dir/base" "$merge_dir/ancestor" "$merge_dir/data" \
      > "$merge_dir/merged" 2>/dev/null \
    && { [ "${path%.json}" = "$path" ] || "$node" -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$merge_dir/merged" 2>/dev/null; }; then
    :
  elif [ "${path%.json}" != "$path" ] \
    && "$node" "$merge_json" "$merge_dir/base" "$merge_dir/ancestor" "$merge_dir/data" "$merge_dir/merged" 2>/dev/null; then
    :
  else
    printf '%s\n' "$path" >> "$whole_list"
    printf '%s\n' "$theirs"
    return
  fi
  printf '%s\n' "$path" >> "$merged_list"
  git hash-object -w --no-filters -- "$merge_dir/merged"
}

replay_onto() {
  local content="$1"
  local base="$2"
  local index tree new mode blob line status path
  index="$(mktemp)"
  rm -f "$index"
  index_tmp="$index"
  GIT_INDEX_FILE="$index" git read-tree "$base"
  while IFS=$'\t' read -r status path; do
    [ -n "${path:-}" ] || continue
    case "${status:0:1}" in
      D)
        GIT_INDEX_FILE="$index" git update-index --force-remove -- "$path"
        ;;
      *)
        line="$(git ls-tree -r "$content" -- "$path")"
        if [ -z "$line" ]; then
          echo "refresh replay cannot read $path from $content" >&2
          exit 1
        fi
        mode="${line%% *}"
        blob="$(git rev-parse --verify --end-of-options "${content}:${path}")"
        if [ "${status:0:1}" = M ]; then
          blob="$(merge_with_base "$content" "$base" "$path" "$blob")"
        fi
        GIT_INDEX_FILE="$index" git update-index --add --cacheinfo "$mode" "$blob" "$path"
        ;;
    esac
  done < <(git diff-tree --no-commit-id --name-status -r "${content}^" "$content")
  tree="$(GIT_INDEX_FILE="$index" git write-tree)"
  rm -f "$index"
  index_tmp=""
  new="$(git commit-tree "$tree" -p "$base" -m "$commit_message")"
  git diff-tree --no-commit-id --name-only -r "${content}^" "$content" >> "$overlay_list"
  git reset --hard --quiet "$new"
  content_commit="$new"
}

while [ "$regenerations" -le "$max_attempts" ]; do
  base_sha="$(fetch_base)"
  if [ -z "$base_before" ]; then
    base_before="$base_sha"
  fi
  base_after="$base_sha"
  needs_replay=1
  if git merge-base --is-ancestor "$base_sha" "$content_commit"; then
    confirmed="$(fetch_base)"
    base_after="$confirmed"
    if [ "$confirmed" = "$base_sha" ] || git merge-base --is-ancestor "$confirmed" "$content_commit"; then
      needs_replay=0
    else
      base_sha="$confirmed"
    fi
  fi
  if [ "$needs_replay" -eq 0 ]; then
    if [ "$regenerations" -eq 0 ]; then
      outcome="already_based"
      echo "Refresh publication is based on ${base_branch} at ${base_after}."
    else
      outcome="regenerated_onto_base"
    fi
    break
  fi
  if [ "$regenerations" -ge "$max_attempts" ]; then
    outcome="refused"
    echo "Refresh publication could not land on ${base_branch} at ${base_sha} after ${max_attempts} attempts."
    break
  fi
  next_attempt=$((regenerations + 1))
  echo "Refresh publication regenerated the data commit onto ${base_branch} at ${base_sha} (attempt ${next_attempt} of ${max_attempts})."
  replay_onto "$content_commit" "$base_sha"
  regenerations="$next_attempt"
done

published_commit="$(git rev-parse --verify --end-of-options HEAD^{commit})"
mkdir -p "$(dirname "$receipt_path")"
python3 - "$receipt_path" "$outcome" "$regenerations" "$max_attempts" "$refresh_commit" "$published_commit" "$base_before" "$base_after" "$base_branch" "$overlay_list" "$merged_list" "$whole_list" <<'PY'
import json
import sys

(path, outcome, attempts, max_attempts, refresh, published, before, after, branch, overlay, merged, whole) = sys.argv[1:]


def read_paths(listing):
    names = []
    with open(listing, encoding="utf-8") as handle:
        for line in handle:
            name = line.strip()
            if name and name not in names:
                names.append(name)
    return names


paths = read_paths(overlay)
document = {
    "schema": "cityscroll.refresh_publish_receipt.v1",
    "outcome": outcome,
    "attempts": int(attempts),
    "max_attempts": int(max_attempts),
    "base_branch": branch,
    "refresh_commit": refresh,
    "published_commit": published,
    "base_before": before,
    "base_after": after,
    "overlay_paths": paths,
    "merged_paths": read_paths(merged),
    "taken_whole_paths": read_paths(whole),
}
with open(path, "w", encoding="utf-8") as handle:
    json.dump(document, handle, indent=2)
    handle.write("\n")
PY

if [ "$outcome" = "refused" ]; then
  exit 1
fi
