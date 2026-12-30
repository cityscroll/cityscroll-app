// The public oversight pages are built from the committed oversight indicators.
// These tests hold the reader copy on the list and on every finding's page to
// plain language, with every match kept under its evidentiary label. The pages'
// answers, tables and addresses are held by oversight_finding_pages.test.mjs.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  OVERSIGHT_PAGE_PATH,
  OVERSIGHT_FINDING_PAGES_PATH,
  OVERSIGHT_PAGE_SOURCE,
  oversightOutputs,
} from "../tools/build_oversight_page.mjs";
import {
  PROCUREMENT_OVERSIGHT_INDICATORS,
  PROCUREMENT_OVERSIGHT_PAGE_SLUGS,
  projectProcurementOversightIndicator,
} from "../capabilities/procurement_oversight.mjs";
import { proposedStartBeforeCommentClose } from "../capabilities/procurement_contract_signals.mjs";
import { milestonesForContract } from "../worker/src/contract.mjs";

const root = new URL("../", import.meta.url);
const indicators = JSON.parse(readFileSync(new URL(OVERSIGHT_PAGE_SOURCE, root), "utf8"));
const committed = readFileSync(new URL(OVERSIGHT_PAGE_PATH, root), "utf8");
const findingPages = JSON.parse(readFileSync(new URL(OVERSIGHT_FINDING_PAGES_PATH, root), "utf8")).pages;
const pages = new Map(PROCUREMENT_OVERSIGHT_INDICATORS.map((id) => (
  [id, findingPages[PROCUREMENT_OVERSIGHT_PAGE_SLUGS[id]].html]
)));

function visibleText(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<head[\s\S]*?<\/head>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replace(/\s+/g, " ");
}

test("every finding says how it was counted and what it does not prove", () => {
  for (const [id, html] of pages) {
    assert.match(html, /<h2>How it was counted<\/h2>\s*<p>[^<]{80,}<\/p>/, id);
    assert.match(html, /<h2>What this does not prove<\/h2>\s*<ul>\s*(?:<li>[^<]{40,}<\/li>\s*){2,}<\/ul>/, id);
  }
});

test("reader copy carries no build vocabulary and no machine ids", () => {
  for (const html of [committed, ...pages.values()]) {
    const text = visibleText(html);
    for (const word of [
      /\bjoin(?:s|ed|ing)?\b/i, /\bpipeline\b/i, /\breceipts?\b/i, /\bread model\b/i, /\breplay\b/i,
      /\bsnapshot\b/i, /\bsha-?256\b/i, /\bschema\b/i, /\bprojection\b/i, /\bingest/i, /\bparser?\b/i,
      /\bstrands?\b/i, /\bscreening indicator\b/i, /\bevidentiary\b/i,
    ]) {
      assert.doesNotMatch(text, word);
    }
    // No snake_case id reaches the reader (the API address is the one code-like string).
    const withoutAddress = text.replaceAll("api.cityscroll.org/procurement/oversight", "");
    assert.doesNotMatch(withoutAddress, /\b[a-z]+_[a-z_]+\b/);
    for (const id of PROCUREMENT_OVERSIGHT_INDICATORS) assert.ok(!html.includes(id), id);
  }
});

test("every match count is printed with its status, and candidate measures say so", () => {
  const statusRows = (html, label) =>
    [...html.matchAll(/<dt>([^<]+)<\/dt><dd>([^<]+) <span class="oversight-status oversight-status-([a-z]+)">([^<]+)<\/span><\/dd>/g)]
      .filter((row) => row[4] === label)
      .map((row) => `${row[1]} = ${row[2]}`);

  const exclusions = pages.get("vendor_exclusion_overlaps");
  assert.match(exclusions, /<p class="oversight-kind">Possible matches\. <a href="\/oversight\/#reading-the-labels">/);
  assert.match(exclusions, /<table class="oversight-table"><caption>[^<]+ <span class="oversight-status oversight-status-candidate">Candidate<\/span><\/caption>/);
  assert.deepEqual(statusRows(exclusions, "Candidate"), [
    "Possible matches = 12",
    "Same name, exclusion in force during a City contract = 4",
    "Similar name, exclusion in force during a City contract = 4",
    "Exclusion already ended = 4",
  ]);

  const parcels = pages.get("parcel_ownership_and_city_leases");
  assert.match(parcels, /<p class="oversight-kind">Possible matches\. /);
  assert.equal(statusRows(parcels, "Candidate").length, 3);
  const captions = [...parcels.slice(parcels.indexOf('<details class="oversight-more">')).matchAll(/<caption>[^<]+(?: <span[^>]*>([^<]+)<\/span>)?<\/caption>/g)];
  assert.equal(captions.length, 2);
  for (const caption of captions) {
    assert.equal(caption[1], "Candidate", "a table of named owners or vendors is labelled a candidate");
  }

  const vendors = pages.get("vendor_registry_connections");
  const figures = projectProcurementOversightIndicator(indicators, "vendor_registry_connections").figures;
  const links = Object.fromEntries(figures.register_links.by_status.map((row) => [row.evidentiary_status, row.links]));
  const printed = (count) => count.toLocaleString("en-US");
  assert.deepEqual(statusRows(vendors, "Accepted"), [`Links to a register entry, accepted = ${printed(links.accepted)}`]);
  assert.deepEqual(statusRows(vendors, "Contradicted"), [`Links to a register entry, contradicted = ${printed(links.contradicted)}`]);
  assert.equal(statusRows(vendors, "Candidate").length, 4);
  assert.equal(statusRows(vendors, "Shared name").length, 1);
  assert.match(visibleText(committed), /Shared name One name belongs to more than one person/);
});

