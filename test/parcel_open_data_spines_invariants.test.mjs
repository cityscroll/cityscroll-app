import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import edgeWorker from "../site/pages_edge.mjs";
import {
  buildParcelOpenDataSections,
  PARCEL_OPEN_DATA_SECTIONS,
  resolveParcelSpineRecord,
  shardParcelSpineRecords,
} from "../site/parcel_open_data_spines.mjs";
import { sliceSpineRows, SPINE_FETCH_CONFIG } from "../tools/build_parcel_open_data_spines.mjs";
import { isolatedGitEnv } from "../tools/architecture_evidence_shards.mjs";
import { validateInvariantCheckReceipt } from "../tools/validate_invariant_check.mjs";

// Synthetic fixtures only. Nothing here reads a publisher or a materialized shard.

const SHARD_SCHEMA = "cityscroll.parcel_spine_shard.v1";
const SHARD_METHOD = "exact_bbl_v1";
const FIXTURE_DAY = "2026-12-01T00:00:00.000Z";
const SOURCE_REL = "site/parcel_open_data_spines.mjs";
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

const BOROUGHS = Object.freeze([1, 2, 3, 4, 5]);
const BLOCKS = Object.freeze([1, 73, 999, 1000, 3031, 99999]);
const LOTS = Object.freeze([1, 8, 15, 9999]);
const PREDICATES = Object.freeze(["schema", "method", "shard", "key", "recordBbl", "parcelRef"]);
const SLICE_STATES = Object.freeze(["absent", "not_joined", "not_joined_zero", "joined_empty", "joined_nonempty"]);
const RECEIPT_STATES = Object.freeze(["absent", "not_joined", "joined"]);
const SECTION_SPEC = Object.freeze([
  Object.freeze({ id: "pluto", sources: Object.freeze(["pluto"]) }),
  Object.freeze({ id: "dob_permits", sources: Object.freeze(["dob_now_permits", "dob_bis_permits"]) }),
  Object.freeze({ id: "dob_violations", sources: Object.freeze(["dob_violations"]) }),
  Object.freeze({ id: "hpd", sources: Object.freeze(["hpd_registrations", "hpd_violations"]) }),
  Object.freeze({ id: "acris", sources: Object.freeze(["acris_legals", "acris_master"]) }),
  Object.freeze({ id: "bsa", sources: Object.freeze(["bsa_applications"]) }),
]);

const TRUTH_TABLE_CASES = BOROUGHS.length * BLOCKS.length * LOTS.length * (2 ** PREDICATES.length);
const NORMALIZATION_ACCEPTED_CASES = BOROUGHS.length * BLOCKS.length * LOTS.length * 3;
const NORMALIZATION_REJECTED_CASES = BOROUGHS.length * BLOCKS.length * LOTS.length * 3;
const OUTSIDE_PARTS_DOMAIN_CASES = 2;
const SHARED_MALFORMED = Object.freeze([
  null,
  undefined,
  "",
  "100073000",
  "10007300080",
  "0000730008",
  "9000730008",
  "West 125th Street",
  "1000730008 nearby",
  "1000 730008",
]);
const SECTION_CASES = SECTION_SPEC.reduce(
  (sum, section) => sum + (SLICE_STATES.length ** section.sources.length) * (RECEIPT_STATES.length ** section.sources.length),
  0,
);

const PARCEL_REF_GUARD = "if (!record || record.bbl !== normalized || record.parcel_ref !== `bbl:${normalized}`) return null;";
const UNJOINED_TOTAL = "row_count: unavailable || !joined.length ? null : total,";

function canonicalBbl(borough, block, lot) {
  return `${borough}${String(block).padStart(5, "0")}${String(lot).padStart(4, "0")}`;
}

function domainBbls() {
  const bbls = [];
  for (const borough of BOROUGHS) {
    for (const block of BLOCKS) {
      for (const lot of LOTS) bbls.push(canonicalBbl(borough, block, lot));
    }
  }
  return bbls;
}

