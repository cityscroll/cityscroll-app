#!/usr/bin/env bash
# Choose CI for one connected-history automation commit.
#
# Opening the pull request already starts ci.yml on pull_request. Dispatching
# ci.yml again repeats the unit families and the shared browser site artifact.
# This script reuses that pull_request run only when it is for this repository
# and this exact commit, and the merge tree equals the head tree. A failed run
# is a real result: it is not treated as a missing run, and it does not cause
# a second full dispatch.
#
# The pull_request event does not run the manual functional suite. Retained
# browser journeys also stay outside the reused set: on 2026-12-12 the
# workflow_dispatch run of 2839754be5053251e4ee2b183fb1003b40c0c806 failed the
# Land timeline stage expectation while the pull_request run of that same tree
# passed. The caller keeps both of those checks when this script prints
# ci_mode=reuse. When no reusable run starts, the merge tree differs, the pull
# request is from another repository, or the head moved, this script dispatches
# a full ci.yml run for the generated commit.
#
# Bounded wait (the run appearing, not finishing):
#   ENSURE_CI_MAX_ATTEMPTS   default 6
#   ENSURE_CI_POLL_SECONDS   default 10
# Offline tests may supply ENSURE_CI_HEAD_TREE and ENSURE_CI_MERGE_TREE together.
set -euo pipefail

pr_number="${1:-}"
expected_head="${2:-}"
repo="${GITHUB_REPOSITORY:-cityscroll/cityscroll-app}"
max_attempts="${ENSURE_CI_MAX_ATTEMPTS:-6}"
poll_seconds="${ENSURE_CI_POLL_SECONDS:-10}"

if ! [[ "$pr_number" =~ ^[0-9]+$ ]]; then
  echo "A numeric pull request number is required." >&2
  exit 2
fi
if ! [[ "$expected_head" =~ ^[0-9a-fA-F]{40}$ ]]; then
  echo "A full generated head SHA is required." >&2
  exit 2
