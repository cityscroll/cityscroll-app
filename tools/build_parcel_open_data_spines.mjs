#!/usr/bin/env node
/**
 * Materialize the exact-BBL parcel universe and its open-data spines.
 *
 * The universe is the union of exact ten-digit BBLs named by Property
 * Disposition notices, active ZAP projects, LL48 suitability determinations,
 * and recent BSA applications. For those lots only, bounded slices of PLUTO,
 * DOB, HPD, ACRIS, and BSA rows are joined by BBL equality and written as
 * shards under site/data/parcel-spines/ (data plane; never committed).
 *
 *   node tools/build_parcel_open_data_spines.mjs --from-live [--sample N]
 *   node tools/build_parcel_open_data_spines.mjs --check
 *
 * A bare invocation checks the published tree. HPD violations and ACRIS
 * master time out on unbounded reads, so those queries are batched by BBL
 * and document id. A full ordered page is not treated as every lot's page:
 * each lot that received fewer than its own cap is read again. Shards and
 * the manifest replace the published directory only after the check passes,
 * and only together.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildParcelBiographyView } from "../site/composed_object_documents.mjs";
import {
  bblFromParts,
  buildParcelUniverse,
  activeZapBblsByProject,
  normalizeSpineBbl,
  parcelSpinePopulationFailures,
  PARCEL_SPINE_MANIFEST_SCHEMA,
  PARCEL_SPINE_METHOD,
  PARCEL_SPINE_POPULATION_FLOORS,
  PARCEL_SPINE_ROW_CAP,
  PARCEL_SPINE_SHARD_SCHEMA,
  PARCEL_SPINE_SOURCES,
  resolveParcelSpineRecord,
  shardParcelSpineRecords,
  summarizeParcelSpinePopulation,
} from "../site/parcel_open_data_spines.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = join(ROOT, "site/data/parcel-spines");
const DOMAIN = "https://data.cityofnewyork.us";
const LL48_DATASET_ID = "4e2n-s75z";
const PAGE_LIMIT = 50000;
/**
 * Newest ACRIS legals read per lot before the deed filter. A window of 25
 * kept only the newest instruments, so a later deed on an active lot was
 * dropped. 120 covers deeds observed behind the first 60 newer documents.
 */
export const ACRIS_DOCUMENT_SCAN = 120;
const ACRIS_LEGALS_BATCH = 8;
const ACRIS_MASTER_BATCH = 40;
const BBL_BATCH_SIZE = Object.freeze({ hpd_violations: 10 });
const DEFAULT_BBL_BATCH = 120;
const PARTS_BATCH_SIZE = 30;
/** Direct read size when one lot's rows filled the shared ordered page. */
const DIRECT_LOT_ROW_LIMIT = 24;
const ACRIS_DOCUMENT_ID = /^[A-Za-z0-9_]{6,40}$/;
const ACRIS_DEED_TYPES = Object.freeze(["DEED", "DEEDO", "DEED, TS", "DEED, LE", "DEED, RC", "DEEDP"]);
const BOROUGH_NAME = Object.freeze({ 1: "MANHATTAN", 2: "BRONX", 3: "BROOKLYN", 4: "QUEENS", 5: "STATEN ISLAND" });

const clean = (value, max = 500) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

/** Publisher dates arrive as ISO, MM/DD/YYYY, or YYYYMMDD; anything else is unknown. */
export function isoDay(value) {
  const text = clean(value, 40);
  let match = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) {
    const us = text.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (us) match = [null, us[3], us[1], us[2]];
  }
  if (!match) match = text.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (!match) return null;
  const [, year, month, day] = match;
  if (Number(year) < 1800 || Number(month) < 1 || Number(month) > 12 || Number(day) < 1 || Number(day) > 31) return null;
  return `${year}-${month}-${day}`;
}

const positive = (value) => (Number(value) > 0 ? Number(value) : null);
const joinParts = (parts) => parts.filter(Boolean).join(" · ");
const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
const parts = (bbl) => ({ boro: bbl[0], block: String(Number(bbl.slice(1, 6))), lot: String(Number(bbl.slice(6))) });

/**
 * One entry per spine: how the publisher keys a lot, what to select, and how a
 * row becomes a narrow public item. `key.kind` is `bbl` or `parts`.
 */
