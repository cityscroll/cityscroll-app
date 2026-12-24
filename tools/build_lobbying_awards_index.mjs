#!/usr/bin/env node
// Per-organization index joining City Clerk lobbying filings, City Record
// award notices, and City Council expense funding for the lobbying-and-awards
// browse view.
//
//   node tools/build_lobbying_awards_index.mjs
//   node tools/build_lobbying_awards_index.mjs --check
//   node tools/build_lobbying_awards_index.mjs --out <dir>
//
// Writes a manifest and one or more JSON parts under
// site/data/lobbying_awards_index/, staying under the Pages file size limit.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { resolveAgencyIdentity } from "../site/agency_identity.mjs";
import {
  compensationCents,
  LOBBYING_FILINGS_DATASET_ID,
  LOBBYING_FILINGS_DIR,
  MANIFEST_FILE as LOBBYING_MANIFEST_FILE,
  MAX_FILE_BYTES as PAGES_MAX_FILE_BYTES,
} from "./lib/lobbying_filings.mjs";

const lobbyTargetModule = new URL("../entity_resolution/officials/lobby_targets.mjs", import.meta.url);
const lobbySubjectModule = new URL("../entity_resolution/officials/lobby_subjects.mjs", import.meta.url);
const vendorStemModule = new URL("../entity_resolution/normalizers/vendor_stem.mjs", import.meta.url);
const { parseTypedLobbyTargets } = await import(lobbyTargetModule.href);
const { parseLobbySubjects } = await import(lobbySubjectModule.href);
const { vendorStem } = await import(vendorStemModule.href);

export const SCHEMA = "cityscroll.lobbying_awards_index.v1";
export const SCHEMA_VERSION = 1;
export const MANIFEST_SCHEMA = "cityscroll.lobbying_awards_index_manifest.v1";
export const PART_SCHEMA = "cityscroll.lobbying_awards_index_part.v1";
export const OUTPUT_DIR = "site/data/lobbying_awards_index";
export const MANIFEST_FILE = "manifest.json";
export const COUNCIL_FUNDING_DIR = "site/data/council_expense_funding";
export const OUTLIER_THRESHOLD_DOLLARS = 20_000_000_000;
export const MAX_FILE_BYTES = PAGES_MAX_FILE_BYTES;

export const LOBBYING_SOURCE_URL = `https://data.cityofnewyork.us/d/${LOBBYING_FILINGS_DATASET_ID}`;
export const AWARDS_SOURCE_URL = "https://data.cityofnewyork.us/d/dg92-zbpx";
export const COUNCIL_FUNDING_SOURCE_URL = "https://rnd.council.nyc.gov/expense_funding/";

export const SUBJECT_LABELS = Object.freeze({
  budget: "Budget",
  procurement: "Procurement",
  local_legislation: "Local legislation",
  real_property: "Real property",
  board_or_commission: "Board or commission",
  rule: "Rule",
  resolution: "Resolution",
  state_issue: "State issue",
  oversight_hearing: "Oversight hearing",
});

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");
const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
const centsToDollars = (cents) => Math.round(cents) / 100;

function requireIsoDay(value, label) {
  const match = String(value || "").match(/\d{4}-\d{2}-\d{2}/);
  if (!match) throw new Error(`${label} as-of date is required`);
  return match[0];
}

function parseYear(value) {
  const match = String(value ?? "").match(/\b(19\d{2}|20\d{2}|21\d{2})\b/);
  if (!match) return null;
  const year = Number(match[1]);
  return Number.isInteger(year) && year >= 1900 && year <= 2200 ? year : null;
}

function parseDollarAmount(value) {
  if (value == null || value === "") return null;
  const raw = String(value).replace(/[$,\s]/g, "");
  if (!raw || !/^-?\d+(?:\.\d+)?$/.test(raw)) return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

function typedTargets(filing, field, rawField) {
  if (Array.isArray(filing?.[field])) return filing[field];
  return parseTypedLobbyTargets(filing?.[rawField]);
}

function subjectList(filing, field, rawField) {
  if (Array.isArray(filing?.[field])) return filing[field];
  return parseLobbySubjects(filing?.[rawField]);
}

function resolveAgency(value, explicitId = "") {
  const explicit = clean(explicitId);
  if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(explicit)) {
    const resolved = resolveAgencyIdentity(explicit, { lobbyingShortNames: true });
    return { id: explicit, name: resolved?.canonical_name || clean(value) || explicit };
  }
  const text = clean(value);
  if (!text) return null;
  const resolved = resolveAgencyIdentity(text, { lobbyingShortNames: true });
  if (resolved?.matched && resolved.canonical_id) {
    return { id: resolved.canonical_id, name: resolved.canonical_name || text };
  }
  return null;
}

