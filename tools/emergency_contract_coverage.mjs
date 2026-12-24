#!/usr/bin/env node
// Offline command: compare emergency prime contracts with earlier competitive
// primes in one local, versioned release.
//
//   node tools/emergency_contract_coverage.mjs --input ./release --output ./reports
//
// The command reads only the local files named by manifest.json, checks size
// and SHA-256, recomputes the comparison, and writes JSON and CSV under
// ./reports/<release>/. It never reads the network and never reads a comparison
// CSV as an input. A refusal leaves any existing export in place.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs as parseCommandLine } from "node:util";

import {
  EMERGENCY_CONTRACT_COVERAGE_HISTORY_SCHEMA,
  EMERGENCY_CONTRACT_COVERAGE_RECEIPT_SCHEMA,
  EMERGENCY_CONTRACT_COVERAGE_SCHEMA,
  EmergencyCoverageError,
  compareEmergencyContractCoverage,
} from "../capabilities/emergency_contract_coverage.mjs";

const EXPORT_STEM = "emergency-contract-coverage";
const REQUIRED_ROLES = ["contracts", "notices", "scope_catalog"];
const RELEASE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256 = /^[0-9a-f]{64}$/;

export const HELP = `Compare emergency prime contracts with earlier competitive primes that share a service term.

Usage:
  node tools/emergency_contract_coverage.mjs --input <release-dir> --output <reports-dir> [filters]

Required:
  --input <dir>          Local release directory holding manifest.json and the files it names.
  --output <dir>         Reports directory. Exports are written under <dir>/<release>/.

Scope filters (coverage denominators always describe the whole release):
  --agency <name>        Keep pairs for this agency name or catalog id. Repeatable values are not combined; pass one.
  --scope-class <id>     Keep accepted pairs in this source-cited scope class.
  --from <YYYY-MM-DD>    Keep emergencies whose service term reaches this date.
  --to <YYYY-MM-DD>      Keep emergencies whose service term starts on or before this date.
  --contract-id <id>     Keep pairs that include this contract id. Repeatable.

Other:
  --help                 Show this text.

Manifest (manifest.json) names each input by role. Required roles are contracts,
notices, and scope_catalog. passport is optional; when it is absent, exact PASSPort
support is unavailable rather than zero. Every named file needs path, sha256, and bytes.
Comparison CSV files are never inputs.

  contracts       ${"`"}cityscroll.checkbook_normalized_contracts.v1${"`"} rows from the normalized prime record
  notices         ${"`"}cityscroll.procurement_notices.v1${"`"}
  scope_catalog   ${"`"}cityscroll.contract_scope_catalog.v1${"`"} award-method labels, agency labels, and cited scope classes
  passport        ${"`"}cityscroll.passport_contract_ids.v1${"`"} exact contract ids and full EPINs

Outputs under <reports-dir>/<release>/:
  ${EXPORT_STEM}.json    Schema ${EMERGENCY_CONTRACT_COVERAGE_SCHEMA}
  ${EXPORT_STEM}.csv     One row per accepted pair in scope, then each rejected candidate. Formula-like text is escaped.
  receipt.json           Input digests, export digests, and counts for this release.
  A filtered run writes ${EXPORT_STEM}.scope-<digest>.* beside the full export and does not replace it.
<reports-dir>/release-history.json lists retained receipts. Each release keeps its own receipt.

Exit status: 0 written, 2 refused. A refusal writes nothing and does not replace a valid export.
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
        agency: { type: "string" },
        "scope-class": { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
        "contract-id": { type: "string", multiple: true },
      },
    }).values;
  } catch (error) {
    throw new Refusal("invalid_arguments", error.message);
  }
  return {
    help: Boolean(parsed.help),
    input: parsed.input,
    output: parsed.output,
    agency: parsed.agency || "",
    scope_class: parsed["scope-class"] || "",
    from: parsed.from || "",
    to: parsed.to || "",
    contract_ids: parsed["contract-id"] || [],
  };
}

function verifiedInput(root, key, entry) {
  if (!entry || typeof entry.path !== "string" || !SHA256.test(String(entry.sha256 || "")) || !Number.isInteger(entry.bytes)) {
    throw new Refusal("manifest_invalid", `Manifest input ${key} needs path, sha256 and bytes.`);
  }
  const base = entry.path.split("/").pop();
  if (base === "comparison.csv" || entry.path.toLowerCase().endsWith(".csv")) {
    throw new Refusal("comparison_csv_refused", `Manifest input ${key} is a CSV. Comparison CSVs are not inputs.`);
  }
  const path = resolve(root, entry.path);
  const inside = relative(root, path);
  if (isAbsolute(entry.path) || inside.startsWith("..") || isAbsolute(inside)) {
    throw new Refusal("manifest_invalid", `Manifest input ${key} points outside the release directory.`);
  }
  if (!existsSync(path) || !statSync(path).isFile()) {
    throw new Refusal("input_incomplete", `Release file for ${key} is missing; the comparison is unavailable.`);
  }
  const data = readFileSync(path);
  if (data.length !== entry.bytes) {
    throw new Refusal("input_mismatch", `Release file for ${key} has ${data.length} bytes; the manifest states ${entry.bytes}.`);
  }
  const digest = sha256(data);
  if (digest !== entry.sha256) throw new Refusal("input_mismatch", `Release file for ${key} does not match the manifest SHA-256.`);
  return { key, path: entry.path, sha256: digest, bytes: entry.bytes, release: entry.release ?? null, data };
}

export function readRelease(inputDir) {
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
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) {
    throw new Refusal("manifest_invalid", "manifest.json has no inputs map.");
  }
  for (const role of REQUIRED_ROLES) {
    if (!inputs[role]) throw new Refusal("input_incomplete", `The manifest does not name ${role}.`);
  }
  const verified = [];
  for (const key of Object.keys(inputs)) verified.push(verifiedInput(root, key, inputs[key]));
  const contractsItem = verified.find((item) => item.key === "contracts");
  const noticesItem = verified.find((item) => item.key === "notices");
  const scopeItem = verified.find((item) => item.key === "scope_catalog");
  const passportItem = verified.find((item) => item.key === "passport") || null;
  const anchor = contractsItem;
  const id = anchor.release == null ? `sha256-${anchor.sha256.slice(0, 16)}` : String(anchor.release);
  if (!RELEASE_ID.test(id)) throw new Refusal("manifest_invalid", "The release identifier is not a safe directory name.");
  const sourceDates = manifest.source_dates && typeof manifest.source_dates === "object" ? manifest.source_dates : {};
  return {
    id,
    sha256: anchor.sha256,
    bytes: anchor.bytes,
    documents: {
      contracts: contractsItem.data.toString("utf8"),
      notices: noticesItem.data.toString("utf8"),
      scopeCatalog: scopeItem.data.toString("utf8"),
      passport: passportItem ? passportItem.data.toString("utf8") : null,
    },
    inputs: verified.map(({ key, path, sha256: digest, bytes, release }) => ({ key, path, sha256: digest, bytes, release })),
    inputMap: Object.fromEntries(verified.map(({ key, path, sha256: digest, bytes }) => [key, { path, sha256: digest, bytes }])),
    source_dates: {
      contracts: sourceDates.contracts ?? null,
      notices: sourceDates.notices ?? null,
      scope_catalog: sourceDates.scope_catalog ?? null,
      passport: passportItem ? (sourceDates.passport ?? null) : null,
    },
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
  const retained = [];
  for (const entry of readdirSync(outputDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const receipt = readJsonIfPresent(join(outputDir, entry.name, "receipt.json"));
    if (receipt?.schema !== EMERGENCY_CONTRACT_COVERAGE_RECEIPT_SCHEMA || receipt.release?.id !== entry.name) continue;
    retained.push({
      release: entry.name,
      sha256: receipt.release.sha256,
      json_sha256: receipt.exports?.json?.sha256 ?? null,
    });
  }
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("CREATE TABLE history (release TEXT, sha256 TEXT, json_sha256 TEXT)");
    const insert = database.prepare("INSERT INTO history (release, sha256, json_sha256) VALUES (?, ?, ?)");
    for (const row of retained) insert.run(row.release, row.sha256, row.json_sha256);
    const body = database.prepare(`
      SELECT json_object(
        'schema', ?,
        'releases', json(coalesce((SELECT json_group_array(json_object(
          'release', release, 'sha256', sha256, 'json_sha256', json_sha256
        )) FROM (SELECT * FROM history ORDER BY release)), json('[]')))
      ) AS body
    `).get(EMERGENCY_CONTRACT_COVERAGE_HISTORY_SCHEMA).body;
    const text = `${body}\n`;
    const target = join(outputDir, "release-history.json");
    const temporary = `${target}.tmp-${process.pid}`;
    writeFileSync(temporary, text);
    renameSync(temporary, target);
    return { releases: retained.length, sha256: sha256(text) };
  } finally {
    database.close();
  }
}

function filtersActive(scope) {
  return Boolean(scope.agency || scope.scope_class || scope.from || scope.to || scope.contract_ids.length);
}

export function run(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const options = parseArgs(argv);
    if (options.help) {
      stdout.write(HELP);
      return 0;
    }
    if (!options.input || !options.output) throw new Refusal("invalid_arguments", "--input and --output are required. See --help.");
    const loaded = readRelease(options.input);
    const scope = {
      agency: options.agency,
      scope_class: options.scope_class,
      from: options.from,
      to: options.to,
      contract_ids: options.contract_ids,
    };
    const database = new DatabaseSync(":memory:");
    let result;
    try {
      result = compareEmergencyContractCoverage({
        database,
        contracts: loaded.documents.contracts,
        notices: loaded.documents.notices,
        scopeCatalog: loaded.documents.scopeCatalog,
        passport: loaded.documents.passport,
        release: { id: loaded.id, inputs: loaded.inputMap, source_dates: loaded.source_dates },
        scope: filtersActive(scope) ? scope : {},
      });
    } finally {
      database.close();
    }
    const scoped = filtersActive(scope);
    const suffix = scoped ? `.scope-${sha256(JSON.stringify(scope)).slice(0, 12)}` : "";
    const outputDir = resolve(options.output);
    const releaseDir = join(outputDir, loaded.id);
    const receiptPath = join(releaseDir, "receipt.json");
    if (!scoped) {
      const previous = readJsonIfPresent(receiptPath);
      if (previous === undefined || (previous && previous.release?.sha256 && previous.release.sha256 !== loaded.sha256)) {
        throw new Refusal("release_conflict", `Reports for release ${loaded.id} were written from different input bytes; the existing export is kept.`);
      }
    }
    const names = { json: `${EXPORT_STEM}${suffix}.json`, csv: `${EXPORT_STEM}${suffix}.csv` };
    const receipt = {
      schema: EMERGENCY_CONTRACT_COVERAGE_RECEIPT_SCHEMA,
      export_schema: EMERGENCY_CONTRACT_COVERAGE_SCHEMA,
      release: {
        id: loaded.id,
        sha256: loaded.sha256,
        bytes: loaded.bytes,
        inputs: loaded.inputs,
        source_dates: loaded.source_dates,
      },
      scope,
      coverage: result.report.coverage,
      in_scope: result.report.in_scope,
      exports: {
        json: { file: names.json, sha256: sha256(result.json), bytes: Buffer.byteLength(result.json) },
        csv: { file: names.csv, sha256: sha256(result.csv), bytes: Buffer.byteLength(result.csv) },
      },
    };
    const receiptText = `${JSON.stringify(receipt, null, 1)}\n`;
    mkdirSync(releaseDir, { recursive: true });
    const staged = [
      [names.json, result.json],
      [names.csv, result.csv],
      [`receipt${suffix}.json`, receiptText],
    ];
    const written = [];
    try {
      for (const [name, text] of staged) {
        const temporary = join(releaseDir, `.${name}.tmp-${process.pid}`);
        writeFileSync(temporary, text);
        written.push([temporary, join(releaseDir, name)]);
      }
      for (const [temporary, target] of written) renameSync(temporary, target);
    } finally {
      for (const [temporary] of written) rmSync(temporary, { force: true });
    }
    const history = scoped ? { releases: null } : writeHistory(outputDir);
    stdout.write(`${JSON.stringify({
      status: "written",
      release: loaded.id,
      directory: releaseDir,
      exports: receipt.exports,
      intersection_pairs: result.report.coverage.intersection_pairs,
      distinct_emergency_contracts: result.report.coverage.distinct_emergency_contracts,
      in_scope_pairs: result.report.in_scope.intersection_pairs,
      retained_releases: history.releases,
    })}\n`);
    return 0;
  } catch (error) {
    if (error instanceof Refusal || error instanceof EmergencyCoverageError) {
      stderr.write(`${JSON.stringify({ status: "refused", code: error.code, message: error.message })}\n`);
      return 2;
    }
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = run(process.argv.slice(2));
}
