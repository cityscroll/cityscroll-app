import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { storySignalInvestigationItem } from "../site/investigation_comparative_signal.mjs";
import { projectResearchTools, replayContextHref } from "../site/research_discovery.mjs";
import {
  MAX_RESEARCH_PACKAGE_BYTES,
  MAX_RESEARCH_REPLAY_REFERENCES,
  finalizeResearchPackage,
  normalizeResearchPackage,
  normalizeResearchReplayReference,
  researchPackageJson,
  researchPackageRequestFromInvestigation,
} from "../site/research_package.mjs";
import {
  RESEARCH_REPLAY_LIMITS,
  RESEARCH_REPLAY_QUERY_SCHEMA,
  RESEARCH_REPLAY_RECEIPT_SCHEMA,
  normalizeDataHubDataset,
  renderResearchReplayEntry,
  replayResearchQuery,
  researchReplayHref,
  researchReplayQueryFromSearch,
  researchReplayReceipt,
  researchReplayReceiptJson,
  researchReplayReference,
  verifyResearchReplayReference,
} from "../site/research_replay.mjs";
import {
  COHORT_REL,
  DATASETS_REL,
  PINNED_LINKS_REL,
  cohortText,
  datasetsText,
  partitionTexts,
  pinnedLinksText,
} from "./fixtures/research_replay/partitions.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RECEIPT_REL = "test/fixtures/research_replay/replay_receipt.json";
const PINNED_SHA256 = "d4a60028d33a43646e3af5093871d0587a599b5ee74b0c1513dabd1c89e49078";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const clone = (value) => JSON.parse(JSON.stringify(value));
const opts = { sha256 };

const datasets = JSON.parse(datasetsText()).datasets;
const projectDataset = () => clone(datasets[0]);
const procurementDataset = () => clone(datasets[1]);
const RELEASE_A = "20261001T060000Z-aaaaaaaaaaaa";
const RELEASE_B = "20261201T060000Z-bbbbbbbbbbbb";
const RELEASE_WITHDRAWN = "20260801T060000Z-cccccccccccc";

function textsFor(entry, releaseId) {
  const all = partitionTexts();
  const release = entry.releases.find((item) => item.release_id === releaseId);
  return Object.fromEntries(release.partitions.map((partition) => [partition.partition_id, all[partition.partition_id]]));
}

function projectQuery() {
  const release = datasets[0].releases[0];
  return {
    schema: RESEARCH_REPLAY_QUERY_SCHEMA,
    dataset_id: "request_project_links",
    release_id: release.release_id,
    release_digest: release.release_digest,
    grain: "request",
    relation: { family: "request_names_project", direction: "in" },
    clocks: { as_of: "2026-09-30", known_as_of: "2026-09-30" },
    filters: [{ field: "entity_id", op: "eq", value: "project:HWK876" }],
  };
}

function cohortQuery(releaseId = RELEASE_A) {
  const release = datasets[1].releases.find((item) => item.release_id === releaseId);
  return {
    schema: RESEARCH_REPLAY_QUERY_SCHEMA,
    dataset_id: "procurement_class_awards",
    release_id: releaseId,
    release_digest: release.release_digest,
    grain: "award",
    relation: { family: "class_awarded", direction: "out" },
    clocks: { as_of: "2026-10-31", known_as_of: "2026-10-31" },
    filters: [
      { field: "industry", op: "eq", value: "Construction Services" },
      { field: "award_method", op: "in", value: ["Competitive Sealed Bid"] },
    ],
  };
}

function storySignalInvestigation() {
  const storySignals = JSON.parse(readFileSync(join(ROOT, "site/data/comparative_story_signals.json"), "utf8"));
  const signal = storySignalInvestigationItem(clone(storySignals.signals[0]), {
    peerSetHref: "/experimental/worth-a-look/#peer-20240119104",
  });
  return { name: "Large awards worth checking", created: "2026-08-19", items: [signal] };
}

