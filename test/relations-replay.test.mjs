/**
 * A cited population of public relations is rebuilt from the release it named,
 * with the same members, exclusions and citations, or refused by name.
 *
 *   node --test test/relations-replay.test.mjs test/research-replay.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { storySignalInvestigationItem } from "../site/investigation_comparative_signal.mjs";
import { emptyRelationReadState, refreshRelationReads, rollbackRelationReads } from "../site/relations_reads.mjs";
import {
  RELATION_REPLAY_FIELDS,
  RELATION_REPLAY_GRAIN,
  relationPartitionText,
  relationReplayPartitions,
  relationReplayQuery,
  relationReplayReceipt,
  relationReplayReceiptJson,
  verifyRelationReplayReference,
} from "../site/relations_replay.mjs";
import {
  MAX_RESEARCH_PACKAGE_BYTES,
  finalizeResearchPackage,
  researchPackageJson,
  researchPackageRequestFromInvestigation,
} from "../site/research_package.mjs";
import { RESEARCH_READ_LIMITS, researchRowDigestLine } from "../site/research_reads.mjs";
import {
  RESEARCH_REPLAY_LIMITS,
  replayResearchQuery,
  researchReplayPartitionLine,
  researchReplayQueryFromSearch,
  verifyResearchReplayReference,
} from "../site/research_replay.mjs";
import { discoverClientModuleGraph } from "../tools/client_module_graph.mjs";
import { findPagesBundleNodeBuiltins } from "../tools/check_pages_bundle_node_builtins.mjs";
import { publicSitePayloadFiles } from "../tools/lib/public_site_payload.mjs";
import { loadEvidenceContract, relationEvidenceDigest } from "../tools/relations_handoff.mjs";

const ROOT = join(import.meta.dirname, "..");
const { contract } = loadEvidenceContract(ROOT);
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const clone = (value) => structuredClone(value);
const orderKey = (row) => [row.family, row.direction, row.entity_id, row.effective_from, row.known_from, row.row_id].join("\u0001");

/** Put rows and evidence in order and bring every count and digest up to date. */
function seal({ release, projection }) {
  release.rows.sort((left, right) => (orderKey(left) < orderKey(right) ? -1 : 1));
  projection.evidence.sort((left, right) => (left.token < right.token ? -1 : 1));
  for (const row of release.rows) row.release_id = release.release_id;
  for (const family of release.families) family.row_count = release.rows.filter((row) => row.family === family.id).length;
  release.verification.row_count = release.rows.length;
  release.verification.content_sha256 = sha256(release.rows.map(researchRowDigestLine).join("\n"));
  projection.release_id = release.release_id;
  projection.release_content_sha256 = release.verification.content_sha256;
  projection.verification.evidence_count = projection.evidence.length;
  projection.verification.content_sha256 = relationEvidenceDigest(projection.evidence);
  return { release, projection };
}

/** Add one synthetic relation: its two reciprocal rows and its evidence with both citations. */
function relate(pair, token, kind, outId, inId, row = {}) {
  const family = contract.kinds[kind];
  const base = {
    release_id: pair.release.release_id, family, effective_from: "2026-01-05", effective_to: null,
    known_from: "2026-04-20", known_to: null, version: 1, source_id: `src.${outId}`, root_id: `root.${outId}`, value: token, ...row,
  };
  pair.release.rows.push(
    { ...base, row_id: `${token}.out`, direction: "out", entity_id: outId, counterpart_id: inId },
    { ...base, row_id: `${token}.in`, direction: "in", entity_id: inId, counterpart_id: outId },
  );
  const cite = (endpoint, id, page) => {
    const excerpt = `${id} prints the number of the shared purchase.`;
    return { endpoint, source_url: `https://records.example.org/${id}`, page, published_on: base.effective_from, excerpt, content_sha256: sha256(excerpt) };
  };
  pair.projection.evidence.push({
    token, kind, family, out_id: outId, in_id: inId, row_ids: [`${token}.out`, `${token}.in`],
    scope: "Both records print the same purchase number.", coverage: "partial", method_version: 1,
    citations: [cite("out", outId, 1), cite("in", inId, 2)],
  });
}

