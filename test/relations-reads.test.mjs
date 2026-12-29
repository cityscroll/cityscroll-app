/**
 * Both halves of a relation release are admitted together, read back with
 * their citations, and refused together.
 *
 *   node --test test/relations-reads.test.mjs test/research-reads.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { findPagesBundleNodeBuiltins } from "../tools/check_pages_bundle_node_builtins.mjs";
import { discoverClientModuleGraph } from "../tools/client_module_graph.mjs";
import { publicSitePayloadFiles } from "../tools/lib/public_site_payload.mjs";
import { buildRelationReadsVerdict } from "../tools/build_relations_reads.mjs";
import { loadEvidenceContract, relationEvidenceDigest, validateRelationEvidence } from "../tools/relations_handoff.mjs";
import {
  RELATION_FAMILIES,
  attachRelationProjection,
  countRelations,
  emptyRelationReadState,
  readRelationProjection,
  refreshRelationReads,
  rollbackRelationReads,
} from "../site/relations_reads.mjs";
import {
  attachResearchProjection,
  emptyResearchReadState,
  readResearchProjection,
  refreshResearchReads,
  researchRowDigestLine,
  validateResearchRelease,
} from "../site/research_reads.mjs";

const ROOT = join(import.meta.dirname, "..");
const FIXTURE_SHA256 = "75156bc1ac41e7266a26330c8f7f11c8857e92d0e83b245faac0998ef69f56c5";
const fixtureText = readFileSync(join(ROOT, "test/fixtures/relation_evidence_data_shaped.v1.json"), "utf8");
const fixture = JSON.parse(fixtureText);
const priorReleases = JSON.parse(readFileSync(join(ROOT, "test/fixtures/research_reads/releases.json"), "utf8")).generations;
const { contract } = loadEvidenceContract(ROOT);

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const halves = () => structuredClone({ release: fixture.release, projection: fixture.projection });
const REQ_OUT = Object.freeze({ family: "ri_response", direction: "out", entity_id: "req1" });
const ANS_IN = Object.freeze({ family: "ri_response", direction: "in", entity_id: "ans1" });
const SOL_OUT = Object.freeze({ family: "ri_purchase", direction: "out", entity_id: "sol1" });

const orderKey = (row) => [row.family, row.direction, row.entity_id, row.effective_from, row.known_from, row.row_id].join("\u0001");

/** Bring every count, order and digest up to date, so the change under test is the only fault. */
function reseal(pair) {
  const { release, projection } = pair;
  release.rows.sort((left, right) => (orderKey(left) < orderKey(right) ? -1 : 1));
  for (const family of release.families) family.row_count = release.rows.filter((row) => row.family === family.id).length;
  release.verification.row_count = release.rows.length;
  release.verification.content_sha256 = sha256(release.rows.map(researchRowDigestLine).join("\n"));
  projection.release_id = release.release_id;
  projection.release_content_sha256 = release.verification.content_sha256;
  projection.verification.evidence_count = projection.evidence.length;
  projection.verification.content_sha256 = relationEvidenceDigest(projection.evidence);
  return pair;
}

function changed(change) {
  const pair = halves();
  change(pair);
  return reseal(pair);
}

/** The next release: a later day and id, with one change. */
function nextRelease(change = () => {}, day = "2026-07-15", tail = "0123456789ab") {
  return changed((pair) => {
    const { release } = pair;
    release.release_id = `${day.replaceAll("-", "")}T000000Z-${tail}`;
    release.vintage.produced_at = `${day}T00:00:00Z`;
    release.vintage.knowledge_through = day;
    for (const row of release.rows) row.release_id = release.release_id;
    change(pair);
  });
}

const rowsOf = (release, token) => release.rows.filter((row) => row.value === token);
const withdrawEv2 = ({ release }) => { for (const row of rowsOf(release, "ev2")) row.known_to = "2026-07-10"; };
function dropEv2({ release, projection }) {
  release.rows = release.rows.filter((row) => row.value !== "ev2");
  projection.evidence = projection.evidence.filter((item) => item.token !== "ev2");
}

