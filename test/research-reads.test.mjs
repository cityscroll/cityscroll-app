import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import {
  ANALYTICAL_FACTS,
  assertSupportedProjection,
} from "../site/analytical_projection_contract.mjs";
import {
  AS_OF_QUERY_KEY,
  CIVIC_TIME_LEDGER_CASE_FAMILIES,
  KNOWN_AS_OF_QUERY_KEY,
  RESEARCH_RELATION_CASE_FAMILY,
  TIME_AXES,
  parseAsOfFromSearch,
} from "../site/civic_time_ledger.mjs";
import {
  RESEARCH_ATTACHMENT_KEY,
  RESEARCH_READ_LIMITS,
  RESEARCH_READ_SCHEMA,
  RESEARCH_READ_SURFACES,
  attachResearchProjection,
  emptyResearchReadState,
  readResearchProjection,
  refreshResearchReads,
  researchCutFromSearch,
  researchRowDigestLine,
  rollbackResearchReads,
  validateResearchRelease,
} from "../site/research_reads.mjs";

const ROOT = join(import.meta.dirname, "..");
const FIXTURE_REL = "test/fixtures/research_reads/releases.json";
const RECEIPT_REL = "test/fixtures/research_reads/replay_receipt.json";
/** Pinned input: the replay refuses to run against any other bytes. */
const FIXTURE_SHA256 = "f8c9be3c49f16c2e780b2db935081127479411bf88fa33a550739cba5b7bbf8c";
const COMMAND = "node --test test/research-reads.test.mjs";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const fixtureText = readFileSync(join(ROOT, FIXTURE_REL), "utf8");
const fixture = JSON.parse(fixtureText);
const { first, second, third } = fixture.generations;
const clone = (value) => JSON.parse(JSON.stringify(value));
const reseal = (release) => {
  release.verification.row_count = release.rows.length;
  release.verification.content_sha256 = sha256(release.rows.map(researchRowDigestLine).join("\n"));
  return release;
};
const activate = (state, release, options = {}) => refreshResearchReads(state, release, { sha256, ...options });
const stateWith = (...releases) => releases.reduce((state, release) => {
  const step = activate(state, release);
  assert.equal(step.receipt.status, "activated", step.receipt.reason || "");
  return step.state;
}, emptyResearchReadState());
const DOT_OUT = Object.freeze({ family: "agency_vendor_award", direction: "out", entity_id: "agency:dot" });
const ids = (read) => read.rows.map((row) => row.row_id);

/**
 * Pinned controls: the answer each cut must give from the first generation.
 * Counts are stated by hand from the fixture, not derived from the reader.
 */
const CONTROLS = Object.freeze([
  {
    id: "latest_knowledge",
    query: { ...DOT_OUT },
    rows: ["dot-acme-v1", "dot-birch-a", "dot-birch-b", "dot-cedar-a", "dot-cedar-b", "dot-acme-v2", "dot-delta-v2", "dot-elm-a", "dot-elm-b"],
    counts: { matched: 9, claims: 7, corroborated_claims: 1, shared_root_claims: 1, conflicting: 2, excluded_not_yet_known: 0, excluded_superseded: 1, excluded_outside_effective: 0 },
  },
  {
    id: "before_late_correction",
    query: { ...DOT_OUT, known_on: "2026-06-01" },
    rows: ["dot-acme-v1", "dot-birch-a", "dot-birch-b", "dot-cedar-a", "dot-cedar-b", "dot-acme-v2", "dot-delta-v1"],
    counts: { matched: 7, claims: 5, corroborated_claims: 1, shared_root_claims: 1, conflicting: 0, excluded_not_yet_known: 3, excluded_superseded: 0, excluded_outside_effective: 0 },
  },
  {
    id: "effective_day_before_version_change",
    query: { ...DOT_OUT, effective_on: "2026-03-15" },
    rows: ["dot-acme-v1", "dot-birch-a", "dot-birch-b", "dot-cedar-a", "dot-cedar-b"],
    counts: { matched: 5, claims: 3, corroborated_claims: 1, shared_root_claims: 1, conflicting: 0, excluded_not_yet_known: 0, excluded_superseded: 1, excluded_outside_effective: 4 },
  },
  {
    id: "effective_day_after_version_change",
    query: { ...DOT_OUT, effective_on: "2026-08-15", known_on: "2026-08-20" },
    rows: ["dot-birch-a", "dot-birch-b", "dot-cedar-a", "dot-cedar-b", "dot-acme-v2", "dot-delta-v1", "dot-elm-a", "dot-elm-b"],
    counts: { matched: 8, claims: 6, corroborated_claims: 1, shared_root_claims: 1, conflicting: 2, excluded_not_yet_known: 1, excluded_superseded: 0, excluded_outside_effective: 1 },
  },
  {
    id: "reverse_direction",
    query: { family: "agency_vendor_award", direction: "in", entity_id: "vendor:acme", effective_on: "2026-05-01" },
    rows: ["acme-dot-v2"],
    counts: { matched: 1, claims: 1, corroborated_claims: 0, shared_root_claims: 0, conflicting: 0, excluded_not_yet_known: 0, excluded_superseded: 0, excluded_outside_effective: 1 },
  },
]);