export const SPINE_FETCH_CONFIG = Object.freeze({
  pluto: {
    key: { kind: "bbl", field: "bbl", numeric: true },
    select: ["bbl", "address", "ownername", "bldgclass", "yearbuilt", "numfloors", "unitsres", "unitstotal", "lotarea", "zonedist1", "version"],
    shape: (row) => ({
      id: normalizeSpineBbl(row.bbl),
      label: clean(row.address, 200) || "Tax lot",
      date: null,
      date_basis: row.version ? `PLUTO version ${clean(row.version, 20)}` : null,
      detail: joinParts([
        row.ownername ? `Owner of record: ${clean(row.ownername, 160)}` : null,
        row.bldgclass ? `Building class ${clean(row.bldgclass, 8)}` : null,
        positive(row.yearbuilt) ? `Built ${positive(row.yearbuilt)}` : null,
        positive(row.numfloors) ? `${positive(row.numfloors)} floors` : null,
        positive(row.unitstotal) ? `${positive(row.unitstotal)} units (${Number(row.unitsres) || 0} residential)` : null,
        positive(row.lotarea) ? `Lot ${positive(row.lotarea).toLocaleString("en-US")} sq ft` : null,
        row.zonedist1 ? `Zoning ${clean(row.zonedist1, 20)}` : null,
      ]),
    }),
  },
  dob_now_permits: {
    key: { kind: "bbl", field: "bbl" },
    order: "issued_date",
    select: ["bbl", "work_permit", "job_filing_number", "work_type", "permit_status", "issued_date"],
    shape: (row) => ({
      id: clean(row.work_permit || row.job_filing_number, 80),
      label: `${clean(row.work_type, 80) || "Work"} permit`,
      date: isoDay(row.issued_date),
      date_basis: "Permit issued date",
      detail: joinParts([clean(row.permit_status, 80), clean(row.job_filing_number, 80)]),
    }),
  },
  dob_bis_permits: {
    key: { kind: "parts", boro: "borough", boroName: true, block: "block", lot: "lot", pad: 5 },
    order: "dobrundate",
    select: ["borough", "block", "lot", "job__", "permit_type", "permit_sequence__", "permit_status", "job_type", "issuance_date"],
    shape: (row) => ({
      id: [row.job__, row.permit_type, row.permit_sequence__].map((part) => clean(part, 30)).filter(Boolean).join("-"),
      label: `${clean(row.permit_type, 20) || "Work"} permit (job ${clean(row.job__, 30)})`,
      date: isoDay(row.issuance_date),
      date_basis: "Permit issuance date",
      detail: joinParts([clean(row.permit_status, 80), row.job_type ? `Job type ${clean(row.job_type, 10)}` : null]),
    }),
  },
  dob_violations: {
    key: { kind: "parts", boro: "boro", block: "block", lot: "lot", pad: 5 },
    order: "issue_date",
    select: ["boro", "block", "lot", "isn_dob_bis_viol", "issue_date", "violation_number", "violation_category"],
    shape: (row) => ({
      id: clean(row.isn_dob_bis_viol, 40),
      label: clean(row.violation_category, 120) || "DOB violation",
      date: isoDay(row.issue_date),
      date_basis: "Violation issue date",
      detail: row.violation_number ? `Violation ${clean(row.violation_number, 60)}` : null,
    }),
  },
  hpd_registrations: {
    key: { kind: "parts", boro: "boroid", block: "block", lot: "lot", pad: 0 },
    order: "lastregistrationdate",
    select: ["boroid", "block", "lot", "registrationid", "lastregistrationdate", "registrationenddate"],
    shape: (row) => ({
      id: clean(row.registrationid, 40),
      label: "Multiple dwelling registration",
      date: isoDay(row.lastregistrationdate),
      date_basis: "Last registration date",
      detail: joinParts([
        `Registration ${clean(row.registrationid, 40)}`,
        isoDay(row.registrationenddate) ? `ends ${isoDay(row.registrationenddate)}` : null,
      ]),
    }),
  },
  hpd_violations: {
    key: { kind: "bbl", field: "bbl" },
    order: "novissueddate",
    select: ["bbl", "violationid", "class", "novissueddate", "inspectiondate", "currentstatus"],
    shape: (row) => ({
      id: clean(row.violationid, 40),
      label: `Class ${clean(row.class, 4) || "unlisted"} housing violation`,
      date: isoDay(row.novissueddate) || isoDay(row.inspectiondate),
      date_basis: isoDay(row.novissueddate) ? "Notice of violation issued date" : "Inspection date",
      detail: clean(row.currentstatus, 120) || null,
    }),
  },
  bsa_applications: {
    key: { kind: "bbl", field: "bbl" },
    order: "filed",
    select: ["bbl", "calendar", "application", "section", "status", "filed"],
    shape: (row) => ({
      id: clean(row.calendar, 40),
      label: joinParts([clean(row.application, 80), clean(row.calendar, 40)]) || "BSA application",
      date: isoDay(row.filed),
      date_basis: "BSA filed date",
      detail: joinParts([clean(row.status, 60), clean(row.section, 80)]),
    }),
  },
});

