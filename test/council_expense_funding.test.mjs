import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

import { publishBuild, refreshCouncilExpenseFunding } from "../tools/build_council_expense_funding.mjs";
import { runWithDocumentReader } from "../warehouse/lib/document_reader.mjs";
import * as fixtureOfficeReader from "./helpers/fixture_office_reader.mjs";
import { readCouncilExpenseFunding } from "../tools/lib/council_expense_funding.mjs";
import { buildIndex, DIR } from "../tools/lib/organization_index_build.mjs";
import { councilExpenseFundingContributions } from "../tools/lib/organization_index_sources.mjs";
import { decodeEntry, keyBucket } from "../site/organization_index_contract.mjs";
import { openOrganizationIndex, searchOrganizations } from "../site/organization_search.mjs";

const fixtures = fileURLToPath(new URL("./fixtures/council-expense-funding/", import.meta.url));
const cli = fileURLToPath(new URL("../tools/build_council_expense_funding.mjs", import.meta.url));
const run = promisify(execFile);

const readFunding = (options) => runWithDocumentReader(fixtureOfficeReader, () => refreshCouncilExpenseFunding(options));

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "council-funding-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cacheDir = join(root, "workbooks");
  const outDir = join(root, "output");
  return {
    cacheDir, outDir,
    fiscalYears: [2022, 2027],
    people: {
      by_person_id: {
        123: {
          official_id: "official:123",
          terms: [
            { name: "Gale A. Brewer", term_start: "2022-01-01", term_end: "2023-12-31" },
            { name: "Gale A. Brewer", term_start: "2026-01-01", term_end: "2029-12-31" },
          ],
        },
        456: {
          official_id: "official:456",
          terms: [{ name: "Another Brewer", term_start: "2018-01-01", term_end: "2021-06-30" }],
        },
      },
    },
    now: () => "2026-12-23T00:00:00.000Z",
    fetchImpl: async (url) => new Response(await readFile(join(fixtures, new URL(url).pathname.split("/").at(-1)))),
  };
}

test("first worksheets keep duplicate awards, printed cells, historical shape and fiscal totals", async (t) => {
  const options = await setup(t);
  const { manifest, receipt } = await readFunding(options);
  const { rows, byMember, byAgency } = readCouncilExpenseFunding(options.outDir);
  assert.equal(receipt.status, "succeeded");
  assert.equal(rows.length, 5);
  assert.deepEqual(manifest.files.map(({ fiscal_year, rows, dollars, footer_rows, missing_mocs_id_column }) =>
    [fiscal_year, rows, dollars, footer_rows, missing_mocs_id_column]),
  [[2022, 1, 5, 0, true], [2027, 4, 401.25, 1, false]]);
  assert.ok(manifest.files.every((file) => /^[a-f0-9]{64}$/.test(file.sha256)));
  const legacy = rows.find((row) => row.fiscal_year === 2022);
  assert.equal(legacy.mocs_id, null);
  const duplicate = rows.filter((row) => row.mocs_id === "A-1");
  assert.equal(duplicate.length, 2);
  assert.deepEqual(duplicate.map((row) => row.tax_id), ["012345678", "012345678"]);
  assert.deepEqual(duplicate.map((row) => row.sponsor_official_id), ["official:123", "official:123"]);
  const blankSponsor = rows.find((row) => row.mocs_id === "A-2");
  assert.equal(blankSponsor.council_member, null);
  assert.equal(blankSponsor.sponsor_official_id, null);
  assert.equal(blankSponsor.fiscal_conduit_tax_id, "99-1234567");
  assert.equal(manifest.blank_sponsor_rows, 1);
  const unknown = rows.find((row) => row.mocs_id === "A-3");
  assert.equal(unknown.council_member, "Unlisted");
  assert.equal(unknown.agency, "UNLISTED");
  assert.equal(unknown.agency_id, null);
  assert.equal(unknown.amount, null);
  assert.deepEqual(manifest.unresolved, { sponsor: 1, agency: 1, organization: 0 });
  assert.deepEqual(byMember.map(({ fiscal_year, awards, dollars, organizations }) =>
    [fiscal_year, awards, dollars, organizations]), [[2022, 1, 5, 1], [2027, 2, 200.5, 1]]);
  const agency = byAgency.find((row) => row.fiscal_year === 2027 && row.agency_id);
  assert.equal(agency.awards, 3);
  assert.equal(agency.median_award, 100.25);
  assert.equal(agency.organizations, 2);
  assert.deepEqual(agency.largest_programs.map((program) => [program.program_name, program.dollars]),
    [["Food", 200.75], ["Arts", 200.5]]);
  const unavailable = byAgency.find((row) => row.agency_name === "UNLISTED");
  assert.equal(unavailable.dollars, null);
  assert.equal(unavailable.median_award, null);
});

