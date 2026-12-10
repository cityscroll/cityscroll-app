import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { projectContractAwardSearchDocument } from "../site/contract_award_search_producer.mjs";
import { formatSearchSummaryCurrency } from "../worker/src/lib/search_read_model.mjs";
import {
  broaderDistrictCountLabel,
  renderNearYouBroaderDistrictsHtml,
} from "../site/near_you_broader_districts.mjs";
import {
  nearYouEventTimeLabel,
  nearYouRecordInspectionFacts,
} from "../site/near_you_record_inspection.mjs";

test("contract award search producer formats raw integer dollar amounts with $ and commas", () => {
  const result = projectContractAwardSearchDocument({
    request_id: "20261209001",
    start_date: "2026-12-09",
    agency_name: "Youth and Community Development",
    type_of_notice_description: "Award",
    short_title: "COMPASS School-Based NAQ",
    pin: "26026P0001001",
    contract_amount: "1170000",
    vendor_name: "Example Youth Org",
  });
  assert.equal(result.outcome, "indexed");
  assert.equal(result.document.summary, "Youth and Community Development · Example Youth Org · $1,170,000");
});

test("search read model formats legacy unformatted trailing dollar amounts for procurement records", () => {
  assert.equal(
    formatSearchSummaryCurrency("Youth and Community Development · Example Org · 256057155", {
      object_type: "procurement",
      domain: "contracts",
    }),
    "Youth and Community Development · Example Org · $256,057,155",
  );
  assert.equal(
    formatSearchSummaryCurrency("Brooklyn CB 14 · Room 2026", {
      object_type: "meeting",
      domain: "meetings",
    }),
    "Brooklyn CB 14 · Room 2026",
  );
});

test("near-you broader district label uses singular grammar for 1 record", () => {
  assert.equal(broaderDistrictCountLabel(1), "1 record in this district");
  assert.equal(broaderDistrictCountLabel(2), "2 records in this district");
  const html = renderNearYouBroaderDistrictsHtml({
    districts: [{ id: "K14", key: "geography:community_district:K14", label: "Brooklyn CB 14", count: 1, records: [] }],
  });
  assert.match(html, /1 record in this district/);
  assert.doesNotMatch(html, /1 records in this district/);
});

test("near-you event time and date formatting stay in New York civil time with 12-hour AM/PM", () => {
  // Naive NYC civil timestamps must never shift -5h to 05:00 on UTC Workers
  assert.equal(nearYouEventTimeLabel("2026-12-10T10:00:00"), "10:00 AM");
  assert.equal(nearYouEventTimeLabel("2026-12-10T18:30:00"), "6:30 PM");
  assert.equal(nearYouEventTimeLabel("2026-12-10T00:00:00"), "12:00 AM");
  assert.equal(nearYouEventTimeLabel("2026-12-10T12:00:00"), "12:00 PM");
  // Explicit offset timestamps convert to America/New_York 12-hour AM/PM
  assert.equal(nearYouEventTimeLabel("2026-09-23T18:30:00-04:00"), "6:30 PM");
  assert.equal(nearYouEventTimeLabel("2026-12-14T19:00:00-05:00"), "7:00 PM");
  assert.equal(nearYouEventTimeLabel("2026-12-10"), null);

  // Evening meetings must not roll over into the next UTC calendar day
  const facts = nearYouRecordInspectionFacts({
    id: "meeting:test",
    title: "Evening Board Meeting",
    route: "/meetings/test/",
    date: "2026-12-14T19:00:00-05:00",
    event_date: "2026-12-14T19:00:00-05:00",
  }, { now: "2026-12-10T15:00:00.000Z" });
  assert.equal(facts.date_label, "Dec 14, 2026");
  assert.equal(facts.time_label, "7:00 PM");
});

test("near-you compact map attribution reserves room for the 44px toggle button", () => {
  const css = readFileSync(new URL("../site/civic-documents.css", import.meta.url), "utf8");
  assert.match(css, /\.near-map-enhanced \.maplibregl-ctrl-attrib\.maplibregl-compact\s*\{[^}]*max-width:/);
  assert.match(css, /\.near-map-enhanced \.maplibregl-ctrl-attrib\.maplibregl-compact-show\s*\{[^}]*padding:[^;]*var\(--control-min-size\)/);
});
