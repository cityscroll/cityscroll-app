#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  buildContractCeilingUse,
  CONTRACT_CEILING_USE_RECEIPT_SCHEMA,
  CONTRACT_CEILING_USE_SCHEMA,
  ContractCeilingUseError,
  DEFAULT_ENDED_DAYS,
} from "../capabilities/contract_ceiling_use.mjs";
import { readRelease } from "./contract_date_discrepancies.mjs";

const HELP = `Report registered contract ceiling use from one offline release.

Usage:
  node tools/contract_ceiling_use.mjs --input <release-dir> --output <reports-dir> [--ended-days <days>]

  --input <dir>        Local release directory containing manifest.json.
  --output <dir>       Reports root. Each run writes to <dir>/<release>/ended-days-<days>/.
  --ended-days <days>  Include terms ended strictly more than this many days before the reading (default ${DEFAULT_ENDED_DAYS}).
  --help               Show this text.

The command verifies the byte size and SHA-256 of every input named by the
manifest and uses procurement_spine_sources.json. Manifest entries use
"inputs": { "<key>": { "path": "<relative path>", "sha256": "<hex>", "bytes": <n>, "release": "<id>" } }.

contract-ceiling-use.json holds the method, coverage and records.
contract-ceiling-use.csv holds excess spending, ended zero-spending contracts,
registration group totals and exclusions. Spreadsheet formula text is escaped.
receipt.json records input and export digests, source dates and coverage.
Exit status is 0 on success and 2 on refusal. The command uses no network.
`;

function exportDescriptor(file, content) {
  return { file, bytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex") };
}

function verifyExisting(directory, files) {
  if (!files.every(([name, content]) => {
    const path = join(directory, name);
    return existsSync(path) && readFileSync(path).equals(Buffer.from(content));
  })) {
    throw new ContractCeilingUseError("release_conflict", "Existing reports for this release and threshold differ. Use a fresh output directory.");
  }
}

function writeReports(parent, directory, files) {
  if (existsSync(directory)) {
    verifyExisting(directory, files);
    return;
  }
  mkdirSync(parent, { recursive: true });
  const temporary = mkdtempSync(join(parent, ".ceiling-use-"));
  try {
    for (const [name, content] of files) writeFileSync(join(temporary, name), content);
    try {
      renameSync(temporary, directory);
    } catch (error) {
      // A concurrent run may have published the completed set first.
      if (!existsSync(directory)) throw error;
      verifyExisting(directory, files);
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export function run(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        input: { type: "string" },
        output: { type: "string" },
        "ended-days": { type: "string", default: String(DEFAULT_ENDED_DAYS) },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      stdout.write(HELP);
      return 0;
    }
    if (!values.input || !values.output || !/^\d+$/.test(values["ended-days"])) {
      throw new ContractCeilingUseError("invalid_arguments", "Supply --input, --output and an optional non-negative integer --ended-days. See --help.");
    }
    const endedDays = Number(values["ended-days"]);
    const { document, ...release } = readRelease(values.input);
    const database = new DatabaseSync(":memory:");
    let result;
    try {
      result = buildContractCeilingUse({ database, document, release, endedDays });
    } finally {
      database.close();
    }
    const { report, json, csv } = result;
    const exports = {
      json: exportDescriptor("contract-ceiling-use.json", json),
      csv: exportDescriptor("contract-ceiling-use.csv", csv),
    };
    const receipt = {
      schema: CONTRACT_CEILING_USE_RECEIPT_SCHEMA,
      export_schema: CONTRACT_CEILING_USE_SCHEMA,
      release,
      sources: report.sources,
      ended_days: endedDays,
      coverage: report.coverage,
      groups: report.groups,
      exports,
    };
    const parent = resolve(values.output, release.id);
    const directory = join(parent, `ended-days-${endedDays}`);
    writeReports(parent, directory, [
      [exports.json.file, json], [exports.csv.file, csv], ["receipt.json", `${JSON.stringify(receipt, null, 2)}\n`],
    ]);
    stdout.write(`${JSON.stringify({ status: "written", directory, coverage: report.coverage })}\n`);
    return 0;
  } catch (error) {
    stderr.write(`${JSON.stringify({ status: "refused", code: error.code ?? "report_failed", message: error.message })}\n`);
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = run(process.argv.slice(2));
}
