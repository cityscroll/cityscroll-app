// Finite-domain checks for PASSPort round identity, admission, and cursor paging.
//
// Expectations come from the published snapshot rules: composite id
// rfx:<normalized EPIN>:<RFx id>, sort by due instant, release instant, EPIN,
// then RFx id, one cursor stream per mode, and fail-closed admission. The
// oracle below does not call buildPassportDiscovery. Dates are fixed fixtures.
// The D1 path is an in-memory sqlite stand-in, not a live database.
//
// Shared-EPIN round retention was already covered by the rounds reader in
// PR 3549. These checks replay that behavior. They do not record it as a
// newly found defect.
//
//   node --require ./tools/test_network.cjs --test worker/test/passport_discovery_invariants.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import { parseDeadlineValue } from "../../site/procurement_deadline_projection.mjs";
import { buildEpinIndex, joinPinToEpin, normId } from "../src/lib/passport_id_contract.mjs";
import { ensurePassportSchema, PASSPORT_STALE_AFTER_MS } from "../src/passport.mjs";
import { buildPassportDiscovery, handlePassportDiscovery } from "../src/passport_discovery.mjs";

const NOW = new Date("2026-12-12T17:00:00.000Z");
const FRESH = "2026-12-12T12:00:00.000Z";
const SOURCE_STAMP = "2026-12-12T11:00:00.000Z";
const EPINS = ["85826P0001", "EDU26Y1002"];
const RFX_IDS = ["41001", "41002"];
const DEADLINES = ["tied", "distinct"];
const OVERLAPS = ["none", "exact", "suffix", "both", "unrelated"];
const MODES = [false, true];
const LIMITS = [1, 2];
const DISTINCT_DUE = {
  "85826P0001:41001": "12/24/2026",
  "85826P0001:41002": "12/18/2026",
  "EDU26Y1002:41001": "12/22/2026",
  "EDU26Y1002:41002": "12/18/2026",
};

function freshMeta(extra = {}) {
  return {
    ingested_at: FRESH,
    last_ok: "true",
    last_modified: JSON.stringify({ rfx: SOURCE_STAMP }),
    ...extra,
  };
}

function metaFreshAt(now, extra = {}) {
  const ingested = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
  return {
    ingested_at: ingested,
    last_ok: "true",
    last_modified: JSON.stringify({ rfx: ingested }),
    ...extra,
  };
}

function row(fields) {
  const epin = fields.epin;
  return {
    epin,
    epin_norm: fields.epin_norm || normId(epin),
    rfp_id: fields.rfp_id,
    procurement_name: fields.name || `${epin} ${fields.rfp_id}`,
    agency: "Department of Education",
    rfx_status: fields.status ?? "Released",
    release_date: fields.release ?? "12/1/2026",
    due_date: fields.due ?? "12/20/2026",
    procurement_method: fields.method ?? "RFI",
    main_commodity: "Educational Services",
  };
}

function permutations(items) {
  if (items.length <= 1) return [items.slice()];
  const out = [];
  for (let index = 0; index < items.length; index += 1) {
    const rest = items.slice(0, index).concat(items.slice(index + 1));
    for (const perm of permutations(rest)) out.push([items[index], ...perm]);
  }
  return out;
}

function nyParts(ms) {
  const bag = {};
  for (const part of new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms))) {
    if (part.type !== "literal") bag[part.type] = part.value;
  }
  const hour = bag.hour === "24" ? "00" : bag.hour;
  return {
    date: `${bag.year}-${bag.month}-${bag.day}`,
    clock: `${hour}:${bag.minute}:${bag.second}`,
  };
}

// A civil time is definite only when exactly one of UTC-4 or UTC-5 reproduces
// that America/New_York wall time. Date-only dues end on the last millisecond
// of that New York date. Date-only releases start at New York midnight.
function nycWallToMs(date, clock) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || "");
  const time = /^(\d{2}):(\d{2}):(\d{2})$/.exec(clock || "");
  if (!match || !time) return null;
  const asUtc = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(time[1]),
    Number(time[2]),
    Number(time[3]),
  );
  const hits = [];
  for (const offsetHours of [-4, -5]) {
    const ms = asUtc - offsetHours * 3600 * 1000;
    const parts = nyParts(ms);
    if (parts.date === date && parts.clock === clock) hits.push(ms);
  }
  const unique = [...new Set(hits)];
  return unique.length === 1 ? unique[0] : null;
}

