// The public /oversight page is built from the committed oversight indicators.
// These tests hold the committed page to the builder, and hold the reader copy
// to plain language with every match kept under its evidentiary label.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  OVERSIGHT_PAGE_PATH,
  OVERSIGHT_PAGE_SOURCE,
  renderOversightPage,
} from "../tools/build_oversight_page.mjs";
import {
  PROCUREMENT_OVERSIGHT_INDICATORS,
  projectProcurementOversightIndicator,
} from "../capabilities/procurement_oversight_projection.mjs";

const root = new URL("../", import.meta.url);
const indicators = JSON.parse(readFileSync(new URL(OVERSIGHT_PAGE_SOURCE, root), "utf8"));
const committed = readFileSync(new URL(OVERSIGHT_PAGE_PATH, root), "utf8");

function visibleText(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<head[\s\S]*?<\/head>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replace(/\s+/g, " ");
}

function sections(html) {
  const found = new Map();
  for (const match of html.matchAll(/<section class="oversight-measure" id="([^"]+)"[\s\S]*?<\/section>/g)) {
    found.set(match[1], match[0]);
  }
  return found;
}

test("the committed page is what the builder writes from the committed figures", () => {
  assert.equal(committed, renderOversightPage(indicators));
});

test("the page describes every indicator, each with what it measures and what it does not prove", () => {
  const all = sections(committed);
  const measures = [...all.values()].filter((html) => html.includes("<h3>What this measures</h3>"));
  assert.equal(measures.length, PROCUREMENT_OVERSIGHT_INDICATORS.length);
  for (const html of measures) {
    assert.match(html, /<h3>What this measures<\/h3>\s*<p>[^<]{80,}<\/p>/);
    assert.match(html, /<h3>What this does not prove<\/h3>\s*<ul>\s*(?:<li>[^<]{40,}<\/li>\s*){2,}<\/ul>/);
    assert.match(html, /<p class="oversight-source">Source: [^<]+<\/p>/);
  }
});

test("reader copy carries no build vocabulary and no machine ids", () => {
  const text = visibleText(committed);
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
  for (const id of PROCUREMENT_OVERSIGHT_INDICATORS) assert.ok(!committed.includes(id), id);
});

test("every match count is printed with its status, and candidate measures say so", () => {
  const all = sections(committed);
  const statusRows = (html, label) =>
    [...html.matchAll(/<dt>([^<]+)<\/dt><dd>([^<]+) <span class="oversight-status oversight-status-([a-z]+)">([^<]+)<\/span><\/dd>/g)]
      .filter((row) => row[4] === label)
      .map((row) => `${row[1]} = ${row[2]}`);

  const exclusions = all.get("exclusion-lists");
  assert.match(exclusions, /<p class="oversight-kind">Possible matches<\/p>/);
  assert.deepEqual(statusRows(exclusions, "Candidate"), [
    "Possible matches = 12",
    "Same name, exclusion in force during a City contract = 4",
    "Similar name, exclusion in force during a City contract = 4",
    "Exclusion already ended = 4",
  ]);

  const parcels = all.get("leased-property-owners");
  assert.match(parcels, /<p class="oversight-kind">Possible matches<\/p>/);
  assert.equal(statusRows(parcels, "Candidate").length, 3);
  const captions = [...parcels.matchAll(/<caption>[^<]+(?: <span[^>]*>([^<]+)<\/span>)?<\/caption>/g)];
  assert.equal(captions.length, 2);
  for (const caption of captions) {
    assert.equal(caption[1], "Candidate", "a table of named owners or vendors is labelled a candidate");
  }

  const vendors = all.get("vendor-connections");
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
  for (const id of ["vendor_exclusion_overlaps", "parcel_ownership_and_city_leases", "vendor_registry_connections"]) {
    // The indicator keeps its own label; only the counts inside lose theirs.
    const project = (document, wanted) => {
      const indicator = structuredClone(projectProcurementOversightIndicator(document, wanted));
      if (wanted === id) {
        strip(indicator.figures);
        strip(indicator.detail);
      }
      return indicator;
    };
    assert.throws(() => renderOversightPage(indicators, { project }), /must be labelled|carry no/, id);
  }
  // A candidate measure relabelled as a plain count is refused as well.
  const relabelled = (document, wanted) => {
    const indicator = structuredClone(projectProcurementOversightIndicator(document, wanted));
    if (wanted === "vendor_exclusion_overlaps") indicator.evidence.evidentiary_status = "screening_indicator";
    return indicator;
  };
  assert.throws(() => renderOversightPage(indicators, { project: relabelled }), /must stay labelled candidate/);
});

test("a control that opens a table is a short label with no status in it", () => {
  const summaries = [...committed.matchAll(/<summary>([\s\S]*?)<\/summary>/g)].map((match) => match[1]);
  assert.equal(summaries.length, 5);
  for (const summary of summaries) {
    assert.doesNotMatch(summary, /</);
    assert.ok(summary.trim().split(/\s+/).length <= 4, summary);
  }
});

test("names are printed as the public source prints them, and no tax number is printed", () => {
  const detail = projectProcurementOversightIndicator(indicators, "bid_competition").detail;
  const first = detail.most_frequent_bidders.listed[0].name;
  assert.ok(visibleText(committed).includes(first), first);
  const owners = projectProcurementOversightIndicator(indicators, "parcel_ownership_and_city_leases").detail.examples;
  const owner = owners.lease_vendors_named_on_a_deed_or_lease_other_than_city_or_state[0].vendor;
  assert.ok(visibleText(committed).includes(owner), owner);
  // A federal tax number is nine digits, printed bare or as NN-NNNNNNN.
  assert.doesNotMatch(visibleText(committed), /\b\d{2}-\d{7}\b|\b\d{9}\b/);
});

test("the page is a CityScroll document with one canonical address and a way onward", () => {
  assert.match(committed, /<link rel="canonical" href="https:\/\/cityscroll\.org\/oversight\/">/);
  assert.match(committed, /<link rel="stylesheet" href="\/brand\.css">/);
  assert.match(committed, /<main id="main" tabindex="-1" data-oversight-measures="11">/);
  assert.match(committed, /href="\/use-with-ai\/"/);
  assert.match(committed, /href="\/api\.html"/);
  assert.doesNotMatch(committed, /<script/);
  const anchors = [...committed.matchAll(/<li><a href="#([^"]+)">/g)].map((match) => match[1]);
  assert.equal(anchors.length, PROCUREMENT_OVERSIGHT_INDICATORS.length);
  for (const anchor of anchors) assert.ok(committed.includes(`id="${anchor}"`), anchor);
});
