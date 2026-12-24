import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { withTempDirSync } from "../tools/lib/with_temp_dir.mjs";
import {
  ANCHOR_REQUEST_IDS,
  INPUT_SCHEMA,
  REQUIRED_COVERAGE_THROUGH,
  contentHash,
  evaluatePinnedRelease,
  measureRows,
  readPinnedRelease,
  runBundle,
} from "../tools/build_comment_windows.mjs";

const ROOT = new URL("..", import.meta.url).pathname;

function notice(id, day, sentence) {
  return {
    request_id: id,
    start_date: `${day}T00:00:00.000`,
    agency_name: "Consumer and Worker Protection",
    type_of_notice_description: "Notice",
    section_name: "Public Comment on Contract Awards",
    pin: `pin-${id}`,
    vendor_name: "Public Vendor",
    contract_amount: "$200,000",
    additional_description_1: sentence,
  };
}

function sentence(dayLabel) {
  return `This is a notice seeking comments about the proposed contract below. Comments must be submitted by 10:00 A.M. on ${dayLabel} to comments@example.nyc.gov.`;
}

const ANCHORS = [
  notice("20260916002", "2026-09-24", sentence("Thursday, September 24, 2026")),
  notice("20260916030", "2026-09-25", sentence("Friday, September 25, 2026")),
  notice("20261015016", "2026-10-27", sentence("Tuesday, October 27, 2026")),
  notice("20261204021", "2026-12-16", sentence("Wednesday, December 16, 2026")),
  notice("20261204022", "2026-12-16", sentence("Wednesday, December 16, 2026")),
  notice("20261204024", "2026-12-16", sentence("Wednesday, December 16, 2026")),
];

import { createHash } from "node:crypto";

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function writeBundle(dir, pages, { cutoff = "2026-12-24", rowCount } = {}) {
  mkdirSync(join(dir, "pages"), { recursive: true });
  const declared = pages.map((records, index) => {
    const name = `page-${String(index + 1).padStart(4, "0")}.json`;
    const body = Buffer.from(`${JSON.stringify(records)}\n`);
    writeFileSync(join(dir, "pages", name), body);
    return { name, sha256: digest(body), row_count: records.length };
  });
  const receipt = {
    schema: INPUT_SCHEMA,
    dataset_id: "dg92-zbpx",
    coverage_from: "2025-05-21",
    source_cutoff: cutoff,
    page_count: declared.length,
    row_count: rowCount ?? declared.reduce((sum, page) => sum + page.row_count, 0),
    pages: declared,
    required_columns: ["request_id", "start_date"],
  };
  writeFileSync(join(dir, "receipt.json"), `${JSON.stringify(receipt)}\n`);
  return receipt;
}

