// Versioned ops contract — the narrow waist between the public worker and private desk.
//
// Machine-readable only. No secrets, no recipient PII, no internal desk HTML.
// Served on authenticated GET /admin/ops-contract (ADMIN_KEY). Public /stats must not
// expose this document.
//
// Desk panels pin min_version and validate fixtures against this schema so hard-coded
// key prefixes, digest modes, and daylog actions cannot drift silently.

import {
  SEARCH_ACTIVITY_ADMIN_PATH,
  SEARCH_ACTIVITY_FAMILIES,
  SEARCH_ACTIVITY_FRONT_DOOR_SCOPES,
  SEARCH_ACTIVITY_OUTCOME_STATES,
  SEARCH_ACTIVITY_RETENTION_DAYS,
} from "../../../capabilities/search_activity.mjs";
import {
  SEARCH_ACTIVITY_DEFAULT_READ_LIMIT,
  SEARCH_ACTIVITY_MAX_READ_LIMIT,
} from "./search_activity.mjs";
import {
  SEARCH_ACTIVITY_FILTERS,
  SEARCH_ACTIVITY_MAX_FILTER_SCAN,
  SEARCH_ACTIVITY_READ_PARAMS,
} from "./search_activity_view.mjs";
import {
  SEARCH_USAGE_FAMILY_APPEARANCE_SEMANTICS,
  SEARCH_USAGE_IDENTITY_NOTE,
  SEARCH_USAGE_MAX_HYDRATE,
  SEARCH_USAGE_MAX_SCAN_KEYS,
  SEARCH_USAGE_OPTIONAL_CUTS,
  SEARCH_USAGE_SCHEMA,
  SEARCH_USAGE_WINDOW_DAYS,
} from "./search_usage.mjs";

import {
  COUNCIL_DISCOVERY_CYCLE_STEPS,
  COUNCIL_DISCOVERY_HEALTH_DEFINITIONS,
  COUNCIL_DISCOVERY_HEALTH_SCHEMA,
} from "./council_discovery_health.mjs";

export const OPS_CONTRACT_VERSION = "1.22.0";
export const OPS_CONTRACT_ID = "ops-contract.v1";

/** Digest delivery / evaluation modes the worker may stamp on receipts and daylogs. */
export const DIGEST_MODES = Object.freeze([
  {
    id: "cron",
    aliases: ["inline"],
    description: "Default daily cron path: process accounts inline in runAlerts().",
  },
  {
    id: "queue",
    aliases: [],
    description: "QUEUE_DIGESTS=true with DIGEST_QUEUE bound: fan-out one job per account.",
  },
  {
    id: "catch_up",
    aliases: [],
    description: "Watermark recovery (admin POST /admin/digest-catchup or DIGEST_CATCH_UP).",
  },
  {
    id: "rollup",
    aliases: [],
    description: "Account-level multi-watch consolidated email (entry kind, not a daylog mode).",
  },
  {
    id: "dry_run",
    aliases: [],
    description: "Evaluation without Resend send (ALERTS_LIVE off, admin rollup dry-run, test-send).",
  },
  {
    id: "shadow_run",
    aliases: [],
    description: "06:00 ET full render against live data; delivery and state advancement disabled.",
  },
]);

export const COUNCIL_DISCOVERY = Object.freeze({
  schema: COUNCIL_DISCOVERY_HEALTH_SCHEMA,
  endpoint: "/admin/council-discovery-health",
  public_visibility: "backstage-only",
  cycle_steps: COUNCIL_DISCOVERY_CYCLE_STEPS,
  metrics: Object.entries(COUNCIL_DISCOVERY_HEALTH_DEFINITIONS).map(([id, definition]) => ({
    id,
    definition,
  })),
  last_known_good:
    "A failed or empty-source Council acquisition retains the last publishable snapshot and reports unavailable or stale. It never publishes zero as complete.",
});

