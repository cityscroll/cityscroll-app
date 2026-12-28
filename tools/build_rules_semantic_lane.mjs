#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildRulesSemanticLane } from "../site/rules_semantic_lane.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT = join(ROOT, "site/data/rules_semantic_lane.json");
const PASSAGE_MAP_PATH = join(ROOT, "warehouse/experiments/semantic-layer-trial/source_passage_map.json");
const RETRIEVAL_REVIEW_PATH = join(ROOT, "warehouse/experiments/semantic-layer-trial/receipts/retrieval_review.json");
const readJson = (path) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));

const clean = (value) => String(value == null ? "" : value).trim();
const isoDay = (value) => clean(value).match(/^(\d{4}-\d{2}-\d{2})/)?.[1] || null;

function processStage(value) {
  const status = clean(value).toLocaleLowerCase();
  if (status === "proposal" || status === "proposed") return "proposal";
  if (["public_process", "public process", "hearing", "comment-open", "comment_open"].includes(status)) return "public_process";
  if (status === "adopted" || status === "adoption") return "adoption";
  if (status === "effective") return "effective";
  return "unstaged";
}

export function refreshRulesSemanticLaneFromSnapshot(existingArtifact, rulesSnapshot) {
  const base = structuredClone(existingArtifact);
  const rules = Array.isArray(rulesSnapshot?.rows) ? rulesSnapshot.rows : [];
  const rulesById = new Map(rules
    .filter((row) => clean(row?.request_id) && row?.section_name === "Agency Rules")
    .map((row) => [clean(row.request_id), row]));
  base.rules_snapshot_observed_at = rulesSnapshot?.retrieved_at || null;
  base.candidates = base.candidates.map((candidate) => {
    const requestId = clean(candidate.rule?.request_id);
    const rule = rulesById.get(requestId);
    if (!rule) return candidate;
    return {
      ...candidate,
      rule: {
        ...candidate.rule,
        title: clean(rule.short_title || candidate.rule.title),
        agency: clean(rule.agency_name) || candidate.rule.agency || null,
        process_stage: processStage(rule.rule_evidence?.lifecycle_status),
        lifecycle_status: clean(rule.rule_evidence?.lifecycle_status) || "unknown",
        published_at: isoDay(rule.start_date) || candidate.rule.published_at || null,
        geography: rule.rule_location || rule.affected_area || candidate.rule.geography || { scope: "unknown" },
      },
    };
  });
  return base;
}

export function buildRulesSemanticLaneArtifact() {
  return buildRulesSemanticLane({
    corpusManifest: readJson("warehouse/manifests/semantic_retrieval_corpus_manifest.json"),
    passageMap: readJson("warehouse/experiments/semantic-layer-trial/source_passage_map.json"),
    retrievalReview: readJson("warehouse/experiments/semantic-layer-trial/receipts/retrieval_review.json"),
    rulesSnapshot: readJson("site/data/rules_domain_observations.json"),
  });
}

function currentRulesSemanticLaneArtifact() {
  if (existsSync(PASSAGE_MAP_PATH) && existsSync(RETRIEVAL_REVIEW_PATH)) return buildRulesSemanticLaneArtifact();
  if (!existsSync(OUTPUT)) {
    throw new Error("Rules semantic lane artifact is missing and offline trial inputs are not present");
  }
  return refreshRulesSemanticLaneFromSnapshot(
    JSON.parse(readFileSync(OUTPUT, "utf8")),
    readJson("site/data/rules_domain_observations.json"),
  );
}

export function buildAndWriteRulesSemanticLane({ check = false } = {}) {
  const serialized = `${JSON.stringify(currentRulesSemanticLaneArtifact(), null, 2)}\n`;
  if (check) {
    if (!existsSync(OUTPUT)) throw new Error("Rules semantic lane artifact is missing; rebuild it without --check");
    if (readFileSync(OUTPUT, "utf8") !== serialized) throw new Error("Rules semantic lane artifact is stale; rebuild it without --check");
    console.log("Rules semantic lane artifact ok");
    return;
  }
  writeFileSync(OUTPUT, serialized);
  console.log("wrote Rules semantic lane artifact");
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("build_rules_semantic_lane.mjs")) {
  buildAndWriteRulesSemanticLane({ check: process.argv.includes("--check") });
}
