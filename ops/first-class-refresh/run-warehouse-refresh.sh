#!/usr/bin/env bash
# Refresh the first-class resident datasets that need the retained analytical
# warehouse, then open a pull request with whatever changed.
#
# This is the warehouse-holding half of the refresh that
# .github/workflows/first-class-refresh.yml performs for everything else. See
# README.md in this directory before installing it.
set -euo pipefail

# This host acquires production inputs outside the CI runner.
export CITYSCROLL_PIN_MODE="${CITYSCROLL_PIN_MODE:-live}"

DRY_RUN=0
IN_WORKTREE=0
PUBLISH_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --in-worktree) IN_WORKTREE=1 ;;
    --publish-only) PUBLISH_ONLY=1 ;;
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

# Republish the dated data commit already in this checkout. Acquisition and
# the read-model rebuild are not repeated, so a publication retry does not
# spend another full rebuild.
publish_current_data_branch() {
  bash "$SCRIPT_DIR/../../tools/publish_refresh_data_commit.sh" "$DEFAULT_BRANCH"
  echo "force-pushing $DATA_BRANCH (only ever the job's own dated data branch)"
  git -c pack.threads=1 -c pack.windowMemory=128m -c pack.packSizeLimit=256m push --quiet --force-with-lease origin HEAD
  "$SCRIPT_DIR/../../tools/open_warehouse_refresh_pr.sh" "$DATA_BRANCH" "$DEFAULT_BRANCH" "$DATA_BRANCH_PREFIX"
  # An aged unmerged pull request is a signal, not a failed publish.
  node "$SCRIPT_DIR/../../tools/check_unmerged_refresh_pr.mjs" || \
    echo "unmerged refresh check could not finish; the data pull request was still published." >&2
}

if [ "$PUBLISH_ONLY" = "1" ]; then
  node tools/refresh_owner_epoch.mjs --entry legacy-hook --phase publish --ticket-file .artifacts/refresh-owner-epoch-ticket.json
  DATA_BRANCH="${DATA_BRANCH_PREFIX}$(date -u +%Y%m%d)"
  if ! git show-ref --verify --quiet "refs/heads/$DATA_BRANCH"; then
    echo "publish-only: $DATA_BRANCH does not exist in this checkout." >&2
    exit 1
  fi
  git checkout --quiet "$DATA_BRANCH"
  echo "Publishing the existing data commit without rebuilding."
  publish_current_data_branch
  exit 0
fi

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

# Report at exit so a later Git publication failure cannot look like a
# census-only failure. Staging alone never proves activation.
census_status=0
refresh_complete=0
# Both worktree modes call this through their EXIT trap.
# shellcheck disable=SC2329
report_census_failure() {
  [ "$census_status" -ne 0 ] || return 0
  local outcome="staged" detail=""
  if [ "$group_status" -ne 0 ]; then
    detail=" Procurement activation failed (exit $group_status)."
  elif [[ "$group_switches" != *"activate=1" ]]; then
    outcome="staged, not activated"
  elif [ "$rebuild_status" -eq 0 ] && [ "$refresh_complete" -eq 1 ]; then
    outcome="staged, activated and published"
  else
    outcome="staged and activated"
  fi
  if [ "$refresh_complete" -ne 1 ]; then
    detail+=" Publication of the warehouse data branch also failed."
  elif [ "$rebuild_status" -eq 0 ]; then
    detail=" The non-zero exit reflects census review only."
  fi
  echo "DOE census acceptance step failed (exit $census_status). Procurement data was $outcome for release group $staged_group_id.$detail" >&2
}

finish_refresh() {
  refresh_complete=1
  if [ "$rebuild_status" -ne 0 ]; then
    exit "$rebuild_status"
  fi
  exit "$census_status"
}

# When invoked via bootstrap-warehouse-refresh.sh (--in-worktree), this run
# owns a fresh detached worktree created from origin/$DEFAULT_BRANCH, so it can
# never collide with or self-dirty the base checkout.
DATA_BRANCH="${DATA_BRANCH_PREFIX}$(date -u +%Y%m%d)"
if [ "$IN_WORKTREE" = "1" ]; then
  trap report_census_failure EXIT
  git checkout --quiet -B "$DATA_BRANCH" "origin/$DEFAULT_BRANCH"
