/**
 * Dark reads for the Checkbook and Land pilots.
 * Fixture groups only. The incumbent bytes are the response in every case.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  groupDerivationText,
  groupIdFor,
} from "../worker/src/lib/data_plane_manifest.mjs";
import {
  PUBLIC_RELEASE_HEAD_SCHEMA,
  PUBLIC_RELEASE_MANIFEST_SCHEMA,
  SEALED_PILOTS,
  inventoryDigest,
  releaseIdFor,
} from "../tools/lib/public_release_manifest.mjs";
import {
  READINESS_OBSERVATION_SCHEMA,
  deployDarkReads,
  interpretSelector,
} from "../tools/lib/sealed_release_dark_read.mjs";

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

function serve(operation, groups, head, { throwTimes = new Map() } = {}) {
  const calls = [];
  const byId = new Map(groups.map((group) => [group.group_id, group]));
  const seenThrows = new Map();
  const prefix = `/data/releases/public/${operation}/`;
  const transport = async (requestPath) => {
    calls.push(requestPath);
    if (requestPath === `${prefix}head.json`) return jsonResponse(head);
    if (!requestPath.startsWith(prefix)) return jsonResponse({ error: "no" }, 404);
    const rest = requestPath.slice(prefix.length);
    const slash = rest.indexOf("/");
    const group = byId.get(rest.slice(0, slash));
    const memberPath = rest.slice(slash + 1);
    if (!group) return jsonResponse({ error: "no" }, 404);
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
  return { calls, transport };
}

function filesOf(group) {
  return Object.entries(group.files).map(([filePath, bytes]) => ({ path: filePath, bytes }));
}

const darkSelector = Object.freeze({
  schema: "cityscroll.sealed_reader_selector.v1",
  revision: 1,
  pilots: Object.freeze({ checkbook: "dark", land: "dark" }),
});

test("a missing selector serves the incumbent and does not fetch a release", async () => {
  const checkbook = await buildGroup("checkbook", { tag: "current", observedAt: NOW - 3_600_000, producer: PRODUCER_B });
  const land = await buildGroup("land", { tag: "current", observedAt: NOW - 3_600_000, producer: PRODUCER_B });
  const checkbookServed = serve("checkbook", [checkbook], headFor("checkbook", checkbook));
  const landServed = serve("land", [land], headFor("land", land));
  const incumbentByPilot = { checkbook: filesOf(checkbook), land: filesOf(land) };
  const fed = [];
  const deployed = await deployDarkReads({
    incumbentByPilot,
    selector: null,
    transportFor: (operation) => (operation === "checkbook" ? checkbookServed.transport : landServed.transport),
    now,
    appCommit: APP_COMMIT,
    env: enabled,
    readinessSink: (row) => fed.push(row),
  });
  assert.equal(interpretSelector(null).available, false);
  assert.equal(checkbookServed.calls.length, 0);
  assert.equal(landServed.calls.length, 0);
  assert.equal(deployed.results[0].response, incumbentByPilot.checkbook);
  assert.equal(deployed.results[1].response, incumbentByPilot.land);
  assert.deepEqual(deployed.results.map((item) => item.telemetry.outcome), ["incumbent", "incumbent"]);
  assert.equal(deployed.installation.writes, false);
  assert.equal(deployed.installation.authoritative, "incumbent");
  assert.equal(fed.length, 1);
  assert.equal(fed[0].schema, READINESS_OBSERVATION_SCHEMA);
  assert.equal(fed[0].served_incumbent, true);

  const flagOff = await deployDarkReads({
    incumbentByPilot,
    selector: darkSelector,
    transportFor: (operation) => (operation === "checkbook" ? checkbookServed.transport : landServed.transport),
    now,
    appCommit: APP_COMMIT,
    env: {},
    readinessSink: () => {},
  });
  assert.equal(checkbookServed.calls.length, 0);
  assert.deepEqual(flagOff.results.map((item) => item.telemetry.outcome), ["incumbent", "incumbent"]);
  assert.equal(flagOff.results[0].response, incumbentByPilot.checkbook);
});

test("a matching dark read records equal digests and returns the same incumbent bytes", async () => {
  const operation = "checkbook";
  const current = await buildGroup(operation, { tag: "current", observedAt: NOW - 3_600_000, producer: PRODUCER_B });
  const served = serve(operation, [current], headFor(operation, current));
  const incumbent = filesOf(current);
  const land = await buildGroup("land", { tag: "current", observedAt: NOW - 3_600_000, producer: PRODUCER_A });
  const landServed = serve("land", [land], headFor("land", land));
  const deployed = await deployDarkReads({
    incumbentByPilot: { checkbook: incumbent, land: filesOf(land) },
    selector: darkSelector,
    transportFor: (name) => (name === "checkbook" ? served.transport : landServed.transport),
    now,
    appCommit: APP_COMMIT,
    env: enabled,
    readinessSink: () => {},
  });
  const checkbook = deployed.results.find((item) => item.telemetry.operation === "checkbook");
  assert.equal(checkbook.response, incumbent);
  assert.equal(checkbook.telemetry.outcome, "match");
  assert.equal(checkbook.telemetry.mismatch, false);
  assert.equal(checkbook.telemetry.sealed_digest, checkbook.telemetry.incumbent_digest);
  assert.equal(checkbook.telemetry.response_changed, false);
  assert.equal(deployed.observation.served_incumbent, true);
});

test("a refused release still serves the incumbent", async () => {
  const operation = "land";
  const current = await buildGroup(operation, { tag: "current", observedAt: NOW - 3_600_000, producer: PRODUCER_B });
  const served = serve(operation, [], headFor(operation, current));
  const incumbent = filesOf(current);
  const checkbook = await buildGroup("checkbook", { tag: "current", observedAt: NOW - 3_600_000, producer: PRODUCER_A });
  const checkbookServed = serve("checkbook", [checkbook], headFor("checkbook", checkbook));
  const deployed = await deployDarkReads({
    incumbentByPilot: { checkbook: filesOf(checkbook), land: incumbent },
    selector: darkSelector,
    transportFor: (name) => (name === "land" ? served.transport : checkbookServed.transport),
    now,
    appCommit: APP_COMMIT,
    env: enabled,
    readinessSink: () => {},
  });
  const land = deployed.results.find((item) => item.telemetry.operation === "land");
  assert.equal(land.response, incumbent);
  assert.equal(land.telemetry.outcome, "refused");
  assert.equal(land.telemetry.refusal, "no_eligible_group");
  assert.equal(land.telemetry.sealed_digest, null);
});

test("one transport failure is retried and a skewed group rolls back without changing the response", async () => {
  const operation = "checkbook";
  const current = await buildGroup(operation, {
    tag: "current", observedAt: NOW - 3_600_000, producer: PRODUCER_B, skewHours: 7,
  });
  const previous = await buildGroup(operation, {
    tag: "previous", observedAt: NOW - 2 * 3_600_000, producer: PRODUCER_A,
  });
  const head = headFor(operation, current, previous);
  const served = serve(operation, [current, previous], head, {
    throwTimes: new Map([[head.manifest_path, 1]]),
  });
  const incumbent = filesOf(previous);
  const land = await buildGroup("land", { tag: "current", observedAt: NOW - 3_600_000, producer: PRODUCER_A });
  const landServed = serve("land", [land], headFor("land", land));
  const deployed = await deployDarkReads({
    incumbentByPilot: { checkbook: incumbent, land: filesOf(land) },
    selector: darkSelector,
    transportFor: (name) => (name === "checkbook" ? served.transport : landServed.transport),
    now,
    appCommit: APP_COMMIT,
    env: enabled,
    readinessSink: () => {},
  });
  const checkbook = deployed.results.find((item) => item.telemetry.operation === "checkbook");
  assert.equal(checkbook.response, incumbent);
  assert.equal(checkbook.telemetry.outcome, "rollback");
  assert.equal(checkbook.telemetry.rolled_back, true);
  assert.equal(checkbook.telemetry.mismatch, false);
  assert.ok(served.calls.filter((call) => call === head.manifest_path).length >= 2);
});

test("a digest mismatch is telemetry only", async () => {
  const operation = "land";
  const current = await buildGroup(operation, { tag: "current", observedAt: NOW - 3_600_000, producer: PRODUCER_B });
  const other = await buildGroup(operation, { tag: "other", observedAt: NOW - 3_600_000, producer: PRODUCER_A });
  const served = serve(operation, [current], headFor(operation, current));
  const incumbent = filesOf(other);
  const checkbook = await buildGroup("checkbook", { tag: "current", observedAt: NOW - 3_600_000, producer: PRODUCER_A });
  const deployed = await deployDarkReads({
    incumbentByPilot: { checkbook: filesOf(checkbook), land: incumbent },
    selector: darkSelector,
    transportFor: (name) => (name === "land" ? served.transport : serve("checkbook", [checkbook], headFor("checkbook", checkbook)).transport),
    now,
    appCommit: APP_COMMIT,
    env: enabled,
    readinessSink: () => {},
  });
  const land = deployed.results.find((item) => item.telemetry.operation === "land");
  assert.equal(land.response, incumbent);
  assert.equal(land.telemetry.outcome, "mismatch");
  assert.equal(land.telemetry.mismatch, true);
  assert.notEqual(land.telemetry.sealed_digest, land.telemetry.incumbent_digest);
  assert.equal(deployed.installation.committed_flag, "false");
  assert.equal(deployed.installation.cron_changed, false);
  assert.equal(deployed.installation.route_defaults_changed, false);
});
