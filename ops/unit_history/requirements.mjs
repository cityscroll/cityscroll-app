import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  MissingHistoricalObjectError,
  gitHistory,
  historicalPathEntry,
  historicalTreeBlobs,
  localObjectIds,
} from "./git_history.mjs";
import {
  assignSiteNodeShards,
  listSiteNodeTestFiles,
  loadSiteNodeShardWeights,
} from "../../tools/site_node_shards.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const REQUIREMENTS_RELATIVE = "ops/unit_history/requirements.json";
const WATERMARK_RELATIVE = "architecture/generated/watermark.json";
const WATERMARK_DIRECTORY_RELATIVE = "architecture/watermark.d";
const CUTOVER_SHARD_DIRECTORY = "docs/repository-governance/cutover.d";
const CUTOVER_MIGRATION_KEYS = ["shadow-planning", "root-router", "private-evidence", "retained-in-place"];
const CLASSIFICATION_RELATIVE = "docs/repository-governance/classification.v1.json";
const ALLOWLIST_RELATIVE = ".github/legacy-name-allowlist.txt";

function stderrOf(error) {
  const value = error?.stderr ?? error?.message ?? "";
  const text = Buffer.isBuffer(value) ? value.toString("utf8") : String(value ?? "");
  return text.trim().slice(0, 300);
}

export function loadHistoryRequirements(root = ROOT) {
  const document = JSON.parse(readFileSync(join(root, REQUIREMENTS_RELATIVE), "utf8"));
  if (document?.schema !== "cityscroll.unit_history_requirements.v1") {
    throw new Error(`unexpected unit history requirements schema: ${document?.schema ?? "missing"}`);
  }
  if (!Array.isArray(document.entries) || document.entries.length === 0) {
    throw new Error("unit history requirements must list entries");
  }
  const ids = new Set();
  for (const entry of document.entries) {
    if (!entry.id || ids.has(entry.id)) throw new Error(`invalid or duplicate history requirement entry id: ${entry.id ?? "missing"}`);
    ids.add(entry.id);
    if (!Array.isArray(entry.tests) || entry.tests.length === 0) {
      throw new Error(`${entry.id}: must name at least one test`);
    }
    if (!Array.isArray(entry.requirements) || entry.requirements.length === 0) {
      throw new Error(`${entry.id}: must name at least one history requirement`);
    }
  }
  return document;
}

function shardTestFiles(root, shard, shardCount) {
  const shards = assignSiteNodeShards(listSiteNodeTestFiles(root), loadSiteNodeShardWeights(), shardCount);
  return new Set(shards[shard - 1]?.files);
}

function selectEntries(root, document, { family, shard, shardCount }) {
  const tests = shardTestFiles(root, shard, shardCount);
  return document.entries.filter((entry) => {
    if (family === "site-node" && entry.tests.some((test) => tests.has(test))) return true;
    if (Array.isArray(entry.gateFamilies) && entry.gateFamilies.includes(family)) return true;
    if (Array.isArray(entry.gateShards?.[family]) && entry.gateShards[family].includes(shard)) return true;
    return false;
  });
}

function resolveRevision(root, revision) {
  try {
    return gitHistory(root, ["rev-parse", "--verify", `${revision}^{commit}`], { encoding: "utf8" }).trim();
  } catch (error) {
    throw new MissingHistoricalObjectError(
      revision,
      "<commit>",
      `cannot resolve revision: ${stderrOf(error)}`,
    );
  }
}

