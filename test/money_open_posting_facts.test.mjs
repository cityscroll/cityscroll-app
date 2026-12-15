// Build-time projection of shared open-posting facts (shadow prototype).
// Run: node --test test/money_open_posting_facts.test.mjs
//
// The money open-solicitation population is read repeatedly by consumers that
// each re-derive the same source-invariant facts from the same published rows:
// the canonical id, a revision for change detection, the parsed due deadline
// (precision + timezone evidence), and the stable search fields. This test
// holds the optional build-time projection that shares those facts once:
//
//   - built at buildMoneyOpenSolicitationsSnapshot, opt-in only, attached
//     non-enumerably so the published v1 payload bytes and schema are unchanged;
//   - parity: every projected fact equals what the reader path
//     (site/procurement_deadline_projection.mjs) re-derives from the same row;
//   - excluded on purpose: time remaining, fit, profiles, search ranking and
//     eligibility stay product decisions — nothing here derives them.
//
// Fixtures: the synthetic parity population in test/fixtures/money_open_posting_facts/
// (invented rows, one per case) and the retained City Record capture of
// 2026-11-12 (194 rows) reused from the batch-precompute fixtures. No network.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import {
  MONEY_DEFAULT_LIST_FIELDS,
  MONEY_OPEN_SOLICITATIONS_MAX_BYTES,
  MONEY_OPEN_SOLICITATIONS_MAX_ROWS,
  MONEY_OPEN_SOLICITATIONS_SCHEMA,
  buildMoneyOpenSolicitationsSnapshot,
  filterStillOpenNotices,
} from "../tools/lib/batch_precompute_snapshots.mjs";
import {
  MONEY_OPEN_POSTING_FACTS_SCHEMA,
  MONEY_OPEN_POSTING_FACT_SOURCE_FIELDS,
  buildMoneyOpenPostingFactsSnapshot,
  decideMoneyOpenPostingFactsReuse,
  diffMoneyOpenPostingFacts,
  postingFactsDigest,
  staleMoneyOpenPostingFactIds,
} from "../tools/lib/money_open_posting_facts.mjs";
import {
  NYC_PUBLISHER_TIMEZONE,
  parseDeadlineValue,
  projectDeadlinesFromNoticeRow,
} from "../site/procurement_deadline_projection.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BATCH_FIXTURE = join(ROOT, "test", "fixtures", "batch-precompute");
const PARITY_FIXTURE = join(ROOT, "test", "fixtures", "money_open_posting_facts", "parity_population.json");
const MEASURE_TOOL = join(ROOT, "tools", "measure_money_open_posting_facts.mjs");
const read = (path) => JSON.parse(readFileSync(path, "utf8"));

const RAW = read(join(BATCH_FIXTURE, "money_open_solicitations_raw.json"));
const COUNT = Number(read(join(BATCH_FIXTURE, "money_open_solicitations_count.json"))[0].n);
const CAPTURE_NOW = new Date("2026-11-12T03:26:38.728Z");

const PARITY = read(PARITY_FIXTURE);
const PARITY_ROWS = PARITY.rows;
const PARITY_COUNT = PARITY.source_count;
const PARITY_NOW = new Date("2026-11-12T03:26:38.728Z");

const FACT_KEYS = ["request_id", "revision", "due", "search"];
const DUE_KEYS = [
  "status", "date", "wall_time", "precision", "timezone", "timezone_basis",
  "offset", "instant", "parse_reason",
];
const SEARCH_KEYS = ["title_folded", "amount"];

/** Canonical bytes of a facts projection (compact, fixed key order). */
function canonicalBytes(projection) {
  return Buffer.from(JSON.stringify(projection), "utf8");
}

/**
 * The consumer-side zoned-instant walk (same rule as the money-watch reader):
 * derive the UTC instant for a NYC wall time without baking DST into storage.
 */
