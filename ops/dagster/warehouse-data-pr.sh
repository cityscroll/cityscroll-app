#!/usr/bin/env bash
# The daily Git delivery tail. Dagster owns the shared writer and the deadline.
#
# The night runs in three stages, and WAREHOUSE_DATA_PR_STAGE starts one alone:
#
#   acquire  resets the worktree, fetches what is due and stages it
#   verify   rebuilds the committed read models and runs the pull request's checks
#   deliver  publishes the pins, commits, pushes and opens the pull request
#
# Unset, or `all`, runs the three in one process. Each stage records what the
# night has reached under .artifacts in the worktree, and a stage started alone
# continues from that record. A failure in the checks or in the push is then
# repeated on its own, without an hour of acquisition in front of it. A new
# acquisition resets the worktree, and the record with it.
set -euo pipefail

# This host acquires production inputs outside the CI runner.
export CITYSCROLL_PIN_MODE="${CITYSCROLL_PIN_MODE:-live}"

date_id="${1:?scheduled date is required}"
worktree="${2:?dedicated worktree is required}"
source_checkout="$PWD"
[[ "$date_id" =~ ^[0-9]{8}$ ]] || exit 2
stage="${WAREHOUSE_DATA_PR_STAGE:-all}"
case "$stage" in
  all|acquire|verify|deliver) ;;
  *)
    echo "Unknown stage '$stage'. Expected acquire, verify, deliver or all." >&2
    exit 2 ;;
esac
# This process only. The checks run the repository's tests, and some of those
# start this script themselves and expect a whole night.
unset WAREHOUSE_DATA_PR_STAGE
: "${CITYSCROLL_REPO:?source checkout is required}"
: "${CITYSCROLL_WAREHOUSE_ROOT:?retained warehouse is required}"
: "${GH_TOKEN:?the existing refresh automation token is required}"
if [ ! -f "$CITYSCROLL_WAREHOUSE_ROOT/duckdb/cityscroll.duckdb" ]; then
  echo "The retained warehouse catalog is unavailable." >&2
  exit 1
fi

# Use the same environment credential for Git and gh, including a re-push
# after the existing mergeability check. Do not persist it in Git config.
export GIT_TERMINAL_PROMPT=0 GH_PROMPT_DISABLED=1
export GIT_CONFIG_COUNT=2
export GIT_CONFIG_KEY_0=credential.https://github.com.helper GIT_CONFIG_VALUE_0=
export GIT_CONFIG_KEY_1=credential.https://github.com.helper GIT_CONFIG_VALUE_1='!gh auth git-credential'

base=main
prefix=data/warehouse-refresh-
ref="refs/heads/${prefix}${date_id}"
node="${CITYSCROLL_NODE_BIN:-node}"
history=site/data/warehouse_refresh_run_history.json
council=upcoming-council-meetings
roll=official-roll-call-session
codes=procurement-codes-naics-2022,procurement-codes-nyc-commodity-directory
pin=city-record-pin-chain
agency="agency-procurement-history"
staffing="staffing-exams"
rules="rules-domain"
bsa="bsa-calendar"
open="contracts-open"
snapshot="contracts-resident-snapshot"
meetings="meetings-domain"
hires="staffing-hires"
board_people="community-board-people"
board_committees="community-board-committees"
# The inputs the hosted refresh withholds and this rail delivers, each with
# the file it is committed as. When the checks fail on a night that staged any
# of them, the verify stage puts them all back and checks once more.
held_input_ids=(
  "$open"
  "$snapshot"
  "$meetings"
  "$rules"
  "$hires"
  "$board_people"
  "$board_committees"
)
held_inputs=(
  site/data/money_default_open.json
  site/data/money_resident_snapshot.json
  site/data/meetings_domain_observations.json
  site/data/rules_domain_observations.json
  site/data/staffing_default_hires.json
  site/data/community_board_people.json
  site/data/non_council_outcome_sources/community_board_committees.json
)
# Those inputs, and the tracked files the rebuild writes that a pinned release
# is built from. Staging any of them owes the commit check before the commit.
held_paths=(
  site/data/money_default_open.json
  site/data/money_resident_snapshot.json
  site/data/meetings_domain_observations.json
  site/data/rules_domain_observations.json
  site/data/staffing_default_hires.json
  site/data/community_board_people.json
  site/data/non_council_outcome_sources/community_board_committees.json
  site/data/people_domain_observations.json
  worker/src/data/passport_ei_graph.json
  site/data/community_board_land_positions.json
  site/data/community_board_resolution_pilot.json
)
selection="$council,$roll,$codes,$pin,$agency,$staffing,$rules,$bsa,$open,$snapshot,$meetings,$hires,$board_people,$board_committees"
FIRST_CLASS_REFRESH_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
export FIRST_CLASS_REFRESH_STARTED_AT

# The night has a repository of its own beside its worktree. The prepared
# checkout's repository is shared with other tools on the host, and what one of
# them does there reaches every worktree of it: a fetch with a depth limit in
# the middle of a night leaves the publication gate unable to see that retained
# evidence names commits on the base branch.
#
# Hooks are looked up in the repository a push starts from, so the new one uses
# the prepared checkout's hooks directory. A push from here passes the checks a
# push from there does.
repository="$worktree.git"
base_refspec="+refs/heads/$base:refs/remotes/origin/$base"
common_dir() {
  git -C "$1" rev-parse --path-format=absolute --git-common-dir
}
prepare_repository() {
  local source_git setting value
  source_git="$(common_dir "$CITYSCROLL_REPO")"
  if [ ! -f "$repository/HEAD" ]; then
    git init --quiet --bare "$repository"
  fi
  git --git-dir="$repository" config remote.origin.url "$(git -C "$CITYSCROLL_REPO" config remote.origin.url)"
  git --git-dir="$repository" config remote.origin.fetch "$base_refspec"
  for setting in user.name user.email; do
    if value="$(git -C "$CITYSCROLL_REPO" config "$setting")"; then
      git --git-dir="$repository" config "$setting" "$value"
    fi
  done
  if [ "$(readlink "$repository/hooks" 2>/dev/null || true)" != "$source_git/hooks" ]; then
    rm -rf "$repository/hooks"
    ln -s "$source_git/hooks" "$repository/hooks"
  fi
  # The worktree is reset by every acquisition. One that belongs to another
  # repository, as those made before this one existed do, is made again here.
  if [ -f "$worktree/.git" ] &&
      [ "$(common_dir "$worktree" 2>/dev/null || true)" != "$(common_dir "$repository")" ]; then
    rm -rf "$worktree"
    git -C "$CITYSCROLL_REPO" worktree prune
  fi
  git --git-dir="$repository" worktree prune
}

