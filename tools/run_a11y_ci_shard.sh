#!/usr/bin/env bash
set -euo pipefail

if [[ "$#" -ne 2 ]]; then
  echo "usage: tools/run_a11y_ci_shard.sh <shard> <attempt>" >&2
  exit 2
fi

shard="$1"
attempt="$2"
case "$attempt" in
  primary|fresh-runner-retry) ;;
  *)
    echo "unknown accessibility shard attempt: $attempt" >&2
    exit 2
    ;;
esac

: "${RUNNER_TEMP:?RUNNER_TEMP must be set}"
NO_DISCLAIMER_SLOP_MODE="${NO_DISCLAIMER_SLOP_MODE:-warn}"
server_readiness_timeout_seconds="${A11Y_SERVER_READINESS_TIMEOUT_SECONDS:-30}"
server_readiness_grace_seconds="${A11Y_SERVER_READINESS_GRACE_SECONDS:-15}"
source tools/a11y_server_readiness.sh
outer_readiness_timeout_seconds="$(
  a11y_readiness_outer_timeout \
    "$server_readiness_timeout_seconds" \
    "$server_readiness_grace_seconds"
)"
artifact_dir="$RUNNER_TEMP/a11y-pr-shard-${shard}-${attempt}-logs"
shard_log="$artifact_dir/a11y-pr-${shard}-${attempt}.log"
started_epoch="$(date +%s)"
started_iso="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
server_pid=""
mkdir -p "$artifact_dir"
exec > >(tee "$shard_log") 2>&1

finish_shard() {
  local status=$?
  if [[ -n "${server_pid:-}" ]]; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  local finished_epoch
  local finished_iso
  finished_epoch="$(date +%s)"
  finished_iso="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  cat > "$artifact_dir/a11y-pr-${shard}-${attempt}.timing.json" <<EOF
{
  "shard": "$shard",
  "attempt": "$attempt",
  "started_at": "$started_iso",
  "finished_at": "$finished_iso",
  "started_epoch": $started_epoch,
  "finished_epoch": $finished_epoch,
  "duration_seconds": $((finished_epoch - started_epoch)),
  "exit_status": $status
}
EOF
  return "$status"
}
trap finish_shard EXIT

ready_file="$RUNNER_TEMP/a11y-pr-${shard}-${attempt}-ready"
probe_error="$artifact_dir/local-site-probe-error.log"
server_log="$artifact_dir/local-site-server.log"
python3 tools/local_site_server.py \
  --directory _site \
  --port 0 \
  --ready-file "$ready_file" \
  --readiness-timeout "$server_readiness_timeout_seconds" \
  >"$server_log" 2>&1 &
server_pid=$!
a11y_wait_for_local_site \
  "$ready_file" \
  "$probe_error" \
  "$server_log" \
  "$server_pid" \
  "$outer_readiness_timeout_seconds"
local_base="$A11Y_READY_BASE"
export CROL_BASE="$local_base"
export A11Y_LOG_DIR="$artifact_dir/functional-checks"
echo "local site ready at $CROL_BASE"