function rowBbl(config, row) {
  if (config.key.kind === "bbl") return normalizeSpineBbl(row[config.key.field]);
  return bblFromParts(row[config.key.boro], row[config.key.block], row[config.key.lot]);
}

function countMatchingRows(config, rows, requested) {
  const counts = new Map(requested.map((bbl) => [bbl, 0]));
  for (const row of rows) {
    const bbl = rowBbl(config, row);
    if (counts.has(bbl)) counts.set(bbl, counts.get(bbl) + 1);
  }
  return counts;
}

/**
 * Lots that may have lost rows on a shared ordered page.
 * A short page is complete. A full page only proves the lots that already
 * received `cap` rows; every other requested lot needs its own read.
 */
export function bblsShortedByFullPage(bbls, rowCounts, { pageIsFull, cap }) {
  if (!pageIsFull) return [];
  return bbls.filter((bbl) => (Number(rowCounts?.get(bbl)) || 0) < cap);
}

/** Keep up to `cap` newest document ids per requested lot, in page order. */
export function collectAcrisDocumentIds(rows, requested, cap = ACRIS_DOCUMENT_SCAN) {
  const wanted = new Set(requested);
  const out = new Map(requested.map((bbl) => [bbl, []]));
  for (const row of rows || []) {
    const bbl = bblFromParts(row?.borough, row?.block, row?.lot);
    const list = bbl && wanted.has(bbl) ? out.get(bbl) : null;
    const id = clean(row?.document_id, 40);
    if (!list || !ACRIS_DOCUMENT_ID.test(id) || list.includes(id) || list.length >= cap) continue;
    list.push(id);
  }
  return out;
}

/** Exact-key SoQL predicate for a batch of BBLs. */
export function spineWhereClause(key, bbls) {
  if (key.kind === "bbl") {
    return `${key.field} in(${bbls.map((bbl) => (key.numeric ? bbl : quote(bbl))).join(",")})`;
  }
  const pad = (value) => (key.pad ? value.padStart(key.pad, "0") : value);
  return bbls.map((bbl) => {
    const lot = parts(bbl);
    const boro = key.boroName ? BOROUGH_NAME[lot.boro] : lot.boro;
    return `(${key.boro}=${quote(boro)} AND ${key.block}=${quote(pad(lot.block))} AND ${key.lot}=${quote(pad(lot.lot))})`;
  }).join(" OR ");
}

/**
 * Reduce publisher rows to the bounded per-BBL slice. Rows whose recomputed
 * BBL is not exactly one of the requested lots are dropped, never reassigned.
 */
export function sliceSpineRows(config, rows, requested, counts = null) {
  const wanted = new Set(requested);
  const byBbl = new Map(requested.map((bbl) => [bbl, []]));
  for (const row of rows) {
    const bbl = rowBbl(config, row);
    if (!bbl || !wanted.has(bbl)) continue;
    const shaped = config.shape(row);
    if (shaped?.id) byBbl.get(bbl).push(shaped);
  }
  const out = new Map();
  for (const [bbl, shaped] of byBbl) {
    const unique = [...new Map(shaped.map((row) => [row.id, row])).values()]
      .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || a.id.localeCompare(b.id));
    const total = Math.max(counts?.get(bbl) ?? 0, unique.length);
    out.set(bbl, {
      status: total ? "observed" : "not_observed",
      row_count: total,
      rows: unique.slice(0, PARCEL_SPINE_ROW_CAP),
    });
  }
  return out;
}

async function soda(datasetId, params, { fetchImpl = fetch } = {}) {
  const url = new URL(`${DOMAIN}/resource/${datasetId}.json`);
  for (const [name, value] of Object.entries(params)) if (value != null) url.searchParams.set(name, String(value));
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        headers: { accept: "application/json", "user-agent": "cityscroll-parcel-spines/1.0" },
        signal: AbortSignal.timeout(120000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const rows = await response.json();
      if (!Array.isArray(rows)) throw new Error("non-array payload");
      return rows;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`${datasetId} fetch failed: ${lastError?.message || lastError}`);
}