/** Add a second record for the same two endpoints, from another source. */
function addEv3({ release, projection }, rootId) {
  for (const row of rowsOf(release, "ev1")) {
    release.rows.push({ ...row, row_id: row.row_id.replace("ev1", "ev3"), value: "ev3", source_id: "src3", root_id: rootId });
  }
  const [first] = projection.evidence;
  projection.evidence.push({ ...structuredClone(first), token: "ev3", kind: "answers_scope", row_ids: ["ev3.out", "ev3.in"] });
}

function activated(...pairs) {
  return pairs.reduce((state, pair) => {
    const step = refreshRelationReads(state, pair);
    assert.equal(step.receipt.status, "activated", step.receipt.reason);
    return step.state;
  }, emptyRelationReadState());
}

const tokens = (answer) => answer.read.rows.map((row) => row.value);

test("A1: the admitted Data-shaped release round-trips through the actual consumer", () => {
  assert.equal(sha256(fixtureText), FIXTURE_SHA256, "the fixture bytes changed; repin deliberately");
  const { release, projection } = halves();
  const half = validateResearchRelease(release, { sha256 });
  assert.deepEqual([half.ok, half.digest_checked], [true, true]);
  assert.equal(validateRelationEvidence(projection, release, contract).ok, true);

  const state = activated({ release, projection });
  const existing = { edges: [{ from: "req1", to: "ans1" }] };
  for (const [query, token] of [[REQ_OUT, "ev1"], [ANS_IN, "ev1"], [SOL_OUT, "ev2"]]) {
    const payload = attachRelationProjection(existing, readRelationProjection(state, query), { surface: "graph_evidence" });
    const { evidence, ...research } = payload.research;
    assert.deepEqual(payload.edges, existing.edges);
    assert.deepEqual(research.rows.map((row) => row.value), [token]);
    const source = projection.evidence.find((item) => item.token === token);
    assert.deepEqual(evidence, {
      schema: "cityscroll.relation_evidence_attachment.v1",
      method_version: 1,
      content_sha256: projection.verification.content_sha256,
      relations: 1,
      independent_roots: 1,
      records: { [token]: source },
    });
    // Apart from the evidence key, the extension is what the research reader attaches.
    const plain = refreshResearchReads(emptyResearchReadState(), release, { sha256 }).state;
    assert.deepEqual({ ...existing, research }, attachResearchProjection(existing, readResearchProjection(plain, query), { surface: "graph_evidence" }));
  }
  // Changing the input after admission does not reach the held copy.
  projection.evidence[0].citations[0].excerpt = "edited";
  assert.equal(readRelationProjection(state, REQ_OUT).evidence.records.ev1.citations[0].excerpt, fixture.projection.evidence[0].citations[0].excerpt);
});

test("A1: ev1 is shown in both directions only once it is known, with both citations", () => {
  const state = activated(halves());
  for (const query of [REQ_OUT, ANS_IN]) {
    const before = readRelationProjection(state, { ...query, known_on: "2026-06-29" });
    assert.equal(before.read.ok, true);
    assert.deepEqual(tokens(before), []);
    assert.deepEqual(before.evidence.records, {});
    assert.equal(before.read.counts.excluded_not_yet_known, 1);
    const after = readRelationProjection(state, { ...query, known_on: "2026-06-30", effective_on: "2026-05-12" });
    assert.deepEqual(tokens(after), ["ev1"]);
    assert.deepEqual(after.evidence.records.ev1.citations.map((cite) => [cite.endpoint, cite.published_on]), [["out", "2026-05-12"], ["in", "2026-06-30"]]);
  }
});

