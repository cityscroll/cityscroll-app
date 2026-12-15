#!/usr/bin/env bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"

# Drop hook-exported git bindings before any child runs. The pre-push hook
# sources the same scrub; sourcing it here covers `make prepush` and direct
# invocations that may still inherit GIT_DIR / GIT_INDEX_FILE from a parent hook
# or ambient session. See tools/git-hooks/scrub-hook-exported-git-env.sh.
# shellcheck source=git-hooks/scrub-hook-exported-git-env.sh
source "$PROJECT_ROOT/tools/git-hooks/scrub-hook-exported-git-env.sh"

# tools/build_primary_documents.mjs defaults its build clock to new Date()
# when CROL_BUILD_DAY is unset. CI leaves the variable unset, so
# primaryDocumentOutputs keeps a null clock and does not re-filter the
# committed open-solicitation snapshot. This local run checks those outputs,
# then runs a multi-minute test suite that re-derives some of them, then (in
# --full) a local site build writes them again -- three separate moments that
# must agree with each other. Pin one instant here so every one of those calls
# (the CLI's --build-day fallback, and primaryDocumentOutputs()'s own default)
# resolves to it instead of racing real time across the run.
#
# Default that instant from the pinned money-open snapshot's own vintage
# (open_as_of, then generated_at, then retrieved_at) via
# tools/resolve_preflight_build_day.mjs — the same fields
# test/functional/assets/fixture_clock.py uses for browser checks. Pinning
# wall-clock "today" empties /browse/contracts/ once the calendar walks past
# the snapshot's deadlines. An explicit CROL_BUILD_DAY in the environment
# still wins. CITYSCROLL_TEST_TIME_SHIFT_DAYS continues to shift Date.now for
# time-travel variants; it does not replace this build-day pin.
if [[ -z "${CROL_BUILD_DAY:-}" ]]; then
  CROL_BUILD_DAY="$(node "$PROJECT_ROOT/tools/resolve_preflight_build_day.mjs")"
fi
export CROL_BUILD_DAY

RUN_READING_LEVEL=0
RUN_FULL=0
RECEIPT_PATH="${PREFLIGHT_RECEIPT:-$PROJECT_ROOT/.artifacts/preflight-required-checks.json}"
NODE_TEST_CONCURRENCY="${NODE_TEST_CONCURRENCY:-2}"

# The unit families this script claims to cover, in the order CI's `unit-family`
# matrix declares them (.github/workflows/ci.yml). This list is the preflight's
# declared coverage, and test/standards/preflight_unit_family_parity.py fails if
# it ever drifts from that matrix.
PREFLIGHT_UNIT_FAMILIES=(static-standards site-node contract worker)
FAMILY_STATUS=()
for _declared_family in "${PREFLIGHT_UNIT_FAMILIES[@]}"; do
  FAMILY_STATUS+=("not reached")
done
unset _declared_family
FAMILY_FAILED=0

usage() {
  cat <<'EOF'
Usage: ./tools/preflight-required-checks.sh [--with-reading-level] [--full] [--receipt PATH] [--help]

Runs the local, offline-first gates matching CI's Unit job and required check mapping.

Covered: all four families of CI's `unit-family` matrix, in that order, each run
even if an earlier one fails (CI runs them in parallel with fail-fast: false):
  - static-standards  syntax, i18n, static lint, generated-source and read-model checks
  - site-node         site unit tests + Community Board ontology gates
                      (+ card-profile declared coverage when site/ changed)
  - contract          site/worker contract tests
  - worker            worker dependencies + worker unit tests

Every run ends with a coverage summary naming each family and whether it passed,
failed, or was never reached, so an aborted run is never read as a pass.

Not covered by default, and named as skipped in that summary: the reading-level
ratchet (--with-reading-level), the browser gates (--full), and any deploy,
Pages build, or network-crossing job, which are not run locally at all.

Options:
  --with-reading-level  Run readable-or-else locally (same pages/arguments as CI reading-level job).
  --full                Run CI-equivalent heavy gates locally (requires browser tooling).
  NO_DISCLAIMER_SLOP_MODE=block  Promote the plain-language warning to a blocking check.
  --receipt PATH        Write the full-run JSON receipt to PATH (default: .artifacts/preflight-required-checks.json).
  --help                Show this help text.

Notes:
  - --full enables Playwright-based local validation for axe + runtime stray-English.
  - A full run emits a JSON receipt with commands, versions, statuses, timestamps, and git head.
  - CROL_BUILD_DAY defaults to the committed money-open snapshot vintage
    (site/data/money_default_open.json via tools/resolve_preflight_build_day.mjs).
    Set CROL_BUILD_DAY explicitly to override. Time-travel runs still honor
    CITYSCROLL_TEST_TIME_SHIFT_DAYS for the process clock.
EOF
}

run_banner() {
  local check_name="$1"
  local step_name="$2"
  local command="$3"
  echo
  echo "------------------------------------------------------------"
  echo "Required check: $check_name"
  echo "Step: $step_name"
  echo "Command: $command"
  echo "------------------------------------------------------------"
}