function neighborOf(bbl) {
  const lot = Number(bbl.slice(6));
  const next = lot === 9999 ? 9998 : lot + 1;
  return `${bbl.slice(0, 6)}${String(next).padStart(4, "0")}`;
}

function otherBoroughOf(bbl) {
  const other = bbl[0] === "5" ? "1" : String(Number(bbl[0]) + 1);
  return `${other}${bbl.slice(1)}`;
}

/** Documented spine normalization: one trailing `.0+` suffix, then a borough 1-5 ten-digit BBL. */
function documentedBbl(value) {
  const text = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40)
    .replace(/\.0+$/, "");
  return /^[1-5]\d{9}$/.test(text) ? text : null;
}

function flagsFor(mask) {
  const flags = {};
  PREDICATES.forEach((name, index) => {
    flags[name] = (mask & (1 << index)) !== 0;
  });
  return flags;
}

function shardFor(bbl, flags) {
  const neighbor = neighborOf(bbl);
  const record = {
    bbl: flags.recordBbl ? bbl : neighbor,
    parcel_ref: flags.parcelRef ? `bbl:${bbl}` : `bbl:${neighbor}`,
    spines: {},
  };
  const key = flags.key ? bbl : neighbor;
  return {
    schema: flags.schema ? SHARD_SCHEMA : "other",
    method: flags.method ? SHARD_METHOD : "address_similarity",
    shard: flags.shard ? bbl.slice(0, 3) : otherBoroughOf(bbl).slice(0, 3),
    records: { [key]: record },
  };
}

function expectResolve(shard, request, expectedBbl) {
  const actual = resolveParcelSpineRecord(shard, request);
  if (expectedBbl) {
    assert.equal(actual, shard.records[expectedBbl]);
    assert.equal(actual.bbl, expectedBbl);
    assert.equal(actual.parcel_ref, `bbl:${expectedBbl}`);
    return;
  }
  assert.equal(actual, null);
}

function tuples(values, width) {
  let rows = [[]];
  for (let index = 0; index < width; index += 1) {
    rows = rows.flatMap((prefix) => values.map((value) => prefix.concat(value)));
  }
  return rows;
}

function sliceValue(state) {
  if (state === "absent") return undefined;
  if (state === "not_joined") return { status: "not_joined", row_count: null, rows: [] };
  if (state === "not_joined_zero") {
    return {
      status: "not_joined",
      row_count: 0,
      rows: [{ id: "hidden", label: "Hidden row", date: "2026-01-01" }],
    };
  }
  if (state === "joined_empty") return { status: "not_observed", row_count: 0, rows: [] };
  if (state === "joined_nonempty") {
    return {
      status: "observed",
      row_count: 1,
      rows: [{ id: "row-1", label: "Fixture row", date: "2026-06-01" }],
    };
  }
  throw new Error(`unknown slice state ${state}`);
}

function receiptValue(state) {
  if (state === "absent") return undefined;
  if (state === "not_joined") return { status: "not_joined", observed_at: null, eligible: null, linked: null };
  if (state === "joined") return { status: "joined", observed_at: FIXTURE_DAY, eligible: 10, linked: 4 };
  throw new Error(`unknown receipt state ${state}`);
}

