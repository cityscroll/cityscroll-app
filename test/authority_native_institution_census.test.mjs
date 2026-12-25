import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  DOE_CENSUS_PATH, replayDoeCensus,
} from "../ops/first-class-refresh/rebuild-institution-census.mjs";
import { buildSharedProcurementReadModelShardArtifacts } from "../site/procurement_read_model_shards.mjs";
import { buildProcurementArtifacts } from "../tools/build_shared_procurement_read_model.mjs";
import { checkReviewedCensus } from "../tools/check_institution_source_census.mjs";
import { SPINE_SOURCE_PATH, sha256Bytes } from "../tools/lib/procurement_index_coherence.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";
import {
  CHECKBOOK_CENSUS_CAPTURE, CHECKBOOK_CONTRACTS_ENDPOINT, DOE_CENSUS_RECEIPT,
  censusPageEvidence, createCheckbookCensusAcquisition, verifyCheckbookCensusAcquisition,
} from "../warehouse/lib/checkbook_census_acquisition.mjs";
import { selectCheckbookContractsForGraph } from "../warehouse/lib/checkbook_contracts.mjs";
import { PROCUREMENT_GROUP_VIEW_SCHEMA } from "../site/procurement_release_reader.mjs";
import { promoteReleaseGroup, stageReleaseGroup } from "../tools/lib/data_release_group.mjs";
import { createLocalObjectStore } from "../tools/publish_data_release.mjs";
import { channelKeyFor, groupKeyFor } from "../worker/src/lib/data_plane_manifest.mjs";

const census = JSON.parse(readFileSync(new URL(`../${DOE_CENSUS_PATH}`, import.meta.url)));
const baselinePull = "2026-12-14T18:00:00.000Z";
const candidatePull = "2026-12-16T18:00:00.000Z";
const producer = "a".repeat(40);
const checkbook = "checkbook_contracts";
const protectedPair = "city_record+passport_public_contracts";
const protectedPassport = "passport_public_contracts";
const agency = "Department of Education";
const beforeGroup = "20261214T180000Z-aaaaaaaaaaaa";
const beforeRelease = "20261214T180000Z-bbbbbbbbbbbb";
const json = (value) => Buffer.from(JSON.stringify(value));

test("the one-time DOE re-baseline keeps the reviewed inventory and its evidence", () => {
  checkReviewedCensus(census);
  const section = census.doe_missing_record_census;
  const review = section.re_review;
  const evidence = readFileSync(new URL(`../${review.evidence_artifact}`, import.meta.url), "utf8");
  const [header, ...movements] = evidence.trimEnd().split("\n");
  assert.equal(header, "contract_id,direction,cause_class,award_day,registration_date");
  const ids = new Set();
  const removed = [];
  const added = [];
  const causes = { window_expiry: 0, window_entry: 0, registered_feed_entry: 0 };
  for (const movement of movements) {
    const [id, direction, cause] = movement.split(",");
    assert.ok(!ids.has(id), id);
    assert.ok(Object.hasOwn(causes, cause), cause);
    assert.equal(direction, cause === "window_expiry" ? "removed" : "added", id);
    ids.add(id);
    causes[cause] += 1;
    (direction === "added" ? added : removed).push(id);
  }
  assert.deepEqual(causes, { window_expiry: 97, window_entry: 40, registered_feed_entry: 17 });
  assert.deepEqual(added.sort(), review.added_contract_ids);
  assert.deepEqual(removed.sort(), review.removed_contract_ids);
  assert.equal(section.doe_canonical_rows, 4623);
  assert.equal(section.doe_canonical_rows, review.previous_doe_canonical_rows + added.length - removed.length);
  assert.equal(section.superseded_human_review.status, "superseded");
  // Seal the reviewed inventory even on a checkout hydrated from a later
  // release. The same filenames serve successive procurement vintages.
  const snapshot = section.superseded_human_review.snapshot;
  assert.equal(sha256Bytes(Buffer.from(JSON.stringify(snapshot))),
    "9e4f462fb5ba09604127fd4ae3892a40ac9b523e6277347565bee9036802e7a3");
  for (const { path, sha256 } of Object.values(snapshot.artifacts)) {
    const artifact = new URL(`../${path}`, import.meta.url);
    if (!existsSync(artifact)) continue;
    const bytes = readFileSync(artifact);
    const vintage = JSON.parse(bytes).generated_at;
    assert.ok(Date.parse(vintage) >= Date.parse(snapshot.generated_at), path);
    if (Date.parse(vintage) === Date.parse(snapshot.generated_at)) assert.equal(sha256Bytes(bytes), sha256, path);
  }
});