fi
if ! [[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo "GITHUB_REPOSITORY must be owner/name." >&2
  exit 2
fi
if ! [[ "$max_attempts" =~ ^[1-9][0-9]*$ ]]; then
  echo "ENSURE_CI_MAX_ATTEMPTS must be a positive integer." >&2
  exit 2
fi
if ! [[ "$poll_seconds" =~ ^[0-9]+$ ]]; then
  echo "ENSURE_CI_POLL_SECONDS must be a non-negative integer." >&2
  exit 2
fi

repo_owner="${repo%%/*}"

write_mode() {
  local mode="$1"
  echo "ci_mode=${mode}"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "ci_mode=${mode}" >> "$GITHUB_OUTPUT"
  fi
}

dispatch_full() {
  local reason="$1"
  write_mode full
  echo "$reason" >&2
  gh workflow run ci.yml --repo "$repo" --ref "$expected_head"
  exit 0
}

reuse_run() {
  local id="$1"
  local detail="$2"
  write_mode reuse
  echo "Reusing pull_request CI run ${id} for ${expected_head} in ${repo} (${detail}). Not dispatching a second full ci.yml."
  case "$detail" in
    failure|timed_out|startup_failure)
      echo "Pull request CI run ${id} concluded ${detail}; it is not missing." >&2
      ;;
  esac
  exit 0
}

read_pr() {
  gh pr view "$pr_number" --repo "$repo" \
    --json headRefOid,isCrossRepository,headRepositoryOwner,state \
    --jq '[.headRefOid, (.isCrossRepository|tostring), .headRepositoryOwner.login, .state] | @tsv'
}

read_trees() {
  if [ -n "${ENSURE_CI_HEAD_TREE:-}${ENSURE_CI_MERGE_TREE:-}" ]; then
    if [ -z "${ENSURE_CI_HEAD_TREE:-}" ] || [ -z "${ENSURE_CI_MERGE_TREE:-}" ]; then
      echo "ENSURE_CI_HEAD_TREE and ENSURE_CI_MERGE_TREE must be set together." >&2
      exit 2
    fi
    head_tree="$ENSURE_CI_HEAD_TREE"
    merge_tree="$ENSURE_CI_MERGE_TREE"
    return 0
  fi
  git fetch --depth=1 origin "$expected_head"
  head_tree="$(git rev-parse "FETCH_HEAD^{tree}")"
  if ! git fetch --depth=1 origin "refs/pull/${pr_number}/merge"; then
    echo "Pull request #${pr_number} merge ref is not available yet." >&2
    return 1
  fi
  merge_tree="$(git rev-parse "FETCH_HEAD^{tree}")"
}

# Prints "id<TAB>detail" for the newest reusable pull_request run, or nothing.
# Cancelled and skipped runs are not coverage. A run whose head repository is
# not this one is not coverage, even when the branch name matches.
qualifying_run() {
  local runs id status conclusion sha event _branch origin detail
  runs="$(gh run list --repo "$repo" --workflow ci.yml --commit "$expected_head" \
    --event pull_request --limit 20 \
    --json databaseId,status,conclusion,headSha,event,headBranch \
    --jq '.[] | [.databaseId, .status, (.conclusion // "-"), .headSha, .event, .headBranch] | @tsv')"
  [ -n "$runs" ] || return 0
  while IFS=$'\t' read -r id status conclusion sha event _branch; do
    [ -n "${id:-}" ] || continue
    if ! [[ "$id" =~ ^[0-9]+$ ]]; then
      echo "Ignoring unexpected CI run id ${id}." >&2
      continue
    fi
    if [ "$sha" != "$expected_head" ] || [ "$event" != "pull_request" ]; then
      echo "Ignoring CI run ${id} for ${sha:-unknown} (${event:-unknown}); want pull_request ${expected_head}." >&2
      continue
    fi
    origin="$(gh api "repos/${repo}/actions/runs/${id}" --jq '.head_repository.full_name')"
    if [ "$origin" != "$repo" ]; then
      echo "Ignoring pull_request run ${id} from ${origin}; it is not ${repo}." >&2
      continue
    fi
    detail=""
    case "$conclusion" in
      success|failure|timed_out|startup_failure)
        detail="$conclusion"
        ;;
      cancelled|skipped)
        echo "Ignoring ${conclusion} pull_request run ${id}; it is not coverage." >&2
        ;;
      -)
        case "$status" in
          queued|in_progress|waiting|requested|pending|action_required)
            detail="$status"
            ;;
          *)
            echo "Ignoring pull_request run ${id} in status ${status}; it is not coverage." >&2
            ;;
        esac
        ;;
      *)
        echo "Ignoring pull_request run ${id} with conclusion ${conclusion}; it is not coverage." >&2
        ;;
    esac
    if [ -n "$detail" ]; then
      printf '%s\t%s\n' "$id" "$detail"
      return 0
    fi
  done <<< "$runs"
}

for ((attempt = 1; attempt <= max_attempts; attempt += 1)); do
  pr_line="$(read_pr)"
  IFS=$'\t' read -r pr_head pr_cross pr_owner pr_state <<< "$pr_line"
  if [ "$pr_cross" = "true" ] || [ "$pr_owner" != "$repo_owner" ]; then
    dispatch_full "Pull request #${pr_number} is not owned by ${repo} (owner ${pr_owner:-unknown}, cross-repository ${pr_cross:-unknown}). Dispatching full CI for ${expected_head}."
  fi
  if [ "$pr_state" != "OPEN" ]; then
    dispatch_full "Pull request #${pr_number} is ${pr_state:-unknown}. Dispatching full CI for ${expected_head}."
  fi
  if [ "$pr_head" != "$expected_head" ]; then
    dispatch_full "Pull request #${pr_number} head is ${pr_head:-unknown}, not ${expected_head}. Dispatching full CI for the generated head."
  fi

  match="$(qualifying_run)"
  if [ -n "$match" ]; then
    match_id="${match%%$'\t'*}"
    match_detail="${match#*$'\t'}"
    if read_trees; then
      if [ "$head_tree" = "$merge_tree" ]; then
        reuse_run "$match_id" "$match_detail"
      fi
      dispatch_full "Merge tree ${merge_tree} differs from head tree ${head_tree} for ${expected_head}. Dispatching full CI so the head is validated."
    fi
  fi

  if [ "$attempt" -lt "$max_attempts" ]; then
    echo "No reusable pull_request CI run for ${expected_head} yet (attempt ${attempt}/${max_attempts}); waiting ${poll_seconds}s."
    sleep "$poll_seconds"
  fi
done

dispatch_full "No reusable pull_request CI run started for ${expected_head}. Dispatching full CI."