function expectedSection(sliceStates, receiptStates, sources) {
  const joined = [];
  sources.forEach((sourceId, index) => {
    const state = sliceStates[index];
    if (state !== "joined_empty" && state !== "joined_nonempty") return;
    joined.push(state === "joined_empty"
      ? { rowCount: 0, items: [] }
      : { rowCount: 1, items: [{ id: `${sourceId}:row-1`, date: "2026-06-01" }] });
  });
  const items = joined.flatMap((entry) => entry.items)
    .sort((left, right) => String(right.date || "").localeCompare(String(left.date || "")) || left.id.localeCompare(right.id));
  const provenance = sources.map((sourceId, index) => {
    const state = receiptStates[index];
    if (state === "joined") return { status: "joined", eligible: 10, linked: 4, observed_at: FIXTURE_DAY };
    return { status: "not_joined", eligible: null, linked: null, observed_at: null };
  });
  const first = provenance[0];
  const rowCount = joined.length ? joined.reduce((sum, entry) => sum + entry.rowCount, 0) : null;
  return {
    status: joined.length ? (items.length ? "observed" : "not_observed") : "not_joined",
    row_count: rowCount,
    truncated: joined.length ? rowCount > items.length : false,
    itemIds: items.map((item) => item.id),
    note: joined.length ? null : "This source is not joined to parcels in the current materialization.",
    provenance,
    coverage: {
      eligible: first.eligible,
      linked: first.linked,
      rate: first.eligible ? Number((first.linked / first.eligible).toFixed(4)) : null,
      vintage: provenance.map((entry) => entry.observed_at).filter(Boolean).sort().at(-1) || null,
      gaps: "Only exact ten-digit BBL matches are listed; the most recent rows are shown and the publisher holds the full record.",
    },
  };
}

function parcelRefProbe(mod) {
  const bbl = "1000730008";
  const shard = {
    schema: SHARD_SCHEMA,
    method: SHARD_METHOD,
    shard: "100",
    records: { [bbl]: { bbl, parcel_ref: "bbl:1000730009", spines: {} } },
  };
  assert.equal(mod.resolveParcelSpineRecord(shard, bbl), null);
  assert.equal(mod.resolveParcelSpineRecord(shard, "1000730008.0"), null);
}

function unjoinedProbe(mod) {
  const zero = { status: "not_joined", row_count: 0, rows: [{ id: "hidden", label: "Hidden row", date: "2026-01-01" }] };
  const sections = mod.buildParcelOpenDataSections({
    bbl: "1000730008",
    spines: {
      pluto: zero,
      dob_now_permits: zero,
      dob_bis_permits: zero,
      dob_violations: zero,
      hpd_registrations: zero,
      hpd_violations: zero,
      acris_legals: zero,
      acris_master: zero,
      bsa_applications: zero,
    },
  }, null);
  for (const section of Object.values(sections)) {
    assert.equal(section.status, "not_joined");
    assert.equal(section.row_count, null);
    assert.equal(section.items.length, 0);
  }
}

function runProbe(probe, mod) {
  try {
    probe(mod);
    return { outcome: "passed", exitCode: 0, message: "" };
  } catch (error) {
    if (error?.name === "AssertionError") return { outcome: "failed", exitCode: 1, message: error.message };
    return { outcome: "harness", exitCode: 2, message: error?.message || String(error) };
  }
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, env: isolatedGitEnv(), encoding: "utf8" });
}

function replaceOnce(source, needle, replacement, label) {
  const count = source.split(needle).length - 1;
  if (count !== 1) throw new Error(`${label} matched ${count} times`);
  return source.replace(needle, replacement);
}

async function loadCopy(sourceText, destination) {
  writeFileSync(destination, sourceText);
  return import(pathToFileURL(destination).href);
}

