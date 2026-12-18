import test from "node:test";
import assert from "node:assert/strict";
import {
  RFX_PORTAL,
  cleanPassportRfpId,
  passportRfxHandoffUrl,
} from "../worker/src/lib/passport_parse.mjs";
import { solicitationHandoff } from "../worker/src/lib/action_registry.mjs";
import { buildPassportDiscovery, readPassportDiscovery } from "../worker/src/passport_discovery.mjs";

test("cleanPassportRfpId accepts numeric ids and strips BOM", () => {
  assert.equal(cleanPassportRfpId("36426"), "36426");
  assert.equal(cleanPassportRfpId("\uFEFF37808"), "37808");
  assert.equal(cleanPassportRfpId("RFX-88"), null);
  assert.equal(cleanPassportRfpId(""), null);
  assert.equal(cleanPassportRfpId(null), null);
});

test("passportRfxHandoffUrl deep-links numeric rfp_id; else browse portal", () => {
  assert.equal(
    passportRfxHandoffUrl("36426"),
    "https://passport.cityofnewyork.us/page.aspx/en/bpm/process_manage_extranet/36426",
  );
  assert.equal(passportRfxHandoffUrl(null), RFX_PORTAL);
  assert.equal(passportRfxHandoffUrl("nope"), RFX_PORTAL);
});

test("solicitationHandoff uses extranet when rfp_id is on matched detail", () => {
  const handoff = solicitationHandoff({
    kind: "solicitation",
    pin: "06827Y0513",
    rfx_detail: {
      status: "matched",
      portal: RFX_PORTAL,
      detail: { epin: "06827Y0513", rfp_id: "37808", rfx_status: "Released" },
    },
  });
  assert.match(handoff.destination, /process_manage_extranet\/37808$/);
});

const DISCOVERY_NOW = new Date("2026-12-12T17:00:00.000Z");
const DISCOVERY_META = {
  ingested_at: "2026-12-12T12:00:00.000Z",
  last_ok: "true",
  last_modified: JSON.stringify({ rfx: "2026-12-12T11:00:00.000Z" }),
};

function discoveryRow(fields) {
  return {
    epin: fields.epin,
    epin_norm: fields.epin,
    rfp_id: fields.rfp_id,
    procurement_name: fields.name,
    agency: "Department of Education",
    rfx_status: "Released",
    release_date: "12/1/2026",
    due_date: "12/20/2026",
    procurement_method: fields.method,
    main_commodity: "Educational Services",
    industry: fields.industry ?? null,
  };
}

test("discovery reads notice request ids and methods to link a compatible solicitation", async () => {
  const queries = [];
  const notices = [
    {
      request_id: "20261100001",
      pin: "85827Y1435",
      selection_method_description: "Request for Proposals",
    },
    {
      request_id: "20261100002",
      pin: "85827Y1435",
      selection_method_description: "Competitive Sealed Bids",
    },
  ];
  const rfx = [discoveryRow({ epin: "85827Y1435", rfp_id: "51001", name: "Compatible RFP", method: "RFP" })];
  const db = {
    prepare(sql) {
      const text = String(sql);
      queries.push(text);
      const api = {
        bind() { return api; },
        async all() {
          if (/passport_ingest_meta/.test(text)) {
            return {
              results: Object.entries(DISCOVERY_META).map(([key, value]) => ({ key, value })),
            };
          }
          if (/FROM notices/.test(text)) return { results: notices };
          if (/COUNT\s*\(\s*\*\s*\)/i.test(text)) return { results: [{ n: rfx.length }] };
          if (/FROM passport_rfx/.test(text)) return { results: rfx };
          return { results: [] };
        },
      };
      return api;
    },
  };
  const result = await readPassportDiscovery(
    { DB: db },
    { now: DISCOVERY_NOW, includeRounds: true, limit: 25 },
  );
  assert.equal(result.ok, true);
  const noticeQuery = queries.find((sql) => /FROM notices/.test(sql));
  assert.equal(noticeQuery, "SELECT request_id, pin, selection_method_description FROM notices");
  assert.equal(result.body.requests.length, 1);
  assert.equal(result.body.requests[0].notice_pin_match, true);
  assert.equal(result.body.requests[0].matched_notice_request_id, "20261100001");
});

test("discovery withholds matched_notice_request_id for incompatible method classes", () => {
  const result = buildPassportDiscovery({
    now: DISCOVERY_NOW,
    meta: DISCOVERY_META,
    includeRounds: true,
    rows: [
      discoveryRow({ epin: "85827Y1435", rfp_id: "51001", name: "RFP round", method: "Request for Proposals" }),
      discoveryRow({ epin: "85827Y1436", rfp_id: "51002", name: "Bid round", method: "Competitive Sealed Bid" }),
    ],
    notices: [
      {
        request_id: "20261100001",
        pin: "85827Y1435",
        selection_method_description: "Competitive Sealed Bids",
      },
      {
        request_id: "20261100002",
        pin: "85827Y1436",
        selection_method_description: "Competitive Sealed Bids",
      },
    ],
  });
  assert.equal(result.ok, true);
  const byEpin = Object.fromEntries(result.body.requests.map((request) => [request.epin, request]));
  assert.equal(byEpin["85827Y1435"].notice_pin_match, true);
  assert.equal(byEpin["85827Y1435"].matched_notice_request_id, null);
  assert.equal(byEpin["85827Y1436"].notice_pin_match, true);
  assert.equal(byEpin["85827Y1436"].matched_notice_request_id, "20261100002");
});