function purchaseRelease() {
  const pair = clone({ release: contract.vector.release, projection: contract.vector.projection });
  pair.release.vintage.knowledge_from = "2026-01-05";
  pair.release.families.push({
    ...clone(pair.release.families[0]), id: "ri_purchase", relation: "follows",
    coverage: { status: "partial", effective_from: "2026-01-05", effective_to: null },
  });
  relate(pair, "split.a", "documented_split", "sol7", "awd7a");
  relate(pair, "split.b", "documented_split", "sol7", "awd7b");
  relate(pair, "late", "documented_predecessor", "sol8", "awd8", { known_from: "2026-06-20" });
  relate(pair, "ended", "documented_predecessor", "sol9", "awd9", { effective_to: "2026-02-01" });
  relate(pair, "dropped", "documented_bundle", "sol10", "awd10", { known_to: "2026-05-15" });
  return seal(pair);
}

/** The release after a pair, on a later day, with one change. */
function nextRelease(pair, change = () => {}, day = "2026-07-15") {
  const next = clone(pair);
  next.release.release_id = `${day.replaceAll("-", "")}T000000Z-abcdefabcdef`;
  next.release.vintage.produced_at = `${day}T00:00:00Z`;
  next.release.vintage.knowledge_through = day;
  change(next);
  return seal(next);
}

function land(state, pair) {
  const step = refreshRelationReads(state, pair);
  assert.equal(step.receipt.status, "activated", step.receipt.reason);
  return step.state;
}

const partitionFor = (state, { release }) => {
  const text = relationPartitionText(state, release.release_id);
  const id = `relations-${release.release_id}`;
  return { partition_id: id, href: `https://data.cityscroll.org/research/partitions/${id}.jsonl`, sha256: sha256(text), row_count: text.split("\n").length - 1, approved: true };
};

function offered(state, pair) {
  const partitions = [partitionFor(state, pair)];
  return {
    release_id: pair.release.release_id,
    status: "verified",
    release_digest: sha256(partitions.map(researchReplayPartitionLine).join("\n")),
    clocks: { effective_through: "2026-12-31", knowledge_through: pair.release.vintage.knowledge_through, materialized_at: pair.release.vintage.produced_at },
    partitions,
  };
}

/** A synthetic Data Hub entry that offers the given releases. */
const entryOf = (...releases) => ({
  schema: "cityscroll.data_hub_dataset.v1",
  dataset_id: "public_relations",
  title: "Public relations (synthetic)",
  owner: "data",
  landing_path: "/browse/contracts/",
  fields: [...RELATION_REPLAY_FIELDS.map((name) => ({ name, access: "public" })), { name: "review_note", access: "restricted" }],
  grains: [{ ...RELATION_REPLAY_GRAIN, label: "Relation" }, { id: "record", key: "entity_id", label: "Record" }],
  relations: [...new Set(Object.values(contract.kinds))].map((family) => ({
    family, label: family, directions: ["out", "in"], denominator: "every relation in this family and direction that passes the filters",
  })),
  citation: "CityScroll, Public relations, synthetic.",
  releases,
});

function scene(pair) {
  const state = land(emptyRelationReadState(), pair);
  const entry = entryOf(offered(state, pair));
  return { pair, state, entry };
}

/** Land a newer release that changes the evidence of a member and adds another relation. */
function withNewer({ pair, state, entry }, change) {
  const next = nextRelease(pair, change);
  const after = land(state, next);
  return { next, state: after, entry: entryOf(offered(after, next), ...entry.releases) };
}

const queryOf = (entry, family, changes = {}) => ({
  schema: "cityscroll.research_replay_query.v1",
  dataset_id: entry.dataset_id,
  release_id: entry.releases.at(-1).release_id,
  release_digest: entry.releases.at(-1).release_digest,
  grain: "relation",
  relation: { family, direction: "out" },
  clocks: { as_of: "2026-06-30", known_as_of: "2026-06-30" },
  filters: [],
  ...changes,
});

