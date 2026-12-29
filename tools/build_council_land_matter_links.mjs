#!/usr/bin/env node
/**
 * Build/check the compact Council land-matter connection lookup both reader
 * surfaces read.
 *
 * This builder does not invent a second join. It runs the accepted bridge over
 * the published inputs and projects the compact lookup from that one
 * measurement, so the land project detail and the published matter history
 * cannot describe different populations. The full measurement is not kept as a
 * file: it reproduces from the same inputs, and the lookup carries the gate,
 * the match counts and the vintage of each input.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { flattenCouncilMatterRows, measureCouncilLandBridge } from "../warehouse/lib/council_land_bridge.mjs";
import { buildCouncilLandMatterLinks } from "../warehouse/lib/council_land_matter_links.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MEETING_OUTCOMES_SNAPSHOT = "site/data/meeting_outcomes_snapshot.json";
const ZAP_PROJECTS = "site/data/zap_projects_warehouse_lookup.json";
const LOOKUP = "site/data/council_land_matter_links.json";
const HISTORICAL = "site/data/historical_council_matter_observations.json";
// Pinned to the measurement date: this is a point-in-time reconciliation over
// published inputs, not a live feed, so a re-run against the same inputs must
// reproduce byte for byte. The input vintages below carry the real clocks.
const MEASURED_ON = "2026-09-05T00:00:00.000Z";

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
}
function stringify(value) {
  return `${JSON.stringify(stable(value), null, 2)}\n`;
}

export function buildCouncilLandMatterLinksLookup({ root = ROOT } = {}) {
  const readJson = (file) => JSON.parse(readFileSync(path.join(root, file), "utf8"));
  const snapshot = readJson(MEETING_OUTCOMES_SNAPSHOT);
  const zap = readJson(ZAP_PROJECTS);
  const historical = existsSync(path.join(root, HISTORICAL)) ? readJson(HISTORICAL) : null;
  const measurement = measureCouncilLandBridge({
    rows: flattenCouncilMatterRows(snapshot, historical?.rows || historical || []),
    zapRows: zap.rows,
    generatedAt: MEASURED_ON,
    sourceVintage: {
      meeting_outcomes_snapshot_generated_at: snapshot.generated_at,
      meeting_outcomes_snapshot_counts: {
        record_count: snapshot.record_count,
        present_count: snapshot.present_count,
        absent_count: snapshot.absent_count,
      },
      zap_projects_warehouse_lookup_materialized_at: zap.materialized_at,
      ...(historical ? { historical_council_matter_observations_generated_at: historical.generated_at || null } : {}),
    },
  });
  return stringify(buildCouncilLandMatterLinks({ measurement, zapRows: zap.rows }));
}

function main() {
  const args = new Set(process.argv.slice(2));
  if ([...args].some((arg) => arg !== "--check")) {
    throw new Error("Usage: node tools/build_council_land_matter_links.mjs [--check]");
  }
  const next = buildCouncilLandMatterLinksLookup();
  const output = path.join(ROOT, LOOKUP);
  if (args.has("--check")) {
    if (readFileSync(output, "utf8") !== next) throw new Error(`${LOOKUP} is stale; run the builder`);
    const parsed = JSON.parse(next);
    console.log(`council land-matter links OK (${parsed.bridge.linked_matters} matters, ${parsed.bridge.linked_projects} projects)`);
  } else {
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(output, next);
    console.log(`wrote ${LOOKUP}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
