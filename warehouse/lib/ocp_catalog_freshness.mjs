/**
 * Decide when the OCP Recent Contract Awards catalog is behind the publisher,
 * and when a rebuilt serve lookup is an older snapshot than the one already
 * committed. Both decisions are pure: callers perform the fetch and the write.
 *
 * The hard-maximum freshness age stays 720 hours. An older full catalog is
 * not a reason to raise that limit or to replace a newer committed snapshot.
 */

const DAY = /^(\d{4}-\d{2}-\d{2})/;

export function utcDay(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value > 10_000_000_000 ? value : value * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
  }
  const text = String(value).trim();
  const leading = DAY.exec(text);
  if (leading) return leading[1];
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString().slice(0, 10);
}

function wholeCount(value) {
  const count = typeof value === "number" ? value : Number(String(value ?? "").replace(/,/g, ""));
  return Number.isInteger(count) && count >= 0 ? count : null;
}

/**
 * @param {object|null|undefined} metadata Socrata view document
 * @param {object|object[]|null|undefined} aggregateRows count / max(start_date) rows
 */
export function publisherCensusFromPayloads(metadata, aggregateRows) {
  const row = Array.isArray(aggregateRows) ? aggregateRows[0] : aggregateRows;
  return {
    rows_updated_at: metadata?.rowsUpdatedAt ?? null,
    row_count: wholeCount(row?.row_count ?? row?.count ?? row?.count_1 ?? row?.["count(*)"]),
    max_start_date: row?.max_start_date ?? row?.max ?? null,
  };
}

/**
 * Whether the retained catalog must be replaced by a bulk ingest before a
 * serve lookup may be published.
 *
 * @param {{ snapshot_date?: string|null, max_start_date?: string|null, row_count?: number|null }} catalog
 * @param {{ rows_updated_at?: number|string|null, max_start_date?: string|null, row_count?: number|null }|null|undefined} publisher
 * @returns {{ action: "ingest"|"skip", reason: string }}
 */
export function ocpBulkIngestDecision({ catalog, publisher } = {}) {
  if (!publisher || typeof publisher !== "object") {
    return { action: "skip", reason: "publisher_metadata_unavailable" };
  }
  const catalogStart = utcDay(catalog?.max_start_date);
  const publisherStart = utcDay(publisher.max_start_date);
  const catalogSnap = utcDay(catalog?.snapshot_date);
  const publisherUpdated = utcDay(publisher.rows_updated_at);
  const catalogRows = wholeCount(catalog?.row_count);
  const publisherRows = wholeCount(publisher.row_count);
  const startAhead = Boolean(catalogStart && publisherStart && publisherStart > catalogStart);
  const countAhead = catalogRows != null && publisherRows != null && publisherRows > catalogRows;
  const clockAhead = Boolean(catalogSnap && publisherUpdated && publisherUpdated > catalogSnap);
  if (startAhead || countAhead || clockAhead) {
    return { action: "ingest", reason: "publisher_ahead_of_catalog" };
  }
  return { action: "skip", reason: "catalog_covers_publisher" };
}

export const OCP_BULK_INGEST_ARGS = Object.freeze([
  "--dataset",
  "ocp-recent-contract-awards",
  "--bulk",
  "--ack-large",
]);

export function ocpSourceVintage(doc) {
  return utcDay(doc?.source_snapshot?.snapshot_date);
}

export function isOcpFullCatalog(doc) {
  return doc?.mode === "bulk_warehouse"
    && doc?.source_snapshot?.limited !== true
    && Number.isInteger(doc?.row_count)
    && doc.row_count >= 1000;
}