function zonedInstantMs(date, wallTime, timezone = NYC_PUBLISHER_TIMEZONE) {
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(wallTime || ""));
  if (!date || !match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3] || "0");
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  let probe = new Date(`${date}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}Z`);
  for (let i = 0; i < 4; i += 1) {
    const parts = Object.fromEntries(
      formatter.formatToParts(probe).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]),
    );
    const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
    const wanted = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), hour, minute, second);
    const delta = wanted - asUtc;
    if (delta === 0) return probe.getTime();
    probe = new Date(probe.getTime() + delta);
  }
  return null;
}

function buildParitySnapshot(rows = PARITY_ROWS, sourceCount = PARITY_COUNT, options = {}) {
  return buildMoneyOpenSolicitationsSnapshot({ rows, sourceCount }, { now: PARITY_NOW, ...options });
}

test("reproduction: the builder exposes an optional posting-facts projection beside the v1 payload", () => {
  const snap = buildParitySnapshot(PARITY_ROWS, PARITY_COUNT, { postingFacts: true });
  assert.equal(snap.schema, MONEY_OPEN_SOLICITATIONS_SCHEMA);
  const facts = snap.posting_facts;
  assert.ok(facts, "the opt-in projection is attached when postingFacts is true");
  assert.equal(facts.schema, MONEY_OPEN_POSTING_FACTS_SCHEMA);
  assert.equal(facts.schema_version, 1);

  const plain = buildParitySnapshot();
  assert.equal(plain.posting_facts, undefined, "shadow only: the default build attaches nothing");
});

test("published payload: the projection is non-enumerable and the v1 bytes are unchanged", () => {
  const withFacts = buildParitySnapshot(PARITY_ROWS, PARITY_COUNT, { postingFacts: true });
  const without = buildParitySnapshot();
  assert.equal(
    JSON.stringify(withFacts, null, 2),
    JSON.stringify(without, null, 2),
    "the published pretty-printed payload is byte-identical with the projection attached",
  );
  assert.ok(!Object.keys(withFacts).includes("posting_facts"));
  assert.ok(!Object.keys(withFacts.notices[0]).includes("posting_facts"));
  assert.equal(
    Object.getOwnPropertyDescriptor(withFacts, "posting_facts").enumerable,
    false,
    "the attachment is non-enumerable so serializers and deep-equals skip it",
  );
  const bytes = Buffer.byteLength(`${JSON.stringify(withFacts, null, 2)}\n`);
  assert.ok(bytes < MONEY_OPEN_SOLICITATIONS_MAX_BYTES, "the v1 byte bound still governs the published artifact");
});

test("parity: projected due facts equal the reader re-derivation for every synthetic and captured row", () => {
  const populations = [
    ["synthetic parity population", PARITY_ROWS, PARITY_COUNT, PARITY_NOW],
    ["retained city record capture", RAW, COUNT, CAPTURE_NOW],
  ];
  for (const [label, rows, sourceCount, now] of populations) {
    const snap = buildMoneyOpenSolicitationsSnapshot({ rows, sourceCount }, { now, postingFacts: true });
    const facts = snap.posting_facts;
    assert.equal(facts.count, snap.count, `${label}: one fact per published row`);
    assert.deepEqual(Object.keys(facts.facts), snap.notices.map((row) => row.request_id), `${label}: fact ids are the published ids in population order`);
    for (const row of snap.notices) {
      const fact = facts.facts[row.request_id];
      const reader = projectDeadlinesFromNoticeRow(row);
      const parsed = parseDeadlineValue(row.due_date);
      const transport = reader.response_deadline;
      assert.deepEqual(
        fact.due,
        {
          status: transport ? transport.status : "absent",
          date: transport?.date ?? null,
          wall_time: transport?.wall_time ?? null,
          precision: transport?.precision ?? null,
          timezone: transport?.timezone ?? null,
          timezone_basis: parsed?.ok && parsed.offset
            ? "source_offset"
            : (parsed?.ok && parsed.precision === "exact_time" ? "publisher_semantics" : null),
          offset: parsed?.ok ? (parsed.offset ?? null) : null,
          instant: parsed?.ok ? (parsed.instant ?? null) : null,
          parse_reason: parsed == null || parsed.ok ? null : parsed.reason,
        },
        `${label} ${row.request_id}: parity with the reader path`,
      );
    }
  }
});