else
  # preflight() is not wrapped in the exit trap below: a refusal on a dirty,
  # non-data branch is an operator's checkout to fix by hand, and the job must
  # not touch it further. The trap only guards the run once preflight has
  # succeeded and put the checkout on the default branch.
  preflight || exit 1
  trap 'report_census_failure; return_to_default_branch' EXIT
  git checkout --quiet -B "$DATA_BRANCH" "$DEFAULT_BRANCH"
fi

# Some dependent materializers (e.g. worker/scripts/build_remote_mcp_evidence.mjs) run
# out of worker/ and need its pinned dependencies. This checkout persists across runs
# (see the invariant above), so a dependency added since the last run would otherwise
# make that materializer fail silently mid-refresh, leaving its committed receipt stale
# against data this same run just refreshed.
tools/install_worker_dependencies.sh

# Procurement is output here. A group input receipt would force the shared
# model to derive from the prior release. Leave contracts/awards to the
# first-class graph too, so it can verify the Checkbook seed and select the
# missing producers before it stages any read-only fallback inputs.
if [ "${CITYSCROLL_SKIP_R2_HYDRATE:-0}" != "1" ] && [ -f "tools/hydrate_r2_inputs.mjs" ]; then
  node tools/hydrate_r2_inputs.mjs \
    --source-dir "$CITYSCROLL_REPO" \
    --disposable-tree \
    --cohorts meetings,org_entity_geo,lookup_tail
  # This runner is a warehouse producer, not a consumer build deriving from a
  # pinned procurement group. Remove any leftover consumer input receipt so
  # procurement builders rebuild with current sealed source provenance.
  rm -f .artifacts/procurement-release-input-receipt.json
fi

# Bounded underlying acquisition for warehouse-dependent priority sources and
# the two source-health observation producers runs before rematerialization.
# This refuses undocumented bulk ingest; an unchanged old catalog is not
# freshness proof. The owner ticket is captured before any publisher contact
# and checked again before the final publication below.
mkdir -p .artifacts
node tools/refresh_owner_epoch.mjs --entry legacy-hook --phase acquire --scope owned --write-ticket .artifacts/refresh-owner-epoch-ticket.json
node tools/priority_source_warehouse_acquire.mjs --bounded

# Retired procurement document refreshes read the active immutable release
# from this writer's store before observing new PDFs.
if [ -n "${CITYSCROLL_R2_PUBLISH_BUCKET:-}" ]; then
  export CITYSCROLL_R2_PRODUCTION_WRITER="${CITYSCROLL_R2_PRODUCTION_WRITER:-warehouse-refresh}"
fi
refresh_receipt=.artifacts/first-class-refresh-receipt.json
node tools/first_class_refresh.mjs --run-due --receipt-out "$refresh_receipt"
refresh_status="$(node -p 'require("./" + process.argv[1]).status' "$refresh_receipt")"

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
# The process exit status reports individual step failures. Only the current
# rebuild can certify the combined tree for R2 and the data branch. A crash
# or failed global check must never reuse an earlier run's proof.
# Keep the shared host out of swap pressure during heavy rebuilds and full
# site-node verification (defaulting to bounded test workers and V8 heap
# unless the operator explicitly overrides them).
export CITYSCROLL_VERIFY_TEST_CONCURRENCY="${CITYSCROLL_VERIFY_TEST_CONCURRENCY:-2}"
if [[ "${NODE_OPTIONS:-}" != *"--max-old-space-size"* ]]; then
  export NODE_OPTIONS="${NODE_OPTIONS:+${NODE_OPTIONS} }--max-old-space-size=${CITYSCROLL_REFRESH_MAX_OLD_SPACE_MB:-1536}"
fi

proof="$(mktemp .artifacts/warehouse-refresh-proof.XXXXXXXX)"
set +e
WAREHOUSE_REFRESH_PROOF="$proof" tools/with_local_a11y_python.sh node "$SCRIPT_DIR/rebuild-committed-read-models.mjs" \
  --warehouse-refresh-receipt "$refresh_receipt"
