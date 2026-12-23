#!/usr/bin/env node
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  CONTRACT_TERM_CHRONOLOGY_SCHEMA,
  ContractTermReleaseError,
  TERM_STRATA,
  buildContractTermChronology,
  chronologyCsv,
} from "../capabilities/contract_term_chronology.mjs";

const HELP = `Build a contract term chronology from a local versioned release.

node tools/contract_term_chronology.mjs --input ./release --output ./reports

The input directory must contain manifest.json. Each declared file is checked
for byte count and sha256 before it is read. Each input declares its role in
the manifest: checkbook_prime_slices (required, one), award_notices
(optional, one), start_only_projection (optional, any number). Inputs with no
role are ignored. Checkbook prime slices supply start, end, and registration.
A start-only registration projection is recorded and is not the term
denominator. comparison.csv is never an input.

Options:
  --input DIR          Release directory (required)
  --output DIR         Export directory (required)
  --agency TEXT        Keep one agency
  --contract-id TEXT   Keep one contract id
  --version TEXT       Keep one exact version
  --stratum NAME       Export one eligible stratum. Coverage denominators stay
                       available for the other scope filters.
  --help               Show this help

Strata: ${TERM_STRATA.join(", ")}

Exports:
  contract-term-chronology.json
  contract-term-chronology.csv
  receipts/<release-id>.json

A failed read leaves an existing export and earlier receipts in place.
Schema: ${CONTRACT_TERM_CHRONOLOGY_SCHEMA}
`;

function takeOption(argv, name) {
  const index = argv.indexOf(name);
  if (index < 0) return "";
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new ContractTermReleaseError(`${name} needs a value`, "usage");
  }
  return value;
}

function receiptName(releaseId) {
  const cleaned = String(releaseId || "release").replace(/[^A-Za-z0-9._-]+/g, "_");
  return `${cleaned || "release"}.json`;
}

function writeExports(outputDir, document) {
  const output = resolve(outputDir);
  const staging = resolve(output, `.staging-${process.pid}`);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  const jsonName = "contract-term-chronology.json";
  const csvName = "contract-term-chronology.csv";
  writeFileSync(resolve(staging, jsonName), `${JSON.stringify(document, null, 2)}\n`);
  writeFileSync(resolve(staging, csvName), chronologyCsv(document));
  mkdirSync(output, { recursive: true });
  const receipts = resolve(output, "receipts");
  mkdirSync(receipts, { recursive: true });
  const receiptPath = resolve(receipts, receiptName(document.release.id));
  const receiptStaging = `${receiptPath}.staging`;
  writeFileSync(receiptStaging, `${JSON.stringify({
    schema: document.schema,
    release: document.release,
    scope: document.scope,
    population: document.population,
    event_families: document.event_families,
    registration_interval: document.registration_interval,
    coverage: document.coverage,
    exported_observation_count: document.exported_observation_count,
  }, null, 2)}\n`);
  renameSync(resolve(staging, jsonName), resolve(output, jsonName));
  renameSync(resolve(staging, csvName), resolve(output, csvName));
  renameSync(receiptStaging, receiptPath);
  rmSync(staging, { recursive: true, force: true });
}

function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(HELP);
    return 0;
  }
  const input = takeOption(argv, "--input");
  const output = takeOption(argv, "--output");
  if (!input || !output) {
    process.stderr.write(HELP);
    return 2;
  }
  const document = buildContractTermChronology(input, {
    agency: takeOption(argv, "--agency"),
    contractId: takeOption(argv, "--contract-id"),
    version: takeOption(argv, "--version"),
    stratum: takeOption(argv, "--stratum"),
  });
  writeExports(output, document);
  process.stdout.write(`${document.schema} ${document.release.id} rows=${document.coverage.selected_row_count} eligible=${document.coverage.eligible_contract_count} post_term=${document.coverage.denominators.strictly_post_term.count}\n`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof ContractTermReleaseError) {
      process.stderr.write(`${error.code}: ${error.message}\n`);
      process.exitCode = error.code === "usage" || error.code === "unknown_stratum" ? 2 : 1;
    } else {
      throw error;
    }
  }
}

export { main, receiptName };