export const DIGEST_SHADOW = Object.freeze({
  contract: "digest-shadow.v1",
  cron_utc: "0 10 * * *",
  status_values: ["STARTED", "READY", "DEGRADED_UPSTREAM", "NEEDS_ATTENTION"],
  endpoint: "/admin/digest-shadow",
  storage: {
    binding: "DB",
    run_table: "digest_shadow_runs",
    preview_table: "digest_shadow_previews",
    rebuild_run_table: "digest_shadow_rebuild_runs",
    rebuild_item_table: "digest_shadow_rebuild_items",
    hold_state_table: "digest_shadow_hold_states",
    hold_override_table: "digest_shadow_hold_overrides",
  },
  redline_fields: ["code", "digest_id", "watch_id", "reason", "evidence"],
  upstream_incident_codes: ["upstream_source_unavailable"],
  redline_codes: [
    "render_error",
    "historical_watch_zero",
    "aggregate_count_collapse",
    "aggregate_count_explosion",
    "count_list_mismatch",
    "broken_digest_link",
  ],
  observation_codes: ["quiet_watermark", "expected_catch_up_explosion", "designed_empty_check_in"],
  monitoring: {
    poll_status: "HTTP 200 when READY or DEGRADED_UPSTREAM; NEEDS_ATTENTION returns HTTP 503 with the JSON body",
    upstream_policy: "A source that did not answer within its retry budget is recorded in upstream_incidents, never in redlines: it names no affected digest, holds no delivery, and reports DEGRADED_UPSTREAM rather than NEEDS_ATTENTION. A source that rejects the query itself stays a redline.",
    trailing_average_basis: "built_digest_items \u2014 new notices plus forecasts over every day-log entry that built a digest, delivered or not, so a held or capped day cannot lower the baseline the next run is judged against",
    trailing_baseline_method: "weekday-matched median of built_digest_items when at least two same-weekday samples exist in the 30-day history; otherwise the median of the last 7 days, so a one-day backlog spike cannot dominate ordinary weekdays",
    quiet_watermark_policy: "A collapse at watermark_fresh with source_candidates at or above the floor is an informational observation, not a redline: the per-watch seen set already holds every candidate. An empty source_candidates stage still redlines.",
    expected_catch_up_explosion_policy: "An aggregate spike above the trailing baseline is an informational observation when owed_drained exceeds content_deduped by the explosion ratio or a preview uses the catch-up subject form. The receipt carries the full selection funnel; fresh-dominant spikes remain aggregate_count_explosion redlines.",
    designed_empty_check_in_policy: "A zero-item watch whose digest is the scheduled heartbeat or weekly check-in is an informational observation, not a historical_watch_zero redline, when the run recorded exactly zero matched rows and the check-in's cadence window covers the watch's last item delivery: that empty email is the designed quiet-span report. A zero-item digest on any other action, an unrecorded matched-row count, or an item delivery inside the current cadence window still redlines.",
    wake: "Scheduled post-rehearsal and post-delivery monitors open or update a repair issue for redlines, missing runs, or open degraded receipts. A quiet-watermark observation does not open or comment an attention issue.",
    rerun: "Authenticated POST /admin/digest-shadow validates and queues a checkpointed rebuild, returns 202 with run_id, and accepts affected_digest_ids to scope the work; GET ?run_id= reports progress and the resulting receipt.",
    delivery_effect: "At 12:45 UTC, only affected_digest_ids still redlined are held from the 13:00 UTC delivery path; unrelated digests remain eligible.",
  },
  hold: {
    contract: "digest-shadow-hold.v1",
    cutoff_utc: "12:45",
    delivery_boundary_utc: "13:00",
    expires_utc: "14:00",
    retry_policy: "three bounded read attempts with 250ms then 1000ms backoff",
    source_retry_policy: "legacy static Socrata watch reads retry transient failures within one 60000ms cancellation deadline spanning response headers, body consumption, and retry waits; other subscription read budgets are unchanged",
    unavailable_policy: "use today's D1 hold only when its immutable result revision matches the current run; without revision-verifiable current state or readable D1 READY history, remain explicitly degraded rather than trusting a mutable fallback or inventing readiness",
    missing_run_policy: "fail open loudly while a READY rehearsal is less than 3 days old; hold all at the 3-day boundary",
    recovery_policy: "Recovery has two distinct paths: a READY rehearsal after a dark-period hold triggers automatic catch-up before normal delivery; current status may project an open SEND_FAIL_OPEN receipt closed only from complete finalized READY evidence for the same run day and result revision after successfully proving no catch-up is pending. That projection preserves the historical receipt and decision, sends nothing, advances no watermarks, and does not claim delivery.",
    degraded_receipt_contract: "digest-shadow-degraded-decision.v1",
    redline_policy: "fail closed only for affected_digest_ids",
    expiry_policy: "fail open after the bounded delivery window",
    override: "Authenticated POST with action=override-hold, digest_ids, and reason",
    successful_rerun: "Authenticated READY rerun clears overrides and releases every digest",
  },
  rebuild_execution: {
    "result_reads": "one raw checkpoint per keyset page; compact shared validation facts",
    "preview_promotion": "D1 SQL copy under summary finalization ownership fence",
    "dead_letter_queue": "crol-digest-shadow-rebuild-dlq",
    "active_claim_grace_minutes": 20,
    "dead_letter_retry_delay_seconds": 600,
    "stale_run_hours": 2,
    "stale_runs_per_scheduled_window": 2,
    "receipt_retry_authority": "D1 nonterminal runs, retried by scheduled reconciliation",
    "partial_expansion": "incomplete manifest cannot certify READY",
    "logging": "personalized dry-run payloads suppressed",
    "residual_limits": [
      "single result size",
      "aggregate metadata and history",
      "shared isolate baseline and concurrent requests",
      "scheduled inline preview accumulation"
    ]
  },
});

/**
 * Daylog entry `action` values the worker writes. `skipped:<reason>` is open-ended;
 * listed skip reasons are the known closed set from alerts/rollup paths.
 */
export const DAYLOG_ACTIONS = Object.freeze([
  { id: "match", description: "Fresh notices included in a send." },
  { id: "heartbeat", description: "Daily quiet liveness email after heartbeatDays of silence." },
  { id: "weekly-empty", description: "Weekly subscription check-in with no fresh notices." },
  { id: "none", description: "No send; still inside quiet window or zero-match row." },
  { id: "catch_up", description: "Watermark-recovery send or catch-up path stamp." },
  { id: "rollup", description: "Account rollup default when no finer action is set." },
  {
    id: "skipped:*",
    description: "Skip prefix; concrete reasons listed under daylog.skip_reasons.",
    pattern: "^skipped:.+",
  },
]);

/** Known skipped: reasons (action becomes `skipped:<reason>`). */
export const DAYLOG_SKIP_REASONS = Object.freeze([
  "paused",
  "weekly",
  "empty",
  "gone",
  "bad-job",
  "no-watermark",
  "malformed-award-watch",
  "award-lookup-failed",
  "shadow-hold",
  "lens:people",
  "lens:money",
  "lens:land",
  "lens:property",
  "lens:rules",
  "lens:meetings",
  "lens:entity",
  "lens:alerts",
]);

/** Fields on a daylog entry (digest:daylog:YYYY-MM-DD). */
export const DAYLOG_ENTRY_FIELDS = Object.freeze([
  { name: "day", type: "string|null", description: "UTC YYYY-MM-DD." },
  { name: "kind", type: "string", description: "subscription | config_watch | rollup." },
  { name: "id", type: "string|null", description: "Masked sub key or account log id; never raw email." },
  { name: "lens", type: "string|null", description: "Watch lens or account for rollup." },
  { name: "query", type: "string|null", description: "Human query label." },
  { name: "email", type: "string|null", description: "Redacted email only." },
  { name: "found", type: "number|null", description: "All query matches this run (incl. already-seen)." },
  { name: "noticeCount", type: "number", description: "New notices included in a send." },
  { name: "noticeIds", type: "string[]", description: "Public City Record request ids (capped)." },
  { name: "noticeLinks", type: "string[]", description: "cityscroll.org/notices/<id> deep links." },
  { name: "action", type: "string|null", description: "See daylog.actions." },
  {
    name: "traffic_class",
    type: "string|null",
    description: "Daylog recovery class: null (daily) or catch_up. Not usage traffic_class.",
  },
  { name: "sent", type: "boolean", description: "True when Resend accepted a live send." },
  { name: "dryRun", type: "boolean", description: "True when evaluated but not live-sent." },
  { name: "capped", type: "boolean", description: "Deferred by per-run or daily send caps." },
  { name: "zeroMatch", type: "boolean", description: "Explicit zero-match / quiet row." },
  { name: "error", type: "string|null", description: "Error message when processing failed." },
  { name: "forecasts", type: "number", description: "Forecast cards attached to the email." },
  { name: "sections", type: "array|undefined", description: "Rollup nested section summaries." },
  { name: "sendUnits", type: "number", description: "Send-cap units (rollup = 1)." },
  {
    name: "verdict",
    type: "object|undefined",
    description: "Named outcome { class, reason } from watch_verdict (classes: off, blocked, held, idle, delivered, failed); absent on entries written before the field existed. A stored class quiet reads as idle.",
  },
]);

