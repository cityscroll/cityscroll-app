import assert from "node:assert/strict";
import test from "node:test";

import {
  loadLobbyingAwardsIndex,
  parseLobbyingAwardsQuery,
  queryLobbyingAwards,
  renderLobbyingAwardsCsv,
  renderLobbyingAwardsPage,
} from "../site/lobbying_awards_view.mjs";
import { buildRelationshipRelease } from "../tools/build_nys_vendor_relationship_release.mjs";
import {
  readVendorPublicRecords,
  renderVendorEvidence,
  VENDOR_RELATIONSHIP_RELEASE_PATH,
} from "../site/vendor_document.mjs";

const ADDRESS = "1 PROCESS PLAZA NEW YORK NY 10001";

function release() {
  return buildRelationshipRelease({
    asOf: { state_lobbying: "2026-12-01", fundraising: "2026-12-01", corporate: "2026-12-01" },
    dosResolution: {
      schema: "cityscroll.nys_dos_stem_resolution.v1",
      newly_formed_window_days: 122,
      matches: [
        {
          stem: "HARBOR ARTS",
          name: "Harbor Arts LLC",
          award_date: "2024-05-01",
          dos_id: "555",
          formation_date: "2024-03-01",
          days_before_award: 61,
          newly_formed_at_award: true,
          shell_at_award: false,
          service_of_process_address: ADDRESS,
        },
        {
          stem: "RIVER WORKS",
          name: "River Works Inc",
          award_date: "2020-01-15",
          dos_id: "556",
          formation_date: "2010-01-15",
          days_before_award: 3652,
          newly_formed_at_award: false,
          shell_at_award: false,
          service_of_process_address: ADDRESS,
        },
      ],
      service_of_process_clusters: [{
        address: ADDRESS,
        dos_ids: ["555", "556"],
        stems: ["HARBOR ARTS", "RIVER WORKS"],
        size: 2,
      }],
    },
    stateLobbyingRecords: [
      {
        unique_id: "u1",
        reporting_year: "2024",
        beneficial_client_name: "Harbor Arts LLC",
        compensation: "1000",
        lobbying_focus: "Municipal Procurement",
      },
      {
        unique_id: "u2",
        reporting_year: "2024",
        contractual_client_name: "River Works Inc",
        compensation: "50",
      },
    ],
    fundraisingRecords: [
      { report_id: "R1", entity_name: "Harbor Arts LLC", total_raised: "250" },
    ],
  });
}

function indexDoc() {
  return {
    manifest: { facets: {} },
    relationship_release: release(),
    rows: [
      {
        org_key: "HARBOR ARTS",
        display_name: "Harbor Arts",
        vendor_stems: ["HARBOR ARTS"],
        report_years: [2024],
        compensation_by_year: { 2024: 10 },
        firms: [],
        agencies: [],
        subjects: [],
        awards: { notices: 1, dollars: 100, by_year: { 2024: { notices: 1, dollars: 100 } } },
        council_funding: { awards: 0, dollars: 0 },
      },
      {
        org_key: "RIVER WORKS",
        display_name: "River Works",
        vendor_stems: ["RIVER WORKS"],
        report_years: [2024],
        compensation_by_year: {},
        firms: [],
        agencies: [],
        subjects: [],
        awards: { notices: 2, dollars: 200, by_year: { 2024: { notices: 2, dollars: 200 } } },
        council_funding: { awards: 0, dollars: 0 },
      },
    ],
  };
}

test("the release joins state lobbying, fundraising, formation age, and an exact address cluster", () => {
  const built = release();
  assert.equal(built.schema, "cityscroll.nys_vendor_relationship_release.v1");
  assert.equal(built.by_stem["HARBOR ARTS"].state_lobbying.dataset_id, "t9kf-dqbc");
  assert.equal(built.by_stem["HARBOR ARTS"].state_lobbying.municipal_procurement_reports, 1);
  assert.equal(built.by_stem["HARBOR ARTS"].fundraising.dataset_id, "7arw-dbem");
  assert.equal(built.by_stem["HARBOR ARTS"].corporate.days_before_award, 61);
  assert.equal(built.by_stem["HARBOR ARTS"].corporate.newly_formed_at_award, true);
  assert.equal(built.by_stem["HARBOR ARTS"].shared_process_cluster_size, 2);
  assert.equal(built.by_stem["RIVER WORKS"].shared_process_address, ADDRESS);
});

test("browse filters keep only the newly formed organization and the shared address", () => {
  const formed = queryLobbyingAwards(indexDoc(), parseLobbyingAwardsQuery("newly_formed=1"));
  assert.deepEqual(formed.rows.map((row) => row.display_name), ["Harbor Arts"]);
  assert.match(renderLobbyingAwardsPage(formed), /data\.ny\.gov\/d\/t9kf-dqbc/);
  assert.match(renderLobbyingAwardsPage(formed), /Within 122 days of the award/);
  assert.match(renderLobbyingAwardsPage(formed), /1 municipal procurement/);

  const shared = queryLobbyingAwards(indexDoc(), parseLobbyingAwardsQuery(`shared_address=${encodeURIComponent(ADDRESS)}`));
  assert.deepEqual(shared.rows.map((row) => row.org_key).sort(), ["HARBOR ARTS", "RIVER WORKS"]);
  const csv = renderLobbyingAwardsCsv(shared);
  assert.match(csv, /NY State lobbying source/);
  assert.match(csv, /Shared service-of-process address/);
  assert.match(csv, new RegExp(ADDRESS));
});

test("a vendor page cites the same official records", async () => {
  const body = release();
  const records = await readVendorPublicRecords(async (path) => {
    if (path === VENDOR_RELATIONSHIP_RELEASE_PATH) return body;
    throw new Error("missing");
  }, "HARBOR ARTS");
  const html = renderVendorEvidence({
    stem: "HARBOR ARTS",
    state_lobbying: records.state_lobbying,
    fundraising: records.fundraising,
    corporate_age: records.corporate_age,
    shared_process_address: records.shared_process_address,
  });
  assert.match(html, /NY State lobbying reports/);
  assert.match(html, /https:\/\/data\.ny\.gov\/d\/t9kf-dqbc/);
  assert.match(html, /Fundraising and political consulting reports/);
  assert.match(html, /https:\/\/data\.cityofnewyork\.us\/d\/7arw-dbem/);
  assert.match(html, /61 days before the award/);
  assert.match(html, /https:\/\/data\.ny\.gov\/d\/n9v6-gdp6/);
  assert.match(html, /shared_address=/);
  assert.match(html, /2 verified Department of State records/);
});

test("the awards index still loads when the relationship release is absent", async () => {
  const loaded = await loadLobbyingAwardsIndex({
    readAsset: async (path) => {
      if (path.endsWith("manifest.json") && path.includes("lobbying_awards")) {
        return { ok: true, json: async () => ({ parts: [] }) };
      }
      return { ok: false };
    },
  });
  assert.equal(loaded.relationship_release, null);
  const page = renderLobbyingAwardsPage(queryLobbyingAwards({ manifest: {}, rows: [] }, ""));
  assert.doesNotMatch(page, /t9kf-dqbc/);
});
