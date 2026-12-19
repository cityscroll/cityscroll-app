/**
 * Durable private search telemetry (v2): WCW executions and interactions into D1.
 *
 * Covers the v2 contract (strict validation, all nine interaction actions, size
 * bounds), the Worker-owned identity rules (full account label only from a
 * server-verified session; spoofed identity refused), five-layer traffic
 * classification, and the migration's indefinite-retention shape (no TTL column,
 * no purge trigger), run against node:sqlite through a minimal D1-shaped wrapper.
 *
 * verify: node --test worker/test/wcw_search_telemetry.test.mjs
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { signToken } from "optin-token";

import {
  SEARCH_ACTIVITY_MAX_REQUEST_BYTES,
  SEARCH_EXECUTION_V2_SCHEMA,
  SEARCH_INTERACTION_ACTIONS,
  SEARCH_INTERACTION_V2_SCHEMA,
  SEARCH_TELEMETRY_MAX_TOP_RESULTS,
  SEARCH_TELEMETRY_WORKER_OWNED_FIELDS,
  isSearchTelemetryV2Submission,
  normalizeSearchExecutionV2Submission,
  normalizeSearchInteractionV2Submission,
} from "../../capabilities/search_activity.mjs";
import { handleSearchActivity } from "../src/search_activity.mjs";
import {
  classifySearchTelemetryTraffic,
  fullAccountLabel,
  isWellFormedVisitorId,
} from "../src/lib/search_activity.mjs";
import { sessionPayload } from "../src/lib/session.mjs";
import { deriveSubscriberId } from "../src/lib/subscriptions.mjs";
import { withPinnedClock } from "../../test/helpers/test_clock.mjs";

const MIGRATION = readFileSync(new URL("../migrations/0044_wcw_search_telemetry.sql", import.meta.url), "utf8");
const INTAKE_URL = "https://api.cityscroll.org/search-activity";
const ORIGIN = "https://cityscroll.org";
const DEV_SECRET = "developer-exclusion-secret-at-least-32-chars";
const TOKEN_SECRET = "token-secret-for-session-cookies-0123456789";
const SESSION_ID = "sess_0123456789abcdef";
const EXECUTION_ID = "exec_0123456789abcdef";

function wrapD1(sqlite) {
  return {
    prepare(sql) {
      let args = [];
      const statement = {
        bind(...values) { args = values; return statement; },
        async run() { return sqlite.prepare(sql).run(...args); },
        async first() { return sqlite.prepare(sql).get(...args) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
      };
      return statement;
    },
  };
}

function freshDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(MIGRATION);
  return { sqlite, db: wrapD1(sqlite) };
}

function telemetryEnv(overrides = {}) {
  const { sqlite, db } = freshDb();
  return {
    sqlite,
    env: {
      ANALYTICS_ENVIRONMENT: "production",
      ANALYTICS_DEV_KEY: DEV_SECRET,
      TOKEN_SECRET,
      DB: db,
      ...overrides,
    },
  };
}

function execution(overrides = {}) {
  return {
    schema: SEARCH_EXECUTION_V2_SCHEMA,
    surface: "wincitywork_live",
    execution_id: EXECUTION_ID,
    occurred_at: "2026-12-01T15:30:00.000Z",
    search_session_id: SESSION_ID,
    seq_index: 0,
    prev_execution_id: null,
    ms_since_prev: null,
    query: { raw: "Bodega Cat  ", normalized: "bodega cat" },
    active_filters: { borough: "bronx", status: ["open", "planned"] },
    has_profile_codes: true,
    sort_mode: "relevance",
    outcome: "matched",
    total_count: 42,
    open_cr_count: 10,
    open_pp_count: 5,
    planned_count: 3,
    semantic_active: true,
    expanded_terms: ["pest control", "rodent"],
    top_results: [
      { notice_id: "20261201001", rank: 1, match_tier: "exact" },
      { notice_id: "20261201002", rank: 2, match_tier: "semantic" },
    ],
    latency_ms: 180,
    ...overrides,
  };
}

function interaction(action = "click_notice", overrides = {}) {
  return {
    schema: SEARCH_INTERACTION_V2_SCHEMA,
    kind: "interaction",
    event_id: `evt_${action.replace(/_/g, "-")}_0123456789`,
    execution_id: EXECUTION_ID,
    search_session_id: SESSION_ID,
    occurred_at: "2026-12-01T15:30:05.000Z",
    action,
    notice_id: "20261201001",
    rank_position: 1,
    dwell_ms: 4200,
    target_meta: { lane: "open" },
    ...overrides,
  };
}

function intake(body, headers = {}) {
  return new Request(INTAKE_URL, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

// Developer tokens are checked against the Worker's clock, so the test that mints
// one pins that clock to this instant and mints the token from the same value.
const PINNED_NOW = "2026-12-01T15:30:06.000Z";

function devToken(secret = DEV_SECRET, nowMs = Date.parse(PINNED_NOW)) {
  const timestamp = Math.floor(nowMs / 1000);
  const signature = createHmac("sha256", secret)
    .update(`crol-analytics-dev-exclusion\n${timestamp}`)
    .digest("base64url");
  return `v1.${timestamp}.${signature}`;
}

async function sessionCookie(email) {
  const token = await signToken(TOKEN_SECRET, sessionPayload(email), { ttlSeconds: 3600 });
  return `cs_session=${token}`;
}

function executions(sqlite) {
  return sqlite.prepare("SELECT * FROM wcw_search_executions ORDER BY received_at").all();
}

function interactions(sqlite) {
  return sqlite.prepare("SELECT * FROM wcw_search_interactions ORDER BY event_id").all();
}

// ---------------------------------------------------------------- migration shape

test("the migration creates both tables and the four required execution indexes", () => {
  const { sqlite } = freshDb();
  const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
  assert.ok(tables.includes("wcw_search_executions"));
  assert.ok(tables.includes("wcw_search_interactions"));

  const columns = sqlite.prepare("PRAGMA table_info(wcw_search_executions)").all().map((row) => row.name);
  for (const column of [
    "execution_id", "received_at", "occurred_at", "traffic_class", "surface", "visitor_id",
    "subscriber_id", "account_label", "search_session_id", "seq_index", "prev_execution_id",
    "ms_since_prev", "query_raw", "query_normalized", "active_filters_json", "has_profile_codes",
    "sort_mode", "outcome", "total_count", "open_cr_count", "open_pp_count", "planned_count",
    "semantic_active", "expanded_terms_json", "top_results_json", "latency_ms",
  ]) assert.ok(columns.includes(column), `missing execution column ${column}`);

  const interactionColumns = sqlite.prepare("PRAGMA table_info(wcw_search_interactions)").all().map((row) => row.name);
  for (const column of [
    "event_id", "execution_id", "search_session_id", "occurred_at", "received_at", "traffic_class",
    "action", "notice_id", "rank_position", "dwell_ms", "target_meta_json",
  ]) assert.ok(interactionColumns.includes(column), `missing interaction column ${column}`);

  const indexColumns = (name) => sqlite.prepare(`PRAGMA index_info(${name})`).all().map((row) => row.name);
  const indexes = sqlite.prepare("PRAGMA index_list(wcw_search_executions)").all()
    .filter((row) => row.origin === "c")
    .map((row) => indexColumns(row.name).join(","));
  for (const expected of [
    "surface,traffic_class,received_at",
    "search_session_id,seq_index",
    "subscriber_id,received_at",
    "outcome,received_at",
  ]) assert.ok(indexes.includes(expected), `missing execution index on (${expected})`);

  const interactionIndexes = sqlite.prepare("PRAGMA index_list(wcw_search_interactions)").all()
    .filter((row) => row.origin === "c")
    .map((row) => indexColumns(row.name).join(","));
  assert.ok(interactionIndexes.includes("execution_id"), "interactions are indexed by execution_id");
});

test("retention is indefinite: no trigger, no TTL or expiry column, no DELETE", () => {
  const { sqlite } = freshDb();
  const triggers = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all();
  assert.deepEqual(triggers, [], "the migration defines no trigger at all");
  for (const table of ["wcw_search_executions", "wcw_search_interactions"]) {
    const columns = sqlite.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
    assert.ok(!columns.some((name) => /ttl|expir|purge|retention|delete/i.test(name)), `${table} carries no expiry column`);
  }
  const statements = MIGRATION.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
  assert.doesNotMatch(statements, /\b(TRIGGER|DELETE|DROP|expires_at|ttl)\b/i);
});

// ---------------------------------------------------------------- contract validation

test("a valid WCW execution is accepted and normalized", () => {
  const result = normalizeSearchExecutionV2Submission(execution());
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.value.surface, "wincitywork_live");
  assert.equal(result.value.query.raw, "Bodega Cat");
  assert.deepEqual(result.value.client_flags, { webdriver: false, non_live: false, demo: false });
  assert.equal(normalizeSearchExecutionV2Submission(execution({ surface: "cityscroll_search" })).ok, true);
  assert.equal(normalizeSearchExecutionV2Submission(execution({ query: { raw: "", normalized: "" } })).ok, true,
    "a filter-only browse is still an execution");
});

test("all nine interaction actions are accepted, and an unknown action is refused", () => {
  assert.equal(SEARCH_INTERACTION_ACTIONS.length, 9);
  for (const action of SEARCH_INTERACTION_ACTIONS) {
    const result = normalizeSearchInteractionV2Submission(interaction(action));
    assert.equal(result.ok, true, `${action}: ${result.reason}`);
    assert.equal(result.value.action, action);
  }
  for (const action of ["click", "delete_all", "", null, "CLICK_NOTICE"]) {
    assert.deepEqual(normalizeSearchInteractionV2Submission(interaction("click_notice", { action })),
      { ok: false, reason: "action" });
  }
});

test("v2 bodies route to the v2 contract; v1 bodies never do", () => {
  assert.equal(isSearchTelemetryV2Submission(execution()), true);
  assert.equal(isSearchTelemetryV2Submission(interaction()), true);
  assert.equal(isSearchTelemetryV2Submission({ kind: "interaction" }), true);
  assert.equal(isSearchTelemetryV2Submission({ schema: "cityscroll.search_execution.v1", surface: "x" }), false);
  assert.equal(isSearchTelemetryV2Submission([]), false);
});

test("malformed and oversized v2 payloads are refused rather than trimmed", () => {
  const cases = [
    [execution({ surface: "elsewhere" }), "surface"],
    [execution({ execution_id: "short" }), "execution_id"],
    [execution({ search_session_id: "has spaces in it!!" }), "search_session_id"],
    [execution({ seq_index: -1 }), "seq_index"],
    [execution({ prev_execution_id: EXECUTION_ID }), "prev_execution_id"],
    [execution({ outcome: "great" }), "outcome"],
    [execution({ outcome: "empty" }), "outcome"],
    [execution({ total_count: 1 }), "total_count"],
    [execution({ latency_ms: 1.5 }), "latency_ms"],
    [execution({ occurred_at: "yesterday" }), "occurred_at"],
    [execution({ extra: 1 }), "unknown_field"],
    [execution({ active_filters: { nested: { deep: true } } }), "active_filters"],
    [execution({ active_filters: { blob: Array.from({ length: 50 }, () => "x".repeat(200)) } }), "active_filters"],
    [execution({ expanded_terms: Array.from({ length: 41 }, (_, index) => `t${index}`) }), "expanded_terms"],
    [execution({ top_results: [{ notice_id: "a", rank: 2 }] }), "top_results"],
    [execution({
      total_count: 100,
      top_results: Array.from({ length: SEARCH_TELEMETRY_MAX_TOP_RESULTS + 1 }, (_, index) => ({ notice_id: `n${index}`, rank: index + 1 })),
    }), "too_many_results"],
    [execution({ client_flags: { webdriver: "yes" } }), "client_flags"],
    [interaction("click_notice", { event_id: "x" }), "event_id"],
    [interaction("click_notice", { rank_position: 0 }), "rank_position"],
    [interaction("click_notice", { dwell_ms: -5 }), "dwell_ms"],
    [interaction("click_notice", { target_meta: { blob: "x".repeat(201) } }), "target_meta"],
    [interaction("click_notice", { schema: SEARCH_EXECUTION_V2_SCHEMA }), "schema"],
  ];
  for (const [body, reason] of cases) {
    const result = body.kind === "interaction"
      ? normalizeSearchInteractionV2Submission(body)
      : normalizeSearchExecutionV2Submission(body);
    assert.deepEqual(result, { ok: false, reason }, JSON.stringify(body).slice(0, 160));
  }
});

test("every Worker-owned identity field is refused when a client submits it", () => {
  for (const field of SEARCH_TELEMETRY_WORKER_OWNED_FIELDS) {
    assert.deepEqual(normalizeSearchExecutionV2Submission(execution({ [field]: "spoof@example.org" })),
      { ok: false, reason: "worker_owned_field" }, field);
    assert.deepEqual(normalizeSearchInteractionV2Submission(interaction("click_notice", { [field]: "x" })),
      { ok: false, reason: "worker_owned_field" }, field);
  }
});

// ---------------------------------------------------------------- intake: storage + identity

test("a signed-in WCW execution stores the full account label from cs_session", async () => {
  const { env, sqlite } = telemetryEnv();
  const email = "Owner.Person@Example.org";
  const response = await handleSearchActivity(intake(execution(), { Cookie: await sessionCookie(email) }), env);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { ok: true });

  const [row] = executions(sqlite);
  assert.equal(row.account_label, "owner.person@example.org", "the label is the full address, not a redaction");
  assert.ok(!row.account_label.includes("…"));
  assert.equal(row.subscriber_id, await deriveSubscriberId(email));
  assert.ok(isWellFormedVisitorId(row.visitor_id));
  assert.equal(row.surface, "wincitywork_live");
  assert.equal(row.traffic_class, "production");
  assert.equal(row.query_raw, "Bodega Cat");
  assert.equal(row.query_normalized, "bodega cat");
  assert.equal(row.has_profile_codes, 1);
  assert.equal(row.semantic_active, 1);
  assert.equal(row.total_count, 42);
  assert.equal(row.open_cr_count, 10);
  assert.equal(row.open_pp_count, 5);
  assert.equal(row.planned_count, 3);
  assert.deepEqual(JSON.parse(row.active_filters_json), { borough: "bronx", status: ["open", "planned"] });
  assert.deepEqual(JSON.parse(row.expanded_terms_json), ["pest control", "rodent"]);
  assert.deepEqual(JSON.parse(row.top_results_json), [
    { notice_id: "20261201001", rank: 1, match_tier: "exact" },
    { notice_id: "20261201002", rank: 2, match_tier: "semantic" },
  ]);
  assert.equal(row.latency_ms, 180);
});

test("an anonymous execution stores no account, and a forged session is not an account", async () => {
  const { env, sqlite } = telemetryEnv();
  await handleSearchActivity(intake(execution()), env);
  const forged = await signToken("some-other-secret-entirely-0123456789", sessionPayload("victim@example.org"), { ttlSeconds: 3600 });
  await handleSearchActivity(intake(execution({ execution_id: "exec_forged_session_00" }), { Cookie: `cs_session=${forged}` }), env);
  const rows = executions(sqlite);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.account_label, null);
    assert.equal(row.subscriber_id, null);
  }
});

test("a client-supplied account label, subscriber or visitor is refused and never stored", async () => {
  const { env, sqlite } = telemetryEnv();
  const cookie = await sessionCookie("real@example.org");
  for (const [field, value] of [
    ["account_label", "ceo@example.org"],
    ["subscriber_id", "subscriber:deadbeef"],
    ["visitor_id", "v1_spoofed"],
    ["traffic_class", "production"],
  ]) {
    const response = await handleSearchActivity(intake(execution({ [field]: value }), { Cookie: cookie }), env);
    assert.equal(response.status, 400, field);
    assert.deepEqual(await response.json(), { ok: false, reason: "worker_owned_field" });
  }
  assert.equal(executions(sqlite).length, 0, "a spoofed body is never persisted");
});

test("interactions store against their execution, idempotently on event_id", async () => {
  const { env, sqlite } = telemetryEnv();
  await handleSearchActivity(intake(execution()), env);
  for (const action of SEARCH_INTERACTION_ACTIONS) {
    const response = await handleSearchActivity(intake(interaction(action)), env);
    assert.equal(response.status, 202, action);
  }
  // A retried beacon repeats its event id and is absorbed, not double-counted.
  await handleSearchActivity(intake(interaction("click_notice")), env);
  await handleSearchActivity(intake(execution()), env);

  const rows = interactions(sqlite);
  assert.equal(rows.length, 9);
  assert.deepEqual(new Set(rows.map((row) => row.action)), new Set(SEARCH_INTERACTION_ACTIONS));
  for (const row of rows) {
    assert.equal(row.execution_id, EXECUTION_ID);
    assert.equal(row.search_session_id, SESSION_ID);
    assert.equal(row.traffic_class, "production");
    assert.deepEqual(JSON.parse(row.target_meta_json), { lane: "open" });
  }
  assert.equal(executions(sqlite).length, 1);

  const unknown = await handleSearchActivity(intake(interaction("click_notice", { action: "scrape", event_id: "evt_unknown_action_00" })), env);
  assert.equal(unknown.status, 400);
  assert.equal(interactions(sqlite).length, 9);
});

test("an oversized v2 body is refused before it is parsed", async () => {
  const { env, sqlite } = telemetryEnv();
  const huge = JSON.stringify(execution({ sort_mode: "x".repeat(SEARCH_ACTIVITY_MAX_REQUEST_BYTES) }));
  const response = await handleSearchActivity(intake(huge), env);
  assert.equal(response.status, 413);
  assert.equal(executions(sqlite).length, 0);
});

test("v2 intake fails soft with 202 when D1 is missing or the write fails", async () => {
  const { env } = telemetryEnv({ DB: undefined });
  const missing = await handleSearchActivity(intake(execution()), env);
  assert.equal(missing.status, 202);
  assert.deepEqual(await missing.json(), { ok: false, reason: "not-configured" });

  const broken = {
    prepare() { return { bind() { return { run: async () => { throw new Error("D1 down"); } }; } }; },
  };
  const failed = await handleSearchActivity(intake(execution()), { ...env, DB: broken });
  assert.equal(failed.status, 202);
  assert.deepEqual(await failed.json(), { ok: false, reason: "store-failed" });
});

// ---------------------------------------------------------------- traffic classification

test("traffic_class: developer for a valid dev token or a non-production runtime", () => withPinnedClock(PINNED_NOW, async () => {
  const { env, sqlite } = telemetryEnv();
  await handleSearchActivity(intake(execution({ execution_id: "exec_dev_token_000001" }), { "X-CROL-Analytics-Dev": devToken() }), env);
  await handleSearchActivity(intake(execution({ execution_id: "exec_bad_token_000001" }), {
    "X-CROL-Analytics-Dev": devToken("wrong-secret-but-long-enough-here"),
  }), env);
  const staging = telemetryEnv({ ANALYTICS_ENVIRONMENT: "staging" });
  await handleSearchActivity(intake(execution()), staging.env);

  const byId = Object.fromEntries(executions(sqlite).map((row) => [row.execution_id, row.traffic_class]));
  assert.equal(byId.exec_dev_token_000001, "developer");
  assert.equal(byId.exec_bad_token_000001, "production", "an invalid token counts as ordinary traffic");
  assert.equal(executions(staging.sqlite)[0].traffic_class, "developer");
  assert.ok(executions(sqlite).every((row) => row.received_at === PINNED_NOW), "received_at is the Worker's clock");
}));

test("traffic_class: synthetic for webdriver, non-live and demo flags; tagged, not dropped", async () => {
  const { env, sqlite } = telemetryEnv();
  for (const flag of ["webdriver", "non_live", "demo"]) {
    const response = await handleSearchActivity(intake(execution({
      execution_id: `exec_flag_${flag.replace("_", "-")}_000000`,
      client_flags: { [flag]: true },
    })), env);
    assert.equal(response.status, 202, flag);
  }
  await handleSearchActivity(intake(interaction("pogo_back", { client_flags: { webdriver: true } })), env);
  await handleSearchActivity(intake(execution({ execution_id: "exec_headless_ua_000000" }), {
    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/131.0.0.0 Safari/537.36",
  }), env);

  const rows = executions(sqlite);
  assert.equal(rows.length, 4, "synthetic traffic is stored so logging can be verified");
  for (const row of rows) assert.equal(row.traffic_class, "synthetic", row.execution_id);
  assert.equal(interactions(sqlite)[0].traffic_class, "synthetic");
});

test("traffic_class: a configured test operator is developer traffic", async () => {
  const { env, sqlite } = telemetryEnv({ ANALYTICS_TEST_OPERATOR_EMAILS: "tester@example.org, other@example.org" });
  await handleSearchActivity(intake(execution(), { Cookie: await sessionCookie("Tester@Example.org") }), env);
  await handleSearchActivity(intake(execution({ execution_id: "exec_ordinary_reader_0" }), {
    Cookie: await sessionCookie("reader@example.org"),
  }), env);
  const byId = Object.fromEntries(executions(sqlite).map((row) => [row.execution_id, row.traffic_class]));
  assert.equal(byId[EXECUTION_ID], "developer");
  assert.equal(byId.exec_ordinary_reader_0, "production");
});

test("the classifier's layer order is explicit and production is the only fallback", () => {
  const base = { environment: "production" };
  assert.equal(classifySearchTelemetryTraffic(base), "production");
  assert.equal(classifySearchTelemetryTraffic({}), "developer", "an unset runtime is never production");
  assert.equal(classifySearchTelemetryTraffic({ environment: "preview" }), "developer");
  assert.equal(classifySearchTelemetryTraffic({ ...base, developerTokenValid: true }), "developer");
  assert.equal(classifySearchTelemetryTraffic({ ...base, testOperator: true }), "developer");
  assert.equal(classifySearchTelemetryTraffic({ ...base, clientFlags: { webdriver: true } }), "synthetic");
  assert.equal(classifySearchTelemetryTraffic({ ...base, clientFlags: { non_live: true } }), "synthetic");
  assert.equal(classifySearchTelemetryTraffic({ ...base, clientFlags: { demo: true } }), "synthetic");
  assert.equal(classifySearchTelemetryTraffic({ ...base, userAgent: "Playwright/1.50" }), "synthetic");
  assert.equal(classifySearchTelemetryTraffic({ ...base, developerTokenValid: true, clientFlags: { webdriver: true } }),
    "developer", "server-verified developer evidence outranks client hints");
});

test("the full account label normalizes an address and refuses a non-address", () => {
  assert.equal(fullAccountLabel("  Someone@Example.ORG "), "someone@example.org");
  assert.equal(fullAccountLabel("not-an-address"), null);
  assert.equal(fullAccountLabel("@example.org"), null);
  assert.equal(fullAccountLabel(""), null);
});