# Complete a truncated history rather than only extending it: the publication
# gate cannot answer from one.
fetch_base() {
  local depth=()
  if [ "$(git "$1" rev-parse --is-shallow-repository)" = true ]; then depth=(--unshallow); fi
  git "$1" fetch --quiet ${depth[@]+"${depth[@]}"} origin "$base_refspec"
}
night=.artifacts/warehouse-data-pr-night
reached=""
rebuilt=0
held_back=""
held_back_checks=""
if [ "$stage" = all ] || [ "$stage" = acquire ]; then
# Reuse just this worktree. A killed run is safe to reset on the next tick.
# Exclude the linked toolchains from pruning and reuse the prepared checkout's
# dependencies.
prepare_repository
fetch_base "--git-dir=$repository"
if [ ! -f "$worktree/.git" ]; then
  git --git-dir="$repository" worktree add --quiet --force --detach "$worktree" "origin/$base"
fi
cd "$worktree"
git checkout --quiet --detach --force "origin/$base"
git clean -ffdxq -e /node_modules -e /worker/node_modules -e /warehouse/.venv
for directory in worker/node_modules warehouse/.venv; do
  if [ ! -e "$directory" ] && [ -d "$source_checkout/$directory" ]; then
    ln -s "$source_checkout/$directory" "$directory"
  fi
done
else
  # A stage that continues a night leaves the worktree as that night left it.
  if [ ! -f "$worktree/.git" ] || [ ! -f "$worktree/$night/reached" ]; then
    echo "No acquisition is recorded in $worktree. Start the acquire stage first." >&2
    exit 1
  fi
  cd "$worktree"
  fetch_base "--git-dir=$(common_dir .)"
fi
owner_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# The site test family imports the root lockfile's packages. They belong to
# this tree's lockfile, not to the prepared checkout, so install them here and
# again only when the lockfile moves. A tree that cannot be verified cannot be
# delivered: stop before any acquisition starts.
install_root_packages() {
if [ -f package-lock.json ]; then
  root_lock="$(git hash-object package-lock.json)"
  root_stamp=node_modules/.root-lockfile
  if [ -L node_modules ] || [ "$(cat "$root_stamp" 2>/dev/null || true)" != "$root_lock" ]; then
    rm -rf node_modules
    if ! "${CITYSCROLL_NPM_BIN:-npm}" ci --ignore-scripts --no-audit --no-fund >&2; then
      echo "The root packages could not be installed from the lockfile; refusing to start this refresh." >&2
      exit 1
    fi
    printf '%s\n' "$root_lock" > "$root_stamp"
  fi
fi
}
if [ "$stage" = all ] || [ "$stage" = acquire ]; then
  install_root_packages
fi

# What the night has reached, for a stage that is started alone: the receipts
# and the incomplete outputs the acquisition named, whether a dataset stayed on
# its prior generation, and the commit and index the stage ended on.
save_night() {
  rm -f "$night/reached"
  mkdir -p "$night"
  printf '%s\n' "$date_id" > "$night/date"
  printf '%s\n' "$FIRST_CLASS_REFRESH_STARTED_AT" > "$night/started_at"
  printf '%s\n' "$due_count" > "$night/due_count"
  printf '%s\n' "$failed" > "$night/failed"
  printf '%s\n' ${prior_reasons[@]+"${prior_reasons[@]}"} > "$night/prior_reasons"
  printf '%s\n' "$rebuilt" > "$night/rebuilt"
  printf '%s\n' "$held_back" > "$night/held_back"
  printf '%s\n' "$held_back_checks" > "$night/held_back_checks"
  printf '%s\n' ${receipt_args[@]+"${receipt_args[@]}"} > "$night/receipt_args"
  printf '%s\n' ${incomplete_paths[@]+"${incomplete_paths[@]}"} > "$night/incomplete_paths"
  git rev-parse HEAD > "$night/head"
  git write-tree > "$night/tree"
  # Written last: a record only ever describes a stage that finished.
  printf '%s\n' "$1" > "$night/reached"
  reached="$1"
}

# Kept work is never yesterday's: the same limit the acquisition journal uses.
load_night() {
  local recorded line
  recorded="$(cat "$night/date")"
  if [ "$recorded" != "$date_id" ]; then
    echo "The worktree holds the night of $recorded, not $date_id. Start the acquire stage for $date_id." >&2
    exit 1
  fi
  FIRST_CLASS_REFRESH_STARTED_AT="$(cat "$night/started_at")"
  export FIRST_CLASS_REFRESH_STARTED_AT
  if ! "$node" -e 'process.exit(Date.now() - Date.parse(process.argv[1]) <= 12 * 3600 * 1000 ? 0 : 1)' \
      "$FIRST_CLASS_REFRESH_STARTED_AT"; then
    echo "This night's acquisition started at $FIRST_CLASS_REFRESH_STARTED_AT, more than 12 hours ago. Start the acquire stage again." >&2
    exit 1
  fi
  reached="$(cat "$night/reached")"
  due_count="$(cat "$night/due_count")"
  failed="$(cat "$night/failed")"
  rebuilt="$(cat "$night/rebuilt" 2>/dev/null || echo 0)"
  held_back="$(cat "$night/held_back" 2>/dev/null || true)"
  held_back_checks="$(cat "$night/held_back_checks" 2>/dev/null || true)"
  prior_reasons=()
  if [ -f "$night/prior_reasons" ]; then
    while IFS= read -r line; do
      [ -n "$line" ] || continue
      prior_reasons+=("$line")
    done < "$night/prior_reasons"
  fi
  receipt_args=()
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    receipt_args+=("$line")
  done < "$night/receipt_args"
  incomplete_paths=()
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    incomplete_paths+=("$line")
  done < "$night/incomplete_paths"
}

# A check stage may find the base branch moved since the acquisition, by the
# fix the night was waiting for or by any other merge during the hour the
# acquisition takes. The night is carried onto the new base, and the read
# models are rebuilt and checked there. The exception is a base that moved a
# release pin: the inputs restored for the old pin are what the night was
# acquired against. That night is checked on the commit it was acquired on, as
# a night run in one process is, and the deliver stage replays its commit.
continue_on_current_base() {
  local acquired_on current
  acquired_on="$(git rev-parse HEAD)"
  current="$(git rev-parse "origin/$base")"
  if [ "$acquired_on" = "$current" ]; then
    return 0
  fi
  if ! git diff --quiet "$acquired_on" "$current" -- \
      ':(glob)ops/first-class-refresh/*-release-pin.json' test/pinned-replay/input-pin.json; then
    echo "The base branch moved a release pin after this night was acquired. Checking the night on ${acquired_on:0:9}, the commit it was acquired on; the deliver stage carries it onto $base."
    return 0
  fi
  if git checkout --quiet --detach "$current" 2>/dev/null; then
    echo "Continuing the night acquired on ${acquired_on:0:9} on $base at ${current:0:9}."
  else
    carry_night "$acquired_on" "$current"
    echo "Continuing the night acquired on ${acquired_on:0:9} on $base at ${current:0:9}, which also changed $changed_by_both of its files: what the night acquired is kept, and the rest is rebuilt from both."
  fi
  install_root_packages
}