function scratch(root, name) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test("the pinned release stops before the required issue and keeps the prior generation", () => {
  const pin = readPinnedRelease(ROOT);
  assert.equal(pin.source_cutoff, "2026-12-03");
  assert.equal(pin.as_of, "2026-12-04");
  const finding = evaluatePinnedRelease(pin, { asOf: "2026-12-04" });
  assert.equal(finding.activated, false);
  assert.equal(finding.prior_vintage, null);
  assert.ok(finding.hold_reasons.includes("stale_source_cutoff"));
  assert.deepEqual(finding.anchor_requests.missing, [...ANCHOR_REQUEST_IDS]);
  assert.match(finding.blocking_discrepancy, /2026-12-03/);
  const ran = spawnSync(process.execPath, ["tools/build_comment_windows.mjs", "--as-of", "2026-12-04", "--scheduled"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(ran.status, 0);
  const printed = JSON.parse(ran.stdout.trim());
  assert.equal(printed.source_cutoff, "2026-12-03");
  assert.equal(printed.required_through, REQUIRED_COVERAGE_THROUGH);
  const registry = JSON.parse(readFileSync(join(ROOT, "ops/first-class-refresh/committed-read-models.json"), "utf8"));
  const step = registry.rebuild_sequence.find((entry) => entry.id === "comment-window-refresh");
  assert.deepEqual(step.command, ["tools/build_comment_windows.mjs", "--scheduled"]);
});

test("a verified page set recovers the six source notices and reports coverage", () => {
  withTempDirSync("comment-window", (root) => {
    const dir = scratch(root, "in");
    const out = scratch(root, "out");
    writeBundle(dir, [ANCHORS]);
    const receipt = runBundle(dir, out, { asOf: "2026-12-24", mode: "full" });
    assert.equal(receipt.activated, true);
    assert.equal(receipt.anchor_requests.status, "recovered");
    assert.equal(receipt.anchor_requests.recovered.length, 6);
    assert.equal(receipt.source_cutoff, "2026-12-24");
    assert.ok(receipt.runtime_ms >= 0);
    assert.ok(receipt.input_bytes > 0);
    assert.ok(receipt.page_bytes > 0);
    assert.ok(receipt.by_agency_month.length >= 1);
    assert.equal(receipt.history.confirmed_chain_count, 6);
  });
});

test("stale columns, duplicate joins, bad hashes and partial pages leave the prior vintage", () => {
  withTempDirSync("comment-window", (root) => {
    const good = scratch(root, "good");
    const out = scratch(root, "out");
    writeBundle(good, [ANCHORS]);
    const first = runBundle(good, out, { asOf: "2026-12-24" });
    assert.equal(first.activated, true);

    const stale = scratch(root, "stale");
    writeBundle(stale, [ANCHORS], { cutoff: "2026-12-03" });
    const held = runBundle(stale, out, { asOf: "2026-12-04" });
    assert.equal(held.activated, false);
    assert.equal(held.prior_vintage, "2026-12-24");
    assert.ok(held.hold_reasons.includes("stale_source_cutoff"));

    const missing = scratch(root, "missing");
    const rows = ANCHORS.map((row) => ({ ...row }));
    rows.forEach((row) => { delete row.pin; });
    writeBundle(missing, [rows]);
    const missingReceipt = runBundle(missing, out);
    assert.ok(missingReceipt.hold_reasons.includes("missing_required_column"));
    assert.equal(missingReceipt.prior_vintage, "2026-12-24");

    const duplicated = scratch(root, "duplicated");
    writeBundle(duplicated, [ANCHORS, [ANCHORS[0]]]);
    const duplicateReceipt = runBundle(duplicated, out);
    assert.ok(duplicateReceipt.hold_reasons.includes("duplicate_join"));

    const hashed = scratch(root, "hashed");
    writeBundle(hashed, [ANCHORS]);
    const receipt = JSON.parse(readFileSync(join(hashed, "receipt.json"), "utf8"));
    receipt.pages[0].sha256 = "a".repeat(64);
    writeFileSync(join(hashed, "receipt.json"), JSON.stringify(receipt));
    const hashReceipt = runBundle(hashed, out);
    assert.ok(hashReceipt.hold_reasons.includes("bad_page_hash"));

    const partial = scratch(root, "partial");
    writeBundle(partial, [ANCHORS]);
    const partialReceiptJson = JSON.parse(readFileSync(join(partial, "receipt.json"), "utf8"));
    partialReceiptJson.pages.push({ name: "page-0002.json", sha256: "b".repeat(64), row_count: 1 });
    partialReceiptJson.page_count = 2;
    writeFileSync(join(partial, "receipt.json"), JSON.stringify(partialReceiptJson));
    const partialReceipt = runBundle(partial, out);
    assert.ok(partialReceipt.hold_reasons.includes("partial_page_set"));
    assert.equal(JSON.parse(readFileSync(join(out, "active/manifest.json"), "utf8")).vintage, "2026-12-24");
  });
});

test("a historical edit changes the full and incremental hashes, and a replay does not", () => {
  withTempDirSync("comment-window", (root) => {
    const base = scratch(root, "base");
    const out = scratch(root, "out");
    const firstRows = [
      notice("20260916002", "2026-09-24", sentence("Thursday, September 24, 2026")),
      notice("20261204021", "2026-12-16", sentence("Wednesday, December 16, 2026")),
    ];
    writeBundle(base, [firstRows]);
    const original = runBundle(base, out, { mode: "full", requireAnchors: false, asOf: "2026-12-24" });
    assert.equal(original.activated, true);

    const edited = notice("20260916002", "2026-09-24", `${sentence("Thursday, September 24, 2026")} Corrected vendor note.`);
    const delta = scratch(root, "delta");
    writeBundle(delta, [[edited]]);
    const incremental = runBundle(delta, out, { mode: "incremental", requireAnchors: false, asOf: "2026-12-24" });
    assert.equal(incremental.activated, true);
    assert.notEqual(incremental.content_sha256, original.content_sha256);

    const fullDir = scratch(root, "full");
    const fullOut = scratch(root, "full-out");
    writeBundle(fullDir, [[edited, firstRows[1]]]);
    const full = runBundle(fullDir, fullOut, { mode: "full", requireAnchors: false, asOf: "2026-12-24" });
    assert.equal(full.content_sha256, incremental.content_sha256);

    const replay = runBundle(delta, out, { mode: "incremental", requireAnchors: false, asOf: "2026-12-24" });
    assert.equal(replay.content_sha256, incremental.content_sha256);
    const measured = measureRows([edited, firstRows[1]], { vintage: "2026-12-24", observedAt: "2026-12-24T00:00:00.000Z" });
    assert.equal(contentHash(measured), replay.content_sha256);
  });
});
