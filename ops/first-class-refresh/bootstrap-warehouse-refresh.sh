#!/usr/bin/env bash
# Thin ephemeral-worktree bootstrapper for the scheduled warehouse refresh.
#
# Instead of mutating a persistent checkout on main (where an interrupted run
# or newly added generated file can wedge future runs behind preflight dirty-
# tree refusals) or running stale out-of-repo copies of the refresh scripts,
# this bootstrapper:
#   1. Fetches origin in $CITYSCROLL_REPO without touching its working tree.
#   2. Creates a disposable detached git worktree at origin/$DEFAULT_BRANCH.
#   3. Reuses read-only gitignored local toolchains (node_modules, warehouse/.venv)
#      if present in $CITYSCROLL_REPO.
#   4. Runs ops/first-class-refresh/run-warehouse-refresh.sh --in-worktree FROM
#      THAT FRESH WORKTREE so the job always executes the current origin/main
#      scripts.
#   5. Always removes the ephemeral worktree on exit (success or failure).
set -euo pipefail

: "${CITYSCROLL_REPO:?set CITYSCROLL_REPO to the base repository checkout}"
: "${CITYSCROLL_WAREHOUSE_ROOT:?set CITYSCROLL_WAREHOUSE_ROOT to the retained warehouse root}"

DEFAULT_BRANCH="${DEFAULT_BRANCH:-main}"
BASE_REPO="$(cd "$CITYSCROLL_REPO" && pwd -P)"
WORKTREE_PARENT="${CITYSCROLL_REFRESH_WORKTREE_PARENT:-${TMPDIR:-/tmp}}"
mkdir -p "$WORKTREE_PARENT"
# Canonicalize the parent directory so symlinks like macOS /var -> /private/var
# never leak into CITYSCROLL_REPO or SCRIPT_DIR and break Node ESM main guards
# that compare process.argv[1] against realpathed import.meta.url.
WORKTREE_PARENT="$(cd "$WORKTREE_PARENT" && pwd -P)"

git -C "$BASE_REPO" fetch --quiet origin
git -C "$BASE_REPO" worktree prune

WORKTREE_DIR="$(mktemp -d "${WORKTREE_PARENT%/}/cityscroll-warehouse-refresh.XXXXXX")"
# mktemp creates the directory; git worktree add expects an empty/new target.
rmdir "$WORKTREE_DIR"

cleanup_worktree() {
  local rc=$?
  git -C "$BASE_REPO" worktree remove --force "$WORKTREE_DIR" >/dev/null 2>&1 || rm -rf "$WORKTREE_DIR"
  git -C "$BASE_REPO" worktree prune >/dev/null 2>&1 || true
  return "$rc"
}
trap cleanup_worktree EXIT

git -C "$BASE_REPO" worktree add --quiet --detach "$WORKTREE_DIR" "origin/${DEFAULT_BRANCH}"
WORKTREE_DIR="$(cd "$WORKTREE_DIR" && pwd -P)"

# Share gitignored host toolchains if present in the base checkout.
if [ -d "$BASE_REPO/node_modules" ] && [ ! -e "$WORKTREE_DIR/node_modules" ]; then
  ln -s "$BASE_REPO/node_modules" "$WORKTREE_DIR/node_modules"
fi
if [ -d "$BASE_REPO/worker/node_modules" ] && [ ! -e "$WORKTREE_DIR/worker/node_modules" ]; then
  mkdir -p "$WORKTREE_DIR/worker"
  ln -s "$BASE_REPO/worker/node_modules" "$WORKTREE_DIR/worker/node_modules"
fi
if [ -d "$BASE_REPO/warehouse/.venv" ] && [ ! -e "$WORKTREE_DIR/warehouse/.venv" ]; then
  mkdir -p "$WORKTREE_DIR/warehouse"
  ln -s "$BASE_REPO/warehouse/.venv" "$WORKTREE_DIR/warehouse/.venv"
fi

RUNNER="${CITYSCROLL_REFRESH_WORKTREE_RUNNER:-$WORKTREE_DIR/ops/first-class-refresh/run-warehouse-refresh.sh}"
export CITYSCROLL_REPO="$WORKTREE_DIR"
cd "$WORKTREE_DIR"
"$RUNNER" --in-worktree "$@"
