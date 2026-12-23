#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { readRelease } from "./contract_date_discrepancies.mjs";
import { normalizeContractId, parseIsoDate } from "../capabilities/contract_date_discrepancies.mjs";
import { compareContractRecords, FIELDS, recordsCsv, SCHEMA } from "../capabilities/contract_record_changes.mjs";

const fields = new Set(Object.values(FIELDS).flat());
const help = `Compare published registered contract records offline (${SCHEMA}).
node tools/contract_record_changes.mjs [--git-history site/data/procurement_spine_sources.json]
  [--input <release-dir> ...] --output <reports-dir> [filters]

Supply at least one local source. Git reads committed blobs oldest first.
Each release needs manifest.json with inputs["procurement_spine_sources.json"]
containing path, bytes, sha256 and optional release. All inputs are verified.
Optional checkbook and passport dates must agree with the source.
Repeat --contract-id <id>, --agency <name> or --field <name> to select events.
--since YYYY-MM-DD includes changes first seen on or after that date.
Fields: ${[...fields].join(", ")}.
Denominators cover all readings. Field filters omit membership rows.
Writes contract-record-changes.json, events.csv, membership.csv, pairs.csv
and receipts/<release>.json. Filtered exports use a scope subdirectory.
Exit 2 on refusal. Input failures leave prior reports intact.`;

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
function* releases(args) {
  const path = args["git-history"];
  if (path) {
    const git = (...argv) => execFileSync("git", ["--no-lazy-fetch", ...argv], { maxBuffer: 512 * 1024 ** 2 });
    const commits = git("log", "--reverse", "--diff-filter=AM", "--format=%H", "--", ":(literal)" + path).toString().trim();
    if (!commits) throw new Error("no_git_history");
    for (const id of commits.split("\n")) {
      const data = git("show", id + ":" + path);
      yield { id, bytes: data.length, sha256: sha256(data), document: data.toString() };
    }
  }
  const seen = new Map();
  for (const input of args.input ?? []) {
    const release = readRelease(input);
    if (seen.has(release.id) && seen.get(release.id) !== release.sha256) throw new Error("release_conflict");
    seen.set(release.id, release.sha256);
    yield release;
  }
}

function writeReports(root, report) {
  const common = ["schema", "source", "from", "to", "id", "raw_id", "agency", "vendor"];
  const files = {
    "contract-record-changes.json": JSON.stringify(report, null, 2) + "\n",
    "events.csv": recordsCsv(report.events, [...common, "field", "before", "after", "version_before", "version_after",
      "version_changed", "version_rose_only", "returned", "pin_change", "other_fields_changed",
      "first_seen_after_registration", "timing_before", "timing_after", "tests_changed"]),
    "membership.csv": recordsCsv(report.membership, [...common, "direction", "start", "explained"]),
    "pairs.csv": recordsCsv(report.pairs, ["schema", "source", "from", "to", "release_before", "release_after",
      "rows_before", "rows_after", "both", "compared", "changed", "held_fields_changed", "left", "entered", "events_by_field"]),
  };
  const exports = Object.fromEntries(Object.entries(files).map(([name, body]) => [name, sha256(body)]));
  mkdirSync(join(root, "receipts"), { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, name), body);
  const byRelease = Map.groupBy([...report.readings, ...report.excluded], (r) => r.release);
  for (const input of report.receipts) {
    const readings = byRelease.get(input.id);
    const receipt = { schema: "contract-record-changes-receipt.v1", input, readings, exports };
    writeFileSync(join(root, "receipts", input.id + ".json"), JSON.stringify(receipt, null, 2) + "\n");
  }
}

function run() {
  const repeat = { type: "string", multiple: true };
  const { values: args } = parseArgs({ options: {
    help: { type: "boolean", short: "h" }, input: repeat, output: { type: "string" },
    "git-history": { type: "string" }, "contract-id": repeat, agency: repeat, field: repeat, since: { type: "string" },
  } });
  if (args.help) return console.log(help);
  if (!args.output || !(args.input || args["git-history"])) throw new Error(help);
  const scope = { ids: args["contract-id"]?.map(normalizeContractId), agencies: args.agency, fields: args.field, since: args.since };
  if (scope.ids?.some((id) => !id) || scope.fields?.some((f) => !fields.has(f))
    || (scope.since !== undefined && !parseIsoDate(scope.since))) throw new Error("invalid_filter");
  const report = compareContractRecords(releases(args), scope);
  const key = JSON.stringify(scope);
  writeReports(key === "{}" ? args.output : join(args.output, "scope-" + sha256(key).slice(0, 16)), report);
  console.log(JSON.stringify(report.coverage));
}
try {
  run();
} catch (error) {
  console.error(error.code ?? "refused", error.message);
  process.exitCode = 2;
}
