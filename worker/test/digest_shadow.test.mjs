import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  BURSTY_WATCH_HISTORY_CLASSIFICATION,
  DESIGNED_EMPTY_CHECK_IN_CLASSIFICATION,
  DIGEST_SHADOW_ATTENTION,
  DIGEST_SHADOW_READY,
  buildDigestShadowSummary,
  runDigestShadow,
} from "../src/digest_shadow.mjs";
import { handleAdminDigestShadow } from "../src/admin.mjs";
import { rollupDigestHtml } from "../src/alerts.mjs";
import {
  buildDigestShadowHoldState,
  isDigestHeld,
} from "../src/digest_shadow_hold.mjs";
import { ONTOLOGY_DELTA_EVENT_SCHEMA } from "../src/lib/ontology_delta_alert.mjs";

const NOW = new Date("2026-08-04T10:00:00.000Z");
const HOLD_NOW = new Date("2026-08-04T13:00:00.000Z");

function itemHtml(count, { unsubscribe = true, context = true, badHref = null } = {}) {
  const items = Array.from({ length: count }, (_, index) =>
    `<li data-digest-item="1">item ${index + 1}</li>`).join("");
  const links = [
    context ? '<a href="https://cityscroll.org/#notice/1">View</a>' : "",
    unsubscribe ? '<a href="https://api.cityscroll.org/unsubscribe?example=1">Unsubscribe</a>' : "",
    badHref != null ? `<a href="${badHref}">Broken</a>` : "",
  ].join("");
  return `<ul>${items}</ul>${links}`;
}

function result({ id = "sub:ab***", previewId = null, count = 1, html = itemHtml(count), sections = null, found, action = null } = {}) {
  return {
    sub: id,
    ...(previewId ? { previewId } : {}),
    lens: "money",
    emailRedacted: "ab***@example.com",
    ...(found !== undefined ? { found } : {}),
    new: count,
    forecasts: 0,
    action: action || (count ? "match" : "heartbeat"),
    dryRun: true,
    ...(sections ? { sections } : {}),
    preview: { subject: "CityScroll preview", html, listUnsubscribe: "<https://api.cityscroll.org/unsubscribe?example=1>" },
  };
}

function summary(results, history = []) {
  return buildDigestShadowSummary({ run: { results }, history, now: NOW });
}

test("render errors are structured redlines with digest id, reason, and evidence", () => {
  const out = summary([{ sub: "sub:er***", error: "template exploded" }]);
  assert.equal(out.status, DIGEST_SHADOW_ATTENTION);
  assert.deepEqual(out.redlines[0], {
    code: "render_error",
    digest_id: "sub:er***",
    watch_id: null,
    reason: "The digest build path returned an error.",
    evidence: { error: "template exploded" },
  });
});

test("a zero-item watch with trailing item history redlines", () => {
  const sections = [{ sub: "sub:wa***", previewId: "watch:opaque", lens: "rules", new: 0, forecasts: 0 }];
  const history = [{
    day: "2026-08-03",
    totalNotices: 3,
    sentCount: 1,
    entries: [{ id: "acct:ab***", sections: [{ sub: "sub:wa***", new: 3, forecasts: 0 }] }],
  }];
  const out = summary([result({ id: "acct:ab***", count: 0, html: itemHtml(0), sections })], history);
  const warning = out.redlines.find((item) => item.code === "historical_watch_zero");
  assert.equal(warning.digest_id, "acct:ab***");
  assert.equal(warning.watch_id, "watch:opaque");
  assert.equal(warning.evidence.trailing_max_item_count, 3);
});

test("a bursty watch with a prior genuine zero-match day in its history does not redline", () => {
  // The watch's own trailing history already includes a zero-match day (a real lull), alongside
  // a higher day. Today's zero is consistent with that bursty pattern, not a new regression.
  const history = [
    {
      day: "2026-08-03",
      totalNotices: 0,
      sentCount: 0,
      entries: [{ id: "acct:bu***", noticeCount: 0, forecasts: 0 }],
    },
    {
      day: "2026-08-01",
      totalNotices: 5,
      sentCount: 1,
      entries: [{ id: "acct:bu***", noticeCount: 5, forecasts: 0 }],
    },
  ];
  const out = summary([result({ id: "acct:bu***", count: 0, html: itemHtml(0) })], history);
  assert.equal(out.redlines.find((item) => item.code === "historical_watch_zero"), undefined);
  const note = out.observations.find((item) => item.code === "historical_watch_zero");
  assert.equal(note.severity, "info");
  assert.equal(note.classification, BURSTY_WATCH_HISTORY_CLASSIFICATION);
  assert.equal(note.digest_id, "acct:bu***");
  assert.equal(note.evidence.trailing_max_item_count, 5);
  assert.equal(out.status, DIGEST_SHADOW_READY);
});

test("a steady watch with no zero-match day in its history still redlines on a zero-item run", () => {
  // Every recorded day for this watch is non-zero, so today's zero is a genuine regression
  // against its own history, not a bursty lull — the redline still fires.
  const history = [
    {
      day: "2026-08-03",
      totalNotices: 4,
      sentCount: 1,
      entries: [{ id: "acct:st***", noticeCount: 4, forecasts: 0 }],
    },
    {
      day: "2026-08-02",
      totalNotices: 2,
      sentCount: 1,
      entries: [{ id: "acct:st***", noticeCount: 2, forecasts: 0 }],
    },
  ];
  const out = summary([result({ id: "acct:st***", count: 0, html: itemHtml(0) })], history);
  assert.equal(out.observations.find((item) => item.code === "historical_watch_zero"), undefined);
  const warning = out.redlines.find((item) => item.code === "historical_watch_zero");
  assert.equal(warning.digest_id, "acct:st***");
  assert.equal(warning.evidence.trailing_max_item_count, 4);
  assert.equal(out.status, DIGEST_SHADOW_ATTENTION);
});