run_and_fail() {
  local command="$*"
  local started_at finished_at status
  started_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  status=0
  if "$@"; then
    status=0
  else
    status=$?
  fi
  finished_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  record_command "$command" "$started_at" "$finished_at" "$status"
  if [[ "$status" != "0" ]]; then
    echo "do not open PR yet: failed preflight command: $*"
    exit 1
  fi
}

run_node_test() {
  local node_options="${NODE_OPTIONS:-} --require=$PROJECT_ROOT/tools/test_network.cjs"
  local preload="$PROJECT_ROOT/test/helpers/test_clock_preload.mjs"
  if [[ -n "${CITYSCROLL_TEST_TIME_SHIFT_DAYS:-}" && "$node_options" != *"$preload"* ]]; then
    node_options="${node_options:+$node_options }--import=$preload"
  fi
  NODE_OPTIONS="$node_options" run_and_fail node --test --test-concurrency="$NODE_TEST_CONCURRENCY" "$@"
}

# Run one CI unit family. The body goes in a subshell so that run_and_fail's
# exit ends only this family, matching CI's fail-fast: false matrix: a failure
# in one family must not decide whether the others ever ran.
run_family() {
  local index="$1"
  local name="$2"
  local body="$3"
  echo
  echo "============================================================"
  echo "Unit family ($name)"
  echo "============================================================"
  if ( "$body" ); then
    FAMILY_STATUS[$index]="passed"
  else
    FAMILY_STATUS[$index]="FAILED"
    FAMILY_FAILED=1
  fi
}

