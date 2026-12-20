import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import * as capability from "../capabilities/printed_identifiers.mjs";
import * as adapter from "../site/search_identifier_support.mjs";
import { executeFederatedSearch } from "../capabilities/federated_search.mjs";
import { handleSearch, workerFederatedSearch } from "../worker/src/search.mjs";
import { loadManifest, modelEntry } from "../tools/d1_manifest.mjs";
import { readSourceDocument, statementsForModel } from "../tools/build_worker_d1_read_models.mjs";

const CASES = JSON.parse(readFileSync(new URL("./fixtures/printed-identifiers/cases.json", import.meta.url), "utf8"));
const [EMMONS, SECOND] = CASES.accepted;

// One in-memory D1 built from the committed keyword search read model (the
// same rows the deployed Worker serves), with a prepare() counter so the test
// can prove the printed form adds no round trip.
function committedReadModelDb() {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of ["0001_notices.sql", "0016_notice_fts.sql", "0025_search_and_ocp_read_models.sql"]) {
    sqlite.exec(readFileSync(new URL(`../worker/migrations/${migration}`, import.meta.url), "utf8"));
  }
  const entry = modelEntry(loadManifest(), "keyword_search");
  sqlite.exec(statementsForModel(entry, readSourceDocument(entry), {
    mode: "rebuild",
    allowRebuild: "d1-explicit-rebuild-v1",
  }).sql);
  const db = {
    prepared: 0,
    prepare(sql) {
      db.prepared += 1;
      return {
        bind(...params) {
          const statement = sqlite.prepare(sql);
          return {
            async all() { return { results: statement.all(...params) }; },
            async first() { return statement.get(...params) ?? null; },
          };
        },
      };
    },
  };
  return db;
}

let sharedDb = null;
function db() {
  sharedDb ||= committedReadModelDb();
  return sharedDb;
}

async function served(params) {
  const env = { DB: db() };
  const url = new URL("https://api.cityscroll.test/search");
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const before = env.DB.prepared;
  const response = await handleSearch(new Request(url), env, { federatedProvider: workerFederatedSearch(env) });
  assert.equal(response.status, 200, JSON.stringify(params));
  return { payload: await response.json(), roundTrips: env.DB.prepared - before };
}

const procurementRefs = (payload) => [...new Set(payload.results
  .map((result) => result.object_ref)
  .filter((ref) => String(ref).startsWith("procurement:")))];

test("A3 old failure: the unprobed printed form reaches no procurement", async () => {
  const env = { DB: db() };
  const federation = await executeFederatedSearch(workerFederatedSearch(env), { query: EMMONS.printed, limit: 100 });
  assert.equal(federation.results.some((document) => document.object_ref === EMMONS.object_ref), false);
});

test("A1 printed and compact forms reach the same admitted Emmons procurement", async () => {
  const compact = await served({ q: EMMONS.compact });
  const printed = await served({ q: EMMONS.printed });
  assert.deepEqual(procurementRefs(compact.payload), [EMMONS.object_ref]);
  assert.deepEqual(procurementRefs(printed.payload), [EMMONS.object_ref]);
  assert.deepEqual(
    printed.payload.results.map((result) => result.object_ref),
    compact.payload.results.map((result) => result.object_ref),
  );
  // Original text is retained; the accepted key is reported once with its receipt.
  assert.equal(printed.payload.query, EMMONS.printed);
  assert.deepEqual(printed.payload.resolved_term.printed_identifier, {
    input: EMMONS.printed,
    key: EMMONS.compact,
    display: EMMONS.printed,
    receipt: capability.PRINTED_CONTRACT_IDENTIFIER_RECEIPT,
  });
  // The compact form's response is unchanged for existing readers.
  assert.equal(compact.payload.query, EMMONS.compact);
  assert.equal("printed_identifier" in compact.payload.resolved_term, false);
});

test("A3 a second unrelated accepted CT1 resolves the same way", async () => {
  const printed = await served({ q: SECOND.printed });
  const compact = await served({ q: SECOND.compact });
  assert.deepEqual(procurementRefs(printed.payload), [SECOND.object_ref]);
  assert.deepEqual(procurementRefs(compact.payload), [SECOND.object_ref]);
});

test("A3 both source routes return the procurement the printed form resolves to", async () => {
  const printed = await served({ q: EMMONS.printed });
  const [resolvedRef] = procurementRefs(printed.payload);
  assert.equal(EMMONS.source_refs.length, 2);
  for (const sourceRef of EMMONS.source_refs) {
    const exact = await served({ object_ref: resolvedRef, source_ref: sourceRef });
    assert.equal(exact.payload.match_mode, "exact_object_ref");
    assert.deepEqual(exact.payload.results.map((result) => result.object_ref), [EMMONS.object_ref], sourceRef);
  }
});