async function inBatches(items, size, concurrency, worker) {
  const batches = [];
  for (let index = 0; index < items.length; index += size) batches.push(items.slice(index, index + size));
  let cursor = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (cursor < batches.length) {
      const batch = batches[cursor];
      cursor += 1;
      await worker(batch);
    }
  }));
}

async function fetchSpine(sourceId, bbls, options = {}) {
  const config = SPINE_FETCH_CONFIG[sourceId];
  const datasetId = PARCEL_SPINE_SOURCES[sourceId].dataset_id;
  const pageLimit = options.pageLimit || PAGE_LIMIT;
  const out = new Map();
  const size = config.key.kind === "bbl" ? (BBL_BATCH_SIZE[sourceId] || DEFAULT_BBL_BATCH) : PARTS_BATCH_SIZE;
  await inBatches(bbls, size, 4, async (batch) => {
    const where = spineWhereClause(config.key, batch);
    const rows = await soda(datasetId, {
      $select: config.select.join(","),
      $where: where,
      $limit: pageLimit,
      ...(config.order ? { $order: `${config.order} DESC` } : {}),
    }, options);
    const seen = countMatchingRows(config, rows, batch);
    let counts = null;
    const pageIsFull = rows.length >= pageLimit;
    if (pageIsFull) {
      // The ordered page is full: one busy lot can crowd the others off it.
      // Keep exact totals, then read each short lot on its own.
      const fields = config.key.kind === "bbl" ? [config.key.field] : [config.key.boro, config.key.block, config.key.lot];
      const grouped = await soda(datasetId, {
        $select: `${fields.join(",")},count(*) as n`,
        $where: where,
        $group: fields.join(","),
        $limit: PAGE_LIMIT,
      }, options);
      counts = new Map();
      for (const row of grouped) {
        const bbl = rowBbl(config, row);
        if (bbl) counts.set(bbl, (counts.get(bbl) || 0) + Number(row.n || 0));
      }
    }
    const slices = sliceSpineRows(config, rows, batch, counts);
    const short = bblsShortedByFullPage(batch, seen, { pageIsFull, cap: PARCEL_SPINE_ROW_CAP });
    await inBatches(short, 1, 4, async (one) => {
      const directRows = await soda(datasetId, {
        $select: config.select.join(","),
        $where: spineWhereClause(config.key, one),
        $limit: DIRECT_LOT_ROW_LIMIT,
        ...(config.order ? { $order: `${config.order} DESC` } : {}),
      }, options);
      const direct = sliceSpineRows(config, directRows, one, counts);
      const slice = direct.get(one[0]);
      if (slice) slices.set(one[0], slice);
    });
    for (const [bbl, slice] of slices) out.set(bbl, slice);
  });
  return out;
}

const ACRIS_LEGALS_CONFIG = Object.freeze({ key: { kind: "parts", boro: "borough", block: "block", lot: "lot", pad: 0 } });

/** Pair each lot's most recent ACRIS documents with their deed master rows. */
export function sliceAcrisDeeds(documentsByBbl, masterRows) {
  const master = new Map(masterRows.map((row) => [clean(row.document_id, 40), row]));
  const out = new Map();
  for (const [bbl, documentIds] of documentsByBbl) {
    const rows = documentIds.flatMap((id) => {
      const row = master.get(id);
      if (!row || !ACRIS_DEED_TYPES.includes(clean(row.doc_type, 20))) return [];
      const amount = positive(row.document_amt);
      return [{
        id,
        label: "Deed",
        date: isoDay(row.recorded_datetime) || isoDay(row.document_date),
        date_basis: isoDay(row.recorded_datetime) ? "ACRIS recorded date" : "ACRIS document date",
        detail: joinParts([
          `Document ${id}`,
          clean(row.doc_type, 20) !== "DEED" ? `Type ${clean(row.doc_type, 20)}` : null,
          amount ? `Recorded amount $${amount.toLocaleString("en-US")}` : null,
        ]),
      }];
    }).sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || a.id.localeCompare(b.id));
    out.set(bbl, { status: rows.length ? "observed" : "not_observed", row_count: rows.length, rows: rows.slice(0, PARCEL_SPINE_ROW_CAP) });
  }
  return out;
}

