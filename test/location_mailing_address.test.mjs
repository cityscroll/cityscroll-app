// A mailing address does not place a notice. The cases are City Record notices as published
// (test/fixtures/location_mailing_address/notices.json); the synthetic rows below pin the
// population rule so it is not tuned to the named notices.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { deriveLocationCandidates, placeFromDerivations } from "../site/location_derivation.mjs";
import { withoutMailingAddressPlaces } from "../site/location_extract.mjs";
import { moneyPlacementsFromRow } from "../tools/lib/district_activity.mjs";

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/location_mailing_address/notices.json", import.meta.url), "utf8"),
);
const casesOf = (kind) => fixture.cases.filter((entry) => entry.kind === kind);
const LENSES = ["money", "matter", "meetings", "rules"];

test("fixture carries the five published cases", () => {
  assert.equal(casesOf("mailing_address").length, 2);
  assert.equal(casesOf("place_named_in_title").length, 2);
  assert.equal(casesOf("no_place_evidence").length, 1);
});

test("a postal city in a mailing address gives the notice no borough", () => {
  for (const { row, placed_before: before } of casesOf("mailing_address")) {
    assert.deepEqual(before.boroughs, ["Queens"], `${row.request_id} was placed in Queens before`);
    for (const forLens of LENSES) {
      const place = placeFromDerivations(row, { forLens });
      if (place.derivation?.role === "vendor") continue; // labelled as the vendor's, not the place
      assert.deepEqual(place.boroughs, [], `${row.request_id} ${forLens}`);
    }
    const money = placeFromDerivations(row, { forLens: "money" });
    assert.ok(!(money.derivation?.methods || []).includes("matter_title_place"), String(row.request_id));
  }
});

test("the Central Park cart permit is not placed in Queens by the permittee's address", () => {
  const { row } = fixture.cases.find((entry) => entry.request_id === 20250416026);
  const { hits } = deriveLocationCandidates(row, { forLens: "money" });
  const queens = hits.filter((hit) => hit.boroughs.includes("Queens"));
  assert.ok(queens.length > 0, "the vendor's address is still read");
  assert.deepEqual([...new Set(queens.map((hit) => hit.role))], ["vendor"]);
  assert.deepEqual([...new Set(queens.map((hit) => hit.method))], ["vendor_address"]);
  assert.deepEqual(placeFromDerivations(row, { forLens: "money" }).boroughs, []);
});

test("a notice whose title names the place keeps it", () => {
  for (const { row, placed_before: before } of casesOf("place_named_in_title")) {
    const place = placeFromDerivations(row, { forLens: "money" });
    assert.equal(place.scope, before.scope, String(row.request_id));
    assert.deepEqual(place.boroughs, before.boroughs, String(row.request_id));
    assert.deepEqual(place.derivation.methods, before.methods, String(row.request_id));
    assert.equal(place.derivation.role, before.role, String(row.request_id));
  }
});

test("a notice with no place evidence stays unplaced", () => {
  for (const { row } of casesOf("no_place_evidence")) {
    for (const forLens of ["money", "matter", "meetings"]) {
      assert.equal(placeFromDerivations(row, { forLens }).scope, "unlocated", forLens);
    }
  }
});

const base = {
  request_id: "synthetic",
  section_name: "Procurement",
  type_of_notice_description: "Award",
  agency_name: "Sanitation",
  short_title: "Truck parts",
};
const methodsOf = (row, forLens = "money") =>
  deriveLocationCandidates(row, { forLens }).hits.filter((hit) => hit.role === "matter");

test("population rule: a place followed by a state and ZIP code is never matter evidence", () => {
  const bodies = [
    "Send bids to ACME Supply, 31-00 47th Avenue, Long Island City, NY 11101.",
    "Send bids to 59-17 Junction Blvd., 17th Floor, Flushing, New York, 11373.",
    "Vendor office: 30-30 Thomson Avenue, Astoria N.Y. 11103-1234",
    "Mail to 1 Fordham Plaza, Fordham, NY, 10458",
    "The office is located in Brooklyn, NY 11201.",
    "Mail to 100 Gold Street, Brooklyn, New York, NY 10038",
  ];
  for (const additional_description_1 of bodies) {
    for (const forLens of LENSES) {
      const hits = methodsOf({ ...base, additional_description_1 }, forLens);
      assert.deepEqual(hits.flatMap((hit) => hit.boroughs), [], `${forLens}: ${additional_description_1}`);
    }
  }
});