/** Every step a caller takes, from a question to its receipt and reference. */
function replay(state, entry, question) {
  const asked = relationReplayQuery(question);
  if (!asked.ok) return asked;
  const partitions = relationReplayPartitions(state, entry, asked.query.release_id);
  return relationReplayReceipt(state, replayResearchQuery(entry, asked.query, partitions, { sha256 }));
}

function replayed(state, entry, question) {
  const result = replay(state, entry, question);
  assert.equal(result.ok, true, result.reason);
  return result;
}

const COMPARED = ["query", "release", "members", "denominator", "exclusions", "citations", "excluded_citations", "evidence"];

/** Compare a rebuilt receipt with the one the investigation cited. */
function replayVerdict(cited, rebuilt) {
  const differences = COMPARED.filter((part) => JSON.stringify(cited[part]) !== JSON.stringify(rebuilt[part]));
  return {
    verdict: differences.length === 0 ? "pass" : "fail",
    differences,
    counts: {
      cited: { members: cited.members.count, denominator: cited.denominator.count, citations: cited.citations.length },
      rebuilt: { members: rebuilt.members.count, denominator: rebuilt.denominator.count, citations: rebuilt.citations.length },
    },
  };
}

const vectorScene = () => scene(clone({ release: contract.vector.release, projection: contract.vector.projection }));
const addAnswer = (pair) => {
  relate(pair, "ev2", "answers_scope", "req2", "ans2", { effective_from: "2026-05-12", known_from: "2026-06-30" });
  pair.projection.evidence.find((item) => item.token === "ev1").scope = "The answer addresses all of the request.";
};
const changeSplit = (pair) => {
  relate(pair, "split.c", "documented_split", "sol7", "awd7c");
  pair.projection.evidence.find((item) => item.token === "split.a").scope = "Another scope.";
};

test("A1: the contract's relation is rebuilt identically after a newer release lands", () => {
  const first = vectorScene();
  const cited = replayed(first.state, first.entry, queryOf(first.entry, "ri_response"));
  assert.deepEqual(cited.receipt.members.ids, ["ev1"]);
  assert.equal(cited.receipt.denominator.count, 1);
  assert.deepEqual(cited.receipt.exclusions, []);
  assert.equal(cited.receipt.evidence.evidence_sha256, contract.vector.projection.verification.content_sha256);
  const [out, back] = contract.vector.projection.evidence[0].citations;
  assert.deepEqual(cited.receipt.citations, [
    { token: "ev1", endpoint: "out", record_id: "req1", source_url: out.source_url, page: 3, published_on: "2026-05-12", excerpt_sha256: out.content_sha256 },
    { token: "ev1", endpoint: "in", record_id: "ans1", source_url: back.source_url, row: 12, published_on: "2026-06-30", excerpt_sha256: back.content_sha256 },
  ]);
  const newer = withNewer(first, addAnswer);
  const rebuilt = verifyRelationReplayReference(newer.state, newer.entry, clone(cited.reference));
  assert.equal(rebuilt.ok, true, rebuilt.reason);
  assert.equal(relationReplayReceiptJson(rebuilt.receipt), relationReplayReceiptJson(cited.receipt));
  assert.deepEqual(rebuilt.reference, cited.reference);
  // The newer release does hold another population; it is only given when it is named.
  const { release_id, release_digest } = newer.entry.releases[0];
  assert.deepEqual(replayed(newer.state, newer.entry, queryOf(newer.entry, "ri_response", { release_id, release_digest })).receipt.members.ids, ["ev1", "ev2"]);

  // Before the relation was known it is in the denominator and is excluded by reason.
  const early = replayed(first.state, first.entry, queryOf(first.entry, "ri_response", { clocks: { as_of: "2026-06-30", known_as_of: "2026-06-29" } }));
  assert.deepEqual([early.receipt.members.ids, early.receipt.denominator.count, early.receipt.exclusions, early.receipt.citations],
    [[], 1, [{ reason: "not_yet_known", count: 1 }], []]);
});

