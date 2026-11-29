/**
 * Publisher-ahead and older-snapshot decisions for the OCP awards catalog.
 *
 * These decisions are pure. The bulk ingest and the serve write stay in the
 * builder, and the 720-hour hard maximum is not an input here.
 *
 *   node --test test/ocp_catalog_freshness.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  isOcpFullCatalog,
  ocpBulkIngestDecision,
  ocpSourceVintage,
  publisherCensusFromPayloads,
  utcDay,
} from "../warehouse/lib/ocp_catalog_freshness.mjs";

const CATALOG = {
  snapshot_date: "2026-10-05",
  max_start_date: "2026-10-05T00:00:00.000",
  row_count: 53823,
};

test("publisher census reads Socrata count and row_count keys", () => {
  const fromCount = publisherCensusFromPayloads(
    { rowsUpdatedAt: 1795959909 },
    [{ count: "54125", max_start_date: "2026-11-27T00:00:00.000" }],
  );
  assert.equal(fromCount.row_count, 54125);
  assert.equal(fromCount.max_start_date, "2026-11-27T00:00:00.000");
  assert.equal(utcDay(fromCount.rows_updated_at), "2026-11-29");

  const fromAlias = publisherCensusFromPayloads(
    { rowsUpdatedAt: "2026-11-29T13:45:09Z" },
    { row_count: 54125, max_start_date: "2026-11-27" },
  );
  assert.equal(fromAlias.row_count, 54125);
  assert.equal(utcDay(fromAlias.rows_updated_at), "2026-11-29");
});

test("bulk ingest runs when the publisher start date, row count, or update day is ahead", () => {
  assert.equal(ocpBulkIngestDecision({
    catalog: CATALOG,
    publisher: {
      rows_updated_at: 1795959909,
      max_start_date: "2026-11-27T00:00:00.000",
      row_count: 54125,
    },
  }).action, "ingest");

  assert.deepEqual(ocpBulkIngestDecision({
    catalog: { ...CATALOG, max_start_date: "2026-11-27", snapshot_date: "2026-11-29" },
    publisher: {
      rows_updated_at: "2026-11-29T13:45:09Z",
      max_start_date: "2026-11-27",
      row_count: 54126,
    },
  }), { action: "ingest", reason: "publisher_ahead_of_catalog" });

  assert.equal(ocpBulkIngestDecision({
    catalog: { ...CATALOG, max_start_date: "2026-11-27", row_count: 54125 },
    publisher: {
      rows_updated_at: "2026-11-29T00:00:00Z",
      max_start_date: "2026-11-27",
      row_count: 54125,
    },
  }).reason, "publisher_ahead_of_catalog");
});

test("bulk ingest waits when publisher metadata is missing or the catalog already covers it", () => {
  assert.deepEqual(
    ocpBulkIngestDecision({ catalog: CATALOG, publisher: null }),
    { action: "skip", reason: "publisher_metadata_unavailable" },
  );
  assert.deepEqual(ocpBulkIngestDecision({
    catalog: {
      snapshot_date: "2026-11-29",
      max_start_date: "2026-11-27",
      row_count: 54125,
    },
    publisher: {
      rows_updated_at: "2026-11-29T13:45:09Z",
      max_start_date: "2026-11-27T00:00:00.000",
      row_count: 54125,
    },
  }), { action: "skip", reason: "catalog_covers_publisher" });
});

test("a full OCP catalog is an unlimited bulk export of at least 1000 rows", () => {
  assert.equal(isOcpFullCatalog({
    mode: "bulk_warehouse",
    row_count: 53992,
    source_snapshot: { limited: false, snapshot_date: "2026-11-04" },
  }), true);
  assert.equal(isOcpFullCatalog({
    mode: "bulk_warehouse",
    row_count: 53992,
    source_snapshot: { limited: true, snapshot_date: "2026-11-04" },
  }), false);
  assert.equal(isOcpFullCatalog({
    mode: "bulk_warehouse",
    row_count: 50,
    source_snapshot: { limited: false },
  }), false);
  assert.equal(isOcpFullCatalog({
    mode: "verified_seed",
    row_count: 50000,
    source_snapshot: { limited: false },
  }), false);
  assert.equal(ocpSourceVintage({
    source_snapshot: { snapshot_date: "2026-11-04T04:22:02.123Z" },
  }), "2026-11-04");
  assert.equal(ocpSourceVintage({}), null);
});
