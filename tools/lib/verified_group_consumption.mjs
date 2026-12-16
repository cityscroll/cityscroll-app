/**
 * Select a verified Data-owned release group and read its served manifest
 * back on a separate request. Checkbook and Land are the pilots. Procurement
 * is the remaining physical group. The bytes handed back stay the verified
 * incumbent. Nothing here deploys, edits a schedule, or switches resident
 * datasets.
 *
 * Verify:
 *   node --test test/verified_group_consumption.test.mjs
 *
 * Reversal: stop calling this module. Incumbent readers keep serving.
 */
import { admit } from "../refresh_owner_epoch.mjs";
import { PUBLIC_GROUP_ID_RE } from "../../worker/src/lib/data_plane_manifest.mjs";

export const PROOF_SCHEMA = "cityscroll.data_owner_proof.v1";
export const SELECTION_SCHEMA = "cityscroll.verified_group_selection.v1";
export const READBACK_SCHEMA = "cityscroll.served_manifest_readback.v1";
export const SERVED_MANIFEST_SCHEMA = "cityscroll.served_group_manifest.v1";
export const FENCED_MEMBERS = Object.freeze([
  "shared-procurement-read-model",
  "money-award-links",
]);
export const ELIGIBLE_GROUPS = Object.freeze(["checkbook", "land", "procurement"]);

const COMMIT_RE = /^[0-9a-f]{40}$/;
const DATA_OWNER = "data";

const HEAD_PATH = {
  checkbook: "/data/releases/public/checkbook/head.json",
  land: "/data/releases/public/land/head.json",
  procurement: "/data/releases/procurement/head.json",
};

function servedManifestPath(group, groupId) {
  if (group === "procurement") return `/data/releases/procurement/${groupId}/served-manifest.json`;
  return `/data/releases/public/${group}/${groupId}/served-manifest.json`;
}

function retainAll(reason, { appCommit, incumbentByGroup, extra = {} }) {
  return {
    schema: SELECTION_SCHEMA,
    decision: "retain",
    reason,
    app_commit: appCommit,
    deployment_changed: false,
    writes: false,
    cron_changed: false,
    monitor_changed: false,
    application_policy_changed: false,
    resident_datasets_switched: false,
    aliases_split: false,
    authoritative: "incumbent",
    groups: ELIGIBLE_GROUPS.map((id) => ({
      id,
      decision: "retain",
      reason,
      group_id: incumbentByGroup?.[id]?.group_id ?? null,
      observed_group_id: null,
      response: incumbentByGroup?.[id]?.files ?? null,
      readback: null,
    })),
    ...extra,
  };
}

async function fetchJson(transport, cache, requestPath, { readback }) {
  if (!readback && cache?.has(requestPath)) {
    return { body: cache.get(requestPath), cache: "hit" };
  }
  const response = await transport(requestPath, { readback, immutable: readback });
  if (!response || response.ok !== true || typeof response.json !== "function") {
    return { body: null, cache: readback ? "bypassed" : "miss", status: response?.status || 0 };
  }
  const body = await response.json();
  return { body, cache: readback ? "bypassed" : "miss", status: response.status };
}

function proofFor(proof, group) {
  const row = proof?.groups?.[group];
  if (!row || typeof row !== "object") return null;
  return row;
}

function provenanceOf(manifest, proofRow) {
  const source = manifest?.provenance || proofRow?.source;
  if (!source || typeof source.publisher !== "string" || typeof source.source_ref !== "string" || typeof source.observed_at !== "string") {
    return null;
  }
  return {
    publisher: source.publisher,
    source_ref: source.source_ref,
    observed_at: source.observed_at,
  };
}

function uniformGeneration(manifest) {
  if (!manifest || manifest.schema !== SERVED_MANIFEST_SCHEMA) return null;
  if (!PUBLIC_GROUP_ID_RE.test(String(manifest.group_id || ""))) return null;
  const generation = manifest.generation;
  if (typeof generation !== "string" || !generation) return null;
  const members = Array.isArray(manifest.members) ? manifest.members : [];
  if (!members.length || members.some((member) => member?.generation !== generation)) return null;
  return generation;
}

/**
 * Admit the fenced procurement members, then read each eligible head and a
 * second, cache-bypassing served manifest. A stale epoch, a mixed generation,
 * a missing proof, or a prior owner keeps the verified incumbent.
 */