export async function fetchAcris(bbls, options = {}) {
  const scan = options.documentScan || ACRIS_DOCUMENT_SCAN;
  const documentsByBbl = new Map(bbls.map((bbl) => [bbl, []]));
  await inBatches(bbls, ACRIS_LEGALS_BATCH, 4, async (batch) => {
    const pageLimit = options.pageLimit || batch.length * scan;
    const rows = await soda(PARCEL_SPINE_SOURCES.acris_legals.dataset_id, {
      $select: "document_id,borough,block,lot",
      $where: spineWhereClause(ACRIS_LEGALS_CONFIG.key, batch),
      $order: "document_id DESC",
      $limit: pageLimit,
    }, options);
    const collected = collectAcrisDocumentIds(rows, batch, scan);
    const seen = new Map([...collected].map(([bbl, ids]) => [bbl, ids.length]));
    const short = bblsShortedByFullPage(batch, seen, { pageIsFull: rows.length >= pageLimit, cap: scan });
    await inBatches(short, 1, 4, async (one) => {
      const directRows = await soda(PARCEL_SPINE_SOURCES.acris_legals.dataset_id, {
        $select: "document_id,borough,block,lot",
        $where: spineWhereClause(ACRIS_LEGALS_CONFIG.key, one),
        $order: "document_id DESC",
        $limit: scan,
      }, options);
      collected.set(one[0], collectAcrisDocumentIds(directRows, one, scan).get(one[0]) || []);
    });
    for (const [bbl, ids] of collected) documentsByBbl.set(bbl, ids);
  });
  const ids = [...new Set([...documentsByBbl.values()].flat())].sort();
  const masterRows = [];
  await inBatches(ids, ACRIS_MASTER_BATCH, 4, async (batch) => {
    masterRows.push(...await soda(PARCEL_SPINE_SOURCES.acris_master.dataset_id, {
      $select: "document_id,doc_type,document_date,recorded_datetime,document_amt",
      $where: `document_id in(${batch.map(quote).join(",")}) AND doc_type in(${ACRIS_DEED_TYPES.map(quote).join(",")})`,
      $limit: PAGE_LIMIT,
    }, options));
  });
  return sliceAcrisDeeds(documentsByBbl, masterRows);
}

export { activeZapBblsByProject };

/** BSA applications filed in the dataset's two most recent filing years. */
export function recentBsaBbls(rows) {
  const years = rows.map((row) => Number(isoDay(row.filed)?.slice(0, 4))).filter(Boolean);
  if (!years.length) return [];
  const floor = Math.max(...years) - 1;
  return [...new Set(rows
    .filter((row) => Number(isoDay(row.filed)?.slice(0, 4)) >= floor)
    .map((row) => normalizeSpineBbl(row.bbl))
    .filter(Boolean))].sort();
}

function ll48Item(bbl, row, observedDay) {
  return {
    bbl,
    id: `${LL48_DATASET_ID}:${bbl}`,
    parcel_name: clean(row.parcel_name, 200) || null,
    address: clean(row.address, 200) || null,
    agency: clean(row.agency, 200) || null,
    current_uses: clean(row.current_uses, 300) || null,
    potential_urban_ag: clean(row.potential_urban_ag, 120) || null,
    observed_at: observedDay,
  };
}

function mergeLandProjects(existing, incoming) {
  const prior = Array.isArray(existing) ? existing : [];
  const seen = new Set(prior.map((project) => clean(project?.project_id, 80)).filter(Boolean));
  const merged = [...prior];
  for (const project of incoming || []) {
    const id = clean(project?.project_id, 80);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    merged.push(project);
  }
  return merged.sort((a, b) => clean(a.project_id, 80).localeCompare(clean(b.project_id, 80)));
}

function mergeLl48Items(existing, incoming) {
  return Array.isArray(existing) && existing.length ? existing : (incoming || []);
}

