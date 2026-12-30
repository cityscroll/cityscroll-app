import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { projectAgencyContractingFindings, renderAgencyContractingFindings } from "../site/agency_contracting_findings.mjs";
import { buildAgencyConstellationView } from "../site/agency_constellation_model.mjs";
import { renderAgencyConstellationDeferredFragment, renderAgencyConstellationDocument } from "../site/agency_constellation.mjs";
import { reconcileAgencyIdentity } from "../site/agency_identity.mjs";
import { publisherAgencyRows } from "../tools/lib/agency_publisher_crosswalk.mjs";

const ROOT = new URL("..", import.meta.url).pathname;

const publisherRows = [
  {
    canonical_id: "parks-and-recreation",
    canonical_name: "Parks and Recreation",
    variants: ["Parks and Recreation", "Department of Parks and Recreation"],
  },
  {
    canonical_id: "citywide-administrative-services",
    canonical_name: "Department of Citywide Administrative Services",
    variants: ["Department of Citywide Administrative Services", "DCAS Division of Municipal Supply"],
  },
];

function document(rowsByIndicator) {
  const indicators = {};
  for (const [id, rows] of Object.entries(rowsByIndicator)) {
    const columns = rows.columns;
    indicators[id] = {
      overview: { title: rows.title },
      agency_rows: {
        source_vocabulary: rows.source,
        columns,
        rows: rows.rows,
      },
    };
  }
  return { indicators };
}

const NOTICE_COLUMNS = ["agency", "notices", "short_or_expired_share", "small_base"];

test("one printed name keeps its own counts and share", () => {
  const reading = projectAgencyContractingFindings("parks-and-recreation", document({
    city_record_notice_timing: {
      title: "City Record notice deadlines and special-case purchases",
      source: "City Record agency name",
      columns: NOTICE_COLUMNS,
      rows: [["Parks and Recreation", 40, "0.250000", false]],
    },
  }), publisherRows);
  assert.equal(reading.findings.length, 1);
  assert.equal(reading.findings[0].lines.length, 1);
  assert.equal(reading.findings[0].lines[0].counts[0].text, "40");
  assert.equal(reading.findings[0].lines[0].shares[0].text, "25.0% of notices with a due date");
  const html = renderAgencyContractingFindings(reading);
  assert.match(html, /Contracting findings/);
  assert.match(html, /href="\/oversight\/short-deadlines\/"/);
  assert.match(html, /Names come from City Record agency name/);
  assert.match(html, /does not show that a rule was broken/);
  assert.doesNotMatch(html, /vendor/i);
});

test("several printed names stay separate lines and are not added", () => {
  const reading = projectAgencyContractingFindings("citywide-administrative-services", document({
    registration_retroactivity: {
      title: "Contract registration after the start or end date",
      source: "Checkbook NYC contract agency",
      columns: ["agency", "dated_registrations", "june_share", "small_base"],
      rows: [
        ["Department of Citywide Administrative Services", 10, "0.100000", false],
        ["DCAS Division of Municipal Supply", 4, null, true],
      ],
    },
  }), publisherRows);
  const lines = reading.findings[0].lines;
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((line) => line.printed_name), [
    "Department of Citywide Administrative Services",
    "DCAS Division of Municipal Supply",
  ]);
  assert.deepEqual(lines.map((line) => line.counts[0].text), ["10", "4"]);
  const html = renderAgencyContractingFindings(reading);
  assert.doesNotMatch(html, />14</);
  assert.match(html, /Department of Citywide Administrative Services/);
  assert.match(html, /DCAS Division of Municipal Supply/);
});

test("a null share says the base is too small to give a share", () => {
  const reading = projectAgencyContractingFindings("parks-and-recreation", document({
    city_record_notice_timing: {
      title: "City Record notice deadlines and special-case purchases",
      source: "City Record agency name",
      columns: NOTICE_COLUMNS,
      rows: [["Department of Parks and Recreation", 8, null, true]],
    },
  }), publisherRows);
  assert.equal(reading.findings[0].lines[0].shares[0].text, "too few to give a share");
  assert.match(renderAgencyContractingFindings(reading), /too few to give a share/);
});

test("a drift judgement is printed in words, including too few awards", () => {
  const reading = projectAgencyContractingFindings("parks-and-recreation", document({
    award_method_drift: {
      title: "Contracts awarded without competition, by fiscal year",
      source: "Checkbook NYC contract agency",
      columns: ["agency", "contracts", "noncompetitive_contracts", "trend", "trend_not_judged"],
      rows: [
        ["Department of Parks and Recreation", 30, 12, "rising_and_sustained", false],
        ["Parks and Recreation", 4, 1, null, true],
      ],
    },
  }), publisherRows);
  assert.deepEqual(reading.findings[0].lines.map((line) => line.judgement), [
    "rising and sustained",
    "too few awards to judge",
  ]);
  const html = renderAgencyContractingFindings(reading);
  assert.match(html, /rising and sustained/);
  assert.match(html, /too few awards to judge/);
});

