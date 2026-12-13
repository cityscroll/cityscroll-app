// The pre-fix daily import kept both dump bodies and both parsed populations
// at once. This file runs that retention shape and the streaming producer as
// separate processes under explicit heap caps. The caps are the V8 old-space
// limit, which is the bound this runtime can enforce.
//
//   node --test worker/test/passport_bounded_memory.test.mjs

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
const REPO = new URL("../..", import.meta.url);
const MEASURED_CONTRACTS = 63784;
const MEASURED_RFX = 12726;
const TITLE = "Bridge inspection and preventive maintenance for the East River movable spans and approach structures";

function runChild(script, heapMb) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [`--max-old-space-size=${heapMb}`, script], {
      env: { ...process.env, PASSPORT_REPO: REPO.pathname },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

const retainScript = `
import { parseContractsDump, parseRfxDump } from ${JSON.stringify(new URL("../src/lib/passport_parse.mjs", import.meta.url).href)};
const contracts = ${MEASURED_CONTRACTS};
const rfxCount = ${MEASURED_RFX};
const title = ${JSON.stringify(TITLE)};
function contractRow(index) {
  return ["C" + index, "E" + String(index).padStart(8, "0"), "CT" + index, title, "Transportation", "HNTB Corporation", "", "Request for Proposals", "Expense", "Registered", "$100", "$125", "$125", "$25", "07/01/2026", "06/30/2029", "07/20/2026", "Engineering", "", "", "", ""];
}
function rfxRow(index) {
  return ["F" + index, "BPM" + index, "", "Engineering", "R" + String(index).padStart(8, "0"), title, "Transportation", "Released", "12/1/2026", "12/20/2026", "Engineering", "RFP"];
}
const contractDump = "var public_ctr_data = [\\n" + Array.from({ length: contracts }, (_, index) => JSON.stringify(contractRow(index))).join(",\\n") + "\\n];\\n";
const rfxDump = "var public_rfx_data = [\\n" + Array.from({ length: rfxCount }, (_, index) => JSON.stringify(rfxRow(index))).join(",\\n") + "\\n];\\n";
const parsedContracts = parseContractsDump(contractDump);
const parsedRfx = parseRfxDump(rfxDump);
const retained = [contractDump, rfxDump, parsedContracts, parsedRfx, parsedContracts.slice(), parsedRfx.slice()];
console.log(JSON.stringify({ ok: true, n: retained[2].length + retained[3].length, heap: process.memoryUsage().heapUsed }));
`;

const streamScript = `
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ingestPassportPublic } from ${JSON.stringify(new URL("../src/passport.mjs", import.meta.url).href)};
const repo = process.env.PASSPORT_REPO;
const contractsN = ${MEASURED_CONTRACTS};
const rfxN = ${MEASURED_RFX};
const title = ${JSON.stringify(TITLE)};
function contractRow(index) {
  return ["C" + index, "E" + String(index).padStart(8, "0"), "CT" + index, title, "Transportation", "HNTB Corporation", "", "Request for Proposals", "Expense", "Registered", "$100", "$125", "$125", "$25", "07/01/2026", "06/30/2029", "07/20/2026", "Engineering", "", "", "", ""];
}
function rfxRow(index) {
  return ["F" + index, "BPM" + index, "", "Engineering", "R" + String(index).padStart(8, "0"), title, "Transportation", "Released", "12/1/2026", "12/20/2026", "Engineering", "RFP"];
}
function dump(kind) {
  if (kind === "contracts") {
    return "var public_ctr_data = [\\n" + Array.from({ length: contractsN }, (_, index) => JSON.stringify(contractRow(index))).join(",\\n") + "\\n];\\n";
  }
  return "var public_rfx_data = [\\n" + Array.from({ length: rfxN }, (_, index) => JSON.stringify(rfxRow(index))).join(",\\n") + "\\n];\\n";
}
function sqliteD1(sqlite) {
  return {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      const bound = (values) => ({
        async run() { statement.run(...values); return { success: true }; },
        async all() { return { results: statement.all(...values) }; },
        async first() { return statement.get(...values) ?? null; },
      });
      return {
        bind(...values) { return bound(values); },
        async run() { statement.run(); return { success: true }; },
        async all() { return { results: statement.all() }; },
        async first() { return statement.get() ?? null; },
      };
    },
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        for (const statement of statements) await statement.run();
        sqlite.exec("COMMIT");
      } catch (error) {
        try { sqlite.exec("ROLLBACK"); } catch { /* closed */ }
        throw error;
      }
      return [];
    },
  };
}
const sqlite = new DatabaseSync(":memory:");
sqlite.exec(readFileSync(repo + "/worker/migrations/0007_passport_public.sql", "utf8"));
sqlite.exec(readFileSync(repo + "/worker/migrations/0008_source_records.sql", "utf8"));
const encoder = new TextEncoder();
globalThis.fetch = async (url) => {
  const body = dump(String(url).includes("contractData") ? "contracts" : "rfx");
  let sent = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (sent >= body.length) {
        controller.close();
        return;
      }
      const next = body.slice(sent, sent + 64 * 1024);
      sent += next.length;
      controller.enqueue(encoder.encode(next));
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "last-modified": "Sat, 12 Dec 2026 05:37:04 GMT" },
  });
};
const result = await ingestPassportPublic({
  DB: sqliteD1(sqlite),
  PASSPORT_SOURCE_RECORD_DUAL_WRITE: "true",
}, { now: "2026-12-12T18:00:00.000Z" });
const meta = Object.fromEntries(sqlite.prepare("SELECT key, value FROM passport_ingest_meta").all().map((row) => [row.key, row.value]));
const contractVintage = sqlite.prepare("SELECT COUNT(*) AS n, MIN(ingested_at) AS min_at, MAX(ingested_at) AS max_at FROM passport_contracts").get();
const rfxVintage = sqlite.prepare("SELECT COUNT(*) AS n, MIN(ingested_at) AS min_at, MAX(ingested_at) AS max_at FROM passport_rfx").get();
const observations = sqlite.prepare("SELECT COUNT(*) AS n FROM source_records").get().n;
if (!result.ok) {
  console.error(JSON.stringify(result));
  process.exit(2);
}
console.log(JSON.stringify({
  ok: result.ok,
  contracts: result.contracts,
  rfx: result.rfx,
  ingested_at: result.ingested_at,
  queries_spent: result.queries_spent,
  attempt_outcome: meta.attempt_outcome,
  last_ok: meta.last_ok,
  contract_rows: meta.contract_rows,
  rfx_rows: meta.rfx_rows,
  contract_vintage: contractVintage,
  rfx_vintage: rfxVintage,
  observations,
  heap: process.memoryUsage().heapUsed,
}));
`;

test("keeping both measured dumps exceeds a heap the streaming import fits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "passport-bounded-"));
  const retain = join(dir, "retain.mjs");
  const stream = join(dir, "stream.mjs");
  writeFileSync(retain, retainScript);
  writeFileSync(stream, streamScript);
  try {
    const negative = await runChild(retain, 80);
    assert.notEqual(negative.status, 0, negative.stderr.slice(-500));
    assert.match(`${negative.stderr}\n${negative.stdout}`, /heap|allocation|Fatal/i);

    const positive = await runChild(stream, 128);
    assert.equal(positive.status, 0, `${positive.stderr}\n${positive.stdout}`.slice(-2000));
    const line = positive.stdout.trim().split("\n").at(-1);
    const receipt = JSON.parse(line);
    assert.equal(receipt.ok, true);
    assert.equal(receipt.contracts, MEASURED_CONTRACTS);
    assert.equal(receipt.rfx, MEASURED_RFX);
    assert.equal(receipt.ingested_at, "2026-12-12T18:00:00.000Z");
    assert.equal(receipt.attempt_outcome, "verified");
    assert.equal(receipt.last_ok, "true");
    assert.equal(receipt.contract_rows, String(MEASURED_CONTRACTS));
    assert.equal(receipt.rfx_rows, String(MEASURED_RFX));
    assert.equal(receipt.contract_vintage.n, MEASURED_CONTRACTS);
    assert.equal(receipt.contract_vintage.min_at, receipt.ingested_at);
    assert.equal(receipt.contract_vintage.max_at, receipt.ingested_at);
    assert.equal(receipt.rfx_vintage.n, MEASURED_RFX);
    assert.equal(receipt.rfx_vintage.min_at, receipt.ingested_at);
    assert.equal(receipt.rfx_vintage.max_at, receipt.ingested_at);
    assert.equal(receipt.observations, MEASURED_CONTRACTS + MEASURED_RFX);
    assert.ok(receipt.queries_spent < 1000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, { timeout: 300_000 });