# Git refuses the checkout when the base changed a file the night also changed.
# Another refresh that merged meanwhile does that, because both rebuild the
# same read models. What the night staged is what it acquired, and is kept. A
# file it only rewrote is taken from the base where the base changed it too:
# the rebuild that follows writes it again from both.
changed_by_both=0
paths_changed_since() {
  git -c core.quotePath=false diff --name-only --no-renames "$1" "$2" | LC_ALL=C sort
}
carry_night() {
  local acquired_on="$1" current="$2" lists staged_tree night_tree night_index
  lists="$(mktemp -d)"
  staged_tree="$(git write-tree)"
  night_index="$lists/index"
  cp "$(git rev-parse --git-path index)" "$night_index"
  GIT_INDEX_FILE="$night_index" git add -u -- .
  night_tree="$(GIT_INDEX_FILE="$night_index" git write-tree)"
  paths_changed_since "$acquired_on" "$staged_tree" > "$lists/staged"
  paths_changed_since "$acquired_on" "$night_tree" > "$lists/night"
  paths_changed_since "$acquired_on" "$current" > "$lists/base"
  LC_ALL=C comm -12 "$lists/night" "$lists/base" > "$lists/both"
  LC_ALL=C comm -23 "$lists/both" "$lists/staged" > "$lists/from_base"
  LC_ALL=C comm -23 "$lists/night" "$lists/from_base" > "$lists/kept"
  git checkout --quiet --force --detach "$current"
  if [ -s "$lists/kept" ]; then
    git --literal-pathspecs restore --source="$night_tree" --worktree --pathspec-from-file="$lists/kept"
  fi
  if [ -s "$lists/staged" ]; then
    git --literal-pathspecs restore --source="$staged_tree" --staged --pathspec-from-file="$lists/staged"
  fi
  changed_by_both="$(wc -l < "$lists/both" | tr -d ' ')"
  rm -rf "$lists"
}

# A dataset, release or pin that stays on its prior generation. The night goes
# on without it and ends as failed. The reason is recorded, so the stage that
# reports the night can name what an earlier stage left behind.
stayed_back() {
  failed=1
  prior_reasons+=("$1")
  echo "$1" >&2
}

# The last lines a stage prints. The scheduler reports the final line of this
# output as the reason a step failed, so a night that held inputs back ends
# on their names and the checks that failed with them.
report_prior_generations() {
  if [ "$failed" != 0 ] && [ -n "${1:-}" ]; then
    if [ "${#prior_reasons[@]}" -gt 0 ]; then
      printf '%s\n' "${prior_reasons[@]}" >&2
    fi
    echo "$1" >&2
  fi
  if [ -n "$held_back" ]; then
    echo "Held back this night: $held_back. The checks failed with them ($held_back_checks) and passed once they were put back; they stay on their committed generation and this night is reported as failed for them." >&2
  fi
}

# Stage one. The body keeps its indentation so the history of each step stays
# readable; the same holds for the two stages below.
stage_acquire() {
# The producer advanced the spine and awards pin rows to the cohort its
# promoted group seals. Carry those rows into this tree before anything reads
# the pin, then restore the pinned bytes, so every read model rebuilt below is
# derived from the inputs the pull request pins. The rows are adopted only
# when the producer's pin reproduces its own sealed model; otherwise the prior
# pin stays and the newest group that matches it remains the reproducible one.
#
# The notice-subject buckets are derived from that same sealed model, and the
# catalog publication that serves them writes no pin row. The same command
# carries their row in the lookup-tail pin when production serves exactly the
# buckets this cohort derives; otherwise that row keeps its prior release.
procurement_input_pin=ops/first-class-refresh/contracts-awards-release-pin.json
notice_subject_pin=ops/first-class-refresh/lookup-tail-release-pin.json
pinned_replay_input_pin=test/pinned-replay/input-pin.json
cohort_adopted=0
if [ -f "$source_checkout/tools/refresh_procurement_input_pins.mjs" ] \
    && [ -f "$source_checkout/site/data/shared_procurement_read_model.json" ]; then
  if "$node" "$source_checkout/tools/refresh_procurement_input_pins.mjs" --adopt \
      --source-root "$source_checkout" --worktree "$PWD" \
      && "$node" tools/hydrate_contracts_awards_release.mjs --disposable-tree \
      && { [ ! -f tools/pinned_replay.mjs ] || "$node" tools/pinned_replay.mjs --write-input-pin; }; then
    git add -u -- "$procurement_input_pin"
    if [ -f "$notice_subject_pin" ]; then
      git add -u -- "$notice_subject_pin"
    fi
    if [ -f "$pinned_replay_input_pin" ]; then
      git add -u -- "$pinned_replay_input_pin"
    fi
    if ! git diff --cached --quiet -- "$procurement_input_pin"; then
      cohort_adopted=1
    fi
  else
    echo "The procurement input pin was not advanced. Retaining the prior pin." >&2
    git checkout --quiet -- "$procurement_input_pin"
    if [ -f "$notice_subject_pin" ]; then
      git checkout --quiet -- "$notice_subject_pin"
    fi
    if [ -f "$pinned_replay_input_pin" ]; then
      git checkout --quiet -- "$pinned_replay_input_pin"
    fi
  fi
fi

due="$("$node" tools/first_class_refresh.mjs --list-due --datasets "$selection" --now "$FIRST_CLASS_REFRESH_STARTED_AT")"
due_count="$("$node" -p 'JSON.parse(require("node:fs").readFileSync(0)).due_count' <<< "$due")"

mkdir -p .artifacts
"$node" "$owner_root/tools/refresh_owner_epoch.mjs" --entry warehouse-job --phase acquire --scope owned --write-ticket .artifacts/refresh-owner-epoch-ticket.json
# The orchestrator may name a retirement decision file in
# CITYSCROLL_RETIREMENT_DECISION. Only a decision the gate verifies for the
# deployed service retires this tail. Unset, missing, unreadable, or unverified
# evidence, or a gate that cannot run at all, keeps the delivery below.
retirement_decision="${CITYSCROLL_RETIREMENT_DECISION:-}"
retirement="$(CITYSCROLL_RETIREMENT_DECISION="$retirement_decision" \
  "$node" "$owner_root/tools/schedule_retirement.mjs" --workflow-gate --surface warehouse)" \
  || retirement="deactivate=false"
case "$retirement" in
  deactivate=true)
    echo "warehouse data PR trigger retired for proven cohorts"
    exit 0
    ;;
esac
receipt_args=()
progress_root="${worktree%/}-progress"
incomplete_paths=()
prior_reasons=()
failed=0

refresh() {
  local datasets="$1" receipt="$2"
  shift 2
  receipt_args+=(--refresh-receipt "$receipt")
  # Outside the worktree, which every run resets. A repeat of this night puts
  # back what finished and runs only the rest. Each group has its own journal.
  if ! "$node" tools/first_class_refresh.mjs --run-due --datasets "$datasets" \
    --now "$FIRST_CLASS_REFRESH_STARTED_AT" --receipt-out "$receipt" \
    --progress-dir "$progress_root/$(basename "$receipt" .json)" "$@"; then
    stayed_back "The refresh of $datasets did not finish cleanly."
  fi
}

