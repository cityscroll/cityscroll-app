// Summarize Checkbook NYC small-purchase award methods per agency for the
// current and prior NYC fiscal years using the engine's sharded registered
// contract projection and in-memory SQLite aggregation.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { agencyComparisonKey, resolveAgencyIdentity } from "../../site/agency_identity.mjs";
import { CHECKBOOK_SPELLING_REVIEW } from "../../site/agency_procurement_history.mjs";
import {
  ANALYTICAL_PROJECTION_SHARD_DIRECTORY,
  analyticalProjectionShardPaths,
} from "../../site/analytical_projection_shards.mjs";

export const SMALL_PURCHASE_METHOD_LABELS = Object.freeze([
  "M/WBE SMALL PURCHASE",
  "SMALL PURCHASE - UNDER $5,000",
  "SMALL PURCHASE - WRITTEN",
]);

export const SMALL_PURCHASE_RULE = Object.freeze({
  id: "checkbook_small_purchase_award_methods_v1",
  fiscal_years_window: 2,
  method_labels: SMALL_PURCHASE_METHOD_LABELS,
  basis: "checkbook_registered_contracts_award_method",
  description:
    "Counts Checkbook NYC registered contracts in the current and prior NYC fiscal years whose award_method matches one of the three verified small-purchase labels (M/WBE SMALL PURCHASE, SMALL PURCHASE - UNDER $5,000, SMALL PURCHASE - WRITTEN) and divides by that agency's total registered contracts in the same two fiscal years. Agencies with no Checkbook rows in the window are omitted rather than shown as zero.",
});

const EXCLUDED_AGENCY_IDS = Object.freeze(["community-boards"]);
const REVIEWED_ALIASES = Object.freeze({
  "dpr c": "parks-and-recreation",
  dprc: "parks-and-recreation",
  "fire department of new york": "fire-department",
  "office of technology and innovation": "information-technology-and-telecommunications",
  "office of technology and innovation oti doitt": "information-technology-and-telecommunications",
});

function roundShare(count, total) {
  if (!total) return 0;
  return Math.round((count / total) * 10000) / 10000;
}

function unavailableSummary(snapshotDate = null, generatedAt = null, schema = null) {
  return {
    available: false,
    rule: SMALL_PURCHASE_RULE,
    source: {
      source_contract_id: "checkbook-contracts",
      schema,
      state: "unavailable",
      snapshot_date: snapshotDate,
      generated_at: generatedAt,
      fiscal_years: [],
      method_labels: [...SMALL_PURCHASE_METHOD_LABELS],
      contracts: null,
      small_purchases: null,
      agencies: null,
    },
    totals: null,
    agencyRows: [],
  };
}

export function defaultRegisteredContractsManifest(root) {
  return join(root, "site", "data", `${ANALYTICAL_PROJECTION_SHARD_DIRECTORY}.json`);
}

function readShardRows(baseDir, relPath) {
  const shard = JSON.parse(readFileSync(resolve(baseDir, relPath), "utf8"));
  return Array.isArray(shard?.rows) ? shard.rows : [];
}

export function readRegisteredContractsSync(root, manifestOverride = null) {
  const manifestPath = manifestOverride
    ? resolve(root, manifestOverride)
    : defaultRegisteredContractsManifest(root);
  if (!existsSync(manifestPath)) return null;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const baseDir = dirname(manifestPath);
  const rows = Array.isArray(manifest.rows)
    ? manifest.rows
    : analyticalProjectionShardPaths(manifest).flatMap((rel) => readShardRows(baseDir, rel));
  return {
    rows,
    snapshotDate: typeof manifest.snapshot_date === "string" ? manifest.snapshot_date.slice(0, 10) : null,
    generatedAt: typeof manifest.generated_at === "string" ? manifest.generated_at : null,
    schema: typeof manifest.schema === "string" ? manifest.schema : null,
  };
}

function insertSpellings(insertAlias, id, labels) {
  for (const label of labels) {
    const key = agencyComparisonKey(label);
    if (key) insertAlias.run(key, id);
  }
}

