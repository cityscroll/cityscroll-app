import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { withTempDirSync } from "../tools/lib/with_temp_dir.mjs";

import {
  assignExactBatch,
  cacheToKeep,
  collectActiveVendorPopulation,
  fiscalYearOverlapsWindow,
  oldestRead,
  populationFromRows,
  queryExactPopulation,
  withoutOldest,
} from "../tools/build_dos_entities_vendor_lookup.mjs";
import { resolveVendorCorporateEntity } from "../site/vendor_document.mjs";

const committed = JSON.parse(readFileSync(
  new URL("../site/data/dos_entities_vendor_lookup.json", import.meta.url),
  "utf8",
));

test("committed DOS lookup covers the active vendor population or R2 conformance stub", () => {
  const coverage = committed.coverage || {};
  const population = coverage.active_vendor_population;
  const considered = coverage.vendor_names_considered;
  const isConformanceStub = coverage.mode === "r2_served_conformance_fixture";
  assert.ok(
    coverage.mode === "from_soda_exact" || isConformanceStub,
    `unexpected mode ${coverage.mode}`,
  );
  assert.equal(committed.link_policy, "candidate_only");
  const minPopulation = isConformanceStub ? 1 : 1000;
  assert.ok(Number.isInteger(population) && population >= minPopulation, `active_vendor_population ${population}`);
  assert.ok(
    Number.isInteger(considered) && considered >= population,
    `vendor_names_considered ${considered} is below active_vendor_population ${population}`,
  );
  for (const match of committed.matches || []) {
    if (match.status === "one_match") {
      assert.equal(match.records?.length, 1, `${match.stem} one_match must have one record`);
      continue;
    }
    assert.equal(
      resolveVendorCorporateEntity(match.stem, committed),
      null,
      `${match.stem} outcome ${match.status} must stay unlinked`,
    );
  }
});

const AS_OF = "2026-12-16";

test("population window keeps a recent contract and an overlapping fiscal year", () => {
  const population = populationFromRows({
    asOfDay: AS_OF,
    registeredRows: [
      { prime_vendor: "KEPT CONTRACT INC", registration_date: "2024-12-16" },
      { prime_vendor: "OLD CONTRACT INC", registration_date: "2024-12-15" },
      { prime_vendor: "UNDATED CONTRACT INC" },
    ],
    paymentRows: [
      { payee_name: "FY2026 PAYEE INC", fiscal_year: 2026 },
      { payee_name: "FY2025 PAYEE INC", fiscal_year: 2025 },
      { payee_name: "FY2024 PAYEE INC", fiscal_year: 2024 },
      { payee_name: "UNDATED PAYEE INC" },
    ],
  });
  assert.equal(population.available, true);
  assert.equal(population.windowStart, "2024-12-16");
  assert.equal(population.asOfDay, AS_OF);
  assert.deepEqual(population.names, [
    "FY2025 PAYEE INC",
    "FY2026 PAYEE INC",
    "KEPT CONTRACT INC",
  ]);
  assert.equal(population.registered_contracts_undated, 1);
  assert.equal(population.checkbook_payments_undated, 1);
  assert.equal(fiscalYearOverlapsWindow(2024, "2024-12-16", AS_OF), false);
  assert.equal(populationFromRows({ asOfDay: "" }).available, false);
});

test("missing population inputs are not a zero population", () => {
  withTempDirSync("dos-pop-", (root) => {
    const population = collectActiveVendorPopulation({ root });
    assert.equal(population.available, false);
    assert.equal(population.reason, "population_inputs_absent");
    assert.equal(population.names, undefined);
  });
});

function row(dosId, name) {
  return { dos_id: String(dosId), current_entity_name: name, entity_type: "DOMESTIC BUSINESS CORPORATION" };
}

function clock() {
  let t = 1_700_000_000_000;
  return {
    now: () => t,
    waitFn: async (ms) => { t += ms; },
    collected_at: "2026-12-16T00:00:00.000Z",
  };
}