rebuild_status=$?
set -e
verification="$(cat "$proof")"
rm -f "$proof"
if [ "$verification" != verified ]; then
  echo "No verified warehouse tree for publication. See .artifacts/first-class-rebuild-receipt.json." >&2
  exit 1
fi
if [ "$rebuild_status" -ne 0 ]; then
  echo "the rebuild reported one or more problems; see .artifacts/first-class-rebuild-receipt.json. Publishing verified outputs only." >&2
fi

if [ "$refresh_status" != "succeeded" ] && [ "$rebuild_status" -eq 0 ]; then
  echo "First-class refresh reported $refresh_status. See $refresh_receipt." >&2
  rebuild_status=1
fi

node tools/refresh_owner_epoch.mjs --entry legacy-hook --phase publish --ticket-file .artifacts/refresh-owner-epoch-ticket.json

# Publish R2-backed datasets BEFORE Git staging. Members of a proved release
# group stay out of the Git commit even when this run's publication fails:
# the active group remains the last one that promoted, and the publisher
# writes a failure receipt. Datasets outside a proved group still fall back
# to a Git commit when their own publication fails.
#
# This host is the one production-channel writer. The publisher refuses a
# remote production write that does not name its writer, and holds an exclusive
# per-bucket-and-channel lock (outside this disposable checkout) from the first
# pointer read through readback; a blocked run exits before any pointer I/O.
#
# Release groups (the procurement pilot) stage separately from activation. The
# switches are reviewed repository configuration, so no host environment edit is
# needed to turn a group on or off:
#   release-group-switches.json   per group: stage (stage each cohort from this
#                                 run; no pointer is read or written) and
#                                 activate (also promote the staged cohort and
#                                 leave group members to the group). Staging and activation on.
#   CITYSCROLL_R2_STAGE_GROUPS / CITYSCROLL_R2_ACTIVATE_GROUPS = 0 or 1 in the
#                                 environment override the file for one run.
census_stage_receipt=""
read_staged_group_id() {
  node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).group_id)' "$1"
}
if [ -n "${CITYSCROLL_R2_PUBLISH_BUCKET:-}" ]; then
  r2_args=(
    --registry "$SCRIPT_DIR/r2-data-plane-datasets.json"
    --tier "${CITYSCROLL_R2_PUBLISH_TIER:-all}"
    --r2-api-bucket "$CITYSCROLL_R2_PUBLISH_BUCKET"
    --channel "${CITYSCROLL_R2_PUBLISH_CHANNEL:-production}"
  )
  if [ -n "${CITYSCROLL_R2_TOKEN_FILE:-}" ]; then
    r2_args+=(--token-file "$CITYSCROLL_R2_TOKEN_FILE")
  fi
  group_extra_flags=()
  # A malformed switches file is a failed run, never a quiet "off".
  group_switches="$(node tools/release_group_switches.mjs --group procurement)" || exit 1
  if [[ "$group_switches" == stage=1* ]]; then
    mkdir -p .artifacts
    stage_receipt=.artifacts/r2-group-stage-receipt.json
    rm -f "$stage_receipt"
    set +e
    node tools/publish_data_release.mjs "${r2_args[@]}" --stage-group procurement \
      --producer-commit "$(git rev-parse HEAD)" --run-id "$DATA_BRANCH" \
      --receipt-out "$stage_receipt"
    group_status=$?
    set -e
    if [ "$group_status" -eq 0 ] && [ "${CITYSCROLL_R2_PUBLISH_CHANNEL:-production}" = production ]; then
      census_stage_receipt="$stage_receipt"
    fi
    if [ "$group_status" -eq 0 ] && [[ "$group_switches" == *"activate=1" ]]; then
      staged_group_id="$(read_staged_group_id "$stage_receipt")"
      # A group is activated only with a pin set that reproduces it. The owning
      # builder publishes the sealed spine and awards bytes and advances their
      # pin rows; the check refuses the promotion when the pin set does not
      # name the sealed cohort. The advanced pin is committed below.
      set +e
      node tools/refresh_procurement_input_pins.mjs --propose \
        && node tools/refresh_procurement_input_pins.mjs --check \
        && node tools/publish_data_release.mjs "${r2_args[@]}" --promote-group procurement \
        --group-id "$staged_group_id" --app-commit "$(git rev-parse HEAD)" \
        --receipt-out .artifacts/r2-group-promotion-receipt.json
      group_status=$?
      set -e
      if [ "$group_status" -eq 0 ]; then
        group_extra_flags+=(--skip-group-members)
      fi
    fi
    if [ "$group_status" -ne 0 ]; then
      echo "R2 release-group publication exited $group_status; the active group is unchanged. Retired paths stay out of Git; the last promoted group remains active." >&2
      if [ "$rebuild_status" -eq 0 ]; then
        rebuild_status="$group_status"
      fi
    fi
  fi
  set +e
  node tools/publish_data_release.mjs "${r2_args[@]}" ${group_extra_flags[@]+"${group_extra_flags[@]}"}
  r2_status=$?
  set -e
  if [ "$r2_status" -ne 0 ]; then
    echo "R2 data-plane publication exited $r2_status. Retired paths stay out of Git. Datasets outside a proved release group keep their Git commits." >&2
    if [ "$rebuild_status" -eq 0 ]; then
      rebuild_status="$r2_status"
    fi
  elif ! node tools/refresh_gated_output_pins.mjs --propose \
      || ! node tools/refresh_gated_output_pins.mjs --check; then
    echo "Gated release pins were not advanced from published manifests. Refusing to commit inputs ahead of those pins." >&2
    exit 1
  fi