function seedAgencyAliasTable(db, { history = null, planIndex = null, crosswalk = {} } = {}) {
  db.exec("CREATE TABLE agency_aliases (alias_key TEXT PRIMARY KEY, agency_id TEXT NOT NULL)");
  const insertAlias = db.prepare(
    "INSERT OR IGNORE INTO agency_aliases (alias_key, agency_id) VALUES (?, ?)",
  );
  for (const [key, id] of Object.entries(REVIEWED_ALIASES)) {
    insertAlias.run(key, id);
  }
  for (const agency of history?.agencies || []) {
    if (!agency?.agency_id) continue;
    insertSpellings(insertAlias, agency.agency_id, [
      agency.display_name,
      agency.agency_name,
      ...(agency.city_record_spellings || []),
      ...(agency.checkbook_spellings || []),
    ]);
  }
  for (const agency of planIndex?.agencies || []) {
    if (!agency?.agency_id) continue;
    insertSpellings(insertAlias, agency.agency_id, [
      agency.agency_code,
      ...(agency.published_names || []),
    ]);
  }
  for (const [id, entry] of Object.entries(crosswalk || {})) {
    insertSpellings(insertAlias, id, [
      entry?.canonical_name,
      entry?.acronym,
      ...(entry?.variants || []),
    ]);
  }
  for (const [spelling, review] of Object.entries(CHECKBOOK_SPELLING_REVIEW)) {
    const key = agencyComparisonKey(spelling);
    if (key && review?.agency_id) insertAlias.run(key, review.agency_id);
  }
}

function resolveWithAliasLookup(lookupStmt, rawAgency, resolveAgency) {
  if (resolveAgency) return resolveAgency(rawAgency)?.agency_id || null;
  const key = agencyComparisonKey(rawAgency);
  if (key) {
    const hit = lookupStmt.get(key);
    if (hit?.agency_id) return hit.agency_id;
  }
  return resolveAgencyIdentity(rawAgency)?.canonical_id || null;
}

function formatMethodCounts(entry) {
  const out = {};
  if (entry.mwbe > 0) out["M/WBE SMALL PURCHASE"] = Number(entry.mwbe);
  if (entry.under5k > 0) out["SMALL PURCHASE - UNDER $5,000"] = Number(entry.under5k);
  if (entry.written > 0) out["SMALL PURCHASE - WRITTEN"] = Number(entry.written);
  return out;
}

