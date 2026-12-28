import assert from "node:assert/strict";
import { test } from "node:test";
import { buildConsultationCollection, buildConsultationDetail, renderConsultationCollectionDocument, renderConsultationDetailDocument } from "../site/consultation_documents.mjs";

test("scope, inspect, detail, back, and continued browsing are real document affordances", () => {
  const query = new URLSearchParams("category=Transit%20service%20and%20corridor%20priorities");
  const view = buildConsultationCollection({ query });
  const html = renderConsultationCollectionDocument(view);
  assert.match(html, /method="get"/);
  assert.match(html, /href="#inspect-/);
  assert.match(html, /<details/);
  assert.match(html, /<summary>Inspect context<\/summary>/);
  assert.match(html, /Open the canonical detail/);
  const detail = renderConsultationDetailDocument(buildConsultationDetail(view.records[0].id, { query: query.toString() }));
  assert.match(detail, /Back to consultations/);
  assert.match(detail, /category=Transit\+service/);
  assert.match(detail, /rel="noopener noreferrer"/);
  assert.doesNotMatch(html, /<form[^>]+action="https?:/i);
});

test("canonical routes are safe and unknown details remain ordinary links", () => {
  assert.match(renderConsultationCollectionDocument(buildConsultationCollection()), /href="\/consultations\//);
  assert.match(renderConsultationDetailDocument(buildConsultationDetail("cb14-community-budget-fy2028")), /data-return-focus/);
});

test("selection, expanded row, scroll, and return focus are represented by native document state", () => {
  const query = new URLSearchParams("category=Facility+siting+and+program+design&place=New+York+City");
  const view = buildConsultationCollection({ query });
  assert.equal(view.records.length, 1);
  const [selected] = view.records;
  const html = renderConsultationCollectionDocument(view);
  assert.match(html, new RegExp(`data-consultation-id="${selected.id}"`));
  assert.match(html, new RegExp(`href="#inspect-${selected.id}"`));
  assert.match(html, new RegExp(`<details id="inspect-${selected.id}">`));
  assert.match(html, /<summary>Inspect context<\/summary>/);
  assert.match(html, /href="#inspect-/);

  const detail = renderConsultationDetailDocument(buildConsultationDetail(selected.id, { query: query.toString() }));
  assert.match(detail, /data-return-focus="consultation-dot-public-ebike-charging"/);
  assert.match(detail, /category=Facility\+siting\+and\+program\+design/);
  assert.match(detail, /place=New\+York\+City/);
  // The way back to the collection is the page's own back link; the shared
  // header names the hub's sections, and consultations are not one of them.
  assert.match(detail, /<p class="node-back"><a href="\/consultations\/\?/);
  assert.match(detail, /<a aria-current="page" href="\/browse\/"/);
});

test("dismissal leaves the native Inspect context disclosure closed by default", () => {
  const html = renderConsultationCollectionDocument(buildConsultationCollection());
  const disclosures = [...html.matchAll(/<details\b[^>]*>/g)].map(([tag]) => tag);
  assert.equal(disclosures.length, 6);
  assert.ok(disclosures.every((tag) => !/\bopen(?:\s|=|>)/i.test(tag)));
  assert.match(html, /<summary>Inspect context<\/summary>/);
});

test("the static collection remains useful without JavaScript", () => {
  const html = renderConsultationCollectionDocument(buildConsultationCollection());
  assert.doesNotMatch(html, /<script\b/i);
  assert.match(html, /href="\/consultations\//);
  assert.match(html, /href="https:\/\//);
});