/** Daylog envelope fields. */
export const DAYLOG_ENVELOPE_FIELDS = Object.freeze([
  { name: "day", type: "string" },
  { name: "ranAt", type: "string", description: "ISO timestamp of the run." },
  { name: "updatedAt", type: "string|undefined", description: "Set on queue merges." },
  { name: "live", type: "boolean" },
  { name: "mode", type: "string", description: "inline | queue | catch_up (see digest_modes aliases)." },
  { name: "entryCount", type: "number" },
  { name: "sentCount", type: "number" },
  { name: "zeroSendCount", type: "number" },
  { name: "totalNotices", type: "number" },
  {
    name: "shadowHoldDecision",
    type: "object|null",
    description: "Collapsed degraded-path or recovery receipt for the send-safety quiet line.",
  },
  { name: "entries", type: "array" },
]);

/**
 * Authenticated /admin/stats metric paths operators care about.
 * exclude_developer_traffic: true when developer/debug traffic must not inflate the count.
 */
export const STATS_METRICS = Object.freeze([
  {
    path: "subscriptions.active",
    source: "SUBS list scan",
    exclude_developer_traffic: true,
    description: "Active (non-paused) watches, excluding developer/test accounts.",
  },
  {
    path: "subscriptions.accounts",
    source: "SUBS list scan",
    exclude_developer_traffic: true,
    description: "Distinct emails with at least one active watch.",
  },
  {
    path: "digests.sent_today",
    source: "ALERT_STATE sendcount:<day>",
    exclude_developer_traffic: true,
    description: "Live digest emails accepted today (UTC).",
  },
  {
    path: "digests.sent_last7d",
    source: "ALERT_STATE sendcount:*",
    exclude_developer_traffic: true,
    description: "Live digest emails in the rolling 7-day window.",
  },
  {
    path: "digests.sent_all_time",
    source: "ALERT_STATE stats:alltime:digest + hist recovery",
    exclude_developer_traffic: true,
    description: "All-time live digests with recovered pre-era history folded in.",
  },
  {
    path: "digests.catch_up_sent_today",
    source: "ALERT_STATE stats:digest_catchup:<day>",
    exclude_developer_traffic: true,
    description: "Watermark-recovery sends today (separate from daily trend).",
  },
  {
    path: "digests.catch_up_sent_all_time",
    source: "ALERT_STATE stats:alltime:digest_catchup",
    exclude_developer_traffic: true,
    description: "All-time catch-up sends.",
  },
  {
    path: "digests.lagging_subs",
    source: "SUBS + lastsent:*",
    exclude_developer_traffic: true,
    description: "Count of watches whose lastsent lags ≥ 2 days (no PII).",
  },
  {
    path: "digests.last_run",
    source: "ALERT_STATE digest:run:latest",
    exclude_developer_traffic: false,
    description: "Durable cron receipt (mode, sent, skipped_reason).",
  },
  {
    path: "digest_clicks",
    source: "ALERT_STATE stats:click:*",
    exclude_developer_traffic: true,
    description: "Count-only /r/ digest link follows.",
  },
  {
    path: "feeds.fetches_last7d",
    source: "ALERT_STATE stats:feed:*",
    exclude_developer_traffic: true,
    description: "Origin feed fetches (edge cache hits not counted).",
  },
  {
    path: "batch.calls_last7d",
    source: "ALERT_STATE stats:batch:*",
    exclude_developer_traffic: true,
    description: "Saved-search batch checks.",
  },
  {
    path: "shared_investigations.created_last7d",
    source: "ALERT_STATE stats:share:*",
    exclude_developer_traffic: true,
    description: "Investigation share creations.",
  },
  {
    path: "nl_search",
    source: "NL_METER",
    exclude_developer_traffic: true,
    description: "Natural-language search meter (Haiku).",
  },
  {
    path: "usage.*",
    source: "Analytics Engine + ALERT_STATE dual-write",
    exclude_developer_traffic: true,
    description: "First-party aggregate events; production traffic_class only.",
  },
  {
    path: "mcp_usage.*",
    source: "USAGE_ANALYTICS MCP taxonomy + authenticated /admin/stats fold",
    exclude_developer_traffic: true,
    description: "Machine-protocol observations on POST /mcp; production observation_class only in product totals; developer/canary/probe kept as separate classes.",
  },
  {
    path: "search_executions.windows.*.completed",
    source: "ALERT_STATE search:exec: accepted execution receipts",
    exclude_developer_traffic: true,
    description: "Completed visible searches per window, one per accepted production execution.",
  },
  {
    path: "search_executions.windows.*.outcomes.*",
    source: "ALERT_STATE search:exec: accepted execution receipts",
    exclude_developer_traffic: true,
    description: "Terminal states of those executions; they sum to completed for the window.",
  },
  {
    path: "search_executions.windows.*.recognition.*",
    source: "ALERT_STATE search:exec: accepted execution receipts",
    exclude_developer_traffic: true,
    description: "Recognized vs unrecognized executions; they sum to completed for the window.",
  },
  {
    path: "search_executions.windows.*.unique_visitors",
    source: "ALERT_STATE search:exec: accepted execution receipts",
    exclude_developer_traffic: true,
    description: "Distinct browsers that completed a search. Not a person count, never summed with accounts.",
  },
  {
    path: "search_executions.windows.*.recognized_accounts",
    source: "ALERT_STATE search:exec: accepted execution receipts",
    exclude_developer_traffic: true,
    description: "Distinct recognized subscribers that completed a search. Not a person count.",
  },
  {
    path: "search_executions.windows.*.family_appearances.*",
    source: "ALERT_STATE search:exec: accepted execution receipts",
    exclude_developer_traffic: true,
    description: "Executions that rendered at least one row in the family. Not a row count.",
  },
  {
    path: "search_executions.optional_cuts.*",
    source: "Landed history / account / handoff signals only",
    exclude_developer_traffic: true,
    description: "Reports available:false with a reason until a landed signal can measure it; never a zero.",
  },
]);