test("a heartbeat covering the whole quiet span is a designed-empty observation, not a redline", () => {
  // The observed production shape: one item delivered fourteen days before the run, the
  // scheduled heartbeat due that day, and zero rows matched. The empty check-in email is the
  // designed quiet-span report, so zero is the correct answer and the receipt says so.
  const history = [{
    day: "2026-07-21",
    totalNotices: 1,
    sentCount: 1,
    entries: [{ day: "2026-07-21", id: "sub:hb***", noticeCount: 1, forecasts: 0 }],
  }];
  const out = summary([result({ id: "sub:hb***", count: 0, found: 0, html: itemHtml(0) })], history);
  assert.equal(out.redlines.find((item) => item.code === "historical_watch_zero"), undefined);
  const note = out.observations.find((item) => item.code === "designed_empty_check_in");
  assert.equal(note.severity, "info");
  assert.equal(note.classification, DESIGNED_EMPTY_CHECK_IN_CLASSIFICATION);
  assert.equal(note.digest_id, "sub:hb***");
  assert.deepEqual(note.evidence, {
    current_item_count: 0,
    matched_row_count: 0,
    digest_action: "heartbeat",
    trailing_max_item_count: 1,
    trailing_max_day: "2026-07-21",
    history_days: 30,
  });
  assert.equal(out.status, DIGEST_SHADOW_READY);
});

test("a weekly check-in covering the quiet week is a designed-empty observation", () => {
  const history = [{
    day: "2026-07-28",
    totalNotices: 2,
    sentCount: 1,
    entries: [{ day: "2026-07-28", id: "sub:we***", noticeCount: 2, forecasts: 0 }],
  }];
  const out = summary(
    [result({ id: "sub:we***", count: 0, found: 0, action: "weekly-empty", html: itemHtml(0) })],
    history,
  );
  assert.equal(out.redlines.find((item) => item.code === "historical_watch_zero"), undefined);
  const note = out.observations.find((item) => item.code === "designed_empty_check_in");
  assert.equal(note.evidence.digest_action, "weekly-empty");
  assert.equal(out.status, DIGEST_SHADOW_READY);
});

test("a zero-matched heartbeat with an item delivery inside the cadence window still redlines", () => {
  // Two days since the watch last delivered items: the quiet span the heartbeat reports does
  // not cover that delivery, so the zero is not explained by the check-in cadence.
  const history = [{
    day: "2026-08-02",
    totalNotices: 1,
    sentCount: 1,
    entries: [{ day: "2026-08-02", id: "sub:hb***", noticeCount: 1, forecasts: 0 }],
  }];
  const out = summary([result({ id: "sub:hb***", count: 0, found: 0, html: itemHtml(0) })], history);
  const warning = out.redlines.find((item) => item.code === "historical_watch_zero");
  assert.ok(warning);
  assert.equal(warning.evidence.matched_row_count, 0);
  assert.equal(warning.evidence.digest_action, "heartbeat");
  assert.equal(out.observations.find((item) => item.code === "designed_empty_check_in"), undefined);
  assert.equal(out.status, DIGEST_SHADOW_ATTENTION);
});

test("a heartbeat without a recorded matched-row count still redlines", () => {
  // An unread match count never manufactures an all-clear, however old the last delivery is.
  const history = [{
    day: "2026-07-21",
    totalNotices: 1,
    sentCount: 1,
    entries: [{ day: "2026-07-21", id: "sub:hb***", noticeCount: 1, forecasts: 0 }],
  }];
  const out = summary([result({ id: "sub:hb***", count: 0, html: itemHtml(0) })], history);
  const warning = out.redlines.find((item) => item.code === "historical_watch_zero");
  assert.ok(warning);
  assert.equal(warning.evidence.matched_row_count, null);
  assert.equal(out.observations.find((item) => item.code === "designed_empty_check_in"), undefined);
});

test("a schedule-skipped weekly watch does not masquerade as a recall drop", () => {
  const sections = [{
    sub: "sub:we***",
    previewId: "watch:weekly",
    lens: "money",
    new: 0,
    forecasts: 0,
    skipped: "weekly",
  }];
  const history = [{
    day: "2026-08-07",
    totalNotices: 25,
    sentCount: 1,
    entries: [{ id: "acct:we***", sections: [{ sub: "sub:we***", new: 1, forecasts: 0 }] }],
  }];
  const out = summary([result({ id: "acct:we***", count: 0, html: itemHtml(0), sections })], history);

  assert.equal(out.redlines.find((item) => item.code === "historical_watch_zero"), undefined);
  assert.deepEqual(out.per_watch_item_counts[0], {
    digest_id: "acct:we***",
    watch_id: "watch:weekly",
    lens: "money",
    item_count: 0,
    evaluation_state: "skipped",
    skip_reason: "weekly",
    // Carried so a later reader can tell a quiet day from a recall drop without the raw run.
    matched_row_count: null,
    digest_action: "heartbeat",
  });
  assert.equal(out.previews[0].watch_counts[0].skip_reason, "weekly");
});

test("shadow summary retains the reason when an owed backlog does not drain", () => {
  const out = summary([{
    sub: "acct:owed",
    owed_drain_check: {
      ok: true,
      status: "undrained_with_reasons",
      owed_count: 2,
      attached_count: 0,
      unattached_count: 2,
      accounted_count: 2,
      reason_counts: { filter_mismatch: 2 },
    },
  }]);
  assert.deepEqual(out.owed_drain_checks, [{
    digest_id: "acct:owed",
    ok: true,
    status: "undrained_with_reasons",
    owed_count: 2,
    attached_count: 0,
    unattached_count: 2,
    accounted_count: 2,
    reason_counts: { filter_mismatch: 2 },
  }]);
});