function awardCategory(row) {
  return clean(row?.category_description || row?.category || row?.award_category || row?.section_name || "");
}

function isAwardNotice(row) {
  const kind = clean(row?.type_of_notice_description);
  return !kind || /\baward\b/i.test(kind);
}

function bumpBucket(map, key, noticesDelta, centsDelta) {
  const existing = map.get(key) || { notices: 0, cents: 0 };
  existing.notices += noticesDelta;
  existing.cents += centsDelta;
  map.set(key, existing);
}

function addAgencyFacet(agencyNames, agency) {
  if (!agency?.id) return;
  if (!agencyNames.has(agency.id) && agency.name) agencyNames.set(agency.id, agency.name);
}

/**
 * Build the per-organization lobbying, awards, and Council funding index.
 * Returns { manifest, rows, files } where files maps relative paths to Buffers.
 */
export function buildLobbyingAwardsIndex({
  organizations = {},
  clients = [],
  links = [],
  awards = [],
  councilRows = [],
  asOf,
  maxFileBytes = MAX_FILE_BYTES,
} = {}) {
  const dates = {
    lobbying: requireIsoDay(asOf?.lobbying, "lobbying"),
    awards: requireIsoDay(asOf?.awards, "awards"),
    council_funding: requireIsoDay(asOf?.council_funding, "council funding"),
  };
  const sortedObject = (entries) =>
    Object.fromEntries([...entries].sort(([a], [b]) => compare(String(a), String(b))));
  const materializeBuckets = (map) =>
    sortedObject(
      [...map.entries()].map(([key, bucket]) => [
        key,
        { notices: bucket.notices, dollars: centsToDollars(bucket.cents) },
      ]),
    );

  const clientMetaByOrg = new Map();
  for (const client of clients || []) {
    if (client?.org_key) clientMetaByOrg.set(client.org_key, client);
  }

  const agencyNames = new Map();
  const linksByOrg = new Map();
  const orgsByStem = new Map();
  for (const link of links || []) {
    const orgKey = clean(link?.org_key);
    const stem = clean(link?.vendor_stem);
    const method = clean(link?.method);
    if (!orgKey || !stem) continue;
    if (!linksByOrg.has(orgKey)) linksByOrg.set(orgKey, { stems: new Set(), methods: new Set() });
    const group = linksByOrg.get(orgKey);
    group.stems.add(stem);
    if (method) group.methods.add(method);
    if (!orgsByStem.has(stem)) orgsByStem.set(stem, new Set());
    orgsByStem.get(stem).add(orgKey);
  }

  const awardsByStem = new Map();
  const excludedOutliers = [];
  const awardCategories = new Set();
  for (const row of awards || []) {
    if (!isAwardNotice(row)) continue;
    const stem = vendorStem(row?.vendor_name || row?.vendor || "");
    const year = parseYear(row?.start_date || row?.award_year || row?.year);
    const category = awardCategory(row);
    const amount = parseDollarAmount(row?.contract_amount ?? row?.amount);
    const agency = resolveAgency(row?.agency_name || row?.agency || "", row?.agency_id || "");
    const isOutlier = amount != null && amount > OUTLIER_THRESHOLD_DOLLARS;

    if (isOutlier) {
      excludedOutliers.push({
        request_id: clean(row?.request_id) || null,
        vendor_name: clean(row?.vendor_name || row?.vendor) || null,
        vendor_stem: stem || null,
        agency_name: clean(row?.agency_name || row?.agency) || null,
        agency_id: agency?.id || null,
        start_date: clean(row?.start_date) || null,
        category: category || null,
        contract_amount: amount,
        linked_to_lobbying_org: Boolean(stem && orgsByStem.has(stem)),
        reason: "Exceeds $20,000,000,000 outlier threshold",
      });
    }

    if (!stem) continue;
    if (orgsByStem.has(stem)) {
      if (category) awardCategories.add(category);
      if (agency) addAgencyFacet(agencyNames, agency);
    }

    if (!awardsByStem.has(stem)) {
      awardsByStem.set(stem, {
        notices: 0,
        cents: 0,
        byYear: new Map(),
        byCategory: new Map(),
        byYearCategory: new Map(),
        agencies: new Set(),
      });
    }
    const tally = awardsByStem.get(stem);
    const cents = amount != null && !isOutlier ? Math.round(amount * 100) : 0;
    tally.notices += 1;
    tally.cents += cents;
    if (year != null) {
      const yearKey = String(year);
      bumpBucket(tally.byYear, yearKey, 1, cents);
      if (category) {
        if (!tally.byYearCategory.has(yearKey)) tally.byYearCategory.set(yearKey, new Map());
        bumpBucket(tally.byYearCategory.get(yearKey), category, 1, cents);
      }
    }
    if (category) bumpBucket(tally.byCategory, category, 1, cents);
    if (agency?.id) tally.agencies.add(agency.id);
  }
  excludedOutliers.sort(
    (a, b) =>
      compare(String(a.request_id || ""), String(b.request_id || "")) ||
      compare(String(a.vendor_stem || ""), String(b.vendor_stem || "")) ||
      compare(String(a.start_date || ""), String(b.start_date || "")),
  );

  const councilByKey = new Map();
  let sequence = 0;
  for (const row of councilRows || []) {
    sequence += 1;
    const fiscalYear = parseYear(row?.fiscal_year);
    const orgKey = clean(row?.org_key);
    const legalStem = vendorStem(row?.legal_name || "");
    const amount = parseDollarAmount(row?.amount);
    const agency = resolveAgency(row?.agency_name || row?.agency || "", row?.agency_id || "");
    const rowId = row?.source_row != null && fiscalYear != null
      ? `${fiscalYear}:${row.source_row}`
      : `seq:${sequence}`;
    const entry = {
      rowId,
      fiscalYear,
      cents: amount != null ? Math.round(amount * 100) : 0,
      agency,
    };
    const keys = new Set([orgKey, legalStem].filter(Boolean));
    for (const key of keys) {
      if (!councilByKey.has(key)) councilByKey.set(key, []);
      councilByKey.get(key).push(entry);
    }
    if (agency) addAgencyFacet(agencyNames, agency);
  }

  const reportYears = new Set();
  const activeSubjects = new Set();
  const activeAgencies = new Set();
  const rows = [];

  for (const orgKey of Object.keys(organizations || {}).sort(compare)) {
    const filings = organizations[orgKey];
    if (!Array.isArray(filings) || !filings.length) continue;
    const clientMeta = clientMetaByOrg.get(orgKey);
    const names = new Map();
    const industries = new Set();
    const years = new Set();
    const compByYearCents = new Map();
    const firms = new Set();
    const agencies = new Set();
    const subjects = new Set();

    if (clientMeta?.display_name) names.set(clean(clientMeta.display_name), 1000);
    for (const ind of clientMeta?.industries || []) {
      const cleaned = clean(ind);
      if (cleaned) industries.add(cleaned);
    }

    for (const filing of filings) {
      const clientName = clean(filing?.client_name);
      if (clientName) names.set(clientName, (names.get(clientName) || 0) + 1);
      const industry = clean(filing?.client_industry);
      if (industry) industries.add(industry);
      const year = parseYear(filing?.report_year);
      if (year != null) years.add(year);
      const cents = compensationCents(filing?.compensation_total);
      if (cents != null && year != null) {
        const yearKey = String(year);
        compByYearCents.set(yearKey, (compByYearCents.get(yearKey) || 0) + cents);
      }
      const firm = clean(filing?.lobbyist_name);
      if (firm) firms.add(firm);
      for (const target of [
        ...typedTargets(filing, "lobbyist_typed_targets", "lobbyist_targets"),
        ...typedTargets(filing, "periodic_typed_targets", "periodic_targets"),
      ]) {
        if (target?.kind === "agency" && target.agency?.canonical_id) {
          const agency = {
            id: target.agency.canonical_id,
            name: clean(target.agency.canonical_name) || resolveAgency(target.agency.canonical_id)?.name || target.agency.canonical_id,
          };
          agencies.add(agency.id);
          addAgencyFacet(agencyNames, agency);
        }
      }
      for (const subject of [
        ...subjectList(filing, "lobbyist_subjects", "lobbyist_activities"),
        ...subjectList(filing, "periodic_subjects", "periodic_activities"),
      ]) {
        if (subject?.key && Object.hasOwn(SUBJECT_LABELS, subject.key)) {
          subjects.add(subject.key);
        }
      }
    }

    const displayName = [...names.entries()]
      .sort(([a, x], [b, y]) => y - x || compare(a, b))[0]?.[0] || orgKey;
    const sortedIndustries = [...industries].sort(compare);
    const sortedYears = [...years].sort((a, b) => a - b);

    const linkGroup = linksByOrg.get(orgKey);
    const stems = linkGroup ? [...linkGroup.stems].sort(compare) : [];
    const linkMethods = linkGroup ? [...linkGroup.methods].sort(compare) : [];

    let awardNotices = 0;
    let awardCents = 0;
    const awardByYear = new Map();
    const awardByCategory = new Map();
    const awardByYearCategory = new Map();
    const awardAgencies = new Set();
    for (const stem of stems) {
      const tally = awardsByStem.get(stem);
      if (!tally) continue;
      awardNotices += tally.notices;
      awardCents += tally.cents;
      for (const [year, bucket] of tally.byYear) bumpBucket(awardByYear, year, bucket.notices, bucket.cents);
      for (const [cat, bucket] of tally.byCategory) bumpBucket(awardByCategory, cat, bucket.notices, bucket.cents);
      for (const [year, cats] of tally.byYearCategory) {
        if (!awardByYearCategory.has(year)) awardByYearCategory.set(year, new Map());
        const dest = awardByYearCategory.get(year);
        for (const [cat, bucket] of cats) bumpBucket(dest, cat, bucket.notices, bucket.cents);
      }
      for (const agencyId of tally.agencies) awardAgencies.add(agencyId);
    }

    const seenCouncil = new Set();
    let councilAwards = 0;
    let councilCents = 0;
    const councilByFy = new Map();
    const councilAgencies = new Set();
    for (const key of [orgKey, ...stems]) {
      for (const entry of councilByKey.get(key) || []) {
        if (seenCouncil.has(entry.rowId)) continue;
        seenCouncil.add(entry.rowId);
        councilAwards += 1;
        councilCents += entry.cents;
        if (entry.fiscalYear != null) {
          const fy = String(entry.fiscalYear);
          const bucket = councilByFy.get(fy) || { awards: 0, cents: 0 };
          bucket.awards += 1;
          bucket.cents += entry.cents;
          councilByFy.set(fy, bucket);
        }
        if (entry.agency?.id) councilAgencies.add(entry.agency.id);
      }
    }

    const orgAgencies = [...agencies].sort(compare);
    const orgSubjects = [...subjects].sort(compare);
    const orgAwardAgencies = [...awardAgencies].sort(compare);
    const orgCouncilAgencies = [...councilAgencies].sort(compare);

    for (const year of sortedYears) reportYears.add(year);
    for (const subject of orgSubjects) activeSubjects.add(subject);
    for (const agencyId of [...orgAgencies, ...orgAwardAgencies, ...orgCouncilAgencies]) {
      activeAgencies.add(agencyId);
    }

    rows.push({
      org_key: orgKey,
      display_name: displayName,
      industry: sortedIndustries[0] || "",
      industries: sortedIndustries,
      report_years: sortedYears,
      compensation_by_year: sortedObject(
        [...compByYearCents.entries()].map(([year, cents]) => [year, centsToDollars(cents)]),
      ),
      firms: [...firms].sort(compare),
      agencies: orgAgencies,
      subjects: orgSubjects,
      vendor_stems: stems,
      link_method: linkMethods[0] || null,
      link_methods: linkMethods,
      awards: {
        notices: awardNotices,
        dollars: centsToDollars(awardCents),
        by_year: materializeBuckets(awardByYear),
        by_category: materializeBuckets(awardByCategory),
        by_year_category: sortedObject(
          [...awardByYearCategory.entries()].map(([year, cats]) => [year, materializeBuckets(cats)]),
        ),
        agencies: orgAwardAgencies,
      },
      council_funding: {
        awards: councilAwards,
        dollars: centsToDollars(councilCents),
        by_fiscal_year: sortedObject(
          [...councilByFy.entries()].map(([fy, bucket]) => [
            fy,
            { awards: bucket.awards, dollars: centsToDollars(bucket.cents) },
          ]),
        ),
        agencies: orgCouncilAgencies,
      },
    });
  }

  const parts = [];
  const files = new Map();
  const makePartBytes = (partIndex, batch) =>
    Buffer.from(
      `${JSON.stringify({
        schema_version: SCHEMA_VERSION,
        schema: PART_SCHEMA,
        part: partIndex,
        as_of: dates,
        rows: batch,
      })}\n`,
      "utf8",
    );
  let batch = [];
  let partIndex = 0;
  const flushPart = () => {
    const filename = `part-${String(partIndex).padStart(2, "0")}.json`;
    const bytes = makePartBytes(partIndex, batch);
    if (bytes.length > maxFileBytes) {
      throw new Error(`${filename} is ${bytes.length} bytes, over the ${maxFileBytes}-byte file limit`);
    }
    files.set(filename, bytes);
    parts.push({
      path: filename,
      sha256: sha256Hex(bytes),
      bytes: bytes.length,
      rows: batch.length,
    });
    partIndex += 1;
    batch = [];
  };
  for (const row of rows) {
    batch.push(row);
    if (batch.length > 1 && makePartBytes(partIndex, batch).length > maxFileBytes) {
      batch.pop();
      flushPart();
      batch.push(row);
    }
  }
  if (batch.length || !parts.length) flushPart();

  const manifest = {
    schema_version: SCHEMA_VERSION,
    schema: MANIFEST_SCHEMA,
    row_schema: SCHEMA,
    as_of: dates,
    sources: {
      lobbying: {
        name: "City Clerk lobbying reports",
        url: LOBBYING_SOURCE_URL,
        as_of: dates.lobbying,
      },
      awards: {
        name: "City Record Online award notices",
        url: AWARDS_SOURCE_URL,
        as_of: dates.awards,
      },
      council_funding: {
        name: "City Council expense funding",
        url: COUNCIL_FUNDING_SOURCE_URL,
        as_of: dates.council_funding,
      },
    },
    organization_count: rows.length,
    outlier_threshold_dollars: OUTLIER_THRESHOLD_DOLLARS,
    excluded_award_outliers: excludedOutliers,
    facets: {
      report_years: [...reportYears].sort((a, b) => a - b),
      award_categories: [...awardCategories].sort(compare),
      agencies: [...activeAgencies]
        .map((id) => ({ id, name: agencyNames.get(id) || resolveAgency(id)?.name || id }))
        .sort((a, b) => compare(a.name, b.name) || compare(a.id, b.id)),
      subjects: [...activeSubjects]
        .sort(compare)
        .map((key) => ({ key, label: SUBJECT_LABELS[key] || key })),
    },
    parts,
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  if (manifestBytes.length > maxFileBytes) {
    throw new Error(`${MANIFEST_FILE} is ${manifestBytes.length} bytes, over the ${maxFileBytes}-byte file limit`);
  }
  files.set(MANIFEST_FILE, manifestBytes);
  return { manifest, rows, files };
}

export function checkLobbyingAwardsIndexDir(outDir, maxFileBytes = MAX_FILE_BYTES) {
  const manifestPath = path.join(outDir, MANIFEST_FILE);
  if (!existsSync(manifestPath)) return [`missing ${MANIFEST_FILE}`];
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const findings = [];
  if (manifest.schema !== MANIFEST_SCHEMA) findings.push(`unexpected manifest schema ${manifest.schema}`);
  if (manifest.outlier_threshold_dollars !== OUTLIER_THRESHOLD_DOLLARS) {
    findings.push("manifest outlier threshold does not match the $20B rule");
  }
  let totalRows = 0;
  for (const part of manifest.parts || []) {
    const target = path.join(outDir, part?.path || "");
    if (!part?.path || !existsSync(target)) {
      findings.push(`missing ${part?.path || "(unnamed part)"}`);
      continue;
    }
    const bytes = readFileSync(target);
    if (bytes.length > maxFileBytes) findings.push(`${part.path} exceeds the file size limit`);
    if (bytes.length !== part.bytes || sha256Hex(bytes) !== part.sha256) {
      findings.push(`${part.path} does not match the manifest`);
    }
    totalRows += Number(part.rows) || 0;
  }
  if (totalRows !== manifest.organization_count) {
    findings.push("part row counts differ from manifest organization_count");
  }
  return findings;
}

export function writeLobbyingAwardsIndex(outDir, files) {
  const parent = path.dirname(outDir);
  mkdirSync(parent, { recursive: true });
  const staged = path.join(parent, `.${path.basename(outDir)}.staged-${process.pid}`);
  const retired = path.join(parent, `.${path.basename(outDir)}.retired-${process.pid}`);
  rmSync(staged, { recursive: true, force: true });
  rmSync(retired, { recursive: true, force: true });
  try {
    mkdirSync(staged, { recursive: true });
    for (const [relative, bytes] of files) {
      const dest = path.join(staged, relative);
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, bytes);
    }
    const hadPrevious = existsSync(outDir);
    if (hadPrevious) renameSync(outDir, retired);
    try {
      renameSync(staged, outDir);
    } catch (error) {
      if (hadPrevious) renameSync(retired, outDir);
      throw error;
    }
    rmSync(retired, { recursive: true, force: true });
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

export function loadLobbyingAwardsInputs(root = ROOT) {
  const filingsDir = path.join(root, LOBBYING_FILINGS_DIR);
  const manifest = readJson(path.join(filingsDir, LOBBYING_MANIFEST_FILE));
  const organizations = {};
  for (const shard of manifest.shards || []) {
    const body = readJson(path.join(filingsDir, shard.path));
    Object.assign(organizations, body.organizations || {});
  }
  const indexPath = path.join(filingsDir, manifest.index?.path || "lobbying_clients_index.json");
  const clientsDoc = existsSync(indexPath) ? readJson(indexPath) : { clients: [] };
  const linksPath = path.join(filingsDir, "client_vendor_links.json");
  const linksDoc = existsSync(linksPath) ? readJson(linksPath) : { links: [] };

  const fundingDir = path.join(root, COUNCIL_FUNDING_DIR);
  const fundingManifest = readJson(path.join(fundingDir, "manifest.json"));
  const councilRows = [];
  for (const shard of fundingManifest.shards || []) {
    const rows = readJson(path.join(fundingDir, shard.path));
    if (Array.isArray(rows)) councilRows.push(...rows);
  }

  const awardsPath = path.join(root, "site/data/ocp_awards_warehouse_lookup.json");
  const awardsDoc = existsSync(awardsPath) ? readJson(awardsPath) : { rows: [] };
  const awardsAsOf = awardsDoc.materialized_at || awardsDoc.generated_at || manifest.as_of;

  return {
    organizations,
    clients: clientsDoc.clients || [],
    links: linksDoc.links || [],
    awards: awardsDoc.rows || [],
    councilRows,
    asOf: {
      lobbying: manifest.as_of,
      awards: awardsAsOf,
      council_funding: fundingManifest.observed_at,
    },
  };
}

function main() {
  const { values } = parseArgs({
    options: {
      check: { type: "boolean" },
      out: { type: "string" },
    },
  });
  const outDir = values.out ? path.resolve(values.out) : path.join(ROOT, OUTPUT_DIR);
  if (values.check) {
    const findings = checkLobbyingAwardsIndexDir(outDir);
    if (findings.length) {
      for (const finding of findings) console.error(finding);
      process.exit(1);
    }
    console.log("lobbying_awards_index ok");
    return;
  }
  const built = buildLobbyingAwardsIndex(loadLobbyingAwardsInputs(ROOT));
  writeLobbyingAwardsIndex(outDir, built.files);
  console.log(JSON.stringify({
    organizations: built.manifest.organization_count,
    parts: built.manifest.parts.length,
    excluded_award_outliers: built.manifest.excluded_award_outliers.length,
    largest_part_bytes: Math.max(...built.manifest.parts.map((part) => part.bytes)),
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
