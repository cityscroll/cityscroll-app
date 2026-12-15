#!/usr/bin/env node

import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { AWARD_SOURCE_REGISTRY } from "../site/external_awards.js";
import {
  DOC_PATH,
  awardCoverage,
  loadSourceContracts,
  renderSourceDocument,
  validateSourceContracts,
} from "./source_contracts.mjs";

export function generatedSourceFiles(snapshotOptions) {
  const registry = loadSourceContracts();
  const errors = validateSourceContracts(registry, snapshotOptions);
  if (errors.length) throw new Error(errors.join("\n"));
  const coverage = awardCoverage(AWARD_SOURCE_REGISTRY);
  return {
    [DOC_PATH]: renderSourceDocument(registry, coverage),
  };
}

export function checkGeneratedSourceFiles(snapshotOptions) {
  const mismatches = [];
  for (const [path, expected] of Object.entries(generatedSourceFiles(snapshotOptions))) {
    let actual = "";
    try { actual = readFileSync(path, "utf8"); } catch { /* missing output */ }
    if (actual !== expected) mismatches.push(path);
  }
  return mismatches;
}

function main() {
  const check = process.argv.includes("--check");
  const files = generatedSourceFiles();
  if (check) {
    const mismatches = checkGeneratedSourceFiles();
    if (mismatches.length) {
      for (const path of mismatches) console.error(`out of date: ${path}`);
      process.exitCode = 1;
      return;
    }
    console.log(`source docs current (${Object.keys(files).length} files)`);
    return;
  }
  for (const [path, contents] of Object.entries(files)) writeFileSync(path, contents);
  console.log(`generated ${Object.keys(files).length} source docs`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) main();