test("A1: a split purchase is rebuilt identically, and counts each relation once from either end", () => {
  const first = scene(purchaseRelease());
  const clocks = { as_of: "2026-06-30", known_as_of: "2026-06-10" };
  const [out, back] = ["out", "in"].map((direction) => (
    replayed(first.state, first.entry, queryOf(first.entry, "ri_purchase", { clocks, relation: { family: "ri_purchase", direction } }))));
  for (const { receipt } of [out, back]) {
    assert.deepEqual(receipt.members.ids, ["split.a", "split.b"]);
    assert.equal(receipt.denominator.count, 5);
    assert.deepEqual(receipt.exclusions, [
      { reason: "not_yet_known", count: 1 }, { reason: "outside_effective_window", count: 1 }, { reason: "superseded", count: 1 },
    ]);
  }
  assert.deepEqual(back.receipt.citations, out.receipt.citations);
  assert.deepEqual(out.receipt.citations.map((cite) => [cite.token, cite.record_id]),
    [["split.a", "sol7"], ["split.a", "awd7a"], ["split.b", "sol7"], ["split.b", "awd7b"]]);
  const newer = withNewer(first, changeSplit);
  for (const cited of [out, back]) {
    const rebuilt = verifyRelationReplayReference(newer.state, newer.entry, cited.reference);
    assert.equal(rebuilt.ok, true, rebuilt.reason);
    assert.deepEqual(replayVerdict(cited.receipt, rebuilt.receipt), {
      verdict: "pass", differences: [],
      counts: { cited: { members: 2, denominator: 5, citations: 4 }, rebuilt: { members: 2, denominator: 5, citations: 4 } },
    });
  }
  // On the day it was still known, the later superseded relation is a member.
  const dated = replayed(first.state, first.entry, queryOf(first.entry, "ri_purchase", { clocks: { as_of: "2026-06-30", known_as_of: "2026-05-14" } }));
  assert.deepEqual(dated.receipt.members.ids, ["dropped", "split.a", "split.b"]);
});

test("A1: an Investigation package carries the compact reference and no rows", () => {
  const first = scene(purchaseRelease());
  const cited = replayed(first.state, first.entry, queryOf(first.entry, "ri_purchase"));
  const signals = JSON.parse(readFileSync(join(ROOT, "site/data/comparative_story_signals.json"), "utf8"));
  const signal = storySignalInvestigationItem(signals.signals[0], { peerSetHref: "/experimental/worth-a-look/#peer-20240119104" });
  const request = researchPackageRequestFromInvestigation({ name: "Split purchases", items: [signal] }, {
    question: "Which awards share one solicitation?", replayReferences: [cited.reference.replay],
  });
  const text = researchPackageJson(finalizeResearchPackage(request, { packageId: "rp_rel", versionId: "rp_rel_v1", generatedAt: "2026-12-29T00:00:00.000Z" }));
  assert.doesNotMatch(text, /split\.a|awd7a|prints the number/);
  assert.doesNotMatch(JSON.stringify(cited.reference), /split\.a|awd7a|prints the number/);
  // An excerpt is named by its digest in the receipt too.
  assert.doesNotMatch(relationReplayReceiptJson(cited.receipt), /prints the number/);
  const newer = withNewer(first, changeSplit);
  const [stored] = JSON.parse(text).replay_references;
  const rebuilt = verifyRelationReplayReference(newer.state, newer.entry, stored);
  assert.equal(relationReplayReceiptJson(rebuilt.receipt), relationReplayReceiptJson(cited.receipt));
  // The existing check accepts the same reference over the same file.
  const partitions = relationReplayPartitions(newer.state, newer.entry, stored.release_id);
  assert.equal(verifyResearchReplayReference(stored, newer.entry, partitions, { sha256 }).ok, true);
});

