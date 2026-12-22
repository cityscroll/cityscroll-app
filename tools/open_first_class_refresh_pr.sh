#!/usr/bin/env bash
# Publish whatever the scheduled first-class dataset refresh regenerated onto a
# dated branch, queue that exact head, then close older dated refresh pull
# requests as superseded.
#
# The branch name is dated, so a second run on the same day reuses a branch that
# already exists on the remote. A fresh clone has no remote-tracking ref for that
# branch, which made a bare `--force-with-lease` fail with "stale info" and
# stranded the run before it could reach its pull-request handling. This script
# reads the remote branch first, so the lease is stated against a known commit
# instead of against nothing, and it treats a closed pull request on the branch
# as absent rather than as an existing one to update.
#
# The branch push and the pull request both use the same token, and it must not
# be the workflow's own GITHUB_TOKEN: GitHub does not start workflows for events
# created by that token, so the pull request would open with no checks and the
# merge queue could never admit it. The caller passes the repository's automation
# token instead; this script refuses to run without one rather than pushing
# unauthenticated and failing further along.
#
# Environment:
#   GH_TOKEN     token used for the push URL and for the gh calls
#   REPOSITORY   owner/name, used to build the default push URL
#   PUSH_REMOTE  overrides the push/read remote (used by the test)
#   BRANCH_DATE  overrides the dated branch suffix (used by the test)
set -euo pipefail

if [ -z "${GH_TOKEN:-}" ] && [ -z "${PUSH_REMOTE:-}" ]; then
  echo "GH_TOKEN is empty: the refresh needs an automation token that can push a branch and open a pull request." >&2
  exit 1
fi

# One list, not two: ops/first-class-refresh/committed-read-models.json names
# every path the refresh publishes, beside the read models it rebuilds. Keeping a
# second copy here is what let a regenerated evidence document under docs/ be
# built and then dropped at commit time, so the pull request failed the gate that
# re-derives that document in check mode.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
paths=()
while IFS= read -r declared; do
  [ -n "$declared" ] || continue
  # Preserve :(exclude) pathspecs from --exclude-r2-retired so retired R2
  # datasets are never re-staged into Git. Only gate plain paths on [ -e ].
  if [[ "$declared" == :\(exclude\)* ]] || [ -e "$declared" ]; then
    paths+=("$declared")
  fi
done < <(node "$SCRIPT_DIR/../ops/first-class-refresh/rebuild-committed-read-models.mjs" --published-paths --exclude-r2-retired)
if [ "${#paths[@]}" -eq 0 ]; then
  echo "none of the paths the refresh publishes exist in this checkout." >&2
  exit 1
fi
if [ -z "$(git status --porcelain -- "${paths[@]}")" ]; then
  echo "No dataset changes to publish."
  exit 0
fi

branch="data/first-class-refresh-${BRANCH_DATE:-$(date -u +%Y%m%d)}"
remote="${PUSH_REMOTE:-https://x-access-token:${GH_TOKEN}@github.com/${REPOSITORY}.git}"

git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git checkout -b "$branch"
# Enumerate the declared specs, including :(exclude), then stage literal
# paths. git add on those specs exits 1 when an excluded path is also ignored.
bash "$SCRIPT_DIR/stage_declared_refresh_paths.sh" "${paths[@]}"
git commit -m "Refresh first-class resident datasets from their publishers"
bash "$SCRIPT_DIR/publish_refresh_data_commit.sh" main
head_sha="$(git rev-parse HEAD)"

# Read the branch as the remote currently holds it. An absent branch is normal
# on the first run of the day and must not fail the step.
remote_sha="$(git ls-remote "$remote" "refs/heads/${branch}" 2>/dev/null | awk 'NR==1 {print $1}')"
if [ -n "$remote_sha" ]; then
  git fetch "$remote" "+refs/heads/${branch}:refs/remotes/origin/${branch}"
  echo "Branch ${branch} already exists on the remote at ${remote_sha}; replacing it under that lease."
  lease="${branch}:${remote_sha}"
else
  echo "Branch ${branch} does not exist on the remote yet."
  # An empty expected value leases the branch as "must not exist", so a branch
  # created between this read and the push still stops the write.
  lease="${branch}:"
fi

git push "--force-with-lease=${lease}" "$remote" "HEAD:${branch}"

existing="$(gh pr list --head "$branch" --state open --json number --jq '.[0].number // ""')"
if [ -n "$existing" ]; then
  echo "Updated existing pull request #${existing}."
  current_pr="$existing"
