// Build and read the retained Council expense funding files.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { officialEntityId } from "../../entity_resolution/officials/index.mjs";
import { foldPersonText } from "../../entity_resolution/officials/person_name.mjs";
import { orgKeyPreferringVendorStem } from "../../entity_resolution/officials/org_resolve.mjs";
import { resolveAgencyIdentity } from "../../site/agency_identity.mjs";

export const SOURCE_ID = "council-expense-funding";
export const FUNDING_DIR = "site/data/council_expense_funding";
export const MANIFEST_SCHEMA = "cityscroll.council_expense_funding.v1";
export const MAX_FILE_BYTES = 24 * 1024 * 1024;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const dollars = (cents) => cents / 100;
const sponsorKey = (name) => foldPersonText(name).replace(/[.,]/g, " ").replace(/\s+/g, " ").trim();
// Schedule C identifies DHMH as budget agency 816 and DSS/HRA as 069.
const AGENCY_LABELS = new Map([["DHMH", "DOHMH"], ["DSS/HRA", "HRA"]]);

function indexSponsors(people, fiscalYear) {
  const keys = new Map();
  const start = `${fiscalYear - 1}-07-01`;
  const end = `${fiscalYear}-06-30`;
  for (const [personId, person] of Object.entries(people.by_person_id)) {
    if (!/^\d+$/.test(personId)) continue;
    const officialId = officialEntityId({ personId });
    for (const term of person.terms || []) {
      if (!term.name || !term.term_start || !term.term_end || term.term_start > end || term.term_end < start) continue;
      const full = sponsorKey(term.name).replace(/ (?:JR|SR|II|III|IV)$/, "");
      const words = full.split(" ");
      if (words.length < 2) continue;
      // The disclosure usually prints a surname, sometimes with a first initial.
      const surname = words.slice(1).join(" ").match(/(?:^| )((?:(?:DE|LA|DEL|LOS|VAN|VON) )*\S+)$/)?.[1];
      for (const label of [full, surname, `${words[0][0]} ${surname}`, `${surname} ${words[0][0]}`]) {
        if (!keys.has(label)) keys.set(label, new Set());
        keys.get(label).add(officialId);
      }
    }
  }
  return keys;
}

function groupFor(groups, key, fields) {
  const id = JSON.stringify([key, fields.fiscal_year]);
  if (!groups.has(id)) groups.set(id, { fields, awards: 0, withAmount: 0, cents: 0, orgs: new Set() });
  return groups.get(id);
}

function tally(group, row, cents) {
  group.awards += 1;
  if (cents != null) {
    group.withAmount += 1;
    group.cents += cents;
  }
  if (row.org_key) group.orgs.add(row.org_key);
}

function groupSummary(group) {
  return {
    ...group.fields,
    awards: group.awards,
    awards_with_amount: group.withAmount,
    dollars: group.withAmount ? dollars(group.cents) : null,
    organizations: group.orgs.size,
  };
}

function median(amounts) {
  amounts.sort((a, b) => a - b);
  const mid = Math.floor(amounts.length / 2);
  if (!amounts.length) return null;
  return dollars(amounts.length % 2 ? amounts[mid] : (amounts[mid - 1] + amounts[mid]) / 2);
}