test("A1: a relation is shown only while it is effective at the read's effective day", () => {
  const ended = changed(({ release }) => { for (const row of rowsOf(release, "ev1")) row.effective_to = "2026-06-10"; });
  const state = activated(ended);
  const at = (day) => tokens(readRelationProjection(state, { ...REQ_OUT, effective_on: day }));
  assert.deepEqual([at("2026-05-11"), at("2026-05-12"), at("2026-06-09"), at("2026-06-10")], [[], ["ev1"], ["ev1"], []]);
});

test("A1: a relation and a shared root are counted once across both directions", () => {
  const both = (state) => [REQ_OUT, ANS_IN].map((query) => readRelationProjection(state, query).read);
  assert.deepEqual(countRelations(both(activated(halves()))), { relations: 1, independent_roots: 1 });
  const shared = activated(changed((pair) => addEv3(pair, "root1")));
  assert.deepEqual(countRelations(both(shared)), { relations: 2, independent_roots: 1 });
  assert.equal(readRelationProjection(shared, REQ_OUT).evidence.independent_roots, 1);
  const separate = activated(changed((pair) => addEv3(pair, "root3")));
  assert.deepEqual(countRelations(both(separate)), { relations: 2, independent_roots: 2 });
});

test("A1: each page carries evidence for its own rows, and a cursor stays on its release", () => {
  const pair = changed((value) => addEv3(value, "root3"));
  const one = activated(pair);
  const first = readRelationProjection(one, { ...REQ_OUT, limit: 1 });
  assert.deepEqual(Object.keys(first.evidence.records), ["ev1"]);
  const two = activated(pair, nextRelease((value) => addEv3(value, "root3")));
  const second = readRelationProjection(two, { ...REQ_OUT, limit: 1, cursor: first.read.next_cursor });
  assert.deepEqual(Object.keys(second.evidence.records), ["ev3"]);
  assert.equal(second.read.release.release_id, pair.release.release_id);
  assert.equal(second.evidence.content_sha256, pair.projection.verification.content_sha256);
  assert.equal(second.read.next_cursor, null);
});

test("prior reads: a release with no relation family is byte-identical with and without this module", () => {
  assert.deepEqual(RELATION_FAMILIES, ["ri_response", "ri_purchase", "ri_clause"]);
  let plain = emptyResearchReadState();
  let paired = emptyRelationReadState();
  const base = { family: "agency_vendor_award", direction: "out", entity_id: "agency:dot" };
  const cursor = { value: null };
  const broken = { ...priorReleases.third, access: "restricted" };
  let compared = 0;
  for (const release of [undefined, priorReleases.first, priorReleases.second, broken, priorReleases.second]) {
    const left = refreshResearchReads(plain, release, { sha256 });
    const right = refreshRelationReads(paired, { release });
    plain = left.state;
    paired = right.state;
    const { detail, ...receipt } = right.receipt;
    assert.deepEqual(detail, {});
    assert.equal(JSON.stringify(receipt), JSON.stringify(left.receipt));
    cursor.value ??= readResearchProjection(plain, { ...base, limit: 4 }).next_cursor;
    for (const query of [
      base, { ...base, known_on: "2026-06-01" }, { ...base, effective_on: "2026-03-15" }, { ...base, limit: 4, cursor: cursor.value },
      { ...base, direction: "in", entity_id: "vendor:acme" }, { ...base, family: "absent" }, { ...base, scope: "graph" },
      { ...base, release_id: priorReleases.first.release_id }, { ...base, limit: 51 },
    ]) {
      const read = readResearchProjection(plain, query);
      const answer = readRelationProjection(paired, query);
      assert.equal(answer.evidence, null);
      assert.equal(JSON.stringify(answer.read), JSON.stringify(read));
      assert.equal(
        JSON.stringify(attachRelationProjection({ items: [] }, answer, { surface: "facet" })),
        JSON.stringify(attachResearchProjection({ items: [] }, read, { surface: "facet" })),
      );
      compared += 1;
    }
  }
  assert.equal(compared, 45);
});