function nextIsoDate(date) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || "");
  if (!match) return null;
  const utc = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  utc.setUTCDate(utc.getUTCDate() + 1);
  return utc.toISOString().slice(0, 10);
}

function instantFor(raw, role) {
  const parsed = parseDeadlineValue(raw);
  if (!parsed?.ok || !parsed.date) return null;
  if (parsed.wall_time) return nycWallToMs(parsed.date, parsed.wall_time);
  if (role === "due") {
    const next = nextIsoDate(parsed.date);
    const start = next ? nycWallToMs(next, "00:00:00") : null;
    return start == null ? null : start - 1;
  }
  return nycWallToMs(parsed.date, "00:00:00");
}

function calendarDate(raw) {
  const parsed = parseDeadlineValue(raw);
  return parsed?.ok ? parsed.date : null;
}

function requestKind(method) {
  const text = String(method || "").trim();
  if (!text) return null;
  if (/^rfi\b/i.test(text) || /request for information/i.test(text)) return "information_request";
  if (
    /competitive\s+sealed\s+(proposal|bid)/i.test(text)
    || /^rfp\b/i.test(text)
    || /request for proposal/i.test(text)
  ) {
    return "competitive_solicitation";
  }
  return null;
}

function compareConfirmed(left, right) {
  if (left.dueMs !== right.dueMs) return left.dueMs - right.dueMs;
  if (left.releaseMs !== right.releaseMs) return left.releaseMs - right.releaseMs;
  if (left.epin !== right.epin) return left.epin < right.epin ? -1 : 1;
  if (left.rfpId !== right.rfpId) return left.rfpId < right.rfpId ? -1 : 1;
  return 0;
}

function noticesFor(overlap) {
  if (overlap === "exact") return ["85826P0001"];
  if (overlap === "suffix") return ["85826P0001A001"];
  if (overlap === "both") return ["85826P0001", "EDU26Y1002"];
  if (overlap === "unrelated") return ["85826P9999"];
  return [];
}

function matchedNorms(rows, notices) {
  const index = buildEpinIndex(rows.map((item) => item.epin || item.epin_norm));
  const matched = new Set();
  for (const pin of notices) {
    const hit = joinPinToEpin(pin, index);
    if (hit?.epin) matched.add(hit.epin);
  }
  return matched;
}

function ingestStatus(meta, now) {
  if (!meta || meta.ok === false) return "unavailable";
  if (String(meta.last_ok) !== "true") return "interrupted";
  if (String(meta.rfx_import || "") === "partial") return "partial";
  const ingested = meta.ingested_at ? Date.parse(String(meta.ingested_at)) : Number.NaN;
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(ingested) || nowMs - ingested > PASSPORT_STALE_AFTER_MS) return "stale";
  return null;
}

function classifyOracle(item, matched, nowMs, includeRounds) {
  const epin = String(item.epin || "").trim();
  const rfpId = String(item.rfp_id || "").trim();
  const method = String(item.procurement_method || "").trim();
  const statusKey = String(item.rfx_status || "").trim().toLowerCase();
  if (!epin || !rfpId || !method) return "partial";
  const notice = matched.has(normId(epin));
  if (notice && !includeRounds) return "matched_notice";
  if (/restricted/i.test(statusKey) || /restricted/i.test(method)) return "restricted";
  const releaseMs = instantFor(item.release_date, "release");
  const dueMs = instantFor(item.due_date, "due");
  if (releaseMs == null || dueMs == null) return "unknown_date";
  if (statusKey === "withdrawn" || statusKey === "cancelled" || statusKey === "canceled") return "withdrawn";
  if (statusKey === "planned" || releaseMs > nowMs) return "planned";
  if (statusKey !== "released") return "expired";
  if (dueMs < nowMs) return "expired";
  const kind = requestKind(method);
  if (!kind) return "unclassified";
  return {
    kind,
    notice,
    dueMs,
    releaseMs,
    epin,
    rfpId,
    id: `rfx:${normId(epin)}:${rfpId}`,
    due: calendarDate(item.due_date),
    release: calendarDate(item.release_date),
  };
}