test("exact batch links two corporations, leaves a miss and a collision unlinked, and keeps a cached match when the source fails", async () => {
  const names = [
    "CHINATOWN MANPOWER PROJECT, INC.",
    "ACME WIDGETS INC",
    "JRCRUZ CORP",
    "C GLOBAL CONSULTING",
    "NORTH STAR INC",
    "NORTH STAR LLC",
    "SHARED NAME INC",
    "SHARED NAME LLC",
    "KEPT VENDOR INC",
  ];
  const population = {
    available: true,
    asOfDay: AS_OF,
    windowStart: "2024-12-16",
    names,
    registered_contracts: 4,
    checkbook_payments: 3,
    registered_contracts_undated: 0,
    checkbook_payments_undated: 0,
  };
  const ticks = clock();
  const seen = [];
  const built = await queryExactPopulation({
    population,
    fetchImpl: async (url) => {
      seen.push(url);
      return {
        ok: true,
        async json() {
          return [
            row(268736, "CHINATOWN MANPOWER PROJECT, INC."),
            row(111, "ACME WIDGETS INC"),
            row(201, "C GLOBAL CONSULTING"),
            row(202, "C GLOBAL CONSULTING"),
            row(301, "NORTH STAR INC"),
            row(302, "NORTH STAR LLC"),
            row(401, "SHARED NAME INC"),
          ];
        },
      };
    },
    now: ticks.now,
    waitFn: ticks.waitFn,
    collected_at: ticks.collected_at,
  });
  assert.equal(seen.length, 1);
  assert.equal(built.doc.coverage.outcomes.one_match, 5);
  assert.equal(built.doc.coverage.outcomes.several_matches, 1);
  assert.equal(built.doc.coverage.outcomes.no_match, 3);
  const chinatown = resolveVendorCorporateEntity("CHINATOWN MANPOWER PROJECT", built.doc);
  const acme = resolveVendorCorporateEntity("ACME WIDGETS", built.doc);
  assert.equal(chinatown?.dos_id, "268736");
  assert.equal(acme?.dos_id, "111");
  assert.equal(resolveVendorCorporateEntity("JRCRUZ", built.doc), null);
  assert.equal(resolveVendorCorporateEntity("C GLOBAL CONSULTING", built.doc), null);
  assert.equal(resolveVendorCorporateEntity("NORTH STAR", built.doc), null);
  assert.equal(resolveVendorCorporateEntity("SHARED NAME", built.doc), null);
  assert.equal(built.doc.link_policy, "candidate_only");
  assert.equal(built.doc.matches.every((match) => match.status === "one_match" && match.records.length === 1), true);

  const failed = await queryExactPopulation({
    population: {
      ...population,
      names: ["KEPT VENDOR INC", "NEW VENDOR INC"],
    },
    previousCache: [{
      name: "KEPT VENDOR INC",
      outcome: "one_match",
      queried_at: "2026-12-01T00:00:00.000Z",
      record: {
        register: "ny_dos_entities",
        register_record_id: "999",
        name: "KEPT VENDOR INC",
        entity_type: "DOMESTIC BUSINESS CORPORATION",
        status: "ACTIVE",
        source_url: "https://data.ny.gov/d/n9v6-gdp6",
        published: { jurisdiction: "New York" },
      },
    }],
    fetchImpl: async () => {
      throw new Error("network down");
    },
    now: ticks.now,
    waitFn: ticks.waitFn,
    collected_at: ticks.collected_at,
  });
  assert.equal(failed.doc.coverage.outcomes.one_match, 1);
  assert.equal(failed.doc.coverage.outcomes.source_unavailable, 1);
  assert.equal(resolveVendorCorporateEntity("KEPT VENDOR", failed.doc)?.dos_id, "999");
  assert.equal(resolveVendorCorporateEntity("NEW VENDOR", failed.doc), null);
  assert.equal(failed.doc.coverage.vendor_names_considered, 1);
  assert.equal(failed.doc.coverage.active_vendor_population, 2);
});

