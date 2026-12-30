// The Budget Office added fiscal 2023 and 2024 in 2025. The reader had the
// fiscal 2022 edition's columns written into it, and the pages said "FY2022"
// whatever the file held.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { agencyFiscalIndex, buildAgencyFiscalContext, renderAgencyFiscalContextSection } from "../site/agency_fiscal_context.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FIXTURES = join(ROOT, "test/fixtures/ibo-fiscal-history");
const INGEST = join(ROOT, "warehouse/lib/ibo_fiscal_history.py");

// Reads the two small workbooks as if they were new, against a last verified
// edition that ended with `heldYears`.
function readNewEdition(heldYears, prepare = "") {
  const dir = mkdtempSync(join(tmpdir(), "ibo-edition-"));
  try {
    cpSync(FIXTURES, dir, { recursive: true });
    if (prepare) {
      const made = spawnSync("python3", ["-c", prepare], { cwd: dir, encoding: "utf8" });
      assert.equal(made.status, 0, made.stderr);
    }
    const file = join(dir, "manifest.json");
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    for (const workbook of manifest.workbooks) Object.assign(workbook, { fiscal_years: heldYears, sha256: "0".repeat(64) });
    writeFileSync(file, JSON.stringify(manifest));
    const run = spawnSync("python3", [INGEST, "--manifest", file, "--output-dir", join(dir, "out"), "--read-at", "2026-12-30T00:07:00Z",
      "--last-modified", "ibo_agency_expenditures=2025-09-30T14:25:33Z", "--last-modified", "ibo_full_time_positions=2025-03-26T14:11:58Z"], { encoding: "utf8" });
    return {
      run,
      manifest: JSON.parse(readFileSync(file, "utf8")),
      rows: run.status === 0 ? readFileSync(join(dir, "out/observations.jsonl"), "utf8").trim().split("\n").map(JSON.parse) : [],
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a newer edition is read by the years in its own header", () => {
  const { run, manifest, rows } = readNewEdition([2021]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual([manifest.publisher_vintage, manifest.workbooks[0].fiscal_years, manifest.retrieval_timestamp], ["FY2022", [2022, 2021], "2026-12-30T00:07:00Z"]);
  assert.deepEqual([...new Set(rows.map((row) => row.fiscal_year))].sort(), [2021, 2022]);
});

test("an edition that ends earlier, or starts later, than the one held is refused", () => {
  for (const held of [[2023, 2022, 2021], [2022, 2021, 2020]]) {
    const { run } = readNewEdition(held);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /the last verified workbook has/);
  }
});

const edit = (row, cells) => `import sys
sys.path.insert(0, ".")
import build_fixtures as f
rows = f._expenditure_rows("In $000's")
rows.setdefault(${row}, {}).update(${JSON.stringify(cells)})
f._xlsx(f.Path("AgencyExpenditures.xlsx"), [("DETAIL", f._expenditure_rows("DETAIL")), ("In $000's", rows)])`;

test("a cell the publisher's formula broke is unknown, not zero, and does not stop the read", () => {
  const { run, rows } = readNewEdition([2022, 2021], edit(17, { B: "#VALUE!" }));
  assert.equal(run.status, 0, run.stderr);
  const broken = rows.filter((row) => row.value_status === "publisher_formula_error");
  assert.deepEqual(broken.map((row) => [row.source_cell, row.value, row.source_raw_value]), [["B17", null, "#VALUE!"]]);
});

test("a blank row may repeat the next agency's name, and may hold nothing else", () => {
  assert.equal(readNewEdition([2022, 2021], edit(12, { A: "Parks and Recreation" })).run.status, 0);
  assert.match(readNewEdition([2022, 2021], edit(12, { A: "Parks and Recreation", B: "4" })).run.stderr, /expected blank separator/);
  assert.match(readNewEdition([2022, 2021], edit(12, { A: "Another agency" })).run.stderr, /expected blank separator/);
});

test("the page states the edition the file holds, and its index leaves out only cell references and empty values", () => {
  const row = { canonical_agency_id: "parks-and-recreation", source_workbook_id: "ibo_agency_expenditures", source_vintage: "FY2024", fiscal_year: 2024, measure: "total_department_expenditures", value: 1, value_in_usd: 1000 };
  const context = buildAgencyFiscalContext({ fiscalRows: [row], iboReceipt: { publisher_vintage: "FY2024" }, generatedAt: "now" });
  const parks = context.by_agency["parks-and-recreation"];
  const html = renderAgencyFiscalContextSection(parks);
  assert.match(html, /publisher vintage FY2024/);
  assert.doesNotMatch(html, /FY2022/);
  const index = agencyFiscalIndex(context, "abc");
  assert.deepEqual([index.source_sha256, index.generated_at], ["abc", "now"]);
  assert.deepEqual(index.by_agency["parks-and-recreation"], { ...parks, years: [{ fiscal_year: 2024, ibo_actual_expenditures: 1000 }] });
});
