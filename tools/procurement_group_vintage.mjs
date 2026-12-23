#!/usr/bin/env node
// Map a public procurement group descriptor to freshness vintages for members
// Git no longer publishes, and read the served vintage of each catalog artifact
// production serves from the data store. When there is nothing to read, this
// writes {} and does not fetch. A fetch that fails writes {} so the freshness
// gate keeps the tracked file's vintage instead of inventing one.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SERVED_PATH_TARGETS } from "../worker/src/lib/data_plane_production_head.mjs";
import { populationSize, vintageFrom } from "./first_class_refresh.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_ORIGIN = "https://api.cityscroll.org";
const DEFAULT_REGISTRY = "ops/first-class-refresh/r2-data-plane-datasets.json";

function retiredMemberPolicies(r2Registry) {
  const retired = new Set(
    (r2Registry?.datasets || []).filter((entry) => entry?.git_commit === false).map((entry) => entry.dataset_id),
  );
  const policies = new Map();
  for (const group of Object.values(r2Registry?.release_groups || {})) {
    for (const member of group?.members || []) {
      if (retired.has(member?.dataset_id) && member?.source_policy_id) {
        policies.set(member.dataset_id, member.source_policy_id);
      }
    }
  }
  return policies;
}

function servedReleaseTargets(r2Registry, sourceContracts) {
  const datasetByPath = new Map((r2Registry?.datasets || [])
    .filter((entry) => entry.git_commit === false)
    .flatMap((entry) => (entry.paths || []).map((path) => [path, entry.dataset_id])));
  return (sourceContracts?.first_class_artifacts || [])
    .filter((artifact) => artifact.freshness_source === "served_release"
      && datasetByPath.has(artifact.public_artifact_path))
    .map((artifact) => ({
      id: artifact.id,
      datasetId: datasetByPath.get(artifact.public_artifact_path),
      path: artifact.public_artifact_path.replace(/^site\//, "/"),
      vintageFields: artifact.vintage_fields,
      populationFields: artifact.population_fields,
    }));
}

// The catalog dataset that still commits to Git and publishes this path, if any.
function committedDatasetId(r2Registry, path) {
  const entry = (r2Registry?.datasets || [])
    .find((dataset) => dataset.git_commit !== false && (dataset.paths || []).includes(path));
  return entry ? entry.dataset_id : null;
}

// A catalog dataset that still commits to Git is published to the data store as
// well, and production serves that release. Its report line takes the served
// vintage when the served file verifies, and keeps the checkout copy otherwise.
function committedServedTargets(r2Registry, sourceContracts) {
  const targets = [];
  for (const artifact of sourceContracts?.first_class_artifacts || []) {
    const path = artifact.public_artifact_path;
    if (artifact.freshness_source === "served_release" || typeof path !== "string") continue;
    const datasetId = committedDatasetId(r2Registry, path);
    if (!datasetId) continue;
    targets.push({
      id: artifact.id,
      datasetId,
      path: path.startsWith("site/") ? path.slice("site".length) : path,
      vintageFields: artifact.vintage_fields,
      populationFields: artifact.population_fields,
    });
  }
  return targets;
}

export function servedVintageOverrides(view, r2Registry) {
  const policies = retiredMemberPolicies(r2Registry);
  const overrides = {};
  for (const member of view?.members || []) {
    const policyId = policies.get(member?.dataset_id);
    if (!policyId) continue;
    const observed = member?.observed_at;
    if (typeof observed !== "string" || Number.isNaN(Date.parse(observed))) continue;
    overrides[policyId] = observed;
  }
  return overrides;
}

async function readJsonUrl(url, fetchImpl) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(20_000) });
  if (!response?.ok) throw new Error(`procurement group vintage read failed (${response?.status ?? "no-status"})`);
  return response.json();
}