/** Dedicated field-performance contract. This is separate from usage.* and /admin/stats. */
export const PERFORMANCE_CONTRACT = Object.freeze({
  contract: "cityscroll.admin.performance.v1",
  version: "1.0.0",
  endpoint: "/admin/performance",
  method: "GET",
  auth: "ADMIN_KEY",
  cache_control: "private, no-store",
  source: "RUM_ANALYTICS through the Worker-owned bounded query adapter",
  credential_boundary: "Analytics Engine account and read credentials remain server-side and are never response fields.",
  query: {
    windows: ["24h", "7d", "30d", "90d"],
    filters: ["surface", "component", "metric", "device", "nav", "delivery", "release"],
    comparison: "current-vs-previous",
    arbitrary_sql: false,
    arbitrary_dimensions: false,
    arbitrary_groupings: false,
  },
  states: [
    "available",
    "partial",
    "insufficient_sample",
    "no_data",
    "uninstrumented",
    "unclassified",
    "unavailable",
  ],
  response: {
    distributions: ["p50", "p75", "p95"],
    distribution_rule: "Present only when the window is complete and retained sampled rows meet the configured floor; an insufficient_sample record names its reason (window_partial or below_floor); missing values are never encoded as zero.",
    counts: ["sampled_count", "estimated_count"],
    sampling: "Cloudflare weighted adaptive sampling; sampled_count determines sufficiency.",
    comparison: "Equal-length previous window with absolute and relative changes when both distributions are sufficient.",
    daily_series: "UTC-day rows bounded by the selected window and adapter limits.",
    inventory: ["catalog", "coverage", "freshness", "data_health"],
  },
  consumer_handoff: {
    owner_repository: "cityscroll-internal",
    integration_status: "separate_cross_repository_deliverable",
    manifest: "data/desk-contract-fixtures/desk-consumer-contract.v1.json",
    reference_response: "worker/test/fixtures/admin_performance_available.v1.json",
    edge_states: "worker/test/fixtures/admin_performance_states.v1.json",
    acceptance_test: "worker/test/admin_performance_consumer_contract.test.mjs",
    views: [
      "overview",
      "surface_detail",
      "phase_decomposition",
      "architecture_coverage",
      "telemetry_health",
    ],
  },
});