test("an unavailable or invalid replacement preserves the last verified file and build", async (t) => {
  const options = await setup(t);
  await readFunding(options);
  const filename = "funded_disclosure_FY2027.xlsx";
  const original = await readFile(join(options.cacheDir, filename));
  const manifest = await readFile(join(options.outDir, "manifest.json"));
  for (const replacement of [() => new Response(null, { status: 503 }), () => new Response("not a workbook")]) {
    await assert.rejects(readFunding({
      ...options,
      fetchImpl: async (url) => url.endsWith(filename) ? replacement() : options.fetchImpl(url),
    }), (error) => error.receipt.status === "failed" && error.receipt.retained_fiscal_years.includes(2027));
    assert.deepEqual(await readFile(join(options.cacheDir, filename)), original);
    assert.deepEqual(await readFile(join(options.outDir, "manifest.json")), manifest);
    assert.deepEqual((await readdir(options.cacheDir)).sort(), [
      "funded_disclosure_FY2022.xlsx", "funded_disclosure_FY2027.xlsx",
    ]);
  }
});

test("tax-ID lookup indexes two organization names separately and keeps the IRS identifiers", async (t) => {
  const options = await setup(t);
  await readFunding(options);
  const { rows } = readCouncilExpenseFunding(options.outDir);
  const contributions = councilExpenseFundingContributions(rows);
  contributions.push({ source: "irs_eo_bmf_ny", name: "Sample Arts Center", via: "name", ref: "222333444" });
  const { files, manifest } = buildIndex(contributions);
  const key = "ein:012345678";
  const bucket = JSON.parse(files.get(`${DIR}/ids-${keyBucket(key, manifest.limits.id_buckets)}.json`));
  const entries = manifest.entry_shards.flatMap(({ path }) => JSON.parse(files.get(path)).entries);
  const hits = bucket.ids[key].map((ordinal) => decodeEntry(entries[ordinal], ordinal));
  assert.deepEqual(hits.map(({ display_name }) => display_name), ["Sample Arts Center", "Sample Food Network"]);
  assert.deepEqual(hits[0].ids.ein, ["222333444"]);
  assert.equal(hits[1].ids.ein, undefined);
  assert.deepEqual(hits[0].ids.tax_id, ["012345678"]);
  assert.deepEqual(hits[1].ids.tax_id, ["012345678"]);
  assert.ok(hits.every((hit) => !hit.facets.has_city_awards));
  const opened = await openOrganizationIndex(async (path) => JSON.parse(files.get(path)));
  const found = await searchOrganizations(opened, "ein:01-2345678");
  assert.equal(found.status, "matched");
  assert.deepEqual(found.results.map(({ display_name }) => display_name).sort(), ["Sample Arts Center", "Sample Food Network"]);
});