const evidenceOf = (pair) => pair.projection.evidence[0];
const outRow = (pair) => rowsOf(pair.release, "ev1").find((row) => row.direction === "out");
/** Refusals that hold with every digest brought up to date. */
const REFUSALS = [
  ["wrong_schema", (p) => { p.release.schema = "cityscroll.research_release.v2"; }],
  ["unsupported_schema_major", (p) => { p.release.schema_major = 2; }],
  ["wrong_schema", (p) => { p.projection.schema = "cityscroll.relation_evidence.v2"; }],
  ["method_version_mismatch", (p) => { p.projection.method_version = 2; }],
  ["evidence_method_version_mismatch", (p) => { evidenceOf(p).method_version = 2; }],
  ["evidence_token_invalid", (p) => { const token = "e".repeat(121); for (const row of rowsOf(p.release, "ev1")) row.value = token; evidenceOf(p).token = token; }],
  ["resource_limit", (p) => { p.projection.evidence = Array(contract.limits.maxEvidence + 1).fill(evidenceOf(p)); }],
  ["resource_limit", (p) => { p.release.rows = Array(contract.limits.maxReleaseRows + 1).fill(p.release.rows[0]); }],
  ["entity_fanout_exceeds_bound", (p) => {
    const row = outRow(p);
    for (let index = 0; index < 200; index += 1) p.release.rows.push({ ...row, row_id: `more.${index}` });
  }],
  ["citation_pair_incomplete", (p) => { evidenceOf(p).citations.pop(); }],
  ["citation_pair_incomplete", (p) => { evidenceOf(p).citations[1].endpoint = "out"; }],
  ["release_field_not_published", (p) => { p.release.score = 1; }],
  ["release_field_not_published", (p) => { p.release.history.note = "x"; }],
  ["release_field_not_published", (p) => { p.release.vintage.note = "x"; }],
  ["release_field_not_published", (p) => { p.release.verification.signer = "x"; }],
  ["release_field_not_published", (p) => { p.release.families[1].score = 1; }],
  ["release_field_not_published", (p) => { p.release.families[1].coverage.note = "x"; }],
  ["row_field_not_published", (p) => { p.release.rows[0].score = 1; }],
  ["projection_field_not_published", (p) => { p.projection.score = 1; }],
  ["projection_not_verified", (p) => { p.projection.verification.signer = "x"; }],
  ["evidence_field_not_published", (p) => { evidenceOf(p).score = 1; }],
  ["citation_field_not_published", (p) => { evidenceOf(p).citations[1].score = 1; }],
  ["row_without_evidence", (p) => { p.projection.evidence.pop(); }],
  ["row_not_in_evidence", (p) => { p.release.rows.push({ ...outRow(p), row_id: "ev1.other", entity_id: "req9" }); }],
  ["evidence_direction_unpaired", (p) => { evidenceOf(p).row_ids[1] = "ev1.again"; p.release.rows = p.release.rows.filter((row) => row.row_id !== "ev1.in"); p.release.rows.push({ ...outRow(p), row_id: "ev1.again" }); }],
  // Withdrawn, or resting on another root, in one direction only.
  ["evidence_pair_mismatch", (p) => { outRow(p).known_to = "2026-07-01"; }],
  ["evidence_pair_mismatch", (p) => { outRow(p).root_id = "root9"; }],
];

test("A2: each refusal has a named reason and the prior verified release keeps serving", () => {
  const good = activated(halves());
  const answer = readRelationProjection(good, REQ_OUT);
  for (const [reason, change] of REFUSALS) {
    const candidate = nextRelease(change);
    assert.equal(refreshRelationReads(emptyRelationReadState(), candidate).state.reads.active, null, reason);
    const { state, receipt } = refreshRelationReads(good, candidate);
    assert.deepEqual([receipt.status, receipt.reason], ["refused", reason], change.toString());
    assert.equal(receipt.serving.release_id, fixture.release.release_id);
    const kept = readRelationProjection(state, REQ_OUT);
    assert.equal(kept.read.reason, `newer_generation_${reason}`);
    assert.equal(kept.read.freshness.knowledge_through, "2026-06-30", "the vintage is the prior release's own");
    assert.deepEqual(kept.read.rows, answer.read.rows);
    assert.deepEqual(kept.evidence, answer.evidence);
  }
});

