#!/usr/bin/env node
// Map a public procurement group descriptor to freshness vintages for members
// Git no longer publishes. When nothing is retired, this writes {} and does
// not fetch. A fetch that fails writes {} so the freshness gate keeps the
// tracked file's vintage instead of inventing one.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

export async function collectServedVintages({ r2Registry, origin = DEFAULT_ORIGIN, fetchImpl }) {
  if (retiredMemberPolicies(r2Registry).size === 0) return { fetched: false, overrides: {} };
  try {
    const headUrl = new URL("/data/releases/procurement/head.json", origin).href;
    const head = await readJsonUrl(headUrl, fetchImpl);
    const descriptorPath = typeof head?.descriptor_path === "string" && head.descriptor_path.startsWith("/")
      ? head.descriptor_path
      : `/data/releases/procurement/${head?.group_id}/descriptor.json`;
    const view = await readJsonUrl(new URL(descriptorPath, origin).href, fetchImpl);
    return { fetched: true, overrides: servedVintageOverrides(view, r2Registry) };
  } catch {
    return { fetched: false, overrides: {} };
  }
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
  const collected = await collectServedVintages({
    r2Registry,
    origin: option(argv, "--origin") || DEFAULT_ORIGIN,
    fetchImpl: globalThis.fetch,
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
