#!/usr/bin/env bash
# Refresh the first-class resident datasets that need the retained analytical
# warehouse, then open a pull request with whatever changed.
#
# This is the warehouse-holding half of the refresh that
# .github/workflows/first-class-refresh.yml performs for everything else. See
# README.md in this directory before installing it.
set -euo pipefail

DRY_RUN=0
IN_WORKTREE=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --in-worktree) IN_WORKTREE=1 ;;
    *)
      echo "unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

: "${CITYSCROLL_REPO:?set CITYSCROLL_REPO to the repository checkout}"
: "${CITYSCROLL_WAREHOUSE_ROOT:?set CITYSCROLL_WAREHOUSE_ROOT to the retained warehouse root}"

CITYSCROLL_REPO="$(cd "$CITYSCROLL_REPO" && pwd -P)"
cd "$CITYSCROLL_REPO"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=preflight.sh
source "$SCRIPT_DIR/preflight.sh"

if [ ! -f "$CITYSCROLL_WAREHOUSE_ROOT/duckdb/cityscroll.duckdb" ]; then
  echo "no warehouse catalog at $CITYSCROLL_WAREHOUSE_ROOT/duckdb/cityscroll.duckdb" >&2
  exit 1
fi

# A rehearsal reports what a run would select and changes nothing: no branch is
# created, no acquisition contacts a publisher, and no artifact is rewritten.
if [ "$DRY_RUN" = "1" ]; then
  if [ "$IN_WORKTREE" = "1" ]; then
    echo "dry run; ephemeral worktree at $(git rev-parse --short HEAD) (origin/${DEFAULT_BRANCH})"
  else
    preflight_dry_run_report
  fi
  echo "Dry run; datasets a refresh would consider due:"
  node tools/first_class_refresh.mjs --list-due
  exit 0
fi

# When invoked via bootstrap-warehouse-refresh.sh (--in-worktree), this run
# owns a fresh detached worktree created from origin/$DEFAULT_BRANCH, so it can
# never collide with or self-dirty the base checkout.
DATA_BRANCH="${DATA_BRANCH_PREFIX}$(date -u +%Y%m%d)"
if [ "$IN_WORKTREE" = "1" ]; then
  git checkout --quiet -B "$DATA_BRANCH" "origin/$DEFAULT_BRANCH"
else
  # preflight() is not wrapped in the exit trap below: a refusal on a dirty,
  # non-data branch is an operator's checkout to fix by hand, and the job must
  # not touch it further. The trap only guards the run once preflight has
  # succeeded and put the checkout on the default branch.
  preflight || exit 1
  trap return_to_default_branch EXIT
  git checkout --quiet -B "$DATA_BRANCH" "$DEFAULT_BRANCH"
fi

# Some dependent materializers (e.g. worker/scripts/build_remote_mcp_evidence.mjs) run
# out of worker/ and need its pinned dependencies. This checkout persists across runs
# (see the invariant above), so a dependency added since the last run would otherwise
# make that materializer fail silently mid-refresh, leaving its committed receipt stale
# against data this same run just refreshed.
tools/install_worker_dependencies.sh

# Bounded underlying acquisition for warehouse-dependent priority sources and
# the two source-health observation producers runs before rematerialization.
# This refuses undocumented bulk ingest; an unchanged old catalog is not
# freshness proof.
node tools/priority_source_warehouse_acquire.mjs --bounded

node tools/first_class_refresh.mjs --run-due

# Rematerialize every warehouse serve lookup that is past half its CI max age
# (and the digests that must stay coherent with refreshed ZAP twins). Hosted
# runners cannot do this; without this step the serve-publish age gates rot
# between warehouse refreshes even when --run-due selected nothing else.
node "$SCRIPT_DIR/refresh-warehouse-serve-lookups.mjs"

# --run-due stops after each owning builder. Every committed read model derived
# from those datasets is rebuilt here, before committing; otherwise the pull
# request carries a read model whose coherence receipt no longer matches the
# served keyword index. The registry beside this script is the single list both
# halves of the refresh share, and it is checked against the freshness gates.
#
# The rebuild itself never aborts partway through: one failed or blocked step
# is recorded in .artifacts/first-class-rebuild-receipt.json and every step
# that does not depend on it still runs, so this call's own exit status can
# report a real problem even though the working tree still holds everything
# that did rebuild cleanly. Capturing that status without tripping this
# script's own errexit is what lets the commit and pull request below still
# carry that partial success instead of discarding it — the same defect this
# script's sibling workflow had for the hosted half of the refresh.
# Keep the shared host out of swap pressure during heavy rebuilds and full
# site-node verification (defaulting to bounded test workers and V8 heap
# unless the operator explicitly overrides them).
export CITYSCROLL_VERIFY_TEST_CONCURRENCY="${CITYSCROLL_VERIFY_TEST_CONCURRENCY:-2}"
if [[ "${NODE_OPTIONS:-}" != *"--max-old-space-size"* ]]; then
  export NODE_OPTIONS="${NODE_OPTIONS:+${NODE_OPTIONS} }--max-old-space-size=${CITYSCROLL_REFRESH_MAX_OLD_SPACE_MB:-1536}"
fi

set +e
tools/with_local_a11y_python.sh node "$SCRIPT_DIR/rebuild-committed-read-models.mjs"
rebuild_status=$?
set -e
if [ "$rebuild_status" -ne 0 ]; then
  echo "the rebuild reported one or more problems; see .artifacts/first-class-rebuild-receipt.json. Publishing whatever it did rebuild cleanly." >&2
fi

# The registry beside this script names the paths the refresh publishes as well
# as the read models it rebuilds, so both halves stage the same list.
commit_paths=()
while IFS= read -r declared; do
  [ -n "$declared" ] || continue
  [ -e "$declared" ] && commit_paths+=("$declared")
done < <(node "$SCRIPT_DIR/rebuild-committed-read-models.mjs" --published-paths)
if [ "${#commit_paths[@]}" -eq 0 ]; then
  echo "none of the paths the refresh publishes exist in this checkout." >&2
  exit 1
fi

if [ -z "$(git status --porcelain -- "${commit_paths[@]}")" ]; then
  echo "No warehouse-backed dataset changes."
  exit "$rebuild_status"
fi

git add -- "${commit_paths[@]}"
git commit --quiet -m "Refresh warehouse-backed resident datasets"
echo "force-pushing $DATA_BRANCH (only ever the job's own dated data branch)"
git -c pack.threads=1 -c pack.windowMemory=128m -c pack.packSizeLimit=256m push --quiet --force-with-lease origin HEAD

# Opens or updates the pull request on this branch, arms it for the merge
# queue once its checks pass, and closes older open warehouse refresh pull
# requests as superseded. See tools/open_warehouse_refresh_pr.sh.
"$SCRIPT_DIR/../../tools/open_warehouse_refresh_pr.sh" "$DATA_BRANCH" "$DEFAULT_BRANCH" "$DATA_BRANCH_PREFIX"

# The pull request above already carries whatever rebuilt cleanly; this only
# decides whether the run itself is reported healthy.
exit "$rebuild_status"