test("shadow drain check fails when owed rows are silently skipped", () => {
  const out = summary([{
    sub: "acct:owed",
    owed_drain_check: {
      ok: false,
      status: "undrained_without_reason",
      owed_count: 2,
      attached_count: 0,
      unattached_count: 1,
      accounted_count: 1,
      reason_counts: { filter_mismatch: 1 },
    },
  }]);
  assert.equal(out.ok, false);
  assert.equal(out.status, DIGEST_SHADOW_ATTENTION);
  assert.deepEqual(out.redlines.find((item) => item.code === "owed_backlog_unaccounted"), {
    code: "owed_backlog_unaccounted",
    digest_id: "acct:owed",
    watch_id: null,
    reason: "The owed backlog contains rows that were neither attached nor given a refusal reason.",
    evidence: {
      owed_count: 2,
      attached_count: 0,
      unattached_count: 1,
      accounted_count: 1,
    },
  });
});

test("aggregate item-count collapse versus trailing average redlines", () => {
  const history = [20, 24, 16].map((total, index) => ({ day: `2026-08-0${3 - index}`, totalNotices: total, entries: [] }));
  const out = summary([result({ count: 1 })], history);
  const warning = out.redlines.find((item) => item.code === "aggregate_count_collapse");
  assert.ok(warning);
  assert.equal(warning.digest_id, "run");
  assert.equal(warning.evidence.current_item_count, 1);
});

test("aggregate item-count explosion versus trailing average redlines", () => {
  const history = [10, 10, 10].map((total, index) => ({ day: `2026-08-0${3 - index}`, totalNotices: total, entries: [] }));
  const out = summary([result({ count: 50, html: itemHtml(50) })], history);
  assert.ok(out.redlines.some((item) => item.code === "aggregate_count_explosion"));
});

test("declared count must equal the rendered digest item list", () => {
  const out = summary([result({ count: 2, html: itemHtml(1) })]);
  const warning = out.redlines.find((item) => item.code === "count_list_mismatch");
  assert.deepEqual(warning.evidence, { declared_item_count: 2, rendered_item_count: 1 });
});

test("missing or malformed unsubscribe/context links redline", () => {
  const out = summary([result({ count: 1, html: itemHtml(1, { unsubscribe: false, context: false, badHref: "#" }) })]);
  const warning = out.redlines.find((item) => item.code === "broken_digest_link");
  assert.ok(warning);
  assert.deepEqual(warning.evidence.invalid_hrefs, ["#"]);
  assert.equal(warning.evidence.unsubscribe_present, false);
  assert.equal(warning.evidence.context_present, false);
});

test("rollup TOC #watch-N fragment anchors are valid in-email jump links and do not hold", () => {
  const html = rollupDigestHtml({
    sections: [
      {
        label: "Rules — all notices",
        kind: "rules",
        new: 1,
        freshRows: [{
          request_id: "20260716009",
          short_title: "Fixture street materials",
          agency_name: "Department of Transportation",
          type_of_notice_description: "Solicitation",
          section_name: "Procurement",
          due_date: "2026-08-10",
          additional_description_1: "Vendors must download documents at https://example.com/rfps.",
        }],
        keywords: ["education"],
        action: "match",
      },
      {
        label: "Hearings and meetings",
        kind: "meetings",
        new: 0,
        freshRows: [],
        action: "none",
      },
    ],
    wantingCount: 1,
    watchCount: 2,
    unsubAllUrl: "https://api.cityscroll.org/unsubscribe?token=all",
    manageUrl: "https://cityscroll.org/prefs?token=m",
    lang: "en",
    today: "2026-08-04",
    totalNew: 1,
    since: "2026-07-20",
  });
  assert.match(html, /href="#watch-0-rules-all-notices"/);
  assert.match(html, /id="watch-0-rules-all-notices"/);

  const out = summary([result({
    id: "acct:owner",
    previewId: "digest:owner-rollup",
    count: 1,
    html,
  })]);
  assert.equal(out.redlines.find((item) => item.code === "broken_digest_link"), undefined);
  assert.deepEqual(out.affected_digest_ids, []);
  assert.equal(out.status, DIGEST_SHADOW_READY);

  const hold = buildDigestShadowHoldState({
    summary: out,
    now: "2026-08-04T13:00:00.000Z",
  });
  assert.equal(hold.delivery_policy, "ALL_DIGESTS_ELIGIBLE");
  assert.equal(isDigestHeld(hold, "digest:owner-rollup"), false);
});

test("malformed, javascript, empty-host, and dangling fragment hrefs still redline", () => {
  for (const badHref of ["not-a-url", "javascript:void(0)", "ftp://example.com/x", "http://", "#watch-9-missing"]) {
    const out = summary([result({ count: 1, html: itemHtml(1, { badHref }) })]);
    const warning = out.redlines.find((item) => item.code === "broken_digest_link");
    assert.ok(warning, `expected broken_digest_link for href=${badHref}`);
    assert.equal(warning.evidence.invalid_hrefs.includes(badHref), true, `invalid_hrefs should include ${badHref}`);
  }
});

test("clean summary exposes counts, prior-send deltas, and repair contract", () => {
  const history = [{ day: "2026-08-03", totalNotices: 1, sentCount: 1, entries: [] }];
  const out = summary([result()], history);
  assert.equal(out.status, DIGEST_SHADOW_READY);
  assert.equal(out.ok, true);
  assert.equal(out.digest_count, 1);
  assert.equal(out.total_items, 1);
  assert.deepEqual(out.delta_vs_yesterday_send, { digest_count: 0, item_count: 0, yesterday_present: true });
  assert.deepEqual(out.redlines, []);
  assert.equal(out.repair.rerun_method, "POST /admin/digest-shadow");
});

