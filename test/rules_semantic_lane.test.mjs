import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  RULES_SEMANTIC_LANE_SCHEMA,
  buildRulesSemanticLane,
  renderRulesSemanticLane,
  resolveRulesSemanticLane,
  validateRulesSemanticLane,
} from "../site/rules_semantic_lane.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (path) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function syntheticInputs() {
  const corpusSha = "a".repeat(64);
  const shedText = "Final Rule - Amendment of Rules relating to Sidewalk Sheds\nBuildings\nAgency Rules";
  const subText = "DCWP NOA Cancellation of Subscriptions\nConsumer and Worker Protection\nAgency Rules";

  const corpusManifest = {
    schema: "cityscroll.semantic_retrieval.corpus_manifest.v1",
    manifest_version: 1,
    observed_on: "2026-08-04",
    authorization: { runtime_semantic_retrieval: false, scope: "offline_candidate_corpus" },
    input_receipts: { corpus: { path: "synthetic", sha256: corpusSha } },
    coverage: { state: "partial", boundary: "Synthetic bounded fixture." },
    manifest_sha256: "b".repeat(64),
    corpus_sha256: "c".repeat(64),
    records: [
      {
        source_record_id: "city_record_notice:20260707025",
        source_family: "city_record_notice",
        source_native_id: "20260707025",
        source_system: "NYC City Record",
        source_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20260707025",
        dates: { published_at: "2026-07-14T00:00:00.000" },
        coverage_state: "partial",
        freshness_receipt: { state: "observed", observed_on: "2026-08-04", source_published_at: "2026-07-14T00:00:00.000" },
      },
      {
        source_record_id: "city_record_notice:20260626035",
        source_family: "city_record_notice",
        source_native_id: "20260626035",
        source_system: "NYC City Record",
        source_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20260626035",
        dates: { published_at: "2026-07-08T00:00:00.000" },
        coverage_state: "partial",
        freshness_receipt: { state: "observed", observed_on: "2026-08-04", source_published_at: "2026-07-08T00:00:00.000" },
      },
    ],
  };

  const passageMap = {
    schema: "cityscroll.semantic_retrieval.source_passage_map.v1",
    corpus_sha256: corpusSha,
    map_sha256: "d".repeat(64),
    sources: [
      {
        source_record_id: "city_record_notice:20260707025",
        source_system: "NYC City Record",
        source_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20260707025",
        title: "Final Rule - Amendment of Rules relating to Sidewalk Sheds",
        freshness: { state: "observed", observed_on: "2026-08-04", source_published_at: "2026-07-14T00:00:00.000" },
        coverage: { state: "partial", boundary: "Synthetic bounded fixture." },
      },
      {
        source_record_id: "city_record_notice:20260626035",
        source_system: "NYC City Record",
        source_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20260626035",
        title: "DCWP NOA Cancellation of Subscriptions",
        freshness: { state: "observed", observed_on: "2026-08-04", source_published_at: "2026-07-08T00:00:00.000" },
        coverage: { state: "partial", boundary: "Synthetic bounded fixture." },
      },
    ],
    passages: [
      {
        passage_id: "city_record_notice:20260707025:p0001",
        source_record_id: "city_record_notice:20260707025",
        text_state: "retained",
        text: shedText,
        boundary: { unit: "utf16_code_unit", start: 0, end: shedText.length },
        text_sha256: sha256(shedText),
      },
      {
        passage_id: "city_record_notice:20260626035:p0001",
        source_record_id: "city_record_notice:20260626035",
        text_state: "retained",
        text: subText,
        boundary: { unit: "utf16_code_unit", start: 0, end: subText.length },
        text_sha256: sha256(subText),
      },
    ],
  };

  const retrievalReview = {
    observed_on: "2026-08-04",
    queries: [
      {
        query_id: "q01",
        query: "rules for keeping pedestrians safe around construction scaffolding",
        methods: {
          bm25: [],
          semantic: [{
            document_id: "20260707025",
            kind: "city_record_notice",
            title: "Final Rule - Amendment of Rules relating to Sidewalk Sheds",
            relevant: true,
            honest_label: "retrieval_candidate",
          }],
        },
      },
      {
        query_id: "q03",
        query: "how to end an automatically renewing service",
        methods: {
          bm25: [],
          semantic: [{
            document_id: "20260626035",
            kind: "city_record_notice",
            title: "DCWP NOA Cancellation of Subscriptions",
            relevant: true,
            honest_label: "retrieval_candidate",
          }],
        },
      },
      {
        query_id: "q20",
        query: "public hearing notice",
        methods: {
          bm25: [],
          semantic: [{
            document_id: "20260624036",
            kind: "city_record_notice",
            title: "Public Hearing Notice",
            relevant: true,
            honest_label: "retrieval_candidate",
          }],
        },
      },
    ],
  };

  return {
    corpusManifest,
    passageMap,
    retrievalReview,
    rulesSnapshot: readJson("site/data/rules_domain_observations.json"),
  };
}