test("A2: an unavailable release is refused and never answered from the newest one", () => {
  const first = vectorScene();
  const { reference } = replayed(first.state, first.entry, queryOf(first.entry, "ri_response"));
  const second = withNewer(first, addAnswer);
  const refusal = (state, entry) => {
    const result = verifyRelationReplayReference(state, entry, reference);
    assert.deepEqual([result.ok, result.receipt], [false, undefined]);
    return result.reason;
  };
  // The Data Hub no longer offers it, or has withdrawn it.
  assert.equal(refusal(second.state, entryOf(second.entry.releases[0])), "release_unavailable");
  const withdrawn = clone(second.entry);
  withdrawn.releases[1].status = "withdrawn";
  assert.equal(refusal(second.state, withdrawn), "release_unavailable");
  // It is still offered, but two newer releases have landed and it is not held here.
  const third = nextRelease(second.next, () => {}, "2026-08-01");
  const state = land(second.state, third);
  assert.equal(refusal(state, entryOf(offered(state, third), ...second.entry.releases)), "release_not_retained");
  assert.equal(replay(state, second.entry, queryOf(second.entry, "ri_response")).reason, "partition_missing");
  assert.equal(refusal(emptyRelationReadState(), first.entry), "release_not_retained");
  assert.equal(replay(first.state, first.entry, queryOf(first.entry, "ri_response", { release_id: undefined })).reason, "query_release_unpinned");
});

test("A2: a changed reference, release or evidence digest is refused", () => {
  const { pair, state, entry } = scene(purchaseRelease());
  const { reference } = replayed(state, entry, queryOf(entry, "ri_purchase", { filters: [{ field: "kind", op: "eq", value: "documented_split" }] }));
  const compact = reference.replay;
  const inner = (changes) => ({ ...reference, replay: { ...compact, ...changes } });
  const zeros = "0".repeat(64);
  for (const [reason, value] of [
    ["release_content_digest_mismatch", { ...reference, release_content_sha256: zeros }],
    ["evidence_digest_mismatch", { ...reference, evidence_sha256: zeros }],
    ["reference_tampered", inner({ query_digest: zeros })],
    ["reference_tampered", inner({ release_digest: zeros })],
    ["reference_tampered", inner({ scoped_href: compact.scoped_href.replace("documented_split", "documented_bundle") })],
    ["reference_tampered", inner({ scoped_href: compact.scoped_href.replace("rq_dir=out", "rq_dir=in") })],
    ["reference_tampered", inner({ scoped_href: compact.scoped_href.replace("known_as_of=2026-06-30", "known_as_of=2026-06-10") })],
    ["reference_population_changed", inner({ member_count: 3 })],
    ["reference_population_changed", inner({ member_ids_digest: zeros })],
  ]) assert.equal(verifyRelationReplayReference(state, entry, value).reason, reason);
  // The same release id with other evidence is not the file the Data Hub offers.
  const edited = clone(pair);
  edited.projection.evidence.find((item) => item.token === "split.a").scope = "Another scope.";
  const other = land(emptyRelationReadState(), seal(edited));
  assert.equal(verifyRelationReplayReference(other, entry, reference).reason, "partition_digest_mismatch");
  assert.equal(verifyRelationReplayReference(other, entryOf(offered(other, edited)), reference).reason, "release_digest_mismatch");
  // Nor can a caller bring a replay of a file this state does not hold.
  const query = queryOf(entry, "ri_purchase");
  const foreign = replayResearchQuery(entry, query, relationReplayPartitions(state, entry, query.release_id), { sha256 });
  assert.equal(relationReplayReceipt(other, foreign).reason, "partition_not_from_held_release");
});