else
  # Any earlier pull request on this branch is closed, which does not prevent a new
  # one from being opened for the same head branch.
  deferred_body=""
  if [ -f .artifacts/first-class-rebuild-receipt.json ]; then
    deferred_body="$(node --input-type=module <<'NODE'
import { existsSync, readFileSync } from "node:fs";
const receipt = existsSync(".artifacts/first-class-rebuild-receipt.json")
  ? JSON.parse(readFileSync(".artifacts/first-class-rebuild-receipt.json", "utf8"))
  : null;
const inputs = receipt?.deferred_pin_inputs || [];
const rebuildInputs = receipt?.deferred_rebuild_inputs || [];
const outputs = receipt?.deferred_pinned_outputs || [];
if (!inputs.length && !rebuildInputs.length && !outputs.length) process.exit(0);
const lines = ["", "Deferred pinned-release work (warehouse data plane advances these pins):"];
for (const row of inputs) {
  const feeds = (row.feeds || []).length ? ` → ${row.feeds.join(", ")}` : "";
  lines.push(`- withheld \`${row.artifact_id}\`${feeds}`);
}
for (const row of rebuildInputs) {
  const feeds = (row.feeds || []).length ? ` → ${row.feeds.join(", ")}` : "";
  lines.push(`- withheld rebuild input \`${row.path}\`${feeds}`);
}
for (const path of outputs) lines.push(`- restored pinned output \`${path}\``);
process.stdout.write(`${lines.join("\n")}\n`);
NODE
)"
  fi
  gh pr create --head "$branch" --base main \
    --title "Refresh first-class resident datasets" \
    --body "Scheduled refresh of every first-class resident dataset that was past its declared cadence. Only datasets whose acquisition and rebuild succeeded are included here; the run summary and .artifacts/first-class-rebuild-receipt.json name any acquisition or rebuild step that did not. The retained run history at \`site/data/first_class_refresh_run_history.json\` names this run's identifier, trigger, and start and finish times, and keeps prior runs append-only so consecutive scheduled receipts stay readable from the repository after merge.${deferred_body}

Folio review: this refresh regenerates materialized read models and vintage stamps only; it adds, removes, or reinterprets no architectural decision, so the passages in ARCHITECTURE.md that cite those files still hold."
  current_pr="$(gh pr list --head "$branch" --state open --json number --jq '.[0].number // ""')"
fi

if ! [[ "$current_pr" =~ ^[0-9]+$ ]]; then
  echo "The refresh branch was pushed, but its open pull request could not be identified." >&2
  exit 1
fi

# Wait for every required check on the exact generated head before queueing it
# and closing anything it supersedes. If the checks or queue request fail, the
# script stops and leaves every predecessor open so the next scheduled run can
# retry without hiding the last known publication path.
#
# FIRST_CLASS_SKIP_QUEUE_WAIT=1 skips that wait when the rebuild already
# reported a problem: polling checks cannot heal the run, and on a heavy
# acquisition day the wait was what cancelled the job at the wall-clock limit
# before the rebuild-problem gate could fire.
if [ "${FIRST_CLASS_SKIP_QUEUE_WAIT:-}" = "1" ]; then
  echo "Rebuild reported a problem; opened pull request #${current_pr} at ${head_sha} without waiting to queue it."
  exit 0
else
  bash "$SCRIPT_DIR/queue_automation_pr_after_checks.sh" "$current_pr" "$head_sha" main
  head_sha="$(git rev-parse HEAD)"
  echo "Queued pull request #${current_pr} at ${head_sha}."
fi

# A dated branch is useful evidence for a particular run, but its pull request is
# not an independent release after a newer run has rebuilt from current main.
# Keep exactly one open first-class refresh: the queued head above. The remote
# branches remain available to the run-history capture step until normal branch
# retention removes them.
while IFS= read -r older_pr; do
  [ -n "$older_pr" ] || continue
  [ "$older_pr" != "$current_pr" ] || continue
  gh pr close "$older_pr" \
    --comment "Superseded by #${current_pr}, which was regenerated from the current main branch and queued for merge. The newer refresh retains the unmerged run history."
  echo "Closed superseded refresh pull request #${older_pr}."
done < <(
  gh pr list --state open --base main --limit 100 \
    --json number,headRefName \
    --jq '.[] | select(.headRefName | startswith("data/first-class-refresh-")) | .number'
)