function expectSnapshot(rows, notices, { includeRounds, now = NOW, rowBudget = 2000 } = {}) {
  const ordered = rows.slice().sort((left, right) => (
    String(left.epin_norm || normId(left.epin)).localeCompare(String(right.epin_norm || normId(right.epin)))
    || String(left.rfp_id || "").localeCompare(String(right.rfp_id || ""))
  ));
  const dropped = Math.max(0, ordered.length - rowBudget);
  const scan = dropped ? ordered.slice(0, rowBudget) : ordered;
  const matched = matchedNorms(scan, notices);
  const excluded = {
    planned: 0, expired: 0, withdrawn: 0, unknown_date: 0, restricted: 0,
    partial: 0, matched_notice: 0, unclassified: 0, budget: dropped,
  };
  const confirmed = [];
  for (const item of scan) {
    const outcome = classifyOracle(item, matched, now.getTime(), includeRounds);
    if (typeof outcome === "string") excluded[outcome] += 1;
    else confirmed.push(outcome);
  }
  confirmed.sort(compareConfirmed);
  return {
    confirmed,
    excluded,
    ids: confirmed.map((item) => item.id),
    information: confirmed.filter((item) => item.kind === "information_request").length,
    competitive: confirmed.filter((item) => item.kind === "competitive_solicitation").length,
  };
}

function domainRows(deadline) {
  return EPINS.flatMap((epin) => RFX_IDS.map((rfpId) => {
    const key = `${epin}:${rfpId}`;
    return row({
      epin,
      rfp_id: rfpId,
      due: deadline === "distinct" ? DISTINCT_DUE[key] : "12/20/2026",
      method: rfpId === "41001" ? "RFI" : "Request for Proposal",
      name: key,
    });
  }));
}

function pagePure(input) {
  const pages = [];
  let cursor;
  for (let guard = 0; guard < 12; guard += 1) {
    const result = buildPassportDiscovery({ ...input, cursor });
    assert.equal(result.ok, true, input.label || "pure page");
    pages.push(result.body);
    cursor = result.body.page.next_cursor;
    if (!cursor) return pages;
  }
  assert.fail(`cursor did not terminate${input.label ? `: ${input.label}` : ""}`);
}

function assertPages(pages, expected, { complete, label }) {
  const ids = pages.flatMap((body) => body.requests.map((request) => request.id));
  assert.deepEqual(ids, expected.ids, label);
  assert.equal(new Set(ids).size, ids.length, label);
  assert.equal(pages.at(-1).page.next_cursor, null, label);
  for (const body of pages) {
    assert.equal(body.coverage.confirmed_open, expected.confirmed.length, label);
    assert.equal(body.coverage.information_requests, expected.information, label);
    assert.equal(body.coverage.competitive_solicitations, expected.competitive, label);
    assert.deepEqual(body.coverage.excluded, expected.excluded, label);
    assert.equal(body.coverage.completed_ingest, true, label);
    assert.equal(body.coverage.stale, false, label);
    assert.equal(body.page.returned, body.requests.length, label);
    if (complete) {
      assert.equal(body.coverage.status, "complete", label);
      assert.equal(body.coverage.omitted_over_byte_budget, 0, label);
    }
  }
  expected.confirmed.forEach((item, index) => {
    const request = pages.flatMap((body) => body.requests)[index];
    assert.equal(request.id, item.id, label);
    assert.equal(request.epin, item.epin, label);
    assert.equal(request.rfp_id, item.rfpId, label);
    assert.equal(request.type, item.kind, label);
    assert.equal(request.due, item.due, label);
    assert.equal(request.release, item.release, label);
    assert.equal(request.state.trim().toLowerCase(), "released", label);
    if (Object.hasOwn(request, "notice_pin_match")) {
      assert.equal(request.notice_pin_match, item.notice, label);
    } else {
      assert.equal(item.notice, false, label);
    }
  });
}

const ROW_KEYS = EPINS.flatMap((epin) => RFX_IDS.map((rfpId) => `${epin}:${rfpId}`));
const ROW_PERMS = permutations(ROW_KEYS);