/** Cross-domain parcel buckets for the whole universe, existing buckets first. */
export function expandCrossDomain(crossDomain, universe, { activeZap, ll48ByBbl, observedDay }) {
  const projectsByBbl = new Map();
  for (const { project, bbls } of activeZap.values()) {
    for (const bbl of bbls) {
      if (!projectsByBbl.has(bbl)) projectsByBbl.set(bbl, []);
      projectsByBbl.get(bbl).push({
        project_id: clean(project.project_id, 80),
        subject_ref: `project:${clean(project.project_id, 80)}`,
        label: clean(project.project_name || project.project_id, 240),
        public_status: clean(project.public_status, 100) || null,
        when: clean(project.current_milestone_date, 40) || null,
        date_basis: project.current_milestone_date ? "ZAP current milestone date" : null,
      });
    }
  }
  const demos = crossDomain?.demos && typeof crossDomain.demos === "object" ? { ...crossDomain.demos } : null;
  const byBbl = {};
  for (const bbl of universe.keys()) {
    const projects = projectsByBbl.get(bbl) || [];
    const ll48 = ll48ByBbl.get(bbl);
    const ll48Items = ll48 ? [ll48Item(bbl, ll48, observedDay)] : [];
    const existing = crossDomain?.by_bbl?.[bbl];
    if (existing) {
      // A disposition bucket already measured for this lot keeps its own rows
      // and gains any ZAP project or LL48 row that names the same BBL.
      byBbl[bbl] = {
        ...existing,
        land_projects: mergeLandProjects(existing.land_projects, projects),
        ll48: {
          ...(existing.ll48 && typeof existing.ll48 === "object" ? existing.ll48 : {}),
          items: mergeLl48Items(existing.ll48?.items, ll48Items),
        },
      };
    } else {
      byBbl[bbl] = {
        bbl,
        parcel_ref: `bbl:${bbl}`,
        property_notices: [],
        land_projects: mergeLandProjects([], projects),
        ll48: { items: ll48Items },
      };
    }
    const demo = demos?.[bbl];
    if (demo?.ok) {
      demos[bbl] = {
        ...demo,
        land: {
          ...(demo.land && typeof demo.land === "object" ? demo.land : {}),
          projects: mergeLandProjects(demo.land?.projects, projects),
        },
        ll48: {
          ...(demo.ll48 && typeof demo.ll48 === "object" ? demo.ll48 : {}),
          items: mergeLl48Items(demo.ll48?.items, ll48Items),
        },
      };
    }
  }
  return { ...crossDomain, ...(demos ? { demos } : {}), by_bbl: byBbl };
}

const NOT_JOINED_SECTION = Object.freeze({
  status: "not_joined",
  items: [],
  note: "This source is not joined to parcels in the current materialization.",
  coverage: { eligible: null, linked: null, rate: null, vintage: null, gaps: "Source lookup was not available to this materialization." },
});

