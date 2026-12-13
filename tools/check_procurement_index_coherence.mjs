#!/usr/bin/env node

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AWARDS_SOURCE_PATH,
  KEYWORD_INDEX_PATH,
  MTA_SOURCE_PATH,
  READ_MODEL_PATH,
  SPINE_SOURCE_PATH,
  checkProcurementIndexCoherence,
  formatCoherenceFindings,
} from "./lib/procurement_index_coherence.mjs";
import { readSharedProcurementReadModel } from "./lib/procurement_read_model_io.mjs";
import { expectedHydratedGroupId, inspectHydratedInput } from "./lib/procurement_release_input.mjs";
import { readKeywordSearchIndexFromShards } from "../site/keyword_search_index_shards.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
}

function readTarget(relativeOrAbsolute, fallbackRelative) {
  const raw = relativeOrAbsolute || fallbackRelative;
  const path = isAbsolute(raw) ? raw : resolve(ROOT, raw);
  return {
    path,
    value: path === resolve(ROOT, READ_MODEL_PATH)
      ? readSharedProcurementReadModel(path)
      : path === resolve(ROOT, KEYWORD_INDEX_PATH)
        ? readKeywordSearchIndexFromShards(path)
      : JSON.parse(readFileSync(path, "utf8")),
  };
}

const skipSource = process.argv.includes("--skip-source-fingerprint");
const sourceRoot = resolve(argValue("--source-dir") || ROOT);
const readModel = readTarget(argValue("--read-model"), READ_MODEL_PATH);
const keywordIndex = readTarget(argValue("--keyword-index"), KEYWORD_INDEX_PATH);
const hydration = inspectHydratedInput(sourceRoot);
const modelManifest = JSON.parse(readFileSync(readModel.path, "utf8"));
let sourceEvidence = {};
if (skipSource) {
  sourceEvidence = {};
} else if (hydration.state === "stale" || hydration.state === "invalid") {
  const groupId = hydration.receipt?.group_id || null;
  sourceEvidence = {
    hydratedGroup: { groupId, expectedGroupId: expectedHydratedGroupId(groupId) },
    hydrationDigest: {
      expected: hydration.receipt?.input_digest || null,
      actual: hydration.actualDigest || null,
    },
    sourceCohort: modelManifest.source_cohort || null,
  };
} else if (hydration.state === "hydrated") {
  const groupId = hydration.receipt.group_id;
  sourceEvidence = {
    hydratedGroup: { groupId, expectedGroupId: expectedHydratedGroupId(groupId) },
    hydrationDigest: { expected: hydration.receipt.input_digest, actual: hydration.actualDigest },
    sourceCohort: modelManifest.source_cohort || null,
  };
} else {
  const spinePath = resolve(sourceRoot, argValue("--spine") || SPINE_SOURCE_PATH);
  const awardsPath = resolve(sourceRoot, argValue("--awards") || AWARDS_SOURCE_PATH);
  const mtaPath = resolve(sourceRoot, argValue("--mta") || MTA_SOURCE_PATH);
  sourceEvidence = {
    spineBytes: readFileSync(spinePath),
    awardsBytes: readFileSync(awardsPath),
    mtaBytes: existsSync(mtaPath) ? readFileSync(mtaPath) : null,
    sourceCohort: modelManifest.source_cohort || null,
  };
}
const result = checkProcurementIndexCoherence({
  readModel: readModel.value,
  keywordIndex: keywordIndex.value,
  ...sourceEvidence,
});

if (!result.ok) {
  console.error(formatCoherenceFindings(result.findings));
  process.exitCode = 1;
} else {
  console.log(
    `procurement index coherence ok (${result.advertised_count} advertised, ${result.served_count} served)`,
  );
}