async function mutationControl({ tag, mutate, probe }) {
  const parent = mkdtempSync(join(tmpdir(), "parcel-spine-mut-"));
  const dir = join(parent, "wt");
  try {
    git(["worktree", "add", "--detach", "--no-checkout", dir, "HEAD"], REPO_ROOT);
    git(["sparse-checkout", "init", "--no-cone"], dir);
    git(["sparse-checkout", "set", SOURCE_REL], dir);
    git(["checkout"], dir);
    const sourcePath = join(dir, SOURCE_REL);
    const original = readFileSync(sourcePath, "utf8");
    const mutated = mutate(original);
    writeFileSync(sourcePath, mutated);
    assert.notEqual(git(["status", "--porcelain"], dir).trim(), "", `${tag} mutation must dirty the disposable worktree`);
    const mutant = await loadCopy(mutated, join(parent, `${tag}-mutant.mjs`));
    const broken = runProbe(probe, mutant);
    assert.equal(broken.outcome, "failed", `${tag} must fail the assertion, not ${broken.outcome}: ${broken.message}`);
    assert.equal(broken.exitCode, 1);

    git(["checkout", "HEAD", "--", SOURCE_REL], dir);
    const restoredText = readFileSync(sourcePath, "utf8");
    assert.equal(restoredText, original);
    const status = git(["status", "--porcelain"], dir);
    assert.equal(status.trim(), "", `${tag} worktree must be clean after restore`);
    const restored = await loadCopy(restoredText, join(parent, `${tag}-restored.mjs`));
    const rerun = runProbe(probe, restored);
    assert.equal(rerun.outcome, "passed", `${tag} restored rerun failed: ${rerun.message}`);
    return { exitCode: broken.exitCode, worktreeClean: true, restoredRerun: "passed" };
  } finally {
    try {
      git(["worktree", "remove", "--force", dir], REPO_ROOT);
    } catch {
      // The directory removal below still drops a worktree that failed before registration.
    }
    rmSync(parent, { recursive: true, force: true });
  }
}

test("exact parcel identity accepts only a complete BBL match", () => {
  const bbls = domainBbls();
  assert.equal(bbls.length, BOROUGHS.length * BLOCKS.length * LOTS.length);
  assert.equal(new Set(bbls).size, bbls.length);
  let cases = 0;
  let accepted = 0;
  let singleFailures = 0;
  let multiFailures = 0;
  for (const bbl of bbls) {
    const neighbor = neighborOf(bbl);
    const other = otherBoroughOf(bbl);
    assert.equal(neighbor.slice(0, 6), bbl.slice(0, 6), "a neighboring lot stays on the same block");
    assert.notEqual(neighbor, bbl);
    assert.notEqual(other[0], bbl[0]);
    assert.notEqual(other.slice(0, 3), bbl.slice(0, 3));
    for (let mask = 0; mask < 2 ** PREDICATES.length; mask += 1) {
      const flags = flagsFor(mask);
      const passed = PREDICATES.every((name) => flags[name]);
      const failed = PREDICATES.filter((name) => !flags[name]).length;
      expectResolve(shardFor(bbl, flags), bbl, passed ? bbl : null);
      cases += 1;
      if (passed) accepted += 1;
      else if (failed === 1) singleFailures += 1;
      else multiFailures += 1;
    }
  }
  assert.equal(cases, TRUTH_TABLE_CASES);
  assert.equal(accepted, bbls.length);
  assert.equal(singleFailures, bbls.length * PREDICATES.length);
  assert.equal(multiFailures, TRUTH_TABLE_CASES - accepted - singleFailures);
});

test("documented BBL normalization stays accepted and malformed forms stay closed", () => {
  let accepted = 0;
  let rejected = 0;
  for (const bbl of domainBbls()) {
    const shard = shardFor(bbl, flagsFor((2 ** PREDICATES.length) - 1));
    for (const request of [`${bbl}.0`, `${bbl}.00000000`, ` ${bbl} `]) {
      assert.equal(documentedBbl(request), bbl);
      expectResolve(shard, request, bbl);
      accepted += 1;
    }
    for (const request of [`${bbl}.0.0`, `${bbl[0]}-${bbl.slice(1, 6)}-${bbl.slice(6)}`, `6${bbl.slice(1)}`]) {
      assert.equal(documentedBbl(request), null);
      expectResolve(shard, request, null);
      rejected += 1;
    }
  }
  const sample = shardFor("1000730008", flagsFor((2 ** PREDICATES.length) - 1));
  for (const request of SHARED_MALFORMED) {
    assert.equal(documentedBbl(request), null);
    expectResolve(sample, request, null);
  }
  for (const bbl of ["1000000001", "1000010000"]) {
    assert.equal(documentedBbl(bbl), bbl);
    expectResolve(shardFor(bbl, flagsFor((2 ** PREDICATES.length) - 1)), bbl, bbl);
  }
  assert.equal(accepted, NORMALIZATION_ACCEPTED_CASES);
  assert.equal(rejected, NORMALIZATION_REJECTED_CASES);
  assert.equal(SHARED_MALFORMED.length, 10);
  assert.equal(OUTSIDE_PARTS_DOMAIN_CASES, 2);
});