test("population rule: a place directly after the vendor's or permittee's name is never matter evidence", () => {
  const rows = [
    { ...base, vendor_name: "Bright Star Carting", additional_description_1: "Awarded to Bright Star Carting, Jamaica, for truck parts." },
    { ...base, additional_description_1: "Awarded to Bright Star Carting Inc., Astoria, for truck parts." },
    { ...base, additional_description_1: "Permittee: Pat Doe, Flushing. The permit runs five years." },
  ];
  for (const row of rows) {
    assert.deepEqual(methodsOf(row).flatMap((hit) => hit.boroughs), [], row.additional_description_1);
  }
});

test("population rule: the vendor's address repeated in the text is never matter evidence", () => {
  const row = {
    ...base,
    vendor_name: "Bright Star Carting",
    vendor_address: "90-15 Sutphin Boulevard, Jamaica",
    additional_description_1: "The vendor, at 90-15 Sutphin Boulevard in Jamaica, will supply truck parts.",
  };
  assert.deepEqual(methodsOf(row).flatMap((hit) => hit.boroughs), []);
  const place = placeFromDerivations(row, { forLens: "money" });
  assert.equal(place.derivation.role, "vendor");
  assert.deepEqual(place.derivation.methods, ["vendor_address"]);
});

test("the title method reads only the title", () => {
  const inBody = { ...base, additional_description_1: "Resurfacing of ball fields across Harlem this spring." };
  const bodyHits = methodsOf(inBody);
  assert.deepEqual(bodyHits.map((hit) => hit.method), ["matter_body_place"]);
  assert.deepEqual(bodyHits.flatMap((hit) => hit.boroughs), ["Manhattan"]);

  const inTitle = { ...base, short_title: "Harlem ball field resurfacing" };
  assert.deepEqual(methodsOf(inTitle).map((hit) => hit.method), ["matter_title_place"]);

  // A place in the title stays title evidence even when the same name is also a postal city below.
  const both = {
    ...base,
    short_title: "Jamaica Bay marsh planting",
    additional_description_1: "Mail to 90-15 Sutphin Boulevard, Jamaica, NY 11435.",
  };
  assert.deepEqual(methodsOf(both).map((hit) => hit.method), ["matter_title_place"]);
  assert.deepEqual(placeFromDerivations(both, { forLens: "money" }).boroughs, ["Queens"]);
});

test("a place named in the text keeps its borough when the same name is also a postal city", () => {
  const row = {
    ...base,
    additional_description_1:
      "Mail bids to 59-17 Junction Blvd, Flushing, NY 11373. The work is the repair of sewers in Flushing and Astoria.",
  };
  const place = placeFromDerivations(row, { forLens: "money" });
  assert.deepEqual(place.boroughs, ["Queens"]);
  assert.deepEqual(place.derivation.methods, ["matter_body_place"]);
});

test("withoutMailingAddressPlaces blanks only the address's place and keeps the text length", () => {
  const text = "Work in Astoria. Mail to 31-00 47th Avenue, Long Island City, NY 11101. Thanks.";
  const masked = withoutMailingAddressPlaces(text);
  assert.equal(masked.length, text.length);
  assert.match(masked, /Work in Astoria\./);
  assert.doesNotMatch(masked, /Long Island City/);
  assert.match(masked, /Thanks\.$/);
});

test("map placement: a borough in a mailing address is not a title borough", () => {
  const mailed = moneyPlacementsFromRow({
    ...base,
    additional_description_1: "Send bids to ACME Supply, 1 Main Street, Brooklyn, NY 11201.",
  }, null);
  assert.deepEqual(mailed.filter((slot) => slot.borough === "Brooklyn"), []);

  const titled = moneyPlacementsFromRow({ ...base, short_title: "Truck parts for Brooklyn garages" }, null);
  assert.deepEqual(titled.map((slot) => slot.borough), ["Brooklyn"]);

  const inText = moneyPlacementsFromRow({
    ...base,
    additional_description_1: "Parts are delivered to garages across Brooklyn.",
  }, null);
  assert.deepEqual(inText.map((slot) => slot.borough), ["Brooklyn"]);
  assert.deepEqual([...new Set(inText.map((slot) => slot.method))], ["matter_body_borough"]);
});