/** Admin and operator-auth routes. */
export const ADMIN_ROUTES = Object.freeze([
  {
    path: "/admin/cost-control-probe",
    methods: ["POST"],
    auth: "COST_CONTROL_PROBE",
    description: "Bounded private production-cost rehearsal with workload-bound inputs and no retained observations.",
  },
  {
    path: "/admin/ops-contract",
    methods: ["GET"],
    auth: "ADMIN_KEY",
    description: "This contract document (versioned JSON).",
  },
  {
    path: "/admin/performance",
    methods: ["GET"],
    auth: "ADMIN_KEY",
    description: "Private versioned field-performance distributions, coverage, freshness, and data health.",
  },
  {
    path: "/admin/stats",
    methods: ["GET"],
    auth: "ADMIN_KEY",
    description: "Private product activity, subscriptions, and delivery operations (JSON or ?view=html). The JSON body additively carries receipt-derived completed-search statistics in search_executions; every earlier field keeps its meaning. The HTML view adds receipt-backed Search activity.",
  },
  {
    path: "/admin/owed-backlog",
    methods: ["GET"],
    auth: "ADMIN_KEY",
    description: "Read-only owed digest items grouped by subscriber, with delivery state and next schedule.",
  },
  {
    path: "/admin/owed-cancel",
    methods: ["POST"],
    auth: "ADMIN_KEY",
    description: "Cancel owed digest items for explicitly named subscribers at or after a required first_owed_at floor; dry run by default and never touches delivered rows.",
  },
  {
    path: "/admin/next-digest-preview",
    methods: ["GET"],
    auth: "ADMIN_KEY",
    description: "Read-only exact next scheduled digest preview, indexed by subscriber id or address; no send or state advancement.",
  },
  {
    path: "/admin/digest-backfill",
    methods: ["POST"],
    auth: "ADMIN_KEY",
    description: "No-send enqueue of the exact first carry-forward payload after explicit delivery-coverage reconciliation.",
  },
  {
    path: "/admin/subs",
    methods: ["GET"],
    auth: "ADMIN_KEY",
    description: "Signup roster with full address and sub key; recovered / pending-enrollment / enrolled / confirmed / test lifecycle (JSON or ?view=html).",
  },
  {
    path: "/admin/delivery-holds",
    methods: ["GET"],
    auth: "ADMIN_KEY",
    description: "Read-only Desk view of the send-boundary hold facts. Distinguishes provider suppression, operator hold, combined, unavailable, stale, and ambiguous. Unknown or stale authority is not eligible. Roster detail is private no-store; summary view and this contract omit addresses. Does not write, release holds, or send mail.",
  },
  {
    path: "/admin/watch-seen-membership",
    methods: ["GET", "POST"],
    auth: "ADMIN_KEY",
    description: "Read-only per-watch seen-set size and membership for a supplied id list. Does not dump stored ids, subscriber addresses, or watch filters; never writes KV or D1.",
  },
  {
    path: "/admin/watch-log",
    methods: ["GET"],
    auth: "ADMIN_KEY",
    description: "Watch lifecycle events (days window).",
  },
  {
    path: "/admin/watch-log/enrich",
    methods: ["POST"],
    auth: "ADMIN_KEY",
    description: "Retrofit thin watch-log events from live SUBS.",
  },
  {
    path: "/admin/feedback",
    methods: ["GET"],
    auth: "ADMIN_KEY",
    description: "Stored feedback rows (operator inbox). Read-only; writes use /admin/report-adjudication.",
  },
  {
    path: "/admin/search-activity",
    methods: ["GET"],
    auth: "ADMIN_KEY",
    description: "Private search-execution receipts, newest first and bounded by limit, filterable only by retained receipt fields. Production and developer receipts read from disjoint prefixes; never served publicly or on /stats.",
  },
  {
    path: "/admin/report-adjudication",
    methods: ["GET", "POST"],
    auth: "ADMIN_KEY",
    description: "Private report adjudication: bounded verdicts with actor, time, evidence, and scope. POST never auto-applies a civic correction.",
  },
  {
    path: "/admin/possibly-same",
    methods: ["GET", "POST"],
    auth: "ADMIN_KEY",
    description: "False-split desk review (entity resolution).",
  },
  {
    path: "/admin/pin-family-verify",
    methods: ["GET", "POST"],
    auth: "ADMIN_KEY",
    description: "PIN-family Checkbook ↔ PASSPort contract-id review; GET lists genuinely-ambiguous pairs with evidence, POST writes a same-contract or related-instrument verdict.",
  },
  {
    path: "/admin/digest-rollup",
    methods: ["GET"],
    auth: "ADMIN_KEY",
    description: "Dry-run account digest for ?email= (no Resend).",
  },
  {
    path: "/admin/digest-shadow",
    methods: ["GET", "POST"],
    auth: "ADMIN_KEY",
    description: "GET reads the rehearsal, hold state, rendered preview, or checkpointed rebuild status; GET also accepts the read-only SHADOW_STATUS_KEY. POST queues a checkpointed rebuild after repair or synchronously overrides named affected digest holds (ADMIN_KEY only).",
  },
  {
    path: "/admin/ops-alert",
    methods: ["POST"],
    auth: "ADMIN_KEY",
    description: "Private relay for operational alarms into Desk and the bounded repair queue. Routine findings and repair judgments do not send email; only a validated production-emergency incident is email eligible, with D1 ownership and provider idempotency keyed by its canonical signature. Scheduler and served-artifact guards must supply workflow, source revision, a validated run link and a validated raw-receipt link, otherwise the relay refuses with 400.",
  },
  {
    path: "/admin/reliability/digest",
    methods: ["GET"],
    auth: "ADMIN_KEY",
    description: "Digest dead-man check including consecutive-delivery watermark staleness and mail-leg receipts; returns 503 and GitHub-red when unhealthy. Findings are recorded in Desk and offered to the bounded repair queue without routine operations email.",
  },
  {
    path: "/admin/reliability/scheduler",
    methods: ["POST", "GET"],
    auth: "ADMIN_KEY",
    description: "POST records one external scheduler heartbeat and accepts it only with concrete workflow, run identity, source revision and cycle result; an unattributable heartbeat is rejected with 400 and never stored. POST with cycle=desk-publication records the Desk evidence-publication heartbeat on the same route and store without replacing the scheduler heartbeat. GET reports scheduler liveness, Desk publication liveness, and mail-leg receipts as separate legs and returns 503 when unhealthy; findings carry the observing workflow, run link, source revision and this route as the raw receipt, remain Desk-only, and are held as evidence failures when that evidence is absent.",
  },
  {
    path: "/admin/reliability/mail",
    methods: ["GET"],
    auth: "ADMIN_KEY",
    description: "Mail-leg receipt health. Inbound subscriptions and their canary retired on 2026-09-08; residual mail is receipt-only and old canary state cannot fail health. GET returns 503 for rejected emergency operations sends or late and failed delivery probes after the first receipt. Routine reliability findings are Desk-only, while subscriber and product outbound delivery is unchanged. The Gmail forward leg remains unprobed.",
  },
  {
    path: "/admin/mail-probe",
    methods: ["GET"],
    auth: "ADMIN_KEY",
    description: "The newest 30 received delivery probes with subject, HTML, transit time and sender checks.",
  },
  {
    path: "/admin/reliability/mail-quota",
    methods: ["GET", "POST"],
    auth: "ADMIN_KEY",
    description: "GET reads the provider daily quota and records a Desk warning or outage. POST runs a labeled quota drill and optionally checks a reserved recipient at the welcome boundary without sending mail.",
  },
  {
    path: "/admin/digest-send-test",
    methods: ["POST"],
    auth: "OPERATOR_PROBE",
    description: "Evaluate one allowlisted address without delivering; advanceState opt-in. live:true is refused: an operator key cannot authorize an inbox test.",
  },
  {
    path: "/admin/desk/release/review",
    methods: ["POST"],
    auth: "DESK_OWNER_ASSERTION",
    description: "Owner only. Opens one short-lived single-use review bound to the exact sender, subject, bodies, item ids, audience, consent and hold reading, cadence and edition time. Refused as not activated: the deployed Worker wires no edition reader.",
  },
  {
    path: "/admin/desk/release/test",
    methods: ["POST"],
    auth: "DESK_OWNER_ASSERTION",
    description: "Owner only. Consumes the review token for one test to the configured owner inbox; the request cannot name a recipient and a test never authorizes release. Refused as not activated: the deployed Worker wires no transport.",
  },
  {
    path: "/admin/desk/release/confirm",
    methods: ["POST"],
    auth: "DESK_OWNER_ASSERTION",
    description: "Owner only. Needs a fresh signed confirmation naming the version digest, audience count and successful test receipt, with message, audience and holds unchanged. Refused as not activated: the deployed Worker wires no release operation.",
  },
  {
    path: "/admin/desk/release/audit",
    methods: ["GET"],
    auth: "DESK_OWNER_ASSERTION",
    description: "Owner only. Private hash-chained decision log with chain verification. Carries digests, counts, the verified actor subject and request ids; never an address, subject, body or credential.",
  },
  {
    path: "/admin/desk/release/summary",
    methods: ["GET"],
    auth: "ADMIN_KEY",
    description: "Read-only team view of owner decisions: counts by action and outcome, review states and chain integrity. No actor, request id, receipt, version or review id.",
  },
  {
    path: "/admin/desk/recovery-hold/release",
    methods: ["POST"],
    auth: "DESK_OWNER_ASSERTION",
    description: "Owner only. Names the pending recovery decision, records no catch-up, a short edition, or a full drain plus the owed-cancel receipt on the append-only ledger, then deletes the recovery marker. A request without a valid owner assertion is refused and the marker stays.",
  },
  {
    path: "/admin/digest-catchup",
    methods: ["POST"],
    auth: "ADMIN_KEY",
    description: "Watermark recovery for lagging subscriptions.",
  },
  {
    path: "/admin/suggest-refresh",
    methods: ["POST"],
    auth: "ADMIN_KEY",
    description: "On-demand suggestion-chip validation (cron pipeline).",
  },
  {
    path: "/admin/meeting-outcomes-refresh",
    methods: ["POST"],
    auth: "ADMIN_KEY",
    description: "On-demand Council meeting-outcomes materialization and Legistar source_records dual-write (cron pipeline).",
  },
  {
    path: "/admin/zap-outcomes-refresh",
    methods: ["POST"],
    auth: "ADMIN_KEY",
    description: "On-demand Land ZAP outcomes prewarm for sell-facing project_ids (cron pipeline).",
  },
  {
    path: "/admin/passport-ingest",
    methods: ["POST"],
    auth: "ADMIN_KEY",
    description: "Rebuild PASSPort Public product tables and dual-write observations.",
  },
  {
    path: "/admin/passport-ingest-meta",
    methods: ["GET"],
    auth: "ADMIN_KEY",
    description: "Read PASSPort D1 ingest-meta acquisition receipts without fetching the publisher.",
  },
  {
    path: "/admin/source-health-receipts",
    methods: ["GET"],
    auth: "ADMIN_KEY",
    description: "List latest source-health acquisition receipts retained in worker state.",
  },
  {
    path: "/admin/council-discovery-health",
    methods: ["GET"],
    auth: "ADMIN_KEY",
    description: "Operator Council-discovery population health: upcoming, standalone, exactly-joined, collection-suppressed, truncated, and last-successful-observation. Not served on public /stats.",
  },
  {
    path: "/usage",
    methods: ["GET"],
    auth: "USAGE_KEY",
    description: "Read-only Haiku spend report (NL_METER). Not the public ops contract.",
  },
  {
    path: "/stats",
    methods: ["GET"],
    auth: "none",
    description: "Public corpus and coverage aggregates only — no product usage fields.",
  },
]);

