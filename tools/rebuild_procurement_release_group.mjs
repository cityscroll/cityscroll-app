#!/usr/bin/env node
/**
 * Rebuild the procurement release group's members as a producer.
 *
 * A warehouse tree is hydrated first so every reader in it has its inputs,
 * and that hydration leaves a consumer receipt for the active group. This is
 * the step that turns the same tree into the producer of the next group:
 *
 *   1. retire the consumer receipt (a producer derives from nothing hydrated);
 *   2. run the shared refresh graph for the group's artifacts and the fresh
 *      inputs they read, in its verified order: awards, the Checkbook spine,
 *      registered contracts, payments, the award links and the sealed model;
 *   3. prove what that run left: every command succeeded, the spine is a new
 *      population-backed observation, the model seals the spine, awards and
 *      MTA bytes that are on disk and carries the spine's vintage, and the
 *      award links were written by the same run.
 *
 * Nothing is published here. Staging keeps its own freshness, skew, identity
 * and source-cohort checks; this exits non-zero before a stage can be tried
 * when the run did not produce a whole new cohort. A failed run leaves no
 * consumer receipt behind, so no later step can pass the tree off as a group.
 *
 *   node tools/rebuild_procurement_release_group.mjs \
 *     [--source-dir <dir>] [--receipt-out <file>] [--now <iso>]
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { releaseGroupProducerArtifactIds, runRefreshCommands } from "./first_class_refresh.mjs";
import {
  PUBLISHED_ACQUISITION_SOURCES,
  publishedAcquisitionReceipt,
} from "./lib/published_source_acquisition.mjs";
import { resolveGroupDefinition } from "./lib/data_release_group.mjs";
import {
  SPINE_SOURCE_PATH,
  sha256Bytes,
} from "./lib/procurement_index_coherence.mjs";
import {
  GROUP_NAME,
  INPUT_RECEIPT_PATH,
  R2_REGISTRY_PATH,
  assertProcurementSourceCohort,
  inspectHydratedInput,
} from "./lib/procurement_release_input.mjs";

export const PRODUCER_REBUILD_RECEIPT_SCHEMA = "cityscroll.procurement_producer_rebuild_receipt.v1";
export const PRODUCER_REBUILD_RECEIPT_PATH = ".artifacts/procurement-producer-rebuild-receipt.json";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHECKBOOK = "warehouse/scripts/checkbook_contracts.mjs";
const SPINE_INPUT_ID = "procurement-spine-sources";

/**
 * Hand a tree from a consumer to a producer.
 *
 * A consumer hydrates one promoted group and derives from it; the receipt is
 * its proof. A producer rebuilds the group's members from fresh sources and
 * derives from nothing that was hydrated, so the receipt must not survive into
 * its build: left in place it either stops the model builder (the award links
 * no longer match the digest) or, worse, lets it derive from the old group.
 * This is the one place that removes it, and it lives with the producer so
 * no consumer or check-mode path can reach it. Every consumer check is
 * unchanged and still rejects a stale or invalid receipt.
 */
export function retireHydratedInputForProducer(rootDir) {
  const file = path.join(rootDir, INPUT_RECEIPT_PATH);
  if (!existsSync(file)) return { state: "absent", group_id: null, retired: false };
  let inspected;
  try {
    inspected = inspectHydratedInput(rootDir);
  } catch {
    inspected = { state: "invalid", receipt: null };
  }
  // determinism-lint: allow write the producer rebuild retires the consumer receipt it replaces
  rmSync(file);
  return {
    state: inspected.state === "absent" ? "not_hydrated" : inspected.state,
    group_id: inspected.receipt?.group_id ?? null,
    retired: true,
  };
}

function digestIfPresent(file) {
  return existsSync(file) ? sha256Bytes(readFileSync(file)) : null;
}