test("opaque preview ids keep masked-recipient collisions independently addressable", () => {
  const out = summary([
    result({ id: "account:ab***", previewId: "digest:111", count: 1 }),
    result({ id: "account:ab***", previewId: "digest:222", count: 1 }),
  ]);
  assert.equal(out.digest_count, 2);
  assert.deepEqual(out.previews.map((preview) => preview.digest_id), ["digest:111", "digest:222"]);
});

function writeOnlyDb() {
  const batches = [];
  const runs = [];
  const transitionKeys = new Set();
  return {
    batches,
    runs,
    transitionKeys,
    prepare(sql) {
      return {
        bind: (...args) => ({
          sql,
          args,
          all: async () => ({ results: [] }),
          run: async () => {
            runs.push({ sql, args });
            if (sql.includes("INSERT OR IGNORE INTO ontology_delta_shadow_events")) {
              if (transitionKeys.has(args[0])) return { success: true, meta: { changes: 0 } };
              transitionKeys.add(args[0]);
              return { success: true, meta: { changes: 1 } };
            }
            return { success: true, meta: { changes: 1 } };
          },
        }),
      };
    },
    async batch(statements) {
      batches.push(statements);
      return statements.map(() => ({ success: true }));
    },
  };
}

test("shadow invocation uses the shared runAlerts path inline and cannot deliver or advance state", async () => {
  const DB = writeOnlyDb();
  const calls = [];
  let notified = false;
  const out = await runDigestShadow({
    DB,
    ALERT_STATE: { get: async () => null },
    ALERTS_LIVE: "true",
    QUEUE_DIGESTS: "true",
    DIGEST_QUEUE: { send: async () => { throw new Error("queue must not be used"); } },
  }, {
    now: NOW,
    suppressPersonalizedLogs: true,
    runAlertsFn: async (...args) => {
      calls.push(args);
      return { results: [result()] };
    },
    ontologyDeltaCandidates: [],
    notifyFn: async () => { notified = true; },
  });
  assert.equal(out.status, DIGEST_SHADOW_READY);
  assert.equal(notified, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].ALERTS_LIVE, "false");
  assert.equal(calls[0][0].QUEUE_DIGESTS, "false");
  assert.equal(typeof calls[0][2].onProgress, "function");
  const { onProgress, ...options } = calls[0][2];
  assert.deepEqual(options, {
    now: NOW,
    live: false,
    forceInline: true,
    queueCapSemantics: true,
    capturePreviews: true,
    previewOnly: true,
    advanceState: false,
    persist: false,
    simulateDryRunCounters: true,
    skipForecastingPipelines: true,
    suppressDryRunLogs: true,
  });
  assert.equal(DB.batches.length, 0);
});