test("A2: a projection for another release, a stale digest or a missing half is refused", () => {
  const good = activated(halves());
  const next = nextRelease();
  const refusal = (candidate) => refreshRelationReads(good, candidate).receipt.reason;
  assert.equal(refusal({ release: next.release, projection: fixture.projection }), "mixed_generations");
  assert.equal(refusal({ release: next.release, projection: { ...next.projection, release_content_sha256: "0".repeat(64) } }), "release_digest_mismatch");
  assert.equal(refusal({ release: next.release }), "projection_absent");
  assert.equal(refusal({ projection: next.projection }), "release_absent");
  assert.equal(refusal({ release: { ...next.release, rows: next.release.rows.map((row) => ({ ...row, version: 2 })) }, projection: next.projection }), "content_digest_mismatch");
  const edited = structuredClone(next.projection);
  edited.evidence[0].scope = "Another scope.";
  assert.equal(refusal({ release: next.release, projection: edited }), "content_digest_mismatch");
  // The same release cannot come back with different evidence.
  assert.equal(refreshRelationReads(good, halves()).receipt.status, "unchanged");
  const reissued = halves();
  reissued.projection.evidence[0].scope = "Another scope.";
  assert.equal(refusal(reseal(reissued)), "evidence_changed_for_release");
  // A damaged copy that still declares the held digest is checked, not waved through as unchanged.
  const damaged = halves();
  damaged.projection.evidence[0].citations.pop();
  const kept = refreshRelationReads(good, damaged);
  assert.deepEqual([kept.receipt.status, kept.receipt.reason], ["refused", "citation_pair_incomplete"]);
  assert.equal(readRelationProjection(kept.state, REQ_OUT).read.ok, true);
});

test("A2: withdrawn evidence is not served after a failed refresh, from a retained release or after a rollback", () => {
  for (const withdraw of [withdrawEv2, dropEv2]) {
    const older = halves();
    const two = activated(older, nextRelease(withdraw));
    const bad = nextRelease((pair) => { evidenceOf(pair).citations.pop(); }, "2026-08-01", "ba9876543210");
    const { state, receipt } = refreshRelationReads(two, bad);
    assert.equal(receipt.reason, "citation_pair_incomplete");
    const now = readRelationProjection(state, SOL_OUT);
    assert.deepEqual(tokens(now), []);
    if (now.evidence) assert.deepEqual(now.evidence.records, {});
    const kept = readRelationProjection(state, REQ_OUT);
    assert.deepEqual(tokens(kept), ["ev1"]);
    assert.equal(kept.read.freshness.produced_at, "2026-07-15T00:00:00Z");

    // The older release still shows ev2 as standing, so that page is refused.
    const pinned = readRelationProjection(state, { ...SOL_OUT, release_id: older.release.release_id });
    assert.deepEqual([pinned.read.ok, pinned.read.reason, pinned.read.rows, pinned.evidence], [false, "evidence_withdrawn", [], null]);
    assert.equal(pinned.read.serving.release_id, state.reads.active.release_id);
    assert.equal(attachRelationProjection({}, pinned, { surface: "facet" }).research.reason, "evidence_withdrawn");
    assert.deepEqual(tokens(readRelationProjection(state, { ...REQ_OUT, release_id: older.release.release_id })), ["ev1"]);

    const back = rollbackRelationReads(state);
    assert.equal(back.receipt.status, "rolled_back");
    assert.deepEqual(tokens(readRelationProjection(back.state, REQ_OUT)), ["ev1"]);
    assert.equal(readRelationProjection(back.state, SOL_OUT).read.reason, "evidence_withdrawn");
    assert.equal(rollbackRelationReads(back.state).receipt.reason, "no_previous_generation");
  }
  // A read dated before the withdrawal still says what was known then, with its end day.
  const dated = readRelationProjection(activated(nextRelease(withdrawEv2)), { ...SOL_OUT, known_on: "2026-07-09" });
  assert.deepEqual(dated.read.rows.map((row) => [row.value, row.known_to]), [["ev2", "2026-07-10"]]);
});