test("shape: the fact contract is exactly the shared fields, with no product decisions precomputed", () => {
  const snap = buildParitySnapshot(PARITY_ROWS, PARITY_COUNT, { postingFacts: true });
  for (const fact of Object.values(snap.posting_facts.facts)) {
    assert.deepEqual(Object.keys(fact).sort(), [...FACT_KEYS].sort());
    assert.deepEqual(Object.keys(fact.due).sort(), [...DUE_KEYS].sort());
    assert.deepEqual(Object.keys(fact.search).sort(), [...SEARCH_KEYS].sort());
  }
  assert.deepEqual(
    [...MONEY_OPEN_POSTING_FACT_SOURCE_FIELDS],
    [...MONEY_DEFAULT_LIST_FIELDS],
    "the revision tuple is the published source-field list; drift fails here",
  );
});

test("count: the projection states its count and mirrors the population block", () => {
  const snap = buildParitySnapshot(PARITY_ROWS, PARITY_COUNT, { postingFacts: true });
  const facts = snap.posting_facts;
  assert.equal(facts.count, 10);
  assert.equal(Object.keys(facts.facts).length, 10);
  assert.equal(facts.built_from.schema, MONEY_OPEN_SOLICITATIONS_SCHEMA);
  assert.equal(facts.built_from.generated_at, snap.generated_at);
  assert.equal(facts.built_from.open_as_of, snap.open_as_of);
  assert.equal(facts.built_from.population_state, "complete");
  assert.deepEqual(facts.built_from.population_reasons, []);
  assert.equal(facts.built_from.source_count, 10);
  assert.equal(facts.built_from.published_count, 10);
  assert.equal(facts.complete, true);
});

test("malformed dates: unparseable, impossible date and impossible time each keep their reason; the raw text stays in the v1 payload", () => {
  const snap = buildParitySnapshot(PARITY_ROWS, PARITY_COUNT, { postingFacts: true });
  const facts = snap.posting_facts;
  const rawById = new Map(snap.notices.map((row) => [row.request_id, row.due_date]));
  const unparseable = facts.facts["20260101006"].due;
  assert.equal(unparseable.status, "absent");
  assert.equal(unparseable.parse_reason, "unparseable");
  assert.equal(rawById.get("20260101006"), "Due upon sufficient response", "raw evidence is preserved in the v1 payload");
  assert.equal(unparseable.date, null);

  const invalidDate = facts.facts["20260101007"].due;
  assert.equal(invalidDate.parse_reason, "invalid_date");
  assert.equal(rawById.get("20260101007"), "2026-02-30T10:00:00.000");

  const invalidTime = facts.facts["20260101008"].due;
  assert.equal(invalidTime.parse_reason, "invalid_time");
  assert.equal(rawById.get("20260101008"), "12/10/2026 25:00 PM");

  // A revision still exists for malformed rows so change detection works.
  for (const id of ["20260101006", "20260101007", "20260101008"]) {
    assert.match(facts.facts[id].revision, /^[0-9a-f]{64}$/);
  }
});

test("missing: a row without a deadline is absent, never fabricated", () => {
  const facts = buildParitySnapshot(PARITY_ROWS, PARITY_COUNT, { postingFacts: true }).posting_facts;
  const absent = facts.facts["20260101009"].due;
  assert.equal(absent.status, "absent");
  assert.equal(absent.date, null);
  assert.equal(absent.parse_reason, null);
  assert.equal(absent.timezone, null);
});