function tryMergeBase(root, revision) {
  try {
    const out = gitHistory(root, ["merge-base", "HEAD", revision], { encoding: "utf8" }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function baseCandidates(root, requirement, env) {
  const candidates = [];
  for (const name of requirement.explicitEnv ?? []) {
    if (env[name]?.trim()) candidates.push(env[name].trim());
  }
  candidates.push(...(requirement.defaultRefs ?? []));
  if (requirement.baseRefEnv && env[requirement.baseRefEnv]?.trim()) {
    const base = env[requirement.baseRefEnv].trim();
    candidates.push(`origin/${base}`, base);
  }
  return candidates;
}

function compareBaseCommits(root, requirement, env) {
  const candidates = baseCandidates(root, requirement, env);
  if (requirement.selection === "all") {
    const bases = [];
    for (const ref of candidates) {
      const mergeBase = tryMergeBase(root, ref);
      if (mergeBase && !bases.includes(mergeBase)) bases.push(mergeBase);
    }
    if (bases.length) return bases;
    for (const fallback of ["HEAD^", "HEAD"]) {
      try {
        const resolved = gitHistory(root, ["rev-parse", "--verify", `${fallback}^{commit}`], { encoding: "utf8" }).trim();
        if (!bases.includes(resolved)) bases.push(resolved);
        break;
      } catch {
        // Try the next fallback.
      }
    }
    return bases;
  }
  if (requirement.selection === "first") {
    for (const ref of candidates) {
      const mergeBase = tryMergeBase(root, ref);
      if (mergeBase) return [mergeBase];
    }
    for (const fallback of ["HEAD^", "HEAD"]) {
      try {
        return [gitHistory(root, ["rev-parse", "--verify", `${fallback}^{commit}`], { encoding: "utf8" }).trim()];
      } catch {
        // Try the next fallback.
      }
    }
    return [];
  }

  let best = null;
  for (const ref of candidates) {
    const mergeBase = tryMergeBase(root, ref);
    if (!mergeBase) continue;
    if (!best) {
      best = mergeBase;
      continue;
    }
    if (mergeBase === best) continue;
    try {
      gitHistory(root, ["merge-base", "--is-ancestor", best, mergeBase], { encoding: "utf8" });
      best = mergeBase;
    } catch {
      // Keep the prior merge-base.
    }
  }
  if (best) return [best];
  for (const fallback of ["HEAD^", "HEAD"]) {
    try {
      return [gitHistory(root, ["rev-parse", "--verify", `${fallback}^{commit}`], { encoding: "utf8" }).trim()];
    } catch {
      // Try the next fallback.
    }
  }
  return [];
}

function pushObject(objects, seen, { oid, revision, path }) {
  if (!/^[0-9a-f]{40}$/.test(oid)) throw new Error(`invalid git object id ${oid} for ${revision}:${path}`);
  const key = `${oid}\0${revision}\0${path}`;
  if (seen.has(key)) return;
  seen.add(key);
  objects.push({ oid, revision, path });
}

function treeMap(root, revision) {
  const map = new Map();
  for (const entry of historicalTreeBlobs(root, revision)) map.set(entry.path, entry);
  return map;
}

function expandCommitPaths(root, requirement, objects, seen) {
  const commit = resolveRevision(root, requirement.revision ?? requirement.commit);
  for (const path of requirement.paths ?? []) {
    const entry = historicalPathEntry(root, commit, path);
    if (entry?.type === "blob") pushObject(objects, seen, { oid: entry.oid, revision: commit, path });
    else if (requirement.path) {
      throw new MissingHistoricalObjectError(commit, path, "path is absent from the pinned tree");
    }
  }
}

function expandCommitPath(root, requirement, objects, seen) {
  const commit = resolveRevision(root, requirement.revision);
  const entry = historicalPathEntry(root, commit, requirement.path);
  if (!entry) {
    throw new MissingHistoricalObjectError(requirement.revision, requirement.path, `path is absent from commit ${commit}`);
  }
  if (entry.type !== "blob") {
    throw new MissingHistoricalObjectError(requirement.revision, requirement.path, "path is not a blob");
  }
  pushObject(objects, seen, { oid: entry.oid, revision: commit, path: requirement.path });
}

function expandBlob(requirement, objects, seen) {
  pushObject(objects, seen, {
    oid: requirement.oid,
    revision: requirement.revision,
    path: requirement.path,
  });
}

function expandRevisionTreeBlobs(root, requirement, objects, seen) {
  const commit = resolveRevision(root, requirement.revision);
  const prefix = requirement.pathPrefix ?? "";
  const suffix = requirement.pathSuffix ?? "";
  for (const entry of historicalTreeBlobs(root, commit)) {
    if (!entry.path.startsWith(prefix) || !entry.path.endsWith(suffix)) continue;
    pushObject(objects, seen, { oid: entry.oid, revision: commit, path: entry.path });
  }
}

function expandComparisonBaseDiff(root, requirement, env, objects, seen) {
  for (const base of compareBaseCommits(root, requirement, env)) {
    const paths = gitHistory(root, [
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      base,
      "--",
      ...(requirement.pathspecs ?? []),
    ], { encoding: "utf8" }).split("\0").filter(Boolean);
    if (!paths.length) continue;
    const blobs = treeMap(root, base);
    for (const path of paths) {
      const entry = blobs.get(path);
      if (entry) pushObject(objects, seen, { oid: entry.oid, revision: base, path });
    }
  }
}

function expandWatermarkHistory(root, objects, seen) {
  const commits = gitHistory(root, [
    "log",
    "--pretty=%H",
    "--",
    WATERMARK_RELATIVE,
    WATERMARK_DIRECTORY_RELATIVE,
  ], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
  for (const commit of commits) {
    const watermarkEntries = historicalTreeBlobs(root, commit, { pathspecs: [WATERMARK_RELATIVE] });
    if (watermarkEntries.length) {
      for (const entry of watermarkEntries) {
        pushObject(objects, seen, { oid: entry.oid, revision: commit, path: entry.path });
      }
      continue;
    }
    const shardEntries = historicalTreeBlobs(root, commit, { pathspecs: [WATERMARK_DIRECTORY_RELATIVE] })
      .filter((entry) => entry.path.endsWith(".json"));
    for (const entry of shardEntries) {
      pushObject(objects, seen, { oid: entry.oid, revision: commit, path: entry.path });
    }
  }
}

function readCutoverMigrations(root) {
  const migrations = [];
  for (const key of CUTOVER_MIGRATION_KEYS) {
    const path = join(root, CUTOVER_SHARD_DIRECTORY, `${key}.json`);
    const document = JSON.parse(readFileSync(path, "utf8"));
    const commit = document?.value?.migration_commit;
    if (!/^[0-9a-f]{40}$/.test(commit ?? "")) {
      throw new Error(`${CUTOVER_SHARD_DIRECTORY}/${key}.json: missing migration_commit`);
    }
    migrations.push({ key, commit, measurements: document.value.measurements ?? [] });
  }
  return migrations;
}

function expandGovernanceCutover(root, objects, seen) {
  const classification = JSON.parse(readFileSync(join(root, CLASSIFICATION_RELATIVE), "utf8"));
  const migrations = readCutoverMigrations(root);
  const scannedPaths = new Set(
    classification.entries
      .map((entry) => entry.path)
      .filter((path) => !path.includes("*") && /\.(?:md|json|ya?ml)$/i.test(path)),
  );
  for (const migration of migrations) {
    for (const measurement of migration.measurements) {
      if (measurement.path && measurement.path !== "*" && !measurement.path.includes("*")) scannedPaths.add(measurement.path);
    }
  }
  for (const migration of migrations) {
    const commit = resolveRevision(root, migration.commit);
    const parent = resolveRevision(root, `${migration.commit}^`);
    for (const ref of [parent, commit]) {
      const blobs = treeMap(root, ref);
      for (const path of scannedPaths) {
        const entry = blobs.get(path);
        if (entry) pushObject(objects, seen, { oid: entry.oid, revision: ref, path });
      }
      if (migration.key === "private-evidence") {
        for (const entry of blobs.values()) {
          if (!/\.(?:md|json|html)$/i.test(entry.path)) continue;
          if (entry.path.startsWith("test/")) continue;
          pushObject(objects, seen, { oid: entry.oid, revision: ref, path: entry.path });
        }
      }
    }
  }
}

function allowlistRecordPaths(text) {
  const paths = new Set();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const field = line.split("\t")[0];
    let path = field;
    if (path.startsWith("future:")) path = path.slice("future:".length);
    if (path.startsWith("path64:")) {
      try {
        path = Buffer.from(path.slice("path64:".length), "base64").toString("utf8");
      } catch {
        continue;
      }
    }
    if (path) paths.add(path);
  }
  return [...paths].sort();
}

function expandStaleNameAllowlist(root, requirement, env, objects, seen) {
  const bases = new Set();
  for (const name of requirement.env ?? []) {
    if (!env[name]?.trim()) continue;
    const base = tryMergeBase(root, env[name].trim());
    if (base) bases.add(base);
  }
  for (const ref of requirement.refs ?? []) {
    const base = tryMergeBase(root, ref);
    if (base) bases.add(base);
  }
  if (!bases.size) return;

  const allowlistPath = join(root, ALLOWLIST_RELATIVE);
  if (!existsSync(allowlistPath)) return;
  const currentPaths = allowlistRecordPaths(readFileSync(allowlistPath, "utf8"));
  const headEntry = historicalPathEntry(root, "HEAD", ALLOWLIST_RELATIVE);
  for (const base of bases) {
    const baseEntry = historicalPathEntry(root, base, ALLOWLIST_RELATIVE);
    if (baseEntry?.type === "blob") {
      pushObject(objects, seen, { oid: baseEntry.oid, revision: base, path: ALLOWLIST_RELATIVE });
    }
    if (baseEntry && headEntry && baseEntry.oid === headEntry.oid) continue;
    for (const path of currentPaths) {
      const entry = historicalPathEntry(root, base, path);
      if (entry?.type === "blob") pushObject(objects, seen, { oid: entry.oid, revision: base, path });
    }
  }
}

function expandRequirement(root, entryId, requirement, context, objects, seen, activeEntries) {
  if (requirement.kind === "entry") {
    const target = context.byId.get(requirement.entry);
    if (!target) throw new Error(`${entryId}: references unknown history requirement entry ${requirement.entry}`);
    if (activeEntries.has(target.id)) return;
    activeEntries.add(target.id);
    for (const nested of target.requirements) {
      expandRequirement(root, target.id, nested, context, objects, seen, activeEntries);
    }
    activeEntries.delete(target.id);
    return;
  }
  switch (requirement.kind) {
    case "commit-paths":
      expandCommitPaths(root, requirement, objects, seen);
      return;
    case "commit-path":
      expandCommitPath(root, requirement, objects, seen);
      return;
    case "blob":
      expandBlob(requirement, objects, seen);
      return;
    case "revision-tree-blobs":
      expandRevisionTreeBlobs(root, requirement, objects, seen);
      return;
    case "comparison-base-diff":
      expandComparisonBaseDiff(root, requirement, context.env, objects, seen);
      return;
    case "architecture-watermark-history":
      expandWatermarkHistory(root, objects, seen);
      return;
    case "governance-cutover":
      expandGovernanceCutover(root, objects, seen);
      return;
    case "stale-name-allowlist":
      expandStaleNameAllowlist(root, requirement, context.env, objects, seen);
      return;
    default:
      throw new Error(`${entryId}: unsupported history requirement kind ${requirement.kind}`);
  }
}

export function resolveHistoryRequirements({
  root = ROOT,
  family = "site-node",
  shard = 1,
  shardCount = 1,
  entryId = null,
  env = process.env,
} = {}) {
  const document = loadHistoryRequirements(root);
  const byId = new Map(document.entries.map((entry) => [entry.id, entry]));
  let selected;
  if (entryId) {
    const entry = byId.get(entryId);
    if (!entry) throw new Error(`unknown history requirement entry ${entryId}`);
    selected = [entry];
  } else {
    selected = selectEntries(root, document, { family, shard, shardCount });
  }
  const objects = [];
  const seen = new Set();
  const context = { byId, env };
  for (const entry of selected) {
    const activeEntries = new Set([entry.id]);
    for (const requirement of entry.requirements) {
      expandRequirement(root, entry.id, requirement, context, objects, seen, activeEntries);
    }
  }
  const byOid = new Map();
  for (const object of objects) {
    if (!byOid.has(object.oid)) byOid.set(object.oid, object);
  }
  return {
    family,
    shard,
    shardCount,
    selectedEntries: selected.map((entry) => entry.id),
    objects,
    byOid,
  };
}

function resolveSelectedEntries(root, entries, env) {
  const document = loadHistoryRequirements(root);
  const byId = new Map(document.entries.map((entry) => [entry.id, entry]));
  const objects = [];
  const seen = new Set();
  const context = { byId, env };
  for (const entry of entries) {
    const activeEntries = new Set([entry.id]);
    for (const requirement of entry.requirements) {
      expandRequirement(root, entry.id, requirement, context, objects, seen, activeEntries);
    }
  }
  return {
    selectedEntries: entries.map((entry) => entry.id),
    objects,
    byOid: new Map(objects.map((object) => [object.oid, object])),
  };
}

export function assertHistoryRequirementsForTest(testModuleUrl, { root = ROOT, env = process.env } = {}) {
  const target = String(testModuleUrl).startsWith("file:") ? fileURLToPath(testModuleUrl) : String(testModuleUrl);
  const testPath = relative(root, resolve(root, target)).split("\\").join("/");
  const document = loadHistoryRequirements(root);
  const entries = document.entries.filter((entry) => entry.tests.includes(testPath));
  if (!entries.length) return { entries: [], required: 0 };
  const resolved = resolveSelectedEntries(root, entries, env);
  const uniqueObjects = [...resolved.byOid.values()];
  if (!uniqueObjects.length) return { entries: resolved.selectedEntries, required: 0 };
  const local = localObjectIds(root);
  const missing = uniqueObjects.find((object) => !local.has(object.oid));
  if (missing) {
    throw new MissingHistoricalObjectError(
      missing.revision,
      missing.path,
      `blob ${missing.oid} is not present in this checkout; run node ops/unit_history/prefetch.mjs --family site-node --shard <n> --shard-count <count>`,
    );
  }
  return { entries: resolved.selectedEntries, required: uniqueObjects.length };
}

export function requirementEntry(request) {
  return loadHistoryRequirements(request?.root ?? ROOT).entries.find((entry) => entry.id === request?.entryId) ?? null;
}