# Printed on every exit path, including an early abort, so the log always states
# which required families ran instead of leaving a reader to infer it.
report_family_coverage() {
  local index=0
  local unreached=0
  echo
  echo "------------------------------------------------------------"
  echo "Unit family coverage (mirrors CI job: unit-family)"
  while [[ "$index" -lt "${#PREFLIGHT_UNIT_FAMILIES[@]}" ]]; do
    printf '  %-17s %s\n' "${PREFLIGHT_UNIT_FAMILIES[$index]}" "${FAMILY_STATUS[$index]}"
    if [[ "${FAMILY_STATUS[$index]}" == "not reached" ]]; then
      unreached=1
    fi
    index=$((index + 1))
  done
  if [[ "$unreached" == "1" ]]; then
    echo "  This run ended before every CI-required unit family executed."
    echo "  Treat it as incomplete, not as a pass."
  fi
  echo
  echo "  Not covered by this run, by design:"
  if [[ "$RUN_READING_LEVEL" == "1" ]]; then
    echo "    reading-level ratchet: ran (--with-reading-level)"
  else
    echo "    reading-level ratchet: skipped (CI-required; use --with-reading-level)"
  fi
  if [[ "$RUN_FULL" == "1" ]]; then
    echo "    browser gates (axe, functional): ran (--full)"
  else
    echo "    browser gates (axe, functional): skipped (cost; use --full)"
  fi
  echo "    deploy, Pages build, and network-crossing jobs: never run locally"
  echo "------------------------------------------------------------"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --with-reading-level)
      RUN_READING_LEVEL=1
      ;;
    --full)
      RUN_FULL=1
      ;;
    --receipt)
      shift
      if [[ $# -eq 0 || -z "$1" ]]; then
        echo "--receipt requires a path" >&2
        usage
        exit 1
      fi
      RECEIPT_PATH="$1"
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage
      exit 1
      ;;
  esac
  shift
done

# Keep the receipt writer in the contract runner so a failing command still leaves a
# durable, machine-readable explanation of what ran. Commands are JSONL during the run
# to avoid shell escaping problems, then wrapped in the final receipt below.
COMMAND_LOG="$(mktemp "${TMPDIR:-/tmp}/crol-preflight-commands.XXXXXX")"
LOCAL_EVENT_PATH=""
SERVER_PID=""
SERVER_READY_FILE=""
RECEIPT_WRITTEN=0
PREFLIGHT_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

version_or_unavailable() {
  local value
  value="$("$@" 2>/dev/null | head -1 || true)"
  if [[ -n "$value" ]]; then
    printf '%s' "$value"
  else
    printf 'unavailable'
  fi
}

record_command() {
  local command="$1"
  local started_at="$2"
  local finished_at="$3"
  local status="$4"
  python3 - "$COMMAND_LOG" "$command" "$started_at" "$finished_at" "$status" "$PWD" <<'PY'
import json
import sys

path, command, started_at, finished_at, status, cwd = sys.argv[1:]
with open(path, "a", encoding="utf-8") as handle:
    handle.write(json.dumps({
        "command": command,
        "cwd": cwd,
        "started_at": started_at,
        "finished_at": finished_at,
        "exit_status": int(status),
    }, sort_keys=True) + "\n")
PY
}

cleanup_local_resources() {
  if [[ -n "${SERVER_PID:-}" ]]; then
    kill "$SERVER_PID" 2>/dev/null || true
  fi
  if [[ -n "${SERVER_READY_FILE:-}" ]]; then
    rm -f "$SERVER_READY_FILE"
  fi
  if [[ -n "${LOCAL_EVENT_PATH:-}" ]]; then
    rm -f "$LOCAL_EVENT_PATH"
  fi
}

write_receipt() {
  local exit_status="$1"
  [[ "$RUN_FULL" == "1" ]] || return 0
  [[ "$RECEIPT_WRITTEN" == "1" ]] && return 0
  RECEIPT_WRITTEN=1
  local finished_at
  finished_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  mkdir -p "$(dirname "$RECEIPT_PATH")"
  python3 - "$COMMAND_LOG" "$RECEIPT_PATH" "$PREFLIGHT_STARTED_AT" "$finished_at" "$exit_status" \
    "$RUN_FULL" "$RUN_READING_LEVEL" \
    "$(git rev-parse HEAD 2>/dev/null || printf 'unknown')" \
    "$(version_or_unavailable node --version)" \
    "$(version_or_unavailable python3 --version)" \
    "$(version_or_unavailable bash --version | head -1)" \
    "$(version_or_unavailable git --version)" <<'PY'
import json
import sys

(
    log_path, receipt_path, started_at, finished_at, exit_status,
    full, reading_level, git_head, node_version, python_version,
    bash_version, git_version,
) = sys.argv[1:]
with open(log_path, encoding="utf-8") as handle:
    commands = [json.loads(line) for line in handle if line.strip()]  # source: command JSONL emitted during this preflight run
receipt = {
    "schema": "crol.preflight.required-checks-receipt.v1",
    "started_at": started_at,
    "finished_at": finished_at,
    "exit_status": int(exit_status),
    "mode": {"full": full == "1", "reading_level": reading_level == "1"},
    "git_head": git_head,
    "versions": {
        "node": node_version,
        "python3": python_version,
        "bash": bash_version,
        "git": git_version,
    },
    "commands": commands,
}
with open(receipt_path, "w", encoding="utf-8") as handle:
    json.dump(receipt, handle, indent=2, sort_keys=True)
    handle.write("\n")
PY
  rm -f "$COMMAND_LOG"
  echo "preflight receipt: $RECEIPT_PATH"
}

finish_preflight() {
  local status="$?"
  cleanup_local_resources
  report_family_coverage
  write_receipt "$status"
  exit "$status"
}
trap finish_preflight EXIT

# ---------------------------------------------------------------------------
# CI's `unit-family` job runs the four families below in parallel with
# fail-fast: false, so one family failing never hides whether the others pass.
# This script runs them serially, and gets the same guarantee by running each
# family body in a subshell: run_and_fail's exit ends only that family. Every
# run then prints the coverage summary below, so a reader can always tell which
# CI-required families actually executed rather than inferring it from silence.
# ---------------------------------------------------------------------------
family_static_standards() {
  run_banner "Unit tests (site + worker)" "Syntax + i18n + static lint" \
    "python3 test/standards/{js_syntax,i18n_keys,i18n_refs,i18n_fallback_sync,es_diacritics,i18n_glossary,attribution,link_text,outline_guard,form_border_contrast,nyc_copy_lint,reader_register,public_surface_vocab,claim_first_prediction,page_metadata,brand_identity,no_official_marks,canonical_domain,link_targets,heading_punctuation,genai_disclosure,nl_input_clarity,demo_links}.py"
  run_and_fail python3 test/standards/preflight_unit_family_parity.py
  run_and_fail node tools/audit-required-check-parity.mjs --check
  run_node_test test/browse_inspection_conformance.test.mjs
  run_and_fail python3 test/standards/js_syntax.py
  run_and_fail python3 test/standards/i18n_keys.py
  run_and_fail python3 test/standards/i18n_refs.py
  run_and_fail python3 test/standards/i18n_fallback_sync.py
  run_and_fail python3 test/standards/stray_english.py
  run_and_fail python3 test/standards/es_diacritics.py
  run_and_fail python3 test/standards/i18n_glossary.py
  run_and_fail python3 test/standards/attribution.py
  run_and_fail python3 test/standards/link_text.py
  run_and_fail python3 test/standards/outline_guard.py
  run_and_fail python3 test/standards/form_border_contrast.py
  run_and_fail python3 test/standards/civic_token_contract.py
  run_and_fail python3 test/standards/nyc_copy_lint.py --gate
  run_banner "Accessibility + language gate (plain-language copy)" "No-disclaimer-slop check" \
    "python3 test/standards/no_disclaimer_slop.py --mode ${NO_DISCLAIMER_SLOP_MODE:-warn}"
  run_and_fail python3 test/standards/no_disclaimer_slop.py \
    --mode "${NO_DISCLAIMER_SLOP_MODE:-warn}"
  # The phrase scan above reads source text. This reads what the renderers
  # actually produce, so a diagnostic section or a raw dynamic label that carries
  # no banned phrase still fails. It is always blocking: it asserts structure
  # against bounded fixtures, so it has no calibration period to wait out.
  run_and_fail node tools/resident_copy_boundary.mjs --check
  run_and_fail python3 test/standards/public_surface_vocab.py --gate
  run_and_fail python3 test/standards/claim_first_prediction.py
  run_and_fail node tools/check_public_payload_integrity.mjs
  run_and_fail node tools/check_procurement_index_coherence.mjs
  run_and_fail node tools/check_person_identity_link_ledger.mjs --check
  run_and_fail node tools/check-collapsed-group-labels.mjs
  run_and_fail python3 test/standards/page_metadata.py
  run_and_fail python3 test/standards/brand_identity.py
  run_and_fail python3 test/standards/no_official_marks.py
  run_and_fail python3 test/standards/canonical_domain.py
  run_and_fail python3 test/standards/link_targets.py
  run_and_fail python3 test/standards/heading_punctuation.py
  run_and_fail python3 test/standards/genai_disclosure.py
  run_and_fail python3 test/standards/nl_input_clarity.py
  run_and_fail python3 test/standards/demo_links.py
  run_and_fail python3 test/standards/guide_content.py
  run_and_fail node tools/check_stale_repo_name.mjs
  run_and_fail node tools/agents_router_guard.mjs --check
  run_and_fail node tools/check_refresh_exact_count_assertions.mjs
  run_and_fail node tools/inverse_control_plane_guard.mjs --check --all
  run_and_fail node tools/governance_cutover_receipt.mjs --check
  run_and_fail python3 test/functional/a11y_gate_test.py
  run_and_fail python3 test/functional/ci_waits_test.py
  run_and_fail python3 test/functional/route_response_text_test.py
  run_and_fail python3 test/functional/land_map_visual_parity_receipt_test.py
  run_and_fail python3 test/functional/visual_hygiene_gate_test.py
  run_and_fail node tools/verify_capability_ui_tier1.mjs --self-test
  run_and_fail node tools/verify_capability_ui_tier1.mjs --all
  run_and_fail python3 test/functional/visual_gate_serialized.py --self-test
  run_and_fail python3 test/functional/detail_panel_fixture_test.py
  run_and_fail python3 test/functional/capture_committee_shared_members_walk_test.py
  run_and_fail python3 test/functional/capture_board_land_positions_overflow_test.py
  run_and_fail python3 test/functional/capture_official_colleagues_details_test.py

  run_banner "Unit tests (site + worker)" "Generated-source and read-model check gates" \
    "node tools/generate_source_docs.mjs --check"
  run_and_fail node tools/build_bbl_mappluto_centroids.mjs --check
  run_and_fail node tools/build_land_project_catalog.mjs --check
  run_and_fail node tools/build_land_place_membership.mjs --check
  run_and_fail node tools/land_place_refresh.mjs --check
  run_and_fail node tools/build_land_project_map_points.mjs --check
  run_and_fail node tools/build_land_authority_summary.mjs --check
  run_and_fail node tools/build_council_land_matter_links.mjs --check
  run_and_fail node tools/build_community_board_district_projects.mjs --check
  run_and_fail node tools/build_community_board_land_positions.mjs --check
  run_and_fail node tools/generate_source_docs.mjs --check
  run_and_fail node tools/build_capability_topology.mjs --check
  run_and_fail node tools/generate_integration_client.mjs --check
  run_and_fail node tools/build_served_coverage_snapshot.mjs --check
  run_and_fail node tools/build_agency_entity_publication.mjs --check
  run_and_fail node tools/build_product_updates.mjs --check
  run_and_fail node tools/run_capability_semantic_scout.mjs \
    --fixture test/fixtures/capability_semantic_scout.json \
    --out artifacts/capability-spine/semantic-scout.json \
    --check
  run_and_fail node tools/verify_capability_semantic_scout.mjs \
    artifacts/capability-spine/semantic-scout.json
  run_and_fail node tools/data_source_graph.mjs
  run_and_fail node tools/data_source_graph.mjs --check
  run_and_fail node tools/build_url_migration_map.mjs --check
  run_and_fail node tools/build_money_resident_snapshot.mjs --check
  run_and_fail node tools/build_property_resident_snapshot.mjs --check
  run_and_fail node tools/build_exam_documents.mjs --check
  run_and_fail node tools/build_geography_crosswalks.mjs --check
  run_and_fail node tools/build_following_page.mjs --check
  run_and_fail node tools/build_guide_documents.mjs --check
  run_and_fail node tools/build_guide_review.mjs --check
  run_and_fail node tools/build_data_health_page.mjs --check
  run_and_fail node tools/build_ocp_warehouse_lookup.mjs --check
  run_and_fail node tools/build_zap_warehouse_lookup.mjs --check
  run_and_fail node tools/build_zap_bbl_warehouse_lookup.mjs --check
  run_and_fail node tools/build_e_designation_digest.mjs --check
  run_and_fail node tools/build_later_housing_activity.mjs --check
  run_and_fail node tools/build_doing_business_warehouse_lookup.mjs --check
  run_and_fail node tools/build_sbs_certified_business_directory.mjs --check
  run_and_fail node tools/build_register_shards.mjs --check
  run_and_fail node tools/build_dos_entities_vendor_lookup.mjs --check
  run_and_fail node tools/build_city_record_pin_chain_lookup.mjs --check
  run_and_fail node tools/build_keyword_search_index.mjs --check
  run_and_fail node tools/build_organization_index.mjs --check
  run_and_fail node tools/build_agency_constellation_documents.mjs --check
  run_and_fail node tools/determinism_lint.mjs --check --fixture test/fixtures/determinism-lint
  run_and_fail node tools/depot_rederive.mjs --check
  run_and_fail node tools/validate_beta_flags.mjs
  run_banner "Unit tests (site + worker)" "Wall-clock test lint" \
    "node tools/audit-test-clocks.mjs"
  run_and_fail node tools/audit-test-clocks.mjs
  run_and_fail node tools/determinism_lint.mjs --check
  run_and_fail python3 -m unittest tests.test_diagnostic_card_producer
}

# Same predicate as tools/git-hooks/pre-push `needs_full`: the comparison range
# touches site/. make prepush has no push range, so this also looks at
# origin/main..HEAD plus the index and working tree. --full already means the
# hook saw site/ (or the caller asked for the heavy tier).
preflight_site_paths_changed() {
  if [[ "$RUN_FULL" == "1" ]]; then
    return 0
  fi
  if git rev-parse --verify origin/main >/dev/null 2>&1; then
    local base
    base="$(git merge-base origin/main HEAD 2>/dev/null || true)"
    if [[ -n "$base" ]] && git diff --name-only "${base}..HEAD" 2>/dev/null | grep -qE '^site/'; then
      return 0
    fi
  fi
  if git diff --name-only --cached HEAD 2>/dev/null | grep -qE '^site/'; then
    return 0
  fi
  if git diff --name-only HEAD 2>/dev/null | grep -qE '^site/'; then
    return 0
  fi
  return 1
}

# Clean checkouts omit release-owned shards. Validate both stages whenever
# the directory is present, including a partial or broken local hydration.
preflight_parcel_checks() {
  local dir=site/data/parcel-geography
  if [[ ! -e "$dir" && ! -L "$dir" ]] && node -e '
    const { datasets } = require("./ops/first-class-refresh/r2-data-plane-datasets.json");
    const parcel = datasets.filter(d => d.dataset_id === "parcel-geography");
    process.exit(parcel.length === 1 && parcel[0].git_commit === false ? 0 : 1);
  '; then
    echo "ok parcel geography retired to R2 (git_commit=false), no local snapshot"
    return
  fi
  run_and_fail node tools/build_citywide_parcel_points.mjs --check
  run_and_fail node tools/build_parcel_memberships.mjs --check
}

family_site_node() {
  run_and_fail python3 test/functional/browser_network_test.py
  run_and_fail python3 test/functional/land_network_test.py
  run_and_fail npm ci --ignore-scripts --no-audit --no-fund
  # Config observers consume typed TOML/YAML. Check the same prerequisites CI
  # installs, rather than allowing tests to depend on an incidental environment.
  # The pre-push hook runs this family inside the shared accessibility Python
  # environment; 'make setup-a11y' installs tools/source_verification_requirements.txt there.
  if ! python3 -c 'import sys,tomllib,yaml; assert sys.version_info >= (3,11) and yaml.__version__ == "6.0.3"' >/dev/null 2>&1; then
    echo "Source verification requires Python 3.11+ with PyYAML 6.0.3 (tools/source_verification_requirements.txt)." >&2
    echo "Run 'make setup-a11y' once, then run the preflight through tools/with_local_a11y_python.sh (the pre-push hook already does)." >&2
    exit 2
  fi
  run_banner "PASSPort action-family population gate" "Population accounting and action-family fidelity" \
    "node --test test/passport_action_families.test.mjs"
  run_node_test test/passport_action_families.test.mjs
  run_banner "Unit tests (site + worker)" "Site unit tests + board ontology gates" \
    "node --test test/*.test.mjs"
  # test/live_mcp_canary.test.mjs (CS-10) deliberately crosses public DNS to the
  # deployed production MCP endpoint; CS10_SKIP_LIVE_CANARY tells it to no-op
  # here so this fast local gate stays network-independent (see its own guard
  # and .github/workflows/ci.yml's matching env var).
  CS10_SKIP_LIVE_CANARY=true run_node_test test/*.test.mjs
  run_node_test test/community_board*.test.mjs \
    test/people_organizations_community_boards.test.mjs
  run_and_fail node tools/no_live_external_reads.mjs --check
  run_and_fail node tools/civic_engine_boundary_guard.mjs --check
  run_and_fail node tools/service_tiers_guard.mjs --check
  run_and_fail node tools/build_geocoder_address_index.mjs --check
  preflight_parcel_checks
  run_and_fail node tools/check_pages_bundle_node_builtins.mjs
  # CI's site-node family fails test/card_profile.test.mjs when a new site/
  # module is tracked but missing from the committed sparse patterns. derive
  # --check used to verify only requiredPaths (observed / seed-tree / corpus),
  # so a new include-tree file passed locally. Run the same check the test uses,
  # but only when site/ changed, so the fast tier stays fast.
  if preflight_site_paths_changed; then
    run_banner "Unit tests (site + worker)" "Card-profile declared coverage" \
      "node tools/derive_card_profile.mjs --check"
    run_and_fail node tools/derive_card_profile.mjs --check
  fi
}

family_contract() {
  run_banner "Unit tests (site + worker)" "Site/worker contract tests" \
    "node --test test/contract/*.test.mjs"
  run_node_test test/contract/*.test.mjs
}

family_worker() {
  run_banner "Unit tests (site + worker)" "Worker dependencies + worker unit tests" \
    "node --test (inside worker/)"
  run_and_fail tools/install_worker_dependencies.sh
  cd worker
  run_node_test
}

TEMP_LEAK_UNIT_SNAPSHOT="$PROJECT_ROOT/.artifacts/temp-leak-snapshot-unit.json"
node tools/check_temp_leaks.mjs snapshot --out "$TEMP_LEAK_UNIT_SNAPSHOT"

TRACKED_TREE_UNIT_BASELINE="$PROJECT_ROOT/.artifacts/tracked-working-tree-baseline-unit.txt"
mkdir -p "$PROJECT_ROOT/.artifacts"
run_banner "Unit tests (site + worker)" "Snapshot tracked working tree before families" \
  "node tools/assert_tracked_working_tree_unchanged.mjs --write-baseline"
run_and_fail node tools/assert_tracked_working_tree_unchanged.mjs --write-baseline "$TRACKED_TREE_UNIT_BASELINE"

run_family 0 static-standards family_static_standards
run_family 1 site-node family_site_node
run_family 2 contract family_contract
run_family 3 worker family_worker

run_banner "Unit tests (site + worker)" "Fail closed on leaked temp directories" \
  "node tools/check_temp_leaks.mjs check"
run_and_fail node tools/check_temp_leaks.mjs check --in "$TEMP_LEAK_UNIT_SNAPSHOT" --label unit
rm -f "$TEMP_LEAK_UNIT_SNAPSHOT"

run_banner "Unit tests (site + worker)" "Refuse tracked working-tree residue" \
  "node tools/assert_tracked_working_tree_unchanged.mjs --baseline"
run_and_fail node tools/assert_tracked_working_tree_unchanged.mjs --baseline "$TRACKED_TREE_UNIT_BASELINE"
rm -f "$TRACKED_TREE_UNIT_BASELINE"

if [[ "$FAMILY_FAILED" == "1" ]]; then
  echo
  echo "do not open PR yet: at least one CI-required unit family failed above."
  exit 1
fi

# Owner-controlled run: this is the local pre-push / owner path, never CI, so it
# is not one of the families above and runs only after all four have reported.
# CI supplies no term set, so its identical `--check --all` call inside the
# static-standards family always reports the private-identifier scan as SKIPPED
# and stays credential-free. Here, when an owner-supplied term-set file is
# present, the same check runs again in --private mode against it, so the scan
# reports a real PASS/FAIL instead of SKIPPED. The term set itself is never read
# into a shell variable printed by this script, never logged, and never committed.
PRIVATE_IDENTIFIER_TERMS_FILE="${PRIVATE_IDENTIFIER_TERMS_FILE:-$HOME/.config/estate/private-terms.txt}"
if [[ -f "$PRIVATE_IDENTIFIER_TERMS_FILE" ]]; then
  run_banner "Private-identifier scan (owner-controlled, not a CI family)" "Private mode with the owner-supplied term set" \
    "node tools/inverse_control_plane_guard.mjs --check --all --private --private-identifier-terms <owner-supplied file>"
  run_and_fail node tools/inverse_control_plane_guard.mjs --check --all \
    --private --private-identifier-terms "$PRIVATE_IDENTIFIER_TERMS_FILE"
else
  echo
  echo "Private-identifier scan: no owner-supplied term-set file found; skipping the private-mode gate."
  echo "  Set PRIVATE_IDENTIFIER_TERMS_FILE, or place one at \$HOME/.config/estate/private-terms.txt, to enable it locally."
fi

if [[ "$RUN_READING_LEVEL" == "1" ]]; then
  run_banner "Reading-level ratchet gate (readable-or-else)" "reading-level gate" \
    "python3 test/standards/reading_level.py --root site --mode ratchet --baseline site/reading-level-baseline.json --format gh-annotations"
  if ! command -v readable-or-else >/dev/null 2>&1; then
    run_and_fail python3 -m pip install git+https://github.com/jimdc/readable-or-else.git
  fi
  # Human-authored landing/about pages (start/index.html, about.html) are exempt from mechanical FK gating.
  run_and_fail python3 test/standards/reading_level.py \
    --root site \
    --mode ratchet \
    --baseline site/reading-level-baseline.json \
    --format gh-annotations \
    api.html changelog.html data.html index.html stats.html standards.html
  run_and_fail python3 test/standards/reading_level.py \
    --root site \
    --max-grade 7 \
    --format gh-annotations \
    following/index.html
  run_and_fail node tools/property_a11y_census.mjs \
    --limit 50000 \
    --ratchet-baseline site/property-a11y-ratchet.json \
    --format markdown
  run_and_fail node tools/now_reading_level.mjs \
    --baseline site/now-reading-level-ratchet.json \
    --format markdown
  run_and_fail node tools/near_you_reading_level.mjs \
    --baseline site/near-you-reading-level-ratchet.json \
    --format markdown
else
  echo
  echo "Reading-level ratchet check is CI-required but not run by default."
  echo "Use --with-reading-level to run it locally."
fi

if [[ "$RUN_FULL" == "1" ]]; then
  TEMP_LEAK_FULL_SNAPSHOT="$PROJECT_ROOT/.artifacts/temp-leak-snapshot-full.json"
  node tools/check_temp_leaks.mjs snapshot --out "$TEMP_LEAK_FULL_SNAPSHOT"

  run_banner "Accessibility + language gate (axe on every PR)" "CI-equivalent full accessibility + stray-English runtime" \
    "Python playwright + test/functional/*"
  playwright_requirement="$(<.github/actions/setup-playwright/requirements.txt)"
  playwright_version="${playwright_requirement#playwright==}"
  if ! python3 -c \
    'import importlib.metadata, sys; sys.exit(importlib.metadata.version("playwright") != sys.argv[1])' \
    "${playwright_version}" >/dev/null 2>&1; then
    echo "Full browser preflight requires the pinned Playwright environment." >&2
    echo "Run 'make setup-a11y' once, then use 'make a11y'." >&2
    exit 2
  fi
  run_and_fail python3 -m playwright install --with-deps chromium
  run_banner "Retained browser journeys" "fixture-backed Chromium journeys" \
    "node --test test/browser/*.test.mjs"
  run_node_test test/browser/*.test.mjs
  if node tools/home_cold_load.mjs; then
    run_banner "Performance budgets (local smoke)" "home.cold fixture" \
      "python3 test/performance/verify.py --budgets performance-budgets.json --fixtures test/performance/fixtures --fixture home.cold --site-root site --samples 1"
    run_and_fail python3 test/performance/verify.py \
      --budgets performance-budgets.json \
      --fixtures test/performance/fixtures \
      --fixture home.cold \
      --site-root site \
      --samples 1
  fi
  run_banner "Unit tests (site + worker)" "Optional source-contract/network gates" \
    "node tools/verify_source_contracts.mjs"
  run_and_fail node tools/verify_source_contracts.mjs
  run_and_fail python3 test/functional/capture_qr_share.py --land-canary
  # Agency constellation HTML is gitignored; generate it before the public
  # artifact copy so axe, demo-links, and hash-route checks hit the same
  # static documents as production.
  run_banner "Accessibility + language gate (axe on every PR)" "Build agency constellation HTML artifacts" \
    "node tools/build_agency_constellation_documents.mjs"
  run_and_fail node tools/build_agency_constellation_documents.mjs
  run_and_fail node tools/build_agency_documents.mjs
  if [[ ! -f site/agencies/parks-and-recreation/index.html ]]; then
    echo "preflight: expected site/agencies/parks-and-recreation/index.html after constellation build" >&2
    exit 1
  fi
  run_banner "Accessibility + language gate (axe on every PR)" "Build community board constellation HTML artifacts" \
    "node tools/build_community_board_constellation_documents.mjs"
  run_and_fail node tools/build_community_board_constellation_documents.mjs
  if [[ ! -f site/community-boards/bronx-cb-01/index.html ]]; then
    echo "preflight: expected site/community-boards/bronx-cb-01/index.html after constellation build" >&2
    exit 1
  fi
  run_banner "Accessibility + language gate (axe on every PR)" "Build primary static documents" \
    "tools/prepare_functional_site.sh"
  run_and_fail tools/prepare_functional_site.sh
  run_and_fail python3 test/functional/19_hash_route_focus.py
  run_and_fail python3 test/functional/21_module_dom_equivalence.py
  # Bind atomically to an available port so concurrent local checks cannot replace
  # one another's server. CROL_TEST_PORT remains an explicit debugging override.
  SERVER_READY_FILE="$(mktemp "${TMPDIR:-/tmp}/crol-preflight-site.XXXXXX")"
  python3 tools/local_site_server.py \
    --directory _site \
    --port "${CROL_TEST_PORT:-0}" \
    --ready-file "${SERVER_READY_FILE}" &
  SERVER_PID=$!
  server_up=0
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    if [[ -s "${SERVER_READY_FILE}" ]]; then
      IFS= read -r CROL_BASE < "${SERVER_READY_FILE}"
      if curl -sf -o /dev/null "${CROL_BASE}"; then
        export CROL_BASE
        server_up=1
        break
      fi
    fi
    if ! kill -0 "${SERVER_PID}" 2>/dev/null; then
      echo "preflight: local site server exited before becoming ready" >&2
      exit 1
    fi
    sleep 0.25
  done
  if [[ "${server_up}" != "1" ]]; then
    echo "preflight: timed out waiting for the local site server" >&2
    exit 1
  fi
  echo "preflight: local site ready at ${CROL_BASE}"
  # The handoff file has done its job once the URL is read. Removing it here
  # rather than at exit keeps this run's own scratch out of the leaked-temp
  # window below, which the exit trap would otherwise close too late.
  rm -f "${SERVER_READY_FILE}"
  SERVER_READY_FILE=""
  run_and_fail python3 test/functional/23_mobile_viewport.py
  run_and_fail python3 test/functional/57_root_hash_deeplinks.py
  run_and_fail python3 test/functional/24_geolocation_gesture_gate.py
  run_and_fail python3 test/functional/32_near_you_location.py
  run_and_fail python3 test/functional/59_near_you_location_permission.py
  run_and_fail python3 test/functional/11_accessibility.py
  run_and_fail python3 test/standards/rendered_schema_vocabulary.py
  run_and_fail python3 test/functional/12_language.py
  run_and_fail python3 test/functional/58_language_switcher_early_selection.py
  run_and_fail python3 test/functional/24_notice_document_features.py
  run_and_fail python3 test/functional/14_focus_visible.py
  run_and_fail python3 test/functional/16_external_links.py
  run_and_fail python3 test/functional/30_browse_interaction_grammar.py
  run_and_fail python3 test/functional/30_buyer_contracting_history.py
  run_and_fail python3 tools/capture_browse_interaction_grammar.py --verify-only
  run_banner "Accessibility + language gate (axe on every PR)" "Label-coverage census" \
    "python3 test/standards/label_coverage.py"
  run_and_fail python3 test/standards/label_coverage.py
  run_banner "Accessibility + language gate (axe on every PR)" "Heading-uniqueness + landmark check" \
    "python3 test/standards/heading_uniqueness.py"
  run_and_fail python3 test/standards/heading_uniqueness.py
  # Runtime multi-locale stray-English is not a CI required gate (static lint is).
  # Optional full walk: bash test/functional/run_stray_english_shards.sh
  run_and_fail python3 test/functional/15_rtl.py
  run_and_fail python3 test/functional/16_forecast_discoverability.py
  run_and_fail python3 test/functional/17_default_examples.py
  run_and_fail python3 test/functional/20_demo_links.py
  run_and_fail python3 test/functional/22_same_consolidation.py
  run_and_fail python3 test/functional/25_property_facet_count_parity.py
  run_and_fail python3 test/functional/26_vendor_footprint_scope_count.py
  run_and_fail python3 test/functional/28_agency_scope_links.py
  run_and_fail python3 test/functional/29_snapshot_only_resident_reads.py
  run_and_fail python3 test/functional/31_contract_search_regression.py
  run_and_fail python3 test/functional/33_search_activity_receipt.py
  run_and_fail python3 test/functional/42_search_recent_history.py
  run_and_fail python3 test/functional/34_near_you_surface_switch.py
  run_and_fail python3 test/functional/58_near_you_selected_map_viewport.py
  run_and_fail python3 test/functional/40_land_map_activation.py
  run_and_fail python3 test/functional/41_land_map_marker_join.py
  run_and_fail python3 test/functional/42_land_map_marker_selection.py
  run_and_fail python3 test/functional/43_account_search_history.py
  run_and_fail python3 test/functional/44_land_filter_parity.py
  run_and_fail python3 test/functional/45_land_map_boundary_context.py
  run_and_fail python3 test/functional/46_land_map_mobile_layout.py
  run_and_fail python3 test/functional/49_land_map_accessibility.py
  run_and_fail python3 test/functional/50_land_map_performance_and_failure.py
  run_and_fail python3 test/functional/51_land_map_visual_parity_fixtures.py

  run_banner "Accessibility + language gate (axe on every PR)" "Fail closed on leaked temp directories" \
    "node tools/check_temp_leaks.mjs check"
  run_and_fail node tools/check_temp_leaks.mjs check --in "$TEMP_LEAK_FULL_SNAPSHOT" --label full
  rm -f "$TEMP_LEAK_FULL_SNAPSHOT"
else
  echo
  echo "Skipping full browser gates by default."
  echo "CI runs accessibility + reading-level; Stray-English is the Unit static lint only."
fi
