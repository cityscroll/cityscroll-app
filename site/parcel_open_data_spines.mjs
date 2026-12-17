/**
 * Exact-BBL open-data spines for /parcels/<bbl>/.
 *
 * Pure, deterministic helpers shared by the build-time producer, the Pages
 * handler, and the parcel document renderer. A spine row reaches a parcel only
 * through ten-digit BBL equality; address, name, and proximity never join.
 * Resident reads use the materialized shards only.
 */

export const PARCEL_SPINE_SHARD_SCHEMA = "cityscroll.parcel_spine_shard.v1";
export const PARCEL_SPINE_MANIFEST_SCHEMA = "cityscroll.parcel_spine_manifest.v1";
export const PARCEL_SPINE_METHOD = "exact_bbl_v1";
export const PARCEL_SPINE_DATA_ROOT = "/data/parcel-spines";
export const PARCEL_SPINE_ROW_CAP = 8;

/**
 * Release floors for the materialized population (counts, never named lots).
 * Across the 5,337-lot exact-BBL universe, 3,632 lots enter from LL48
 * city-owned/leased property suitability (including 1,898 Staten Island lots
 * where ACRIS does not operate, plus parks, natural areas, vacant lots, and
 * roadways), capping the full-universe exact-BBL median at 3 populated sections.
 */
export const PARCEL_SPINE_POPULATION_FLOORS = Object.freeze({
  universe_min: 2500,
  median_populated_sections_min: 3,
});

const NYC_OPEN_DATA = "https://data.cityofnewyork.us";
const source = (id, name, owner, datasetId, joinKey) => Object.freeze({
  id,
  name,
  owner,
  dataset_id: datasetId,
  landing_page: `${NYC_OPEN_DATA}/d/${datasetId}`,
  join_key: joinKey,
});

/** Publisher datasets behind each spine. */
export const PARCEL_SPINE_SOURCES = Object.freeze({
  pluto: source("pluto", "Primary Land Use Tax Lot Output (PLUTO)", "NYC Department of City Planning", "64uk-42ks", "bbl"),
  dob_now_permits: source("dob_now_permits", "DOB NOW: Build – Approved Permits", "NYC Department of Buildings", "rbx6-tga4", "bbl"),
  dob_bis_permits: source("dob_bis_permits", "DOB Permit Issuance", "NYC Department of Buildings", "ipu4-2q9a", "borough + block + lot"),
  dob_violations: source("dob_violations", "DOB Violations", "NYC Department of Buildings", "3h2n-5cm9", "boro + block + lot"),
  hpd_registrations: source("hpd_registrations", "Multiple Dwelling Registrations", "NYC Department of Housing Preservation and Development", "tesw-yqqr", "boroid + block + lot"),
  hpd_violations: source("hpd_violations", "Housing Maintenance Code Violations", "NYC Department of Housing Preservation and Development", "wvxf-dwi5", "bbl"),
  acris_legals: source("acris_legals", "ACRIS – Real Property Legals", "NYC Department of Finance", "8h5j-fqxa", "borough + block + lot"),
  acris_master: source("acris_master", "ACRIS – Real Property Master", "NYC Department of Finance", "bnx9-e6tj", "document_id"),
  bsa_applications: source("bsa_applications", "BSA Applications Status", "NYC Board of Standards and Appeals", "yvxd-uipr", "bbl"),
});

/** Reader sections, in display order, and the spine sources feeding each. */
export const PARCEL_OPEN_DATA_SECTIONS = Object.freeze([
  Object.freeze({ id: "pluto", label: "Tax lot facts", sources: Object.freeze(["pluto"]), relation: "tax_lot_facts_for_exact_bbl" }),
  Object.freeze({ id: "dob_permits", label: "Building permits", sources: Object.freeze(["dob_now_permits", "dob_bis_permits"]), relation: "permit_issued_on_parcel" }),
  Object.freeze({ id: "dob_violations", label: "Buildings violations", sources: Object.freeze(["dob_violations"]), relation: "violation_issued_on_parcel" }),
  Object.freeze({ id: "hpd", label: "Housing registration and violations", sources: Object.freeze(["hpd_registrations", "hpd_violations"]), relation: "housing_record_on_parcel" }),
  Object.freeze({ id: "acris", label: "Recorded deeds", sources: Object.freeze(["acris_legals", "acris_master"]), relation: "deed_recorded_against_parcel" }),
  Object.freeze({ id: "bsa", label: "Board of Standards and Appeals applications", sources: Object.freeze(["bsa_applications"]), relation: "application_filed_for_parcel" }),
]);