test("A2: private fields and requests for scores are refused by name", () => {
  const { state, entry } = scene(purchaseRelease());
  const question = queryOf(entry, "ri_purchase");
  const refusal = (changes) => replay(state, entry, { ...question, ...changes });
  for (const field of ["score", "threshold", "rank", "candidates", "confidence", "review_note"]) {
    assert.deepEqual(refusal({ filters: [{ field, op: "eq", value: "9" }] }), { ok: false, reason: "field_not_published", field });
    assert.deepEqual(refusal({ [field]: 9 }), { ok: false, reason: "field_not_published", field });
  }
  assert.equal(refusal({ relation: { ...question.relation, score: 1 } }).reason, "field_not_published");
  assert.equal(refusal({ clocks: { ...question.clocks, note: "x" } }).reason, "field_not_published");
  assert.equal(refusal({ filters: [{ field: "kind", op: "eq", value: "x", weight: 1 }] }).reason, "field_not_published");
  assert.equal(refusal({ filters: [{ field: "signal_state", op: "eq", value: "held" }] }).reason, "held_signal_requested");
  assert.equal(refusal({ relation: { family: "request_names_project", direction: "out" } }).reason, "relation_family_unsupported");
  assert.equal(refusal({ grain: "record" }).reason, "query_grain_unsupported");
  assert.equal(replay(state, entry, null).reason, "query_schema_invalid");

  const { reference } = replayed(state, entry, question);
  assert.equal(verifyRelationReplayReference(state, entry, { ...reference, score: 1 }).reason, "reference_invalid");
  assert.equal(verifyRelationReplayReference(state, entry, { ...reference, replay: { ...reference.replay, rows: [] } }).reason, "reference_invalid");
  const href = reference.replay.scoped_href.replace("#", "&score=9#");
  assert.equal(verifyRelationReplayReference(state, entry, { ...reference, replay: { ...reference.replay, scoped_href: href } }).reason, "reference_tampered");
  assert.equal(verifyRelationReplayReference(state, entry, null).reason, "reference_invalid");
});

test("A2: only an approved partition of the release may be replayed", () => {
  const { state, entry } = scene(purchaseRelease());
  const question = queryOf(entry, "ri_purchase");
  const { reference } = replayed(state, entry, question);
  const changedEntry = (change) => { const next = clone(entry); change(next.releases[0]); return next; };
  const unapproved = changedEntry((release) => { release.partitions[0].approved = false; });
  const unlinked = changedEntry((release) => { release.partitions[0].href = "http://data.cityscroll.org/x.jsonl"; });
  for (const barred of [unapproved, unlinked]) {
    assert.equal(replay(state, barred, question).reason, "partition_not_approved");
    assert.equal(verifyRelationReplayReference(state, barred, reference).reason, "partition_not_approved");
  }
  const extra = changedEntry((release) => {
    release.partitions.push({ ...release.partitions[0], partition_id: "another-file" });
    release.release_digest = sha256(release.partitions.map(researchReplayPartitionLine).join("\n"));
  });
  assert.equal(replay(state, extra, queryOf(extra, "ri_purchase")).reason, "partition_missing");
});

test("A2: a receipt over the package ceiling is refused whole", () => {
  const pair = purchaseRelease();
  for (let index = 0; index < 120; index += 1) relate(pair, `many.${index}`, "documented_split", "sol77", `awd77.${index}`);
  const { state, entry } = scene(seal(pair));
  const refused = replay(state, entry, queryOf(entry, "ri_purchase"));
  assert.deepEqual([refused.ok, refused.reason, refused.limit, refused.receipt], [false, "package_too_large", MAX_RESEARCH_PACKAGE_BYTES, undefined]);
  assert.ok(refused.required > 32768);
  // A narrower question over the same release fits.
  const narrow = replayed(state, entry, queryOf(entry, "ri_purchase", { filters: [{ field: "entity_id", op: "eq", value: "sol7" }] }));
  assert.ok(Buffer.byteLength(relationReplayReceiptJson(narrow.receipt)) <= 32768);
  const long = { field: "entity_id", op: "in", value: ["sol7", ...Array.from({ length: 8 }, (_, index) => `${"x".repeat(60)}${index}`)] };
  assert.equal(replay(state, entry, queryOf(entry, "ri_purchase", { filters: [long] })).reason, "reference_too_long");
});

