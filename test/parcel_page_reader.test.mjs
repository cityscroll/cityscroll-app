import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { parcelPageHeading, renderComposedObjectDocument } from "../site/composed_object_documents.mjs";
import { renderPropertyParcelSummary } from "../site/property_capability_page.mjs";

const FROZEN = new URL("../site/parcels/1000960001/index.html", import.meta.url);

function visibleText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
}

test("a lot page leads with the street address and keeps block and lot beneath it", () => {
  assert.deepEqual(parcelPageHeading({ bbl: "1000960001" }), {
    title: "Manhattan — Block 96, Lot 1 (BBL 1000960001)",
    placeLine: "",
  });
  const html = renderComposedObjectDocument({
    kind: "parcel",
    id: "1000960001",
    bbl: "1000960001",
    path: "/parcels/1000960001/",
    subject_ref: "bbl:1000960001",
    parcel_ref: "bbl:1000960001",
    sections: {},
    governance: { addresses: ["11 FULTON STREET"] },
  });
  assert.match(html, /<h1>11 FULTON STREET<\/h1>/);
  assert.match(html, /<p class="node-place">Manhattan — Block 96, Lot 1 \(BBL 1000960001\)<\/p>/);
  assert.match(html, /<title>11 FULTON STREET · CityScroll<\/title>/);
});

test("the property summary uses the same address-first title", () => {
  const html = renderPropertyParcelSummary({
    id: "1000960001",
    href: "/parcels/1000960001/",
    label: "11 FULTON STREET",
    borough: "Manhattan",
    processes: ["ll48"],
    process_count: 1,
  });
  assert.match(html, /<h1>11 FULTON STREET<\/h1>/);
  assert.match(html, /Block 96, Lot 1/);
  const untitled = renderPropertyParcelSummary({
    id: "1000960001",
    href: "/parcels/1000960001/",
    label: "BBL 1000960001",
    borough: "Manhattan",
    processes: [],
    process_count: 0,
  });
  assert.match(untitled, /<h1>Manhattan — Block 96, Lot 1 \(BBL 1000960001\)<\/h1>/);
  assert.doesNotMatch(untitled, /cap-subtitle/);
});

test("the frozen lot page states each record in words, with its own date", () => {
  const html = readFileSync(FROZEN, "utf8");
  const text = visibleText(html);
  assert.equal(text.match(/\d{4}-\d{2}-\d{2}/g), null);
  assert.match(html, /<h1>11 FULTON STREET<\/h1>/);
  assert.match(html, /1 land-use application/);
  assert.match(html, /The city has not published this for this lot/);
  assert.doesNotMatch(html, /Available: \d+ records?/);
  assert.doesNotMatch(html, /Records not shown/);
  const summaryAt = html.indexOf('class="parcel-record-summary');
  const firstRecord = html.indexOf('id="parcel-biography-');
  for (const label of ["Copy link", "Print / save PDF", "Download JSON", "Download XLSX"]) {
    const at = html.indexOf(label);
    assert.ok(at > summaryAt && at > firstRecord, `${label} comes after the record summary`);
  }
  const asOf = [...html.matchAll(/<span class="parcel-record-as-of" data-as-of-for="([^"]+)">([^<]+)<\/span>/g)];
  assert.ok(asOf.length >= 4);
  for (const [, label, line] of asOf) {
    assert.match(line, new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}|as of [A-Z][a-z]{2} \\d{1,2}, \\d{4}`));
    assert.ok(line.includes(label) || / as of [A-Z]/.test(line), line);
    assert.match(line, / as of [A-Z][a-z]{2} \d{1,2}, \d{4}$/);
  }
  assert.match(html, /data-parcel-section-folded="1"/);
  assert.match(html, /Issued Dec /);
});
