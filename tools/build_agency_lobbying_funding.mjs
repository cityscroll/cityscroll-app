#!/usr/bin/env node
// Per-agency lobbying and City Council funding counts for agency pages.
//
//   node tools/build_agency_lobbying_funding.mjs
//   node tools/build_agency_lobbying_funding.mjs --check
//   node tools/build_agency_lobbying_funding.mjs --out <file>
//
// Reads the lobbying filing shards, the client-to-vendor links, Council
// funding by agency, and award rows. Writes one JSON file under 1 MiB.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { resolveAgencyIdentity } from "../site/agency_identity.mjs";

const lobbyTargetModule = new URL("../entity_resolution/officials/lobby_targets.mjs", import.meta.url);
const lobbySubjectModule = new URL("../entity_resolution/officials/lobby_subjects.mjs", import.meta.url);
const vendorStemModule = new URL("../entity_resolution/normalizers/vendor_stem.mjs", import.meta.url);
const { parseTypedLobbyTargets } = await import(lobbyTargetModule.href);
const { parseLobbySubjects } = await import(lobbySubjectModule.href);
const { vendorStem } = await import(vendorStemModule.href);

export const SCHEMA = "cityscroll.agency_lobbying_funding.v1";
export const SCHEMA_VERSION = 1;
export const OUTPUT_RELATIVE = "site/data/agency_lobbying_funding_by_agency.json";
export const MAX_FILE_BYTES = 1024 * 1024;
export const LOBBYING_YEAR_COUNT = 3;
export const COUNCIL_YEAR_COUNT = 3;
export const PROGRAM_LIMIT = 5;

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const compare = (a, b) => String(a).localeCompare(String(b));

function day(value, label) {
  const match = String(value || "").match(/\d{4}-\d{2}-\d{2}/);
  if (!match) throw new Error(`${label} as-of date is required`);
  return match[0];
}

function reportYear(filing) {
  const year = Number(filing?.report_year);
  return Number.isInteger(year) && year >= 1900 && year <= 2200 ? year : null;
}

function typedTargets(filing, field, rawField) {
  if (Array.isArray(filing?.[field])) return filing[field];
  return parseTypedLobbyTargets(filing?.[rawField]);
}

function subjectList(filing, field, rawField) {
  if (Array.isArray(filing?.[field])) return filing[field];
  return parseLobbySubjects(filing?.[rawField]);
}

export function agencyIdsOnFiling(filing) {
  const ids = new Set();
  for (const target of [
    ...typedTargets(filing, "lobbyist_typed_targets", "lobbyist_targets"),
    ...typedTargets(filing, "periodic_typed_targets", "periodic_targets"),
  ]) {
    if (target?.kind === "agency" && target.agency?.canonical_id) ids.add(target.agency.canonical_id);
  }
  return ids;
}

export function subjectKeysOnFiling(filing) {
  const keys = new Set();
  for (const subject of [
    ...subjectList(filing, "lobbyist_subjects", "lobbyist_activities"),
    ...subjectList(filing, "periodic_subjects", "periodic_activities"),
  ]) {
    if (subject?.key === "budget" || subject?.key === "procurement") keys.add(subject.key);
  }
  return keys;
}

function agencyIdForAward(row) {
  const explicit = String(row?.agency_id || "").trim();
  if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(explicit)) return explicit;
  const resolved = resolveAgencyIdentity(row?.agency_name || row?.agency || "", { lobbyingShortNames: true });
  return resolved?.matched ? resolved.canonical_id : null;
}

export function lobbyingWindow(organizations) {
  const years = new Set();
  for (const filings of Object.values(organizations || {})) {
    for (const filing of filings || []) {
      const year = reportYear(filing);
      if (year) years.add(year);
    }
  }
  const newest = [...years].sort((a, b) => b - a).slice(0, LOBBYING_YEAR_COUNT);
  if (!newest.length) return { from_year: null, to_year: null, years: new Set() };
  return {
    from_year: Math.min(...newest),
    to_year: Math.max(...newest),
    years: new Set(newest),
  };
}

export function councilForAgency(rows) {
  const byYear = new Map();
  for (const row of rows) {
    const year = Number(row?.fiscal_year);
    if (!Number.isInteger(year)) continue;
    const current = byYear.get(year);
    if (!current || Number(row.dollars || 0) > Number(current.dollars || 0)) byYear.set(year, row);
  }
  return [...byYear.values()]
    .sort((a, b) => b.fiscal_year - a.fiscal_year)
    .slice(0, COUNCIL_YEAR_COUNT)
    .map((row) => ({
      fiscal_year: row.fiscal_year,
      awards: Number(row.awards) || 0,
      amount: row.dollars == null ? null : Number(row.dollars),
      organizations: Number(row.organizations) || 0,
      median_amount: row.median_award == null ? null : Number(row.median_award),
      top_programs: [...(row.largest_programs || row.top_programs || [])]
        .map((program) => ({
          name: String(program.program_name || program.name || "").trim(),
          awards: Number(program.awards) || 0,
          amount: Number(program.dollars ?? program.amount) || 0,
        }))
        .filter((program) => program.name)
        .sort((a, b) => b.amount - a.amount || compare(a.name, b.name))
        .slice(0, PROGRAM_LIMIT),
    }));
}

/**
 * Build the per-agency file. An agency with no naming organizations and no
 * Council funding rows is left out.
 */