test("Rules semantic lane admits only reviewed semantic-only Rules records", () => {
  const built = syntheticInputs();
  const artifact = buildRulesSemanticLane(built);

  assert.equal(artifact.schema, RULES_SEMANTIC_LANE_SCHEMA);
  assert.equal(artifact.artifact_version, 1);
  assert.equal(artifact.coverage.state, "partial");
  assert.equal(artifact.corpus_manifest.manifest_sha256, built.corpusManifest.manifest_sha256);
  assert.deepEqual(
    artifact.candidates.map((candidate) => candidate.rule.request_id),
    ["20260707025", "20260626035"],
  );

  for (const candidate of artifact.candidates) {
    assert.equal(candidate.record_type, "rule");
    assert.equal(candidate.retrieval.method, "reviewed_semantic_only");
    assert.equal(candidate.retrieval.honest_label, "related_language_candidate");
    assert.match(candidate.rule.canonical_url, /^\/notices\/[0-9]+$/);
    assert.equal(candidate.source_passage.text_state, "retained");
    assert.ok(candidate.source_passage.text.includes(candidate.rule.title));
    assert.match(candidate.source_passage.text_sha256, /^[a-f0-9]{64}$/);
    assert.match(candidate.source.source_url, /^https:\/\//);
    assert.doesNotMatch(JSON.stringify(candidate), /semantic_score|"score"/);
  }
  assert.equal(validateRulesSemanticLane(artifact), artifact);
});

test("Rules semantic resolution preserves lexical identity and every hard filter", () => {
  const artifact = buildRulesSemanticLane(syntheticInputs());
  const query = "rules for keeping pedestrians safe around construction scaffolding";
  const base = {
    query,
    agency: "Buildings",
    process: "adoption",
    geography: "citywide",
    date_from: "2026-07-01",
    date_to: "2026-07-31",
  };

  const matched = resolveRulesSemanticLane(artifact, base);
  assert.equal(matched.state, "matched");
  assert.deepEqual(matched.candidates.map((candidate) => candidate.rule.request_id), ["20260707025"]);

  for (const override of [
    { agency: "Consumer and Worker Protection" },
    { process: "proposal" },
    { geography: "Brooklyn" },
    { date_from: "2026-08-01" },
    { date_to: "2026-06-30" },
  ]) {
    const held = resolveRulesSemanticLane(artifact, { ...base, ...override });
    assert.equal(held.state, "held");
    assert.equal(held.coverage.reason, "hard_filters");
    assert.deepEqual(held.candidates, []);
  }

  const lexicalOwnsCard = resolveRulesSemanticLane(artifact, {
    ...base,
    lexical_request_ids: ["20260707025"],
  });
  assert.equal(lexicalOwnsCard.state, "lexical_only");
  assert.deepEqual(lexicalOwnsCard.candidates, []);
});

test("Rules semantic lane renders a labeled exact passage and canonical rule link", () => {
  const artifact = buildRulesSemanticLane(syntheticInputs());
  const projection = resolveRulesSemanticLane(artifact, {
    query: "how to end an automatically renewing service",
  });
  const labels = {
    rules_semantic_heading: "Related-language matches",
    rules_semantic_partial: "Reviewed pilot with partial coverage",
    rules_semantic_match: "Related to your search",
    rules_semantic_source_passage: "Source passage",
    rules_semantic_open_rule: "Open rule",
    rules_semantic_unavailable: "Related-language matches are unavailable.",
    rules_semantic_held: "No related-language matches meet these filters.",
  };
  const html = renderRulesSemanticLane(projection, {
    t: (key) => labels[key] || key,
    escape: (value) => String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;"),
  });

  assert.match(html, /data-rules-semantic-lane="matched"/);
  assert.match(html, /<h3[^>]*>Related-language matches<\/h3>/);
  assert.match(html, /<blockquote[^>]*>DCWP NOA Cancellation of Subscriptions/);
  assert.match(html, /href="\/notices\/20260626035"/);
  assert.match(html, /data-record-type="rule"/);
  assert.doesNotMatch(html, /0\.320181|score/i);

  const unavailable = renderRulesSemanticLane(resolveRulesSemanticLane(null, {
    query: "subscription cancellation",
  }), { t: (key) => labels[key] || key });
  assert.match(unavailable, /data-rules-semantic-lane="unavailable"/);
  assert.match(unavailable, /Related-language matches are unavailable/);
});

test("Rules semantic lane vintage tracks the daily rules snapshot, not the bounded research corpus", () => {
  const built = syntheticInputs();
  const artifact = buildRulesSemanticLane(built);

  assert.equal(artifact.rules_snapshot_observed_at, built.rulesSnapshot.retrieved_at);
  assert.equal(artifact.corpus_observed_on, built.corpusManifest.observed_on);

  const refreshedSnapshot = { ...built.rulesSnapshot, retrieved_at: "2026-09-05T00:00:00.000Z" };
  const refreshed = buildRulesSemanticLane({ ...built, rulesSnapshot: refreshedSnapshot });
  assert.equal(refreshed.rules_snapshot_observed_at, "2026-09-05T00:00:00.000Z");
  assert.equal(refreshed.corpus_observed_on, built.corpusManifest.observed_on, "the research corpus vintage does not move with the daily snapshot");
});

test("committed Rules semantic lane artifact is current", () => {
  const check = spawnSync(
    process.execPath,
    [join(ROOT, "tools/build_rules_semantic_lane.mjs"), "--check"],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(check.status, 0, check.stderr || check.stdout);
});
