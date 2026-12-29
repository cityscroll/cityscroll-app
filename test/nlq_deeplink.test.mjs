import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { parseNL } = require("../site/nl_parse.js");
const {
  buildMoneyDeepLink,
  parsePresetStore,
  savePreset,
  removePreset,
} = require("../site/nl_deeplink.js");

test("pinned fixture resolves to the deterministic construction-awards hash", () => {
  const filter = parseNL("construction contracts over $500k");
  assert.equal(
    buildMoneyDeepLink(filter),
    "#money?mode=award&q=construction&min=500000&category=Construction%2FConstruction+Services",
  );
});

test("the hash preserves every structured Money filter in canonical order", () => {
  assert.equal(
    buildMoneyDeepLink({
      keywords: ["roofing"],
      agency: "Buildings",
      minAmount: null,
      maxAmount: 750000,
      category: "Goods and Services",
      months: 3,
      noticeType: "solicitation",
      excludeSpecial: true,
    }),
    "#money?mode=open&agency=Buildings&q=roofing&max=750000&category=Goods+and+Services&months=3&standard=1",
  );
});

test("an unresolved query never receives a fabricated deep link", () => {
  assert.equal(buildMoneyDeepLink(parseNL("show me something interesting")), null);
  assert.equal(buildMoneyDeepLink(null), null);
});

test("saved presets are validated, deduplicated by hash, and removable", () => {
  const first = savePreset([], "Construction contracts over $500k", "#money?mode=award&q=construction&min=500000");
  const updated = savePreset(first, "Large construction awards", "#money?mode=award&q=construction&min=500000");
  assert.deepEqual(updated, [{
    label: "Large construction awards",
    hash: "#money?mode=award&q=construction&min=500000",
  }]);
  assert.deepEqual(removePreset(updated, 0), []);
  assert.deepEqual(parsePresetStore("{not json"), []);
  assert.deepEqual(parsePresetStore(JSON.stringify([{ label: "", hash: "#money" }, { label: "Bad", hash: "#land" }])), []);
});