# The estate file is consulted only by these Legistar children, and only when
# the caller has not already named a file or an inline credential.
refresh_legistar() {
  local datasets="$1" receipt="$2"
  shift 2
  if [ -z "${LEGISTAR_API_TOKEN_FILE:-}" ] && [ -z "${LEGISTAR_API_TOKEN:-}" ] && [ "${GITHUB_ACTIONS:-}" != "true" ]; then
    CITYSCROLL_USE_ESTATE_LEGISTAR_TOKEN=1 \
      refresh "$datasets" "$receipt" "$@"
  else
    refresh "$datasets" "$receipt" "$@"
  fi
}

stage_roll_receipts() {
  if [ "${stage_verdict:-}" != "complete" ]; then
    return 0
  fi
  local health="site/data/legistar_sources/verification_receipts/official_roll_call_session_source_health.json"
  if [ -f "$health" ]; then
    git add -- "$health"
  fi
  local file
  for file in site/data/legistar_sources/verification_receipts/official_roll_call_session_2*.json; do
    [ -f "$file" ] || continue
    git add -- "$file"
  done
}

run_roll_call() {
  local roll_receipt=.artifacts/warehouse-roll-call-session-refresh.json
  refresh_legistar "$roll" "$roll_receipt" --preserve-tracked-primary-documents
  stage_complete "$roll_receipt" "$roll" \
    site/data/people_domain_observations.json
  stage_roll_receipts
}

# Only complete outputs may be staged. The two code catalogs share a manifest.
stage_verdict=""
stage_complete() {
  local receipt="$1" datasets="$2" verdict
  shift 2
  verdict="$("$node" --input-type=module - "$receipt" "$datasets" <<'NODE'
import { readFileSync } from "node:fs";

const [receiptPath, selected] = process.argv.slice(2);
const { first_class_artifacts: artifacts } = JSON.parse(readFileSync("site/data/source_contracts.json", "utf8"));
const ids = new Set(selected.split(","));
const paths = new Set(artifacts.filter(({ id }) => ids.has(id)).map(({ public_artifact_path }) => public_artifact_path));
const { commands } = JSON.parse(readFileSync(receiptPath, "utf8"));
const relevant = commands.filter(({ artifact_paths }) => artifact_paths.some((path) => paths.has(path)));
console.log(relevant.some(({ status }) => status !== "succeeded") ? "incomplete" : relevant.length ? "complete" : "not_due");
NODE
)"
  stage_verdict="$verdict"
  case "$verdict" in
    complete)
      # Agency history runs last. Its collector can replace the ignored
      # contract graph and the tracked receipt together. Only the latter
      # reaches Git, so check the pair again with the inputs CI will see.
      if [ "$datasets" = "$agency" ]; then
        if ! "$node" tools/hydrate_r2_inputs.mjs --disposable-tree ||
           ! "$node" warehouse/scripts/checkbook_contracts.mjs --check ||
           ! "$node" tools/build_procurement_evidence.mjs --check; then
          stayed_back "Warehouse verification failed for $agency against pinned releases. Retaining the prior generation."
          # The rebuild's test families read this tree, not the index. Put the
          # refused outputs back so they see the generation that is retained.
          git checkout --quiet -- "$@"
          return 0
        fi
      fi
      git add -u -- "$@" ;;
    incomplete)
      while IFS= read -r path; do
        [ -n "$path" ] || continue
        incomplete_paths+=("$path")
      done < <("$node" --input-type=module - "$datasets" <<'NODE'
import { readFileSync } from "node:fs";

const { first_class_artifacts: artifacts } = JSON.parse(readFileSync("site/data/source_contracts.json", "utf8"));
const ids = new Set(process.argv[2].split(","));
for (const artifact of artifacts) {
  if (ids.has(artifact.id) && artifact.public_artifact_path) console.log(artifact.public_artifact_path);
}
NODE
)
      stayed_back "Warehouse refresh incomplete for $datasets. Retaining the prior generation." ;;
  esac
}

# Name each publisher failure a retained pin receipt recorded, on stderr. It
# only reports, so it always succeeds.
retained_pin_failures() {
  local line
  while IFS= read -r line; do
    if [ -n "$line" ]; then
      echo "Retained pin publication failed: $line" >&2
    fi
  done < <("$node" tools/lib/retained_pin_failure_summary.mjs --receipt "$1" 2>&1 || true)
  return 0
}

# The other Git datasets can be quiet on a night when Land is still due.
# Land publication below still runs. These refreshes do not.
if [ "$due_count" != 0 ]; then
# Match the required search freshness gate's pinned inputs. Run Council's
# dependents before the warehouse history acquisition can replace the spine
# inside this worktree. The procurement release itself is published elsewhere.
due_id() {
  "$node" -e 'process.exit(JSON.parse(require("node:fs").readFileSync(0)).due.some(({ id }) => id === process.argv[1]) ? 0 : 1)' "$1"
}
roll_ran=0
if due_id "$council" <<< "$due"; then
  "$node" tools/hydrate_r2_inputs.mjs --disposable-tree
  "$node" tools/build_shared_procurement_read_model.mjs
  council_receipt=.artifacts/warehouse-council-refresh.json
  # A Git-only refresh must leave the pinned shared meeting model in place for
  # keyword search, which required CI rebuilds against the same model.
  refresh_legistar "$council" "$council_receipt" --preserve-tracked-primary-documents
  stage_complete "$council_receipt" "$council" \
    site/data/upcoming_council_meetings.json \
    site/data/legistar_sources/verification_receipts/upcoming_council_meetings_latest.json \
    worker/src/data/keyword_search_index_shards
  # The session tranche uses the same credential. A rejected credential keeps
  # the previous people file; this call does not share Council's receipt.
  run_roll_call
  roll_ran=1
fi
if [ "$roll_ran" = 0 ] && due_id "$roll" <<< "$due"; then
  run_roll_call
fi

catalogs_receipt=.artifacts/warehouse-catalogs-refresh.json
refresh "$codes,$pin" "$catalogs_receipt"
stage_complete "$catalogs_receipt" "$codes" \
  site/data/procurement_codes/naics-2022.json \
  site/data/procurement_codes/nyc-commodity-status.json \
  site/data/procurement_codes/nyc-commodity-categories.json \
  site/data/procurement_code_catalog_manifest.json \
  worker/src/data/nyc_commodity_l3_categories.json
stage_complete "$catalogs_receipt" "$pin" \
  site/data/city_record_pin_chain_warehouse_lookup.json \
  worker/src/data/city_record_pin_chain_warehouse_lookup.json
agency_receipt=.artifacts/warehouse-agency-history-refresh.json
# Checkbook imports the Worker compiler, which reads the ignored staffing exams
# artifact even when the command never queries exams. The reset above removed
# it, and only the Council path restores pinned inputs before this point. On a
# night Council is not due Checkbook cannot even start, and a failed Checkbook
# blocks every read model built from the procurement spine. Restore the pinned
# inputs here; a refresh below that replaces one of them still runs after this.
if "$node" tools/hydrate_r2_inputs.mjs --disposable-tree; then
  refresh "$agency" "$agency_receipt"