for (const stall of ["headers", "body"]) {
  test(`a stalled ${stall} download fails the command and preserves the last verified set`, async (t) => {
    const options = await setup(t);
    await readFunding(options);
    const root = dirname(options.outDir);
    const manifestPath = join(options.outDir, "manifest.json");
    const workbookPath = join(options.cacheDir, "funded_disclosure_FY2027.xlsx");
    const manifest = await readFile(manifestPath);
    const workbook = await readFile(workbookPath);
    const mock = join(root, "fetch.mjs");
    const receiptPath = join(root, "receipt.json");
    await writeFile(mock, `
      import { readFile } from "node:fs/promises";
      import { setTimeout } from "node:timers/promises";
      const timeout = AbortSignal.timeout;
      AbortSignal.timeout = () => timeout.call(AbortSignal, 50);
      globalThis.fetch = async (url, { signal }) => {
        if (url.endsWith("FY2022.xlsx")) {
          return new Response(await readFile(${JSON.stringify(join(fixtures, "funded_disclosure_FY2022.xlsx"))}));
        }
        if (!url.endsWith("FY2027.xlsx")) return new Response(null, { status: 404 });
        const stall = () => setTimeout(10_000, null, { signal });
        if (${JSON.stringify(stall)} === "headers") return stall();
        return new Response(new ReadableStream({
          async start(controller) {
            controller.enqueue(new Uint8Array([80, 75, 3, 4]));
            try { await stall(); } catch (error) { controller.error(error); }
          },
        }));
      };
    `);
    await assert.rejects(run(process.execPath, [
      "--import", mock, cli, "--out", options.outDir, "--cache-dir", options.cacheDir,
      `--receipt-out=${receiptPath}`,
    ], {
      timeout: 5_000,
      env: { ...process.env, CITYSCROLL_DOCUMENT_READER: fixtureOfficeReader.FIXTURE_OFFICE_READER_PATH },
    }), (error) => error.code === 1 && /FY 2027: .*abort/i.test(error.stderr));
    const receipt = JSON.parse(await readFile(receiptPath));
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.content_hash, null);
    assert.deepEqual(receipt.failed_fiscal_years, [2023, 2024, 2025, 2026, 2027]);
    assert.deepEqual(receipt.retained_fiscal_years, [2027]);
    assert.deepEqual(await readFile(workbookPath), workbook);
    assert.deepEqual(await readFile(manifestPath), manifest);
    assert.equal((await readdir(options.cacheDir)).length, 2);
  });
}