function compareControls(state) {
  const differences = [];
  let rowsCompared = 0;
  let scanned = 0;
  let maxScanned = 0;
  for (const control of CONTROLS) {
    const read = readResearchProjection(state, control.query);
    if (!read.ok) {
      differences.push({ control: control.id, reason: read.reason });
      continue;
    }
    rowsCompared += control.rows.length;
    scanned += read.resource.scanned_rows;
    maxScanned = Math.max(maxScanned, read.resource.scanned_rows);
    if (JSON.stringify(ids(read)) !== JSON.stringify(control.rows)) differences.push({ control: control.id, field: "rows", actual: ids(read) });
    for (const [name, expected] of Object.entries(control.counts)) {
      if (read.counts[name] !== expected) differences.push({ control: control.id, field: name, expected, actual: read.counts[name] });
    }
  }
  return { differences, rowsCompared, scanned, maxScanned };
}

/** Run the whole replay and return the receipt. Nothing here reads a clock but the elapsed timer. */
function replay() {
  const started = performance.now();
  const inputDigest = sha256(fixtureText);
  const adverse = [];
  const expectRefused = (name, actual, expected) => adverse.push({ case: name, expected, actual, pass: actual === expected });

  const one = stateWith(first);
  const controls = compareControls(one);

  const wrongSchema = clone(second);
  wrongSchema.schema = "cityscroll.research_release.v0";
  expectRefused("wrong_schema", activate(one, wrongSchema).receipt.reason, "wrong_schema");
  const mixed = clone(second);
  mixed.rows[3].release_id = first.release_id;
  expectRefused("mixed_generations", activate(one, reseal(mixed)).receipt.reason, "mixed_generations");
  const snapshots = clone(second);
  snapshots.history.composed_graph_snapshots = true;
  expectRefused("implied_snapshot_release", activate(one, snapshots).receipt.reason, "implied_historical_graph_snapshot");
  const restricted = clone(second);
  restricted.access = "restricted";
  expectRefused("unsupported_access_release", activate(one, restricted).receipt.reason, "unsupported_access");
  expectRefused("unsupported_access_read", readResearchProjection(one, { ...DOT_OUT, access: "private" }).reason, "unsupported_access");
  expectRefused("implied_snapshot_read", readResearchProjection(one, { family: DOT_OUT.family, direction: "out", known_on: "2026-06-01" }).reason, "implied_historical_graph_snapshot");

  const paged = readResearchProjection(one, { ...DOT_OUT, limit: 4 });
  const three = stateWith(first, second, third);
  expectRefused("stale_cursor", readResearchProjection(three, { ...DOT_OUT, limit: 4, cursor: paged.next_cursor }).reason, "stale_cursor");
  const induced = readResearchProjection(one, { ...DOT_OUT }, { limits: { maxScannedRows: 4 } });
  expectRefused("induced_resource_limit", induced.reason, "resource_limit");

  const differences = [...controls.differences, ...adverse.filter((row) => !row.pass)];
  const elapsedMs = Math.round((performance.now() - started) * 1000) / 1000;
  return {
    schema: "cityscroll.research_read_replay.v1",
    command: COMMAND,
    data: "synthetic fixture; no live or published record is read",
    inputs: [{ path: FIXTURE_REL, sha256: inputDigest, bytes: Buffer.byteLength(fixtureText) }],
    input_digest: inputDigest,
    controls_compared: CONTROLS.length,
    rows_compared: controls.rowsCompared,
    adverse_cases: adverse,
    differences,
    verdict: differences.length === 0 ? "pass" : "fail",
    resource: {
      limits: RESEARCH_READ_LIMITS,
      rows_scanned: controls.scanned,
      largest_single_read_scan: controls.maxScanned,
      induced_limit: { applied: { maxScannedRows: 4 }, outcome: induced.reason, required: induced.resource?.required ?? null, resumable: induced.checkpoint?.resumable ?? null },
    },
    cost: { elapsed_ms: elapsedMs, input_bytes: Buffer.byteLength(fixtureText), network_requests: 0, dollar_cost: 0 },
  };
}

