import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
  DOE_CENSUS_PATH, rebuildInstitutionCensus, replayDoeCensus,
} from "../ops/first-class-refresh/rebuild-institution-census.mjs";
import { buildSharedProcurementReadModelShardArtifacts } from "../site/procurement_read_model_shards.mjs";
import { buildProcurementArtifacts } from "../tools/build_shared_procurement_read_model.mjs";
import { checkReviewedCensus } from "../tools/check_institution_source_census.mjs";
import { SPINE_SOURCE_PATH, sha256Bytes } from "../tools/lib/procurement_index_coherence.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";
import {
  DOE_CENSUS_RECEIPT, censusPageEvidence, createCheckbookCensusAcquisition, verifyCheckbookCensusAcquisition,
} from "../warehouse/lib/checkbook_census_acquisition.mjs";
import { selectCheckbookContractsForGraph } from "../warehouse/lib/checkbook_contracts.mjs";
import { PROCUREMENT_GROUP_VIEW_SCHEMA } from "../site/procurement_release_reader.mjs";
import { stageReleaseGroup } from "../tools/lib/data_release_group.mjs";
import { createLocalObjectStore } from "../tools/publish_data_release.mjs";
import { groupKeyFor } from "../worker/src/lib/data_plane_manifest.mjs";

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
const afterGroup = "20261216T180000Z-cccccccccccc";
const afterRelease = "20261216T180000Z-dddddddddddd";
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
  for (const { path, sha256 } of Object.values(section.superseded_human_review.snapshot.artifacts)) {
    const artifact = new URL(`../${path}`, import.meta.url);
    if (existsSync(artifact)) assert.equal(sha256Bytes(readFileSync(artifact)), sha256, path);
  }
});

function raw(id, start, registered = "2025-11-01") {
  return {
    id, start, registered, sourceFiscalYears: ["2027"], agency, vendor: `Vendor ${id}`,
    vendorRecordType: "Prime Vendor", status: "registered", current: 1000,
  };
}