export async function consumeVerifiedGroups({
  proof = null,
  incumbentByGroup = {},
  transportFor,
  now,
  appCommit,
  manifest,
  entry = "warehouse-job",
  ticket = null,
  cache = null,
  scheduleEdits = [],
} = {}) {
  if (typeof now !== "function") throw new Error("consumeVerifiedGroups requires now()");
  if (!COMMIT_RE.test(String(appCommit || ""))) throw new Error("app commit is not a commit");
  const base = { appCommit, incumbentByGroup };
  if (proof?.resident_datasets === true || proof?.switch === "resident-datasets") {
    return retainAll("resident_datasets", base);
  }
  if (Array.isArray(proof?.aliases) && proof.aliases.length > 0) {
    return retainAll("split_aliases", { ...base, extra: { aliases_split: false } });
  }
  if (proof?.monitor != null || proof?.application_policy != null) {
    return retainAll("unrelated_policy", base);
  }
  const acquire = admit({
    manifest,
    entry,
    phase: "acquire",
    groups: [...FENCED_MEMBERS],
    scope: "owned",
    scheduleEdits,
  });
  if (!acquire.ok) return retainAll(acquire.refused[0]?.code || "owner_guard", { ...base, extra: { guard: "acquire" } });
  const publish = admit({
    manifest,
    entry,
    phase: "publish",
    groups: [...FENCED_MEMBERS],
    scope: "owned",
    ticket: ticket || acquire.ticket,
    scheduleEdits,
  });
  if (!publish.ok) {
    return retainAll(publish.refused[0]?.code || "owner_guard", { ...base, extra: { guard: "publish" } });
  }
  const admittedOwner = acquire.admitted[0]?.owner;
  const admittedEpoch = acquire.ticket.epoch;
  if (!proof || proof.schema !== PROOF_SCHEMA) return retainAll("missing_proof", base);
  if (proof.owner !== DATA_OWNER || admittedOwner !== DATA_OWNER || proof.owner !== admittedOwner) {
    return retainAll("prior_owner", base);
  }
  if (!Number.isInteger(proof.epoch) || proof.epoch !== admittedEpoch) {
    return retainAll("stale_epoch", base);
  }

  const groups = [];
  for (const id of ELIGIBLE_GROUPS) {
    const incumbent = incumbentByGroup[id] || {};
    const row = proofFor(proof, id);
    const hold = (reason, observed = null) => groups.push({
      id,
      decision: "retain",
      reason,
      group_id: incumbent.group_id ?? null,
      observed_group_id: observed,
      response: incumbent.files ?? null,
      readback: null,
      rolled_back: reason === "rollback",
    });
    if (!row || row.owner && row.owner !== DATA_OWNER) {
      hold("prior_owner");
      continue;
    }
    if (!PUBLIC_GROUP_ID_RE.test(String(row.group_id || "")) || row.epoch !== admittedEpoch) {
      hold(row?.epoch !== admittedEpoch ? "stale_epoch" : "missing_proof");
      continue;
    }
    const transport = transportFor(id);
    let headFetch;
    try {
      headFetch = await fetchJson(transport, cache, HEAD_PATH[id], { readback: false });
    } catch {
      hold("unreadable");
      continue;
    }
    const head = headFetch.body;
    if (!head || !PUBLIC_GROUP_ID_RE.test(String(head.group_id || ""))) {
      hold("unreadable");
      continue;
    }
    if (headFetch.cache === "hit" && head.group_id !== row.group_id) {
      hold("stale_cache", head.group_id);
      continue;
    }
    let readbackFetch;
    try {
      readbackFetch = await fetchJson(transport, cache, servedManifestPath(id, head.group_id), { readback: true });
    } catch {
      hold("unreadable", head.group_id);
      continue;
    }
    const served = readbackFetch.body;
    const generation = uniformGeneration(served);
    const source = provenanceOf(served, row);
    if (!served || served.group_id !== head.group_id || !generation || generation !== served.group_id || !source) {
      hold("mixed_generation", head.group_id);
      continue;
    }
    if (served.group_id !== row.group_id) {
      hold(row.rollback === true ? "rollback" : "mixed_generation", head.group_id);
      continue;
    }
    const cached = cache?.get(servedManifestPath(id, head.group_id));
    if (cached && cached.group_id && cached.group_id !== served.group_id) {
      hold("stale_cache", served.group_id);
      continue;
    }
    const readback = {
      schema: READBACK_SCHEMA,
      independent: true,
      cache: "bypassed",
      path: servedManifestPath(id, head.group_id),
      group_id: served.group_id,
      generation,
      source,
    };
    groups.push({
      id,
      decision: "observed",
      reason: row.rollback === true ? "rollback" : "verified",
      group_id: incumbent.group_id ?? null,
      observed_group_id: served.group_id,
      deployment_changed: false,
      response: incumbent.files ?? null,
      readback,
      rolled_back: row.rollback === true || (head.previous_group_id && head.group_id === incumbent.group_id && head.group_id !== head.previous_group_id && row.group_id === incumbent.group_id),
      provenance: source,
    });
  }
  const adopted = groups.some((group) => group.decision === "observed" && group.observed_group_id && group.observed_group_id !== group.group_id);
  return {
    schema: SELECTION_SCHEMA,
    decision: groups.every((group) => group.decision === "retain") ? "retain" : "observed",
    reason: adopted ? "generation_change" : groups.find((group) => group.reason !== "verified")?.reason || "verified",
    app_commit: appCommit,
    deployment_changed: false,
    writes: false,
    cron_changed: false,
    monitor_changed: false,
    application_policy_changed: false,
    resident_datasets_switched: false,
    aliases_split: false,
    authoritative: "incumbent",
    new_head_without_deploy: adopted,
    owner: DATA_OWNER,
    epoch: admittedEpoch,
    groups,
  };
}