function readJson(relative, { optional = false } = {}) {
  const path = join(ROOT, relative);
  if (!existsSync(path)) {
    if (optional) return null;
    throw new Error(`${relative} is required; hydrate the data-plane inputs first`);
  }
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Deterministic sample for a bounded rehearsal: every k-th lot of the sorted universe. */
export function sampleUniverse(universe, size) {
  const entries = [...universe.entries()];
  if (!size || size >= entries.length) return universe;
  const step = entries.length / size;
  return new Map(Array.from({ length: size }, (_, index) => entries[Math.floor(index * step)]));
}

async function buildFromLive({ sample = 0, generatedAt = new Date().toISOString(), fetchImpl = fetch } = {}) {
  const options = { fetchImpl };
  const observedDay = generatedAt.slice(0, 10);
  const crossDomain = readJson("site/data/property_cross_domain_lookup.json");
  const zapBbl = readJson("site/data/zap_bbl_warehouse_lookup.json");
  const catalog = readJson("site/data/land_project_catalog.json");
  const taxLien = readJson("site/data/tax_lien_sale_bbl.json", { optional: true });
  const cofo = readJson("site/data/dob_cofo_lookup.json", { optional: true });
  const propertyObservations = readJson("site/data/property_domain_observations.json", { optional: true });
  const landPlaceMembership = readJson("site/data/land_place_membership.json", { optional: true });

  const ll48Rows = await soda(LL48_DATASET_ID, {
    $select: "boro,block,lot,address,parcel_name,agency,current_uses,potential_urban_ag",
    $where: "potential_urban_ag IS NOT NULL",
    $limit: PAGE_LIMIT,
  }, options);
  const ll48ByBbl = new Map();
  for (const row of ll48Rows) {
    const bbl = bblFromParts(row.boro, row.block, row.lot);
    if (bbl && !ll48ByBbl.has(bbl)) ll48ByBbl.set(bbl, row);
  }
  const bsaRows = await soda(PARCEL_SPINE_SOURCES.bsa_applications.dataset_id, {
    $select: "bbl,filed",
    $where: "bbl IS NOT NULL AND filed IS NOT NULL",
    $limit: PAGE_LIMIT,
  }, options);
  const activeZap = activeZapBblsByProject(catalog, zapBbl);
  const fullUniverse = buildParcelUniverse({
    dispositionBbls: Object.keys(crossDomain.by_bbl || {}),
    zapActiveBbls: [...activeZap.values()].flatMap((entry) => entry.bbls),
    ll48Bbls: [...ll48ByBbl.keys()],
    bsaBbls: recentBsaBbls(bsaRows),
  });
  const universe = sampleUniverse(fullUniverse, sample);
  const bbls = [...universe.keys()];
  console.log(`parcel universe: ${fullUniverse.size} exact BBLs${sample ? ` (rehearsal sample ${bbls.length})` : ""}`);

  const spines = {};
  const receipts = {};
  const record = (sourceId, slices, error = null) => {
    spines[sourceId] = slices;
    const linked = slices ? [...slices.values()].filter((slice) => slice.row_count > 0).length : null;
    receipts[sourceId] = {
      ...PARCEL_SPINE_SOURCES[sourceId],
      method: PARCEL_SPINE_METHOD,
      status: error ? "unavailable" : slices ? "joined" : "not_joined",
      observed_at: slices ? generatedAt : null,
      eligible: slices ? bbls.length : null,
      linked,
      row_cap_per_parcel: PARCEL_SPINE_ROW_CAP,
      ...(error ? { error: clean(error.message, 200) } : {}),
    };
    console.log(`  ${sourceId}: ${slices ? `${linked}/${bbls.length} lots linked` : `not joined (${error?.message})`}`);
  };
  for (const sourceId of Object.keys(SPINE_FETCH_CONFIG)) {
    try {
      record(sourceId, await fetchSpine(sourceId, bbls, options));
    } catch (error) {
      record(sourceId, null, error);
    }
  }
  try {
    const acris = await fetchAcris(bbls, options);
    record("acris_legals", acris);
    receipts.acris_master = { ...receipts.acris_legals, ...PARCEL_SPINE_SOURCES.acris_master };
    spines.acris_master = null;
  } catch (error) {
    record("acris_legals", null, error);
    receipts.acris_master = { ...receipts.acris_legals, ...PARCEL_SPINE_SOURCES.acris_master };
  }

  const expanded = expandCrossDomain(crossDomain, universe, { activeZap, ll48ByBbl, observedDay });
  const records = [];
  for (const [bbl, memberships] of universe) {
    const view = buildParcelBiographyView({ bbl, crossDomain: expanded, taxLien, cofo, propertyObservations, landPlaceMembership });
    if (!view) throw new Error(`no exact-BBL biography for universe lot ${bbl}`);
    const sections = { ...view.sections };
    if (!taxLien) sections.tax_lien = NOT_JOINED_SECTION;
    if (!cofo) sections.cofo = NOT_JOINED_SECTION;
    const recordSpines = {};
    for (const sourceId of Object.keys(PARCEL_SPINE_SOURCES)) {
      if (sourceId === "acris_master") continue;
      const failed = receipts[sourceId]?.status === "unavailable";
      recordSpines[sourceId] = spines[sourceId]?.get(bbl)
        || (failed
          ? { status: "unavailable", row_count: null, rows: [] }
          : { status: "not_joined", row_count: null, rows: [] });
    }
    // ACRIS master rows ride with their legals; the section reads one joined slice.
    const legalsStatus = recordSpines.acris_legals.status;
    recordSpines.acris_master = legalsStatus === "unavailable" || receipts.acris_master?.status === "unavailable"
      ? { status: "unavailable", row_count: null, rows: [] }
      : { status: legalsStatus === "not_joined" ? "not_joined" : "not_observed", row_count: 0, rows: [] };
    records.push({
      bbl,
      parcel_ref: `bbl:${bbl}`,
      memberships,
      biography: { governance: view.governance, sections },
      spines: recordSpines,
    });
  }

  const shards = shardParcelSpineRecords(records, { generatedAt });
  const population = summarizeParcelSpinePopulation(records, { receipts });
  const manifest = {
    schema: PARCEL_SPINE_MANIFEST_SCHEMA,
    method: PARCEL_SPINE_METHOD,
    generated_at: generatedAt,
    mode: sample ? "rehearsal_sample" : "full",
    universe_count: fullUniverse.size,
    bbls,
    floors: PARCEL_SPINE_POPULATION_FLOORS,
    population,
    shard_count: shards.size,
    shards: [...shards.entries()].map(([shard, doc]) => ({ shard, path: `shards/${shard}.json`, parcel_count: Object.keys(doc.records).length })),
    receipts,
  };
  publishParcelSpineTree(shards, manifest);
  return manifest;
}

/** Replace the published directory only when the staged tree passes the check. */
function publishParcelSpineTree(shards, manifest) {
  const staging = `${OUT_DIR}.staging`;
  const backup = `${OUT_DIR}.previous`;
  rmSync(staging, { recursive: true, force: true });
  try {
    mkdirSync(join(staging, "shards"), { recursive: true });
    for (const [shard, doc] of shards) writeFileSync(join(staging, "shards", `${shard}.json`), `${JSON.stringify(doc)}\n`);
    writeFileSync(join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    const checked = checkMaterialization(staging);
    if (!checked.ok) {
      throw new Error(`parcel spine materialization failed: ${checked.failures.join("; ")}`);
    }
    rmSync(backup, { recursive: true, force: true });
    const hadPrevious = existsSync(OUT_DIR);
    if (hadPrevious) renameSync(OUT_DIR, backup);
    try {
      renameSync(staging, OUT_DIR);
    } catch (error) {
      if (hadPrevious && existsSync(backup) && !existsSync(OUT_DIR)) renameSync(backup, OUT_DIR);
      throw error;
    }
    rmSync(backup, { recursive: true, force: true });
    return checked;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

/** Verify a materialization on disk: shard integrity, receipts, and floors. */
export function checkMaterialization(dir = OUT_DIR) {
  const failures = [];
  const manifestPath = join(dir, "manifest.json");
  if (!existsSync(manifestPath)) return { ok: false, failures: ["parcel spine manifest is absent"], manifest: null };
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    return { ok: false, failures: ["parcel spine manifest is not JSON"], manifest: null };
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return { ok: false, failures: ["parcel spine manifest is not JSON"], manifest: null };
  }
  if (manifest.schema !== PARCEL_SPINE_MANIFEST_SCHEMA) failures.push("unexpected manifest schema");
  const records = [];
  let onDisk = [];
  try {
    onDisk = readdirSync(join(dir, "shards")).filter((name) => name.endsWith(".json")).sort();
  } catch {
    failures.push("parcel spine shards are absent");
  }
  const listed = (manifest.shards || []).map((entry) => `${entry.shard}.json`).sort();
  if (JSON.stringify(onDisk) !== JSON.stringify(listed)) failures.push("manifest shard list does not match the shard files");
  for (const name of onDisk) {
    let doc;
    try {
      doc = JSON.parse(readFileSync(join(dir, "shards", name), "utf8"));
    } catch {
      failures.push(`${name}: shard is not JSON`);
      continue;
    }
    if (doc.schema !== PARCEL_SPINE_SHARD_SCHEMA) failures.push(`${name}: unexpected shard schema`);
    for (const bbl of Object.keys(doc.records || {})) {
      const resolved = resolveParcelSpineRecord(doc, bbl);
      if (!resolved) failures.push(`${name}: record ${bbl} does not resolve by exact BBL`);
      else records.push(resolved);
    }
  }
  if (Array.isArray(manifest.bbls)) {
    const resolvedBbls = new Set(records.map((record) => record.bbl));
    for (const bbl of manifest.bbls) {
      if (!resolvedBbls.has(bbl)) failures.push(`universe BBL ${bbl} has no shard record`);
    }
  }
  for (const sourceId of Object.keys(PARCEL_SPINE_SOURCES)) {
    const receipt = manifest.receipts?.[sourceId];
    if (!receipt || receipt.dataset_id !== PARCEL_SPINE_SOURCES[sourceId].dataset_id) failures.push(`missing provenance receipt for ${sourceId}`);
    else if (receipt.status === "unavailable") failures.push(`${sourceId} is unavailable`);
    else if (receipt.status !== "joined") failures.push(`${sourceId} is not joined`);
  }
  const population = summarizeParcelSpinePopulation(records, { receipts: manifest.receipts });
  if (manifest.mode !== "full") failures.push(`materialization mode is ${manifest.mode}, not full`);
  failures.push(...parcelSpinePopulationFailures(population));
  return { ok: failures.length === 0, failures, manifest, population };
}

async function main(argv) {
  if (argv.includes("--from-live")) {
    const sampleIndex = argv.indexOf("--sample");
    const sample = sampleIndex >= 0 ? Number.parseInt(argv[sampleIndex + 1], 10) || 0 : 0;
    const manifest = await buildFromLive({ sample });
    console.log(`Parcel spines built: ${manifest.population.parcel_count} parcels in ${manifest.shard_count} shards; median populated sections ${manifest.population.median_populated_sections}`);
    return;
  }
  const result = checkMaterialization();
  if (!result.ok) {
    for (const failure of result.failures) console.error(`parcel spines: ${failure}`);
    process.exit(1);
  }
  console.log(`Parcel spines are current (${result.population.parcel_count} parcels, median ${result.population.median_populated_sections} populated sections)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message || error);
    process.exit(1);
  });
}
