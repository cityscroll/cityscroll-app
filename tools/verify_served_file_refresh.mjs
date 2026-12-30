#!/usr/bin/env node
/**
 * Refuse a data file that the site or the connector reads and nothing keeps up
 * to date.
 *
 * In December 2026 twenty files were found showing copies one to nine months
 * old. Each had a builder, none had a job, and no page said so. A file read by
 * site or connector code must now be one of these:
 *
 *   - a first-class artifact, whose own contract names its read and its limit
 *   - an output of the data build (warehouse/derived_json_build_manifest.json)
 *   - declared in `served_files` of ops/first-class-refresh/committed-read-models.json:
 *       refreshed         a job reads its source, and the data health page dates it
 *       rebuilt           a rebuild step writes it from files that are kept up to date
 *       fixed             it can never change, and the reason says why
 *       changed-by-hand   configuration, or records that only an edit changes
 *       not-refreshed     made from City records that no job reads again; its row on
 *                         the data health page shows its age
 *
 * The last kind is a debt, not a choice. NOT_REFRESHED names the files that may be
 * in that state. It is empty, and a new file cannot join it. A declaration for a file no code reads is refused
 * too, so the list cannot outlive what it describes.
 *
 * The limit of every row on the data health page follows from how often its source is read, so a
 * job that stops shows within days. See kindLimitProblems.
 *
 * Usage:
 *   node tools/verify_served_file_refresh.mjs [--list]
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { RECORD_DATE_READINGS } from "../capabilities/record_date_readings.mjs";
import { outOfDateAfter, RECORD_KINDS } from "../capabilities/record_dates.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = "ops/first-class-refresh/committed-read-models.json";
const NAMED_FILE = /(?:\/|\b)data\/([A-Za-z0-9_./-]+?\.json)\b/g;
const CODE = ["site", "worker/src", "capabilities"];
const MIN_REASON = 40;
/**
 * The files that no job reads again. There were two on December 30, 2026, when
 * this check was written, and there is none now. The list stays empty: a new
 * file needs a job.
 */
export const NOT_REFRESHED = Object.freeze([]);
/** The file behind each kind of record that the connector's own answers date. */
const ANSWERED_FROM = Object.freeze({
  community_board_meetings: "community-board-meetings",
  council_meetings: "upcoming-council-meetings",
  hearings: "meeting-notices",
  rules: "rules-domain",
  exams: "staffing-exams",
  rezonings: "zap-projects",
  completed_land_projects: "zap-projects",
  city_property_actions: "property-domain",
  registered_contracts: "contracts-registered",
  contract_totals: "contracts-registered",
  nycha_contracts: "contracts-nycha-awarded-contracts",
  award_notices: "ocp-awards",
  organizations: "people-organizations",
  council_members: "people-organizations",
  council_committees: "committee-graph",
  agencies: "agency-constellation",
  community_boards: "community-board-geography",
  community_board_members: "community-board-people",
  appointments: "staffing-hires",
  consultations: "public-consultations",
  parcels: "parcel-open-data-spines",
});
const FIELDS = Object.freeze({
  refreshed: ["job", "record_kind"],
  rebuilt: ["step"],
  fixed: ["reason"],
  "changed-by-hand": ["reason"],
  "not-refreshed": ["reason", "record_kind"],
});

/** Each data file that site, worker or connector code names, with the code that names it. */
export function namedDataFiles(sources) {
  const named = new Map();
  for (const [file, text] of sources) {
    for (const [, path] of text.matchAll(NAMED_FILE)) {
      const key = path.replace(/^\/+/, "");
      named.set(key, [...(named.get(key) || []), file]);
    }
  }
  return new Map([...named].map(([path, files]) => [path, [...new Set(files)].sort()]).sort(([a], [b]) => a.localeCompare(b)));
}