export function buildAgencyLobbyingFunding({
  organizations = {},
  links = [],
  awards = [],
  councilRows = [],
  asOf,
} = {}) {
  const dates = {
    lobbying: day(asOf?.lobbying, "lobbying"),
    council_funding: day(asOf?.council_funding, "council funding"),
    awards: day(asOf?.awards, "awards"),
  };
  const window = lobbyingWindow(organizations);
  const stemsByOrg = new Map();
  const filingStems = new Set();
  for (const link of links || []) {
    const orgKey = String(link?.org_key || "");
    const stem = String(link?.vendor_stem || "");
    if (!orgKey || !stem) continue;
    filingStems.add(stem);
    if (!stemsByOrg.has(orgKey)) stemsByOrg.set(orgKey, new Set());
    stemsByOrg.get(orgKey).add(stem);
  }

  const awardStems = new Map();
  for (const row of awards || []) {
    const agencyId = agencyIdForAward(row);
    const stem = vendorStem(row?.vendor_name || row?.vendor || "");
    if (!agencyId || !stem) continue;
    if (!awardStems.has(agencyId)) awardStems.set(agencyId, new Set());
    awardStems.get(agencyId).add(stem);
  }

  const naming = new Map();
  for (const [orgKey, filings] of Object.entries(organizations || {})) {
    for (const filing of filings || []) {
      const year = reportYear(filing);
      if (!year || !window.years.has(year)) continue;
      const subjects = subjectKeysOnFiling(filing);
      for (const agencyId of agencyIdsOnFiling(filing)) {
        if (!naming.has(agencyId)) naming.set(agencyId, new Map());
        const orgs = naming.get(agencyId);
        const flags = orgs.get(orgKey) || { budget: false, procurement: false };
        if (subjects.has("budget")) flags.budget = true;
        if (subjects.has("procurement")) flags.procurement = true;
        orgs.set(orgKey, flags);
      }
    }
  }

  const councilByAgency = new Map();
  for (const row of councilRows || []) {
    const agencyId = String(row?.agency_id || "");
    if (!agencyId) continue;
    if (!councilByAgency.has(agencyId)) councilByAgency.set(agencyId, []);
    councilByAgency.get(agencyId).push(row);
  }

  const agencies = {};
  const ids = new Set([...naming.keys(), ...councilByAgency.keys()]);
  for (const agencyId of [...ids].sort(compare)) {
    const orgs = naming.get(agencyId) || new Map();
    const council = councilForAgency(councilByAgency.get(agencyId) || []);
    if (!orgs.size && !council.length) continue;
    const recipients = awardStems.get(agencyId) || new Set();
    let withAward = 0;
    let budget = 0;
    let procurement = 0;
    for (const [orgKey, flags] of orgs) {
      const stems = stemsByOrg.get(orgKey);
      if (stems && [...stems].some((stem) => recipients.has(stem))) withAward += 1;
      if (flags.budget) budget += 1;
      if (flags.procurement) procurement += 1;
    }
    let recipientsFiling = 0;
    for (const stem of recipients) if (filingStems.has(stem)) recipientsFiling += 1;
    const entry = { as_of: dates };
    if (orgs.size) {
      entry.lobbying = {
        window: { from_year: window.from_year, to_year: window.to_year },
        organizations_naming_agency: orgs.size,
        of_those_with_award_from_agency: withAward,
        award_recipients: recipients.size,
        award_recipients_filing_lobbying_reports: recipientsFiling,
        subjects: { budget, procurement },
      };
    }
    if (council.length) entry.council_funding = council;
    agencies[agencyId] = entry;
  }

  const document = {
    schema_version: SCHEMA_VERSION,
    schema: SCHEMA,
    agencies,
  };
  const bytes = Buffer.from(`${JSON.stringify(document)}\n`);
  if (bytes.length > MAX_FILE_BYTES) {
    throw new Error(`${OUTPUT_RELATIVE} is ${bytes.length} bytes, over the ${MAX_FILE_BYTES}-byte limit`);
  }
  return { document, bytes };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function loadAgencyLobbyingFundingInputs(root = ROOT) {
  const filingsDir = join(root, "site/data/lobbying_filings");
  const manifest = readJson(join(filingsDir, "manifest.json"));
  const organizations = {};
  for (const shard of manifest.shards || []) {
    const body = readJson(join(filingsDir, shard.path));
    Object.assign(organizations, body.organizations || {});
  }
  const linksDoc = readJson(join(filingsDir, "client_vendor_links.json"));
  const fundingDir = join(root, "site/data/council_expense_funding");
  const fundingManifest = readJson(join(fundingDir, "manifest.json"));
  const councilRows = readJson(join(fundingDir, "by_agency.json"));
  const awardsPath = join(root, "site/data/ocp_awards_warehouse_lookup.json");
  const awardsDoc = existsSync(awardsPath) ? readJson(awardsPath) : { rows: [] };
  const awardsAsOf = awardsDoc.materialized_at || awardsDoc.generated_at || manifest.as_of;
  return {
    organizations,
    links: linksDoc.links || [],
    awards: awardsDoc.rows || [],
    councilRows,
    asOf: {
      lobbying: manifest.as_of,
      council_funding: fundingManifest.observed_at,
      awards: awardsAsOf,
    },
  };
}

function main() {
  const { values } = parseArgs({ options: {
    check: { type: "boolean" },
    out: { type: "string" },
  } });
  const built = buildAgencyLobbyingFunding(loadAgencyLobbyingFundingInputs(ROOT));
  const out = values.out || join(ROOT, OUTPUT_RELATIVE);
  if (values.check) {
    const current = readFileSync(out);
    if (!current.equals(built.bytes)) {
      throw new Error(`${out} does not match the lobbying and Council funding inputs`);
    }
    console.log("agency lobbying funding ok");
    return;
  }
  writeFileSync(out, built.bytes);
  console.log(JSON.stringify({
    agencies: Object.keys(built.document.agencies).length,
    bytes: built.bytes.length,
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