/** Shared URL -> parse -> download -> replay -> receipt, as a reader would. */
function roundTrip(entry, query, releaseId) {
  const href = researchReplayHref(entry.landing_path, query);
  const parsed = researchReplayQueryFromSearch(new URL(href, "https://cityscroll.org").searchParams);
  assert.equal(parsed.ok, true, parsed.reason);
  const replay = replayResearchQuery(entry, parsed.query, textsFor(entry, releaseId), opts);
  assert.equal(replay.ok, true, replay.reason);
  const receipt = researchReplayReceipt(replay, opts);
  assert.ok(receipt);
  return { href, replay, receipt };
}

const comparable = (receipt) => ({
  members: receipt.members,
  exclusions: receipt.exclusions,
  denominator: receipt.denominator,
  citation: receipt.citation,
  release: receipt.release,
  query_digest: receipt.query_digest,
});

test("pinned inputs are the hashed published extract and synthetic fixture", () => {
  assert.equal(sha256(pinnedLinksText()), PINNED_SHA256);
  for (const entry of datasets) {
    const normalized = normalizeDataHubDataset(entry);
    assert.equal(normalized.ok, true, normalized.reason);
    for (const release of entry.releases) {
      for (const partition of release.partitions) {
        assert.equal(sha256(partitionTexts()[partition.partition_id]), partition.sha256, partition.partition_id);
      }
    }
  }
});