test("A2 partial numbers and malformed segments are not identity evidence", async () => {
  for (const { input, reason } of CASES.rejected_probe) {
    assert.equal(capability.probePrintedContractIdentifier(input), null, `${input}: ${reason}`);
    assert.equal(capability.printedContractDisplayVariant(input), null, `${input}: ${reason}`);
  }
  for (const input of ["CT1-071", "CT1-071-2025880162", "CT1-71-20258801626"]) {
    const { payload } = await served({ q: input });
    assert.equal(payload.query, input);
    assert.equal("printed_identifier" in payload.resolved_term, false, input);
    assert.equal(procurementRefs(payload).includes(EMMONS.object_ref), false, input);
  }
});

test("A2 a well-formed but unadmitted key resolves to no procurement", async () => {
  for (const { printed, compact } of CASES.unadmitted) {
    assert.equal(capability.probePrintedContractIdentifier(printed).key, compact);
    const { payload } = await served({ q: printed });
    assert.equal(payload.resolved_term.printed_identifier.key, compact);
    assert.deepEqual(procurementRefs(payload), []);
  }
});

test("A2 the probe is strict, case-insensitive and tolerant only of pasted hyphen variants", () => {
  for (const input of ["ct1-071-20258801626", "  CT1-071-20258801626 ", "CT1‑071‑20258801626", "CT1–071–20258801626"]) {
    const probe = capability.probePrintedContractIdentifier(input);
    assert.equal(probe.form, "printed", input);
    assert.equal(probe.key, EMMONS.compact, input);
  }
  assert.equal(capability.probePrintedContractIdentifier(EMMONS.compact).form, "compact");
  assert.equal(capability.printedContractDisplayVariant(EMMONS.compact), EMMONS.printed);
});

test("A2 planning numbers and indexed identifiers keep their existing formatting", () => {
  for (const { input, expected } of CASES.planning_formatting) {
    assert.deepEqual(capability.exactIdentifierVariants(input), expected, JSON.stringify(input));
  }
});

test("A3 one implementation behind both entry points, imported in one direction", () => {
  for (const name of ["exactIdentifierVariants", "normalizeSearchIdentifier"]) {
    assert.equal(adapter[name], capability[name], name);
  }
  assert.equal(capability.siteHistoryForParcelIds, undefined, "site history is owned by the facility-history capability");
  assert.deepEqual(adapter.exactIdentifierVariants(["C240123ZMK"]), capability.exactIdentifierVariants(["C240123ZMK"]));
  const capabilitySource = readFileSync(new URL("../capabilities/printed_identifiers.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(capabilitySource, /^\s*import\s/m, "capability imports nothing");
  const adapterSource = readFileSync(new URL("../site/search_identifier_support.mjs", import.meta.url), "utf8");
  const adapterCode = adapterSource.replace(/\/\*[\s\S]*?\*\//g, "").trim();
  assert.match(adapterCode, /^export \{[^}]*\} from "\.\.\/capabilities\/printed_identifiers\.mjs";\nexport \{ siteHistoryForParcelIds \} from "\.\.\/capabilities\/facility_history\.mjs";$/);
  for (const path of ["../worker/src/search.mjs", "../site/procurement_search_producer.mjs"]) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    assert.match(source, /capabilities\/printed_identifiers\.mjs/, path);
    assert.doesNotMatch(source, /CT1\[|CT1\\d|\(\\d\{3\}\)\[-/, `${path} carries no copy of the CT1 pattern`);
  }
});

test("A4 the printed form stays within the same request budget and latency envelope", async () => {
  const runs = 12;
  const timings = { compact: [], printed: [] };
  const trips = { compact: new Set(), printed: new Set() };
  for (let index = 0; index < runs; index += 1) {
    for (const form of ["compact", "printed"]) {
      const started = performance.now();
      const { roundTrips } = await served({ q: EMMONS[form] });
      timings[form].push(performance.now() - started);
      trips[form].add(roundTrips);
    }
  }
  assert.deepEqual([...trips.printed], [...trips.compact], "same D1 statement count");
  const p95 = (values) => values.slice().sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
  const measured = { compact_p95_ms: p95(timings.compact), printed_p95_ms: p95(timings.printed), runs };
  console.log(`printed-identifier p95 ${JSON.stringify(measured)}`);
  assert.ok(measured.printed_p95_ms <= measured.compact_p95_ms * 2 + 50, JSON.stringify(measured));
  const probeStarted = performance.now();
  for (let index = 0; index < 10_000; index += 1) capability.probePrintedContractIdentifier(EMMONS.printed);
  assert.ok((performance.now() - probeStarted) / 10_000 < 0.5, "probe is a sub-millisecond string transform");
});