test("more than five printed names collapse to a count and the full table", () => {
  const rows = Array.from({ length: 6 }, (_, index) => [`Community Board ${index + 1}`, 3, null, true]);
  const localRows = [{
    canonical_id: "community-boards",
    canonical_name: "Community Boards",
    variants: rows.map((row) => row[0]),
  }];
  const reading = projectAgencyContractingFindings("community-boards", document({
    registration_retroactivity: {
      title: "Contract registration after the start or end date",
      source: "Checkbook NYC contract agency",
      columns: ["agency", "dated_registrations", "june_share", "small_base"],
      rows,
    },
  }), localRows);
  assert.equal(reading.findings[0].printed_name_count, 6);
  assert.deepEqual(reading.findings[0].lines, []);
  const html = renderAgencyContractingFindings(reading);
  assert.match(html, /6 printed names resolve to this agency/);
  assert.match(html, /href="\/oversight\/retroactive-registration\/#every-agency"/);
  assert.doesNotMatch(html, /Community Board 1/);
});

test("the section is written into the document and kept out of the relationship fragment", () => {
  const sources = {
    publisher_agency_rows: publisherRows,
    institution_petition_procedures: { by_agency: {} },
    procurement_oversight: document({
      city_record_notice_timing: {
        title: "City Record notice deadlines and special-case purchases",
        source: "City Record agency name",
        columns: NOTICE_COLUMNS,
        rows: [["Parks and Recreation", 8, null, true]],
      },
    }),
  };
  const view = buildAgencyConstellationView("parks-and-recreation", sources);
  const html = renderAgencyConstellationDocument(view);
  assert.match(html, /id="agency-contracting-findings"/);
  assert.match(html, /too few to give a share/);
  assert.ok(Buffer.byteLength(html) < 35 * 1024);
  assert.equal(renderAgencyConstellationDeferredFragment(view).includes("agency-contracting-findings"), false);
  const empty = buildAgencyConstellationView("office-of-the-mayor", {
    ...sources,
    publisher_agency_rows: [
      ...publisherRows,
      { canonical_id: "office-of-the-mayor", canonical_name: "Office of the Mayor", variants: ["Office of the Mayor"] },
    ],
  });
  assert.equal(renderAgencyConstellationDocument(empty).includes("agency-contracting-findings"), false);
});

test("an agency with no resolved row has no section", () => {
  const reading = projectAgencyContractingFindings("office-of-the-mayor", document({
    city_record_notice_timing: {
      title: "City Record notice deadlines and special-case purchases",
      source: "City Record agency name",
      columns: NOTICE_COLUMNS,
      rows: [["Parks and Recreation", 40, "0.250000", false]],
    },
  }), publisherRows);
  assert.equal(reading, null);
  assert.equal(renderAgencyContractingFindings(reading), "");
});

// The daily refresh adds agency pages and moves the counts, so this states the
// rule rather than one day's totals: a page shows findings exactly when a
// published row names its agency.
test("an agency page shows contracting findings exactly when a published row names the agency", () => {
  const oversight = JSON.parse(readFileSync(join(ROOT, "site/data/procurement_oversight_indicators.json"), "utf8"));
  const crosswalk = JSON.parse(readFileSync(join(ROOT, "worker/src/data/agency_crosswalk.json"), "utf8"));
  const rows = publisherAgencyRows(crosswalk);
  const pages = readdirSync(join(ROOT, "site/agencies")).filter((name) => name !== "index.html");
  const named = new Map();
  for (const [id, indicator] of Object.entries(oversight.indicators || {})) {
    const table = indicator.agency_rows;
    if (!table) continue;
    const agencyIndex = table.columns.indexOf("agency");
    for (const row of table.rows) {
      const agency = reconcileAgencyIdentity(row[agencyIndex], rows).canonical_id;
      named.set(agency, (named.get(agency) || new Set()).add(id));
    }
  }
  const expected = pages.filter((page) => named.has(page));
  assert.ok(expected.length / pages.length > 0.85, `${expected.length} of ${pages.length} agency pages have findings`);
  // Every page without a row, and every sixth page with one: one projection reads all the tables.
  const checked = pages.filter((page, index) => !named.has(page) || index % 6 === 0);
  for (const page of checked) assert.equal(Boolean(projectAgencyContractingFindings(page, oversight, rows)), named.has(page), page);
  const parks = projectAgencyContractingFindings("parks-and-recreation", oversight, rows);
  assert.equal(parks.findings.length, named.get("parks-and-recreation").size);
  assert.ok(parks.findings.every((finding) => finding.lines.length === 1));
  const boards = projectAgencyContractingFindings("community-boards", oversight, rows);
  const collapsed = boards.findings.filter((finding) => finding.lines.length === 0);
  assert.ok(collapsed.length >= 1);
  assert.ok(collapsed.every((finding) => finding.printed_name_count > 5));
});