function acquisition(rows, pulledAt) {
  const pages = [];
  for (let i = 0; i < rows.length; i += 2) {
    pages.push(censusPageEvidence({
      fiscal_year: 2027, offset: i + 1, record_count: rows.length,
      sha256: "9".repeat(64), rows: rows.slice(i, i + 2),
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

function modelFixture(rows, vintage, releaseId) {
  const proof = acquisition(rows, vintage);
  const proofBytes = json(proof);
  const proofSha = sha256Bytes(proofBytes);
  const selection = selectCheckbookContractsForGraph(proof.rows, [], [], { now: vintage });
  const spine = {
    generated_at: vintage,
    sources: { [checkbook]: {
      population_backed: true, pulled_at: vintage, census_acquisition_sha256: proofSha,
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

test("retired Browse shards use the pinned published release and write a fail-closed receipt", async () => {
  await withTempDir("doe-census", async (root) => {
    const old = modelFixture(fixtureBefore, baselinePull, beforeRelease);
    const next = modelFixture(fixtureAfter, candidatePull, afterRelease);
    const requests = [];
    const basePath = `/data/releases/procurement/${beforeGroup}/`;
    const transport = async (path) => {
      requests.push(path);
      assert.ok(path.startsWith(basePath), path);
      const suffix = path.slice(basePath.length);
      if (suffix === "descriptor.json") {
        return Response.json({
          schema: PROCUREMENT_GROUP_VIEW_SCHEMA, group_id: beforeGroup, group_name: "procurement",
          schema_major: 1, producer_commit: producer, members: [old.member],
        });
      }
      const bytes = old.files.get(suffix);
      return bytes ? new Response(bytes, { headers: {
        "x-cityscroll-data-group": beforeGroup, "x-cityscroll-data-sha256": sha256Bytes(bytes),
      } }) : new Response(null, { status: 404 });
    };
    const fixtureCensus = structuredClone(census);
    Object.assign(fixtureCensus.doe_missing_record_census, {
      doe_canonical_rows: 2,
      doe_source_combinations: { [protectedPair]: 0, [protectedPassport]: 0, [checkbook]: 2 },
      re_review: { release_group: beforeGroup, model_release: beforeRelease, checkbook_acquisition_sha256: old.proofSha },
    });
    fixtureCensus.existing_snapshot = { generated_at: baselinePull, artifacts: { shared_read_model: { sha256: old.modelSha } } };
    const censusBytes = json(fixtureCensus);
    const evidenceDir = join(root, "acquisitions");
    const write = (path, bytes) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
    };
    write(join(root, DOE_CENSUS_PATH), censusBytes);
    write(join(root, SPINE_SOURCE_PATH), json(next.spine));
    write(join(evidenceDir, `${old.proofSha}.json.gz`), gzipSync(old.proofBytes));
    write(join(evidenceDir, `${next.proofSha}.json.gz`), gzipSync(next.proofBytes));
    const run = () => rebuildInstitutionCensus({
      root, transport, evidenceDir, modelFiles: next.files,
      descriptor: { group_id: afterGroup, producer: { commit: producer }, members: [next.member] },
    });
    const accepted = await run();
    assert.equal(accepted.status, "accepted");
    assert.ok(requests.some((path) => path.endsWith("/shared_procurement_read_model/shard-000.json")));
    assert.equal(accepted.before.release_id, beforeRelease);
    assert.equal(accepted.before.output_sha256, old.member.manifest_sha256);
    assert.equal(accepted.before.acquisition_sha256, old.proofSha);
    assert.equal(accepted.before.coverage[0].observed_rows, 3);
    assert.equal(accepted.after.release_id, afterRelease);
    assert.equal(accepted.after.spine_sha256, sha256Bytes(json(next.spine)));
    assert.equal(accepted.movements.length, 3);

    write(join(evidenceDir, `${next.proofSha}.json.gz`), gzipSync("{}"));
    await assert.rejects(run, /DOE census pending review: Invalid candidate Checkbook acquisition receipt digest/);
    const blocked = JSON.parse(readFileSync(join(root, DOE_CENSUS_RECEIPT)));
    assert.equal(blocked.status, "pending_human_review");
    assert.match(blocked.pending_human_review.reason, /Invalid candidate Checkbook acquisition receipt digest/);
    assert.deepEqual(readFileSync(join(root, DOE_CENSUS_PATH)), censusBytes);

    // Exercise the warehouse release boundary. A failed census must leave no
    // stageable descriptor even though content-addressed blobs can exist.
    const store = createLocalObjectStore(join(root, "store"));
    const registry = JSON.parse(readFileSync(new URL("../ops/first-class-refresh/r2-data-plane-datasets.json", import.meta.url)));
    const options = {
      store, rootDir: root, registry, groupName: "procurement", producerCommit: producer,
      now: () => new Date(candidatePull),
      policyFor: () => ({ vintage_fields: ["generated_at"], hard_maximum_age_hours: 24 }),
      verifyCandidate: (descriptor, prepared) => {
        const files = prepared.find(({ member }) => member.dataset_id === next.member.dataset_id).hashed;
        return rebuildInstitutionCensus({
          root, descriptor, transport, evidenceDir,
          modelFiles: new Map(files.map(({ servedPath, bytes }) => [servedPath.slice("data/".length), bytes])),
        });
      },
    };
    for (const [path, bytes] of next.files) write(join(root, "site/data", path), bytes);
    write(join(root, "site/data/money_award_links.json"), json({
      schema: "cityscroll.money_award_links.v1", generated_at: candidatePull, count: 1,
    }));
    let refusedGroup;
    await assert.rejects(() => stageReleaseGroup(options), (error) => {
      assert.equal(error.code, "candidate_review_required", error.message);
      assert.match(error.receipt.failure_message, /Invalid candidate Checkbook acquisition receipt digest/);
      refusedGroup = error.receipt.group_id;
      return true;
    });
    assert.equal(await store.getBytes(groupKeyFor("procurement", refusedGroup)), null);
    write(join(evidenceDir, `${next.proofSha}.json.gz`), gzipSync(next.proofBytes));
    const staged = await stageReleaseGroup(options);
    assert.equal(staged.status, "staged");
    assert.equal(staged.group_id, refusedGroup);
  });
});