/** Keep one record per award row. Organization keys come exclusively from names. */
export function buildCouncilExpenseFunding({ workbooks, people, observedAt }) {
  const shards = new Map();
  const members = new Map();
  const agencies = new Map();
  const agencyIdentities = new Map();
  const manifest = {
    schema: MANIFEST_SCHEMA,
    source_id: SOURCE_ID,
    observed_at: observedAt,
    person_roster_retrieved_at: people.retrieved_at ?? null,
    files: [],
    rows: 0,
    awards_with_amount: 0,
    dollars: null,
    blank_sponsor_rows: 0,
    unresolved: { sponsor: 0, agency: 0, organization: 0 },
  };
  let totalCents = 0;
  for (const { fiscalYear, rows, ...workbook } of workbooks) {
    const sponsors = indexSponsors(people, fiscalYear);
    let yearCents = 0;
    let yearAmounts = 0;
    let blankSponsorRows = 0;
    const unresolved = { sponsor: 0, agency: 0, organization: 0 };
    for (const { amount_cents: cents, ...printed } of rows) {
      const { council_member, agency, legal_name, program_name } = printed;
      const label = sponsorKey(council_member);
      const matches = sponsors.get(label);
      const sponsor_official_id = matches?.size === 1 ? [...matches][0] : null;
      if (!agencyIdentities.has(agency)) {
        const sourceAlias = AGENCY_LABELS.get(agency?.trim().toUpperCase());
        agencyIdentities.set(agency, resolveAgencyIdentity(sourceAlias ?? agency, { lobbyingShortNames: true }));
      }
      const resolved = agencyIdentities.get(agency);
      const agency_id = resolved?.matched ? resolved.canonical_id : null;
      const agency_name = agency_id ? resolved.canonical_name : null;
      const org_key = orgKeyPreferringVendorStem(legal_name);
      const row = { ...printed, amount: cents == null ? null : dollars(cents), sponsor_official_id, agency_id, agency_name, org_key };
      if (cents != null) {
        yearCents += cents;
        yearAmounts += 1;
      }

      if (!label) blankSponsorRows += 1;
      else if (!sponsor_official_id) unresolved.sponsor += 1;
      if (!agency_id) unresolved.agency += 1;
      if (!org_key) unresolved.organization += 1;

      const bucket = sha256(org_key ?? "").slice(0, 2);
      if (!shards.has(bucket)) shards.set(bucket, []);
      shards.get(bucket).push(row);

      if (sponsor_official_id) {
        tally(groupFor(members, sponsor_official_id, { fiscal_year: fiscalYear, official_id: sponsor_official_id }), row, cents);
      }
      const group = groupFor(agencies, [agency_id, agency_id ? null : agency], {
        fiscal_year: fiscalYear, agency_id, agency_name: agency_name ?? agency,
      });
      tally(group, row, cents);
      group.amounts ??= [];
      group.programs ??= new Map();
      if (cents != null) group.amounts.push(cents);
      if (program_name?.trim()) {
        const program = groupFor(group.programs, program_name, { program_name, fiscal_year: fiscalYear });
        tally(program, row, cents);
      }
    }
    totalCents += yearCents;
    if (!Number.isSafeInteger(yearCents) || !Number.isSafeInteger(totalCents)) throw new Error("award totals exceed exact cent precision");
    manifest.files.push({
      fiscal_year: fiscalYear, ...workbook, rows: rows.length,
      awards_with_amount: yearAmounts, dollars: yearAmounts ? dollars(yearCents) : null,
      blank_sponsor_rows: blankSponsorRows, unresolved,
    });
    manifest.rows += rows.length;
    manifest.awards_with_amount += yearAmounts;
    manifest.blank_sponsor_rows += blankSponsorRows;
    for (const field of Object.keys(unresolved)) manifest.unresolved[field] += unresolved[field];
  }
  if (manifest.awards_with_amount) manifest.dollars = dollars(totalCents);

  const files = new Map();
  function add(file, value) {
    const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
    if (bytes.length > MAX_FILE_BYTES) throw new Error(`${file} exceeds the file size limit`);
    files.set(file, bytes);
    return { path: file, bytes: bytes.length, sha256: sha256(bytes) };
  }
  manifest.shards = [...shards].sort(([a], [b]) => compare(a, b)).map(([bucket, rows]) => ({
    ...add(`org-${bucket}.json`, rows), rows: rows.length,
  }));
  const byMember = [...members.values()].map(groupSummary).sort((a, b) =>
    a.fiscal_year - b.fiscal_year || compare(a.official_id, b.official_id));
  const byAgency = [...agencies.values()].map((group) => ({
    ...groupSummary(group),
    median_award: median(group.amounts),
    largest_programs: [...group.programs.values()]
      .filter((program) => program.withAmount)
      .sort((a, b) => b.cents - a.cents || compare(a.fields.program_name, b.fields.program_name))
      .slice(0, 10)
      .map((program) => ({
        program_name: program.fields.program_name, awards: program.awards, dollars: dollars(program.cents),
      })),
  })).sort((a, b) => a.fiscal_year - b.fiscal_year || compare(a.agency_name, b.agency_name));
  manifest.by_member = add("by_member.json", byMember);
  manifest.by_agency = add("by_agency.json", byAgency);
  add("manifest.json", manifest);
  return { manifest, files };
}