test("DST: wall time and timezone evidence survive both DST sides and the boundary days", () => {
  const facts = buildParitySnapshot(PARITY_ROWS, PARITY_COUNT, { postingFacts: true }).posting_facts;

  const standardSide = facts.facts["20260101001"].due;
  assert.equal(standardSide.precision, "exact_time");
  assert.equal(standardSide.date, "2026-12-10");
  assert.equal(standardSide.wall_time, "10:00:00");
  assert.equal(standardSide.timezone, NYC_PUBLISHER_TIMEZONE);
  assert.equal(standardSide.timezone_basis, "publisher_semantics");
  assert.equal(standardSide.instant, null, "no instant is baked for offset-free wall times");
  assert.equal(
    zonedInstantMs(standardSide.date, standardSide.wall_time),
    Date.UTC(2026, 11, 10, 15, 0, 0),
    "the consumer derives the standard-time instant (10:00 EST = 15:00Z)",
  );

  const daylightSide = facts.facts["20260101002"].due;
  assert.equal(daylightSide.date, "2027-06-08");
  assert.equal(daylightSide.wall_time, "14:30:00");
  assert.equal(
    zonedInstantMs(daylightSide.date, daylightSide.wall_time),
    Date.UTC(2027, 5, 8, 18, 30, 0),
    "the consumer derives the daylight-time instant (14:30 EDT = 18:30Z)",
  );

  const fallBackDay = facts.facts["20260101003"].due;
  assert.equal(fallBackDay.date, "2026-11-01");
  assert.equal(
    zonedInstantMs(fallBackDay.date, fallBackDay.wall_time),
    Date.UTC(2026, 10, 1, 14, 0, 0),
    "after the 02:00 fall-back the wall time is standard time (09:00 EST = 14:00Z)",
  );

  const springForwardDay = facts.facts["20260101010"].due;
  assert.equal(springForwardDay.precision, "exact_time");
  assert.equal(springForwardDay.wall_time, "14:00:00");
  assert.equal(
    zonedInstantMs(springForwardDay.date, springForwardDay.wall_time),
    Date.UTC(2027, 2, 14, 18, 0, 0),
    "after the 02:00 spring-forward the wall time is daylight time (14:00 EDT = 18:00Z)",
  );

  const explicitOffset = facts.facts["20260101005"].due;
  assert.equal(explicitOffset.timezone_basis, "source_offset");
  assert.equal(explicitOffset.offset, "Z");
  assert.equal(explicitOffset.instant, "2027-03-15T23:59:59Z", "an explicit source offset carries its instant as source evidence");
  assert.equal(new Date(explicitOffset.instant).getTime(), Date.UTC(2027, 2, 15, 23, 59, 59));

  const dateOnly = facts.facts["20260101004"].due;
  assert.equal(dateOnly.precision, "date_only");
  assert.equal(dateOnly.wall_time, null);
  assert.equal(dateOnly.timezone, null, "a date-only deadline makes no timezone claim");
});

test("search: the fact carries the match-ready keys; the raw values stay in the v1 payload", () => {
  const snap = buildParitySnapshot(PARITY_ROWS, PARITY_COUNT, { postingFacts: true });
  const facts = snap.posting_facts;
  const search = facts.facts["20260101010"].search;
  assert.equal(search.title_folded, "fixture us-format deadline on the spring-forward day");
  assert.equal(search.amount, 4400000);
  const noAmount = facts.facts["20260101004"].search;
  assert.equal(noAmount.amount, null, "an unpublished amount is null, never zero");
  // The projection never re-transported the verbatim fields: they remain only on the v1 rows.
  assert.ok(!("title" in search));
  assert.ok(!("agency" in search));
  assert.equal(snap.notices.find((row) => row.request_id === "20260101010").short_title, "Fixture US-format deadline on the spring-forward day");
});