function runTool(pair, extra = []) {
  const dir = mkdtempSync(join(tmpdir(), "relations-reads-"));
  try {
    writeFileSync(join(dir, "release.json"), JSON.stringify(pair.release));
    writeFileSync(join(dir, "projection.json"), typeof pair.projection === "string" ? pair.projection : JSON.stringify(pair.projection));
    const run = spawnSync(process.execPath, [
      join(ROOT, "tools/build_relations_reads.mjs"), "--release", join(dir, "release.json"), "--projection", join(dir, "projection.json"),
      ...(extra.includes("out") ? ["--out", join(dir, "out")] : []),
    ], { encoding: "utf8" });
    const written = extra.includes("out") ? readFileSync(join(dir, "out", "relations_reads_verdict.json"), "utf8") : null;
    return { status: run.status, stdout: run.stdout, written, files: readdirSync(dir).sort() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("A3: the offline command passes the admitted release and writes only where it is told", () => {
  const run = runTool(halves(), ["out"]);
  const verdict = JSON.parse(run.stdout);
  assert.equal(run.status, 0);
  assert.deepEqual([verdict.verdict, verdict.reason, verdict.differences], ["pass", null, []]);
  assert.deepEqual(verdict.counts, {
    release_rows: 4, evidence: 2, relation_rows_read_back: 4, reads: 8, citations_read_back: 8, relations: 2, independent_roots: 2,
  });
  assert.equal(run.written, run.stdout);
  assert.deepEqual(runTool(halves()).files, ["projection.json", "release.json"]);
});

test("A3: a deliberately broken release gives the same counts and the same refusal each time", () => {
  const broken = changed(({ projection }) => { projection.evidence[1].citations.pop(); });
  const runs = [runTool(broken), runTool(broken)];
  assert.deepEqual(runs.map((run) => run.status), [1, 1]);
  assert.equal(runs[0].stdout, runs[1].stdout);
  const verdict = JSON.parse(runs[0].stdout);
  assert.deepEqual([verdict.ok, verdict.verdict, verdict.reason, verdict.detail], [false, "refused", "citation_pair_incomplete", { evidence: 1 }]);
  assert.deepEqual(verdict.counts, {
    release_rows: 4, evidence: 2, relation_rows_read_back: 0, reads: 0, citations_read_back: 0, relations: 0, independent_roots: 0,
  });
  const unreadable = runTool({ release: broken.release, projection: "{" });
  assert.equal(unreadable.status, 1);
  assert.equal(JSON.parse(unreadable.stdout).reason, "projection_file_not_json");
  assert.equal(buildRelationReadsVerdict(null, null).reason, "release_absent");
});

test("the relation reads stay out of the published site and every browser bundle", async () => {
  const site = join(ROOT, "site");
  const published = publicSitePayloadFiles(site).map((file) => file.relativePath);
  assert.equal(published.includes("relations_reads.mjs"), false);
  assert.ok(published.includes("research_reads.mjs"));
  const graph = discoverClientModuleGraph({ rootDir: site, sourceRoots: [site, ROOT] });
  assert.equal([...graph.modules.keys()].some((path) => path.includes("relations_reads") || path.includes("relations_handoff")), false);
  const pages = await findPagesBundleNodeBuiltins();
  assert.equal(pages.files.some((file) => file.endsWith("/relations_reads.mjs")), false);
});