export const PARCEL_OPEN_DATA_SECTION_ORDER = Object.freeze(PARCEL_OPEN_DATA_SECTIONS.map((section) => section.id));

/** Civic record families that admit a lot to the parcel universe. */
export const PARCEL_UNIVERSE_MEMBERSHIPS = Object.freeze([
  "property_disposition",
  "zap_active",
  "ll48",
  "bsa",
]);

const SECTION_BY_ID = new Map(PARCEL_OPEN_DATA_SECTIONS.map((section) => [section.id, section]));

const clean = (value, max = 500) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

const BOROUGH_DIGIT_BY_NAME = Object.freeze({
  MANHATTAN: "1",
  BRONX: "2",
  BROOKLYN: "3",
  QUEENS: "4",
  "STATEN ISLAND": "5",
});

/** Accept only an already exact ten-digit BBL (a `.0…` publisher suffix is tolerated). */
export function normalizeSpineBbl(value) {
  const text = clean(value, 40).replace(/\.0+$/, "");
  return /^[1-5]\d{9}$/.test(text) ? text : null;
}

const TERMINAL_ZAP_STATUSES = new Set(["completed", "withdrawn", "terminated", "disapproved"]);

/** Active ZAP lots: catalog projects that are not in a terminal public status. */
export function activeZapBblsByProject(catalog, zapBbl) {
  const bblsByProject = new Map((zapBbl?.rows || []).map((row) => [clean(row.project_id, 80), row.bbls || []]));
  const out = new Map();
  for (const project of catalog?.projects || []) {
    const id = clean(project?.project_id, 80);
    if (!id || TERMINAL_ZAP_STATUSES.has(clean(project.public_status, 60).toLowerCase())) continue;
    const bbls = (bblsByProject.get(id) || []).map(normalizeSpineBbl).filter(Boolean);
    if (bbls.length) out.set(id, { project, bbls: [...new Set(bbls)].sort() });
  }
  return out;
}

/** Compose a BBL from publisher borough/block/lot parts; never guesses a part. */
export function bblFromParts(borough, block, lot) {
  const rawBoro = clean(borough, 40).toUpperCase();
  const boro = /^[1-5]$/.test(rawBoro) ? rawBoro : BOROUGH_DIGIT_BY_NAME[rawBoro] || null;
  const blockText = clean(block, 12);
  const lotText = clean(lot, 12);
  if (!boro || !/^\d{1,5}$/.test(blockText) || !/^\d{1,5}$/.test(lotText)) return null;
  const lotNumber = Number(lotText);
  if (lotNumber > 9999 || Number(blockText) === 0 || lotNumber === 0) return null;
  return `${boro}${blockText.padStart(5, "0")}${String(lotNumber).padStart(4, "0")}`;
}

/** Shard id: borough digit plus the first two digits of the five-digit block. */
export function parcelSpineShardId(bbl) {
  const normalized = normalizeSpineBbl(bbl);
  return normalized ? normalized.slice(0, 3) : null;
}

export function parcelSpineShardPath(bbl) {
  const shard = parcelSpineShardId(bbl);
  return shard ? `${PARCEL_SPINE_DATA_ROOT}/shards/${shard}.json` : null;
}

export function parcelOpenDataSectionLabel(kind) {
  return SECTION_BY_ID.get(kind)?.label || null;
}

/** Resolve one exact-BBL record from its shard; anything inexact is a miss. */
export function resolveParcelSpineRecord(shard, bbl) {
  const normalized = normalizeSpineBbl(bbl);
  if (!normalized || !shard || typeof shard !== "object") return null;
  if (shard.schema !== PARCEL_SPINE_SHARD_SCHEMA || shard.method !== PARCEL_SPINE_METHOD) return null;
  if (shard.shard !== parcelSpineShardId(normalized)) return null;
  const record = shard.records && Object.hasOwn(shard.records, normalized) ? shard.records[normalized] : null;
  if (!record || record.bbl !== normalized || record.parcel_ref !== `bbl:${normalized}`) return null;
  return record;
}