test("A3: the replay runs on the pinned input and its receipt matches the committed one", () => {
  assert.equal(sha256(fixtureText), FIXTURE_SHA256, "the fixture bytes changed; repin deliberately");
  const receipt = replay();
  assert.deepEqual(receipt.differences, []);
  assert.equal(receipt.verdict, "pass");
  assert.equal(receipt.rows_compared, 30);
  assert.ok(receipt.adverse_cases.length >= 8 && receipt.adverse_cases.every((row) => row.pass));
  assert.ok(receipt.cost.elapsed_ms >= 0 && receipt.cost.elapsed_ms < 2000, `replay took ${receipt.cost.elapsed_ms} ms`);
  assert.ok(receipt.resource.largest_single_read_scan <= RESEARCH_READ_LIMITS.maxScannedRows);
  if (process.env.RESEARCH_READS_WRITE_RECEIPT === "1") {
    writeFileSync(join(ROOT, RECEIPT_REL), `${JSON.stringify(receipt, null, 2)}\n`);
  }
  // Elapsed time is measured on each run; every other field is reproducible.
  const committed = JSON.parse(readFileSync(join(ROOT, RECEIPT_REL), "utf8"));
  const stable = ({ cost, ...rest }) => ({ ...rest, cost: { ...cost, elapsed_ms: null } });
  assert.deepEqual(stable(receipt), stable(committed));
  assert.equal(typeof committed.cost.elapsed_ms, "number");
});

test("A1: version changes are read by effective day and stay keyed to one entity and direction", () => {
  const state = stateWith(first);
  const before = readResearchProjection(state, { ...DOT_OUT, effective_on: "2026-03-15" });
  const after = readResearchProjection(state, { ...DOT_OUT, effective_on: "2026-04-01" });
  const acme = (read) => read.rows.filter((row) => row.counterpart_id === "vendor:acme").map((row) => [row.version, row.value]);
  assert.deepEqual(acme(before), [[1, "registered"]]);
  assert.deepEqual(acme(after), [[2, "amended"]]);
  assert.equal(before.schema, RESEARCH_READ_SCHEMA);
  assert.equal(before.cut.relation, "awarded_to");
  // The reverse direction is its own indexed read, not a traversal from the first.
  const reverse = readResearchProjection(state, { family: DOT_OUT.family, direction: "in", entity_id: "vendor:acme" });
  assert.deepEqual(ids(reverse), ["acme-dot-v1", "acme-dot-v2"]);
  assert.equal(readResearchProjection(state, { ...DOT_OUT, depth: 2 }).reason, "unbounded_expansion");
  assert.equal(readResearchProjection(state, { family: "board_project", direction: "in", entity_id: "project:p-100" }).reason, "unsupported_direction");
});

test("A1: two sources with one shared root are not counted as independent corroboration", () => {
  const read = readResearchProjection(stateWith(first), { ...DOT_OUT });
  const byId = new Map(read.rows.map((row) => [row.row_id, row]));
  assert.deepEqual(byId.get("dot-birch-a").corroboration, { sources: 2, independent_roots: 1 });
  assert.deepEqual(byId.get("dot-cedar-a").corroboration, { sources: 2, independent_roots: 2 });
  assert.equal(read.counts.corroborated_claims, 1);
  assert.equal(read.counts.shared_root_claims, 1);
});