test("section state keeps unjoined slices off the observed-zero count", () => {
  assert.deepEqual(
    PARCEL_OPEN_DATA_SECTIONS.map((section) => ({ id: section.id, sources: [...section.sources] })),
    SECTION_SPEC.map((section) => ({ id: section.id, sources: [...section.sources] })),
  );
  let cases = 0;
  let unjoinedSections = 0;
  let joinedEmptySections = 0;
  let partialSections = 0;
  for (const section of SECTION_SPEC) {
    for (const sliceStates of tuples(SLICE_STATES, section.sources.length)) {
      for (const receiptStates of tuples(RECEIPT_STATES, section.sources.length)) {
        const spines = {};
        const receipts = {};
        section.sources.forEach((sourceId, index) => {
          const slice = sliceValue(sliceStates[index]);
          if (slice !== undefined) spines[sourceId] = slice;
          const receipt = receiptValue(receiptStates[index]);
          if (receipt !== undefined) receipts[sourceId] = receipt;
        });
        const actual = buildParcelOpenDataSections(
          { bbl: "1000730008", parcel_ref: "bbl:1000730008", spines },
          Object.keys(receipts).length ? receipts : null,
        );
        const expected = expectedSection(sliceStates, receiptStates, section.sources);
        const got = actual[section.id];
        assert.equal(got.status, expected.status, section.id);
        assert.equal(got.row_count, expected.row_count, `${section.id} ${sliceStates.join("+")}`);
        assert.equal(got.truncated, expected.truncated);
        assert.deepEqual(got.items.map((item) => item.id), expected.itemIds);
        assert.equal(got.note, expected.note);
        assert.equal(got.provenance.length, section.sources.length);
        got.provenance.forEach((entry, index) => {
          assert.equal(entry.status, expected.provenance[index].status);
          assert.equal(entry.eligible, expected.provenance[index].eligible);
          assert.equal(entry.linked, expected.provenance[index].linked);
          assert.equal(entry.observed_at, expected.provenance[index].observed_at);
        });
        assert.equal(got.coverage.eligible, expected.coverage.eligible);
        assert.equal(got.coverage.linked, expected.coverage.linked);
        assert.equal(got.coverage.rate, expected.coverage.rate);
        assert.equal(got.coverage.vintage, expected.coverage.vintage);
        assert.equal(got.coverage.gaps, expected.coverage.gaps);
        if (expected.status === "not_joined") {
          assert.equal(got.row_count, null);
          unjoinedSections += 1;
        } else if (expected.status === "not_observed" && expected.row_count === 0) {
          joinedEmptySections += 1;
        } else if (sliceStates.some((state) => state === "absent" || state === "not_joined" || state === "not_joined_zero")
          && sliceStates.some((state) => state === "joined_nonempty" || state === "joined_empty")) {
          partialSections += 1;
        }
        for (const other of SECTION_SPEC) {
          if (other.id === section.id) continue;
          assert.equal(actual[other.id].status, "not_joined");
          assert.equal(actual[other.id].row_count, null);
        }
        cases += 1;
      }
    }
  }
  assert.equal(cases, SECTION_CASES);
  assert.ok(unjoinedSections > 0);
  assert.ok(joinedEmptySections > 0);
  assert.ok(partialSections > 0);
});

