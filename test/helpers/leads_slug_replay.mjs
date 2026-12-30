import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { projectLeadDetail } from "../../capabilities/leads.mjs";

const root = new URL("../../", import.meta.url);
const receipt = JSON.parse(readFileSync(new URL("../fixtures/leads/slug-replay-receipt.json", import.meta.url)));

function readPinned({ path, bytes, sha256, revision }) {
  const matches = (input) => input?.length === bytes
    && createHash("sha256").update(input).digest("hex") === sha256;
  const file = new URL(path, root);
  const checkout = existsSync(file) ? readFileSync(file) : null;
  const input = !matches(checkout) && revision
    ? execFileSync("git", ["cat-file", "blob", `${revision}:${path}`], {
      cwd: fileURLToPath(root),
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    })
    : checkout;
  assert.ok(matches(input), `Pinned input size or digest differs: ${path}`);
  return JSON.parse(input);
}

const start = performance.now();
const { indicator_ids: ids } = readPinned(receipt.inputs.indicators);
const { pages } = readPinned(receipt.inputs.pages);
const synthetic = readPinned(receipt.inputs.synthetic);
const published = Object.entries(pages);
assert.equal(published.length, ids.length);
assert.equal(published.length, receipt.items_compared);

const examples = [];
const differences = [];
for (const [index, [slug, page]] of published.entries()) {
  const prior = page.html.match(/<link rel="canonical" href="(https:\/\/cityscroll\.org\/oversight\/[^/]+)\/"/u)?.[1];
  assert.equal(prior, `https://cityscroll.org/oversight/${slug}`);
  // The published pages and indicator index carry the same publication order.
  // Supply the real address and indicator id to the new reader with synthetic evidence.
  const indicator = ids[index];
  const input = {
    ...synthetic,
    leads: { [slug]: { ...synthetic.leads["short-deadlines"], slug, oversight_indicator: indicator } },
  };
  const expected = prior.replace("/oversight/", "/leads/");
  try {
    const actual = projectLeadDetail(input, slug).page_url;
    if (actual !== expected) differences.push({ indicator, expected, actual });
    else if (examples.length < 2) examples.push({ prior: `${prior}/`, lead: actual });
  } catch (error) {
    differences.push({ indicator, expected, error: error.message });
  }
}
console.log(JSON.stringify({
  items_compared: published.length,
  differences,
  examples,
  elapsed_ms: Number((performance.now() - start).toFixed(1)),
  verdict: differences.length ? "fail" : "pass",
}, null, 2));
assert.deepEqual(differences, []);