export const AUTH_CLASSES = Object.freeze([
  {
    id: "ADMIN_KEY",
    presentation: ["?key=", "Authorization: Bearer"],
    fail_closed: "404 until secret is configured; 401 on wrong key",
    description: "Shared operator secret for /admin/* read and recovery routes.",
  },
  {
    id: "COST_CONTROL_PROBE",
    presentation: ["Authorization: Bearer"],
    fail_closed: "404 when ADMIN_KEY is absent or credentials are invalid",
    description: "ADMIN_KEY bearer authentication for the private production-cost rehearsal.",
  },
  {
    id: "DESK_OWNER_ASSERTION",
    presentation: ["Authorization: DeskAssertion"],
    fail_closed: "404 and no store access until DESK_OWNER_POLICY is set; 401 on an unverified assertion; 403 for any subject other than the single configured owner",
    description: "Short-lived single-use ES256 assertion signed by the Desk service and bound to the method, path, body digest and request id. Verified against public keys in the injected owner policy. No operator key, identity header or cookie is accepted.",
  },
  {
    id: "OPERATOR_PROBE",
    presentation: ["?key=", "Authorization: Bearer"],
    fail_closed: "404 until ADMIN_KEY or ANALYTICS_DEV_KEY is set; 401 on wrong key",
    description: "Accepts ADMIN_KEY or ANALYTICS_DEV_KEY (digest-send-test probe).",
  },
  {
    id: "SHADOW_STATUS_KEY",
    presentation: ["?key=", "Authorization: Bearer"],
    fail_closed: "404 until SHADOW_STATUS_KEY (or ADMIN_KEY) is set; 401 on wrong key; POST /admin/digest-shadow always requires ADMIN_KEY",
    description: "Read-only secret accepted only on GET /admin/digest-shadow. Lets an ops proxy read the rehearsal status without ADMIN_KEY custody.",
  },
  {
    id: "USAGE_KEY",
    presentation: ["?key=", "Authorization: Bearer", "X-Usage-Key"],
    fail_closed: "404 until secret is configured; 401 on wrong key",
    description: "Read-only /usage Haiku meter report for external briefings.",
  },
  {
    id: "ANALYTICS_DEV_KEY",
    presentation: ["HMAC token via X-CROL-Analytics-Dev", "also operator probe key"],
    fail_closed: "Invalid tokens count as production traffic; never a response oracle",
    description:
      "Signs short-lived developer-exclusion tokens for POST /events. Also accepted as "
      + "operator probe on digest-send-test. Configure with wrangler secret put ANALYTICS_DEV_KEY "
      + "(min 32 chars). Never commit the secret.",
  },
  {
    id: "Access",
    presentation: ["Cloudflare Access (or equivalent) in front of private desk"],
    fail_closed: "Desk-side only; this worker does not enforce Access JWTs on /admin/*",
    description:
      "Optional edge gate for private operator UIs. Worker auth remains ADMIN_KEY / probe keys.",
  },
]);

/** KV namespaces and key-prefix semantics (no values, no secrets). */
export const KV_NAMESPACES = Object.freeze([
  {
    binding: "ALERT_STATE",
    prefixes: [
      { prefix: "digest:daylog:", semantics: "Per-UTC-day send log JSON for desk correctness." },
      { prefix: "digest:run:", semantics: "Per-day and latest daily-run receipts." },
      { prefix: "digest:catchup:", semantics: "Catch-up run receipts (latest + per day)." },
      { prefix: "digest:shadow:degraded:", semantics: "Send-time degraded-policy receipts and recovery status." },
      { prefix: "seen:", semantics: "Per-watch seen notice id set (watermark adjacent)." },
      { prefix: "lastsent:", semantics: "Per-watch last live-send UTC day (delivery watermark)." },
      { prefix: "sendcount:", semantics: "Per-day live send counter (caps + /stats)." },
      { prefix: "stats:", semantics: "Aggregate outcome counters (day, alltime, cat, catday)." },
      { prefix: "hist:", semantics: "Day series for digests / watches gauges." },
      { prefix: "watchlog:", semantics: "Watch lifecycle events (day + latest)." },
      { prefix: "award:", semantics: "External award cache meta." },
      { prefix: "fc:", semantics: "Forecast cache keys." },
      { prefix: "ops:digest:", semantics: "Digest shadow/delivery watchdog receipts." },
      { prefix: "ops:scheduler:", semantics: "External scheduler heartbeat." },
      { prefix: "ops:alert:", semantics: "Deduped operations-alert fingerprints." },
      { prefix: "ops:mail:", semantics: "Inbound worker-consumer and outbound operations-mailbox receipts." },
      { prefix: "search:exec:", semantics: "Production search-execution receipts; time-descending keys, KV-expired at the retention window." },
      { prefix: "search:exec-dev:", semantics: "Developer-classified search-execution receipts; disjoint from production reads." },
    ],
  },
  {
    binding: "SUBS",
    prefixes: [
      { prefix: "sub:", semantics: "Confirmed watch records (email + lens + filter + freq)." },
      { prefix: "pins:", semantics: "Opaque actor pin store (session sync); id is not email." },
      { prefix: "inv:", semantics: "Shared investigation snapshots (bounded TTL)." },
      { prefix: "rl:", semantics: "Rate-limit counters (addr / IP day keys)." },
      { prefix: "search-history:", semantics: "A recognized account's own recent searches, keyed by derived subscriber id; resident-readable through /search-history only, never an operator surface." },
    ],
  },
  {
    binding: "NL_METER",
    prefixes: [
      { prefix: "m:nl:", semantics: "Per-day natural-language search call counts." },
      { prefix: "stats:", semantics: "All-time / category NL search counters when used." },
    ],
  },
  {
    binding: "FEEDBACK",
    prefixes: [
      { prefix: "fb:", semantics: "Stored feedback rows for /admin/feedback." },
      { prefix: "adj:state:", semantics: "Private report adjudication state keyed by report id." },
      { prefix: "adj:cmd:", semantics: "Idempotency pointers for report adjudication commands." },
    ],
  },
]);