test("A1: a late correction changes what is known later and leaves the earlier answer intact", () => {
  const state = stateWith(first);
  const delta = (knownOn) => readResearchProjection(state, { ...DOT_OUT, known_on: knownOn })
    .rows.filter((row) => row.counterpart_id === "vendor:delta").map((row) => [row.row_id, row.value, row.known_from]);
  assert.deepEqual(delta("2026-09-14"), [["dot-delta-v1", "registered", "2026-05-05"]]);
  assert.deepEqual(delta("2026-09-15"), [["dot-delta-v2", "withdrawn", "2026-09-15"]]);
  // The effective day is the same in both answers; only the knowledge day moved.
  const early = readResearchProjection(state, { ...DOT_OUT, known_on: "2026-09-14", effective_on: "2026-05-02" });
  const late = readResearchProjection(state, { ...DOT_OUT, known_on: "2026-09-15", effective_on: "2026-05-02" });
  assert.equal(early.cut.effective_on, late.cut.effective_on);
  assert.notDeepEqual(ids(early), ids(late));
});

test("A1: conflicting intervals are both returned and marked, and neither is preferred", () => {
  const read = readResearchProjection(stateWith(first), { ...DOT_OUT, effective_on: "2026-08-15" });
  const elm = read.rows.filter((row) => row.counterpart_id === "vendor:elm");
  assert.deepEqual(elm.map((row) => [row.value, row.conflict]), [["active", true], ["suspended", true]]);
  assert.equal(read.counts.conflicting, 2);
  assert.ok(read.rows.filter((row) => row.counterpart_id !== "vendor:elm").every((row) => row.conflict === false));
  // Before the second interval starts there is one value and no conflict.
  const earlier = readResearchProjection(stateWith(first), { ...DOT_OUT, effective_on: "2026-07-01" });
  assert.equal(earlier.counts.conflicting, 0);
});

test("A1: reads are bounded and a pinned cut gives the same answer on every page and every generation", () => {
  const one = stateWith(first);
  const two = stateWith(first, second);
  const pinned = { ...DOT_OUT, known_on: "2026-11-30" };
  const fromFirst = readResearchProjection(one, pinned);
  const fromSecond = readResearchProjection(two, pinned);
  assert.deepEqual(fromSecond.rows, fromFirst.rows);
  assert.equal(fromSecond.counts.matched, fromFirst.counts.matched);
  assert.equal(fromSecond.counts.excluded_not_yet_known, 1, "the newer row is named as not yet known, not hidden");
  assert.deepEqual(readResearchProjection(one, pinned), fromFirst, "a repeated read is identical");

  // Pagination started on the first generation stays on it after a refresh.
  const pages = [];
  let page = readResearchProjection(one, { ...DOT_OUT, limit: 4 });
  pages.push(page);
  while (page.next_cursor) {
    page = readResearchProjection(two, { ...DOT_OUT, limit: 4, cursor: page.next_cursor });
    assert.equal(page.ok, true, page.reason);
    assert.equal(page.release.release_id, first.release_id);
    assert.equal(page.freshness.state, "retained_previous");
    assert.equal(page.reason, "pinned_to_retained_generation");
    pages.push(page);
  }
  assert.deepEqual(pages.map((entry) => entry.rows.length), [4, 4, 1]);
  assert.deepEqual(pages.flatMap(ids), ids(readResearchProjection(one, { ...DOT_OUT })));
  assert.ok(pages.every((entry) => entry.counts.matched === 9));

  for (const limit of [0, 51, 1.5, "4"]) {
    assert.equal(readResearchProjection(one, { ...DOT_OUT, limit }).reason, "page_size_out_of_bounds");
  }
  assert.equal(readResearchProjection(one, { ...DOT_OUT, limit: 3, cursor: pages[0].next_cursor }).reason, "cursor_query_mismatch");
  assert.equal(readResearchProjection(one, { ...DOT_OUT, cursor: "r1.not-a-cursor" }).reason, "cursor_invalid");
  assert.equal(fromFirst.resource.scanned_rows, 10);
  assert.ok(fromFirst.resource.scanned_rows <= RESEARCH_READ_LIMITS.maxScannedRows);
});

