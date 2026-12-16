/**
 * Sealed Checkbook and Land reads against fixture groups.
 * No live warehouse extract and no network.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  groupDerivationText,
  groupIdFor,
} from "../worker/src/lib/data_plane_manifest.mjs";
import {
  PUBLIC_RELEASE_HEAD_SCHEMA,
  PUBLIC_RELEASE_MANIFEST_SCHEMA,
  SEALED_PILOTS,
  SealedReleaseError,
  createImmutableCache,
  hydrateSealedRelease,
  inventoryDigest,
  readSealedRelease,
  releaseIdFor,
  sealedReleaseDeployment,
} from "../tools/lib/public_release_manifest.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NOW = Date.parse("2026-12-16T15:00:00.000Z");
const APP_COMMIT = "a".repeat(40);
const PRODUCER_A = "b".repeat(40);
const PRODUCER_B = "c".repeat(40);
const now = () => NOW;
const enabled = { SEALED_GROUP_READS: "true" };

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function iso(ms) {
  return new Date(ms).toISOString();
}

function documentBytes(spec, tag, observedAt) {
  if (spec.dataset_id === "checkbook-graph") {
    return Buffer.from(JSON.stringify({
      schema: spec.document_schema,
      generated_at: observedAt,
      count: 1,
      rows: [{ id: `cb-${tag}` }],
    }));
  }
  if (spec.dataset_id === "checkbook-receipt") {
    return Buffer.from(JSON.stringify({
      schema: spec.document_schema,
      status: "complete",
      source: { pulled_at: observedAt },
      rows: 1,
    }));
  }
  if (spec.dataset_id === "land-project-catalog") {
    return Buffer.from(JSON.stringify({
      schema: spec.document_schema,
      generated_at: observedAt,
      content_id: `fnv1a32:fixture:${tag}`,
      projects: [{ id: `land-${tag}` }],
    }));
  }
  if (spec.dataset_id === "land-default") {
    return Buffer.from(JSON.stringify({
      schema_version: 1,
      generated_at: observedAt,
      projects: [{ id: `land-${tag}` }],
    }));
  }
  return Buffer.from(JSON.stringify({
    generated_at: observedAt,
    rows: [{ project_id: `land-${tag}` }],
  }));
}

async function buildGroup(operation, { tag, observedAt, producer, skewHours = 0 }) {
  const members = [];
  const files = {};
  for (const [index, spec] of SEALED_PILOTS[operation].members.entries()) {
    const at = iso(observedAt + index * skewHours * 3_600_000);
    const bytes = documentBytes(spec, tag, at);
    const shard = { path: spec.path, sha256: sha256(bytes), bytes: bytes.length };
    const manifestSha = await inventoryDigest([shard]);
    members.push({
      dataset_id: spec.dataset_id,
      observed_at: at,
      manifest_sha256: manifestSha,
      release_id: releaseIdFor(at, manifestSha),
      shards: [shard],
    });
    files[spec.path] = bytes;
  }
  const derivationHash = sha256(groupDerivationText({
    groupName: operation,
    schemaMajor: 1,
    producerCommit: producer,
    members,
  }));
  const groupId = groupIdFor({ derivationHash, members });
  return {
    group_id: groupId,
    producer,
    files,
    manifest: {
      schema: PUBLIC_RELEASE_MANIFEST_SCHEMA,
      manifest_version: 1,
      operation,
      group_id: groupId,
      schema_major: 1,
      producer_commit: producer,
      derivation_hash: derivationHash,
      members,
    },
  };
}

function headFor(operation, current, previous = null) {
  return {
    schema: PUBLIC_RELEASE_HEAD_SCHEMA,
    operation,
    group_id: current.group_id,
    previous_group_id: previous?.group_id ?? null,
    schema_major: 1,
    derivation_hash: current.manifest.derivation_hash,
    manifest_path: `/data/releases/public/${operation}/${current.group_id}/manifest.json`,
  };
}

function jsonResponse(body, status = 200) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  return new Response(bytes, {
    status,
    headers: { "content-type": "application/json", "content-length": String(bytes.length) },
  });
}

function serve(operation, groups, head, { drop = [], throwTimes = new Map(), onRequest = null } = {}) {
  const calls = [];
  const byId = new Map(groups.map((group) => [group.group_id, group]));
  let activeHead = head;
  const seenThrows = new Map();
  const prefix = `/data/releases/public/${operation}/`;
  const transport = async (requestPath) => {
    calls.push(requestPath);
    if (onRequest) onRequest(requestPath, () => { activeHead = onRequest.head; });
    if (requestPath === `${prefix}head.json`) return jsonResponse(activeHead);
    if (!requestPath.startsWith(prefix)) return jsonResponse({ error: "no" }, 404);
    const rest = requestPath.slice(prefix.length);
    const slash = rest.indexOf("/");
    const group = byId.get(rest.slice(0, slash));
    const memberPath = rest.slice(slash + 1);
    if (!group) return jsonResponse({ error: "no" }, 404);
    if (drop.includes(requestPath)) return jsonResponse({ error: "missing" }, 404);
    const limit = throwTimes.get(requestPath) || 0;
    const seen = seenThrows.get(requestPath) || 0;
    if (seen < limit) {
      seenThrows.set(requestPath, seen + 1);
      throw new Error("temporary");
    }
    if (memberPath === "manifest.json") return jsonResponse(group.manifest);
    const file = group.files[memberPath];
    if (!file) return jsonResponse({ error: "missing" }, 404);
    return jsonResponse(file);
  };
  return {
    calls,
    transport,
    setHead(next) { activeHead = next; },
  };
}

async function pair(operation, { currentSkew = 0 } = {}) {
  const current = await buildGroup(operation, {
    tag: "current",
    observedAt: NOW - 60 * 60 * 1000,
    producer: PRODUCER_B,
    skewHours: currentSkew,
  });
  const previous = await buildGroup(operation, {
    tag: "previous",
    observedAt: NOW - 2 * 60 * 60 * 1000,
    producer: PRODUCER_A,
  });
  return { current, previous, head: headFor(operation, current, previous) };
}

function read(operation, served, extra = {}) {
  return readSealedRelease({
    operation,
    transport: served.transport,
    now,
    appCommit: APP_COMMIT,
    env: enabled,
    ...extra,
  });
}

test("a public manifest digest mismatch rolls back to the whole previous group for both pilots", async () => {
  for (const operation of ["checkbook", "land"]) {
    const { current, previous, head } = await pair(operation);
    const spec = SEALED_PILOTS[operation].members[0];
    const changed = Buffer.from(current.files[spec.path].toString("utf8").replaceAll("current", "shifted"));
    assert.notEqual(changed.toString("utf8"), current.files[spec.path].toString("utf8"));
    current.files[spec.path] = changed;
    const member = current.manifest.members.find((item) => item.dataset_id === spec.dataset_id);
    member.shards[0].bytes = changed.length;
    member.shards[0].sha256 = sha256(changed);
    assert.notEqual(member.shards[0].sha256, member.manifest_sha256);
    const served = serve(operation, [current, previous], head);
    const result = await read(operation, served);
    assert.equal(result.rolled_back, true);
    assert.equal(result.group_id, previous.group_id);
    assert.equal(result.rejected[0].code, "manifest_mismatch");
    assert.equal(JSON.stringify(result.documents).includes("shifted"), false);
    assert.equal(JSON.stringify(result.documents).includes("previous"), true);
    assert.equal(served.calls.filter((item) => item.endsWith("/head.json")).length, 1);
    assert.equal(result.app_commit, APP_COMMIT);
    assert.notEqual(result.producer_commit, APP_COMMIT);
  }
});

test("both pilots read one pinned group, and a missing member uses the previous group whole", async () => {
  for (const operation of ["checkbook", "land"]) {
    const { current, previous, head } = await pair(operation);
    const ok = serve(operation, [current, previous], head);
    const readOk = await read(operation, ok);
    assert.equal(readOk.rolled_back, false);
    assert.equal(readOk.group_id, current.group_id);
    assert.equal(readOk.reads.cache_hits, 0);
    assert.equal(JSON.stringify(readOk.documents).includes("current"), true);
    assert.equal(ok.calls.filter((item) => item.endsWith("/head.json")).length, 1);

    const spec = SEALED_PILOTS[operation].members[0];
    const missing = `/data/releases/public/${operation}/${current.group_id}/${spec.path}`;
    const dropped = serve(operation, [current, previous], head, { drop: [missing] });
    const fallback = await read(operation, dropped);
    assert.equal(fallback.rolled_back, true);
    assert.equal(fallback.group_id, previous.group_id);
    assert.equal(fallback.rejected[0].code, "member_missing");
    assert.equal(JSON.stringify(fallback.documents).includes("current"), false);
    assert.equal(dropped.calls.filter((item) => item === missing).length, 1);
  }
});

test("a missing member with no previous group returns no documents", async () => {
  const operation = "checkbook";
  const current = await buildGroup(operation, { tag: "current", observedAt: NOW - 3_600_000, producer: PRODUCER_B });
  const missing = `/data/releases/public/${operation}/${current.group_id}/checkbook/graph.json`;
  const served = serve(operation, [current], headFor(operation, current), { drop: [missing] });
  await assert.rejects(
    read(operation, served),
    (error) => error instanceof SealedReleaseError && error.code === "no_eligible_group" && /member_missing/.test(error.message),
  );
});

test("a transient shard read is retried once, and a second failure uses the previous group", async () => {
  const operation = "land";
  const { current, previous, head } = await pair(operation);
  const shard = `/data/releases/public/${operation}/${current.group_id}/land/catalog.json`;
  const once = serve(operation, [current, previous], head, { throwTimes: new Map([[shard, 1]]) });
  const recovered = await read(operation, once);
  assert.equal(recovered.rolled_back, false);
  assert.equal(recovered.group_id, current.group_id);
  assert.equal(once.calls.filter((item) => item === shard).length, 2);

  const twice = serve(operation, [current, previous], head, { throwTimes: new Map([[shard, 2]]) });
  const rolled = await read(operation, twice);
  assert.equal(rolled.rolled_back, true);
  assert.equal(rolled.group_id, previous.group_id);
  assert.equal(rolled.rejected[0].code, "unreadable");
  assert.equal(twice.calls.filter((item) => item === shard).length, 2);
  assert.equal(JSON.stringify(rolled.documents).includes("current"), false);
});

test("a cold cache fetches immutable shards and a warm cache reuses them", async () => {
  const operation = "checkbook";
  const { current, previous, head } = await pair(operation);
  const served = serve(operation, [current, previous], head);
  const cache = createImmutableCache();
  const started = performance.now();
  const cold = await read(operation, served, { cache });
  const coldElapsed = performance.now() - started;
  assert.equal(cold.reads.cache_hits, 0);
  assert.ok(coldElapsed >= 0);
  const coldCalls = served.calls.length;
  const warm = await read(operation, served, { cache });
  const warmCalls = served.calls.slice(coldCalls);
  assert.deepEqual(warmCalls, [`/data/releases/public/${operation}/head.json`]);
  assert.ok(warm.reads.cache_hits >= 3);
  assert.equal(warm.group_id, current.group_id);
});

test("an in-flight head switch does not mix the pinned group", async () => {
  const operation = "checkbook";
  const { current, previous, head } = await pair(operation);
  const rolledHead = headFor(operation, previous);
  let switched = false;
  const served = serve(operation, [current, previous], head, {
    onRequest(requestPath) {
      if (!switched && requestPath.endsWith("checkbook/graph.json")) {
        switched = true;
        served.setHead(rolledHead);
      }
    },
  });
  const result = await read(operation, served);
  assert.equal(switched, true);
  assert.equal(result.group_id, current.group_id);
  assert.equal(result.rolled_back, false);
  assert.equal(JSON.stringify(result.documents).includes("cb-current"), true);
  assert.equal(served.calls.filter((item) => item.endsWith("/head.json")).length, 1);
});

test("rollback serves the previous group at the same app commit", async () => {
  const operation = "land";
  const { current, previous, head } = await pair(operation);
  const served = serve(operation, [current, previous], head);
  const before = await read(operation, served);
  assert.equal(before.group_id, current.group_id);
  served.setHead(headFor(operation, previous));
  const after = await read(operation, served);
  assert.equal(after.group_id, previous.group_id);
  assert.equal(after.app_commit, before.app_commit);
  assert.equal(JSON.stringify(after.documents).includes("land-previous"), true);
  assert.equal(after.documents["land-project-catalog"].generated_at, previous.manifest.members[0].observed_at);
});

test("a stale current group falls back, and an explicit historical pin keeps the old vintage", async () => {
  const operation = "land";
  const stale = await buildGroup(operation, {
    tag: "stale",
    observedAt: NOW - 2000 * 3_600_000,
    producer: PRODUCER_A,
  });
  const fresh = await buildGroup(operation, {
    tag: "fresh",
    observedAt: NOW - 3_600_000,
    producer: PRODUCER_B,
  });
  const served = serve(operation, [stale, fresh], headFor(operation, stale, fresh));
  const fallback = await read(operation, served);
  assert.equal(fallback.group_id, fresh.group_id);
  assert.equal(fallback.rejected[0].code, "stale_group");
  assert.equal(fallback.historical, false);

  const historical = await read(operation, served, { pinnedGroupId: stale.group_id, historical: true });
  assert.equal(historical.group_id, stale.group_id);
  assert.equal(historical.historical, true);
  assert.equal(historical.documents["land-default"].generated_at, stale.manifest.members.find((member) => member.dataset_id === "land-default").observed_at);
  assert.equal(JSON.stringify(historical.documents).includes("stale"), true);
});

test("a new generation is readable at an identical app code SHA", async () => {
  const operation = "checkbook";
  const first = await buildGroup(operation, { tag: "gen-1", observedAt: NOW - 3_600_000, producer: PRODUCER_A });
  const second = await buildGroup(operation, { tag: "gen-2", observedAt: NOW - 30 * 60 * 1000, producer: PRODUCER_B });
  assert.notEqual(first.group_id, second.group_id);
  const served = serve(operation, [first, second], headFor(operation, first));
  const before = await read(operation, served);
  served.setHead(headFor(operation, second, first));
  const after = await read(operation, served);
  assert.equal(before.app_commit, APP_COMMIT);
  assert.equal(after.app_commit, APP_COMMIT);
  assert.notEqual(after.group_id, before.group_id);
  assert.notEqual(after.producer_commit, before.producer_commit);
  assert.equal(after.documents["checkbook-graph"].rows[0].id, "cb-gen-2");
});

test("a skewed group is refused whole and the previous group is kept", async () => {
  const operation = "checkbook";
  const { current, previous, head } = await pair(operation, { currentSkew: 7 });
  const served = serve(operation, [current, previous], head);
  const result = await read(operation, served);
  assert.equal(result.rolled_back, true);
  assert.equal(result.rejected[0].code, "skewed_group");
  assert.equal(result.group_id, previous.group_id);
});

test("the reader stays off unless the flag is true, and route defaults are unchanged", async () => {
  const operation = "checkbook";
  const current = await buildGroup(operation, { tag: "current", observedAt: NOW - 3_600_000, producer: PRODUCER_B });
  const served = serve(operation, [current], headFor(operation, current));
  const incumbent = await readSealedRelease({
    operation,
    transport: served.transport,
    now,
    appCommit: APP_COMMIT,
    env: {},
  });
  assert.equal(incumbent.status, "incumbent");
  assert.equal(incumbent.fetched, false);
  assert.equal(served.calls.length, 0);
  const deployment = sealedReleaseDeployment({ appCommit: APP_COMMIT });
  assert.equal(deployment.live_switch, false);
  assert.equal(deployment.route_defaults_changed, false);
  assert.equal(deployment.replaces_writers, false);
  assert.equal(deployment.committed_flag, "false");
  assert.deepEqual(deployment.pilots, ["checkbook", "land"]);
  for (const relative of ["worker/wrangler.toml", "worker/src/worker.mjs", "site/pages_edge.mjs"]) {
    const source = readFileSync(path.join(REPO, relative), "utf8");
    assert.equal(source.includes("SEALED_GROUP_READS"), false, relative);
    assert.equal(source.includes("public_release_manifest"), false, relative);
  }
});

test("pilot age limits stay equal to the reviewed source policy", () => {
  const contracts = JSON.parse(readFileSync(path.join(REPO, "site/data/source_contracts.json"), "utf8"));
  const checkbook = contracts.contracts.find((item) => item.id === "checkbook-contracts");
  const artifacts = contracts.first_class_artifacts;
  const landDefault = artifacts.find((item) => item.id === "land-default");
  const zap = artifacts.find((item) => item.id === "zap-projects");
  for (const member of SEALED_PILOTS.checkbook.members) {
    assert.equal(member.max_age_hours, checkbook.max_stale_days * 24);
  }
  assert.equal(SEALED_PILOTS.land.members.find((member) => member.dataset_id === "land-default").max_age_hours, landDefault.hard_maximum_age_hours);
  assert.equal(SEALED_PILOTS.land.members.find((member) => member.dataset_id === "zap-projects-warehouse-lookup").max_age_hours, zap.hard_maximum_age_hours);
  assert.equal(SEALED_PILOTS.land.members.find((member) => member.dataset_id === "land-project-catalog").max_age_hours, landDefault.hard_maximum_age_hours);
});

test("hydration pins one group, refuses a bad group without writing, and accepts a new generation at the same app SHA", async () => {
  const operation = "checkbook";
  const { current, previous } = await pair(operation);
  const scratch = mkdtempSync(path.join(tmpdir(), "sealed-release-"));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("hydration must not use the network"); };
  try {
    await assert.rejects(
      hydrateSealedRelease({
        sourceDir: scratch,
        operation,
        transport: serve(operation, [current], headFor(operation, current)).transport,
        now,
        appCommit: APP_COMMIT,
        disposable: false,
      }),
      (error) => error.code === "disposable_tree",
    );
    const marker = path.join(scratch, "site/data/sealed/checkbook/checkbook/graph.json");
    mkdirSync(path.dirname(marker), { recursive: true });
    writeFileSync(marker, Buffer.from("keep"));
    const broken = await buildGroup(operation, { tag: "broken", observedAt: NOW - 3_600_000, producer: PRODUCER_B });
    broken.files[SEALED_PILOTS.checkbook.members[0].path] = Buffer.from("{\"not\":\"json\"");
    await assert.rejects(
      hydrateSealedRelease({
        sourceDir: scratch,
        operation,
        groupId: broken.group_id,
        transport: serve(operation, [broken], headFor(operation, broken)).transport,
        now,
        appCommit: APP_COMMIT,
        disposable: true,
      }),
      (error) => error.code === "no_eligible_group" && /hash_mismatch/.test(error.message),
    );
    assert.equal(readFileSync(marker, "utf8"), "keep");

    const oneDir = path.join(scratch, "one");
    const twoDir = path.join(scratch, "two");
    const transport = serve(operation, [current, previous], headFor(operation, current, previous)).transport;
    const one = await hydrateSealedRelease({
      sourceDir: oneDir, operation, groupId: current.group_id, transport, now, appCommit: APP_COMMIT, disposable: true,
    });
    const two = await hydrateSealedRelease({
      sourceDir: twoDir, operation, groupId: current.group_id, transport, now, appCommit: APP_COMMIT, disposable: true,
    });
    assert.deepEqual(one, two);
    assert.equal(one.status, "hydrated");
    assert.equal(one.app_commit, APP_COMMIT);
    assert.equal(one.group_id, current.group_id);
    assert.equal(readFileSync(path.join(oneDir, "site/data/sealed/checkbook/checkbook/graph.json"), "utf8").includes("cb-current"), true);

    const next = await hydrateSealedRelease({
      sourceDir: path.join(scratch, "next"),
      operation,
      groupId: "head",
      transport: serve(operation, [current, previous], headFor(operation, previous, current)).transport,
      now,
      appCommit: APP_COMMIT,
      disposable: true,
    });
    assert.equal(next.app_commit, one.app_commit);
    assert.equal(next.group_id, previous.group_id);
    assert.notEqual(next.input_digest, one.input_digest);
    assert.notEqual(next.producer_commit, one.producer_commit);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(scratch, { recursive: true, force: true });
  }
});