test("refreshCouncilExpenseFunding routes workbook reads through an external document reader", async (t) => {
  const options = await setup(t);
  const root = dirname(options.outDir);
  const readerPath = join(root, "stub-reader.mjs");
  const logPath = join(root, "reader-calls.jsonl");
  const scriptPath = join(root, "run-with-external-reader.mjs");
  const contractPath = fileURLToPath(new URL("../warehouse/lib/document_reader_contract.mjs", import.meta.url));
  const builderPath = fileURLToPath(new URL("../tools/build_council_expense_funding.mjs", import.meta.url));
  await writeFile(readerPath, `
    import { createHash } from "node:crypto";
    import { appendFileSync } from "node:fs";
    import { DOCUMENT_READER_CONTRACT, DOCUMENT_READING_SCHEMA } from ${JSON.stringify(contractPath)};
    export { DOCUMENT_READER_CONTRACT };
    export const readerIdentity = { name: "council-stub-reader", version: "1.0" };
    export async function readerStatus() { return { text_layer: "stub", ocr: null }; }
    export async function readDocument(request) {
      appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
        keys: Object.keys(request).sort(),
        label: request.label,
        cacheDir: request.cacheDir,
        ocr: request.ocr,
      }) + "\\n");
      const rows = request.label.includes("2022")
        ? [
          ["Fiscal Year", "Source", "Council Member", "Legal Name", "Tax ID", "Status", "Amount", "Agency", "Program Name", "Purpose of Funds", "Fiscal Conduit", "Fiscal Conduit EIN"],
          ["2022", "Discretionary", "Brewer", "Sample Arts Center", "012345678", "Approved", "5", "DCLA", "Arts", "Art classes", "", ""],
        ]
        : [
          ["MOCS ID#", "Fiscal Year", "Source", "Council Member", "Legal Name", "Tax ID", "Status", "Amount", "Agency", "Program Name", "Purpose of Funds", "Fiscal Conduit", "Fiscal Conduit EIN"],
          ["A-1", "2027", "Discretionary", "Brewer", "Sample Arts Center", "012345678", "Approved", "100.25", "DCLA", "Arts", "Art classes", "", ""],
        ];
      const text = rows.map((row) => row.join("\\t")).join("\\n");
      return {
        schema: DOCUMENT_READING_SCHEMA,
        sha256: createHash("sha256").update(request.bytes).digest("hex"),
        bytes: request.bytes.length,
        kind: "xlsx",
        status: "ok",
        reason: null,
        page_count: 1,
        pages: [{ page_number: 1, text, method: "xlsx_cells", ocr_required: false }],
        sheets: [{
          index: 1, name: "Funding", hidden: false,
          row_count: rows.length, column_count: rows[0].length, rows, truncated: false,
        }],
        ocr_applied_pages: [],
        ocr_pending_pages: [],
        ocr_given_up_pages: [],
        ocr_label_skipped: false,
        counts: {
          pages_text_layer: 0, pages_ocr: 0, pages_without_text: 0,
          pages_ocr_pending: 0, pages_ocr_failed: 0, sheets: 1,
        },
        reader: { text_layer: "stub", ocr: null },
        layout_ends_with_form_feed: false,
        cache: { text_layer: "off", ocr_pages_reused: 0, ocr_pages_run: 0, files_discarded: 0 },
      };
    }
  `);
  await writeFile(scriptPath, `
    import { readFile } from "node:fs/promises";
    import { join } from "node:path";
    import { refreshCouncilExpenseFunding } from ${JSON.stringify(builderPath)};
    const result = await refreshCouncilExpenseFunding({
      outDir: ${JSON.stringify(options.outDir)},
      cacheDir: ${JSON.stringify(options.cacheDir)},
      fiscalYears: [2022, 2027],
      people: ${JSON.stringify(options.people)},
      now: () => "2026-12-23T00:00:00.000Z",
      fetchImpl: async (url) => new Response(await readFile(join(${JSON.stringify(fixtures)}, new URL(url).pathname.split("/").at(-1)))),
    });
    console.log(JSON.stringify({ rows: result.manifest.rows, dollars: result.manifest.dollars }));
  `);
  const { stdout } = await run(process.execPath, [scriptPath], {
    env: { ...process.env, CITYSCROLL_DOCUMENT_READER: readerPath },
    timeout: 10_000,
  });
  assert.deepEqual(JSON.parse(stdout), { rows: 2, dollars: 105.25 });
  const calls = (await readFile(logPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(calls.map((call) => call.label), ["funded_disclosure_FY2022.xlsx", "funded_disclosure_FY2027.xlsx"]);
  assert.ok(calls.every((call) => call.cacheDir === null && call.ocr?.mode === "off"));
});

test("a working folder that cannot be cleared does not undo a finished build", async (t) => {
  const { outDir } = await setup(t);
  const stuck = () => { throw Object.assign(new Error("directory not empty"), { code: "ENOTEMPTY" }); };
  publishBuild(outDir, [["manifest.json", "first"]], { check: () => {}, remove: stuck });
  publishBuild(outDir, [["manifest.json", "second"]], { check: () => {}, remove: stuck });
  assert.equal(await readFile(join(outDir, "manifest.json"), "utf8"), "second");
  const refuse = () => { throw new Error("rows missing"); };
  assert.throws(() => publishBuild(outDir, [["manifest.json", "third"]], { check: refuse }), /rows missing/);
  assert.equal(await readFile(join(outDir, "manifest.json"), "utf8"), "second");
});