test("A1: an unchanged refresh is a no-op and rollback returns the whole previous generation", () => {
  const one = stateWith(first);
  const again = activate(one, clone(first));
  assert.equal(again.receipt.status, "unchanged");
  assert.equal(again.state, one, "the same state object is kept");

  const two = activate(one, second).state;
  const latest = readResearchProjection(two, { ...DOT_OUT });
  assert.equal(latest.release.release_id, second.release_id);
  assert.ok(ids(latest).includes("dot-fir-a"));

  const back = rollbackResearchReads(two);
  assert.equal(back.receipt.status, "rolled_back");
  assert.equal(back.receipt.serving.release_id, first.release_id);
  const restored = readResearchProjection(back.state, { ...DOT_OUT });
  assert.deepEqual(restored.rows, readResearchProjection(one, { ...DOT_OUT }).rows);
  assert.equal(restored.freshness.knowledge_through, "2026-11-30");
  assert.equal(restored.reason, "newer_generation_rolled_back");
  // No row of the withdrawn generation is reachable, by key or by name.
  assert.equal(readResearchProjection(back.state, { ...DOT_OUT, release_id: second.release_id }).reason, "release_not_retained");
  // The state handed to rollback was not altered.
  assert.equal(readResearchProjection(two, { ...DOT_OUT }).release.release_id, second.release_id);
  assert.equal(rollbackResearchReads(back.state).receipt.reason, "no_previous_generation");
  assert.equal(rollbackResearchReads(back.state).state, back.state);
});

test("A2: a refused generation is rejected whole and the last verified one keeps its own vintage", () => {
  const one = stateWith(first);
  const cases = [
    ["wrong_schema", (r) => { r.schema = "cityscroll.research_release.v0"; }],
    ["unsupported_schema_major", (r) => { r.schema_major = 2; }],
    ["mixed_generations", (r) => { r.rows[5].release_id = first.release_id; reseal(r); }],
    ["implied_historical_graph_snapshot", (r) => { r.history.composed_graph_snapshots = true; }],
    ["implied_historical_graph_snapshot", (r) => { r.graph_snapshots = [{ as_of: "2026-06-01" }]; }],
    ["implied_historical_graph_snapshot", (r) => { delete r.history; }],
    ["unsupported_access", (r) => { r.access = "restricted"; }],
    ["release_owner_not_data", (r) => { r.owner = "app"; }],
    ["release_not_verified", (r) => { r.verification.status = "pending"; }],
    ["row_count_mismatch", (r) => { r.verification.row_count += 1; }],
    ["content_digest_mismatch", (r) => { r.rows[0].value = "edited"; }],
    ["rows_out_of_order", (r) => { [r.rows[0], r.rows[1]] = [r.rows[1], r.rows[0]]; reseal(r); }],
    ["row_field_not_published", (r) => { r.rows[0].reviewer_note = "private"; reseal(r); }],
    ["row_knowledge_date_outside_vintage", (r) => { r.rows[0].known_from = "2026-12-20"; reseal(r); }],
    ["family_count_mismatch", (r) => { r.families[0].row_count += 1; }],
    ["generation_regression", (r) => { r.vintage.produced_at = "2026-11-01T06:00:00Z"; r.vintage.knowledge_through = "2026-10-31"; r.rows = r.rows.filter((row) => row.known_from <= "2026-10-31"); r.families[0].row_count = r.rows.length - 1; reseal(r); }],
  ];
  for (const [reason, mutate] of cases) {
    const candidate = clone(second);
    mutate(candidate);
    const step = activate(one, candidate);
    assert.equal(step.receipt.status, "refused", reason);
    assert.equal(step.receipt.reason, reason);
    assert.equal(step.receipt.serving.release_id, first.release_id);
    assert.equal(step.receipt.serving.vintage.produced_at, "2026-12-01T06:00:00Z");
    const read = readResearchProjection(step.state, { ...DOT_OUT });
    assert.equal(read.release.release_id, first.release_id);
    assert.equal(read.freshness.knowledge_through, "2026-11-30", "the vintage is the retained generation's, not the candidate's");
    assert.equal(read.reason, `newer_generation_${reason}`);
    assert.equal(read.freshness.refused_candidate.reason, reason);
    assert.deepEqual(read.rows, readResearchProjection(one, { ...DOT_OUT }).rows);
  }
  const reused = clone(second);
  reused.release_id = first.release_id;
  for (const row of reused.rows) row.release_id = first.release_id;
  assert.equal(activate(one, reseal(reused)).receipt.reason, "release_id_reused");
  assert.equal(refreshResearchReads(emptyResearchReadState(), first).receipt.reason, "content_digest_not_checked");
  // A later good generation clears the refusal.
  const refused = activate(one, { schema: "x" }).state;
  assert.equal(readResearchProjection(activate(refused, second).state, { ...DOT_OUT }).reason, null);
});