function readJsonOrNull(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** What the run must have left on disk, as a list of plain findings. */
function inspectProducedCohort({ root, definition, groupArtifacts, refresh, before }) {
  const findings = [];
  const rows = refresh.commands || [];
  for (const row of rows) {
    if (row.status !== "succeeded") {
      findings.push(`${row.command.join(" ")} ${row.status}${row.blocked_by ? ` (blocked by ${row.blocked_by})` : ""}${row.reason ? `: ${row.reason}` : ""}`);
    }
  }
  // The spine may be seeded from a release for Checkbook to update in place.
  // No other input of a new cohort may come from a pinned release.
  for (const row of rows) {
    if (row.kind === "pinned-input" && row.input_id !== SPINE_INPUT_ID) {
      findings.push(`${row.input_id} was read from a pinned release instead of being produced by this run`);
    }
  }
  const succeeded = new Set(rows.filter((row) => row.status === "succeeded" && row.kind !== "pinned-input")
    .map((row) => row.command[1]));
  const required = new Set([CHECKBOOK, ...groupArtifacts.map((artifact) => artifact.builder_command[1])]);
  for (const tool of required) {
    if (!succeeded.has(tool)) findings.push(`${tool} did not run to success in this rebuild`);
  }

  const spineFile = path.join(root, SPINE_SOURCE_PATH);
  const spine = readJsonOrNull(spineFile);
  const checkbook = spine?.sources?.checkbook_contracts;
  if (!spine || !Array.isArray(spine.rows?.checkbook_contracts) || checkbook?.population_backed !== true
    || !checkbook.pulled_at || checkbook.pulled_at !== spine.generated_at) {
    findings.push("the procurement spine is not a population-backed Checkbook observation");
  } else if (before.spine && digestIfPresent(spineFile) === before.spine) {
    findings.push("the procurement spine is unchanged: this run observed nothing new");
  }

  const members = [];
  for (const member of definition.members) {
    const file = path.join(root, member.document);
    const doc = readJsonOrNull(file);
    const digest = digestIfPresent(file);
    members.push({ dataset_id: member.dataset_id, vintage: doc?.[member.vintage_field] ?? null, sha256: digest });
    if (!doc) findings.push(`${member.dataset_id}: ${member.document} is missing or unreadable`);
    else if (before.members[member.dataset_id] && before.members[member.dataset_id] === digest) {
      findings.push(`${member.dataset_id}: ${member.document} is unchanged: it was not rebuilt by this run`);
    }
  }

  let sourceCohort = null;
  try {
    sourceCohort = assertProcurementSourceCohort(root);
    const model = members.find((member) => member.dataset_id === "shared-procurement-read-model");
    if (spine && model && model.vintage !== spine.generated_at) {
      findings.push("the sealed model does not carry the vintage of the spine it was built from");
    }
  } catch (error) {
    findings.push(error.message);
  }
  if (inspectHydratedInput(root).state !== "absent") {
    findings.push("a consumer hydration receipt reappeared during the producer rebuild");
  }
  return { findings, members, sourceCohort };
}

/**
 * Rebuild the group's members in `root` and report whether they are one fresh
 * cohort. `spawn` and `now` are injected by tests; a real run uses neither.
 */
export function rebuildProcurementReleaseGroup({
  root = ROOT,
  // determinism-lint: allow clock producer rebuild receipts record the production run instant; fixtures inject now
  now = new Date().toISOString(),
  spawn = undefined,
  stdio = undefined,
  groupName = GROUP_NAME,
} = {}) {
  const registry = JSON.parse(readFileSync(path.join(root, "site/data/source_contracts.json"), "utf8"));
  const r2Registry = JSON.parse(readFileSync(path.join(root, R2_REGISTRY_PATH), "utf8"));
  const definition = resolveGroupDefinition(r2Registry, groupName);
  const artifactIds = releaseGroupProducerArtifactIds(registry, r2Registry, groupName);
  const policyIds = new Set(definition.members.map((member) => member.source_policy_id));
  const groupArtifacts = registry.first_class_artifacts.filter((artifact) => policyIds.has(artifact.id));

  const consumerHandoff = retireHydratedInputForProducer(root);
  const before = {
    spine: digestIfPresent(path.join(root, SPINE_SOURCE_PATH)),
    members: Object.fromEntries(definition.members
      .map((member) => [member.dataset_id, digestIfPresent(path.join(root, member.document))])),
  };
  const refresh = runRefreshCommands(registry, {
    root,
    now,
    rail: "all",
    artifactIds,
    // The group is the members. What reads them is rebuilt by its own step.
    dependentMaterializers: false,
    ...(spawn ? { spawn } : {}),
    ...(stdio ? { stdio } : {}),
  });
  const { findings, members, sourceCohort } = inspectProducedCohort({ root, definition, groupArtifacts, refresh, before });
  // NYCHA is already acquired as an input to the procurement cohort. Bind its
  // successful observation to the exact bytes for the independent R2 release.
  const nychaId = "nycha-awarded-contracts";
  const nycha = registry.first_class_artifacts.find(({ id }) => id === PUBLISHED_ACQUISITION_SOURCES[nychaId].artifactId);
  const sourceAcquisitions = {};
  if (!findings.length && nycha && refresh.commands.some((row) => row.kind === "acquisition"
    && row.status === "succeeded" && row.source_contract_ids.includes(nychaId))) {
    const file = path.join(root, nycha.public_artifact_path);
    const payload = readJsonOrNull(file);
    const receipt = publishedAcquisitionReceipt(nychaId, payload);
    if (receipt && Date.parse(receipt.observed_at) >= Date.parse(refresh.generated_at)) {
      sourceAcquisitions[nychaId] = { receipt, artifact_sha256: digestIfPresent(file) };
    }
  }
  return {
    schema: PRODUCER_REBUILD_RECEIPT_SCHEMA,
    generated_at: refresh.generated_at,
    group: groupName,
    status: findings.length ? "failed" : "rebuilt",
    consumer_handoff: consumerHandoff,
    artifact_ids: artifactIds,
    members,
    source_cohort: sourceCohort,
    source_acquisitions: sourceAcquisitions,
    findings,
    commands: refresh.commands,
  };
}

function option(argv, name, fallback = null) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : fallback;
}

export function main(argv = process.argv.slice(2)) {
  const root = path.resolve(option(argv, "--source-dir", ROOT));
  const output = path.resolve(root, option(argv, "--receipt-out", PRODUCER_REBUILD_RECEIPT_PATH));
  // A receipt from an earlier run must not outlive a run that dies early.
  // determinism-lint: allow write the producer rebuild replaces its own receipt
  rmSync(output, { force: true });
  const now = option(argv, "--now");
  const receipt = rebuildProcurementReleaseGroup({ root, ...(now ? { now } : {}) });
  // determinism-lint: allow write the producer rebuild writes its own receipt
  mkdirSync(path.dirname(output), { recursive: true });
  // determinism-lint: allow write the producer rebuild writes its own receipt
  writeFileSync(output, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(`wrote ${path.relative(root, output)} status=${receipt.status}`);
  if (receipt.status !== "rebuilt") {
    for (const finding of receipt.findings) console.error(`procurement producer rebuild: ${finding}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    main();
  } catch (error) {
    console.error(error?.stack || error);
    process.exitCode = 1;
  }
}