function raw(id, start, registered = "2025-11-01") {
  return {
    id, start, registered, sourceFiscalYears: ["2027"], agency, vendor: `Vendor ${id}`,
    vendorRecordType: "Prime Vendor", status: "registered", current: 1000,
  };
}

// Page evidence is taken from the publisher's raw XML, so the fixture renders it.
const transactionXml = ({ id, vendorRecordType }) =>
  `<transaction><prime_contract_id>${id}</prime_contract_id><vendor_record_type>${vendorRecordType}</vendor_record_type></transaction>`;

function acquisition(rows, pulledAt) {
  const pages = [];
  for (let i = 0; i < rows.length; i += 2) {
    pages.push(censusPageEvidence({
      fiscal_year: 2027, offset: i + 1, record_count: rows.length,
      sha256: "9".repeat(64), xml: rows.slice(i, i + 2).map(transactionXml).join(""),
    }));
  }
  return createCheckbookCensusAcquisition({
    source: {
      endpoint: "https://www.checkbooknyc.com/api",
      type_of_data: "Contracts", status: "registered", category: "expense", fiscal_years: [2027],
      started_at: pulledAt, pulled_at: pulledAt, verified_at: pulledAt,
    },
    pageSize: 2, pages, verificationPages: structuredClone(pages), rawRows: rows,
  });
}

const expiring = raw("EXPIRING", "2025-12-15");
const entering = raw("ENTERING", "2026-12-15");
const newContract = raw("NEW", "2026-04-01", "2026-12-15");
const retained = raw("RETAINED", "2026-01-01");
const fixtureBefore = [expiring, entering, retained];
const fixtureAfter = [...fixtureBefore, newContract];

function served(id, sources = [checkbook]) {
  return {
    agency_name: agency, contract_id: id, source_systems: sources,
    checkbook_source_contract_id: id, checkbook_source_observations: 1,
  };
}

function comparison(afterRows = fixtureAfter) {
  const protectedRows = [served("PAIR", ["city_record", "passport_public_contracts"]), served("PASSPORT", ["passport_public_contracts"])];
  return {
    reviewed: { doe_source_combinations: { [protectedPair]: 1, [protectedPassport]: 1, [checkbook]: 2 } },
    before: {
      rows: [...protectedRows, served("EXPIRING"), served("RETAINED")],
      modelTime: baselinePull, acquisition: verifyCheckbookCensusAcquisition(acquisition(fixtureBefore, baselinePull)),
    },
    after: {
      rows: [...protectedRows, served("ENTERING"), served("NEW"), served("RETAINED")],
      modelTime: candidatePull, acquisition: verifyCheckbookCensusAcquisition(acquisition(afterRows, candidatePull)),
    },
    receipt: {},
  };
}

test("replays a lower-cutoff expiry, an upper-cutoff entry and an exact new registration", () => {
  const input = comparison();
  replayDoeCensus(input);
  const { movements } = input.receipt;
  assert.deepEqual(movements.map((item) => [item.contract_id, item.direction, item.cause]), [
    ["ENTERING", "added", "window_crossing"],
    ["NEW", "added", "new_registration"],
    ["EXPIRING", "removed", "window_crossing"],
  ]);
  assert.deepEqual(movements[0].before.award_date, { field: "start_date", value: "2026-12-15", day: "2026-12-15" });
  assert.deepEqual(movements[0].before.amount, { value: 1000, min_exclusive: 0, max_exclusive: 10000000000, passes: true });
  assert.deepEqual(movements[0].before.window_utc, { lower_inclusive: "2025-12-14", upper_inclusive: "2026-12-14" });
  assert.deepEqual(movements[0].after.window_utc, { lower_inclusive: "2025-12-16", upper_inclusive: "2026-12-16" });
  assert.deepEqual([movements[0].before.eligible, movements[0].after.eligible], [false, true]);
  assert.deepEqual([movements[2].before.eligible, movements[2].after.eligible], [true, false]);
  assert.equal(movements[1].before.exact_id_in_registered_acquisition, false);
  assert.equal(movements[1].registration_date, "2026-12-15");
});