test("A2: a stale cursor, an implied graph snapshot and unsupported access are refused at read time", () => {
  const one = stateWith(first);
  const cursor = readResearchProjection(one, { ...DOT_OUT, limit: 4 }).next_cursor;
  const three = stateWith(first, second, third);
  const stale = readResearchProjection(three, { ...DOT_OUT, limit: 4, cursor });
  assert.equal(stale.reason, "stale_cursor");
  assert.equal(stale.status, "refused");
  assert.deepEqual(stale.rows, []);
  assert.equal(stale.counts, null);
  assert.equal(stale.serving.release_id, third.release_id, "the refusal names the generation to restart on");
  assert.equal(readResearchProjection(stateWith(first, second), { ...DOT_OUT, limit: 4, cursor, release_id: second.release_id }).reason, "mixed_generations");

  for (const query of [
    { family: DOT_OUT.family, direction: "out", known_on: "2026-06-01" },
    { ...DOT_OUT, scope: "graph" },
    { ...DOT_OUT, graph_snapshot: "2026-06-01" },
  ]) {
    assert.equal(readResearchProjection(one, query).reason, "implied_historical_graph_snapshot");
  }
  assert.equal(readResearchProjection(one, { ...DOT_OUT, known_on: "2025-12-31" }).reason, "knowledge_date_before_retained_history");
  assert.equal(readResearchProjection(one, { ...DOT_OUT, known_on: "2026-12-05" }).reason, "knowledge_date_after_vintage");
  assert.equal(readResearchProjection(one, { ...DOT_OUT, known_on: "2026-02-31" }).reason, "knowledge_date_invalid");
  assert.equal(readResearchProjection(one, { ...DOT_OUT, access: "restricted" }).reason, "unsupported_access");
  assert.equal(readResearchProjection(one, { ...DOT_OUT, family: "lobbying_activity" }).reason, "unsupported_family");
  // The knowledge day is a row filter inside one release, not a public system-time axis.
  assert.match(TIME_AXES.system.meaning, /not retained for public as-of/);
  assert.ok(CIVIC_TIME_LEDGER_CASE_FAMILIES.includes(RESEARCH_RELATION_CASE_FAMILY));
});

test("A3: an induced resource limit refuses with a resumable checkpoint and a wider request cannot lift a limit", () => {
  const one = stateWith(first);
  const refused = readResearchProjection(one, { ...DOT_OUT }, { limits: { maxScannedRows: 4 } });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "resource_limit");
  assert.deepEqual(refused.resource, { name: "scanned_rows", limit: 4, required: 10 });
  assert.equal(refused.checkpoint.resumable, true);
  assert.deepEqual(refused.rows, [], "no partial page is returned");
  // The checkpoint carries the whole cut; resuming it under the shared limit completes.
  const { release_id: releaseId, family, direction, entity_id: entityId, effective_on: effectiveOn, known_on: knownOn } = refused.checkpoint.cut;
  const resumed = readResearchProjection(one, { release_id: releaseId, family, direction, entity_id: entityId, effective_on: effectiveOn, known_on: knownOn });
  assert.deepEqual(resumed, readResearchProjection(one, { ...DOT_OUT }));

  const wide = readResearchProjection(one, { ...DOT_OUT, limit: 50 }, { limits: { maxPageSize: 5000, maxScannedRows: 1e9 } });
  assert.equal(wide.resource.scan_limit, RESEARCH_READ_LIMITS.maxScannedRows);
  assert.equal(readResearchProjection(one, { ...DOT_OUT, limit: 51 }, { limits: { maxPageSize: 5000 } }).reason, "page_size_out_of_bounds");

  const tooLarge = validateResearchRelease(first, { sha256, limits: { maxReleaseRows: 5 } });
  assert.deepEqual([tooLarge.ok, tooLarge.reason, tooLarge.required], [false, "resource_limit", first.rows.length]);
  assert.equal(validateResearchRelease(first, { sha256, limits: { maxRowsPerEntity: 3 } }).reason, "entity_fanout_exceeds_bound");
  assert.equal(activate(emptyResearchReadState(), first, { limits: { maxReleaseRows: 5 } }).state.active, null);
});

