import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import { projectLeadDetail, validateLeadsDocument } from "../capabilities/leads.mjs";
import { PROCUREMENT_OVERSIGHT_INDICATORS, PROCUREMENT_OVERSIGHT_PAGE_SLUGS } from "../capabilities/procurement_oversight.mjs";
import { compareFigures, OVERSIGHT_QUESTIONS, pinnedInputsHeld, readField, RECEIPT_PATH, replay } from "./helpers/leads_oversight_replay.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url));
const leads = JSON.parse(read("site/data/leads.json"));
const oversight = JSON.parse(read("site/data/procurement_oversight_indicators.json"));
const { figures } = JSON.parse(read("test/fixtures/leads/oversight-figures.json"));
const receipt = JSON.parse(read(RECEIPT_PATH));

test("the reader accepts the committed lead file whole", () => {
  const bytes = read("site/data/leads.json");
  assert.ok(bytes.length < 384 * 1024);
  // The file is committed as published: two spaces, one line end, nothing rewritten here.
  assert.equal(bytes.toString("utf8"), `${JSON.stringify(leads, null, 2)}\n`);
  assert.equal(validateLeadsDocument(leads), leads);
  for (const slug of Object.keys(leads.leads)) assert.equal(projectLeadDetail(leads, slug).slug, slug);
});

test("every figure the lead file and the oversight read model both publish is equal", () => {
  const { differences } = compareFigures(leads, oversight, figures);
  assert.deepEqual(differences, []);
  assert.equal(figures.length, 87);
  // Each lead that continues an oversight indicator compares at least one figure with it.
  const continued = Object.values(leads.leads).filter((lead) => lead.oversight_indicator);
  assert.equal(continued.length, 15);
  for (const lead of continued) {
    assert.equal(PROCUREMENT_OVERSIGHT_PAGE_SLUGS[lead.oversight_indicator], lead.slug);
    assert.ok(figures.some((figure) => figure.lead === lead.slug && figure.indicator === lead.oversight_indicator), lead.slug);
  }
  const compared = [...new Set(figures.map(({ indicator }) => indicator))];
  assert.equal(compared.length, 16);
  for (const indicator of compared) assert.ok(PROCUREMENT_OVERSIGHT_INDICATORS.includes(indicator), indicator);
  // A lead's count and its whole are compared wherever the oversight read model publishes them.
  for (const { lead, lead_field: field } of figures) assert.equal(typeof readField(leads.leads[lead], field), "number", `${lead} ${field}`);
});

test("a figure that moves in either file is reported", () => {
  const moved = structuredClone(leads);
  moved.leads["vendor-connections"].figures.count.value += 1;
  const [difference] = compareFigures(moved, oversight, figures).differences;
  assert.equal(difference.lead, "vendor-connections");
  assert.equal(difference.oversight_value, 10032);
  const other = structuredClone(oversight);
  other.indicators.bid_competition.detail.figures.competition.single_bidder_solicitations += 1;
  assert.ok(compareFigures(leads, other, figures).differences.some(({ lead }) => lead === "one-bidder"));
  assert.equal(readField({ rows: [{ kind: "a", n: 1 }, { kind: "a", n: 2 }] }, "rows[kind=a].n"), undefined);
});

// The receipt records the comparison made on the files frozen in it. A later
// refresh of either file is held to the figure test above, not to old digests.
const moved = pinnedInputsHeld(receipt) ? false : "the committed files have moved on from the inputs the receipt froze";

test("the pinned replay passes and matches its receipt: the oversight answers are what they were", { skip: moved }, async () => {
  assert.equal(createHash("sha256").update(read("site/data/leads.json")).digest("hex"), receipt.inputs.leads.sha256);
  const { oversight_answers_after: after, elapsed_ms: _elapsed, ...result } = await replay(receipt);
  assert.deepEqual(after, receipt.oversight_answers_before);
  assert.equal(Object.keys(after).length, OVERSIGHT_QUESTIONS.length);
  assert.equal(result.verdict, "pass");
  assert.deepEqual(result.differences, []);
  assert.deepEqual(result.items_compared, receipt.items_compared);
  assert.deepEqual(result.examples, receipt.examples);
  assert.equal(receipt.verdict, "pass");
  assert.match(receipt.limits, /does not establish/);
});