function receiptFor(receipts, sourceId) {
  const receipt = receipts && typeof receipts === "object" ? receipts[sourceId] : null;
  const descriptor = PARCEL_SPINE_SOURCES[sourceId];
  return {
    source_id: sourceId,
    name: descriptor?.name || sourceId,
    owner: descriptor?.owner || null,
    dataset_id: descriptor?.dataset_id || null,
    landing_page: descriptor?.landing_page || null,
    join_key: descriptor?.join_key || null,
    status: clean(receipt?.status, 40) || "not_joined",
    observed_at: clean(receipt?.observed_at, 40) || null,
    eligible: Number.isFinite(receipt?.eligible) ? receipt.eligible : null,
    linked: Number.isFinite(receipt?.linked) ? receipt.linked : null,
  };
}

/**
 * Turn one record's spine slices into biography sections.
 *
 * A source that was not materialized yields `not_joined`, never an empty
 * "no records" claim: absence of a spine is not evidence of zero rows.
 */
export function buildParcelOpenDataSections(record, receipts = null) {
  const sections = {};
  for (const section of PARCEL_OPEN_DATA_SECTIONS) {
    const provenance = section.sources.map((sourceId) => receiptFor(receipts, sourceId));
    const slices = section.sources.map((sourceId) => record?.spines?.[sourceId] || null);
    const joined = slices.filter((slice) => slice && slice.status !== "not_joined");
    const items = [];
    let total = 0;
    section.sources.forEach((sourceId, index) => {
      const slice = slices[index];
      if (!slice || slice.status === "not_joined") return;
      const descriptor = PARCEL_SPINE_SOURCES[sourceId];
      total += Number.isFinite(slice.row_count) ? slice.row_count : (slice.rows || []).length;
      for (const row of slice.rows || []) {
        const id = clean(row?.id, 120);
        if (!id) continue;
        items.push({
          id: `${sourceId}:${id}`,
          label: clean(row.label || id, 240),
          date: clean(row.date, 40) || null,
          date_basis: clean(row.date_basis, 100) || null,
          detail: clean(row.detail, 400) || null,
          source: descriptor.name,
          source_dataset_id: descriptor.dataset_id,
          source_record_id: `${descriptor.dataset_id}:${id}`,
          relation: section.relation,
          confidence: "strong",
          method: PARCEL_SPINE_METHOD,
        });
      }
    });
    items.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || a.id.localeCompare(b.id));
    const unavailable = slices.some((slice) => slice?.status === "unavailable")
      || provenance.some((entry) => entry.status === "unavailable");
    // A failed fetch is unavailable. It is not an observed zero and not a
    // source that was never joined.
    const status = unavailable ? "unavailable" : !joined.length ? "not_joined" : items.length ? "observed" : "not_observed";
    sections[section.id] = {
      status,
      items: unavailable ? [] : items,
      row_count: unavailable || !joined.length ? null : total,
      truncated: unavailable || !joined.length ? false : total > items.length,
      note: status === "not_joined"
        ? "This source is not joined to parcels in the current materialization."
        : status === "unavailable"
          ? "This source is unavailable for this parcel."
          : null,
      provenance,
      coverage: {
        eligible: provenance[0].eligible,
        linked: provenance[0].linked,
        rate: provenance[0].eligible ? Number((provenance[0].linked / provenance[0].eligible).toFixed(4)) : null,
        vintage: provenance.map((entry) => entry.observed_at).filter(Boolean).sort().at(-1) || null,
        gaps: "Only exact ten-digit BBL matches are listed; the most recent rows are shown and the publisher holds the full record.",
      },
    };
  }
  return sections;
}

/** Compose the parcel document view for one materialized shard record. */
export function buildParcelSpineView(record, { receipts = null } = {}) {
  const bbl = normalizeSpineBbl(record?.bbl);
  if (!bbl || record.parcel_ref !== `bbl:${bbl}`) return null;
  const biography = record.biography && typeof record.biography === "object" ? record.biography : {};
  return {
    ok: true,
    schema_version: 1,
    label: "Observed parcel biography",
    bbl,
    parcel_ref: `bbl:${bbl}`,
    method: PARCEL_SPINE_METHOD,
    observed_only: true,
    memberships: Array.isArray(record.memberships) ? [...record.memberships] : [],
    governance: biography.governance || null,
    sections: { ...(biography.sections || {}), ...buildParcelOpenDataSections(record, receipts) },
    kind: "parcel",
    id: bbl,
    path: `/parcels/${bbl}/`,
    subject_ref: `bbl:${bbl}`,
  };
}