test("shadow failures produce no outbound email", async () => {
  const DB = writeOnlyDb();
  const originalFetch = globalThis.fetch;
  let outboundRequests = 0;
  globalThis.fetch = async () => {
    outboundRequests++;
    return new Response(null, { status: 202 });
  };
  try {
    const out = await runDigestShadow({
      DB,
      ALERT_STATE: { get: async () => null },
      RESEND_API_KEY: "test-resend-key",
      FEEDBACK_TO: "configured-recipient",
      ALERTS_FROM: "configured-sender",
    }, {
      now: NOW,
      runAlertsFn: async () => ({ results: [{ sub: "sub:er***", previewId: "digest:error", error: "render failed" }] }),
      ontologyDeltaCandidates: [],
    });
    assert.equal(out.status, DIGEST_SHADOW_ATTENTION);
    assert.equal(out.redlines.length, 1);
    assert.equal(out.redlines[0].code, "render_error");
    assert.equal(outboundRequests, 0);
    assert.equal("notification" in out, false);
    assert.equal(DB.batches.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ontology-delta candidates enter the private shadow receipt once", async () => {
  const DB = writeOnlyDb();
  const candidate = {
    schema: ONTOLOGY_DELTA_EVENT_SCHEMA,
    event_type: "ontology_delta",
    dimension: "edge_type",
    value: "paid_to_vendor",
    scope: "civic_graph",
    transition_key: "ontology-delta:civic_graph:edge_type:paid_to_vendor:absent-to-present",
    old_state: { present: false, as_of: "2026-08-01T00:00:00.000Z" },
    new_state: { present: true, observed_at: NOW.toISOString() },
    shadow_only: true,
    promotion_state: "shadow",
  };
  const env = { DB, ALERT_STATE: { get: async () => null } };
  const options = {
    now: NOW,
    runAlertsFn: async () => ({ results: [result()] }),
    ontologyDeltaCandidates: [candidate],
  };

  const first = await runDigestShadow(env, options);
  const second = await runDigestShadow(env, options);

  assert.equal(first.ontology_delta.emitted_count, 1);
  assert.equal(first.ontology_delta.events[0].transition_key, candidate.transition_key);
  assert.equal(first.ontology_delta.receipts[0].action, "shadow_candidate");
  assert.equal(first.ontology_delta.receipts[0].sent, false);
  assert.equal(second.ontology_delta.emitted_count, 0);
  assert.equal(second.ontology_delta.events.length, 0);
  assert.equal(second.ontology_delta.receipts[0].action, "deduplicated");
  assert.equal(DB.transitionKeys.size, 1);
});

function readDb(summaryJson, preview = null) {
  return {
    prepare(sql) {
      const query = { sql, args: [] };
      query.bind = (...args) => { query.args = args; return query; };
      query.first = async () => {
        if (sql.includes("status = 'READY'")) return { run_day: summaryJson.run_day };
        if (sql.includes("digest_shadow_runs")) return { summary_json: JSON.stringify(summaryJson) };
        return preview;
      };
      query.all = async () => ({ results: [] });
      return query;
    },
  };
}

function receiptKv(receipt, { pending = null, pendingError = null } = {}) {
  return {
    async get(key) {
      if (key === `digest:shadow:degraded:${receipt.run_day}`) return JSON.stringify(receipt);
      if (key === "digest:shadow:dark-hold:pending") {
        if (pendingError) throw pendingError;
        return pending;
      }
      return null;
    },
  };
}

function holdDb(summaryJson) {
  const overrides = new Set();
  const persistedStates = [];
  return {
    overrides,
    persistedStates,
    prepare(sql) {
      return {
        bind: (...args) => ({
          sql,
          args,
          first: async () => (sql.includes("digest_shadow_runs")
            ? { summary_json: JSON.stringify(summaryJson) }
            : null),
          all: async () => ({ results: [...overrides].sort().map((digest_id) => ({ digest_id })) }),
          run: async () => {
            if (sql.includes("DELETE FROM digest_shadow_hold_overrides")) overrides.clear();
            if (sql.includes("digest_shadow_hold_states")) persistedStates.push(JSON.parse(args.at(-1)));
            return { success: true };
          },
        }),
      };
    },
    async batch(statements) {
      for (const statement of statements) {
        if (statement.sql.includes("digest_shadow_hold_overrides")) overrides.add(statement.args[1]);
      }
      return statements.map(() => ({ success: true }));
    },
  };
}

test("admin shadow endpoint fails closed and returns non-ok HTTP for machine pollers", async () => {
  assert.equal((await handleAdminDigestShadow(new Request("https://w/admin/digest-shadow"), {})).status, 404);
  const redlined = summary([{ sub: "sub:er***", error: "boom" }]);
  const response = await handleAdminDigestShadow(
    new Request("https://w/admin/digest-shadow", { headers: { authorization: "Bearer secret" } }),
    { ADMIN_KEY: "secret", DB: readDb(redlined) },
  );
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.summary.status, DIGEST_SHADOW_ATTENTION);
  assert.equal(body.summary.redlines[0].digest_id, "sub:er***");
});

test("GET digest-shadow exposes read-only started_recovery and current rebuild owner without writes", async () => {
  // Historical day skips live hold resolution so this stays a pure read of the
  // STARTED-recovery receipt and current rebuild owner.
  const day = "2026-08-03";
  const started = {
    run_day: day,
    status: "STARTED",
    phase: "rebuild_queued",
    complete: false,
    ok: true,
    rebuild_run_id: "digest-shadow-rebuild:owner",
    rebuild_complete: false,
    progress_at: `${day}T10:20:00.000Z`,
    previews: [],
    redlines: [],
    upstream_incidents: [],
  };
  const recoveryReceipt = {
    schema: "cityscroll.digest-shadow-started-recovery.v1",
    run_day: day,
    status: "queued",
    attempts: 1,
    max_attempts: 3,
    last_attempt_at: `${day}T10:20:00.000Z`,
    next_eligible_at: `${day}T10:35:00.000Z`,
    rebuild_run_id: "digest-shadow-rebuild:owner",
    observed_at: `${day}T10:20:00.000Z`,
    observation: "enqueued unscoped checkpointed rebuild for stalled STARTED rehearsal",
    subscriber_email: "must-not-leak@example.com",
  };
  const writes = [];
  const alertState = {
    async get(key) {
      if (key === `digest:shadow:started-recovery:${day}`) {
        return JSON.stringify(recoveryReceipt);
      }
      return null;
    },
    async put(...args) { writes.push(["put", ...args]); },
    async delete(...args) { writes.push(["delete", ...args]); },
  };
  const response = await handleAdminDigestShadow(
    new Request(`https://w/admin/digest-shadow?day=${day}`, {
      headers: { authorization: "Bearer secret" },
    }),
    { ADMIN_KEY: "secret", DB: readDb(started), ALERT_STATE: alertState },
    { now: NOW },
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.started_recovery, {
    schema: "cityscroll.digest-shadow-started-recovery.v1",
    run_day: day,
    status: "queued",
    attempts: 1,
    max_attempts: 3,
    last_attempt_at: `${day}T10:20:00.000Z`,
    next_eligible_at: `${day}T10:35:00.000Z`,
    rebuild_run_id: "digest-shadow-rebuild:owner",
    observed_at: `${day}T10:20:00.000Z`,
    recovered_at: null,
    escalated_at: null,
  });
  assert.equal(Object.hasOwn(body.started_recovery, "subscriber_email"), false);
  assert.equal(Object.hasOwn(body.started_recovery, "observation"), false);
  assert.deepEqual(body.current_rebuild_owner, {
    status: "STARTED",
    phase: "rebuild_queued",
    rebuild_run_id: "digest-shadow-rebuild:owner",
    rebuild_complete: false,
    rebuild_finalization_id: null,
    progress_at: `${day}T10:20:00.000Z`,
  });
  assert.deepEqual(writes, []);
});

test("shadow status exposes an open degraded-path receipt and wakes machine pollers", async () => {
  const clean = summary([result()]);
  const receipt = {
    contract: "digest-shadow-degraded-decision.v1",
    run_day: clean.run_day,
    decision: "SEND_FAIL_OPEN",
    attention_status: "open",
  };
  const response = await handleAdminDigestShadow(
    new Request("https://w/admin/digest-shadow", { headers: { authorization: "Bearer secret" } }),
    { ADMIN_KEY: "secret", DB: readDb(clean), ALERT_STATE: receiptKv(receipt) },
    { now: NOW },
  );
  assert.equal(response.status, 503);
  assert.equal((await response.json()).degraded_receipt.decision, "SEND_FAIL_OPEN");
});

test("verified READY recovery resolves current degraded attention without rewriting delivery evidence", async () => {
  const clean = { ...summary([result()]), phase: "finalized", complete: true, result_revision: "recovered-revision" };
  const receipt = { contract: "digest-shadow-degraded-decision.v1", run_day: clean.run_day,
    decision: "SEND_FAIL_OPEN", attention_status: "open", catch_up_required: false };
  const writes = [];
  const kv = { ...receiptKv(receipt), put: async (...args) => writes.push(args), delete: async (...args) => writes.push(args) };
  for (const suffix of ["", `?day=${clean.run_day}`]) {
  const response = await handleAdminDigestShadow(
    new Request(`https://w/admin/digest-shadow${suffix}`, { headers: { authorization: "Bearer secret" } }),
    { ADMIN_KEY: "secret", DB: readDb(clean), ALERT_STATE: kv }, { now: NOW },
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.degraded_receipt.decision, "SEND_FAIL_OPEN");
  assert.equal(body.degraded_receipt.attention_status, "closed");
  assert.equal(body.degraded_receipt.original_attention_status, "open");
  assert.deepEqual(body.degraded_receipt.resolution, {
    source: "current_ready_rehearsal", result_revision: "recovered-revision", delivery_sent: false,
  });
  assert.deepEqual(JSON.parse(await kv.get(`digest:shadow:degraded:${clean.run_day}`)), receipt);
  assert.deepEqual(writes, []);
  }
});

test("verified READY recovery leaves last-known-state attention open", async () => {
  const clean = { ...summary([result()]), phase: "finalized", complete: true, result_revision: "recovered-revision" };
  const receipt = { contract: "digest-shadow-degraded-decision.v1", run_day: clean.run_day,
    decision: "SEND_ON_LAST_KNOWN_STATE", attention_status: "open", catch_up_required: false };
  const response = await handleAdminDigestShadow(
    new Request("https://w/admin/digest-shadow", { headers: { authorization: "Bearer secret" } }),
    { ADMIN_KEY: "secret", DB: readDb(clean), ALERT_STATE: receiptKv(receipt) }, { now: NOW },
  );
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.degraded_receipt.decision, "SEND_ON_LAST_KNOWN_STATE");
  assert.equal(body.degraded_receipt.attention_status, "open");
  assert.equal(body.degraded_receipt.resolution, undefined);
});