test("an unexplained ID blocks even when all candidate source counts are unchanged", () => {
  const input = comparison([expiring, entering, retained, raw("UNEXPLAINED", "2025-12-01", "2026-12-15")]);
  input.after.rows[3] = served("UNEXPLAINED");
  assert.throws(() => replayDoeCensus(input), /Unexplained DOE Checkbook-only added contract UNEXPLAINED/);
});

test("a same-count ID substitution in either protected group blocks", () => {
  for (const [index, sources] of [[0, ["city_record", "passport_public_contracts"]], [1, ["passport_public_contracts"]]]) {
    const input = comparison();
    input.after.rows[index] = served("REPLACEMENT", sources);
    assert.throws(() => replayDoeCensus(input), /Protected DOE contract ID set changed/);
  }
});

test("a partial page set or equal-count replacement of a source key blocks", () => {
  const missing = acquisition(fixtureAfter, candidatePull);
  missing.pages.pop();
  assert.throws(() => verifyCheckbookCensusAcquisition(missing), /Partial or unstable Checkbook page coverage.*offset 3/);

  const unstable = acquisition(fixtureAfter, candidatePull);
  unstable.verification_pages[0].keys[0] = JSON.stringify(["REPLACED", "prime vendor", null]);
  assert.throws(() => verifyCheckbookCensusAcquisition(unstable), /Unstable Checkbook source key coverage/);
});

test("a candidate row registered before the baseline pull does not prove later registration", () => {
  const input = comparison([expiring, entering, retained, { ...newContract, registered: "2026-12-13" }]);
  assert.throws(() => replayDoeCensus(input), /Registration date does not prove a later Checkbook registration for NEW/);
  const future = comparison([expiring, entering, retained, { ...newContract, registered: "2026-12-16T19:00:00Z" }]);
  assert.throws(() => replayDoeCensus(future), /Registration date does not prove a later Checkbook registration for NEW/);
});

test("ambiguous joins, status changes and identity corrections require review", () => {
  const ambiguous = comparison();
  ambiguous.after.rows[2] = { ...served("ENTERING"), checkbook_source_observations: 2 };
  assert.throws(() => replayDoeCensus(ambiguous), /Ambiguous exact Checkbook observation join/);

  const corrected = comparison([{ ...expiring, vendor: "Changed vendor" }, entering, retained, newContract]);
  assert.throws(() => replayDoeCensus(corrected), /Checkbook identity or agency correction/);

  const changed = comparison();
  changed.after.acquisition.rows.get("ENTERING").status = "pending";
  assert.throws(() => replayDoeCensus(changed), /registered status for ENTERING/);
});

function modelFixture(rows, vintage, { releaseId, capture = false } = {}) {
  const proof = acquisition(rows, vintage);
  const { verification_pages, ...captured } = proof;
  const proofBytes = json(capture ? { ...captured, schema: CHECKBOOK_CENSUS_CAPTURE } : proof);
  const proofSha = sha256Bytes(proofBytes);
  const selection = selectCheckbookContractsForGraph(proof.rows, [], [], { now: vintage });
  const spine = {
    generated_at: vintage,
    sources: { [checkbook]: {
      population_backed: true, pulled_at: vintage,
      [capture ? "census_capture_sha256" : "census_acquisition_sha256"]: proofSha,
      population: { sha256: proof.normalized_sha256 },
    } },
    rows: { checkbook_contracts: selection.rows },
  };
  const { model } = buildProcurementArtifacts(spine, { rows: [] }, { mtaSources: { rows: [] } });
  const { manifest, shards } = buildSharedProcurementReadModelShardArtifacts(model);
  const manifestBytes = json(manifest);
  const files = new Map([
    ["shared_procurement_read_model.json", manifestBytes],
    ...shards.map((shard, i) => [manifest.shards[i].path, Buffer.from(`${JSON.stringify(shard, null, 2)}\n`)]),
  ]);
  const member = {
    dataset_id: "shared-procurement-read-model", release_id: releaseId,
    observed_at: vintage, manifest_sha256: sha256Bytes(json([...files.keys()])),
    files: [...files].map(([path, bytes]) => ({ path, sha256: sha256Bytes(bytes), bytes: bytes.length })),
  };
  return { spine, proofBytes, proofSha, member, files, modelSha: sha256Bytes(manifestBytes) };
}