// A dataset served on its own carries `r2` and its dataset id. A member of a
// promoted release group (for example Checkbook payments) is served by the
// Worker from the group head, so it carries `r2-group-head` and the member id
// the Worker maps its path to. Both identities are exact; nothing else counts.
function servedReleaseMatches(target, plane, release) {
  if (typeof release !== "string") return false;
  if (plane === "r2") return release.startsWith(`${target.datasetId}@`);
  if (plane === "r2-group-head") {
    const member = SERVED_PATH_TARGETS[target.path.replace(/^\//, "")]?.datasetId;
    return Boolean(member) && release.startsWith(`${member}@`);
  }
  return false;
}

// The served file's vintage, accepted only when the response names this
// dataset's release and its bytes match the digest the data plane published.
async function readServedArtifact(target, origin, fetchImpl) {
  try {
    const response = await fetchImpl(new URL(target.path, origin).href, {
      signal: AbortSignal.timeout(20_000),
      cache: "no-store",
      redirect: "error",
    });
    const release = response.headers.get("x-cityscroll-data-release");
    if (!response.ok || !servedReleaseMatches(target, response.headers.get("x-cityscroll-data-plane"), release)) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    const digest = createHash("sha256").update(bytes).digest("hex");
    // HTTP compression may weaken the ETag in transit while JSON decoding
    // returns the original bytes. The digest itself must still match.
    const etag = response.headers.get("etag")?.replace(/^W\//, "");
    if (etag !== `"${digest}"`) return null;
    const payload = JSON.parse(bytes.toString("utf8"));
    const vintage = vintageFrom(payload, target.vintageFields);
    if (!vintage) return null;
    return { vintage, population: populationSize(payload, target.populationFields), release, sha256: digest };
  } catch {
    return null;
  }
}

export async function collectServedVintages({ r2Registry, sourceContracts = null, origin = DEFAULT_ORIGIN, fetchImpl, servedOnly = false }) {
  const overrides = {};
  let fetched = false;
  if (!servedOnly && retiredMemberPolicies(r2Registry).size > 0) {
    try {
      const headUrl = new URL("/data/releases/procurement/head.json", origin).href;
      const head = await readJsonUrl(headUrl, fetchImpl);
      const descriptorPath = typeof head?.descriptor_path === "string" && head.descriptor_path.startsWith("/")
        ? head.descriptor_path
        : `/data/releases/procurement/${head?.group_id}/descriptor.json`;
      const view = await readJsonUrl(new URL(descriptorPath, origin).href, fetchImpl);
      Object.assign(overrides, servedVintageOverrides(view, r2Registry));
      fetched = true;
    } catch {
      // Group vintage omitted. Members keep the tracked vintage.
    }
  }
  const served = [];
  for (const target of servedReleaseTargets(r2Registry, sourceContracts)) {
    // A missing entry omits the artifact. A served-release gate fails closed without a vintage.
    const read = await readServedArtifact(target, origin, fetchImpl);
    if (read?.population != null) served.push([target.id, read]);
  }
  for (const target of servedOnly ? [] : committedServedTargets(r2Registry, sourceContracts)) {
    const read = await readServedArtifact(target, origin, fetchImpl);
    if (read) served.push([target.id, read.vintage]);
  }
  Object.assign(overrides, Object.fromEntries(served));
  if (served.length) fetched = true;
  return { fetched, overrides };
}

function option(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : null;
}

function writeOverrides(outPath, overrides) {
  // determinism-lint: allow write --write emits the served-vintage map the freshness report reads
  mkdirSync(dirname(outPath), { recursive: true });
  // determinism-lint: allow write --write emits the served-vintage map the freshness report reads
  writeFileSync(outPath, `${JSON.stringify(overrides, null, 2)}\n`);
}

async function main(argv = process.argv.slice(2)) {
  const outArg = option(argv, "--write");
  if (!outArg) {
    console.error("usage: node tools/procurement_group_vintage.mjs --write <json> [--origin <url>] [--registry <json>]");
    process.exitCode = 1;
    return;
  }
  const registryPath = resolve(ROOT, option(argv, "--registry") || DEFAULT_REGISTRY);
  if (!existsSync(registryPath)) throw new Error(`missing registry ${registryPath}`);
  const r2Registry = JSON.parse(readFileSync(registryPath, "utf8"));
  const contractsPath = resolve(ROOT, "site/data/source_contracts.json");
  const sourceContracts = existsSync(contractsPath) ? JSON.parse(readFileSync(contractsPath, "utf8")) : null;
  const collected = await collectServedVintages({
    r2Registry,
    sourceContracts,
    origin: option(argv, "--origin") || DEFAULT_ORIGIN,
    fetchImpl: globalThis.fetch,
    servedOnly: argv.includes("--served-only"),
  });
  writeOverrides(resolve(ROOT, outArg), collected.overrides);
  const count = Object.keys(collected.overrides).length;
  console.log(`procurement served vintages: ${count}${collected.fetched ? "" : " (tracked vintage)"}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(error?.stack || error);
    process.exitCode = 1;
  });
}