test("A1: a project investigation round trips through URL, download, replay and package", () => {
  const entry = projectDataset();
  const { href, replay, receipt } = roundTrip(entry, projectQuery(), entry.releases[0].release_id);

  assert.match(href, /^\/browse\/projects\/\?rq_dataset=request_project_links&rq_release=/);
  assert.match(href, /rq_f=entity_id%7Eeq%7Eproject%3AHWK876/);
  assert.match(href, /as_of=2026-09-30&known_as_of=2026-09-30#research-replay$/);
  assert.deepEqual(replay.member_ids, ["request:204202703CS", "request:204202704CS", "request:405202716C"]);
  assert.equal(receipt.denominator.count, 3);
  assert.deepEqual(receipt.exclusions, []);
  assert.equal(receipt.relation.direction, "in");
  assert.equal(receipt.grain.label, "Budget request");
  assert.equal(receipt.release.release_digest, entry.releases[0].release_digest);
  assert.ok(receipt.citation.includes("Register of Community Board Budget Requests"));
  assert.equal(receipt.source_pages[0].href, "https://data.cityofnewyork.us/d/vn4m-mk4t");
  // Partition links and the offline recipe are separate sections.
  assert.equal(receipt.downloads.partitions.length, 1);
  assert.equal(receipt.offline_recipe.dialect, "duckdb");
  assert.match(receipt.offline_recipe.sql, /direction = 'in'/);
  assert.match(receipt.offline_recipe.sql, /CAST\(entity_id AS VARCHAR\) = 'project:HWK876'/);
  assert.match(receipt.offline_recipe.sql, /signal_state = 'admitted'/);
  assert.doesNotMatch(JSON.stringify(receipt), /passage|review_note/);

  // The reverse direction from one request reaches the project.
  const outward = { ...projectQuery(), grain: "project", relation: { family: "request_names_project", direction: "out" }, filters: [{ field: "entity_id", op: "eq", value: "request:405202716C" }] };
  const reverse = replayResearchQuery(entry, outward, textsFor(entry, entry.releases[0].release_id), opts);
  assert.deepEqual(reverse.member_ids, ["project:HWK876"]);

  // The package carries the compact reference; the reference replays identically after refresh.
  const reference = researchReplayReference(receipt);
  const request = researchPackageRequestFromInvestigation(storySignalInvestigation(), {
    question: "Which requests name this capital project?",
    replayReferences: [reference],
  });
  const v1 = finalizeResearchPackage(request, { packageId: "rp_replay", versionId: "rp_replay_v1", generatedAt: "2026-12-25T00:00:00.000Z" });
  assert.ok(v1);
  const stored = JSON.parse(researchPackageJson(v1));
  assert.deepEqual(stored.replay_references, [reference]);
  const refreshed = normalizeDataHubDataset(projectDataset());
  const verified = verifyResearchReplayReference(stored.replay_references[0], refreshed, textsFor(entry, entry.releases[0].release_id), opts);
  assert.equal(verified.ok, true, verified.reason);
  assert.deepEqual(comparable(researchReplayReceipt(verified.replay, opts)), comparable(receipt));
});

test("A1: a procurement class cohort replays identically after a newer release lands", () => {
  const { replay, receipt } = roundTrip(procurementDataset(), cohortQuery(), RELEASE_A);
  assert.deepEqual(replay.member_ids, ["award:EX-1001", "award:EX-1002", "award:EX-1007", "award:EX-1010"]);
  assert.equal(receipt.denominator.count, 8);
  assert.deepEqual(receipt.exclusions, [
    { reason: "held_signal", count: 2 },
    { reason: "not_yet_known", count: 1 },
    { reason: "outside_effective_window", count: 1 },
  ]);
  assert.equal(receipt.downloads.partitions.length, 2);

  // Refresh: the entry now also offers a newer release. The pinned URL still reads release A.
  const after = roundTrip(procurementDataset(), cohortQuery(), RELEASE_A);
  assert.deepEqual(comparable(after.receipt), comparable(receipt));
  const reference = researchReplayReference(receipt);
  const verified = verifyResearchReplayReference(reference, procurementDataset(), textsFor(procurementDataset(), RELEASE_A), opts);
  assert.equal(verified.ok, true, verified.reason);

  // The newer release is a different query with its own digest and counts, never a silent substitute.
  const newer = roundTrip(procurementDataset(), cohortQuery(RELEASE_B), RELEASE_B);
  assert.notEqual(newer.receipt.query_digest, receipt.query_digest);
  assert.deepEqual(newer.receipt.exclusions.find((item) => item.reason === "not_yet_known"), { reason: "not_yet_known", count: 2 });
  // Release A's partitions do not satisfy release B.
  assert.equal(replayResearchQuery(procurementDataset(), cohortQuery(RELEASE_B), textsFor(procurementDataset(), RELEASE_A), opts).reason, "partition_missing");
});

test("A2: restricted fields, held signals and unavailable releases fail closed", () => {
  const entry = procurementDataset();
  const texts = textsFor(entry, RELEASE_A);
  const withFilter = (filter) => ({ ...cohortQuery(), filters: [filter] });
  assert.equal(replayResearchQuery(entry, withFilter({ field: "evaluator_score", op: "eq", value: "9" }), texts, opts).reason, "restricted_field");
  assert.equal(replayResearchQuery(entry, withFilter({ field: "signal_state", op: "eq", value: "held" }), texts, opts).reason, "held_signal_requested");
  assert.equal(replayResearchQuery(entry, withFilter({ field: "signal_state", op: "in", value: ["admitted", "held"] }), texts, opts).reason, "held_signal_requested");

  // A partition that carries a restricted column is refused even with a matching digest.
  const leaky = clone(entry);
  const leakyText = texts["procurement-class-awards-a"].replace('"signal_state":"admitted"}', '"signal_state":"admitted","evaluator_score":"9"}');
  const leakyPartition = leaky.releases[0].partitions[0];
  leakyPartition.sha256 = sha256(leakyText);
  leaky.releases[0].release_digest = sha256(leaky.releases[0].partitions.map((p) => `${p.partition_id}\t${p.sha256}\t${p.row_count}`).join("\n"));
  const leakyQuery = { ...cohortQuery(), release_digest: leaky.releases[0].release_digest };
  assert.equal(replayResearchQuery(leaky, leakyQuery, { ...texts, "procurement-class-awards-a": leakyText }, opts).reason, "restricted_field");

  // A withdrawn or absent release is refused, never answered from the latest one.
  const withdrawn = { ...cohortQuery(), release_id: RELEASE_WITHDRAWN, release_digest: entry.releases[2].release_digest };
  assert.equal(replayResearchQuery(entry, withdrawn, texts, opts).reason, "release_unavailable");
  const absent = { ...cohortQuery(), release_id: "20250101T000000Z-dddddddddddd" };
  const refused = replayResearchQuery(entry, absent, texts, opts);
  assert.equal(refused.reason, "release_unavailable");
  assert.equal(refused.member_ids, undefined);
  assert.equal(replayResearchQuery(entry, { ...cohortQuery(), release_id: undefined }, texts, opts).reason, "query_release_unpinned");
  assert.equal(replayResearchQuery(entry, { ...cohortQuery(), release_digest: "f".repeat(64) }, texts, opts).reason, "release_digest_mismatch");
  assert.equal(replayResearchQuery(entry, { ...cohortQuery(), clocks: { as_of: "2027-02-01", known_as_of: "2026-10-31" } }, texts, opts).reason, "query_clock_outside_release");

  // Tampered or incomplete downloads, an unapproved partition, a missing digest function.
  assert.equal(replayResearchQuery(entry, cohortQuery(), { ...texts, "procurement-class-awards-b": `${texts["procurement-class-awards-b"]} ` }, opts).reason, "partition_digest_mismatch");
  assert.equal(replayResearchQuery(entry, cohortQuery(), { "procurement-class-awards-a": texts["procurement-class-awards-a"] }, opts).reason, "partition_missing");
  const unapproved = clone(entry);
  unapproved.releases[0].partitions[1].approved = false;
  assert.equal(replayResearchQuery(unapproved, cohortQuery(), texts, opts).reason, "partition_not_approved");
  assert.equal(replayResearchQuery(entry, cohortQuery(), texts).reason, "digest_unchecked");

  // Absent inputs.
  assert.equal(replayResearchQuery(null, cohortQuery(), texts, opts).reason, "dataset_schema_invalid");
  assert.equal(replayResearchQuery(entry, null, texts, opts).reason, "query_schema_invalid");
  assert.equal(researchReplayQueryFromSearch("").reason, "query_absent");
  assert.equal(normalizeDataHubDataset({ ...entry, owner: "app" }).reason, "dataset_owner_invalid");
  assert.match(renderResearchReplayEntry(researchReplayQueryFromSearch(""), null), /data-state="unavailable" data-reason="query_absent"/);
});

test("A2: tampered and oversized references are refused; packages never carry rows", () => {
  const entry = procurementDataset();
  const texts = textsFor(entry, RELEASE_A);
  const { receipt } = roundTrip(entry, cohortQuery(), RELEASE_A);
  const reference = researchReplayReference(receipt);

  const widened = { ...reference, scoped_href: reference.scoped_href.replace("rq_f=award_method%7Ein%7ECompetitive+Sealed+Bid&", "") };
  assert.notEqual(widened.scoped_href, reference.scoped_href);
  assert.equal(verifyResearchReplayReference(widened, entry, texts, opts).reason, "reference_tampered");
  assert.equal(verifyResearchReplayReference({ ...reference, member_count: 5 }, entry, texts, opts).reason, "reference_population_changed");
  assert.equal(verifyResearchReplayReference({ ...reference, rows: [{ row_id: "aw-001" }] }, entry, texts, opts).reason, "reference_invalid");
  assert.equal(normalizeResearchReplayReference({ ...reference, scoped_href: `${reference.scoped_href}${"x".repeat(600)}` }), null);
  assert.equal(normalizeResearchReplayReference({ ...reference, scoped_href: "https://example.com/?rq_release=x" }), null);

  const investigation = storySignalInvestigation();
  const withRefs = (refs) => researchPackageRequestFromInvestigation(investigation, { question: "q", replayReferences: refs });
  assert.equal(withRefs([{ ...reference, source_rows: ["copied"] }]), null);
  assert.equal(withRefs([reference, reference]), null, "duplicate query reference");
  const many = Array.from({ length: MAX_RESEARCH_REPLAY_REFERENCES + 1 }, (_, index) => ({ ...reference, query_digest: sha256(String(index)) }));
  assert.equal(withRefs(many), null);
  const full = withRefs(many.slice(0, MAX_RESEARCH_REPLAY_REFERENCES));
  assert.ok(full);
  assert.ok(Buffer.byteLength(JSON.stringify(full)) <= MAX_RESEARCH_PACKAGE_BYTES);
});

test("A4: packages without references keep their v1 and v2 identities and bytes", () => {
  const investigation = storySignalInvestigation();
  const plain = researchPackageRequestFromInvestigation(investigation, { question: "Which observed award stands out?" });
  assert.equal("replay_references" in plain, false);
  const v1 = finalizeResearchPackage(plain, { packageId: "rp_old", versionId: "rp_old_v1", generatedAt: "2026-08-19T12:00:00.000Z" });
  const frozenV1 = researchPackageJson(v1);
  assert.doesNotMatch(frozenV1, /replay_references/);
  // An old stored package reads back byte-identically.
  assert.equal(researchPackageJson(JSON.parse(frozenV1)), frozenV1);

  const { receipt } = roundTrip(projectDataset(), projectQuery(), datasets[0].releases[0].release_id);
  const v2Request = researchPackageRequestFromInvestigation(investigation, {
    question: "Which observed award stands out?",
    supersedes: { version_id: "rp_old_v1" },
    changes: [{ kind: "evidence_updated", summary: "Attached a reproducible query." }],
    replayReferences: [researchReplayReference(receipt)],
  });
  const v2 = finalizeResearchPackage(v2Request, { versionId: "rp_old_v2", generatedAt: "2026-12-25T00:00:00.000Z", previousPackage: JSON.parse(frozenV1) });
  assert.equal(v2.package_id, "rp_old");
  assert.equal(v2.version, 2);
  assert.deepEqual(v2.supersedes, { version_id: "rp_old_v1", version: 1 });
  assert.equal(v2.replay_references.length, 1);
  assert.equal(researchPackageJson(v1), frozenV1, "v1 is unchanged by minting v2");
  assert.deepEqual(normalizeResearchPackage(JSON.parse(researchPackageJson(v2))), v2);
});

test("discovery offers the reproducible query only for a pinned scoped URL", () => {
  const href = researchReplayHref("/browse/contracts/?agency=parks", cohortQuery());
  assert.match(href, /agency=parks/);
  assert.equal(replayContextHref(href), href);
  assert.equal(replayContextHref("/browse/contracts/?rq_dataset=x&rq_release=y"), null);
  assert.equal(replayContextHref("https://example.com/?rq_dataset=x"), null);
  const tools = projectResearchTools({ surface: "agency", comparativeAgency: "Parks", replayHref: href });
  assert.deepEqual(tools.eligible.map((tool) => tool.id), ["comparative", "replay"]);
  assert.deepEqual(projectResearchTools({ surface: "agency", replayHref: "/browse/?rq_dataset=x" }).eligible, []);
  const html = renderResearchReplayEntry(roundTrip(procurementDataset(), cohortQuery(), RELEASE_A).replay, roundTrip(procurementDataset(), cohortQuery(), RELEASE_A).receipt);
  assert.match(html, /data-replay-downloads="1"/);
  assert.match(html, /data-replay-recipe="1"/);
  assert.match(html, /Download query receipt/);
});

test("A3: pinned replay records inputs, rows compared, differences, verdict and cost", () => {
  const started = performance.now();
  const cases = [
    ["project_investigation", projectDataset(), projectQuery(), datasets[0].releases[0].release_id],
    ["procurement_class_cohort", procurementDataset(), cohortQuery(), RELEASE_A],
  ];
  const controls = [];
  const differences = [];
  let rowsCompared = 0;
  for (const [name, entry, query, releaseId] of cases) {
    const first = roundTrip(entry, query, releaseId);
    const reference = researchReplayReference(first.receipt);
    const again = verifyResearchReplayReference(reference, clone(entry), textsFor(entry, releaseId), opts);
    const second = researchReplayReceipt(again.replay, opts);
    rowsCompared += first.replay.rows_read;
    const same = JSON.stringify(comparable(first.receipt)) === JSON.stringify(comparable(second));
    if (!same) differences.push(name);
    controls.push({
      case: name,
      release_id: first.receipt.release.release_id,
      query_digest: first.receipt.query_digest,
      member_ids_digest: first.receipt.members.ids_digest,
      members: first.receipt.members.count,
      denominator: first.receipt.denominator.count,
      exclusions: first.receipt.exclusions,
      receipt_bytes: Buffer.byteLength(researchReplayReceiptJson(first.receipt)),
      identical_after_refresh: same,
    });
  }
  const entry = procurementDataset();
  const texts = textsFor(entry, RELEASE_A);
  const reference = researchReplayReference(roundTrip(entry, cohortQuery(), RELEASE_A).receipt);
  const adverse = [
    ["restricted_field", replayResearchQuery(entry, { ...cohortQuery(), filters: [{ field: "evaluator_score", op: "eq", value: "9" }] }, texts, opts).reason],
    ["held_signal_requested", replayResearchQuery(entry, { ...cohortQuery(), filters: [{ field: "signal_state", op: "eq", value: "held" }] }, texts, opts).reason],
    ["release_unavailable", replayResearchQuery(entry, { ...cohortQuery(), release_id: RELEASE_WITHDRAWN, release_digest: entry.releases[2].release_digest }, texts, opts).reason],
    ["reference_tampered", verifyResearchReplayReference({ ...reference, query_digest: "0".repeat(64) }, entry, texts, opts).reason],
    ["reference_invalid", verifyResearchReplayReference({ ...reference, rows: [] }, entry, texts, opts).reason],
    ["partition_digest_mismatch", replayResearchQuery(entry, cohortQuery(), { ...texts, "procurement-class-awards-a": "{}\n" }, opts).reason],
    ["query_absent", researchReplayQueryFromSearch("").reason],
  ].map(([expected, actual]) => ({ case: expected, expected, actual, pass: expected === actual }));
  const elapsedMs = Math.round((performance.now() - started) * 1000) / 1000;
  const inputs = [
    { path: PINNED_LINKS_REL, sha256: sha256(pinnedLinksText()), bytes: Buffer.byteLength(pinnedLinksText()), data: "published records, pinned extract" },
    { path: COHORT_REL, sha256: sha256(cohortText()), bytes: Buffer.byteLength(cohortText()), data: "synthetic fixture" },
    { path: DATASETS_REL, sha256: sha256(datasetsText()), bytes: Buffer.byteLength(datasetsText()), data: "dataset entries over the two inputs above" },
  ];
  const receipt = {
    schema: "cityscroll.research_replay_replay.v1",
    command: "node --test test/research-replay.test.mjs && python3 test/functional/research_pivots.py",
    data: "five reviewed request-to-project relations from the pinned extract shared with the connections replay, plus a synthetic procurement class cohort; no publisher is contacted",
    does_not_establish: [
      "that any request was funded, scoped into or delivered by the project it names",
      "anything about a procurement class in published data; the cohort is synthetic",
      "that the offline SQL recipe was executed; it is checked for shape only",
    ],
    inputs,
    input_digest: sha256(inputs.map((input) => input.sha256).join("\n")),
    controls,
    rows_compared: rowsCompared,
    adverse_cases: adverse,
    differences,
    verdict: differences.length === 0 && adverse.every((item) => item.pass) ? "pass" : "fail",
    cost: { elapsed_ms: elapsedMs, input_bytes: inputs.reduce((sum, input) => sum + input.bytes, 0), network_requests: 0, dollar_cost: 0 },
    resources: {
      partition_row_ceiling: RESEARCH_REPLAY_LIMITS.maxPartitionRows,
      partition_ceiling: RESEARCH_REPLAY_LIMITS.maxPartitions,
      listed_member_ceiling: RESEARCH_REPLAY_LIMITS.maxListedMembers,
      receipt_byte_ceiling: RESEARCH_REPLAY_LIMITS.maxReceiptBytes,
      package_byte_ceiling: MAX_RESEARCH_PACKAGE_BYTES,
    },
  };
  assert.equal(receipt.verdict, "pass", JSON.stringify({ differences, adverse }));
  assert.equal(controls[0].receipt_bytes < RESEARCH_REPLAY_LIMITS.maxReceiptBytes, true);
  if (process.env.RESEARCH_REPLAY_WRITE_RECEIPT === "1") {
    writeFileSync(join(ROOT, RECEIPT_REL), `${JSON.stringify(receipt, null, 2)}\n`);
  }
  const committed = JSON.parse(readFileSync(join(ROOT, RECEIPT_REL), "utf8"));
  const stable = ({ cost, ...rest }) => ({ ...rest, cost: { ...cost, elapsed_ms: null } });
  assert.deepEqual(stable(committed), stable(clone(receipt)));
  assert.equal(typeof committed.cost.elapsed_ms, "number");
  assert.equal(RESEARCH_REPLAY_RECEIPT_SCHEMA, "cityscroll.research_replay_receipt.v1");
});