function readMember(directory, entry, filenamePattern) {
  if (!filenamePattern.test(entry?.path)) throw new Error("unexpected Council expense funding file name");
  const bytes = readFileSync(join(directory, entry.path));
  if (bytes.length > MAX_FILE_BYTES || bytes.length !== entry.bytes || sha256(bytes) !== entry.sha256) {
    throw new Error(`Council expense funding file failed integrity verification: ${entry.path}`);
  }
  const rows = JSON.parse(bytes);
  if (!Array.isArray(rows)) throw new Error(`expected rows in ${entry.path}`);
  return rows;
}

export function readCouncilExpenseFunding(directory) {
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  if (manifest.schema !== MANIFEST_SCHEMA || manifest.source_id !== SOURCE_ID || !(manifest.rows > 0)
    || !manifest.files?.length || !manifest.shards?.length) throw new Error("invalid Council expense funding manifest");
  const seen = new Set();
  const rows = [];
  for (const entry of manifest.shards) {
    const shard = readMember(directory, entry, /^org-[a-f0-9]{2}\.json$/);
    if (seen.has(entry.path) || shard.length !== entry.rows
      || shard.some(({ org_key }) => `org-${sha256(org_key ?? "").slice(0, 2)}.json` !== entry.path)) {
      throw new Error(`invalid Council expense funding organization shard: ${entry.path}`);
    }
    seen.add(entry.path);
    for (const row of shard) rows.push(row);
  }
  const years = new Map();
  const sourceRows = new Set();
  for (const row of rows) {
    const cell = `${row.fiscal_year}:${row.source_row}`;
    if (sourceRows.has(cell)) throw new Error(`repeated Council expense funding worksheet row: ${cell}`);
    sourceRows.add(cell);
    if (!years.has(row.fiscal_year)) years.set(row.fiscal_year, { rows: 0, withAmount: 0, cents: 0 });
    const year = years.get(row.fiscal_year);
    year.rows += 1;
    if (row.amount != null) {
      year.withAmount += 1;
      year.cents += Math.round(row.amount * 100);
    }
  }
  let totalCents = 0;
  let totalAmounts = 0;
  for (const file of manifest.files) {
    const year = years.get(file.fiscal_year);
    if (!year || year.rows !== file.rows || year.withAmount !== file.awards_with_amount
      || (year.withAmount ? dollars(year.cents) : null) !== file.dollars || !/^[a-f0-9]{64}$/.test(file.sha256)) {
      throw new Error(`Council expense funding fiscal ${file.fiscal_year} totals differ from the manifest`);
    }
    totalCents += year.cents;
    totalAmounts += year.withAmount;
    years.delete(file.fiscal_year);
  }
  if (rows.length !== manifest.rows || years.size || totalAmounts !== manifest.awards_with_amount
    || (totalAmounts ? dollars(totalCents) : null) !== manifest.dollars) {
    throw new Error("Council expense funding shard totals differ from the manifest");
  }
  return {
    manifest, rows,
    byMember: readMember(directory, manifest.by_member, /^by_member\.json$/),
    byAgency: readMember(directory, manifest.by_agency, /^by_agency\.json$/),
  };
}