export function countPopulatedSections(view) {
  return Object.values(view?.sections || {}).filter((section) => (section?.items || []).length > 0).length;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Population summary used by the manifest and by the release floors. */
export function summarizeParcelSpinePopulation(records, { receipts = null } = {}) {
  const counts = [];
  const membership = Object.fromEntries(PARCEL_UNIVERSE_MEMBERSHIPS.map((id) => [id, 0]));
  const sectionLinked = {};
  for (const record of records) {
    const view = buildParcelSpineView(record, { receipts });
    if (!view) continue;
    counts.push(countPopulatedSections(view));
    for (const id of view.memberships) if (Object.hasOwn(membership, id)) membership[id] += 1;
    for (const [kind, section] of Object.entries(view.sections)) {
      if ((section.items || []).length) sectionLinked[kind] = (sectionLinked[kind] || 0) + 1;
    }
  }
  return {
    parcel_count: counts.length,
    median_populated_sections: median(counts),
    membership_counts: membership,
    section_linked_counts: Object.fromEntries(Object.entries(sectionLinked).sort(([a], [b]) => a.localeCompare(b))),
  };
}

/** Evaluate the population floors; returns the failures (empty when met). */
export function parcelSpinePopulationFailures(population, floors = PARCEL_SPINE_POPULATION_FLOORS) {
  const failures = [];
  if (!(population?.parcel_count >= floors.universe_min)) {
    failures.push(`parcel universe ${population?.parcel_count ?? "unknown"} is below the floor of ${floors.universe_min}`);
  }
  if (!(population?.median_populated_sections >= floors.median_populated_sections_min)) {
    failures.push(`median populated sections ${population?.median_populated_sections ?? "unknown"} is below the floor of ${floors.median_populated_sections_min}`);
  }
  return failures;
}

/**
 * Union of exact-BBL civic lots: Property Disposition, active ZAP projects,
 * LL48 suitability determinations, and BSA applications. Inexact keys drop.
 */
export function buildParcelUniverse({ dispositionBbls = [], zapActiveBbls = [], ll48Bbls = [], bsaBbls = [] } = {}) {
  const universe = new Map();
  const add = (values, membership) => {
    for (const value of values || []) {
      const bbl = normalizeSpineBbl(value);
      if (!bbl) continue;
      if (!universe.has(bbl)) universe.set(bbl, new Set());
      universe.get(bbl).add(membership);
    }
  };
  add(dispositionBbls, "property_disposition");
  add(zapActiveBbls, "zap_active");
  add(ll48Bbls, "ll48");
  add(bsaBbls, "bsa");
  return new Map([...universe.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([bbl, set]) => [bbl, PARCEL_UNIVERSE_MEMBERSHIPS.filter((id) => set.has(id))]));
}

/** Group materialized records into deterministic, key-sorted shard documents. */
export function shardParcelSpineRecords(records, { generatedAt = null } = {}) {
  const shards = new Map();
  for (const record of [...records].sort((a, b) => a.bbl.localeCompare(b.bbl))) {
    const shard = parcelSpineShardId(record.bbl);
    if (!shard) throw new Error(`parcel spine record has an inexact BBL: ${record.bbl}`);
    if (!shards.has(shard)) {
      shards.set(shard, {
        schema: PARCEL_SPINE_SHARD_SCHEMA,
        shard,
        method: PARCEL_SPINE_METHOD,
        generated_at: generatedAt,
        records: {},
      });
    }
    const bucket = shards.get(shard).records;
    const prior = bucket[record.bbl];
    if (!prior) {
      bucket[record.bbl] = record;
      continue;
    }
    // One exact lot is one record. A second emission adds memberships and
    // leaves the first record's measured slices in place.
    const merged = new Set([...(prior.memberships || []), ...(record.memberships || [])]);
    prior.memberships = PARCEL_UNIVERSE_MEMBERSHIPS.filter((id) => merged.has(id));
  }
  return new Map([...shards.entries()].sort(([a], [b]) => a.localeCompare(b)));
}