case "$shard" in
  browser-a11y)
    # Declares "this is the accessibility job" for gates (e.g.
    # test/qr_share.test.mjs) that key their own optional local Playwright
    # coverage off this marker instead of sniffing system python3.
    export CI_A11Y_JOB=1
    # QR dialog/capture coverage is useful diagnostic evidence but is not a
    # merge requirement; the land render canary is required in preflight.
    if ! tools/run_a11y_functional_check.sh qr-share python3 test/functional/capture_qr_share.py --verify-only; then
      echo "::warning::QR share interaction/capture check failed (non-blocking)"
    fi
    tools/run_a11y_functional_check.sh mobile-viewport python3 test/functional/23_mobile_viewport.py
    tools/run_a11y_functional_check.sh question-index python3 test/functional/35_question_index.py
    tools/run_a11y_functional_check.sh near-you-map-wait python3 test/functional/near_you_map_wait.py
    tools/run_a11y_functional_check.sh geolocation-gesture python3 test/functional/24_geolocation_gesture_gate.py
    tools/run_a11y_functional_check.sh reverse-navigation python3 test/functional/52_near_you_reverse_navigation.py
    # Keep axe and its final assertion outside the functional retry wrapper.
    python3 test/functional/11_accessibility.py
    ;;
  routes-focus)
    # Run the 18 read-only routes-focus checks across 2 parallel lanes against the
    # shared local site server so this 4-vCPU shard cuts wall time ~45% without
    # consuming an extra runner slot.
    (
      tools/run_a11y_functional_check.sh hash-route-focus python3 test/functional/19_hash_route_focus.py
      tools/run_a11y_functional_check.sh root-hash-deeplinks python3 test/functional/57_root_hash_deeplinks.py
      tools/run_a11y_functional_check.sh exams-route python3 test/functional/29_exams_route.py
      # Inline-to-module rendered DOM equivalence gate
      tools/run_a11y_functional_check.sh module-dom-equivalence python3 test/functional/21_module_dom_equivalence.py
      tools/run_a11y_functional_check.sh notice-document-features python3 test/functional/24_notice_document_features.py
      tools/run_a11y_functional_check.sh focus-visible python3 test/functional/14_focus_visible.py
      tools/run_a11y_functional_check.sh affordance-roles python3 test/functional/affordance_roles.py
      tools/run_a11y_functional_check.sh demo-links python3 test/functional/20_demo_links.py
      tools/run_a11y_functional_check.sh staffing-consolidation python3 test/functional/22_same_consolidation.py
    ) &
    lane_a_pid=$!
    (
      tools/run_a11y_functional_check.sh property-facet-parity python3 test/functional/25_property_facet_count_parity.py
      tools/run_a11y_functional_check.sh vendor-footprint-scope python3 test/functional/26_vendor_footprint_scope_count.py
      tools/run_a11y_functional_check.sh agency-scope-links python3 test/functional/28_agency_scope_links.py
      tools/run_a11y_functional_check.sh snapshot-only-resident-reads python3 test/functional/29_snapshot_only_resident_reads.py
      tools/run_a11y_functional_check.sh external-links python3 test/functional/16_external_links.py
      tools/run_a11y_functional_check.sh browse-interaction-grammar python3 test/functional/30_browse_interaction_grammar.py
      tools/run_a11y_functional_check.sh sitewide-visual-hygiene python3 test/functional/visual_hygiene_sitewide.py
      python3 tools/capture_browse_interaction_grammar.py --verify-only
      tools/run_a11y_functional_check.sh default-examples python3 test/functional/17_default_examples.py
    ) &
    lane_b_pid=$!
    lane_a_status=0
    lane_b_status=0
    wait "$lane_a_pid" || lane_a_status=$?
    wait "$lane_b_pid" || lane_b_status=$?
    if [[ "$lane_a_status" -ne 0 || "$lane_b_status" -ne 0 ]]; then
      echo "routes-focus parallel lanes failed: lane_a=$lane_a_status lane_b=$lane_b_status" >&2
      exit 1
    fi
    ;;
  language-layout)
    tools/run_a11y_functional_check.sh language python3 test/functional/12_language.py
    tools/run_a11y_functional_check.sh language-switcher-early-selection python3 test/functional/58_language_switcher_early_selection.py
    tools/run_a11y_functional_check.sh rtl python3 test/functional/15_rtl.py
    tools/run_a11y_functional_check.sh forecast-discoverability python3 test/functional/16_forecast_discoverability.py
    ;;
  rendered-census)
    python3 test/standards/no_disclaimer_slop.py \
      --root site --mode "$NO_DISCLAIMER_SLOP_MODE" --format github
    python3 test/standards/no_disclaimer_slop.py \
      --root _site --mode "$NO_DISCLAIMER_SLOP_MODE" --format github
    python3 test/standards/label_coverage.py
    python3 test/standards/rendered_schema_vocabulary.py
    python3 test/standards/heading_uniqueness.py
    ;;
  functional-near-search)
    tools/run_a11y_functional_check.sh route-response-gzip python3 test/functional/60_route_response_gzip.py
    tools/run_a11y_functional_check.sh near-you-location python3 test/functional/32_near_you_location.py
    tools/run_a11y_functional_check.sh near-you-location-permission python3 test/functional/59_near_you_location_permission.py
    tools/run_a11y_functional_check.sh search-activity-receipt python3 test/functional/33_search_activity_receipt.py
    tools/run_a11y_functional_check.sh search-recent-history python3 test/functional/42_search_recent_history.py
    tools/run_a11y_functional_check.sh near-you-surface-switch python3 test/functional/34_near_you_surface_switch.py
    tools/run_a11y_functional_check.sh near-you-selected-map-viewport python3 test/functional/58_near_you_selected_map_viewport.py
    ;;
  functional-procurement-history)
    tools/run_a11y_functional_check.sh buyer-contracting-history python3 test/functional/30_buyer_contracting_history.py
    tools/run_a11y_functional_check.sh contract-search-regression python3 test/functional/31_contract_search_regression.py
    tools/run_a11y_functional_check.sh account-search-history python3 test/functional/43_account_search_history.py
    ;;
  functional-land-interaction)
    tools/run_a11y_functional_check.sh land-render-canary python3 test/functional/capture_qr_share.py --land-canary
    tools/run_a11y_functional_check.sh land-map-activation python3 test/functional/40_land_map_activation.py
    tools/run_a11y_functional_check.sh land-map-marker-join python3 test/functional/41_land_map_marker_join.py
    tools/run_a11y_functional_check.sh land-map-marker-selection python3 test/functional/42_land_map_marker_selection.py
    tools/run_a11y_functional_check.sh land-filter-parity python3 test/functional/44_land_filter_parity.py
    ;;
  functional-land-quality)
    tools/run_a11y_functional_check.sh land-map-boundary-context python3 test/functional/45_land_map_boundary_context.py
    tools/run_a11y_functional_check.sh land-map-mobile-layout python3 test/functional/46_land_map_mobile_layout.py
    tools/run_a11y_functional_check.sh land-map-accessibility python3 test/functional/49_land_map_accessibility.py
    tools/run_a11y_functional_check.sh land-map-performance-failure python3 test/functional/50_land_map_performance_and_failure.py
    tools/run_a11y_functional_check.sh land-map-visual-parity python3 test/functional/51_land_map_visual_parity_fixtures.py
    ;;
  *)
    echo "unknown accessibility shard: $shard" >&2
    exit 1
    ;;
esac