test("READY recovery closes attention only after proving catch-up is absent", async () => {
  const clean = { ...summary([result()]), phase: "finalized", complete: true, result_revision: "recovered-revision" };
  const receipt = { contract: "digest-shadow-degraded-decision.v1", run_day: clean.run_day,
    decision: "SEND_FAIL_OPEN", attention_status: "open", catch_up_required: false };
  const pendingReceipt = JSON.stringify({
    decision_id: `${clean.run_day}:HOLD_ALL_DARK_PERIOD`,
    decision: "HOLD_ALL_DARK_PERIOD",
    catch_up_required: true,
  });
  for (const [label, alertState, expectedStatus, expectedLookup, catchUpRequired] of [
    ["missing binding", undefined, 503, "unavailable", false],
    ["throwing lookup", receiptKv(receipt, { pendingError: new Error("KV unavailable") }), 503, "unavailable", false],
    ["malformed pending value", receiptKv(receipt, { pending: "not-json" }), 503, "malformed", false],
    ["verified absent", receiptKv(receipt), 200, "absent", false],
    ["actual pending", receiptKv(receipt, { pending: pendingReceipt }), 503, "pending", true],
  ]) {
    const response = await handleAdminDigestShadow(
      new Request("https://w/admin/digest-shadow", { headers: { authorization: "Bearer secret" } }),
      { ADMIN_KEY: "secret", DB: readDb(clean), ALERT_STATE: alertState }, { now: NOW },
    );
    assert.equal(response.status, expectedStatus, label);
    const body = await response.json();
    assert.equal(body.hold.pending_catch_up_status, expectedLookup, label);
    assert.equal(body.hold.catch_up_required === true, catchUpRequired, label);
    assert.equal(body.degraded_receipt?.attention_status,
      label === "missing binding" ? undefined : expectedStatus === 200 ? "closed" : "open", label);
  }
});

test("GET /admin/digest-shadow accepts the read-only SHADOW_STATUS_KEY; POST rejects it", async () => {
  const clean = summary([result()]);
  const env = (extra = {}) => ({
    ADMIN_KEY: "admin-key",
    SHADOW_STATUS_KEY: "shadow-key",
    DB: readDb(clean),
    ALERT_STATE: { get: async () => null },
    ...extra,
  });

  const getWithShadow = await handleAdminDigestShadow(
    new Request("https://w/admin/digest-shadow", { headers: { authorization: "Bearer shadow-key" } }),
    env(),
    { now: NOW },
  );
  assert.equal(getWithShadow.status, 200);

  // ADMIN_KEY GET still works through the same scoped gate.
  const getWithAdmin = await handleAdminDigestShadow(
    new Request("https://w/admin/digest-shadow", { headers: { authorization: "Bearer admin-key" } }),
    env(),
    { now: NOW },
  );
  assert.equal(getWithAdmin.status, 200);

  // SHADOW_STATUS_KEY via ?key= query param also authenticates GET.
  const getWithShadowQuery = await handleAdminDigestShadow(
    new Request("https://w/admin/digest-shadow?key=shadow-key"),
    env(),
    { now: NOW },
  );
  assert.equal(getWithShadowQuery.status, 200);

  // POST is a write path: SHADOW_STATUS_KEY must NOT authenticate it (401, not 200/503).
  const postWithShadow = await handleAdminDigestShadow(
    new Request("https://w/admin/digest-shadow", { method: "POST", headers: { authorization: "Bearer shadow-key" } }),
    env(),
  );
  assert.equal(postWithShadow.status, 401);

  // POST still authenticates for ADMIN_KEY. Send an invalid body so the handler returns 400
  // AFTER the auth gate (proving the key was accepted) without invoking the full run pipeline.
  const postWithAdmin = await handleAdminDigestShadow(
    new Request("https://w/admin/digest-shadow", { method: "POST", headers: { authorization: "Bearer admin-key", "content-type": "application/json" }, body: "{not-json" }),
    env(),
  );
  assert.equal(postWithAdmin.status, 400);
});