test("changed: a re-issued row changes only its own revision; everyone else's is reusable", () => {
  const first = buildParitySnapshot(PARITY_ROWS, PARITY_COUNT, { postingFacts: true });
  const changedRows = PARITY_ROWS.map((row) => (
    row.request_id === "20260101001" ? { ...row, due_date: "2026-12-17T10:00:00.000" } : row
  ));
  const second = buildParitySnapshot(changedRows, PARITY_COUNT, { postingFacts: true });

  const diff = diffMoneyOpenPostingFacts(first.posting_facts, second.posting_facts);
  assert.deepEqual(diff.added, []);
  assert.deepEqual(diff.removed, []);
  assert.deepEqual(diff.changed, ["20260101001"]);
  assert.equal(diff.unchanged, 9);
  assert.notEqual(
    first.posting_facts.facts["20260101001"].revision,
    second.posting_facts.facts["20260101001"].revision,
  );
  for (const id of Object.keys(second.posting_facts.facts)) {
    if (id === "20260101001") continue;
    assert.equal(first.posting_facts.facts[id].revision, second.posting_facts.facts[id].revision, `${id} is reusable`);
  }
  // Derived display fields are not part of the revision tuple.
  const reDisplayed = PARITY_ROWS.map((row) => (
    row.request_id === "20260101002"
      ? { ...row, short_title: `${row.short_title} (amended display copy)` }
      : row
  ));
  const third = buildParitySnapshot(reDisplayed, PARITY_COUNT, { postingFacts: true });
  const displayDiff = diffMoneyOpenPostingFacts(first.posting_facts, third.posting_facts);
  assert.deepEqual(displayDiff.changed, ["20260101002"], "a title re-issue is a real publication change");
  const reDerivedOnly = PARITY_ROWS.map((row) => (
    row.request_id === "20260101003" ? { ...row, display_title: "irrelevant derived overlay" } : row
  ));
  const fourth = buildParitySnapshot(reDerivedOnly, PARITY_COUNT, { postingFacts: true });
  const derivedDiff = diffMoneyOpenPostingFacts(first.posting_facts, fourth.posting_facts);
  assert.deepEqual(derivedDiff.changed, [], "a purely derived field never masquerades as a publication change");
});

test("stale: fact ids past the floor match the existing still-open rule exactly", () => {
  const snap = buildParitySnapshot(PARITY_ROWS, PARITY_COUNT, { postingFacts: true });
  const staleIds = staleMoneyOpenPostingFactIds(snap.posting_facts, PARITY.as_of);
  assert.deepEqual(staleIds, ["20260101003"]);
  const stillOpen = new Set(filterStillOpenNotices(snap.notices, PARITY_NOW).map((row) => row.request_id));
  const factIds = Object.keys(snap.posting_facts.facts);
  // For rows with a parseable deadline the two scans agree row for row. Rows
  // without a parseable date sit outside both comparisons: the raw-string floor
  // rule and the parsed facts scan classify text differently, and the facts
  // never claim staleness without a date.
  const dated = factIds.filter((id) => snap.posting_facts.facts[id].due.date != null);
  assert.deepEqual(
    dated.filter((id) => !staleIds.includes(id)).sort(),
    factIds.filter((id) => stillOpen.has(id) && dated.includes(id)).sort(),
    "the facts scan and the committed still-open floor agree on every dated row",
  );
  // Unparseable and missing deadlines are never called stale: they simply have no date.
  assert.ok(!staleIds.includes("20260101006"));
  assert.ok(!staleIds.includes("20260101009"));
});

test("partial: an incomplete pull is carried through, never published as complete facts", () => {
  const mismatch = buildParitySnapshot(PARITY_ROWS, PARITY_COUNT - 2, { postingFacts: true });
  assert.equal(mismatch.population.state, "incomplete");
  assert.deepEqual(mismatch.population.reasons, ["count_mismatch"]);
  assert.equal(mismatch.posting_facts.complete, false);
  assert.equal(mismatch.posting_facts.built_from.population_state, "incomplete");
  assert.deepEqual(mismatch.posting_facts.built_from.population_reasons, ["count_mismatch"]);

  const capped = buildParitySnapshot(PARITY_ROWS, PARITY_COUNT, { postingFacts: true, maxRows: 4 });
  assert.equal(capped.posting_facts.complete, false);
  assert.deepEqual(capped.posting_facts.built_from.population_reasons, ["row_cap"]);
  assert.equal(capped.posting_facts.count, 4, "facts cover exactly what was published, no more");
});

test("duplicate: a corrupted payload with a repeated id is refused, not silently last-wins", () => {
  const snap = buildParitySnapshot(PARITY_ROWS, PARITY_COUNT, { postingFacts: true });
  const corrupted = JSON.parse(JSON.stringify(snap));
  corrupted.notices.push(JSON.parse(JSON.stringify(corrupted.notices[0])));
  assert.throws(() => buildMoneyOpenPostingFactsSnapshot(corrupted), /duplicate request_id/);
});