else
  stayed_back "The pinned inputs could not be restored before the agency history refresh. Retaining the prior generation."
fi
stage_complete "$agency_receipt" "$agency" \
  site/data/agency_procurement_history.json \
  warehouse/receipts/proof/checkbook_contracts_population_latest.json \
  site/data/procurement_evidence_capabilities.json \
  site/data/source_health_observations.json
# The hosted refresh acquires these inputs every day and puts them back,
# because a pinned release is built from each and only this rail can publish
# one. They are acquired here instead. The rebuild below rebuilds every release
# from them, the retained pin step and the held-release step publish those
# releases, and the held-input check refuses the commit unless each pin names
# the rebuilt bytes. An acquisition that does not complete puts its files
# back, so no release is rebuilt and published from a refused input.
#
# Run this before staffing-exams because hydrate_r2_inputs.mjs re-hydrates
# lookup_tail, which owns exam source snapshots and the derived exam artifact;
# running it after staffing-exams would clobber the freshly acquired exam sources
# before the read-model rebuild runs.
deliver_held() {
  local datasets="$1" receipt="$2"
  shift 2
  refresh "$datasets" "$receipt"
  stage_complete "$receipt" "$datasets" "$@"
  if [ "$stage_verdict" != "complete" ]; then
    git checkout --quiet -- "$@"
  fi
}

held_due=0
for held in "$open" "$snapshot" "$meetings" "$hires" "$board_people" "$board_committees"; do
  if due_id "$held" <<< "$due"; then
    held_due=1
  fi
done
if [ "$held_due" = 1 ]; then
  # The builders that follow each acquisition read pinned releases, and the
  # steps above can replace ignored copies of them.
  if "$node" tools/hydrate_r2_inputs.mjs --disposable-tree; then
    # Open contracts and the resident money snapshot built from them. The
    # snapshot is selected by its own id, so a night when only it is due
    # still rebuilds it.
    deliver_held "$open,$snapshot" .artifacts/warehouse-open-contracts-refresh.json \
      site/data/money_default_open.json \
      site/data/money_resident_snapshot.json
    # The rebuild reads this tree, not the index, so it must hold only what
    # will be committed. The open contracts command rewrites three files the
    # hosted refresh delivers; they stay with that rail.
    git checkout --quiet -- \
      site/data/money_open_solicitations.json \
      site/data/money_procurement_agencies.json \
      site/data/passport_sources/rfx_commodity_slice.json
    # The meetings command reads City Record once and writes the rules
    # snapshot beside the meetings one. Both travel together, and the rules
    # step below then finds its snapshot current and reads nothing.
    deliver_held "$meetings" .artifacts/warehouse-meetings-domain-refresh.json \
      site/data/meetings_domain_observations.json \
      site/data/rules_domain_observations.json
    deliver_held "$hires" .artifacts/warehouse-staffing-hires-refresh.json \
      site/data/staffing_default_hires.json
    deliver_held "$board_people" .artifacts/warehouse-board-people-refresh.json \
      site/data/community_board_people.json
    deliver_held "$board_committees" .artifacts/warehouse-board-committees-refresh.json \
      site/data/non_council_outcome_sources/community_board_committees.json
  else
    stayed_back "The pinned inputs could not be restored before the held inputs were acquired. Retaining the prior generation of each."
  fi
fi

# Retained staffing exams are acquired from the live publisher here because the
# hosted rail keeps the pinned release and the catalog pass skips the dataset.
# The retained-pin step below publishes the refreshed artifact and its source
# snapshots together, advancing both pin rows before the read models rebuild.
# Must follow the last full hydrate_r2_inputs.mjs --disposable-tree above.
staffing_receipt=.artifacts/warehouse-staffing-exams-refresh.json
refresh "$staffing" "$staffing_receipt"
stage_complete "$staffing_receipt" "$staffing" site/data/exam_sources

# Rules roll on a daily window. District activity is a pinned release built
# from that snapshot. Publish the rebuilt activity and advance its pin before
# the read-model rebuild, so the committed rules and the pin name one release.
# A failed publication keeps the previous rules file. A night when rules are
# not due leaves both where they are.
if due_id "$rules" <<< "$due"; then
rules_receipt=.artifacts/warehouse-rules-refresh.json
refresh "$rules" "$rules_receipt"
stage_complete "$rules_receipt" "$rules" site/data/rules_domain_observations.json
if git diff --cached --name-only -- site/data/rules_domain_observations.json | grep -q .; then
  district_activity_receipt=.artifacts/warehouse-district-activity-pin.json
  rm -f "$district_activity_receipt"
  district_activity_published=1
  if ! "$node" tools/build_district_activity.mjs; then
    district_activity_published=0
    echo "District activity could not be rebuilt from the rules snapshot." >&2
  elif ! "$node" tools/refresh_retained_pin_generations.mjs --propose \
      --source-root "$PWD" --worktree "$PWD" --only district-activity \
      --receipt-out "$district_activity_receipt"; then
    district_activity_published=0
    # The publisher's own reason is in the receipt; repeat it here so the
    # scheduler's output tail names it beside the refusal.
    retained_pin_failures "$district_activity_receipt"
  fi
  if [ "$district_activity_published" != 1 ]; then
    stayed_back "District activity was not published with the rules snapshot. Retaining the prior rules generation."
    git reset -q HEAD -- site/data/rules_domain_observations.json ops/first-class-refresh/org-entity-geo-release-pin.json || true
    git checkout --quiet -- site/data/rules_domain_observations.json ops/first-class-refresh/org-entity-geo-release-pin.json || true
  else
    git add -u -- ops/first-class-refresh/org-entity-geo-release-pin.json
  fi
fi
fi

# BSA agenda PDFs require the external document reader configured on the
# warehouse host (hosted runners ship no built-in reader).
if due_id "$bsa" <<< "$due"; then
  bsa_receipt=.artifacts/warehouse-bsa-calendar-refresh.json
  refresh "$bsa" "$bsa_receipt" --preserve-tracked-primary-documents
  stage_complete "$bsa_receipt" "$bsa" site/data/bsa_calendar.json
fi

# Observations can move while another acquisition stays on last-known-good.
# The vintage, public projection, and data-health page are generated from the
# staged observations and must travel with them. A generator or check failure
# stops the publish before any commit.
source_health_dependents() {
  "$node" tools/build_source_vintage_observations.mjs || return 1
  "$node" tools/build_source_vintage_observations.mjs --check || return 1
  "$node" tools/build_source_health_public_projection.mjs || return 1
  "$node" tools/build_source_health_public_projection.mjs --check || return 1
  "$node" tools/build_data_health_page.mjs || return 1
  "$node" tools/build_data_health_page.mjs --check || return 1
  git add -- \
    site/data/source_vintage_observations.json \
    site/data/source_health_public.json \
    site/data-health/index.html || return 1
}