test("a figure whose candidate status has been stripped stops the build", () => {
  const strip = (value) => {
    if (Array.isArray(value)) return value.forEach(strip);
    if (value && typeof value === "object") {
      delete value.evidentiary_status;
      Object.values(value).forEach(strip);
    }
  };
  for (const id of ["vendor_exclusion_overlaps", "parcel_ownership_and_city_leases", "vendor_registry_connections", "lobbying_and_awards"]) {
    // The indicator keeps its own label; only the counts inside lose theirs.
    const project = (document, wanted) => {
      const indicator = structuredClone(projectProcurementOversightIndicator(document, wanted));
      if (wanted === id) {
        strip(indicator.figures);
        strip(indicator.detail);
      }
      return indicator;
    };
    assert.throws(() => oversightOutputs(indicators, { project }), /must be labelled|carry no/, id);
  }
  // A candidate measure relabelled as a plain count is refused as well.
  const relabelled = (document, wanted) => {
    const indicator = structuredClone(projectProcurementOversightIndicator(document, wanted));
    if (wanted === "vendor_exclusion_overlaps") indicator.evidence.evidentiary_status = "screening_indicator";
    return indicator;
  };
  assert.throws(() => oversightOutputs(indicators, { project: relabelled }), /must stay labelled candidate/);
});

