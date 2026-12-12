#!/usr/bin/env node
/** Materialize the bounded population-backed Checkbook ↔ PASSPort procurement crosswalk. */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPassportCheckbookCrosswalk } from "../entity_resolution/cross_domain/procurement_crosswalk.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INPUT = path.join(ROOT, "site/data/procurement_spine_sources.json");
const OUTPUT = path.join(ROOT, "site/data/passport_checkbook_crosswalk.json");

export function readProcurementSpine() {
  return JSON.parse(readFileSync(INPUT, "utf8"));
}

export function buildProcurementCrosswalk(spine = readProcurementSpine()) {
  const crosswalk = buildPassportCheckbookCrosswalk({
    passportContracts: spine.rows?.passport_contracts || [],
    checkbookContracts: spine.rows?.checkbook_contracts || [],
  });
  return {
    schema_version: 1,
    title: "Population-backed Checkbook Contracts ↔ PASSPort Public crosswalk",
    observed_on: spine.observed_on || null,
    generated_at: spine.generated_at || null,
    sources: {
      passport: "site/data/procurement_spine_sources.json#rows.passport_contracts",
      checkbook: "site/data/procurement_spine_sources.json#rows.checkbook_contracts",
    },
    metrics: crosswalk.metrics,
    rows: crosswalk.rows,
  };
}

function stable(doc) {
  const { generated_at, ...rest } = doc;
  return JSON.stringify(rest);
}

function main() {
  const doc = buildProcurementCrosswalk();
  if (process.argv.includes("--check")) {
    // A clean checkout re-derives the crosswalk from the current spine. Check
    // any materialized copy too, so a stale publication input cannot pass.
    if (existsSync(OUTPUT) && stable(JSON.parse(readFileSync(OUTPUT, "utf8"))) !== stable(doc)) {
      throw new Error(`crosswalk drift — rebuild with tools/build_procurement_crosswalk.mjs: ${OUTPUT}`);
    }
    console.log(`procurement crosswalk ok: rows=${doc.rows.length} matched=${doc.metrics.matched}`);
    return;
  }

  mkdirSync(path.dirname(OUTPUT), { recursive: true });
  writeFileSync(OUTPUT, `${JSON.stringify(doc, null, 2)}\n`);
  console.log(`wrote procurement crosswalk: rows=${doc.rows.length} matched=${doc.metrics.matched}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
