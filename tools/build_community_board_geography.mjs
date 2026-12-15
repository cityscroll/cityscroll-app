#!/usr/bin/env node

import { readFile, writeFile } from "node:fs/promises";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildCommunityBoardGeography,
  COMMUNITY_BOARD_GEOGRAPHY_VINTAGE,
} from "../site/community_board_geography.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUTS = [
  path.join(ROOT, "site/data/community_board_geography_lookup.json"),
];
const RECEIPT = path.join(
  ROOT,
  "site/data/community_board_geography/verification_receipts/overlay_2026-12-15.json",
);
const OBSERVED_AT = "2026-12-15T04:53:48.612Z";

function buildOverlay(root = ROOT) {
  const json = (relative) => JSON.parse(readFileSync(path.join(root, relative), "utf8"));
  const sourceRegistry = json("site/data/non_council_outcome_sources/source_registry.json");
  const boundaries = json("site/data/district_boundaries.json");
  if (boundaries.boundary_vintage !== COMMUNITY_BOARD_GEOGRAPHY_VINTAGE) {
    throw new Error("district boundaries do not match the reviewed board geography vintage");
  }
  return buildCommunityBoardGeography({ sourceRegistry, boundaries, observedAt: OBSERVED_AT });
}

// A pinned release can predate the reviewed boundary advance. Rebuild older
// lookups in memory for standalone consumers without mutating the restored file.
export function reviewedBoardGeographyBytes(bytes, root = ROOT) {
  const vintage = JSON.parse(bytes).boundary_vintage;
  if (vintage === COMMUNITY_BOARD_GEOGRAPHY_VINTAGE) return bytes;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(vintage) || vintage > COMMUNITY_BOARD_GEOGRAPHY_VINTAGE) {
    throw new Error("unexpected community-board geography vintage");
  }
  return Buffer.from(`${JSON.stringify(buildOverlay(root), null, 2)}\n`);
}

async function main() {
  const doc = buildOverlay();
  const serialized = `${JSON.stringify(doc, null, 2)}\n`;
  if (process.argv.includes("--check")) {
    for (const output of OUTPUTS) {
      const existing = await readFile(output, "utf8");
      if (existing !== serialized) throw new Error(`stale community-board geography: ${output}`);
    }
    const receipt = await readFile(RECEIPT, "utf8");
    const expectedReceipt = `${JSON.stringify({
      schema: doc.schema,
      generated_at: doc.generated_at,
      boundary_vintage: doc.boundary_vintage,
      inventory: doc.inventory,
      gate: doc.gate,
      receipt: doc.receipt,
    }, null, 2)}\n`;
    if (receipt !== expectedReceipt) throw new Error("stale community-board geography receipt");
    console.log(`community-board geography ok pairs=${doc.gate.observed_pair_count} publication=${doc.gate.publication_status}`);
    return;
  }
  for (const output of OUTPUTS) {
    mkdirSync(path.dirname(output), { recursive: true });
    await writeFile(output, serialized);
  }
  const receipt = {
    schema: doc.schema,
    generated_at: doc.generated_at,
    boundary_vintage: doc.boundary_vintage,
    inventory: doc.inventory,
    gate: doc.gate,
    receipt: doc.receipt,
  };
  mkdirSync(path.dirname(RECEIPT), { recursive: true });
  await writeFile(RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(JSON.stringify({
    outputs: OUTPUTS.map((output) => path.relative(ROOT, output)),
    receipt: path.relative(ROOT, RECEIPT),
    pair_count: doc.gate.observed_pair_count,
    average_per_community_district: doc.receipt.average_council_districts_per_community_district,
    publication: doc.gate.publication_status,
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
