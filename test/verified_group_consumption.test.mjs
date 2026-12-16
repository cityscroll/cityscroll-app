/**
 * Verified Data-owned group selection and an independent served-manifest read.
 * Fixture groups only. The response bytes stay the incumbent files.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { DEFAULT_MANIFEST_PATH, loadManifest, transferMember } from "../tools/refresh_owner_epoch.mjs";
import {
  ELIGIBLE_GROUPS,
  FENCED_MEMBERS,
  consumeVerifiedGroups,
} from "../tools/lib/verified_group_consumption.mjs";

const NOW = Date.parse("2026-12-16T18:00:00.000Z");
const APP = "a".repeat(40);
const INCUMBENT = "20261216T120000Z-aaaaaaaaaaaa";
const NEXT = "20261216T150000Z-bbbbbbbbbbbb";
const now = () => NOW;

function dataOwned() {
  let manifest = loadManifest(JSON.parse(readFileSync(DEFAULT_MANIFEST_PATH, "utf8")));
  for (const member of FENCED_MEMBERS) {
    const moved = transferMember(manifest, {
      explicit: true,
      member,
      to: "data",
      entries: ["warehouse-job"],
    });
    assert.equal(moved.ok, true);
    manifest = moved.manifest;
  }
  return manifest;
}

function files(tag) {
  return [{ path: `${tag}.json`, bytes: Buffer.from(tag) }];
}

function incumbentByGroup() {
  return Object.fromEntries(ELIGIBLE_GROUPS.map((id) => [id, { group_id: INCUMBENT, files: files(id) }]));
}

function proof(groupId, extra = {}) {
  const source = {
    publisher: "cityscroll-data",
    source_ref: `fixture:${groupId}`,
    observed_at: "2026-12-16T17:00:00.000Z",
  };
  return {
    schema: "cityscroll.data_owner_proof.v1",
    owner: "data",
    epoch: extra.epoch ?? 2,
    groups: Object.fromEntries(ELIGIBLE_GROUPS.map((id) => [id, {
      group_id: groupId,
      epoch: extra.epoch ?? 2,
      source,
      rollback: extra.rollback === true,
    }])),
    ...extra.proof,
  };
}

function served(groupId, generation = groupId) {
  return {
    schema: "cityscroll.served_group_manifest.v1",
    group_id: groupId,
    generation,
    members: [
      { dataset_id: "one", generation },
      { dataset_id: "two", generation },
    ],
    provenance: {
      publisher: "cityscroll-data",
      source_ref: `fixture:${groupId}`,
      observed_at: "2026-12-16T17:00:00.000Z",
    },
  };
}

function head(group, groupId, previous = INCUMBENT) {
  return {
    schema: group === "procurement" ? "cityscroll.procurement_group_head.v1" : "cityscroll.public_release_head.v1",
    operation: group,
    group_id: groupId,
    previous_group_id: previous,
  };
}

function jsonResponse(body, status = 200) {
  return { ok: status === 200, status, json: async () => body };
}

function world({ heads, manifests, calls }) {
  return (group) => async (requestPath, options) => {
    calls.push({ group, requestPath, readback: options.readback === true });
    if (requestPath.endsWith("/head.json")) return jsonResponse(heads[group]);
    const match = manifests[requestPath];
    if (!match) return jsonResponse({ error: "missing" }, 404);
    return jsonResponse(match);
  };
}

test("a new head is observed at the same app commit and the incumbent bytes stay", async () => {
  const calls = [];
  const incumbents = incumbentByGroup();
  const manifests = {};
  for (const id of ELIGIBLE_GROUPS) {
    const prefix = id === "procurement"
      ? `/data/releases/procurement/${NEXT}/served-manifest.json`
      : `/data/releases/public/${id}/${NEXT}/served-manifest.json`;
    manifests[prefix] = served(NEXT);
  }
  const selected = await consumeVerifiedGroups({
    proof: proof(NEXT),
    incumbentByGroup: incumbents,
    transportFor: world({ heads: Object.fromEntries(ELIGIBLE_GROUPS.map((id) => [id, head(id, NEXT)])), manifests, calls }),
    now,
    appCommit: APP,
    manifest: dataOwned(),
  });
  assert.equal(selected.decision, "observed");
  assert.equal(selected.new_head_without_deploy, true);
  assert.equal(selected.deployment_changed, false);
  assert.equal(selected.app_commit, APP);
  assert.equal(selected.resident_datasets_switched, false);
  assert.equal(selected.cron_changed, false);
  assert.equal(selected.writes, false);
  for (const group of selected.groups) {
    assert.equal(group.observed_group_id, NEXT);
    assert.equal(group.response, incumbents[group.id].files);
    assert.equal(group.readback.independent, true);
    assert.equal(group.readback.cache, "bypassed");
    assert.equal(group.readback.source.publisher, "cityscroll-data");
    assert.equal(group.readback.source.source_ref, `fixture:${NEXT}`);
  }
  assert.equal(calls.filter((call) => call.readback).length, ELIGIBLE_GROUPS.length);
});

test("rollback, a prior owner, and a missing proof keep the verified incumbent", async () => {
  const incumbents = incumbentByGroup();
  const manifests = {};
  for (const id of ELIGIBLE_GROUPS) {
    manifests[`/data/releases/${id === "procurement" ? "procurement" : `public/${id}`}/${NEXT}/served-manifest.json`] = served(NEXT);
  }
  const rolled = await consumeVerifiedGroups({
    proof: proof(INCUMBENT, { rollback: true }),
    incumbentByGroup: incumbents,
    transportFor: world({
      heads: Object.fromEntries(ELIGIBLE_GROUPS.map((id) => [id, head(id, NEXT)])),
      manifests,
      calls: [],
    }),
    now,
    appCommit: APP,
    manifest: dataOwned(),
  });
  assert.equal(rolled.decision, "retain");
  assert.equal(rolled.groups[0].reason, "rollback");
  assert.equal(rolled.groups[0].response, incumbents.checkbook.files);

  const owned = dataOwned();
  const prior = await consumeVerifiedGroups({
    proof: proof(NEXT),
    incumbentByGroup: incumbents,
    transportFor: () => { throw new Error("no fetch"); },
    now,
    appCommit: APP,
    manifest: loadManifest(JSON.parse(readFileSync(DEFAULT_MANIFEST_PATH, "utf8"))),
  });
  assert.equal(prior.reason, "prior_owner");
  assert.equal(prior.groups[0].response, incumbents.checkbook.files);
  assert.equal(owned.members.find((row) => row.id === "resident-datasets").owner, "legacy");

  const missing = await consumeVerifiedGroups({
    proof: null,
    incumbentByGroup: incumbents,
    transportFor: () => { throw new Error("no fetch"); },
    now,
    appCommit: APP,
    manifest: owned,
  });
  assert.equal(missing.reason, "missing_proof");
  assert.equal(missing.deployment_changed, false);
});

test("a stale epoch, a stale cache, and a mixed generation do not replace the incumbent", async () => {
  const incumbents = incumbentByGroup();
  const manifest = dataOwned();
  const acquireTicket = manifest;
  const staleEpoch = await consumeVerifiedGroups({
    proof: proof(NEXT, { epoch: 1 }),
    incumbentByGroup: incumbents,
    transportFor: () => { throw new Error("no fetch"); },
    now,
    appCommit: APP,
    manifest,
  });
  assert.equal(staleEpoch.reason, "stale_epoch");
  assert.equal(acquireTicket.switches, false);

  const calls = [];
  const cachedHead = head("checkbook", INCUMBENT);
  const cache = new Map([["/data/releases/public/checkbook/head.json", cachedHead]]);
  const staleCache = await consumeVerifiedGroups({
    proof: proof(NEXT),
    incumbentByGroup: incumbents,
    transportFor: world({
      heads: Object.fromEntries(ELIGIBLE_GROUPS.map((id) => [id, head(id, NEXT)])),
      manifests: {},
      calls,
    }),
    now,
    appCommit: APP,
    manifest,
    cache,
  });
  assert.equal(staleCache.decision, "retain");
  assert.equal(staleCache.groups.find((group) => group.id === "checkbook").reason, "stale_cache");
  assert.equal(calls.some((call) => call.group === "checkbook"), false);

  const mixedManifests = {};
  for (const id of ELIGIBLE_GROUPS) {
    const path = id === "procurement"
      ? `/data/releases/procurement/${NEXT}/served-manifest.json`
      : `/data/releases/public/${id}/${NEXT}/served-manifest.json`;
    mixedManifests[path] = served(NEXT, id === "land" ? INCUMBENT : NEXT);
  }
  const mixed = await consumeVerifiedGroups({
    proof: proof(NEXT),
    incumbentByGroup: incumbents,
    transportFor: world({
      heads: Object.fromEntries(ELIGIBLE_GROUPS.map((id) => [id, head(id, NEXT)])),
      manifests: mixedManifests,
      calls: [],
    }),
    now,
    appCommit: APP,
    manifest,
  });
  assert.equal(mixed.groups.find((group) => group.id === "land").reason, "mixed_generation");
  assert.equal(mixed.groups.find((group) => group.id === "land").response, incumbents.land.files);
  assert.equal(mixed.authoritative, "incumbent");
});

test("resident datasets, split aliases, and unrelated policy stay untouched", async () => {
  const incumbents = incumbentByGroup();
  const manifest = dataOwned();
  for (const proofBody of [
    { schema: "cityscroll.data_owner_proof.v1", owner: "data", epoch: 2, resident_datasets: true },
    { schema: "cityscroll.data_owner_proof.v1", owner: "data", epoch: 2, aliases: ["legacy-alias"] },
    { schema: "cityscroll.data_owner_proof.v1", owner: "data", epoch: 2, monitor: { enabled: false } },
    { schema: "cityscroll.data_owner_proof.v1", owner: "data", epoch: 2, application_policy: { changed: true } },
  ]) {
    const result = await consumeVerifiedGroups({
      proof: proofBody,
      incumbentByGroup: incumbents,
      transportFor: () => { throw new Error("no fetch"); },
      now,
      appCommit: APP,
      manifest,
    });
    assert.equal(result.decision, "retain");
    assert.equal(result.cron_changed, false);
    assert.equal(result.monitor_changed, false);
    assert.equal(result.application_policy_changed, false);
    assert.equal(result.resident_datasets_switched, false);
  }
});

test("the same deployed commit follows a later generation without a rebuild", async () => {
  const incumbents = incumbentByGroup();
  const manifest = dataOwned();
  async function observe(groupId) {
    const manifests = {};
    for (const id of ELIGIBLE_GROUPS) {
      const path = id === "procurement"
        ? `/data/releases/procurement/${groupId}/served-manifest.json`
        : `/data/releases/public/${id}/${groupId}/served-manifest.json`;
      manifests[path] = served(groupId);
    }
    return consumeVerifiedGroups({
      proof: proof(groupId),
      incumbentByGroup: incumbents,
      transportFor: world({
        heads: Object.fromEntries(ELIGIBLE_GROUPS.map((id) => [id, head(id, groupId)])),
        manifests,
        calls: [],
      }),
      now,
      appCommit: APP,
      manifest,
    });
  }
  const first = await observe(INCUMBENT);
  const second = await observe(NEXT);
  assert.equal(first.app_commit, second.app_commit);
  assert.equal(first.deployment_changed, false);
  assert.equal(second.deployment_changed, false);
  assert.equal(first.new_head_without_deploy, false);
  assert.equal(second.new_head_without_deploy, true);
  assert.notEqual(first.groups[0].observed_group_id, second.groups[0].observed_group_id);
  assert.equal(second.groups[0].response, incumbents.checkbook.files);
});