test("A2: a record is read past one page, up to the reader's bound", () => {
  const pair = purchaseRelease();
  for (let index = 100; index < 160; index += 1) {
    relate(pair, `many.${index}`, "documented_split", "sol77", `awd77.${index}`, { known_to: index < 158 ? "2026-05-15" : null });
  }
  for (let index = 160; index < 220; index += 1) relate(pair, `many.${index}`, "documented_split", "sol77", `awd77.${index}`);
  const { state, entry } = scene(seal(pair));
  const filters = [{ field: "entity_id", op: "eq", value: "sol77" }];
  // 62 standing relations of one record take two pages; the citations asked for keep the receipt small.
  const { receipt } = replayed(state, entry, queryOf(entry, "ri_purchase", { filters: [...filters, { field: "endpoint_id", op: "eq", value: "sol77" }] }));
  assert.deepEqual([receipt.members.count, receipt.denominator.count, receipt.exclusions, receipt.citations.length, receipt.excluded_citations.length],
    [62, 120, [{ reason: "superseded", count: 58 }], 62, 62]);
});

test("A2: a release as large as the reader admits can be replayed", () => {
  const pair = purchaseRelease();
  // 2,600 more relations take the release past 5,000 rows.
  for (let index = 0; index < 2600; index += 1) relate(pair, `wide.${index}`, "documented_predecessor", `solw${index}`, `awdw${index}`);
  const { state, entry } = scene(seal(pair));
  assert.equal(pair.release.rows.length > 5000, true);
  const { receipt } = replayed(state, entry, queryOf(entry, "ri_purchase", { filters: [{ field: "entity_id", op: "eq", value: "sol7" }] }));
  assert.deepEqual([receipt.members.count, receipt.denominator.count], [2, 2]);
  assert.equal(RESEARCH_REPLAY_LIMITS.maxPartitionRows, RESEARCH_READ_LIMITS.maxReleaseRows);
});

test("A2: withdrawn evidence is refused, also after a rollback", () => {
  const first = scene(purchaseRelease());
  const { reference } = replayed(first.state, first.entry, queryOf(first.entry, "ri_purchase"));
  const newer = withNewer(first, (pair) => {
    pair.release.rows = pair.release.rows.filter((row) => row.value !== "split.b");
    pair.projection.evidence = pair.projection.evidence.filter((item) => item.token !== "split.b");
  });
  for (const state of [newer.state, rollbackRelationReads(newer.state).state]) {
    assert.deepEqual(verifyRelationReplayReference(state, newer.entry, reference), { ok: false, reason: "evidence_withdrawn" });
  }
  // A population that does not hold the withdrawn relation is still rebuilt.
  const other = replayed(first.state, first.entry, queryOf(first.entry, "ri_response"));
  assert.equal(verifyRelationReplayReference(newer.state, newer.entry, other.reference).ok, true);
});

test("A2: a citation for a filtered-out endpoint is not returned and is listed as excluded", () => {
  const { state, entry } = scene(purchaseRelease());
  const filters = [{ field: "endpoint_id", op: "in", value: ["awd7a", "sol7"] }];
  const cited = replayed(state, entry, queryOf(entry, "ri_purchase", { filters }));
  const { receipt } = verifyRelationReplayReference(state, entry, cited.reference);
  assert.deepEqual(receipt.members.ids, ["split.a", "split.b"]);
  assert.deepEqual(receipt.citations.map((cite) => cite.record_id), ["sol7", "awd7a", "sol7"]);
  assert.deepEqual(receipt.excluded_citations, [{ token: "split.b", endpoint: "in", reason: "endpoint_filtered_out" }]);
  assert.doesNotMatch(relationReplayReceiptJson(receipt), /awd7b/);
});