if git diff --cached --name-only -- site/data/source_health_observations.json | grep -q .; then
  if ! source_health_dependents; then
    echo "Source health dependents failed validation. Refusing to publish." >&2
    exit 1
  fi
fi
fi

# Land defaults are tracked. The catalog and both ZAP inputs are pinned objects.
# The cohort builds them in this checkout. Publish and pin them together, or
# leave the previous generation in place for the whole set.
if [ -f "$source_checkout/tools/refresh_linked_land_generation.mjs" ]; then
  land_receipt=.artifacts/warehouse-land-linked.json
  if "$node" "$source_checkout/tools/refresh_linked_land_generation.mjs" --propose \
      --source-root "$source_checkout" --worktree "$PWD" --receipt-out "$land_receipt"; then
    git add -u -- \
      site/data/land_default_ulurp.json \
      site/data/land_project_map_points.json \
      site/data/land_project_map_points_receipt.json \
      site/data/land_authority_summary.json \
      site/data/land_authority_summary_receipt.json \
      artifacts/capability-spine/remote-mcp.json \
      ops/first-class-refresh/lookup-tail-release-pin.json \
      ops/first-class-refresh/org-entity-geo-release-pin.json
    if [ -d site/data/land-project-geometry ]; then
      git add -A -- site/data/land-project-geometry
    fi
    if [ -d worker/src/data/keyword_search_index_shards ]; then
      git add -A -- worker/src/data/keyword_search_index_shards
    fi
  else
    stayed_back "Land linked generation was not published. Retaining the prior generation."
    git checkout --quiet -- \
      site/data/land_default_ulurp.json \
      site/data/land_project_map_points.json \
      site/data/land_project_map_points_receipt.json \
      site/data/land_authority_summary.json \
      site/data/land_authority_summary_receipt.json \
      artifacts/capability-spine/remote-mcp.json \
      ops/first-class-refresh/lookup-tail-release-pin.json \
      ops/first-class-refresh/org-entity-geo-release-pin.json || true
  fi
fi

# Every committed read model derived from the refreshed datasets is rebuilt by
# the shared registry before any publication decision. The same sequence and
# verification families CI runs decide whether this tree is publishable: a
# builder that fails, is skipped, or leaves a stale artifact withholds the pull
# request instead of opening one that fails its own required checks.
if "$node" tools/hydrate_org_entity_geo_release.mjs --advance-served-sbs-pin --disposable-tree; then
  git add -u -- ops/first-class-refresh/org-entity-geo-release-pin.json
else
  stayed_back "The served SBS release could not be verified. Retaining the prior pin."
fi
# An adopted cohort is committed only with every file derived from it. When a
# refresh above leaves a procurement input the rebuild needs blocked, the
# rebuild cannot regenerate those files, and committing the new pins beside
# the previous cohort's derived files fails the pull request's own checks.
# Keep the previous pins and their inputs instead, so the other datasets this
# night refreshed are still delivered.
if [ "$cohort_adopted" = 1 ] && [ "${#receipt_args[@]}" -gt 0 ]; then
  cohort_blockers="$("$node" tools/first_class_refresh.mjs --cohort-blockers "${receipt_args[@]}" 2>/dev/null)" \
    || cohort_blockers='{"blocked_count":-1}'
  cohort_blocked="$("$node" -p 'JSON.parse(require("node:fs").readFileSync(0)).blocked_count' <<< "$cohort_blockers" 2>/dev/null || echo -1)"
  if [ "$cohort_blocked" != 0 ]; then
    echo "The adopted procurement cohort cannot be carried: $cohort_blocked read-model step(s) are blocked on its inputs ($cohort_blockers). Keeping the prior procurement pins." >&2
    git reset -q HEAD -- "$procurement_input_pin" "$notice_subject_pin" "$pinned_replay_input_pin" 2>/dev/null || true
    git checkout --quiet HEAD -- "$procurement_input_pin"
    for restored in "$notice_subject_pin" "$pinned_replay_input_pin"; do
      if git cat-file -e "HEAD:$restored" 2>/dev/null; then
        git checkout --quiet HEAD -- "$restored"
      fi
    done
    cohort_adopted=0
    if ! "$node" tools/hydrate_contracts_awards_release.mjs --disposable-tree \
      || ! "$node" tools/hydrate_r2_inputs.mjs --disposable-tree; then
      echo "The prior procurement inputs could not be restored; refusing to publish this refresh." >&2
      exit 1
    fi
  fi
fi
save_night acquired
}

