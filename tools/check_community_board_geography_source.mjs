#!/usr/bin/env node
// Ask NYC Open Data whether the two boundary datasets behind the
// community-board geography lookup have changed since the reviewed release this
// checkout holds, and leave the dated answer for the publisher.
//
// The boundaries change a few times a year, so the lookup keeps its build date
// for months. The answer is a separate file, bound to the lookup by digest: the
// lookup's own bytes do not change, and an answer about other bytes is no
// answer. A failed read exits non-zero and writes nothing.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SOURCE_CHECK_PATH = ".artifacts/source-checks/community-board-geography.json";
const LOOKUP = "site/data/community_board_geography_lookup.json";
const BOUNDARIES = "site/data/district_boundaries.json";
const TIMEOUT_MS = 30_000;

async function publishedAt(datasetId, fetchImpl) {
  const response = await fetchImpl(`https://data.cityofnewyork.us/api/views/${datasetId}.json`, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${datasetId} metadata HTTP ${response.status}`);
  const seconds = Number((await response.json()).rowsUpdatedAt);
  if (!(seconds > 0)) throw new Error(`${datasetId} metadata carries no update time`);
  return new Date(seconds * 1000).toISOString();
}

export async function checkBoardGeographySource({ root = ROOT, fetchImpl = fetch, now = () => new Date() } = {}) {
  const lookup = readFileSync(path.join(root, LOOKUP));
  const boundaries = JSON.parse(readFileSync(path.join(root, BOUNDARIES), "utf8"));
  if (JSON.parse(lookup).boundary_vintage !== boundaries.boundary_vintage) {
    throw new Error("the lookup and the reviewed boundaries differ in boundary vintage");
  }
  const { community_district: community, council_district: council } = boundaries.sources;
  const sources = [];
  for (const source of [community, council]) {
    sources.push({
      dataset_id: source.dataset_id,
      reviewed_at: source.source_updated_at,
      published_at: await publishedAt(source.dataset_id, fetchImpl),
    });
  }
  const check = {
    schema: "cityscroll.source_check.v1",
    dataset_id: "community-board-geography",
    status: sources.every((row) => row.published_at === row.reviewed_at) ? "unchanged" : "changed",
    checked_at: now().toISOString(),
    document_sha256: createHash("sha256").update(lookup).digest("hex"),
    sources,
  };
  const out = path.join(root, SOURCE_CHECK_PATH);
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(check, null, 2)}\n`);
  return check;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await checkBoardGeographySource()));
}