test("builder and route keep a neighboring lot off the parcel and do not publish an unjoined zero", async () => {
  const exact = "1000730008";
  const neighbor = "1000730009";
  const absent = "1000730010";
  const otherBorough = "3000730008";
  const rows = [
    { boro: "1", block: "00073", lot: "00008", isn_dob_bis_viol: "24174", issue_date: "20240102", violation_category: "FIXTURE VIOLATION", violation_number: "1391F/03" },
    { boro: "1", block: "00073", lot: "00009", isn_dob_bis_viol: "99999", issue_date: "20260101", violation_category: "NEIGHBOR LOT VIOLATION", violation_number: "SHOULD-NOT-ATTACH" },
  ];
  const sliced = sliceSpineRows(SPINE_FETCH_CONFIG.dob_violations, rows, [exact, absent]);
  assert.equal(sliced.has(neighbor), false, "a neighboring lot is not a requested slice");
  assert.equal(sliced.get(exact).status, "observed");
  assert.equal(sliced.get(exact).row_count, 1);
  assert.deepEqual(sliced.get(exact).rows.map((row) => row.id), ["24174"]);
  assert.deepEqual(sliced.get(absent), { status: "not_observed", row_count: 0, rows: [] });

  const unjoinedZero = { status: "not_joined", row_count: 0, rows: [{ id: "hidden", label: "Hidden row", date: "2020-01-01" }] };
  const withSpines = (violations) => ({
    pluto: unjoinedZero,
    dob_now_permits: unjoinedZero,
    dob_bis_permits: unjoinedZero,
    dob_violations: violations,
    hpd_registrations: unjoinedZero,
    hpd_violations: unjoinedZero,
    acris_legals: unjoinedZero,
    acris_master: unjoinedZero,
    bsa_applications: unjoinedZero,
  });
  const exactRecord = {
    bbl: exact,
    parcel_ref: `bbl:${exact}`,
    memberships: ["zap_active"],
    biography: { governance: null, sections: {} },
    spines: withSpines(sliced.get(exact)),
  };
  const absentRecord = {
    bbl: absent,
    parcel_ref: `bbl:${absent}`,
    memberships: [],
    biography: { governance: null, sections: {} },
    spines: withSpines(unjoinedZero),
  };
  const exactSections = buildParcelOpenDataSections(exactRecord, null);
  assert.equal(exactSections.dob_violations.status, "observed");
  assert.equal(exactSections.dob_violations.row_count, 1);
  assert.equal(exactSections.pluto.status, "not_joined");
  assert.equal(exactSections.pluto.row_count, null);
  assert.equal(exactSections.dob_permits.row_count, null);
  const absentSections = buildParcelOpenDataSections(absentRecord, null);
  for (const section of Object.values(absentSections)) {
    assert.equal(section.status, "not_joined");
    assert.equal(section.row_count, null);
  }

  const shard = shardParcelSpineRecords([exactRecord, absentRecord], { generatedAt: FIXTURE_DAY }).get("100");
  const requested = [];
  const env = {
    ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
    DATA_PLANE_FETCH: async (url) => {
      const parsed = new URL(url);
      requested.push({ pathname: parsed.pathname, hostname: parsed.hostname });
      if (parsed.pathname === "/data/parcel-spines/shards/100.json") return Response.json(shard);
      if (parsed.pathname === "/data/parcel-spines/manifest.json") {
        return Response.json({ schema: "cityscroll.parcel_spine_manifest.v1", receipts: {} });
      }
      return new Response(null, { status: 404 });
    },
  };

  const served = await edgeWorker.fetch(new Request(`https://cityscroll.org/parcels/${exact}/`), env);
  assert.equal(served.status, 200);
  const servedHtml = await served.text();
  assert.match(servedHtml, /data-subject-ref="bbl:1000730008"/);
  assert.match(servedHtml, /FIXTURE VIOLATION/);
  assert.doesNotMatch(servedHtml, /NEIGHBOR LOT VIOLATION/);
  assert.doesNotMatch(servedHtml, /of 0 rows/);

  const unjoined = await edgeWorker.fetch(new Request(`https://cityscroll.org/parcels/${absent}/`), env);
  assert.equal(unjoined.status, 200);
  const unjoinedHtml = await unjoined.text();
  assert.match(unjoinedHtml, /data-subject-ref="bbl:1000730010"/);
  assert.doesNotMatch(unjoinedHtml, /FIXTURE VIOLATION|NEIGHBOR LOT VIOLATION|of 0 rows|Hidden row/);

  for (const missed of [neighbor, otherBorough]) {
    const response = await edgeWorker.fetch(new Request(`https://cityscroll.org/parcels/${missed}/`), env);
    assert.equal(response.status, 404, missed);
    assert.doesNotMatch(await response.text(), /FIXTURE VIOLATION|NEIGHBOR LOT VIOLATION/);
  }
  assert.ok(requested.some((entry) => entry.pathname === "/data/parcel-spines/shards/100.json"));
  assert.ok(requested.every((entry) => entry.pathname.startsWith("/data/")));
  assert.ok(!requested.some((entry) => /cityofnewyork|socrata/.test(entry.hostname)));
  const otherShard = requested.filter((entry) => entry.pathname === "/data/parcel-spines/shards/300.json");
  assert.ok(otherShard.length > 0);
  assert.ok(otherShard.every((entry) => entry.pathname.startsWith("/data/parcel-spines/")));
});