fi

# The census judges the exact staged bytes after R2 publication, before the
# data branch may replay onto a newer base. Preserve its exit for run reporting.
if [ -n "$census_stage_receipt" ]; then
  node "$SCRIPT_DIR/rebuild-institution-census.mjs" --stage-receipt "$census_stage_receipt" || census_status=$?
  if [ "$census_status" -ne 0 ] && [[ "$group_switches" != *"activate=1" ]]; then
    staged_group_id="$(read_staged_group_id "$census_stage_receipt")" || staged_group_id="(ID unavailable)"
  fi
fi

# The registry beside this script names the paths the refresh publishes as well
# as the read models it rebuilds, so both halves stage the same list.
published_path_extra_flags=(--exclude-r2-retired)
commit_paths=()
while IFS= read -r declared; do
  [ -n "$declared" ] || continue
  if [[ "$declared" == :\(exclude\)* ]] || [ -e "$declared" ]; then
    commit_paths+=("$declared")
  fi
done < <(node "$SCRIPT_DIR/rebuild-committed-read-models.mjs" --published-paths ${published_path_extra_flags[@]+"${published_path_extra_flags[@]}"})
if [ "${#commit_paths[@]}" -eq 0 ]; then
  echo "none of the paths the refresh publishes exist in this checkout." >&2
  exit 1
fi

# The pin rows the promotion gate advanced travel with the read models that
# were rebuilt from the same inputs.
procurement_input_pin=ops/first-class-refresh/contracts-awards-release-pin.json
if ! git diff --quiet -- "$procurement_input_pin"; then
  commit_paths+=("$procurement_input_pin")
fi
# Pin rows advanced from the published manifests of the gated outputs.
for gated_pin in \
  ops/first-class-refresh/lookup-tail-release-pin.json \
  ops/first-class-refresh/org-entity-geo-release-pin.json
do
  if ! git diff --quiet -- "$gated_pin"; then
    commit_paths+=("$gated_pin")
  fi
done

if [ -z "$(git status --porcelain -- "${commit_paths[@]}")" ]; then
  echo "No warehouse-backed dataset changes."
  finish_refresh
fi

# Same enumeration as the hosted refresh: git add exits 1 when an excluded
# path is also ignored, after the eligible files are already in the index.
bash "$SCRIPT_DIR/../../tools/stage_declared_refresh_paths.sh" "${commit_paths[@]}"
git commit --quiet -m "Refresh warehouse-backed resident datasets"
# Opens or updates the pull request on this branch, arms it for the merge
# queue once its checks pass, and closes older open warehouse refresh pull
# requests as superseded. See tools/open_warehouse_refresh_pr.sh.
# Publication replays the generated commit onto the current base first, so a
# base that moved during the rebuild does not discard the commit.
publish_current_data_branch

# The pull request above already carries whatever rebuilt cleanly; this only
# decides whether the run itself is reported healthy.
finish_refresh