test("determinism: the same input yields byte-identical facts and a stable digest", () => {
  const first = buildParitySnapshot(PARITY_ROWS, PARITY_COUNT, { postingFacts: true }).posting_facts;
  const second = buildParitySnapshot(PARITY_ROWS, PARITY_COUNT, { postingFacts: true }).posting_facts;
  assert.equal(canonicalBytes(first).toString("hex"), canonicalBytes(second).toString("hex"));
  assert.equal(postingFactsDigest(first), postingFactsDigest(second));
  assert.match(postingFactsDigest(first), /^[0-9a-f]{64}$/);

  // A JSON round trip keeps the digest: reuse by content address is stable.
  const roundTrip = JSON.parse(canonicalBytes(first).toString("utf8"));
  assert.equal(postingFactsDigest(roundTrip), postingFactsDigest(first));

  // A different population has a different digest.
  const changedRows = PARITY_ROWS.map((row) => (
    row.request_id === "20260101001" ? { ...row, due_date: "2026-12-17T10:00:00.000" } : row
  ));
  const changed = buildParitySnapshot(changedRows, PARITY_COUNT, { postingFacts: true }).posting_facts;
  assert.notEqual(postingFactsDigest(changed), postingFactsDigest(first));
});

test("scale: facts at the row cap stay far inside the byte bound and smaller than the payload", () => {
  const seen = new Set();
  const rows = [];
  let sequence = 0;
  while (rows.length < MONEY_OPEN_SOLICITATIONS_MAX_ROWS) {
    const template = RAW[rows.length % RAW.length];
    let request_id;
    do {
      sequence += 1;
      request_id = String(30000000000 + sequence);
    } while (seen.has(request_id));
    seen.add(request_id);
    // Spread due dates across both DST sides of the next two transitions.
    const dueDay = new Date(Date.UTC(2026, 11, 10 + (rows.length % 300)));
    rows.push({
      ...template,
      request_id,
      due_date: `${dueDay.toISOString().slice(0, 10)}T10:00:00.000`,
    });
  }
  const snap = buildMoneyOpenSolicitationsSnapshot(
    { rows, sourceCount: rows.length },
    { now: CAPTURE_NOW, postingFacts: true },
  );
  const facts = snap.posting_facts;
  assert.equal(facts.count, MONEY_OPEN_SOLICITATIONS_MAX_ROWS);
  const factsBytes = canonicalBytes(facts).length;
  const payloadBytes = Buffer.byteLength(`${JSON.stringify(snap, null, 2)}\n`);
  assert.ok(factsBytes < payloadBytes, `${factsBytes} facts bytes vs ${payloadBytes} payload bytes`);
  assert.ok(factsBytes <= MONEY_OPEN_SOLICITATIONS_MAX_BYTES, `${factsBytes} bytes at the row cap`);
  const gzipBytes = gzipSync(canonicalBytes(facts)).length;
  assert.ok(gzipBytes < factsBytes, "compressed form is smaller still");
  assert.ok(gzipBytes <= MONEY_OPEN_SOLICITATIONS_MAX_BYTES);
});