test("the lobbying page keeps every match under its label and names nobody", () => {
  const html = pages.get("lobbying_and_awards");
  const { figures, evidence } = projectProcurementOversightIndicator(indicators, "lobbying_and_awards");
  assert.match(html, /<p class="oversight-kind">Possible matches\. /);
  assert.match(html, /<table class="oversight-table"><caption>[^<]+ <span class="oversight-status oversight-status-candidate">/);
  const pairs = figures.client_and_agency_pairs.with_an_award_by_that_agency;
  assert.equal(pairs.by_status.reduce((sum, row) => sum + row.pairs, 0), pairs.total);
  assert.equal([...html.matchAll(/<dd>[^<]+ <span class="oversight-status /g)].length, 8);
  assert.match(html, /does not show that lobbying led to the award/);
  // The page states the reporting years in its own words.
  assert.match(evidence.scope_note, /lobbying reports from 2021 to 2026/);
  assert.match(visibleText(html), /in reports from 2021 to 2026/);
});

test("the newest measures explain their terms and accuse nobody", () => {
  const added = ["award_method_drift", "market_concentration", "lobbying_and_awards", "nonprofit_funding_dependence"];
  for (const id of added) {
    assert.doesNotMatch(visibleText(pages.get(id)), /suspicious|collusion|favou?ritism|violat|steer|rigg/i, id);
  }
  const markets = visibleText(pages.get("market_concentration"));
  assert.match(markets, /Economists call it the Herfindahl-Hirschman Index, or HHI\./);
  assert.equal(markets.indexOf("HHI"), markets.indexOf("HHI."), "the initials first appear where they are explained");
  const vendors = projectProcurementOversightIndicator(indicators, "market_concentration").detail.vendors_with_the_most_value_among_those_at_many_agencies.listed;
  for (const { vendor } of vendors) {
    assert.ok(markets.includes(vendor), vendor);
    for (const id of added.filter((other) => other !== "market_concentration")) assert.ok(!visibleText(pages.get(id)).includes(vendor), `${id} names ${vendor}`);
  }
});

test("the newest measures say what a figure counts and accuse nobody", () => {
  const added = [
    "change_order_escalation", "payment_fairness", "solicitation_lifecycle", "procurement_plan_execution",
    "contract_closeout", "amendment_velocity", "prequalified_pools", "tech_consulting",
    "noncomp_justifications", "subcontract_equity", "payment_seasonality", "expense_category_forensics",
  ];
  for (const id of added) {
    const text = visibleText(pages.get(id));
    assert.match(pages.get(id), /<h2>What this does not prove<\/h2>/, id);
    assert.doesNotMatch(text, /suspicious|collusion|favou?ritism|violat|steer|rigg|secretly/i, id);
    assert.doesNotMatch(text, /\b(worst|top|highest|largest|ranking)\b/i, id);
  }
  assert.doesNotMatch(visibleText(pages.get("prequalified_pools")), /\b(Inc|LLC|Corp)\b/);
  assert.doesNotMatch(visibleText(pages.get("tech_consulting")), /\b(Inc|LLC|Corp)\b/);
});

test("controls that open tables or column help have short labels with no status in them", () => {
  const summaries = [...[...pages.values()].join("").matchAll(/<summary>([\s\S]*?)<\/summary>/g)].map((match) => match[1]);
  assert.equal(summaries.filter((summary) => summary === "What the columns count").length, 4);
  assert.equal(summaries.length, 14);
  for (const summary of summaries) {
    assert.doesNotMatch(summary, /</);
    assert.ok(summary.trim().split(/\s+/).length <= 4, summary);
  }
});

test("names are printed as the public source prints them, and no tax number is printed", () => {
  const detail = projectProcurementOversightIndicator(indicators, "bid_competition").detail;
  const first = detail.most_frequent_bidders.listed[0].name;
  assert.ok(visibleText(pages.get("bid_competition")).includes(first), first);
  const owners = projectProcurementOversightIndicator(indicators, "parcel_ownership_and_city_leases").detail.examples;
  const owner = owners.lease_vendors_named_on_a_deed_or_lease_other_than_city_or_state[0].vendor;
  assert.ok(visibleText(pages.get("parcel_ownership_and_city_leases")).includes(owner), owner);
  // A federal tax number is nine digits, printed bare or as NN-NNNNNNN.
  for (const html of [committed, ...pages.values()]) assert.doesNotMatch(visibleText(html), /\b\d{2}-\d{7}\b|\b\d{9}\b/);
});

test("the page is a CityScroll document with one canonical address and a way onward", () => {
  assert.match(committed, /<link rel="canonical" href="https:\/\/cityscroll\.org\/oversight\/">/);
  assert.match(committed, /<link rel="stylesheet" href="\/brand\.css">/);
  assert.match(committed, /<main id="main" tabindex="-1" data-oversight-measures="28">/);
  assert.match(committed, /id="retroactive-registration"/);
  assert.match(committed, /Contracts registered after work began/);
  assert.match(committed, /href="\/browse\/contracts\/\?retroactive=true">See the contracts registered after the start date/);
  assert.match(committed, /id="proposed-contracts-already-started"/);
  assert.match(committed, /href="#proposed-contracts-already-started">Proposed contracts already started/);
  assert.match(committed, /data-proposed-retroactive-status/);
  assert.match(committed, /id="contract-stage-clock"/);
  assert.match(committed, /href="#contract-stage-clock">Pending registration and the stage clock/);
  assert.match(committed, /data-contract-clock-status/);
  assert.match(committed, /Pending registration past start date/);
  assert.match(committed, /Contract stage clock/);
  assert.equal([...committed.matchAll(/<script>/g)].length, 1);
  assert.match(committed, /scope="col">Days retroactive/);
  assert.match(committed, /Standard procurements only/);
  assert.match(committed, /class="oversight-scroll"/);
  const retroactive = pages.get("registration_retroactivity");
  assert.match(retroactive, /href="\/browse\/contracts\/\?retroactive=true"/);
  assert.match(retroactive, /ap_agency=/);
  assert.match(retroactive, /What this does not prove/);
  assert.match(retroactive, /<summary>Agencies registering late<\/summary>/);
  assert.match(committed, /href="\/use-with-ai\/"/);
  assert.match(committed, /href="\/api\.html"/);
});

test("a public comment award shows the proposed-start gap only when the start is already past", () => {
  const notice = {
    section_name: "Public Comment on Contract Awards",
    proposed_start_date: "2026-12-01",
    comment_close_date: "2026-12-31",
  };
  assert.equal(proposedStartBeforeCommentClose(notice, "2026-12-29").daysBeforeCommentCloses, 30);
  assert.equal(proposedStartBeforeCommentClose(notice, "2026-11-01"), null);
  assert.equal(proposedStartBeforeCommentClose({ ...notice, section_name: "Contract Award Hearings" }, "2026-12-29"), null);
  assert.equal(proposedStartBeforeCommentClose({ ...notice, comment_close_date: "2026-11-01" }, "2026-12-29"), null);
  const source = readFileSync(new URL("../capabilities/procurement_contract_signals.mjs", import.meta.url), "utf8");
  assert.match(source, /Proposed start already passed — \$\{n\} \$\{unit\} before comment closes/);
});

test("contract milestones list only dated stages", () => {
  const milestones = milestonesForContract({
    pending_past_start: {
      by_stratum: {
        standard: {
          top: [{ pin: "84626P0001", received_date: "2026-11-02" }],
        },
      },
    },
  }, { pin: "84626P0001", registration_date: "2026-12-01" });
  assert.deepEqual(milestones.map((item) => item.id), ["comptroller_pending", "registered"]);
});
