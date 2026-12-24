import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { THRESHOLDS as PRODUCT_SPACE_THRESHOLDS } from "../tools/build_vendor_product_space.mjs";
import {
  BYTE_LIMIT,
  buildCityWordingIndex,
  catchAllCategory,
  integrityFindings,
} from "../tools/lib/city_wording_index.mjs";

const ROOT = new URL("..", import.meta.url);

function withinTenPercent(actual, expected) {
  return Math.abs(actual - expected) / expected <= 0.10;
}

test("broker filter matches the certified-firm product space cut", () => {
  assert.equal(PRODUCT_SPACE_THRESHOLDS.max_l3_per_firm, 8);
});

test("a word keeps a category only when enough firms hold it at twice the usual rate", () => {
  const taxonomy = {
    categories: [
      { level: 3, code: "351", label: "IT Consulting" },
      { level: 3, code: "353", label: "Miscellaneous Professional Services" },
      { level: 3, code: "063", label: "Perishable Foods" },
    ],
    codes: [
      { code: "91800", l3: "351" },
      { code: "96100", l3: "353" },
      { code: "39000", l3: "063" },
    ],
  };
  const firms = [
    { business_description: "AI consulting for agencies", nigp_codes: ["91800"] },
    { business_description: "AI consulting for agencies", nigp_codes: ["91800"] },
    { business_description: "AI consulting for agencies", nigp_codes: ["91800"] },
    { business_description: "AI consulting and catering", nigp_codes: ["91800", "39000"] },
    ...Array.from({ length: 12 }, () => ({ business_description: "General office support", nigp_codes: ["96100"] })),
    ...Array.from({ length: 8 }, () => ({ business_description: "Food warehouse", nigp_codes: ["39000"] })),
  ];
  // Nine extra categories make this firm a generalist broker. Its codes must not create a category.
  firms.push({
    business_description: "AI broker catalog",
    nigp_codes: ["91800", "96100", "39000", "10001", "10002", "10003", "10004", "10005", "10006"],
  });
  taxonomy.codes.push(
    ...["10001", "10002", "10003", "10004", "10005", "10006"].map((code, i) => ({ code, l3: `9${i}` })),
  );
  for (let i = 0; i < 6; i += 1) taxonomy.categories.push({ level: 3, code: `9${i}`, label: `Extra ${i}` });

  const built = buildCityWordingIndex({ firms, taxonomy, demandByL3: {}, requests: [] });
  const ai = built.terms.ai;
  assert.ok(ai);
  assert.equal(ai.categories.some((row) => row.label === "Miscellaneous Professional Services"), false);
  assert.equal(ai.categories.some((row) => row.label === "Extra 0"), false);
  assert.equal(ai.categories[0].label, "IT Consulting");
  assert.equal(ai.categories[0].firms >= 3, true);
  assert.ok(ai.categories[0].lift >= 2);
  assert.equal(built.terms.catalog, undefined);
});

test("words used by two to four firms stay and are marked low support", () => {
  const taxonomy = {
    categories: [{ level: 3, code: "063", label: "Perishable Foods" }],
    codes: [{ code: "39000", l3: "063" }],
  };
  const firms = [
    { business_description: "We temper chocolate", nigp_codes: ["39000"] },
    { business_description: "We sell chocolate bars", nigp_codes: ["39000"] },
    { business_description: "Bakery", nigp_codes: ["39000"] },
  ];
  const built = buildCityWordingIndex({ firms, taxonomy, demandByL3: {}, requests: [] });
  assert.equal(built.terms.chocolate.low_support, true);
  assert.equal(built.terms.chocolate.firms, 2);
});

test("catch-all category labels and catch-all pairs are dropped", () => {
  assert.equal(catchAllCategory("Miscellaneous Professional Services"), true);
  assert.equal(catchAllCategory("Sale and Surplus Items"), true);
  assert.equal(catchAllCategory("IT Consulting"), false);
  const taxonomy = {
    categories: [
      { level: 3, code: "353", label: "Miscellaneous Professional Services" },
      { level: 3, code: "338", label: "Graphic Design and Visual Art Services" },
      { level: 3, code: "110", label: "General Contractor/Construction Services" },
    ],
    codes: [
      { code: "96100", l3: "353" },
      { code: "96500", l3: "338" },
      { code: "91000", l3: "110" },
    ],
  };
  const firms = [
    ...Array.from({ length: 6 }, () => ({
      business_description: "Graphic design for the city",
      nigp_codes: ["96500", "96100"],
    })),
    ...Array.from({ length: 6 }, () => ({
      business_description: "Road paving crew",
      nigp_codes: ["91000"],
    })),
  ];
  const built = buildCityWordingIndex({ firms, taxonomy, demandByL3: {}, requests: [] });
  assert.ok(built.terms["graphic design"]);
  assert.equal(built.terms["and services"], undefined);
  assert.equal(built.terms.city, undefined);
  assert.equal(
    built.terms["graphic design"].categories.some((row) => row.code === "353"),
    false,
  );
});

test("published shards reproduce the measured examples and stay within the byte bound", () => {
  const dir = join(ROOT.pathname, "site/data/city_wording");
  const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
  assert.equal(typeof index.schema, "string");
  assert.ok(index.generated_at);
  assert.ok(index.source_dates.firms);
  assert.ok(index.source_dates.categories);
  assert.ok(index.source_dates.requests);
  assert.ok(Array.isArray(index.data_sources) && index.data_sources.length >= 1);
  const examples = [
    ["ai", "IT Consulting", 66, 169],
    ["chocolate", "Perishable Foods", 18, 22],
    ["translation", "Interpreter and Translation Services", 51, 135],
    ["graphic design", "Graphic Design and Visual Art Services", 118, 214],
  ];
  const terms = new Map();
  for (const name of readdirSync(join(dir, "shards"))) {
    const text = readFileSync(join(dir, "shards", name));
    assert.ok(text.length <= BYTE_LIMIT, `${name} is ${text.length} bytes`);
    const shard = JSON.parse(text.toString("utf8"));
    for (const [term, row] of Object.entries(shard.terms)) terms.set(term, row);
  }
  for (const [term, label, firms, users] of examples) {
    const row = terms.get(term);
    assert.ok(row, term);
    const category = row.categories.find((item) => item.label === label);
    assert.ok(category, `${term} missing ${label}`);
    assert.ok(withinTenPercent(category.firms, firms), `${term} firms ${category.firms} vs ${firms}`);
    assert.ok(withinTenPercent(row.firms, users), `${term} users ${row.firms} vs ${users}`);
    assert.equal(typeof category.lift, "number");
    assert.ok(category.demand);
    assert.equal(typeof category.demand.released_24_months, "number");
    assert.equal(typeof category.demand.open_now, "number");
    assert.ok(category.demand.agencies.length <= 3);
  }
  assert.deepEqual(integrityFindings(index, terms), []);
});
