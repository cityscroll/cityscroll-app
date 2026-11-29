#!/usr/bin/env bash
# Plain-bash test for bootstrap-warehouse-refresh.sh (ephemeral worktree runner).
#
#   ops/first-class-refresh/test-ephemeral-worktree.sh
set -u
cd "$(dirname "$0")" || exit 1   # ops/first-class-refresh

FAILED=0
fail() { echo "FAIL: $1" >&2; FAILED=$((FAILED + 1)); }
pass() { echo "ok: $1"; }

BOOTSTRAP="$PWD/bootstrap-warehouse-refresh.sh"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/crol-ephemeral-worktree-test.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

# Seed bare origin + base clone with a minimal refresh script and warehouse catalog.
git init --quiet --bare "$WORK/origin.git"
git clone --quiet "$WORK/origin.git" "$WORK/base"
mkdir -p "$WORK/warehouse/duckdb" "$WORK/worktree-parent"
touch "$WORK/warehouse/duckdb/cityscroll.duckdb"

(
  cd "$WORK/base"
  git config user.email test-worktree@invalid
  git config user.name test
  mkdir -p ops/first-class-refresh
  cat > ops/first-class-refresh/run-warehouse-refresh.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'cwd=%s\nhead=%s\nargs=%s\n' "$PWD" "$(git rev-parse HEAD)" "$*" > "$TEST_MARKER_FILE"
if [ "${SIMULATE_FAIL:-0}" = "1" ]; then
  echo "dirty-leftover" > untracked-in-worktree.txt
  exit 1
fi
EOF
  chmod +x ops/first-class-refresh/run-warehouse-refresh.sh
  echo "v1" > tracked.txt
  git add ops/first-class-refresh/run-warehouse-refresh.sh tracked.txt
  git commit --quiet -m "initial"
  git push --quiet origin HEAD:main
  git branch --quiet -M main
)

# (a) Base checkout has dirty operator edits on main AND is behind origin/main:
# bootstrapper must still run cleanly at origin/main tip without touching base edits.
(
  git clone --quiet "$WORK/origin.git" "$WORK/other"
  cd "$WORK/other"
  git config user.email test-worktree@invalid
  git config user.name test
  echo "v2" > tracked.txt
  git commit --quiet -am "advance origin main"
  git push --quiet origin HEAD:main
)
ORIGIN_TIP="$(git -C "$WORK/origin.git" rev-parse main)"

echo "operator-local-edit" >> "$WORK/base/tracked.txt"
echo "operator-untracked" > "$WORK/base/notes.tmp"

MARKER_A="$WORK/marker-a.txt"
if out="$(
  CITYSCROLL_REPO="$WORK/base" \
  CITYSCROLL_WAREHOUSE_ROOT="$WORK/warehouse" \
  CITYSCROLL_REFRESH_WORKTREE_PARENT="$WORK/worktree-parent" \
  TEST_MARKER_FILE="$MARKER_A" \
  bash "$BOOTSTRAP" --dry-run 2>&1
)"; then
  ran_head="$(grep '^head=' "$MARKER_A" | cut -d= -f2)"
  ran_cwd="$(grep '^cwd=' "$MARKER_A" | cut -d= -f2)"
  ran_args="$(grep '^args=' "$MARKER_A" | cut -d= -f2)"
  worktree_count="$(git -C "$WORK/base" worktree list --porcelain | grep -c '^worktree ')"
  if [ "$ran_head" = "$ORIGIN_TIP" ] \
    && [ "$ran_cwd" != "$WORK/base" ] \
    && [ ! -e "$ran_cwd" ] \
    && [ "$ran_args" = "--in-worktree --dry-run" ] \
    && [ "$worktree_count" -eq 1 ] \
    && grep -qF "operator-local-edit" "$WORK/base/tracked.txt" \
    && [ -f "$WORK/base/notes.tmp" ]; then
    pass "(a) ephemeral worktree runs at origin/main tip without touching dirty base checkout and cleans up"
  else
    fail "(a) unexpected state: head=$ran_head (want $ORIGIN_TIP), cwd=$ran_cwd, args=$ran_args, worktrees=$worktree_count"
  fi
else
  fail "(a) bootstrapper failed on dirty base checkout: $out"
fi

# (b) Even when the refresh script fails mid-run and leaves untracked files in
# the ephemeral worktree, the trap removes the worktree and propagates exit status.
MARKER_B="$WORK/marker-b.txt"
set +e
out="$(
  CITYSCROLL_REPO="$WORK/base" \
  CITYSCROLL_WAREHOUSE_ROOT="$WORK/warehouse" \
  CITYSCROLL_REFRESH_WORKTREE_PARENT="$WORK/worktree-parent" \
  TEST_MARKER_FILE="$MARKER_B" \
  SIMULATE_FAIL=1 \
  bash "$BOOTSTRAP" 2>&1
)"
rc=$?
set -e
ran_cwd_b="$(grep '^cwd=' "$MARKER_B" | cut -d= -f2)"
worktree_count_b="$(git -C "$WORK/base" worktree list --porcelain | grep -c '^worktree ')"
if [ "$rc" -ne 0 ] && [ ! -e "$ran_cwd_b" ] && [ "$worktree_count_b" -eq 1 ]; then
  pass "(b) failed run still cleans up ephemeral worktree and propagates non-zero exit"
else
  fail "(b) cleanup/exit check failed: rc=$rc cwd=$ran_cwd_b worktrees=$worktree_count_b out=$out"
fi

# (c) Symlinked worktree parent (like macOS /var -> /private/var) is
# canonicalized so CITYSCROLL_REPO and $PWD never leak a symlinked path into
# Node ESM scripts whose import.meta.url is realpathed.
ln -s "$WORK/worktree-parent" "$WORK/worktree-parent-link"
PHYSICAL_PARENT="$(cd "$WORK/worktree-parent" && pwd -P)"
MARKER_C="$WORK/marker-c.txt"
if out="$(
  CITYSCROLL_REPO="$WORK/base" \
  CITYSCROLL_WAREHOUSE_ROOT="$WORK/warehouse" \
  CITYSCROLL_REFRESH_WORKTREE_PARENT="$WORK/worktree-parent-link" \
  TEST_MARKER_FILE="$MARKER_C" \
  bash "$BOOTSTRAP" --dry-run 2>&1
)"; then
  ran_cwd_c="$(grep '^cwd=' "$MARKER_C" | cut -d= -f2)"
  case "$ran_cwd_c" in
    "$PHYSICAL_PARENT"/cityscroll-warehouse-refresh.*)
      pass "(c) symlinked worktree parent is canonicalized to physical path"
      ;;
    *)
      fail "(c) expected physical worktree under $PHYSICAL_PARENT, got cwd=$ran_cwd_c"
      ;;
  esac
else
  fail "(c) bootstrapper failed with symlinked worktree parent: $out"
fi

if [ "$FAILED" -gt 0 ]; then
  echo "❌ $FAILED case(s) failed"
  exit 1
fi
echo "✅ all ephemeral worktree cases passed"
