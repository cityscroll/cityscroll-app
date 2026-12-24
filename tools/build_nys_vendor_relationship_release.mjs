// Fold a Department of State stem resolution and paged SODA rows into the
// stem-keyed release the lobbying browse view and vendor pages read.
//
//   node tools/build_nys_vendor_relationship_release.mjs
//
// Inputs default to empty. Pass JSON paths with --dos, --state-lobbying,
// and --fundraising. Each file is the N5a resolution document or a page
// report whose `records` array holds the selected columns.

import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { vendorStem } from "../entity_resolution/normalizers/vendor_stem.mjs";
import {
  DOS_SOURCE,
  NYC_FUNDRAISING_SOURCE,
  NYS_LOBBYING_SOURCE,
  RELATIONSHIP_RELEASE_SCHEMA,
} from "../site/nys_vendor_relationship.mjs";

const MUNICIPAL_PROCUREMENT = /municipal procurement/i;

function readJson(file) {
  if (!file) return null;
  return JSON.parse(readFileSync(file, "utf8"));
}

function cleanDate(value) {
  const match = String(value ?? "").match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : "";
}

function money(value) {
  if (value == null || value === "") return null;
  const number = Number(String(value).replace(/[$,]/g, ""));
  return Number.isFinite(number) ? Math.round(number * 100) / 100 : null;
}

function stemOf(name) {
  return vendorStem(String(name ?? "")) || "";
}

function emptyBucket(stem) {
  return {
    stem,
    state_reports: 0,
    state_compensation_cents: 0,
    state_compensation_seen: false,
    municipal_procurement_reports: 0,
    state_years: [],
    fundraising_reports: 0,
    fundraising_raised_cents: 0,
    fundraising_raised_seen: false,
    corporate: null,
    shared_process_address: "",
    shared_process_cluster_size: 0,
  };
}

function rememberYear(years, year) {
  if (!years.includes(year)) years.push(year);
}

export function buildRelationshipRelease({
  dosResolution = null,
  stateLobbyingRecords = [],
  fundraisingRecords = [],
  asOf = {},
} = {}) {
  const buckets = new Map();
  const ensure = (stem) => {
    let bucket = buckets.get(stem);
    if (!bucket) {
      bucket = emptyBucket(stem);
      buckets.set(stem, bucket);
    }
    return bucket;
  };

  for (const row of stateLobbyingRecords || []) {
    const client = row?.beneficial_client_name || row?.contractual_client_name || row?.principal_lobbyist_name || "";
    const stem = stemOf(client);
    if (!stem) continue;
    const bucket = ensure(stem);
    bucket.state_reports += 1;
    const compensation = money(row?.compensation);
    if (compensation != null) {
      bucket.state_compensation_seen = true;
      bucket.state_compensation_cents += Math.round(compensation * 100);
    }
    const year = String(row?.reporting_year ?? "").match(/^(?:19|20|21)\d{2}$/);
    if (year) rememberYear(bucket.state_years, year[0]);
    const focus = `${row?.lobbying_focus || ""} ${row?.focus_type || ""} ${row?.type_of_lobbying || ""}`;
    if (MUNICIPAL_PROCUREMENT.test(focus)) bucket.municipal_procurement_reports += 1;
  }

  for (const row of fundraisingRecords || []) {
    const stem = stemOf(row?.entity_name);
    if (!stem) continue;
    const bucket = ensure(stem);
    bucket.fundraising_reports += 1;
    const raised = money(row?.total_raised);
    if (raised != null) {
      bucket.fundraising_raised_seen = true;
      bucket.fundraising_raised_cents += Math.round(raised * 100);
    }
  }

  for (const match of dosResolution?.matches || []) {
    const stem = stemOf(match?.stem) || stemOf(match?.name);
    if (!stem) continue;
    const bucket = ensure(stem);
    const days = Number.isInteger(match?.days_before_award) ? match.days_before_award : null;
    bucket.corporate = {
      dos_id: match?.dos_id ? String(match.dos_id) : "",
      formation_date: cleanDate(match?.formation_date),
      award_date: cleanDate(match?.award_date),
      days_before_award: days,
      newly_formed_at_award: match?.newly_formed_at_award === true,
      no_location_address: match?.shell_at_award === true,
      source_url: DOS_SOURCE.url,
      dataset_id: DOS_SOURCE.dataset_id,
    };
  }

  for (const cluster of dosResolution?.service_of_process_clusters || []) {
    const address = String(cluster?.address || "").replace(/\s+/g, " ").trim().toUpperCase();
    const size = Number(cluster?.size) || (Array.isArray(cluster?.dos_ids) ? cluster.dos_ids.length : 0);
    if (!address || size < 2) continue;
    for (const raw of cluster?.stems || []) {
      const stem = stemOf(raw);
      if (!stem) continue;
      const bucket = ensure(stem);
      bucket.shared_process_address = address;
      bucket.shared_process_cluster_size = size;
    }
  }

  const byStem = {};
  for (const stem of [...buckets.keys()].sort()) {
    const bucket = buckets.get(stem);
    byStem[stem] = {
      stem,
      state_lobbying: bucket.state_reports > 0 ? {
        reports: bucket.state_reports,
        compensation: bucket.state_compensation_seen ? Math.round(bucket.state_compensation_cents) / 100 : null,
        municipal_procurement_reports: bucket.municipal_procurement_reports,
        years: bucket.state_years.slice().sort(),
        source_url: NYS_LOBBYING_SOURCE.url,
        dataset_id: NYS_LOBBYING_SOURCE.dataset_id,
      } : null,
      fundraising: bucket.fundraising_reports > 0 ? {
        reports: bucket.fundraising_reports,
        total_raised: bucket.fundraising_raised_seen ? Math.round(bucket.fundraising_raised_cents) / 100 : null,
        source_url: NYC_FUNDRAISING_SOURCE.url,
        dataset_id: NYC_FUNDRAISING_SOURCE.dataset_id,
      } : null,
      corporate: bucket.corporate,
      shared_process_address: bucket.shared_process_cluster_size >= 2 ? bucket.shared_process_address : "",
      shared_process_cluster_size: bucket.shared_process_cluster_size >= 2 ? bucket.shared_process_cluster_size : 0,
    };
  }

  return {
    schema: RELATIONSHIP_RELEASE_SCHEMA,
    sources: {
      state_lobbying: { ...NYS_LOBBYING_SOURCE, as_of: cleanDate(asOf.state_lobbying) },
      fundraising: { ...NYC_FUNDRAISING_SOURCE, as_of: cleanDate(asOf.fundraising) },
      corporate: { ...DOS_SOURCE, as_of: cleanDate(asOf.corporate || dosResolution?.generated_at) },
    },
    newly_formed_window_days: Number(dosResolution?.newly_formed_window_days) || 122,
    by_stem: byStem,
  };
}

function main() {
  const { values } = parseArgs({
    options: {
      dos: { type: "string" },
      "state-lobbying": { type: "string" },
      fundraising: { type: "string" },
      out: { type: "string", default: "site/data/nys_vendor_relationship_release.json" },
    },
  });
  const stateDoc = readJson(values["state-lobbying"]);
  const fundDoc = readJson(values.fundraising);
  const release = buildRelationshipRelease({
    dosResolution: readJson(values.dos),
    stateLobbyingRecords: stateDoc?.records || stateDoc || [],
    fundraisingRecords: fundDoc?.records || fundDoc || [],
  });
  writeFileSync(values.out, `${JSON.stringify(release)}\n`);
}

if (process.argv[1] && process.argv[1].endsWith("build_nys_vendor_relationship_release.mjs")) {
  main();
}