test("scoped and unscoped shadow reruns enqueue and return within the request budget", async () => {
  const clean = summary([result()]);
  const calls = [];
  const enqueueRebuild = async (_env, input) => {
    calls.push(input);
    return { run_id: `run-${calls.length}`, status: "queued", requested_digest_ids: input.affectedDigestIds };
  };
  for (const body of [{ action: "rerun", affected_digest_ids: ["digest:one"] }, { action: "rerun" }]) {
    const started = performance.now();
    const response = await handleAdminDigestShadow(
      new Request("https://w/admin/digest-shadow", {
        method: "POST",
        headers: { authorization: "Bearer secret", "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { ADMIN_KEY: "secret", DB: readDb(clean) },
      { now: NOW, enqueueRebuild },
    );
    assert.equal(response.status, 202);
    assert.ok(performance.now() - started < 100, "POST must not run the rebuild in-request");
    assert.match((await response.json()).status_url, /run_id=run-[12]/);
  }
  assert.deepEqual(calls.map((call) => call.affectedDigestIds), [["digest:one"], null]);
});

test("shadow rebuild status reports checkpoint progress and the resulting receipt", async () => {
  const runRow = {
    run_id: "run-123",
    run_day: "2026-08-04",
    requested_digest_ids_json: JSON.stringify(["digest:one"]),
    status: "complete",
    total_count: 1,
    completed_count: 1,
    failed_count: 0,
    receipt_json: JSON.stringify({ status: "READY", rebuild_run_id: "run-123" }),
    error: null,
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
  };
  const itemRow = {
    run_id: "run-123",
    digest_id: "digest:one",
    job_json: JSON.stringify({ type: "sub", key: "sub:one" }),
    status: "complete",
    attempt_count: 1,
    result_json: JSON.stringify({ status: "READY" }),
    error: null,
    started_at: NOW.toISOString(),
    completed_at: NOW.toISOString(),
  };
  const DB = {
    prepare(sql) {
      const query = { sql, args: [] };
      query.bind = (...args) => { query.args = args; return query; };
      query.first = async () => sql.includes("digest_shadow_rebuild_runs") ? runRow : null;
      query.all = async () => ({ results: sql.includes("digest_shadow_rebuild_items") ? [itemRow] : [] });
      return query;
    },
  };
  const response = await handleAdminDigestShadow(
    new Request("https://w/admin/digest-shadow?run_id=run-123", { headers: { authorization: "Bearer secret" } }),
    { ADMIN_KEY: "secret", DB },
    { now: NOW },
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, "complete");
  assert.equal(body.completed_count, 1);
  assert.equal(body.receipt.rebuild_run_id, "run-123");
  assert.equal(body.items[0].digest_id, "digest:one");
});

test("interrupted shadow rebuild status and receipt stay explicitly incomplete", async () => {
  const runRow = {
    run_id: "run-interrupted",
    run_day: "2026-08-04",
    requested_digest_ids_json: JSON.stringify(["digest:one", "digest:two"]),
    status: "running",
    total_count: 2,
    completed_count: 1,
    failed_count: 0,
    receipt_json: JSON.stringify({
      status: "PARTIAL",
      complete: false,
      rebuild_run_id: "run-interrupted",
      completed_count: 1,
      total_count: 2,
    }),
    error: null,
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
  };
  const itemRows = [
    {
      run_id: "run-interrupted",
      digest_id: "digest:one",
      job_json: JSON.stringify({ type: "sub", key: "sub:one" }),
      status: "complete",
      attempt_count: 1,
      result_json: JSON.stringify({ status: "READY" }),
      error: null,
      started_at: NOW.toISOString(),
      completed_at: NOW.toISOString(),
    },
    {
      run_id: "run-interrupted",
      digest_id: "digest:two",
      job_json: JSON.stringify({ type: "sub", key: "sub:two" }),
      status: "queued",
      attempt_count: 0,
      result_json: null,
      error: null,
      started_at: null,
      completed_at: null,
    },
  ];
  const DB = {
    prepare(sql) {
      const query = { sql, args: [] };
      query.bind = (...args) => { query.args = args; return query; };
      query.first = async () => sql.includes("digest_shadow_rebuild_runs") ? runRow : null;
      query.all = async () => ({ results: sql.includes("digest_shadow_rebuild_items") ? itemRows : [] });
      return query;
    },
  };
  const response = await handleAdminDigestShadow(
    new Request("https://w/admin/digest-shadow?run_id=run-interrupted", {
      headers: { authorization: "Bearer secret" },
    }),
    { ADMIN_KEY: "secret", DB },
    { now: NOW },
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, "running");
  assert.equal(body.complete, false);
  assert.equal(body.receipt.status, "PARTIAL");
  assert.equal(body.receipt.complete, false);
  assert.notEqual(body.status, "complete");
  assert.notEqual(body.receipt.status, "READY");
});

test("SHADOW_STATUS_KEY cannot substitute for ADMIN_KEY when ADMIN_KEY is the configured secret", async () => {
  const clean = summary([result()]);
  const env = { ADMIN_KEY: "admin-key", DB: readDb(clean) };
  const wrongKey = await handleAdminDigestShadow(
    new Request("https://w/admin/digest-shadow", { headers: { authorization: "Bearer not-the-key" } }),
    env,
  );
  assert.equal(wrongKey.status, 401);
  // No SHADOW_STATUS_KEY configured and a wrong key -> 401 (route is revealed by ADMIN_KEY being set).
  const noShadow = await handleAdminDigestShadow(
    new Request("https://w/admin/digest-shadow", { headers: { authorization: "Bearer shadow-key" } }),
    env,
  );
  assert.equal(noShadow.status, 401);
});

test("GET /admin/digest-shadow fails closed (404) when neither secret is configured", async () => {
  const closed = await handleAdminDigestShadow(
    new Request("https://w/admin/digest-shadow", { headers: { authorization: "Bearer anything" } }),
    { DB: readDb(summary([result()])) },
  );
  assert.equal(closed.status, 404);
});

test("authenticated operator override releases only a digest named by the redlined run", async () => {
  const redlined = summary([{ sub: "sub:er***", error: "boom" }]);
  const DB = holdDb(redlined);
  const response = await handleAdminDigestShadow(new Request("https://w/admin/digest-shadow", {
    method: "POST",
    headers: { authorization: "Bearer secret", "content-type": "application/json" },
    body: JSON.stringify({
      action: "override-hold",
      day: redlined.run_day,
      digest_ids: ["sub:er***"],
      reason: "Reviewed source output and approved delivery",
    }),
  }), { ADMIN_KEY: "secret", DB }, { now: HOLD_NOW });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.hold.overridden_digest_ids, ["sub:er***"]);
  assert.deepEqual(body.hold.active_digest_ids, []);
  assert.equal(body.hold.source_status, "REDLINES_AT_CUTOFF");
  assert.deepEqual([...DB.overrides], ["sub:er***"]);

  const invalid = await handleAdminDigestShadow(new Request("https://w/admin/digest-shadow", {
    method: "POST",
    headers: { authorization: "Bearer secret", "content-type": "application/json" },
    body: JSON.stringify({
      action: "override-hold",
      day: redlined.run_day,
      digest_ids: ["digest:unrelated"],
      reason: "Not actually affected",
    }),
  }), { ADMIN_KEY: "secret", DB }, { now: HOLD_NOW });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error, "hold-override-failed");
});

test("Worker cron, D1 migration, and independent scheduled wake monitor are wired", () => {
  const wrangler = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const migration = readFileSync(new URL("../migrations/0014_digest_shadow.sql", import.meta.url), "utf8");
  const holdMigration = readFileSync(new URL("../migrations/0015_digest_shadow_hold.sql", import.meta.url), "utf8");
  const ontologyMigration = readFileSync(new URL("../migrations/0020_ontology_delta_shadow.sql", import.meta.url), "utf8");
  const workflow = readFileSync(new URL("../../.github/workflows/digest-shadow-monitor.yml", import.meta.url), "utf8");
  const runner = readFileSync(new URL("../../tools/external_schedule_runner.mjs", import.meta.url), "utf8");
  const monitor = readFileSync(new URL("../../tools/digest_shadow_monitor.mjs", import.meta.url), "utf8");
  assert.match(wrangler, /crons\s*=\s*\[\s*"0 8 \* \* \*",\s*"0 10 \* \* \*",\s*"0 12 \* \* \*",\s*"0 13 \* \* \*",?\s*\]/);
  assert.match(wrangler, /binding = "DIGEST_SHADOW_QUEUE"/);
  assert.match(wrangler, /queue = "crol-digest-shadow-rebuild"/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS digest_shadow_runs/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS digest_shadow_previews/);
  assert.match(holdMigration, /CREATE TABLE IF NOT EXISTS digest_shadow_hold_states/);
  assert.match(ontologyMigration, /CREATE TABLE IF NOT EXISTS ontology_delta_shadow_events/);
  assert.match(ontologyMigration, /transition_key TEXT PRIMARY KEY/);
  const schedules = readFileSync(new URL("../../tools/external_schedule_jobs.json", import.meta.url), "utf8");
  assert.match(schedules, /"id": "digest-shadow-monitor"/);
  assert.match(schedules, /"10 13 \* \* \*"/);
  assert.match(runner, /runDigestShadowJob/);
  assert.match(monitor, /degraded_receipt/);
  assert.match(holdMigration, /CREATE TABLE IF NOT EXISTS digest_shadow_hold_overrides/);
  assert.match(schedules, /"10 10 \* \* \*"/);
  assert.doesNotMatch(workflow, /schedule:|issues:\s*write|issues\.create/);
  assert.match(schedules, /"runner": "digest-shadow"/);
});

test("a judged watch raises an ops finding on its third consecutive failed rehearsal", () => {
  const watch = {
    previewId: "watch:sample", skipped: "judge-unavailable", freq: "weekly",
    selection_funnel: { source_candidates: 5, judge_unavailable: 1 },
  };
  const judgeHistory = [
    { day: "2026-08-03", unavailable: ["watch:sample"] },
    { day: "2026-08-10", unavailable: ["watch:sample"] },
  ];
  const now = new Date("2026-08-17T10:00:00.000Z");
  const run = { results: [{ previewId: "digest:sample", sections: [watch], selection_funnel: watch.selection_funnel }] };
  const skipped = buildDigestShadowSummary({ run, now, judgeHistory: judgeHistory.slice(1) });
  assert.deepEqual(skipped.judge_unavailable_watch_ids, ["watch:sample"]);
  assert.equal(skipped.selection_funnel.judge_unavailable, 1);
  assert.deepEqual(skipped.redlines, []);
  const failed = buildDigestShadowSummary({ run, now, judgeHistory });
  assert.deepEqual(failed.redlines.map(({ code }) => code), ["judge-unavailable"]);
  assert.deepEqual(failed.affected_digest_ids, []);
  const otherWatch = buildDigestShadowSummary({
    run, now, judgeHistory: [{ day: "2026-08-03", unavailable: ["watch:other"] }, judgeHistory[1]],
  });
  assert.deepEqual(otherWatch.redlines, []);
});
