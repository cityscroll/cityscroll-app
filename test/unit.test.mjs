// PIN primitives live in site/procurement_pin.mjs. Client helpers that used to be
// extracted from site/app are gone with that source.

import { test } from "node:test";
import assert from "node:assert/strict";
import { pinBase, usablePin } from "../site/procurement_pin.mjs";

test("usablePin rejects junk pins (exact JUNK_PINS set)", () => {
  assert.ok(usablePin("8502026AB0031"));
  for (const junk of ["NoPINFound", "TBD", "N/A", "000", "x"]) assert.ok(!usablePin(junk), junk);
});

test("usablePin rejects placeholder-text variants JUNK_PINS' exact match missed", () => {
  const variants = [
    "See list below", "SEE BELOW FOR PINS", "see attachment for PINs",
    "Line 17 below", "line  17  below",
    "n/a", "N/A", "na",
    "TBD", "Various", "PENDING", "Attached",
  ];
  for (const v of variants) assert.ok(!usablePin(v), v);
});

test("usablePin: word-boundary regex leaves a real alphanumeric PIN containing those letters alone", () => {
  assert.ok(usablePin("SEE12345678"));
  assert.ok(usablePin("TBD2026AB0031"));
});

test("usablePin: floors the one confirmed placeholder-default numeric collision (123456)", () => {
  assert.ok(!usablePin("123456"));
});

test("pinBase: strips a renewal suffix (…R001), leaves a base PIN alone", () => {
  assert.equal(pinBase("06823N0030001R001"), "06823N0030001");
  assert.equal(pinBase("06823N0030001"), null);
  assert.equal(pinBase("8502026AB0031"), null);
  assert.equal(pinBase("07PO028001R0X00"), null);
});
