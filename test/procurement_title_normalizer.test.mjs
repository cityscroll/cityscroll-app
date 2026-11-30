import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  attachMoneyNoticeDisplay,
  connectionBadgesFromRecord,
  normalizeProcurementTitle,
  procurementDisplayFromObservations,
} from "../site/procurement_title_normalizer.mjs";

const AERIEL = "85727B0027-2600091 APPARATUS, 100 FT TRACTOR DRAWN AERIEL -FDNY";
const SCREEN = "82626B0015-BWT-TI-181 Replacement of the Multi-Rake Climber Screen & Degritting System Installation";

test("leading EPIN leaves the published title verbatim and recases only the shouting body", () => {
  const display = normalizeProcurementTitle(AERIEL);
  assert.equal(display.raw_title, AERIEL);
  assert.equal(display.display_title, "Apparatus, 100 Ft Tractor Drawn Aeriel -FDNY");
  assert.equal(display.identifiers.epin, "85727B0027-2600091");
  assert.equal(display.identifiers.pin, null);
  assert.equal(display.identifiers.contract_id, null);
  assert.equal(display.identifiers.request_id, null);
  assert.match(display.display_title, /Aeriel/);
  assert.doesNotMatch(display.display_title, /Aerial/);
  assert.doesNotMatch(display.display_title, /85727B0027/);
});

test("a hyphenated instrument id that is not an all-digit suffix stays a PIN", () => {
  const display = normalizeProcurementTitle(SCREEN);
  assert.equal(display.raw_title, SCREEN);
  assert.equal(display.display_title, "Replacement of the Multi-Rake Climber Screen & Degritting System Installation");
  assert.equal(display.identifiers.pin, "82626B0015-BWT-TI-181");
  assert.equal(display.identifiers.epin, null);
});

test("acronyms stay uppercase and a mixed-case title keeps published spelling", () => {
  const shouting = normalizeProcurementTitle("NYC FDNY DEP DCAS M/WBE RFP HVAC IT NYCHA MTA REPAIR");
  assert.equal(shouting.display_title, "NYC FDNY DEP DCAS M/WBE RFP HVAC IT NYCHA MTA Repair");
  const published = "IT services for the DEP plant";
  assert.equal(normalizeProcurementTitle(published).display_title, published);
});

test("context identifiers are kept and a title token does not copy PIN into EPIN", () => {
  const display = normalizeProcurementTitle(SCREEN, {
    pin: "82626B0015-BWT-TI-181",
    request_id: "20261027023",
  });
  assert.equal(display.identifiers.pin, "82626B0015-BWT-TI-181");
  assert.equal(display.identifiers.epin, null);
  assert.equal(display.identifiers.request_id, "20261027023");
  assert.equal(display.identifiers.contract_id, null);
});

test("connection badges copy observed matches and counts and omit the rest", () => {
  assert.equal(connectionBadgesFromRecord({
    main_commodity_category: { source: "passport_public_rfx", state: "missing", reason: "pin_not_joined" },
  }), null);
  assert.deepEqual(connectionBadgesFromRecord({
    main_commodity_category: { source: "passport_public_rfx", state: "matched" },
    pdf_listing_count: 2,
  }), { passport_rfx_matched: true, pdf_listing_count: 2 });
  assert.equal(connectionBadgesFromRecord({ pdf_listing_count: null, prior_agency_award_count: "3" }), null);
});

test("money rows keep short_title and add the derived fields beside it", () => {
  const row = {
    request_id: "20261027023",
    short_title: AERIEL,
    pin: "85727B0027",
  };
  const attached = attachMoneyNoticeDisplay(row);
  assert.equal(row.short_title, AERIEL);
  assert.equal(attached.short_title, AERIEL);
  assert.equal(attached.raw_title, AERIEL);
  assert.equal(attached.display_title, "Apparatus, 100 Ft Tractor Drawn Aeriel -FDNY");
  assert.equal(attached.identifiers.request_id, "20261027023");
  assert.equal(attached.identifiers.pin, "85727B0027");
  assert.equal(attached.identifiers.epin, "85727B0027-2600091");
  assert.equal(attached.connection_badges, undefined);
});

test("at least twenty published open-solicitation titles keep their raw text", () => {
  const payload = JSON.parse(readFileSync(new URL("../site/data/money_open_solicitations.json", import.meta.url), "utf8"));
  const titles = payload.notices.map((notice) => notice.short_title).filter((title) => typeof title === "string" && title);
  assert.ok(titles.length >= 20);
  for (const title of titles) {
    const display = normalizeProcurementTitle(title, { request_id: "00000000000" });
    assert.equal(display.raw_title, title);
    assert.equal(typeof display.display_title, "string");
    assert.ok(display.display_title.length > 0);
    assert.equal(display.identifiers.request_id, "00000000000");
    assert.deepEqual(Object.keys(display.identifiers).sort(), ["contract_id", "epin", "pin", "request_id"]);
    if (title !== display.display_title) {
      assert.ok(title.startsWith(display.identifiers.pin || display.identifiers.epin || title.slice(0, 1))
        || display.display_title !== title.toUpperCase());
    }
  }
  assert.ok(titles.includes(AERIEL));
  assert.ok(titles.includes(SCREEN));
});

test("procurement objects take the City Record title and leave the snapshot untouched", () => {
  const snapshot = { short_title: AERIEL, pin: "85727B0027", request_id: "20261027023" };
  const observation = { source_system: "city_record", snapshot };
  const object = { identity_keys: { epins: ["85727B0027-2600091"], contract_ids: ["20211201861"] } };
  const display = procurementDisplayFromObservations(object, [
    { source_system: "checkbook_contracts", snapshot: { purpose: "A DIFFERENT PURPOSE THAT SHOULD NOT WIN" } },
    observation,
  ]);
  assert.equal(snapshot.short_title, AERIEL);
  assert.equal(display.raw_title, AERIEL);
  assert.equal(display.display_title, "Apparatus, 100 Ft Tractor Drawn Aeriel -FDNY");
  assert.equal(display.identifiers.contract_id, "20211201861");
  assert.equal(display.identifiers.epin, "85727B0027-2600091");
});