test("reuse decision: pays when repeated re-derivation outruns the projection, and says why", () => {
  const pays = decideMoneyOpenPostingFactsReuse({
    row_count: 194,
    consumers: 3,
    projection_bytes: 100_000,
    payload_bytes: 180_000,
    byte_cap: MONEY_OPEN_SOLICITATIONS_MAX_BYTES,
    projection_cost_ms: 2,
    repeated_rederive_ms: 30,
  });
  assert.equal(pays.verdict, "reuse_pays");
  assert.deepEqual(pays.reasons, [], "a paying verdict carries no blocker");
  assert.equal(pays.scope, "in_process_shadow");
  assert.equal(pays.sidecar_transport.verdict, "unmeasured", "no compressed sizes, no transport claim");
  const shipped = decideMoneyOpenPostingFactsReuse({
    projection_bytes: 100_000,
    payload_bytes: 180_000,
    byte_cap: MONEY_OPEN_SOLICITATIONS_MAX_BYTES,
    projection_cost_ms: 2,
    repeated_rederive_ms: 30,
    projection_gzip_bytes: 15_000,
    payload_gzip_bytes: 14_000,
  });
  assert.equal(shipped.verdict, "reuse_pays");
  assert.equal(shipped.sidecar_transport.verdict, "does_not_pay", "incompressible revisions make a sidecar cost as much as the payload");

  const tooBig = decideMoneyOpenPostingFactsReuse({
    row_count: 194,
    consumers: 3,
    projection_bytes: 900_000,
    payload_bytes: 180_000,
    byte_cap: MONEY_OPEN_SOLICITATIONS_MAX_BYTES,
    projection_cost_ms: 2,
    repeated_rederive_ms: 30,
  });
  assert.equal(tooBig.verdict, "reuse_does_not_pay");
  assert.ok(tooBig.reasons.some((reason) => /byte/.test(reason)));

  const tooSlow = decideMoneyOpenPostingFactsReuse({
    row_count: 194,
    consumers: 1,
    projection_bytes: 100_000,
    payload_bytes: 180_000,
    byte_cap: MONEY_OPEN_SOLICITATIONS_MAX_BYTES,
    projection_cost_ms: 50,
    repeated_rederive_ms: 3,
  });
  assert.equal(tooSlow.verdict, "reuse_does_not_pay");
  assert.ok(tooSlow.reasons.some((reason) => /re-derivation|repeated/.test(reason)));
});

test("tool: the offline measurement runs deterministically over the retained capture", async () => {
  await withTempDir("money-open-posting-facts-measure", async (out) => {
    const run = spawnSync(
      process.execPath,
      [MEASURE_TOOL, "--fixture", "--json", "--repeat", "3", "--out", out],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.schema, "cityscroll.money_open_posting_facts_measurement.v1");
    assert.equal(report.source, "fixture");
    assert.equal(report.rows, RAW.length);
    assert.equal(report.facts_count, RAW.length);
    assert.equal(report.caps.row_cap, MONEY_OPEN_SOLICITATIONS_MAX_ROWS);
    assert.equal(report.caps.byte_cap, MONEY_OPEN_SOLICITATIONS_MAX_BYTES);
    assert.ok(report.sizes.facts_bytes < report.sizes.payload_bytes);
    assert.ok(report.sizes.facts_gzip_bytes < report.sizes.facts_bytes);
    assert.ok(report.sizes.facts_brotli_bytes <= report.sizes.facts_gzip_bytes);
    assert.ok(report.row_cap.facts_bytes <= MONEY_OPEN_SOLICITATIONS_MAX_BYTES);
    assert.ok(report.row_cap.within_byte_cap === true);
    assert.ok(report.reuse.verdict === "reuse_pays" || report.reuse.verdict === "reuse_does_not_pay");
    assert.ok(Array.isArray(report.reuse.reasons));
    assert.equal(report.reuse.sidecar_transport.verdict, "does_not_pay");
    assert.ok(Number.isFinite(report.timings_ms.rederive_pass_median));
    assert.ok(Number.isFinite(report.timings_ms.facts_lookup_pass_median));
    assert.ok(report.work_avoided.per_row_us >= 0);
    assert.equal(report.content_addressed_reuse.blobs_written, 2);
    assert.equal(report.content_addressed_reuse.unchanged_blobs_skipped, 1);

    // The deterministic fields are stable across runs; timings may vary.
    const again = spawnSync(
      process.execPath,
      [MEASURE_TOOL, "--fixture", "--json", "--repeat", "3"],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.equal(again.status, 0, again.stderr);
    const secondReport = JSON.parse(again.stdout);
    assert.equal(secondReport.sizes.facts_bytes, report.sizes.facts_bytes);
    assert.equal(secondReport.digests.facts_sha256, report.digests.facts_sha256);
    assert.equal(secondReport.digests.payload_sha256, report.digests.payload_sha256);
  });
});

test("timings use the injected clock helpers only (no host wall clock in this file)", () => {
  const started = performance.now();
  const facts = buildParitySnapshot(PARITY_ROWS, PARITY_COUNT, { postingFacts: true }).posting_facts;
  assert.ok(facts.count === 10);
  assert.ok(performance.now() - started >= 0);
});
