import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("parcel documents organize by civic process, not by source", () => {
  const composed = read("site/composed_object_documents.mjs");
  const biographyUi = read("site/parcel_biography_ui.mjs");
  const parcelScope = read("site/parcel_scope.mjs");
  const i18n = read("site/i18n.js");

  assert.doesNotMatch(composed, /grouped by source/i);
  assert.match(composed, /arranged by civic process/);
  assert.match(parcelScope, /PARCEL_PROCESS_SECTION_ORDER/);
  assert.match(parcelScope, /"property"[\s\S]*"land"[\s\S]*"tax_lien"[\s\S]*"ll48"[\s\S]*"cofo"/);
  assert.match(biographyUi, /PARCEL_PROCESS_SECTION_ORDER/);
  assert.match(biographyUi, /officialSourceLink/);
  assert.match(composed, /officialSourceLink/);
  assert.match(composed, /parcelItemOfficialSource/);
  // Source names stay out of the public lede and process headings.
  assert.match(i18n, /property_xd_deck: "Public records connected with this parcel, arranged by civic process/);
  assert.match(i18n, /property_xd_land_heading: "Land-use process"/);
  assert.match(i18n, /property_xd_tax_lien_heading: "Tax-lien status"/);
  assert.doesNotMatch(i18n, /property_xd_deck: "Observed City Record/);
});