/** Runtime feature flags (env vars / bindings). */
export const FEATURE_FLAGS = Object.freeze([
  {
    name: "QUEUE_DIGESTS",
    values: ["true", "unset"],
    description: "When true and DIGEST_QUEUE is bound, daily fan-out uses queue mode.",
  },
  {
    name: "DIGEST_CATCH_UP",
    values: ["1", "true", "unset"],
    description: "One-shot cron catch-up; prefer POST /admin/digest-catchup for operator control.",
  },
  {
    name: "ALERTS_LIVE",
    values: ["true", "false", "unset"],
    description: "When not true, digests evaluate as dry_run (no Resend).",
  },
  {
    name: "DIGEST_QUEUE",
    values: ["binding", "unset"],
    description: "Cloudflare Queue binding required for queue mode.",
  },
  {
    name: "DIGEST_SHADOW_QUEUE",
    values: ["binding", "unset"],
    description: "Cloudflare Queue binding required for asynchronous checkpointed digest-shadow rebuilds.",
  },
  {
    name: "rollup",
    values: ["always-on"],
    description:
      "Account rollup is code-path default when an email has >1 active watch — not an env flag.",
  },
  {
    name: "ANALYTICS_ENVIRONMENT",
    values: ["production", "preview", "development", "unset"],
    description: "Usage writes only when exactly production (plus USAGE_ANALYTICS binding).",
  },
  {
    name: "CIVIC_TIME_EVENT_WRITE",
    values: ["true", "false", "unset"],
    description:
      "When true, append civic-time event envelopes to D1 civic_time_events after Money "
      + "lifecycle attach. Default off (false/unset): pure adapter seam only, no durable writes.",
  },
]);

/**
 * Usage / daylog traffic classes.
 * Daylog recovery uses catch_up; first-party events use production|developer.
 */
export const TRAFFIC_CLASSES = Object.freeze({
  usage: [
    {
      id: "production",
      description: "Real visitor / subscriber traffic. Included only in authenticated /admin/stats usage cuts.",
    },
    {
      id: "developer",
      description:
        "Debug traffic: valid X-CROL-Analytics-Dev exclusion, non-production "
        + "ANALYTICS_ENVIRONMENT, or explicit emitUsageEvent traffic_class. Excluded from "
        + "private production metrics.",
    },
  ],
  daylog: [
    {
      id: null,
      description: "Normal daily drip (omit or null traffic_class).",
    },
    {
      id: "catch_up",
      description: "Watermark recovery or multi-day lag stamp; desk correctnessCheck exempts.",
    },
  ],
});

export const USAGE_TRAFFIC_CLASSES = Object.freeze(["production", "developer"]);

/** Signup lifecycle states on the SL-01 ops-visibility surface (`GET /admin/subs`). */
export const SIGNUP_LIFECYCLE_CONTRACT = Object.freeze({
  contract: "cityscroll.signup_lifecycle.v1",
  projector: "worker/src/lib/subscriptions.mjs#signupLifecycleFromRecord",
  summary: "worker/src/lib/subscriptions.mjs#summarizeSignupLifecycle",
  endpoint: "/admin/subs",
  html_view: "?view=html",
  states: [
    {
      id: "recovered",
      status: "pending-enrollment",
      category: "recovered_pending",
      description: "Recovered from deprecated double opt-in; intermediate until a digest day after the recovery watermark.",
    },
    {
      id: "enrolled",
      status: "enrolled",
      category: "enrolled",
      description: "Recovered signup after a later digest day, or an ordinary watch.",
    },
    {
      id: "confirmed",
      status: "confirmed",
      category: "confirmed",
      description: "Topicless homepage intent or other confirmed-state record.",
    },
    {
      id: "test",
      status: "test",
      category: "test",
      description: "Developer/e2e account; excluded from real enrollment and digest delivery.",
    },
  ],
  response_fields: [
    "signup_lifecycle",
    "recoveredPendingCount",
    "enrolledCount",
    "confirmedSubs",
    "recoveredPending",
    "enrolled",
    "developerTestAccounts",
  ],
});

/**
 * Search activity on the Product Activity desk surface (`GET /admin/stats?view=html`)
 * and its authenticated JSON representation (`GET /admin/search-activity`).
 *
 * The offered filter vocabulary is closed and every entry names the retained fields
 * behind it. Publishing it here is what makes "only stored-field filters are
 * offered" checkable by a consumer rather than a claim in prose: a filter that
 * cannot name a receipt field does not belong on this surface.
 */
export const SEARCH_ACTIVITY_CONTRACT = Object.freeze({
  contract: "cityscroll.search_execution.v1",
  version: "1.1.0",
  endpoint: SEARCH_ACTIVITY_ADMIN_PATH,
  desk_surface: "/admin/stats?view=html#search-activity-heading",
  desk_renderer: "worker/src/admin.mjs#renderSearchActivityPanel",
  projector: "worker/src/lib/search_activity_view.mjs#buildSearchActivityDeskModel",
  cache_control: "private, no-store",
  reruns_historical_queries: false,
  outcome_states: SEARCH_ACTIVITY_OUTCOME_STATES,
  result_families: SEARCH_ACTIVITY_FAMILIES,
  // Added in 1.1.0: the front-door narrowing the execution actually requested.
  // A receipt stored before this scope existed carries none and means "all".
  front_door_scopes: SEARCH_ACTIVITY_FRONT_DOOR_SCOPES,
  retention_days: SEARCH_ACTIVITY_RETENTION_DAYS,
  default_read_limit: SEARCH_ACTIVITY_DEFAULT_READ_LIMIT,
  max_read_limit: SEARCH_ACTIVITY_MAX_READ_LIMIT,
  max_filter_scan: SEARCH_ACTIVITY_MAX_FILTER_SCAN,
  read_params: SEARCH_ACTIVITY_READ_PARAMS,
  filters: SEARCH_ACTIVITY_FILTERS.map(({ key, backing_fields, description }) => ({
    key,
    backing_fields,
    description,
  })),
  unsupported_filter_response: "HTTP 400 unsupported-filter; an unknown parameter is never silently ignored",
  identity_fields: ["visitor_id", "subscriber_id", "account_label", "recognition"],
  identity_note:
    "Browser visitor, recognized subscriber, and network observation stay separate fields; "
    + "a later recognized receipt never rewrites an earlier anonymous one.",
});