test("names read longest ago are read again, and the file is dated by the oldest it still holds", () => {
  const at = (key, queried_at) => ({ key, outcome: "no_match", queried_at });
  const held = [
    at("a", "2026-12-16T10:24:59.689Z"), at("b", "2026-12-20T00:00:00.000Z"),
    at("c", "2026-12-18T00:00:00.000Z"), at("d", "2026-12-16T10:24:59.689Z"),
    at("d", "2026-12-29T12:00:00.000Z"),
  ];
  const now = "2026-12-30T00:00:00.000Z";
  const keys = (count) => withoutOldest(held, { count, now }).map(({ key }) => key);
  assert.deepEqual(keys(2), ["b", "d"]);
  // A name read earlier the same day is not read twice.
  assert.deepEqual(keys(9), ["d"]);
  assert.equal(oldestRead([["a", "no_match", "2026-12-29T12:00:00.000Z"], ["b", "no_match", "2026-12-20T00:00:00.000Z"]]), "2026-12-20T00:00:00.000Z");
});

const READ_AT = "2026-12-16T10:24:59.689Z";
const OLD_STAMP = "2026-12-16T11:02:40.364Z";
const THREE = ["FIRST VENDOR INC", "SECOND VENDOR INC", "THIRD VENDOR INC"];

/** A file in the earlier form: names read at 10:24:59, dated 11:02:40 when the collection finished. */
async function earlierFile(names = THREE) {
  const population = populationFromRows({
    asOfDay: AS_OF,
    registeredRows: names.map((prime_vendor) => ({ prime_vendor, registration_date: AS_OF })),
  });
  const first = await queryExactPopulation({
    population, ...clock(), collected_at: READ_AT,
    fetchImpl: async () => ({ ok: true, json: async () => [] }),
  });
  return { population, previous: { ...first.doc, collected_at: OLD_STAMP } };
}

const held = (previous) => previous.exact_name_outcomes.map(([key, outcome, queried_at]) => ({ key, outcome, queried_at }));

test("a run never dates the file earlier than the file it replaces", async () => {
  const { population, previous } = await earlierFile();
  const now = "2026-12-30T12:46:52.075Z";
  // Re-reading only the name read longest ago left the others at 10:24:59,
  // so the new file was dated 38 minutes before the one it replaced.
  const next = await queryExactPopulation({
    population, ...clock(), collected_at: now,
    previousCache: withoutOldest(held(previous), { count: 1, now, before: previous.collected_at }),
    fetchImpl: async () => ({ ok: true, json: async () => [] }),
  });
  assert.equal(next.doc.coverage.vendor_names_pending, 0);
  const dated = oldestRead(next.doc.exact_name_outcomes);
  assert.ok(dated >= previous.collected_at, `dated ${dated}, before the replaced file's ${previous.collected_at}`);
});

test("names read before the replaced file's date are read again, across runs when one run cannot reach them all", async () => {
  const { population, previous } = await earlierFile();
  const firstAt = "2026-12-30T12:46:52.075Z";
  const first = await queryExactPopulation({
    population, ...clock(), collected_at: firstAt, batchNames: 1,
    previousCache: cacheToKeep({ previous, checkpoint: [], now: firstAt }),
    fetchImpl: async () => ({ ok: true, json: async () => [] }),
  });
  // Not finished: the builder writes nothing and the last verified file stays.
  assert.equal(first.doc.coverage.vendor_names_pending, 2);
  const secondAt = "2026-12-31T00:46:52.075Z";
  const asked = [];
  const second = await queryExactPopulation({
    population, ...clock(), collected_at: secondAt,
    previousCache: cacheToKeep({ previous, checkpoint: first.cache, now: secondAt }),
    fetchImpl: async (url) => {
      asked.push(new URL(url).searchParams.get("$where"));
      return { ok: true, json: async () => [] };
    },
  });
  assert.equal(second.doc.coverage.vendor_names_pending, 0);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].includes("FIRST VENDOR INC"), false);
  assert.equal(oldestRead(second.doc.exact_name_outcomes), firstAt);
});

test("a file already dated by its oldest read gives no extra names to read", async () => {
  const { previous } = await earlierFile();
  const dated = { ...previous, collected_at: READ_AT };
  const now = "2026-12-30T12:46:52.075Z";
  assert.equal(cacheToKeep({ previous: dated, checkpoint: [], now, count: 0 }).length, 3);
});