export function summarizeSmallPurchases({
  rows,
  snapshotDate = null,
  generatedAt = null,
  schema = null,
  history = null,
  planIndex = null,
  crosswalk = null,
  resolveAgency = null,
} = {}) {
  if (!Array.isArray(rows) || !rows.length) {
    return unavailableSummary(snapshotDate, generatedAt, schema);
  }
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE contracts (
        agency_id TEXT NOT NULL,
        fy INTEGER NOT NULL,
        method TEXT NOT NULL
      );
      CREATE TABLE excluded (label TEXT PRIMARY KEY);
    `);
    let lookupStmt = null;
    if (!resolveAgency) {
      seedAgencyAliasTable(db, { history, planIndex, crosswalk });
      lookupStmt = db.prepare("SELECT agency_id FROM agency_aliases WHERE alias_key = ?");
    }
    const insertRow = db.prepare("INSERT INTO contracts (agency_id, fy, method) VALUES (?, ?, ?)");
    const insertExcluded = db.prepare("INSERT OR IGNORE INTO excluded (label) VALUES (?)");
    db.exec("BEGIN");
    for (const row of rows) {
      const fy = Number(row?.registration_fiscal_year ?? row?.fiscal_year);
      if (!Number.isInteger(fy) || fy <= 0) continue;
      const rawAgency = typeof row?.agency === "string" ? row.agency.trim() : "";
      const id = rawAgency ? resolveWithAliasLookup(lookupStmt, rawAgency, resolveAgency) : null;
      if (!id || EXCLUDED_AGENCY_IDS.includes(id)) {
        if (rawAgency) insertExcluded.run(rawAgency);
        continue;
      }
      const method = String(row?.award_method || "").trim().toUpperCase();
      insertRow.run(id, fy, method);
    }
    db.exec("COMMIT");

    const maxFy = Number(db.prepare("SELECT MAX(fy) AS max_fy FROM contracts").get()?.max_fy) || 0;
    if (!maxFy) return unavailableSummary(snapshotDate, generatedAt, schema);
    const minFy = maxFy - 1;
    const fiscalYears = db
      .prepare("SELECT DISTINCT fy FROM contracts WHERE fy BETWEEN ? AND ? ORDER BY fy ASC")
      .all(minFy, maxFy)
      .map((entry) => Number(entry.fy));

    const agencyRows = db
      .prepare(`
        SELECT agency_id,
               COUNT(*) AS contracts,
               SUM(CASE WHEN method = 'M/WBE SMALL PURCHASE' THEN 1 ELSE 0 END) AS mwbe,
               SUM(CASE WHEN method = 'SMALL PURCHASE - UNDER $5,000' THEN 1 ELSE 0 END) AS under5k,
               SUM(CASE WHEN method = 'SMALL PURCHASE - WRITTEN' THEN 1 ELSE 0 END) AS written
          FROM contracts
         WHERE fy BETWEEN ? AND ?
         GROUP BY agency_id
         ORDER BY agency_id ASC
      `)
      .all(minFy, maxFy);

    const totalsRow = db
      .prepare(`
        SELECT COUNT(*) AS contracts,
               SUM(CASE WHEN method = 'M/WBE SMALL PURCHASE' THEN 1 ELSE 0 END) AS mwbe,
               SUM(CASE WHEN method = 'SMALL PURCHASE - UNDER $5,000' THEN 1 ELSE 0 END) AS under5k,
               SUM(CASE WHEN method = 'SMALL PURCHASE - WRITTEN' THEN 1 ELSE 0 END) AS written
          FROM contracts
         WHERE fy BETWEEN ? AND ?
      `)
      .get(minFy, maxFy);

    const excludedLabels = db
      .prepare("SELECT label FROM excluded ORDER BY label ASC")
      .all()
      .map((entry) => entry.label);

    const totalContracts = Number(totalsRow?.contracts) || 0;
    const totalMwbe = Number(totalsRow?.mwbe) || 0;
    const totalUnder5k = Number(totalsRow?.under5k) || 0;
    const totalWritten = Number(totalsRow?.written) || 0;
    const totalSmall = totalMwbe + totalUnder5k + totalWritten;

    return {
      available: true,
      rule: SMALL_PURCHASE_RULE,
      source: {
        source_contract_id: "checkbook-contracts",
        schema,
        state: "available",
        snapshot_date: snapshotDate,
        generated_at: generatedAt,
        fiscal_years: fiscalYears,
        method_labels: [...SMALL_PURCHASE_METHOD_LABELS],
        contracts: totalContracts,
        small_purchases: totalSmall,
        agencies: agencyRows.length,
        excluded_agency_labels: excludedLabels,
      },
      totals: {
        source_date: snapshotDate,
        fiscal_years: fiscalYears,
        method_labels: [...SMALL_PURCHASE_METHOD_LABELS],
        contracts: totalContracts,
        count: totalSmall,
        share: roundShare(totalSmall, totalContracts),
        agencies: agencyRows.length,
        by_method: {
          "M/WBE SMALL PURCHASE": totalMwbe,
          "SMALL PURCHASE - UNDER $5,000": totalUnder5k,
          "SMALL PURCHASE - WRITTEN": totalWritten,
        },
      },
      agencyRows: agencyRows.map((entry) => {
        const contracts = Number(entry.contracts) || 0;
        const count = (Number(entry.mwbe) || 0) + (Number(entry.under5k) || 0) + (Number(entry.written) || 0);
        return {
          agency_id: entry.agency_id,
          marker: {
            contracts,
            count,
            share: roundShare(count, contracts),
            by_method: formatMethodCounts(entry),
          },
        };
      }),
    };
  } finally {
    db.close();
  }
}

export function loadSmallPurchasesSummary(root, { manifestOverride = null, history = null, planIndex = null, crosswalk = null } = {}) {
  const loaded = readRegisteredContractsSync(root, manifestOverride);
  return summarizeSmallPurchases({
    rows: loaded?.rows || null,
    snapshotDate: loaded?.snapshotDate || null,
    generatedAt: loaded?.generatedAt || null,
    schema: loaded?.schema || null,
    history,
    planIndex,
    crosswalk,
  });
}