test("positive control: one released future-dated round is confirmed open", () => {
  const rows = [row({
    epin: "85826P0001",
    rfp_id: "41001",
    name: "Open information round",
    method: "RFI",
    status: " \tReleased\t ",
  })];
  const expected = expectSnapshot(rows, [], { includeRounds: true });
  assert.equal(expected.ids.length, 1);
  assert.deepEqual(expected.ids, ["rfx:85826P0001:41001"]);
  const result = buildPassportDiscovery({
    rows,
    notices: [],
    meta: freshMeta(),
    now: NOW,
    includeRounds: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.body.coverage.status, "complete");
  assert.deepEqual(result.body.requests.map((request) => request.id), expected.ids);
  assert.equal(result.body.requests[0].type, "information_request");
  assert.equal(result.body.requests[0].notice_pin_match, false);
});

test("finite domain keeps composite identity, overlap, and cursor order under every permutation", () => {
  assert.equal(ROW_PERMS.length, 24);
  assert.equal(new Set(ROW_PERMS.map((perm) => perm.join("|"))).size, 24);
  const started = performance.now();
  let snapshots = 0;
  let buildCalls = 0;
  let crossModeChecked = false;

  for (const deadline of DEADLINES) {
    const base = domainRows(deadline);
    const byKey = new Map(base.map((item) => [`${item.epin}:${item.rfp_id}`, item]));
    for (const overlap of OVERLAPS) {
      const notices = noticesFor(overlap);
      for (const includeRounds of MODES) {
        const expected = expectSnapshot(base, notices, { includeRounds });
        for (const [permIndex, perm] of ROW_PERMS.entries()) {
          const rows = perm.map((key) => byKey.get(key));
          for (const limit of LIMITS) {
            const label = `${deadline}/${overlap}/${includeRounds ? "rounds" : "default"}/limit${limit}/perm${permIndex}`;
            const pages = pagePure({
              rows,
              notices,
              meta: freshMeta(),
              now: NOW,
              includeRounds,
              limit,
              label,
            });
            buildCalls += pages.length;
            assertPages(pages, expected, { complete: true, label });
            snapshots += 1;
          }
          if (!crossModeChecked && deadline === "tied" && overlap === "none" && includeRounds && permIndex === 0) {
            const roundsCursor = pagePure({
              rows,
              notices,
              meta: freshMeta(),
              now: NOW,
              includeRounds: true,
              limit: 1,
              label: "rounds-cursor",
            })[0].page.next_cursor;
            const defaultCursor = pagePure({
              rows,
              notices,
              meta: freshMeta(),
              now: NOW,
              includeRounds: false,
              limit: 1,
              label: "default-cursor",
            })[0].page.next_cursor;
            buildCalls += 2;
            assert.equal(typeof roundsCursor, "string");
            assert.equal(typeof defaultCursor, "string");
            const roundsRejected = buildPassportDiscovery({
              rows, notices, meta: freshMeta(), now: NOW, includeRounds: false, cursor: roundsCursor, limit: 1,
            });
            const defaultRejected = buildPassportDiscovery({
              rows, notices, meta: freshMeta(), now: NOW, includeRounds: true, cursor: defaultCursor, limit: 1,
            });
            buildCalls += 2;
            assert.deepEqual(roundsRejected, { ok: false, error: "invalid_cursor" });
            assert.deepEqual(defaultRejected, { ok: false, error: "invalid_cursor" });
            crossModeChecked = true;
          }
        }
      }
    }
  }

  const elapsed = performance.now() - started;
  assert.equal(snapshots, DEADLINES.length * OVERLAPS.length * MODES.length * ROW_PERMS.length * LIMITS.length);
  assert.equal(snapshots, 960);
  assert.ok(buildCalls >= snapshots);
  assert.equal(crossModeChecked, true);
  assert.ok(elapsed < 10000, `finite domain elapsed ${elapsed}ms`);
});

test("invalid materialization never confirms an otherwise open round", () => {
  const rows = [row({ epin: "85826P0001", rfp_id: "41001", method: "RFI", name: "Would be open" })];
  const staleAt = new Date(NOW.getTime() - PASSPORT_STALE_AFTER_MS - 1).toISOString();
  const exactAge = new Date(NOW.getTime() - PASSPORT_STALE_AFTER_MS).toISOString();
  const cases = [
    ["missing meta", { meta: null }, "unavailable"],
    ["reader failed", { meta: freshMeta({ ok: false }) }, "unavailable"],
    ["notices unavailable", { meta: freshMeta(), noticesAvailable: false }, "unavailable"],
    ["failed refresh", { meta: freshMeta({ last_ok: "false" }) }, "interrupted"],
    ["partial import", { meta: freshMeta({ rfx_import: "partial" }) }, "partial"],
    ["stale age", { meta: freshMeta({ ingested_at: staleAt }) }, "stale"],
    ["missing ingested_at", { meta: { last_ok: "true" } }, "stale"],
  ];
  for (const [label, extra, status] of cases) {
    assert.equal(extra.noticesAvailable === false ? "unavailable" : ingestStatus(extra.meta, NOW), status, label);
    const result = buildPassportDiscovery({ rows, notices: [], now: NOW, includeRounds: true, ...extra });
    assert.equal(result.ok, true, label);
    assert.equal(result.body.coverage.status, status, label);
    assert.equal(result.body.coverage.completed_ingest, false, label);
    assert.equal(result.body.coverage.confirmed_open, 0, label);
    assert.deepEqual(result.body.requests, [], label);
    assert.equal(result.body.page.next_cursor, null, label);
  }
  const boundary = buildPassportDiscovery({
    rows,
    notices: [],
    meta: freshMeta({ ingested_at: exactAge }),
    now: NOW,
    includeRounds: true,
  });
  assert.equal(ingestStatus(freshMeta({ ingested_at: exactAge }), NOW), null);
  assert.deepEqual(boundary.body.requests.map((request) => request.id), ["rfx:85826P0001:41001"]);
});

test("restricted, expired, unknown, and New York boundary rows stay fail-closed or open exactly", () => {
  const cases = [
    {
      label: "past due",
      row: row({ epin: "85826P0001", rfp_id: "41001", method: "RFI", due: "12/1/2026", release: "11/1/2026" }),
      now: NOW,
      bucket: "expired",
    },
    {
      label: "closed status",
      row: row({ epin: "85826P0001", rfp_id: "41001", method: "RFI", status: "Closed" }),
      now: NOW,
      bucket: "expired",
    },
    {
      label: "withdrawn",
      row: row({ epin: "85826P0001", rfp_id: "41001", method: "RFI", status: "Withdrawn" }),
      now: NOW,
      bucket: "withdrawn",
    },
    {
      label: "restricted method",
      row: row({ epin: "85826P0001", rfp_id: "41001", method: "Restricted RFI" }),
      now: NOW,
      bucket: "restricted",
    },
    {
      label: "unparseable due",
      row: row({ epin: "85826P0001", rfp_id: "41001", method: "RFI", due: "soon" }),
      now: NOW,
      bucket: "unknown_date",
    },
    {
      label: "future release",
      row: row({ epin: "85826P0001", rfp_id: "41001", method: "RFI", release: "12/20/2026", due: "1/15/2027" }),
      now: NOW,
      bucket: "planned",
    },
    {
      label: "missing method",
      row: row({ epin: "85826P0001", rfp_id: "41001", method: "" }),
      now: NOW,
      bucket: "partial",
    },
    {
      label: "unclassified method",
      row: row({ epin: "85826P0001", rfp_id: "41001", method: "Task Order" }),
      now: NOW,
      bucket: "unclassified",
    },
    {
      label: "spring gap",
      row: row({
        epin: "85826P0001", rfp_id: "41001", method: "RFI",
        release: "3/1/2026", due: "3/8/2026 2:30:00 AM",
      }),
      now: new Date("2026-03-08T05:00:00.000Z"),
      bucket: "unknown_date",
    },
    {
      label: "fall ambiguous wall time",
      row: row({
        epin: "85826P0001", rfp_id: "41001", method: "RFI",
        release: "10/1/2026", due: "11/1/2026 1:30:00 AM",
      }),
      now: new Date("2026-10-15T15:00:00.000Z"),
      bucket: "unknown_date",
    },
  ];
  for (const entry of cases) {
    const meta = metaFreshAt(entry.now);
    assert.equal(ingestStatus(meta, entry.now), null, entry.label);
    const expected = expectSnapshot([entry.row], [], { includeRounds: true, now: entry.now });
    assert.equal(expected.confirmed.length, 0, entry.label);
    assert.equal(expected.excluded[entry.bucket], 1, entry.label);
    const result = buildPassportDiscovery({
      rows: [entry.row],
      notices: [],
      meta,
      now: entry.now,
      includeRounds: true,
    });
    assert.equal(result.ok, true, entry.label);
    assert.equal(result.body.coverage.status, "complete", entry.label);
    assert.deepEqual(result.body.requests, [], entry.label);
    assert.equal(result.body.coverage.confirmed_open, 0, entry.label);
    assert.equal(result.body.coverage.excluded[entry.bucket], 1, entry.label);
  }

  const dueMs = instantFor("12/12/2026", "due");
  const springMs = instantFor("3/8/2026 1:30:00 AM", "due");
  assert.equal(typeof dueMs, "number");
  assert.equal(typeof springMs, "number");
  const openCases = [
    {
      label: "last millisecond of a date-only due",
      row: row({ epin: "85826P0001", rfp_id: "41001", method: "RFP", due: "12/12/2026", release: "12/1/2026" }),
      now: new Date(dueMs),
      kind: "competitive_solicitation",
    },
    {
      label: "spring-forward 1:30 AM is a definite instant",
      row: row({
        epin: "EDU26Y1002", rfp_id: "41002", method: "RFI",
        release: "3/1/2026", due: "3/8/2026 1:30:00 AM",
      }),
      now: new Date(springMs),
      kind: "information_request",
    },
  ];
  for (const entry of openCases) {
    const meta = metaFreshAt(entry.now);
    const expected = expectSnapshot([entry.row], [], { includeRounds: false, now: entry.now });
    assert.equal(expected.confirmed.length, 1, entry.label);
    const result = buildPassportDiscovery({
      rows: [entry.row],
      notices: [],
      meta,
      now: entry.now,
      includeRounds: false,
    });
    assert.deepEqual(result.body.requests.map((request) => [request.id, request.type]), [
      [expected.ids[0], entry.kind],
    ], entry.label);
    assert.equal(result.body.coverage.status, "complete", entry.label);
  }
  const expiredBoundary = buildPassportDiscovery({
    rows: [row({ epin: "85826P0001", rfp_id: "41001", method: "RFP", due: "12/12/2026", release: "12/1/2026" })],
    notices: [],
    meta: metaFreshAt(new Date(dueMs + 1)),
    now: new Date(dueMs + 1),
  });
  assert.deepEqual(expiredBoundary.body.requests, []);
  assert.equal(expiredBoundary.body.coverage.excluded.expired, 1);
});

test("tied cursor paging stays complete while row and byte caps stay bounded", () => {
  const tied = domainRows("tied");
  const tiedExpected = expectSnapshot(tied, [], { includeRounds: true });
  assert.equal(tiedExpected.ids.length, 4);
  assert.deepEqual(tiedExpected.ids, [
    "rfx:85826P0001:41001",
    "rfx:85826P0001:41002",
    "rfx:EDU26Y1002:41001",
    "rfx:EDU26Y1002:41002",
  ]);
  const tiedPages = pagePure({
    rows: tied.slice().reverse(),
    notices: [],
    meta: freshMeta(),
    now: NOW,
    includeRounds: true,
    limit: 1,
    label: "tie",
  });
  assertPages(tiedPages, tiedExpected, { complete: true, label: "tie" });
  assert.equal(tiedPages.length, 4);

  const cappedRows = [1, 2, 3, 4].map((n) => row({
    epin: `M00000${n}`,
    rfp_id: `500${n}`,
    method: n % 2 === 0 ? "RFP" : "RFI",
    name: `Cap ${n}`,
  }));
  const scanned = expectSnapshot(cappedRows, [], { includeRounds: false, rowBudget: 2 });
  assert.equal(scanned.excluded.budget, 2);
  assert.equal(scanned.ids.length, 2);
  const rowPages = pagePure({
    rows: cappedRows.slice().reverse(),
    notices: [],
    meta: freshMeta(),
    now: NOW,
    rowBudget: 2,
    limit: 1,
    label: "row-cap",
  });
  assert.equal(rowPages[0].coverage.status, "bounded");
  assertPages(rowPages, scanned, { complete: false, label: "row-cap" });
  assert.equal(rowPages.some((body) => body.coverage.status === "complete"), false);
  for (const id of ["rfx:M000003:5003", "rfx:M000004:5004"]) {
    assert.equal(rowPages.flatMap((body) => body.requests).some((request) => request.id === id), false);
  }

  const bulky = [1, 2, 3].map((n) => row({
    epin: `B00000${n}`,
    rfp_id: `600${n}`,
    method: "RFI",
    name: `Byte ${n} ${"x".repeat(180)}`,
  }));
  const roomy = buildPassportDiscovery({
    rows: bulky,
    notices: [],
    meta: freshMeta(),
    now: NOW,
    byteBudget: 100000,
    limit: 3,
  });
  const fullIds = expectSnapshot(bulky, [], { includeRounds: false }).ids;
  assert.deepEqual(roomy.body.requests.map((request) => request.id), fullIds);
  assert.equal(roomy.body.coverage.status, "complete");
  const tightBudget = Buffer.byteLength(JSON.stringify(roomy.body)) - 1;
  const tightPages = pagePure({
    rows: bulky,
    notices: [],
    meta: freshMeta(),
    now: NOW,
    byteBudget: tightBudget,
    limit: 3,
    label: "byte-cap",
  });
  assert.ok(tightPages[0].coverage.omitted_over_byte_budget >= 1);
  assert.equal(tightPages[0].coverage.status, "bounded");
  assert.ok(tightPages[0].requests.length >= 1);
  assert.ok(tightPages[0].requests.length < fullIds.length);
  assert.deepEqual(
    tightPages[0].requests.map((request) => request.id),
    fullIds.slice(0, tightPages[0].requests.length),
  );
  assert.deepEqual(tightPages.flatMap((body) => body.requests.map((request) => request.id)), fullIds);
  assert.equal(tightPages[0].coverage.confirmed_open, fullIds.length);
  assert.equal(tightPages[0].coverage.excluded.budget, 0);
});

function sqliteDb() {
  const sqlite = new DatabaseSync(":memory:");
  const db = {
    prepare(sql) {
      const text = String(sql);
      let args = [];
      const statement = () => sqlite.prepare(text);
      const api = {
        bind(...values) {
          args = values;
          return api;
        },
        async run() {
          statement().run(...args);
          return { success: true };
        },
        async all() {
          return { results: statement().all(...args) };
        },
        async first() {
          return statement().get(...args) ?? null;
        },
      };
      return api;
    },
    async batch(statements) {
      for (const statement of statements) await statement.run();
      return [];
    },
  };
  return { sqlite, db };
}

test("D1 fixture route matches the oracle and rejects a cross-mode cursor", async () => {
  const released = domainRows("distinct").slice().reverse();
  const expired = row({
    epin: "22222A0001",
    rfp_id: "40001",
    method: "RFI",
    due: "1/2/2026",
    release: "12/1/2025",
    name: "Past due released",
  });
  const planned = row({
    epin: "11111A0001",
    rfp_id: "40000",
    method: "RFI",
    status: "Planned",
    release: "12/20/2026",
    due: "1/15/2027",
    name: "Planned decoy",
  });
  const notices = ["85826P0001A001"];
  const visible = [expired, ...released];
  const { sqlite, db } = sqliteDb();
  try {
    await ensurePassportSchema({ DB: db });
    sqlite.exec("CREATE TABLE notices (pin TEXT)");
    const insertNotice = sqlite.prepare("INSERT INTO notices (pin) VALUES (?)");
    const insertMeta = sqlite.prepare("INSERT INTO passport_ingest_meta (key, value) VALUES (?, ?)");
    const insertRfx = sqlite.prepare(`INSERT INTO passport_rfx (
      epin, epin_norm, rfp_id, procurement_name, agency, rfx_status, release_date,
      due_date, procurement_method, main_commodity, industry, payload, ingested_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    sqlite.exec("BEGIN");
    for (const [key, value] of Object.entries(freshMeta())) insertMeta.run(key, value);
    for (const pin of notices) insertNotice.run(pin);
    for (const item of [planned, ...visible]) {
      insertRfx.run(
        item.epin,
        item.epin_norm,
        item.rfp_id,
        item.procurement_name,
        item.agency,
        item.rfx_status,
        item.release_date,
        item.due_date,
        item.procurement_method,
        item.main_commodity,
        "",
        "{}",
        FRESH,
      );
    }
    sqlite.exec("COMMIT");

    const originalFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = () => {
      fetched += 1;
      throw new Error("upstream read");
    };
    try {
      for (const includeRounds of MODES) {
        const expected = expectSnapshot(visible, notices, { includeRounds });
        assert.equal(expected.excluded.planned, 0);
        assert.equal(expected.excluded.expired, 1);
        assert.equal(expected.ids.includes("rfx:11111A0001:40000"), false);
        assert.equal(expected.ids.includes("rfx:22222A0001:40001"), false);
        for (const limit of LIMITS) {
          let cursor = null;
          const ids = [];
          for (let guard = 0; guard < 12; guard += 1) {
            const params = new URLSearchParams({ limit: String(limit) });
            if (includeRounds) params.set("include", "rounds");
            if (cursor) params.set("cursor", cursor);
            const response = await handlePassportDiscovery(
              new Request(`https://api.cityscroll.org/passport-discovery?${params}`),
              { DB: db },
              { now: NOW },
            );
            assert.equal(response.status, 200);
            const body = await response.json();
            const pure = buildPassportDiscovery({
              rows: visible,
              notices,
              meta: freshMeta(),
              now: NOW,
              includeRounds,
              limit,
              cursor,
            });
            assert.equal(pure.ok, true);
            assert.deepEqual(body.requests.map((request) => request.id), pure.body.requests.map((request) => request.id));
            assert.equal(body.page.next_cursor, pure.body.page.next_cursor);
            assert.equal(body.coverage.confirmed_open, expected.confirmed.length);
            assert.equal(body.coverage.excluded.planned, 0);
            assert.equal(body.coverage.excluded.expired, 1);
            assert.equal(body.coverage.excluded.budget, 0);
            assert.equal(body.coverage.status, "complete");
            if (includeRounds) {
              for (const request of body.requests) {
                const match = expected.confirmed.find((item) => item.id === request.id);
                assert.equal(request.notice_pin_match, match.notice);
              }
            }
            ids.push(...body.requests.map((request) => request.id));
            cursor = body.page.next_cursor;
            if (!cursor) break;
          }
          assert.equal(cursor, null);
          assert.deepEqual(ids, expected.ids);
        }
      }

      const roundsFirst = await handlePassportDiscovery(
        new Request("https://api.cityscroll.org/passport-discovery?include=rounds&limit=1"),
        { DB: db },
        { now: NOW },
      );
      const roundsBody = await roundsFirst.json();
      const defaultFirst = await handlePassportDiscovery(
        new Request("https://api.cityscroll.org/passport-discovery?limit=1"),
        { DB: db },
        { now: NOW },
      );
      const defaultBody = await defaultFirst.json();
      for (const [query, error] of [
        [`cursor=${encodeURIComponent(roundsBody.page.next_cursor)}`, "invalid_cursor"],
        [`include=rounds&cursor=${encodeURIComponent(defaultBody.page.next_cursor)}`, "invalid_cursor"],
      ]) {
        const response = await handlePassportDiscovery(
          new Request(`https://api.cityscroll.org/passport-discovery?${query}`),
          { DB: db },
          { now: NOW },
        );
        assert.equal(response.status, 400);
        assert.deepEqual(await response.json(), {
          schema: "cityscroll.passport_discovery.v1",
          error,
        });
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.equal(fetched, 0);
    const loaded = buildPassportDiscovery({
      rows: [planned, ...visible],
      notices,
      meta: freshMeta(),
      now: NOW,
      includeRounds: true,
    });
    assert.equal(loaded.body.coverage.excluded.planned, 1);
    assert.deepEqual(
      loaded.body.requests.map((request) => request.id),
      expectSnapshot(visible, notices, { includeRounds: true }).ids,
    );
  } finally {
    sqlite.close();
  }
});