function answers(...responses) {
  const asked = [];
  return {
    asked,
    fetchImpl: async (url) => {
      asked.push(url);
      const next = responses.length > 1 ? responses.shift() : responses[0];
      return typeof next === "function" ? next() : next;
    },
  };
}

const refusedWith = (status, headers = {}) => ({ ok: false, status, headers: new Headers(headers), json: async () => [] });
const empty = { ok: true, status: 200, headers: new Headers(), json: async () => [] };

async function manyNames(count) {
  const names = Array.from({ length: count }, (_, i) => `VENDOR NUMBER ${i + 1} INC`);
  return populationFromRows({
    asOfDay: AS_OF,
    registeredRows: names.map((prime_vendor) => ({ prime_vendor, registration_date: AS_OF })),
  });
}

test("a 429 with Retry-After waits that long before asking again", async () => {
  const population = await manyNames(3);
  const ticks = clock();
  const waits = [];
  const source = answers(refusedWith(429, { "retry-after": "7" }), empty);
  const built = await queryExactPopulation({
    population, now: ticks.now, collected_at: ticks.collected_at, fetchImpl: source.fetchImpl,
    waitFn: async (ms) => { waits.push(ms); await ticks.waitFn(ms); },
  });
  assert.equal(source.asked.length, 2);
  assert.ok(waits.some((ms) => ms >= 7_000), `waits ${waits}`);
  assert.equal(built.doc.coverage.vendor_names_pending, 0);
  assert.equal(built.stopped, null);
});

test("a wall stops the run at once and leaves the rest unread", async () => {
  for (const status of [401, 403, 451]) {
    const population = await manyNames(25);
    const source = answers(refusedWith(status), empty);
    const built = await queryExactPopulation({ population, ...clock(), fetchImpl: source.fetchImpl });
    assert.equal(source.asked.length, 1, `status ${status}`);
    assert.equal(built.stopped, `http_${status}`);
    assert.equal(built.doc.coverage.vendor_names_pending, 25);
  }
});

test("a Retry-After longer than the run will sit through, or a rate limit that does not clear, stops the run", async () => {
  const population = await manyNames(25);
  const long = answers(refusedWith(429, { "retry-after": "3600" }), empty);
  const waited = await queryExactPopulation({ population, ...clock(), fetchImpl: long.fetchImpl });
  assert.equal(long.asked.length, 1);
  assert.equal(waited.stopped, "retry_after_3600s");
  const limited = answers(refusedWith(429));
  const again = await queryExactPopulation({ population, ...clock(), fetchImpl: limited.fetchImpl });
  assert.equal(limited.asked.length, 3);
  assert.equal(again.stopped, "http_429");
  assert.equal(again.doc.coverage.vendor_names_pending, 25);
});

test("a bounded pass resumes from its terminal cache without re-querying completed names", async () => {
  const population = populationFromRows({
    asOfDay: AS_OF,
    registeredRows: ["FIRST VENDOR INC", "SECOND VENDOR INC"].map((prime_vendor) =>
      ({ prime_vendor, registration_date: AS_OF })),
  });
  const first = await queryExactPopulation({
    population, batchNames: 1, ...clock(),
    fetchImpl: async () => ({ ok: true, json: async () => [row(101, "FIRST VENDOR INC")] }),
  });
  assert.equal(first.doc.coverage.vendor_names_pending, 1);
  const second = await queryExactPopulation({
    population, previousCache: first.cache, ...clock(),
    fetchImpl: async (url) => {
      const filter = new URL(url).searchParams.get("$where");
      assert.match(filter, /SECOND VENDOR INC/);
      assert.doesNotMatch(filter, /FIRST VENDOR INC/);
      return { ok: true, json: async () => [] };
    },
  });
  assert.equal(second.requests, 1);
  assert.equal(second.doc.coverage.vendor_names_considered, 2);
  assert.equal(second.doc.coverage.outcomes.no_match, 1);
  assert.equal(resolveVendorCorporateEntity("FIRST VENDOR", second.doc)?.dos_id, "101");
});

test("a punctuation-only candidate does not count as an exact match", () => {
  const hits = assignExactBatch(
    ["FOO INC", "FOO, INC"],
    [row(1, "FOO INC.")],
  );
  assert.equal(hits.size, 0);
});
