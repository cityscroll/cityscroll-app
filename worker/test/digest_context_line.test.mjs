import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { quietHtml, subDigestHtml } from "../src/alerts.mjs";
import { admittedEarlierPurchase, stillOpenFromEarlierWeeks } from "../src/lib/digest_context_line.mjs";
import { replayDigestContextLine } from "../../tools/digest_context_line_replay.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const INPUTS = join(ROOT, "worker/test/fixtures/digest_context_line_inputs.json");
const TODAY = "2026-12-25";
const SINCE = "2026-12-18";

const linesOf = (item) => item
  .replace(/<\/?(?:li|div|p|ul)\b[^>]*>|<br\s*\/?>/g, "\n")
  .replace(/<[^>]+>/g, "")
  .split("\n")
  .filter((line) => line.replace(/&nbsp;/g, " ").trim());

const itemOf = (html) => html.match(/<li data-digest-item="1"[\s\S]*?<\/li>/)[0];

const admitted = {
  admitted: true,
  kind: "purchase_lineage",
  direction: "in",
  review: { status: "verified" },
  evidence: { source: "Example purchase register", locator: "page 4, line 7" },
  earlier: { year: 2021, vendor: "Acme LLC", amount: 90000 },
};

const row = {
  request_id: "20261201008",
  short_title: "Hoist maintenance",
  agency_name: "Department of Buildings",
  due_date: "2026-12-29T00:00:00.000",
  purchase_lineage: admitted,
};

function render(contextLines, lineage = row.purchase_lineage, lookup = null) {
  return subDigestHtml(
    "elevator watch", "rfp", [{ ...row, purchase_lineage: lineage }],
    "#u", SINCE, "https://api.cityscroll.org", [], "en", ["elevator"], null, "", null,
    "https://cityscroll.org/following/", TODAY, false, null, contextLines, lookup,
  );
}

test("an admitted link adds one history line and stays within five text lines", () => {
  const html = render(true);
  const item = itemOf(html);
  assert.match(item, /This agency last bought this in 2021; it went to Acme LLC for \$90,000\./);
  assert.equal((item.match(/data-purchase-context="1"/g) || []).length, 1);
  assert.ok(linesOf(item).length <= 5, linesOf(item).join(" | "));
  assert.equal(admittedEarlierPurchase(admitted)?.vendor, "Acme LLC");
});

test("a link that is not admitted leaves the item byte-identical", () => {
  const held = { ...admitted, admitted: false, review: { status: "candidate" } };
  const withFeature = render(true, held);
  const withoutFeature = render(false, held);
  assert.equal(itemOf(withFeature), itemOf(withoutFeature));
  assert.doesNotMatch(withFeature, /last bought|no history/i);
  assert.equal(admittedEarlierPurchase(held), null);
  assert.equal(admittedEarlierPurchase({ ...admitted, basis: "name_similarity" }), null);
  assert.equal(admittedEarlierPurchase({ ...admitted, earlier: { year: 2021, vendor: "Acme LLC" } }), null);
});

test("the quiet-week email lists still-open items from earlier weeks", () => {
  const rows = [
    { request_id: "a", short_title: "Hoist maintenance", due_date: "2026-12-29" },
    { request_id: "b", short_title: "Closed already", due_date: "2026-12-01" },
    { request_id: "c", short_title: "Not sent yet", due_date: "2026-12-30" },
  ];
  const open = stillOpenFromEarlierWeeks(rows, { seen: new Set(["a", "b"]), today: TODAY });
  assert.deepEqual(open, [{ title: "Hoist maintenance", deadline: "2026-12-29" }]);
  const html = quietHtml("elevator watch", "weekly-empty", SINCE, "#u", "en", "", "#m", null, open);
  assert.match(html, /data-quiet-still-open="1"/);
  assert.match(html, /Still open from earlier weeks/);
  assert.match(html, /Hoist maintenance/);
  assert.doesNotMatch(html, /Closed already|Not sent yet/);
  assert.doesNotMatch(html, /\d{4}-\d{2}-\d{2}/);
  const empty = quietHtml("elevator watch", "weekly-empty", SINCE, "#u", "en", "", "#m");
  assert.doesNotMatch(empty, /data-quiet-still-open|Still open/);
});

test("pinned replay of the frozen inputs", () => {
  const bytes = readFileSync(INPUTS);
  const receipt = replayDigestContextLine(JSON.parse(bytes.toString("utf8")), bytes);
  assert.equal(receipt.verdict, "pass");
  assert.equal(receipt.compared_items, 4);
  assert.equal(receipt.items_gaining_a_line, 2);
  assert.equal(receipt.no_item_over_five_text_lines, true);
  assert.equal(receipt.items_without_a_line_byte_identical, true);
});
