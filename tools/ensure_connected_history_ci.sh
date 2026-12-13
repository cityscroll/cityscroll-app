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
# workflow_dispatch run of 2839754be505 failed the
# Land timeline stage expectation while the pull_request run of that same tree
# passed. The caller keeps both of those checks when this script prints
# ci_mode=reuse. When reuse is unavailable, full CI can run on the current
# same-repository automation branch only while it points to the generated head.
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

cycle_branch="automation/connected-history-cycle"
cycle_ref="refs/heads/${cycle_branch}"

write_mode() {
  local mode="$1"
  echo "ci_mode=${mode}"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "ci_mode=${mode}" >> "$GITHUB_OUTPUT"
  fi
}

dispatch_full() {
  local reason="$1"
  local remote_ref run_id dispatch_head
  require_current_pr
  if ! remote_ref="$(gh api "repos/${repo}/git/ref/heads/${cycle_branch}" \
    --jq 'select(.object.type == "commit") | [.ref, .object.sha] | @tsv')"; then
    echo "Cannot verify ${cycle_ref} in ${repo}; refusing full CI dispatch." >&2
    exit 1
  fi
  if [ "$remote_ref" != "${cycle_ref}"$'\t'"${expected_head}" ]; then
    echo "${cycle_ref} in ${repo} does not point to ${expected_head}; refusing full CI dispatch." >&2
    exit 1
  fi
  echo "${reason} Dispatching full CI on ${cycle_ref} for ${expected_head}." >&2
  # CI compares the event's resolved ref and SHA before any checkout or tests.
  # Read back the created run before reporting coverage or allowing queueing.
  run_id="$(gh api "repos/${repo}/actions/workflows/ci.yml/dispatches" --method POST \
    -H 'X-GitHub-Api-Version: 2026-03-10' -f "ref=${cycle_branch}" -f "inputs[expected_head]=${expected_head}" \
    --jq '.workflow_run_id')"
  if ! [[ "$run_id" =~ ^[0-9]+$ ]]; then
    echo "Full CI dispatch returned no run ID for ${expected_head}." >&2
    exit 1
  fi
  dispatch_head="$(gh api "repos/${repo}/actions/runs/${run_id}" \
    --jq '[.head_repository.full_name, .event, .head_branch, .head_sha] | @tsv')"
  if [ "$dispatch_head" != "${repo}"$'\t'"workflow_dispatch"$'\t'"${cycle_branch}"$'\t'"${expected_head}" ]; then
    echo "Full CI run ${run_id} did not resolve to ${cycle_ref} at ${expected_head} in ${repo}." >&2
    exit 1
  fi
  write_mode full
  echo "Dispatched full CI run ${run_id} for ${expected_head}."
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

require_current_pr() {
  local pr_line pr_head pr_repo pr_branch pr_state
  pr_line="$(gh api "repos/${repo}/pulls/${pr_number}" \
    --jq '[.head.sha, .head.repo.full_name, .head.ref, .state]
          | select(all(.[]; type == "string" and length > 0)) | @tsv')"
  IFS=$'\t' read -r pr_head pr_repo pr_branch pr_state <<< "$pr_line"
  if [ "$pr_repo" != "$repo" ] || [ "$pr_branch" != "$cycle_branch" ] || [ "$pr_state" != "open" ]; then
    echo "Pull request #${pr_number} must be open with head branch ${cycle_branch} in ${repo}." >&2
    exit 1
  fi
  if [ "$pr_head" != "$expected_head" ]; then
    echo "Pull request #${pr_number} head is ${pr_head:-unknown}, expected ${expected_head}." >&2
    exit 1
  fi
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
  local merge_head
  git fetch --depth=1 origin "$expected_head" || return 1
  head_tree="$(git rev-parse "FETCH_HEAD^{tree}")" || return 1
  if ! git fetch --depth=1 origin "refs/pull/${pr_number}/merge"; then
    echo "Pull request #${pr_number} merge ref is not available yet." >&2
    return 1
  fi
  # Read the recorded second parent even when the fetched merge commit is shallow.
  merge_head="$(git cat-file commit FETCH_HEAD | awk '/^$/ { exit } /^parent / && ++parents == 2 { print $2 }')" || return 1
  if [ "$merge_head" != "$expected_head" ]; then
    echo "Pull request #${pr_number} merge ref has not caught up to ${expected_head}." >&2
    return 1
  fi
  merge_tree="$(git rev-parse "FETCH_HEAD^{tree}")" || return 1
}

# Prints "id<TAB>detail" for the newest reusable pull_request run, or nothing.
# Cancelled and skipped runs are not coverage. A run whose head repository is
# not this one is not coverage, even when the branch name matches.
qualifying_run() {
  local runs id status conclusion sha event branch origin detail
  runs="$(gh run list --repo "$repo" --workflow ci.yml --commit "$expected_head" \
    --event pull_request --limit 20 \
    --json databaseId,status,conclusion,headSha,event,headBranch \
    --jq '.[] | select(type == "object")
          | select((.databaseId | type) == "number")
          | select(.conclusion == null or (.conclusion | type == "string" and . != "-"))
          | [.databaseId, .status, (if .conclusion == null or .conclusion == "" then "-" else .conclusion end),
             .headSha, .event, .headBranch]
          | select(all(.[1:][]; type == "string" and length > 0)) | @tsv')" || return 1
  [ -n "$runs" ] || return 0
  while IFS=$'\t' read -r id status conclusion sha event branch; do
    [ -n "${id:-}" ] || continue
    if ! [[ "$id" =~ ^[0-9]+$ ]]; then
      echo "Ignoring unexpected CI run id ${id}." >&2
      continue
    fi
    if [ "$sha" != "$expected_head" ] || [ "$event" != "pull_request" ] || [ "$branch" != "$cycle_branch" ]; then
      echo "Ignoring CI run ${id} for ${sha} (${event}, ${branch}); want pull_request ${expected_head} on ${cycle_branch}." >&2
      continue
    fi
    origin="$(gh api "repos/${repo}/actions/runs/${id}" --jq '.head_repository.full_name')" || return 1
    if [ "$origin" != "$repo" ]; then
      echo "Ignoring pull_request run ${id} from ${origin}; it is not ${repo}." >&2
      continue
    fi
    detail=""
    case "$conclusion" in
      success|failure|timed_out|startup_failure)
        if [ "$status" = "completed" ]; then
          detail="$conclusion"
        fi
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
  require_current_pr

  match="$(qualifying_run)"
  if [ -n "$match" ]; then
    match_id="${match%%$'\t'*}"
    match_detail="${match#*$'\t'}"
    if read_trees; then
      if [ "$head_tree" = "$merge_tree" ]; then
        require_current_pr
        reuse_run "$match_id" "$match_detail"
      fi
      dispatch_full "Merge tree ${merge_tree} differs from head tree ${head_tree}."
    fi
  fi

  if [ "$attempt" -lt "$max_attempts" ]; then
    echo "No reusable pull_request CI run for ${expected_head} yet (attempt ${attempt}/${max_attempts}); waiting ${poll_seconds}s."
    sleep "$poll_seconds"
  fi
done

dispatch_full "No reusable pull_request CI run was verified for ${expected_head}."