test("A4: absent inputs fail closed and never read as zero", () => {
  for (const state of [undefined, null, {}, emptyResearchReadState(), activate(emptyResearchReadState(), null).state]) {
    const read = readResearchProjection(state, { ...DOT_OUT });
    assert.equal(read.ok, false);
    assert.equal(read.status, "unavailable");
    assert.equal(read.reason, "no_verified_generation");
    assert.equal(read.counts, null);
    assert.equal(read.freshness, null);
  }
  assert.equal(validateResearchRelease(undefined).reason, "release_absent");
  assert.equal(activate(emptyResearchReadState(), undefined).receipt.serving, null);
  // An entity the release does not carry is an empty answer with its coverage stated.
  const none = readResearchProjection(stateWith(first), { family: "board_project", direction: "out", entity_id: "board:bk-01", effective_on: "2026-11-15" });
  assert.equal(none.ok, true);
  assert.equal(none.counts.matched, 0);
  assert.deepEqual(none.coverage, { status: "not_published", effective_from: "2026-02-01", effective_to: "2026-10-31", cut_inside_coverage: false });
  assert.equal(readResearchProjection(stateWith(first), { family: "board_project", direction: "out", entity_id: "board:mn-07" }).coverage.status, "partial");
});

test("A4: a research read attaches as one added key and leaves existing reads as they were", () => {
  assert.deepEqual(RESEARCH_READ_SURFACES, ["analytical_read", "graph_evidence", "facet", "as_of_route"]);
  const state = stateWith(first);
  const read = readResearchProjection(state, { ...DOT_OUT, effective_on: "2026-03-15" });
  const existing = {
    analytical_read: { schema: "cityscroll.analytical_projection.v1", ...assertSupportedProjection({ measure: "unique_contract_count", dimension: "agency" }), rows: [{ agency: "DOT", value: 3 }] },
    graph_evidence: { edges: [{ from: "agency:dot", to: "vendor:acme", evidence: "exact_key" }] },
    facet: { facet: "agency", values: [{ value: "DOT", count: 3 }] },
    as_of_route: { as_of: parseAsOfFromSearch("?as_of=2026-03-15"), items: [] },
  };
  for (const surface of RESEARCH_READ_SURFACES) {
    const before = clone(existing[surface]);
    const attached = attachResearchProjection(existing[surface], read, { surface });
    const { [RESEARCH_ATTACHMENT_KEY]: research, ...rest } = attached;
    assert.deepEqual(clone(rest), before, `${surface}: every existing field is unchanged`);
    assert.deepEqual(clone(existing[surface]), before, `${surface}: the input is not mutated`);
    assert.equal(research.surface, surface);
    assert.equal(research.status, "ok");
    assert.equal(research.release_id, first.release_id);
    assert.equal(research.counts.matched, 5);
    assert.equal(research.freshness.knowledge_through, "2026-11-30");

    const absent = attachResearchProjection(existing[surface], readResearchProjection(emptyResearchReadState(), DOT_OUT), { surface });
    assert.deepEqual(absent.research, {
      schema: "cityscroll.research_read_attachment.v1", surface, status: "unavailable", reason: "no_verified_generation",
      release_id: null, cut: null, freshness: null, coverage: null, counts: null, rows: [], next_cursor: null,
    });
    assert.equal(attachResearchProjection(existing[surface], undefined, { surface }).research.reason, "no_verified_generation");
  }
  assert.throws(() => attachResearchProjection({}, read, { surface: "homepage" }), /Unsupported research read surface/);
  assert.throws(() => attachResearchProjection({ research: 1 }, read, { surface: "facet" }), /already carries/);
  // The analytical contract itself is unchanged: same facts, and research is not a measure or dimension.
  assert.deepEqual(Object.keys(ANALYTICAL_FACTS), ["registered_contract", "payment"]);
  assert.throws(() => assertSupportedProjection({ measure: "research" }));

  // An as-of route carries the effective day as before and the knowledge day beside it.
  assert.deepEqual([AS_OF_QUERY_KEY, KNOWN_AS_OF_QUERY_KEY], ["as_of", "known_as_of"]);
  assert.deepEqual(researchCutFromSearch("?as_of=2026-05-02&known_as_of=2026-09-14"), { effective_on: "2026-05-02", known_on: "2026-09-14", invalid: [] });
  assert.deepEqual(researchCutFromSearch("?as_of=2026-05-02"), { effective_on: "2026-05-02", known_on: null, invalid: [] });
  assert.deepEqual(researchCutFromSearch("?known_as_of=soon"), { effective_on: null, known_on: null, invalid: ["known_as_of"] });
  assert.equal(parseAsOfFromSearch("?as_of=2026-05-02&known_as_of=2026-09-14"), "2026-05-02");
});