test("the warehouse advances procurement while DOE census acceptance remains strict", async () => {
  await withTempDir("doe-census", async (root) => {
    const write = (path, bytes) => {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
    };
    const old = modelFixture(fixtureBefore, baselinePull, { releaseId: beforeRelease });
    const next = modelFixture(fixtureAfter, candidatePull, { capture: true });
    const registryPath = "ops/first-class-refresh/r2-data-plane-datasets.json";
    const registry = JSON.parse(readFileSync(new URL(`../${registryPath}`, import.meta.url)));
    write(registryPath, json(registry));
    const store = createLocalObjectStore(join(root, "store"));
    const groupName = "procurement";
    const channel = "production";
    const stage = async (fixture, vintage) => {
      write(SPINE_SOURCE_PATH, json(fixture.spine));
      for (const [path, bytes] of fixture.files) write(`site/data/${path}`, bytes);
      write("site/data/money_award_links.json", json({
        schema: "cityscroll.money_award_links.v1", generated_at: vintage, count: 1,
      }));
      return stageReleaseGroup({
        store, rootDir: root, registry, groupName, producerCommit: producer,
        now: () => new Date(vintage),
        policyFor: () => ({ vintage_fields: ["generated_at"], hard_maximum_age_hours: 24 }),
      });
    };
    const promote = (groupId, vintage) => promoteReleaseGroup({
      store, groupName, groupId, channel, lockDir: join(root, "locks"),
      now: () => new Date(vintage), appCommit: producer, writer: "test",
    });
    const initial = await stage(old, baselinePull);
    await promote(initial.group_id, baselinePull);

    const fixtureCensus = structuredClone(census);
    Object.assign(fixtureCensus.doe_missing_record_census, {
      doe_canonical_rows: 2,
      doe_source_combinations: { [protectedPair]: 0, [protectedPassport]: 0, [checkbook]: 2 },
      re_review: { release_group: beforeGroup, model_release: beforeRelease, checkbook_acquisition_sha256: old.proofSha },
    });
    fixtureCensus.existing_snapshot = { generated_at: baselinePull, artifacts: { shared_read_model: { sha256: old.modelSha } } };
    const censusBytes = json(fixtureCensus);
    write(DOE_CENSUS_PATH, censusBytes);
    const writeProof = (fixture, bytes = fixture.proofBytes) => {
      write(`warehouse/raw/checkbook-contracts/census/${fixture.proofSha}.json.gz`, gzipSync(bytes));
    };
    writeProof(old);

    // Replay the pinned HTTP response in the census subprocess. The fixture
    // supplies no local copy of the historical Browse population.
    const basePath = `/data/releases/procurement/${beforeGroup}/`;
    const responses = Object.fromEntries([...old.files].map(([path, bytes]) => [
      basePath + path, {
        base64: bytes.toString("base64"),
        headers: { "x-cityscroll-data-group": beforeGroup, "x-cityscroll-data-sha256": sha256Bytes(bytes) },
      },
    ]));
    responses[basePath + "descriptor.json"] = {
      base64: json({
        schema: PROCUREMENT_GROUP_VIEW_SCHEMA, group_id: beforeGroup, group_name: "procurement",
        schema_major: 1, producer_commit: producer, members: [old.member],
      }).toString("base64"),
    };
    const verificationPages = [fixtureAfter.slice(0, 2), fixtureAfter.slice(2)].map((rows) => {
      const transactions = rows.map(transactionXml);
      return `<response><status><result>success</result></status><record_count>${fixtureAfter.length}</record_count>${transactions.join("")}</response>`;
    });
    write("pinned-fetch.mjs", String.raw`
      import { mock } from "node:test";
      mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-16T18:01:00.000Z") });
      const responses = ${JSON.stringify(responses)};
      const pages = ${JSON.stringify(verificationPages)};
      globalThis.fetch = async (url, options) => {
        if (url === ${JSON.stringify(CHECKBOOK_CONTRACTS_ENDPOINT)}) {
          const offset = Number(options.body.match(/<records_from>(\d+)<\/records_from>/)?.[1]);
          const page = pages[(offset - 1) / 2];
          return page ? new Response(page) : new Response(null, { status: 404 });
        }
        const item = responses[new URL(url).pathname];
        return item
          ? new Response(Buffer.from(item.base64, "base64"), { headers: item.headers })
          : new Response(null, { status: 404 });
      };
    `);
    const censusTool = fileURLToPath(new URL("../ops/first-class-refresh/rebuild-institution-census.mjs", import.meta.url));
    const stageReceiptPath = ".artifacts/stage.json";
    const run = () => {
      const result = spawnSync(process.execPath, [
        "--import", "./pinned-fetch.mjs", censusTool, "--stage-receipt", stageReceiptPath,
      ], { cwd: root, encoding: "utf8", timeout: 30_000 });
      if (result.error) throw result.error;
      return result;
    };
    const receipt = () => JSON.parse(readFileSync(join(root, DOE_CENSUS_RECEIPT)));

    const missing = run();
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /DOE census acceptance step pending review.*Missing or unreadable procurement staging receipt/);
    assert.equal(receipt().status, "pending_human_review");

    writeProof(next);
    const staged = await stage(next, candidatePull);
    write(stageReceiptPath, json(staged));
    const success = run();
    assert.equal(success.status, 0, success.stderr);
    const accepted = receipt();
    assert.equal(accepted.status, "accepted");
    assert.equal(accepted.before.release_id, beforeRelease);
    assert.equal(accepted.before.output_sha256, old.member.manifest_sha256);
    assert.equal(accepted.before.acquisition_sha256, old.proofSha);
    assert.equal(accepted.before.coverage[0].observed_rows, 3);
    assert.equal(accepted.after.release_id, staged.members.find((m) => m.dataset_id === old.member.dataset_id).release_id);
    assert.equal(accepted.after.spine_sha256, sha256Bytes(json(next.spine)));
    assert.equal(accepted.after.capture_sha256, next.proofSha);
    assert.notEqual(accepted.after.acquisition_sha256, next.proofSha);
    assert.equal(accepted.after.verification[0].observed_rows, fixtureAfter.length);
    assert.equal(accepted.movements.length, 3);

    writeProof(next, json({}));
    const invalidProof = run();
    assert.equal(invalidProof.status, 1);
    assert.match(invalidProof.stderr, /DOE census acceptance step pending review.*Invalid candidate Checkbook census capture digest/);
    assert.equal(receipt().status, "pending_human_review");

    const suspect = modelFixture(
      fixtureAfter.map((row) => row.id === entering.id ? { ...row, start: "2026-12-16" } : row),
      candidatePull,
    );
    writeProof(suspect);
    const advanced = await stage(suspect, candidatePull);
    assert.equal(advanced.status, "staged");
    assert.ok(await store.getBytes(groupKeyFor(groupName, advanced.group_id)));
    const promoted = await promote(advanced.group_id, candidatePull);
    assert.equal(promoted.status, "promoted");
    assert.equal(promoted.previous_group_id, initial.group_id);
    write(stageReceiptPath, json(advanced));

    const blocked = run();
    const reason = /Unexplained DOE Checkbook-only added contract ENTERING/;
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /DOE census acceptance step/);
    assert.ok(blocked.stderr.includes(`staged procurement release group ${advanced.group_id}`));
    assert.ok(blocked.stderr.includes(receipt().pending_human_review.message));
    assert.doesNotMatch(blocked.stderr, /\bpublished\b/i, "staging alone cannot prove publication");
    assert.match(blocked.stderr, reason);
    assert.equal(receipt().status, "pending_human_review");
    assert.equal(receipt().candidate_group_id, advanced.group_id);
    assert.match(receipt().pending_human_review.reason, reason);
    assert.equal((await store.getJson(channelKeyFor(channel))).groups.procurement.group_id, advanced.group_id);
    assert.deepEqual(readFileSync(join(root, DOE_CENSUS_PATH)), censusBytes);
  });
});
