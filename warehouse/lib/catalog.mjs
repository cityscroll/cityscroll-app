/**
 * Warehouse catalog seam (WH-01).
 * Resolves paths and dataset registry for local/ops SQL — not an edge Worker path.
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const WAREHOUSE_DIR = resolve(HERE, "..");
export const REPO_ROOT = resolve(WAREHOUSE_DIR, "..");
export const DATASETS_PATH = join(WAREHOUSE_DIR, "datasets.v0.json");

export function warehouseRoot() {
  const env = (process.env.CITYSCROLL_WAREHOUSE_ROOT || "").trim();
  if (env) return resolve(env);
  return WAREHOUSE_DIR;
}

// The warehouse acquisition scripts (ingest.py and the modules it imports) are
// not kept in this repository. A host that runs a refresh names the directory
// holding them in CITYSCROLL_WAREHOUSE_SCRIPTS_DIR; they are told this
// checkout's warehouse directory, so they read its dataset registry, fixtures
// and proof receipts.
export function warehouseScriptPath(name, env = process.env) {
  const dir = (env.CITYSCROLL_WAREHOUSE_SCRIPTS_DIR || "").trim();
  return join(dir ? resolve(dir) : join(WAREHOUSE_DIR, "scripts"), name);
}

export function warehouseScriptEnv(env = process.env) {
  return { ...env, CITYSCROLL_WAREHOUSE_DIR: WAREHOUSE_DIR };
}

export function duckdbPath() {
  return join(warehouseRoot(), "duckdb", "cityscroll.duckdb");
}

export function loadRegistry() {
  return JSON.parse(readFileSync(DATASETS_PATH, "utf8"));
}

export function listDatasets() {
  const reg = loadRegistry();
  return Object.values(reg.datasets || {});
}

export function getDataset(id) {
  const reg = loadRegistry();
  const ds = reg.datasets?.[id];
  if (!ds) {
    const known = Object.keys(reg.datasets || {}).join(", ");
    throw new Error(`Unknown dataset ${id}. Known: ${known}`);
  }
  return ds;
}

export function catalogExists() {
  return existsSync(duckdbPath());
}
