// Pure cache reader for cached NYS Authorities Budget Office procurement report rows.
// This helper never fetches; it reads the checkpoint and per-authority JSON files
// produced by an external collection run.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const ABO_STAGE_DIR = path.resolve(REPO_ROOT, "warehouse/raw/abo-awards-residual/latest");

const BASE_FIELDS = Object.freeze([
  "authority_name", "vendor_name", "procurement_description", "procurements",
  "award_date", "contract_amount", "fiscal_year_end_date", "award_process", "type_of_procurement",
]);
// Only the state-authority report prints these columns; asking the other two for them is an error.
const STATE_ONLY_FIELDS = Object.freeze([
  "transaction_number", "number_of_bids_or_proposals_received", "vendor_is_a_mwbe",
]);

export function aboSourceFields(dataset) {
  return dataset === "ehig-g5x3" ? [...BASE_FIELDS, ...STATE_ONLY_FIELDS] : [...BASE_FIELDS];
}

export function sourceSlug(dataset, authority) {
  return `${dataset}-${String(authority).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
}

async function readCachedJson(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

export async function readCachedRegistrySources({ stageDir = ABO_STAGE_DIR, checkpoint: checkpointPath, sources: expectedSources = [] } = {}) {
  const checkpoint = await readCachedJson(checkpointPath || path.resolve(stageDir, "checkpoint.json"));
  if (!checkpoint?.sources) throw new Error("no collector checkpoint; run ABO registry-sources collection first");
  const sources = [];
  for (const source of expectedSources) {
    const slug = sourceSlug(source.dataset, source.authority);
    const entry = checkpoint.sources[slug];
    if (!entry?.complete || !entry.retrieved_at || entry.undated_rows !== true
        || entry.fields !== aboSourceFields(source.dataset).join(",")) {
      throw new Error(`collector cache is not complete for ${source.dataset} ${source.authority}`);
    }
    const rows = await readCachedJson(path.resolve(stageDir, "source-cache", `${slug}.json`));
    if (!Array.isArray(rows) || rows.length !== entry.rows) {
      throw new Error(`collector cache does not match its checkpoint for ${source.dataset} ${source.authority}`);
    }
    sources.push({ dataset: source.dataset, authority: source.authority, retrieved_at: entry.retrieved_at, rows });
  }
  return sources;
}
