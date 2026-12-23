#!/usr/bin/env node
// Offline command: compare the contract dates and amounts Checkbook NYC and PASSPort
// assert for the same contract ID in one local, versioned release.
//
//   node tools/contract_date_discrepancies.mjs --input ./release --output ./reports
//
// The command reads only local files named by the release manifest, verifies
// their size and SHA-256, recomputes the comparison, and writes JSON and CSV
// exports plus a receipt under ./reports/<release>/. It never uses the network.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs as parseCommandLine } from "node:util";

import {
  AMOUNT_COMPARISONS,
  SOURCE_DATE_COMPARISONS,
  SOURCE_DATE_COMPARISON_RECEIPT_SCHEMA,
  SOURCE_DATE_COMPARISON_SCHEMA,
  SourceDateComparisonError,
  compareSourceDates,
  supersededObservations,
} from "../capabilities/contract_date_discrepancies.mjs";

export const DEFAULT_SOURCES_INPUT = "procurement_spine_sources.json";
const EXPORT_STEM = "source-date-comparison";
const RELEASE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256 = /^[0-9a-f]{64}$/;

export const HELP = `Compare the contract dates and amounts two public sources assert for the same contract ID.

Usage:
  node tools/contract_date_discrepancies.mjs --input <release-dir> --output <reports-dir> [filters]

Required:
  --input <dir>         Local release directory holding manifest.json and the files it names.
  --output <dir>        Reports directory. Exports are written under <dir>/<release>/.

Scope filters (the coverage denominators always describe the whole release):
  --contract-id <id>    Keep one contract ID. Repeatable. Hyphens and case are ignored.
  --agency <name>       Keep records where either source names this agency. Repeatable.
  --comparison <kind>   Keep pairs with this result: ${SOURCE_DATE_COMPARISONS.join(", ")}. Repeatable.
  --amount-comparison <kind>  Match either original vs award or current vs current: ${AMOUNT_COMPARISONS.join(", ")}. Repeatable.
  --changed-only        Keep only pairs where a test gives a different answer under each source.

Other:
  --sources-input <key> Manifest key of the source observations file (default ${DEFAULT_SOURCES_INPUT}).
  --help                Show this text.

Manifest (manifest.json):
  { "inputs": { "<key>": { "path": "<relative path>", "sha256": "<hex>", "bytes": <n>, "release": "<id>" } },
    "checkbook": "<source date>", "passport": "<source date>" }

Outputs under <reports-dir>/<release>/:
  ${EXPORT_STEM}.json   Schema ${SOURCE_DATE_COMPARISON_SCHEMA}: sources, method, observed method-label counts, coverage, paired records, unmatched rows.
  ${EXPORT_STEM}.csv    One row per paired or unmatched record. Text cells that a spreadsheet could read as a formula are escaped.
  receipt.json          Input digests, export digests and counts for this release.
  A filtered run writes ${EXPORT_STEM}.scope-<digest>.* beside the full export and never replaces it.
<reports-dir>/release-history.json lists contracts whose observation changed between retained releases.

Exit status: 0 written, 2 refused (invalid arguments, or missing, mismatched or incomplete inputs). A refusal writes nothing.
`;

class Refusal extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

export function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseCommandLine({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        help: { type: "boolean", short: "h" },
        input: { type: "string" },
        output: { type: "string" },
        "sources-input": { type: "string" },
        "contract-id": { type: "string", multiple: true },
        agency: { type: "string", multiple: true },
        "amount-comparison": { type: "string", multiple: true },
        comparison: { type: "string", multiple: true },
        "changed-only": { type: "boolean" },
      },
    }).values;
  } catch (error) {
    throw new Refusal("invalid_arguments", error.message);
  }
  return {
    help: Boolean(parsed.help),
    input: parsed.input,
    output: parsed.output,
    sources_input: parsed["sources-input"] || DEFAULT_SOURCES_INPUT,
    contract_ids: parsed["contract-id"] || [],
    agencies: parsed.agency || [],
    amount_comparisons: parsed["amount-comparison"] || [],
    comparisons: parsed.comparison || [],
    changed_only: Boolean(parsed["changed-only"]),
  };
}

function verifiedInput(root, key, entry) {
  if (!entry || typeof entry.path !== "string" || !SHA256.test(String(entry.sha256 || "")) || !Number.isInteger(entry.bytes)) {
    throw new Refusal("manifest_invalid", `Manifest input ${key} needs path, sha256 and bytes.`);
  }
  const path = resolve(root, entry.path);
  const inside = relative(root, path);
  if (isAbsolute(entry.path) || inside.startsWith("..") || isAbsolute(inside)) {
    throw new Refusal("manifest_invalid", `Manifest input ${key} points outside the release directory.`);
  }
  if (!existsSync(path)) throw new Refusal("input_incomplete", `Release file for ${key} is missing; the comparison is unavailable.`);
  const data = readFileSync(path);
  if (data.length !== entry.bytes) throw new Refusal("input_mismatch", `Release file for ${key} has ${data.length} bytes; the manifest states ${entry.bytes}.`);
  const digest = sha256(data);
  if (digest !== entry.sha256) throw new Refusal("input_mismatch", `Release file for ${key} does not match the manifest SHA-256.`);
  return { key, path: entry.path, sha256: digest, bytes: entry.bytes, release: entry.release ?? null, data };
}

