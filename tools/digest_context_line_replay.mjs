// Offline replay: render frozen digest inputs with and without the history line.
// node tools/digest_context_line_replay.mjs [--write]

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { subDigestHtml } from "../worker/src/alerts.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const INPUTS = join(ROOT, "worker/test/fixtures/digest_context_line_inputs.json");
const RECEIPT = join(ROOT, "docs/evidence/digest-context-line-replay.json");
const ITEM_MARK = '<li data-digest-item="1"';
const CONTEXT_MARK = 'data-purchase-context="1"';

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function renderDigest(digest, inputs, contextLines) {
  return subDigestHtml(
    digest.label,
    digest.kind,
    digest.rows,
    "https://api.cityscroll.org/unsubscribe?token=x",
    inputs.since,
    "https://api.cityscroll.org",
    [],
    "en",
    ["elevator"],
    null,
    "",
    null,
    "https://cityscroll.org/following/",
    inputs.today,
    false,
    null,
    contextLines,
    digest.lineage_lookup || null,
  );
}

function itemChunks(html) {
  const chunks = [];
  let cursor = 0;
  while (cursor < html.length) {
    const start = html.indexOf(ITEM_MARK, cursor);
    if (start < 0) break;
    const end = html.indexOf("</li>", start);
    if (end < 0) break;
    chunks.push(html.slice(start, end + 5));
    cursor = end + 5;
  }
  return chunks;
}

function textLineCount(item) {
  const parts = item.split("<div");
  let count = 0;
  let index = 1;
  while (index < parts.length) {
    if (parts[index].trim()) count += 1;
    index += 1;
  }
  return count;
}

function compareItems(withItems, withoutItems) {
  const itemsDetail = [];
  let gained = 0;
  let over = 0;
  let silentBroken = 0;
  let itemIndex = 0;
  while (itemIndex < withItems.length) {
    const item = withItems[itemIndex];
    const before = withoutItems[itemIndex] || "";
    const hasContext = item.includes(CONTEXT_MARK);
    const lines = textLineCount(item);
    if (hasContext) gained += 1;
    if (lines > 5) over += 1;
    if (!hasContext && item !== before) silentBroken += 1;
    itemsDetail.push({
      index: itemIndex,
      changed: item !== before,
      has_context_line: hasContext,
      text_lines: lines,
      over_five: lines > 5,
      byte_identical: item === before,
    });
    itemIndex += 1;
  }
  return { itemsDetail, gained, over, silentBroken, compared: itemsDetail.length };
}

export function replayDigestContextLine(inputs, inputBytes) {
  const started = performance.now();
  const digests = [];
  let compared = 0;
  let gained = 0;
  let over = 0;
  let silentBroken = 0;
  const list = Array.isArray(inputs.digests) ? inputs.digests : [];
  let digestIndex = 0;
  while (digestIndex < list.length) {
    const digest = list[digestIndex];
    digestIndex += 1;
    const withLine = renderDigest(digest, inputs, true);
    const withoutLine = renderDigest(digest, inputs, false);
    const comparedItems = compareItems(itemChunks(withLine), itemChunks(withoutLine));
    compared += comparedItems.compared;
    gained += comparedItems.gained;
    over += comparedItems.over;
    silentBroken += comparedItems.silentBroken;
    digests.push({
      id: digest.id,
      items: comparedItems.itemsDetail.length,
      gained_line: comparedItems.gained,
      items_detail: comparedItems.itemsDetail,
    });
  }
  const elapsedMs = Math.round(performance.now() - started);
  return {
    schema: "cityscroll.digest_context_line_replay.v1",
    command: "node tools/digest_context_line_replay.mjs",
    inputs: [{
      path: "worker/test/fixtures/digest_context_line_inputs.json",
      sha256: sha256(inputBytes),
      bytes: inputBytes.length,
    }],
    compared_items: compared,
    items_gaining_a_line: gained,
    each_gained_line_is_an_admitted_link: gained > 0 && silentBroken === 0,
    no_item_over_five_text_lines: over === 0,
    items_without_a_line_byte_identical: silentBroken === 0,
    elapsed_ms: elapsedMs,
    verdict: gained > 0 && silentBroken === 0 && over === 0 ? "pass" : "fail",
    does_not_establish: "This replay does not show that a live mailbox from last month contained these rows, and it does not send mail.",
    digests,
  };
}

function main() {
  const inputBytes = readFileSync(INPUTS);
  const inputs = JSON.parse(inputBytes.toString("utf8"));
  const receipt = replayDigestContextLine(inputs, inputBytes);
  if (process.argv.includes("--write")) writeFileSync(RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(JSON.stringify({
    verdict: receipt.verdict,
    compared_items: receipt.compared_items,
    items_gaining_a_line: receipt.items_gaining_a_line,
    elapsed_ms: receipt.elapsed_ms,
    sha256: receipt.inputs[0].sha256,
  }));
  if (receipt.verdict !== "pass") process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