# Stage two. Nothing here contacts a publisher: it reads the tree stage one
# left, so it can be repeated after a fix without acquiring again.
stage_verify() {
if [ "$stage" = verify ]; then
  continue_on_current_base
fi
if [ "$due_count" != 0 ] || ! git diff --cached --quiet; then
  export CITYSCROLL_VERIFY_TEST_CONCURRENCY="${CITYSCROLL_VERIFY_TEST_CONCURRENCY:-2}"
  # The rebuild's capture steps and the site test family start `python3` and
  # open Chromium. The orchestrator names a directory whose interpreter it has
  # just seen do that. Only this command starts from it: acquisition above
  # keeps the interpreter the host gives it.
  rebuild_path="$PATH"
  if [ -n "${CITYSCROLL_REBUILD_PYTHON_BIN:-}" ]; then
    rebuild_path="$CITYSCROLL_REBUILD_PYTHON_BIN:$PATH"
  fi
  # One rebuild of every committed read model and one run of the pull request
  # checks on the tree as it stands. On a failure it prints what failed, what
  # was skipped and what blocked it, read from the rebuild's own receipt: the
  # scheduler keeps only the tail of this output.
  headline=""
  report=""
  rebuild_and_check() {
    local proof rebuild_status verification index
    proof="$(mktemp .artifacts/warehouse-refresh-proof.XXXXXXXX)"
    set +e
    PATH="$rebuild_path" WAREHOUSE_REFRESH_PROOF="$proof" "$node" ops/first-class-refresh/rebuild-committed-read-models.mjs \
      ${receipt_args[@]+"${receipt_args[@]}"}
    rebuild_status=$?
    set -e
    verification="$(cat "$proof" 2>/dev/null || true)"
    rm -f "$proof"
    if [ "$rebuild_status" -eq 0 ] && [ "$verification" = "verified" ]; then
      return 0
    fi
    summary_args=(--rebuild-receipt .artifacts/first-class-rebuild-receipt.json)
    for ((index = 1; index < ${#receipt_args[@]}; index += 2)); do
      summary_args+=(--refresh-receipt "${receipt_args[$index]}")
    done
    report="$("$node" tools/lib/rebuild_failure_summary.mjs "${summary_args[@]}" 2>&1 || true)"
    printf '%s\n' "$report" >&2
    headline="$("$node" tools/lib/rebuild_failure_summary.mjs --headline "${summary_args[@]}" 2>/dev/null || true)"
    return 1
  }
  if ! rebuild_and_check; then
    # The checks read the whole tree, so a failure does not say which input
    # caused it. The held inputs are the ones only this rail delivers, and
    # nothing else the night acquired is built from them. Rather than lose the
    # whole night, put every one of them back and check once more: what
    # passes then is delivered without them.
    staged_ids=()
    for ((index = 0; index < ${#held_inputs[@]}; index += 1)); do
      if ! git diff --cached --quiet -- "${held_inputs[$index]}"; then
        staged_ids+=("${held_input_ids[$index]}")
      fi
    done
    if [ "${#staged_ids[@]}" -eq 0 ]; then
      echo "The committed read-model rebuild did not verify; refusing to publish this refresh${headline:+ ($headline)}." >&2
      exit 1
    fi
    held_back="$(IFS=,; printf '%s' "${staged_ids[*]}")"
    held_back="${held_back//,/, }"
    held_back_checks="${headline:-the rebuild wrote no receipt}"
    # The second check prints more than the scheduler keeps, so what failed
    # with the held inputs is said again after it.
    held_back_report="$report"
    echo "The committed read-model rebuild did not verify with the held inputs this night acquired ($held_back_checks). Putting back $held_back and checking once more." >&2
    # Kept beside the second pass's receipt, which replaces the first.
    cp .artifacts/first-class-rebuild-receipt.json .artifacts/first-class-rebuild-receipt-with-held-inputs.json 2>/dev/null || true
    # District activity is the one release published before the rebuild, with
    # the rules snapshot. It goes back with that snapshot: the store serves the
    # release the committed pin names again, and the pin row is the committed
    # one. If the store cannot be put back, the tree cannot be made one
    # generation: nothing has been put back yet, and nothing is delivered.
    if ! "$node" tools/release_held_inputs.mjs --put-back --worktree "$PWD" \
        --receipt-out .artifacts/warehouse-held-input-put-back.json; then
      echo "District activity could not be put back with the rules snapshot; refusing to publish this refresh ($held_back_checks)." >&2
      exit 1
    fi
    # The index still holds the night as acquired. Keep it, so a second
    # failure can leave the night as it was.
    acquired_tree="$(git write-tree)"
    # The record says so before the tree changes: a stage that is stopped
    # here and started again still reports what it held back.
    printf '%s\n' "$held_back" > "$night/held_back"
    printf '%s\n' "$held_back_checks" > "$night/held_back_checks"
    git add -u -- ops/first-class-refresh/org-entity-geo-release-pin.json
    # The committed bytes, in the index and in the tree. The files the first
    # rebuild derived from the acquired bytes are not restored one by one: the
    # second rebuild writes every read model again from this tree.
    git checkout --quiet HEAD -- "${held_inputs[@]}"
    if ! rebuild_and_check; then
      # The held inputs were not the cause, or not the only one. Stage them
      # again as acquired, so this stage started again after a fix checks the
      # whole night. District activity stays on its committed release until a
      # night that verifies publishes it from the rebuilt tree.
      git checkout --quiet "$acquired_tree" -- "${held_inputs[@]}"
      : > "$night/held_back"
      : > "$night/held_back_checks"
      printf 'With the held inputs:\n%s\n' "$held_back_report" >&2
      echo "The held inputs are staged again as acquired; with them the checks failed on: $held_back_checks." >&2
      echo "The committed read-model rebuild did not verify with the held inputs put back either; refusing to publish this refresh${headline:+ ($headline)}." >&2
      exit 1
    fi
    printf 'With the held inputs:\n%s\n' "$held_back_report" >&2
    echo "The checks passed with $held_back put back. Delivering the rest of this night without them." >&2
  fi
  # Read from the record, so a stage that was stopped after the put-back and
  # started again still ends the night as failed for the inputs it held back.
  if [ -n "$held_back" ]; then
    failed=1
  fi
  rebuilt=1
  published_specs=()
  while IFS= read -r spec; do
    [ -n "$spec" ] || continue
    published_specs+=("$spec")
  done < <("$node" ops/first-class-refresh/rebuild-committed-read-models.mjs --published-paths --exclude-r2-retired)
  if [ "${#published_specs[@]}" -gt 0 ]; then
    exclude_specs=()
    if [ "${#incomplete_paths[@]}" -gt 0 ]; then
      for path in "${incomplete_paths[@]}"; do
        [ -n "$path" ] || continue
        exclude_specs+=(":(exclude)$path")
      done
    fi
    if [ -f tools/stage_declared_refresh_paths.sh ]; then
      if ! bash tools/stage_declared_refresh_paths.sh "${published_specs[@]}" ${exclude_specs[@]+"${exclude_specs[@]}"}; then
        stayed_back "The rebuilt files could not all be staged."
      fi
    fi
  fi
fi
save_night verified
}

# Stage three. Started again after it committed, it continues from that commit:
# a push the privacy scan or the forge refused is repeated without publishing
# the pins or writing the run history a second time.
stage_deliver() {
if [ "$reached" != committed ]; then
# Releases built from a held input, or from a tracked file the rebuild
# writes, that the retained pin step does not own: the board constellation,
# the board activity lookup, district activity, the notice context, process
# conformance, the entity intelligence lookup, its passport graph and the
# agency entity publication.
# Each is published on its own from the tree the rebuild left, so this runs
# only when that rebuild ran here. District activity can already have been
# published with the rules snapshot above; it is published again only when
# the rebuild changed its bytes.
#
# It runs before the step below restores the entity intelligence inputs from
# their pins. Once they are published here, that step restores the bytes this
# rebuild wrote, the constellation rebuilt from them is the one the rebuild
# left, and the retained pin step finds its inputs pinned and publishes it.
# When one is not published, that step puts the prior bytes back, and from
# then on the tree agrees with the pin whether or not the release is current.
# So the commit check reads these releases here, while the tree still holds
# what the rebuild wrote from the staged files.
if [ "$rebuilt" = 1 ] && [ -f tools/release_held_inputs.mjs ]; then
  if ! "$node" tools/release_held_inputs.mjs --propose --worktree "$PWD" \
      --receipt-out .artifacts/warehouse-held-input-releases.json; then
    stayed_back "A release built from a held input kept its prior generation. Other pin rows were left in place."
  fi
  git add -u -- \
    ops/first-class-refresh/lookup-tail-release-pin.json \
    ops/first-class-refresh/org-entity-geo-release-pin.json
  if git diff --cached --name-only -- "${held_paths[@]}" | grep -q .; then
    if ! "$node" tools/release_held_inputs.mjs --check --held-releases --worktree "$PWD"; then
      echo "A release this refresh rebuilt from a staged file was not published at the rebuilt bytes; refusing to publish this refresh." >&2
      exit 1
    fi
  fi
fi

# Derived retained lookups must be published from already-pinned inputs. The
# read-model rebuild may restamp entity-intelligence locally without publishing
# it. Restore those pinned inputs and rebuild the constellation before the
# retained pin step uploads, so pull request freshness checks that hydrate the
# pins can reproduce the release.
if [ -f "$source_checkout/tools/build_agency_constellation_documents.mjs" ] \
    && [ -f "$source_checkout/tools/hydrate_org_entity_geo_release.mjs" ] \
    && [ -f "$source_checkout/tools/hydrate_lookup_tail_release.mjs" ]; then
  if ! "$node" tools/hydrate_org_entity_geo_release.mjs --disposable-tree \
        --dataset entity-intelligence-lookup \
    || ! "$node" tools/hydrate_lookup_tail_release.mjs --disposable-tree \
        --dataset entity-intelligence-shards-passport-graph \
    || ! "$node" tools/build_agency_constellation_documents.mjs; then
    stayed_back "The agency constellation could not be rebuilt from pinned inputs. Retaining the prior constellation release."
  fi
fi

# Retained pin generations. Each dataset publishes after the read-model rebuild
# so the bytes it uploads include every output this worktree refreshed. A moved
# dependency, upload failure, mismatched digest, or unpinned derived input keeps
# that dataset's prior release. This step does not contact a source, and it does
# not check out a pin file, so a healthy sibling row stays staged.
if [ -f "$source_checkout/tools/refresh_retained_pin_generations.mjs" ]; then
  retained_receipt=.artifacts/warehouse-retained-pin-generations.json
  if ! "$node" "$source_checkout/tools/refresh_retained_pin_generations.mjs" --propose \
      --source-root "$source_checkout" --worktree "$PWD" --receipt-out "$retained_receipt"; then
    retained_pin_failures "$retained_receipt"
    stayed_back "A retained pin generation kept its prior release. Other pin rows were left in place."
  fi
  git add -u -- \
    ops/first-class-refresh/lookup-tail-release-pin.json \
    ops/first-class-refresh/org-entity-geo-release-pin.json \
    ops/first-class-refresh/meetings-release-pin.json
fi

# A held input, or a tracked file the rebuild writes, is committed only with
# the releases built from it. Pull request checks rebuild from the committed
# files and compare with what the pins restore. If one of those staged paths
# has a release whose pin does not name the bytes in this tree, this refresh
# is not published: the pull request would fail its own checks and deliver
# nothing else either. This reads every release, the retained pin step's too.
if git diff --cached --name-only -- "${held_paths[@]}" | grep -q .; then
  if ! "$node" tools/release_held_inputs.mjs --check --worktree "$PWD"; then
    echo "A release built from a held input in this refresh is not pinned at the rebuilt bytes; refusing to publish this refresh." >&2
    exit 1
  fi
fi

if git diff --cached --quiet; then
  if [ "$due_count" = 0 ]; then
    echo "No warehouse Git outputs are due."
    exit "$failed"
  fi
  echo "No warehouse-backed dataset changes."
  report_prior_generations
  exit "$failed"
fi
if [ "${#receipt_args[@]}" -eq 0 ]; then
  printf '%s\n' '{"commands":[]}' > .artifacts/warehouse-land-history.json
  receipt_args+=(--refresh-receipt .artifacts/warehouse-land-history.json)
fi
"$node" "$owner_root/tools/refresh_owner_epoch.mjs" --entry warehouse-job --phase publish --ticket-file .artifacts/refresh-owner-epoch-ticket.json
git diff --cached --name-only --diff-filter=ACMRT | "$node" tools/check_retired_refresh_paths.mjs

# Keep unmerged receipts before replacing a dated tip or superseding an older
# pull request. This rail has its own ledger so the hosted refresh cannot
# overwrite a concurrent warehouse history append.
pending_args=()
remote_refs="$(git ls-remote --heads origin "${prefix}*")"
expected=""
index=0
while IFS=$'\t' read -r sha remote_ref; do
  [ -n "$remote_ref" ] || continue
  if [ "$remote_ref" = "$ref" ]; then expected="$sha"; fi
  if git merge-base --is-ancestor "$sha" HEAD 2>/dev/null; then continue; fi
  git fetch --quiet --no-tags --refmap= origin "$remote_ref"
  if git cat-file -e "FETCH_HEAD:$history" 2>/dev/null; then
    path=".artifacts/pending-warehouse-history-$index.json"
    git show "FETCH_HEAD:$history" > "$path"
    pending_args+=(--pending-receipt "$path")
    index=$((index + 1))
  fi
done <<< "$remote_refs"

GITHUB_EVENT_NAME=schedule "$node" tools/first_class_refresh_run_receipt.mjs \
  --warehouse-history --datasets "$selection" "${receipt_args[@]}" ${pending_args[@]+"${pending_args[@]}"}
git add -- "$history"
git commit --quiet -m "Refresh warehouse-backed resident datasets"
git checkout --quiet -B "${ref#refs/heads/}"
save_night committed
else
  expected="$(git ls-remote --heads origin "$ref" | cut -f1)"
fi
bash tools/publish_refresh_data_commit.sh "$base"
if git diff --quiet HEAD^ HEAD -- . ":(exclude)$history"; then
  echo "The current base already contains the warehouse dataset changes."
  report_prior_generations
  exit "$failed"
fi
git -c pack.threads=1 -c pack.windowMemory=128m -c pack.packSizeLimit=256m push --quiet \
  --force-with-lease="$ref:$expected" origin "HEAD:$ref"
WAREHOUSE_REFRESH_KEEP_PREDECESSORS="$failed" \
  bash tools/open_warehouse_refresh_pr.sh "${ref#refs/heads/}" "$base" "$prefix"
"$node" tools/check_unmerged_refresh_pr.mjs || echo "The unmerged refresh check could not finish." >&2
report_prior_generations "The data pull request was opened with at least one dataset left on its prior generation; the lines above name it."
exit "$failed"
}

# A stage that ends here has recorded what it reached. A dataset left on its
# prior generation does not stop the night: the delivery stage reports it, as
# the single process does, after the pull request for the others is open.
stage_ended() {
  echo "The night of $date_id is $reached. $1"
  report_prior_generations "At least one dataset stayed on its prior generation; the lines above name it."
}

case "$stage" in
  all)
    stage_acquire
    stage_verify
    stage_deliver ;;
  acquire)
    stage_acquire
    stage_ended "Start the verify stage to continue." ;;
  verify)
    load_night
    case "$reached" in
      acquired|verified) ;;
      *)
        echo "The night of $date_id is already committed. Start the deliver stage to push it." >&2
        exit 1 ;;
    esac
    stage_verify
    stage_ended "Start the deliver stage to continue." ;;
  deliver)
    load_night
    case "$reached" in
      verified)
        if [ "$(git rev-parse HEAD)" != "$(cat "$night/head")" ] || [ "$(git write-tree)" != "$(cat "$night/tree")" ]; then
          echo "The worktree changed after the night of $date_id was verified. Start the verify stage again." >&2
          exit 1
        fi ;;
      committed)
        if [ "$(git symbolic-ref --quiet --short HEAD || true)" != "${ref#refs/heads/}" ]; then
          echo "The worktree is no longer on the commit made for the night of $date_id. Start the acquire stage again." >&2
          exit 1
        fi ;;
      *)
        echo "The night of $date_id has not been verified. Start the verify stage first." >&2
        exit 1 ;;
    esac
    stage_deliver ;;
esac