export function readRelease(inputDir, sourcesKey = DEFAULT_SOURCES_INPUT) {
  const root = resolve(inputDir);
  const manifestPath = join(root, "manifest.json");
  if (!existsSync(manifestPath)) throw new Refusal("input_incomplete", "The release directory has no manifest.json.");
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    throw new Refusal("manifest_invalid", "manifest.json is not valid JSON.");
  }
  const inputs = manifest?.inputs;
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) throw new Refusal("manifest_invalid", "manifest.json has no inputs map.");
  if (!inputs[sourcesKey]) throw new Refusal("input_incomplete", `The manifest does not name ${sourcesKey}.`);
  // Every named input is verified, so a partly copied release is refused whole.
  const verified = Object.keys(inputs).map((key) => verifiedInput(root, key, inputs[key]));
  const sources = verified.find((item) => item.key === sourcesKey);
  const id = sources.release == null ? `sha256-${sources.sha256.slice(0, 16)}` : String(sources.release);
  if (!RELEASE_ID.test(id)) throw new Refusal("manifest_invalid", "The release identifier is not a safe directory name.");
  return {
    id,
    input: sources.key,
    sha256: sources.sha256,
    bytes: sources.bytes,
    document: sources.data.toString("utf8"),
    inputs: verified.map(({ key, path, sha256: digest, bytes, release }) => ({ key, path, sha256: digest, bytes, release })),
    source_dates: { checkbook: manifest.checkbook ?? null, passport: manifest.passport ?? null },
  };
}

function readJsonIfPresent(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function writeHistory(outputDir) {
  const retained = readdirSync(outputDir, { withFileTypes: true })
    .map((entry) => {
      const release = entry.name;
      if (!entry.isDirectory()) return null;
      const receipt = readJsonIfPresent(join(outputDir, release, "receipt.json"));
      const exportPath = join(outputDir, release, `${EXPORT_STEM}.json`);
      if (receipt?.schema !== SOURCE_DATE_COMPARISON_RECEIPT_SCHEMA || receipt.release?.id !== release || !existsSync(exportPath)) return null;
      const json = readFileSync(exportPath, "utf8");
      return sha256(json) === receipt.exports?.json?.sha256 ? { release, json } : null;
    })
    .filter(Boolean);
  const database = new DatabaseSync(":memory:");
  try {
    const text = supersededObservations({ database, exports: retained });
    const target = join(outputDir, "release-history.json");
    writeFileSync(`${target}.tmp-${process.pid}`, text);
    renameSync(`${target}.tmp-${process.pid}`, target);
    return { releases: retained.length, sha256: sha256(text) };
  } finally {
    database.close();
  }
}

export function run(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const options = parseArgs(argv);
    if (options.help) {
      stdout.write(HELP);
      return 0;
    }
    if (!options.input || !options.output) throw new Refusal("invalid_arguments", "--input and --output are required. See --help.");
    const release = readRelease(options.input, options.sources_input);
    const database = new DatabaseSync(":memory:");
    let result;
    try {
      result = compareSourceDates({
        database,
        document: release.document,
        release,
        scope: { contract_ids: options.contract_ids, agencies: options.agencies, comparisons: options.comparisons,
          amount_comparisons: options.amount_comparisons, changed_only: options.changed_only },
      });
    } finally {
      database.close();
    }
    const { scope } = result;
    const scoped = scope.contract_ids.length + scope.agencies.length + scope.comparisons.length + scope.amount_comparisons.length > 0 || scope.changed_only;
    const suffix = scoped ? `.scope-${sha256(JSON.stringify(scope)).slice(0, 12)}` : "";
    const outputDir = resolve(options.output);
    const releaseDir = join(outputDir, release.id);
    const receiptPath = join(releaseDir, "receipt.json");
    const previous = readJsonIfPresent(receiptPath);
    if (previous === undefined || (previous && previous.release?.sha256 !== release.sha256)) {
      throw new Refusal("release_conflict", `Reports for release ${release.id} were written from different input bytes; the existing export is kept.`);
    }
    const names = { json: `${EXPORT_STEM}${suffix}.json`, csv: `${EXPORT_STEM}${suffix}.csv` };
    const receipt = {
      schema: SOURCE_DATE_COMPARISON_RECEIPT_SCHEMA,
      export_schema: SOURCE_DATE_COMPARISON_SCHEMA,
      release: { id: release.id, input: release.input, sha256: release.sha256, bytes: release.bytes, inputs: release.inputs },
      sources: result.sources,
      scope,
      coverage: result.coverage,
      exports: {
        json: { file: names.json, sha256: sha256(result.json), bytes: Buffer.byteLength(result.json) },
        csv: { file: names.csv, sha256: sha256(result.csv), bytes: Buffer.byteLength(result.csv) },
      },
    };
    const receiptText = `${JSON.stringify(receipt, null, 1)}\n`;
    mkdirSync(releaseDir, { recursive: true });
    const staged = [
      [names.json, result.json], [names.csv, result.csv], [`receipt${suffix}.json`, receiptText],
    ].map(([name, text]) => {
      const temporary = join(releaseDir, `.${name}.tmp-${process.pid}`);
      writeFileSync(temporary, text);
      return [temporary, join(releaseDir, name)];
    });
    try {
      staged.forEach(([temporary, target]) => renameSync(temporary, target));
    } finally {
      staged.forEach(([temporary]) => rmSync(temporary, { force: true }));
    }
    const history = writeHistory(outputDir);
    stdout.write(`${JSON.stringify({ status: "written", release: release.id, directory: releaseDir, exports: receipt.exports, pairs: result.coverage.pairs, in_scope: result.coverage.in_scope, retained_releases: history.releases })}\n`);
    return 0;
  } catch (error) {
    if (error instanceof Refusal || error instanceof SourceDateComparisonError) {
      stderr.write(`${JSON.stringify({ status: "refused", code: error.code, message: error.message })}\n`);
      return 2;
    }
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = run(process.argv.slice(2));
}