test("disposable worktree mutations fail closed and restore clean", async () => {
  const started = performance.now();
  parcelRefProbe({ resolveParcelSpineRecord });
  unjoinedProbe({ buildParcelOpenDataSections });

  const identity = await mutationControl({
    tag: "parcel-ref",
    mutate: (source) => replaceOnce(source, PARCEL_REF_GUARD, "if (!record || record.bbl !== normalized) return null;", "parcel-ref guard"),
    probe: parcelRefProbe,
  });
  const absence = await mutationControl({
    tag: "unjoined-total",
    mutate: (source) => replaceOnce(source, UNJOINED_TOTAL, "row_count: unavailable || !joined.length ? 0 : total,", "unjoined total"),
    probe: unjoinedProbe,
  });

  const head = git(["rev-parse", "HEAD"], REPO_ROOT).trim();
  const identityCases = TRUTH_TABLE_CASES + NORMALIZATION_ACCEPTED_CASES + NORMALIZATION_REJECTED_CASES + SHARED_MALFORMED.length + OUTSIDE_PARTS_DOMAIN_CASES;
  const receipt = {
    schema: "cityscroll.invariant_check.v1",
    run_id: "parcel-exact-bbl-invariants",
    base_sha: head,
    tested_sha: head,
    change_key: "c7269bc40fbb8",
    eligible: true,
    no_rule_reason: null,
    rules: [
      {
        rule_id: "parcel-spine-exact-bbl",
        statement: "A shard record is returned only when schema, method, shard id, dictionary key, record BBL, and parcel ref all name the same normalized ten-digit BBL.",
        source_locator: "site/parcel_open_data_spines.mjs",
        conditions: [
          "Borough digits 1-5 and the declared block and lot set, including same-block neighboring lots and a different borough.",
          "A single trailing .0 suffix and surrounding spaces normalize; a second .0 suffix, a hyphenated key, and any other malformed form do not.",
        ],
        method: "bounded_check",
        method_reason: "The six identity predicates are a finite table evaluated against the real resolver.",
        tool: { name: "node:test", version: process.version },
        coverage: {
          domain: `truth table ${TRUTH_TABLE_CASES}; normalization accepted ${NORMALIZATION_ACCEPTED_CASES}; normalization rejected ${NORMALIZATION_REJECTED_CASES}; shared malformed ${SHARED_MALFORMED.length}; ten-digit forms outside the parts domain ${OUTSIDE_PARTS_DOMAIN_CASES}`,
          enumerated_cases: identityCases,
        },
        status: "passed",
        positive_controls: [{ name: "complete-identity", outcome: "passed", trace: "A complete canonical BBL resolves, including the documented .0 form." }],
        break_controls: [{
          name: "drop-parcel-ref-guard",
          mutation: "Removed the parcel-ref equality check in a disposable sparse worktree.",
          outcome: "failed_as_expected",
          exit_code: identity.exitCode,
          restored_rerun: identity.restoredRerun,
          worktree_clean: identity.worktreeClean,
        }],
        unknowns: [
          "The table covers the declared borough, block, and lot set, not every ten-digit string.",
          "Block 0 and lot 0 are outside the parts-valid set and are still exact ten-digit keys, so this check does not treat them as malformed.",
          "The check does not establish that any unpublished parcel-spine shard is deployed.",
        ],
        test_locator: { path: "test/parcel_open_data_spines_invariants.test.mjs", assertion: "exact parcel identity accepts only a complete BBL match" },
        found_first: [],
        also_covers: [{
          defect_id: "parcel-spine-single-mismatch-examples",
          summary: "The ordinary spine test already rejects one neighboring lot, one wrong shard, and one mismatched parcel ref.",
        }],
      },
      {
        rule_id: "parcel-spine-honest-absence",
        statement: "A section emits a numeric row count only when at least one source slice is joined, and an unjoined or absent slice never becomes an observed zero.",
        source_locator: "site/parcel_open_data_spines.mjs",
        conditions: [
          "Each section source is absent, not joined, not joined with a numeric zero, joined empty, or joined nonempty.",
          "Receipts are absent, not joined, or joined, independently of the slice state.",
        ],
        method: "bounded_check",
        method_reason: "Slice and receipt states per section are finite and are evaluated against the real section builder.",
        tool: { name: "node:test", version: process.version },
        coverage: {
          domain: `section combinations ${SECTION_CASES}; unjoined-zero rows are excluded from items and from the numeric total`,
          enumerated_cases: SECTION_CASES,
        },
        status: "passed",
        positive_controls: [{ name: "joined-empty-versus-unjoined", outcome: "passed", trace: "A joined empty slice has row count 0 and status not_observed; an all-unjoined section has row count null." }],
        break_controls: [{
          name: "unjoined-total-to-zero",
          mutation: "Changed the unjoined section total from null to 0 in a disposable sparse worktree.",
          outcome: "failed_as_expected",
          exit_code: absence.exitCode,
          restored_rerun: absence.restoredRerun,
          worktree_clean: absence.worktreeClean,
        }],
        unknowns: [
          "Omitted empty sections are not repeated in the HTML, so the route control checks that an unjoined lot does not render a numeric zero rather than reading a status attribute.",
          "A receipt with eligible 0 is outside the enumerated receipt states.",
          "The builder control uses fixture rows, not a live publisher response, and does not claim unpublished shards are served.",
        ],
        test_locator: { path: "test/parcel_open_data_spines_invariants.test.mjs", assertion: "section state keeps unjoined slices off the observed-zero count" },
        found_first: [],
        also_covers: [{
          defect_id: "parcel-spine-missing-source-example",
          summary: "The ordinary spine test already checks one not-joined section and one joined empty section.",
        }],
      },
    ],
    timings: { elapsed_ms: Math.max(0, performance.now() - started), exploration_ms: 0, agent_usage: null },
    reviewer: { status: "pending" },
  };
  const validated = validateInvariantCheckReceipt(receipt);
  assert.equal(validated.ok, true, validated.errors.join("; "));
  assert.equal(identityCases, 7680 + 360 + 360 + 10 + 2);
  assert.equal(SECTION_CASES, 720);
});