test("A3: a broken replay that answers from the newest release fails with the same counts each time", () => {
  const run = () => {
    const first = scene(purchaseRelease());
    const cited = replayed(first.state, first.entry, queryOf(first.entry, "ri_purchase"));
    const newer = withNewer(first, changeSplit);
    const { release_id, release_digest } = newer.entry.releases[0];
    const latest = replayed(newer.state, newer.entry, { ...queryOf(newer.entry, "ri_purchase"), release_id, release_digest });
    const kept = verifyRelationReplayReference(newer.state, newer.entry, cited.reference);
    return [replayVerdict(cited.receipt, kept.receipt), replayVerdict(cited.receipt, latest.receipt)];
  };
  const [control, broken] = run();
  assert.deepEqual([control.verdict, control.differences], ["pass", []]);
  assert.deepEqual(broken, {
    verdict: "fail",
    differences: ["query", "release", "members", "denominator", "citations", "evidence"],
    counts: { cited: { members: 3, denominator: 5, citations: 6 }, rebuilt: { members: 4, denominator: 6, citations: 8 } },
  });
  assert.equal(JSON.stringify(run()), JSON.stringify([control, broken]));
});

/** Replay both existing pinned datasets in a new process, with or without this module loaded first. */
function existingReplayBytes(withModule) {
  const script = `
    import { createHash } from "node:crypto";
    ${withModule ? 'await import("./site/relations_replay.mjs");' : ""}
    const site = await import("./site/research_replay.mjs");
    const { datasetsText, partitionTexts } = await import("./test/fixtures/research_replay/partitions.mjs");
    const sha256 = (value) => createHash("sha256").update(value).digest("hex");
    for (const entry of JSON.parse(datasetsText()).datasets) {
      const [release] = entry.releases;
      const day = [release.clocks.effective_through, release.clocks.knowledge_through].sort()[0];
      for (const direction of entry.relations[0].directions) {
        const replay = site.replayResearchQuery(entry, {
          schema: site.RESEARCH_REPLAY_QUERY_SCHEMA, dataset_id: entry.dataset_id, release_id: release.release_id,
          release_digest: release.release_digest, grain: entry.grains[0].id,
          relation: { family: entry.relations[0].family, direction }, clocks: { as_of: day, known_as_of: day }, filters: [],
        }, partitionTexts(), { sha256 });
        const receipt = site.researchReplayReceipt(replay, { sha256 });
        const reference = site.researchReplayReference(receipt);
        const checked = site.verifyResearchReplayReference(reference, entry, partitionTexts(), { sha256 });
        process.stdout.write(site.researchReplayReceiptJson(receipt) + " " + JSON.stringify(reference) + " " + checked.ok + "\\n");
      }
    }`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: ROOT, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

test("A3: existing replays give the same bytes with and without this module", () => {
  const without = existingReplayBytes(false);
  assert.equal(existingReplayBytes(true), without);
  assert.ok(without.split("research_replay_reference.v1").length - 1 >= 2);
  assert.doesNotMatch(without, /false$/m);
  assert.equal(sha256(without), "fc52e64796f046d167fd4d9c98e12e24420e5f9ea1d7485d04a5acdb813e6362");
});

test("the shared URL reads back as the same question", () => {
  const { state, entry } = scene(purchaseRelease());
  const { receipt } = replayed(state, entry, queryOf(entry, "ri_purchase"));
  const parsed = researchReplayQueryFromSearch(new URL(receipt.scoped_href, "https://cityscroll.org").searchParams);
  assert.deepEqual(replayed(state, entry, parsed.query).receipt, receipt);
});

test("the relation replay stays out of the published site and every browser bundle", async () => {
  const site = join(ROOT, "site");
  const published = publicSitePayloadFiles(site).map((file) => file.relativePath);
  assert.equal(published.includes("relations_replay.mjs"), false);
  assert.ok(published.includes("research_replay.mjs"));
  const graph = discoverClientModuleGraph({ rootDir: site, sourceRoots: [site, ROOT] });
  assert.equal([...graph.modules.keys()].some((path) => path.includes("relations_replay")), false);
  const pages = await findPagesBundleNodeBuiltins();
  assert.equal(pages.files.some((file) => file.endsWith("/relations_replay.mjs")), false);
});