/**
 * Completed-search usage statistics inside the private stats body
 * (`GET /admin/stats` → `search_executions`).
 *
 * Additive to this contract and to that response: every field that existed before it
 * keeps its name, its source, and its meaning. Its purpose here is to make the counting
 * rules checkable by a consumer — what one count means, what is excluded and by which
 * mechanism, which reconciliation must hold, and which cuts have no landed signal yet
 * and therefore report unavailable rather than zero.
 */
export const SEARCH_USAGE_CONTRACT = Object.freeze({
  contract: SEARCH_USAGE_SCHEMA,
  version: "1.0.0",
  response_field: "search_executions",
  endpoint: "/admin/stats",
  desk_surface: "/admin/stats?view=html#completed-searches-heading",
  desk_renderer: "worker/src/admin.mjs#renderCompletedSearchesPanel",
  projector: "worker/src/lib/search_usage.mjs#foldSearchUsage",
  cache_control: "private, no-store",
  event_authority: "Accepted production search-execution receipts (cityscroll.search_execution.v1).",
  counting_rule:
    "One accepted production execution increments exactly one completed count per window it falls in.",
  identity: {
    field: "execution_fingerprint",
    derivation:
      "SHA-256 over the browser-owned execution facts plus the resolved visitor identity; "
      + "a duplicate intake repeats them, a reload does not.",
    reload_is_new_execution: true,
    duplicate_intake_is_new_execution: false,
  },
  excluded_by_construction: [
    "Developer and e2e traffic — classified by ANALYTICS_ENVIRONMENT plus the developer-exclusion secret and stored under the disjoint search:exec-dev: prefix this read never lists.",
    "Rejected intake — refused by the receipt contract before storage.",
    "Duplicate intake of one execution — folded onto the earliest instant the store learned of it.",
    "Input events (nl_search, search_run) — a different question, reported separately and never merged.",
  ],
  windows: SEARCH_USAGE_WINDOW_DAYS,
  window_boundary:
    "Inclusive UTC day buckets ending at the generated instant, matching the established private windows. "
    + "A receipt at exactly the opening midnight is inside the window.",
  outcome_states: SEARCH_ACTIVITY_OUTCOME_STATES,
  reconciliation: "matched + partial + empty + unavailable = completed, and recognized + unrecognized = completed, for every window.",
  result_families: SEARCH_ACTIVITY_FAMILIES,
  family_appearance_semantics: SEARCH_USAGE_FAMILY_APPEARANCE_SEMANTICS,
  identity_measures: [
    { id: "unique_visitors", counts: "distinct visitor_id" },
    { id: "recognized_accounts", counts: "distinct subscriber_id on recognized executions" },
  ],
  identity_note: SEARCH_USAGE_IDENTITY_NOTE,
  privacy:
    "Counts only. Query text, result rows, visitor ids, subscriber ids, and account labels stay on the "
    + "separately authenticated Search activity surface and never appear in this aggregate.",
  scan_bounds: { key_ceiling: SEARCH_USAGE_MAX_SCAN_KEYS, hydrate_ceiling: SEARCH_USAGE_MAX_HYDRATE },
  optional_cuts: SEARCH_USAGE_OPTIONAL_CUTS.map(({ id, label, requires, unavailable_reason }) => ({
    id,
    label,
    requires,
    unavailable_reason,
    reports_zero_when_unavailable: false,
  })),
});

/**
 * Build the v1 ops contract document (pure, no I/O, no secrets).
 * @param {{ generated_at?: string }} [opts]
 */
export function buildOpsContract(opts = {}) {
  return {
    contract: OPS_CONTRACT_ID,
    version: OPS_CONTRACT_VERSION,
    generated_at: opts.generated_at || new Date().toISOString(),
    min_compatible_version: "1.0.0",
    note:
      "Machine-readable ops contract for desk panels. No secrets. Not served on public /stats.",
    digest_modes: DIGEST_MODES,
    digest_shadow: DIGEST_SHADOW,
    council_discovery: COUNCIL_DISCOVERY,
    daylog: {
      kv_key_pattern: "digest:daylog:YYYY-MM-DD",
      actions: DAYLOG_ACTIONS,
      skip_reasons: DAYLOG_SKIP_REASONS,
      entry_fields: DAYLOG_ENTRY_FIELDS,
      envelope_fields: DAYLOG_ENVELOPE_FIELDS,
      traffic_class: TRAFFIC_CLASSES.daylog,
    },
    stats_metrics: STATS_METRICS,
    performance: PERFORMANCE_CONTRACT,
    signup_lifecycle: SIGNUP_LIFECYCLE_CONTRACT,
    search_activity: SEARCH_ACTIVITY_CONTRACT,
    search_usage: SEARCH_USAGE_CONTRACT,
    admin_routes: ADMIN_ROUTES,
    auth_classes: AUTH_CLASSES,
    kv_namespaces: KV_NAMESPACES,
    feature_flags: FEATURE_FLAGS,
    traffic_class: {
      usage: TRAFFIC_CLASSES.usage,
      daylog: TRAFFIC_CLASSES.daylog,
      developer_key:
        "ANALYTICS_DEV_KEY — signs X-CROL-Analytics-Dev tokens; also operator probe for "
        + "digest-send-test. USAGE_KEY is separate (Haiku /usage report only).",
    },
  };
}

/** Stable JSON for fixture commits (sorted keys not required; fixed field order from builder). */
export function opsContractJson(opts = {}) {
  return `${JSON.stringify(buildOpsContract(opts), null, 2)}\n`;
}

/**
 * Normalize a usage traffic_class. Unknown / missing → production.
 * @param {unknown} value
 * @returns {"production"|"developer"}
 */
export function normalizeUsageTrafficClass(value) {
  const v = String(value || "").trim().toLowerCase();
  return v === "developer" ? "developer" : "production";
}

/**
 * Every closed daylog action id the worker is allowed to write (for test coverage).
 * Open-ended skipped:* is represented by the pattern entry.
 */
export function closedDaylogActionIds() {
  return DAYLOG_ACTIONS.filter((a) => !a.pattern).map((a) => a.id);
}

/**
 * Validate that a set of action strings is covered by the contract vocabulary.
 * @param {Iterable<string>} actions
 * @returns {{ ok: boolean, unknown: string[] }}
 */
export function validateDaylogActionsCovered(actions) {
  const unknown = [];
  for (const raw of actions) {
    const a = String(raw || "");
    if (!a) continue;
    if (a.startsWith("skipped:")) continue; // open-ended prefix is contracted
    if (closedDaylogActionIds().includes(a)) continue;
    unknown.push(a);
  }
  return { ok: unknown.length === 0, unknown };
}