const under = (path, roots) => roots.some((root) => path === root || path.startsWith(`${root.replace(/\/$/, "")}/`));
const strip = (path) => path.replace(/^site\/data\//, "");

/** What is wrong, one line per problem. Empty when every file read is kept up to date or says why not. */
export function servedFileProblems({ named, declared, jobs, artifacts, generated, steps, readings, kinds, notRefreshed = NOT_REFRESHED }) {
  const problems = [];
  const dated = new Set(readings.flatMap((reading) => reading.kinds));
  const covered = (path) => artifacts.includes(path) || under(path, generated);
  for (const [path, files] of named) {
    if (covered(path) || declared[path]) continue;
    problems.push(`${path}: read by ${files[0]}${files.length > 1 ? ` and ${files.length - 1} more` : ""}, and nothing says how it is kept up to date`);
  }
  for (const [path, row] of Object.entries(declared)) {
    const fields = FIELDS[row.kept];
    if (!named.has(path)) problems.push(`${path}: declared, and no site or connector code reads it`);
    if (covered(path)) problems.push(`${path}: declared, and already covered by its own contract or the data build`);
    if (!fields) {
      problems.push(`${path}: "${row.kept}" is not one of ${Object.keys(FIELDS).join(", ")}`);
      continue;
    }
    const extra = Object.keys(row).filter((key) => key !== "kept" && !fields.includes(key));
    if (extra.length) problems.push(`${path}: ${extra.join(", ")} does not belong to a ${row.kept} file`);
    const kind = dated.has(row.record_kind) ? kinds[row.record_kind] : null;
    if (row.kept === "not-refreshed" && !notRefreshed.includes(path)) {
      problems.push(`${path}: a new file needs a job; only the files already named in NOT_REFRESHED may go without one`);
    }
    if (fields.includes("record_kind") && !kind) problems.push(`${path}: the data health page has no row for ${row.record_kind}`);
    if (row.kept === "refreshed") {
      const job = jobs[row.job];
      if (!job) problems.push(`${path}: no job named ${row.job}`);
      else if (kind && !(job.every_hours <= kind.limit_days * 24)) {
        problems.push(`${path}: read every ${job.every_hours} hours, and called out of date after ${kind.limit_days * 24}`);
      } else if (kind && kind.limit_days > outOfDateAfter(job.every_hours)) {
        problems.push(`${path}: read every ${job.every_hours} hours, and ${row.record_kind} stays current for ${kind.limit_days} days; the most is ${outOfDateAfter(job.every_hours)}`);
      }
    }
    if (row.kept === "rebuilt" && !(steps[row.step] || []).some((text) => text.includes(path) || text.includes(path.split("/").at(-1)))) {
      problems.push(`${path}: the rebuild step ${row.step} has no builder that names it`);
    }
    if (fields.includes("reason") && !(String(row.reason || "").length >= MIN_REASON)) {
      problems.push(`${path}: a ${row.kept} file needs a reason a reader can check`);
    }
  }
  for (const path of notRefreshed) {
    if (declared[path]?.kept !== "not-refreshed") problems.push(`${path}: named in NOT_REFRESHED, and no longer declared so; take it off the list`);
  }
  return problems;
}

function limitProblem(id, { read_every_hours: hours, limit_days: days }) {
  if (!(hours > 0)) return `${id}: no reading schedule`;
  if (days * 24 < hours) return `${id}: read every ${hours} hours, and called out of date after ${days * 24}`;
  return days > outOfDateAfter(hours) ? `${id}: read every ${hours} hours, and current for ${days} days; the most is ${outOfDateAfter(hours)}` : null;
}

function scheduleProblem(id, artifact, kind, cadence) {
  if (!kind) return `${id}: not a kind of record`;
  if (!cadence) return `${id}: ${artifact} has no refresh contract`;
  return kind.read_every_hours > cadence ? `${id}: said to be read every ${kind.read_every_hours} hours, and ${artifact} is refreshed every ${cadence}` : null;
}

/**
 * Rows of the data health page that could stay current after their job had stopped. A limit is no shorter
 * than the time between two reads, and no longer than outOfDateAfter allows. The time between reads is the
 * one the source's own refresh contract gives, where it has one.
 */
export const kindLimitProblems = ({ kinds, contracts, cadences }) => [
  ...Object.entries(kinds).map(([id, kind]) => limitProblem(id, kind)),
  ...contracts.map(([id, artifact]) => scheduleProblem(id, artifact, kinds[id], cadences[artifact])),
].filter(Boolean);

/** Each row with the refresh contract of the file it dates: the ones asked by name, and those behind the connector's answers. */
function contractsOf(readings, cadences) {
  const asked = readings.flatMap((reading) => Object.entries(reading.members || reading.datasets || {}))
    .filter(([dataset]) => cadences[dataset]).map(([dataset, kind]) => [kind, dataset]);
  return [...asked, ...Object.entries(ANSWERED_FROM)];
}

export function readInputs(root = ROOT) {
  const json = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
  const files = execFileSync("git", ["ls-files", "-z", ...CODE], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0")
    .filter((file) => /\.m?js$/.test(file) && !/(^|\/)tests?\/|\.test\./.test(file) && !file.startsWith("site/data/") && existsSync(join(root, file)));
  const registry = json(REGISTRY);
  const firstClass = json("site/data/source_contracts.json").first_class_artifacts;
  const cadences = Object.fromEntries(firstClass.map((row) => [row.id, row.normal_refresh_cadence_hours]));
  const text = (file) => (existsSync(join(root, file)) ? readFileSync(join(root, file), "utf8") : "");
  return {
    named: namedDataFiles(files.map((file) => [file, readFileSync(join(root, file), "utf8")])),
    declared: registry.served_files?.files || {},
    jobs: registry.served_files?.jobs || {},
    artifacts: firstClass.map((row) => strip(row.public_artifact_path)),
    generated: json("warehouse/derived_json_build_manifest.json").generated_families.flatMap((family) => family.output_paths.map(strip)),
    steps: Object.fromEntries(registry.rebuild_sequence.map((step) => [step.id, [...new Set([...(step.covers || []), ...step.command.filter((part) => /\.mjs$/.test(part))])].map(text)])),
    readings: RECORD_DATE_READINGS,
    kinds: RECORD_KINDS,
    cadences,
    contracts: contractsOf(RECORD_DATE_READINGS, cadences),
  };
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  const inputs = readInputs();
  const problems = [...servedFileProblems(inputs), ...kindLimitProblems(inputs)];
  if (process.argv.includes("--list")) for (const [path, row] of Object.entries(inputs.declared)) console.log(`${row.kept}\t${path}\t${row.job || row.step || row.reason}`);
  if (problems.length) {
    console.error(`${problems.length} served data file(s) or rows can go stale unseen:\n${problems.map((line) => `  ${line}`).join("\n")}`);
    console.error(`Give each file a job and a data health row, or declare it in ${REGISTRY}.`);
    process.exit(1);
  }
  console.log(`served files: ${inputs.named.size} read, ${Object.keys(inputs.declared).length} declared, none left out, ${NOT_REFRESHED.length} that no job reads again`);
}
