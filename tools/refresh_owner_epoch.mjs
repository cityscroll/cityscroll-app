#!/usr/bin/env node
// Versioned owner manifest for the legacy refresh entry points.
// Acquisition and publication each present a credentials-independent ticket.
// A later epoch refuses a ticket captured by a job that is already running.
// Current writers stay until a transfer names one member and says so explicitly.
// This module does not enable a schedule, change a credential, or publish.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SCHEMA = "cityscroll.refresh_owner_manifest.v1";
export const TICKET_SCHEMA = "cityscroll.refresh_owner_ticket.v1";
export const ADMISSION_SCHEMA = "cityscroll.refresh_owner_admission.v1";
export const DEFAULT_MANIFEST_PATH = path.join(ROOT, "ops/first-class-refresh/owner-manifest.v1.json");
export const ENTRY_POINTS = Object.freeze([
  "hosted-all-tier",
  "warehouse-job",
  "action-dispatch",
  "legacy-hook",
]);

const SECRET_KEY = /(credential|secret|password|authorization|api_token|access_token|private_key)/i;

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
  }
  return value;
}

function digest(value) {
  return createHash("sha256").update(JSON.stringify(canonicalize(value))).digest("hex");
}

function hasSecret(value) {
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, child]) => SECRET_KEY.test(key) || hasSecret(child));
}

function shell(extra) {
  return {
    schema: ADMISSION_SCHEMA,
    ok: false,
    status: "refused",
    credentials_independent: true,
    switches: false,
    retained_writers: true,
    retained_defaults: true,
    schedules: "unchanged",
    admitted: [],
    refused: [],
    ticket: null,
    mutations: [],
    writes: false,
    ...extra,
  };
}

export function loadManifest(input) {
  if (!input || input.schema !== SCHEMA || !Array.isArray(input.members) || !Array.isArray(input.schedules)) {
    throw new Error("owner manifest is unreadable");
  }
  if (!Number.isInteger(input.epoch) || input.epoch < 1) throw new Error("owner manifest epoch");
  if (typeof input.switches !== "boolean" || input.retained_writers !== true || input.retained_defaults !== true) {
    throw new Error("owner manifest retains current writers");
  }
  const schedules = input.schedules.map((row) => {
    if (!row || typeof row.id !== "string" || row.status !== "unchanged") throw new Error("schedule status");
    return { ...row };
  });
  const members = input.members.map((row) => {
    if (!row || typeof row.id !== "string" || typeof row.builder !== "string") throw new Error("member");
    if (!Number.isInteger(row.epoch) || row.epoch < 1) throw new Error("member epoch");
    if (!Array.isArray(row.retained_entries) || row.retained_entries.some((entry) => !ENTRY_POINTS.includes(entry))) {
      throw new Error("member entries");
    }
    return {
      id: row.id,
      tier: row.tier,
      builder: row.builder,
      retained_owner: row.retained_owner,
      owner: row.owner,
      epoch: row.epoch,
      retained_entries: [...row.retained_entries],
      schedule_ids: [...(row.schedule_ids || [])],
      transfer: row.transfer || null,
      rollback: row.rollback || null,
    };
  });
  return {
    schema: SCHEMA,
    epoch: input.epoch,
    switches: input.switches,
    retained_writers: true,
    retained_defaults: true,
    schedules,
    members,
  };
}

function effective(member) {
  const transfer = member.transfer;
  if (transfer?.explicit === true && member.owner === transfer.to && member.epoch > transfer.from_epoch) {
    return { owner: transfer.to, entries: [...transfer.entries], epoch: member.epoch, explicit: true };
  }
  if (member.rollback?.explicit === true && member.owner === member.retained_owner && member.epoch > member.rollback.from_epoch) {
    return { owner: member.retained_owner, entries: [...member.retained_entries], epoch: member.epoch, explicit: true };
  }
  return { owner: member.retained_owner, entries: [...member.retained_entries], epoch: member.epoch, explicit: false };
}

function recordOf(member) {
  const current = effective(member);
  return {
    id: member.id,
    owner: current.owner,
    epoch: current.epoch,
    builder: member.builder,
    entries: [...current.entries].sort(),
    tier: member.tier,
    schedule_ids: [...member.schedule_ids].sort(),
  };
}

function memberDigest(manifest, ids) {
  const selected = manifest.members.filter((member) => ids.includes(member.id)).map(recordOf);
  return digest({
    members: selected,
    schedules: manifest.schedules,
    switches: manifest.switches,
    retained_writers: manifest.retained_writers,
    retained_defaults: manifest.retained_defaults,
  });
}

function outage(entry, phase) {
  return shell({ status: "outage", entry, phase, evidence: "owner manifest is unreadable" });
}

function tierMatches(member, tier) {
  if (!tier || tier === "all") return true;
  const wanted = tier === "tier1" ? 1 : tier === "tier2" ? 2 : tier;
  return member.tier === "all" || member.tier === wanted;
}

export function admit({
  manifest,
  entry,
  phase = "acquire",
  groups = null,
  tier = "all",
  scope = "requested",
  ticket = null,
  attempt = 1,
  scheduleEdits = [],
  credentials = null,
  credentialsPresent = false,
} = {}) {
  if (!manifest || typeof manifest !== "object") return outage(entry, phase);
  let loaded;
  try {
    loaded = manifest.schema === SCHEMA && Array.isArray(manifest.members) ? loadManifest(manifest) : null;
  } catch {
    return outage(entry, phase);
  }
  if (!loaded) return outage(entry, phase);
  const refused = [];
  if (loaded.switches !== false) {
    return shell({
      entry,
      phase,
      attempt,
      status: "refused",
      refused: [{ id: "*", code: "live_switch", evidence: "switches stay off" }],
    });
  }
  if (!ENTRY_POINTS.includes(entry)) {
    return shell({ entry, phase, attempt, refused: [{ id: "*", code: "unknown_entry", evidence: entry || "" }] });
  }
  if (scope !== "owned" && scope !== "requested") {
    return shell({ entry, phase, attempt, refused: [{ id: "*", code: "unknown_scope", evidence: String(scope) }] });
  }
  if (hasSecret(ticket) || hasSecret(credentials) || (typeof credentials === "string" && credentials)) {
    return shell({
      entry,
      phase,
      attempt,
      refused: [{ id: "*", code: "credentials_bound", evidence: "tickets do not carry credentials" }],
    });
  }
  if (!Number.isInteger(attempt) || attempt < 1) {
    return shell({ entry, phase, attempt, refused: [{ id: "*", code: "bad_attempt", evidence: "attempt" }] });
  }
  const selectedGroups = phase === "publish" && ticket && Array.isArray(ticket.members)
    ? ticket.members.map((member) => member.id)
    : groups;
  const requested = selectedGroups ? loaded.members.filter((member) => selectedGroups.includes(member.id)) : loaded.members;
  for (const id of selectedGroups || []) {
    if (!loaded.members.some((member) => member.id === id)) refused.push({ id, code: "unknown_group", evidence: id });
  }
  const considered = requested.filter((member) => tierMatches(member, tier));
  const edits = Array.isArray(scheduleEdits) ? scheduleEdits : [];
  for (const edit of edits) {
    const schedule = loaded.schedules.find((row) => row.id === edit.id);
    const attached = considered.some((member) => member.schedule_ids.includes(edit?.id));
    const changed = !schedule || (edit.cron !== undefined && edit.cron !== schedule.cron)
      || (edit.hour !== undefined && edit.hour !== schedule.hour)
      || (edit.minute !== undefined && edit.minute !== schedule.minute);
    if (!attached || !schedule) refused.push({ id: edit?.id || "*", code: "unrelated_schedule", evidence: "schedule stays unchanged" });
    else if (changed) refused.push({ id: edit.id, code: "schedule_edit", evidence: "schedule stays unchanged" });
  }
  if (phase === "publish") {
    if (!ticket || ticket.schema !== TICKET_SCHEMA || ticket.entry !== entry || !Array.isArray(ticket.members)) {
      return shell({
        entry,
        phase,
        attempt,
        credentialsPresent,
        refused: [{ id: "*", code: ticket ? "entry_mismatch" : "missing_ticket", evidence: "publish requires the acquisition ticket" }],
      });
    }
    const ids = ticket.members.map((member) => member.id);
    const currentMax = Math.max(...ticket.members.map((member) => {
      const row = loaded.members.find((candidate) => candidate.id === member.id);
      return row ? effective(row).epoch : 0;
    }));
    const digestMatches = ticket.digest === memberDigest(loaded, ids);
    const epochsMatch = ticket.members.every((member) => {
      const row = loaded.members.find((candidate) => candidate.id === member.id);
      return row && effective(row).epoch === member.epoch;
    });
    if (!digestMatches || !epochsMatch || ticket.epoch !== currentMax) {
      return shell({
        entry,
        phase,
        attempt,
        credentialsPresent,
        refused: [{ id: ids[0] || "*", code: "stale_ticket", evidence: "the running job captured an older epoch" }],
      });
    }
  }
  const admitted = [];
  for (const member of considered) {
    const current = effective(member);
    if (!current.entries.includes(entry)) {
      refused.push({ id: member.id, code: "not_owner", evidence: `${current.owner} keeps ${member.id}` });
      continue;
    }
    admitted.push({ id: member.id, owner: current.owner, epoch: current.epoch, builder: member.builder });
  }
  const blocking = refused.filter((row) => row.code !== "not_owner");
  const accepted = blocking.length === 0 && admitted.length > 0;
  if (!accepted) {
    return shell({
      entry,
      phase,
      attempt,
      credentialsPresent,
      refused: refused.length ? refused : [{ id: "*", code: "nothing_owned", evidence: "no member is admitted" }],
    });
  }
  const ids = admitted.map((member) => member.id);
  const epochs = admitted.map((member) => member.epoch);
  const issued = {
    schema: TICKET_SCHEMA,
    entry,
    epoch: Math.max(...epochs),
    members: admitted.map((member) => ({ id: member.id, epoch: member.epoch })),
    digest: memberDigest(loaded, ids),
  };
  return shell({
    ok: true,
    status: attempt >= 2 ? "retried" : phase === "publish" ? "published" : "admitted",
    entry,
    phase,
    attempt,
    credentialsPresent,
    admitted,
    refused: refused.filter((row) => row.code === "not_owner"),
    ticket: phase === "publish" ? ticket : issued,
  });
}

export function transferMember(manifest, request = {}) {
  const next = structuredClone(manifest);
  if (request.explicit !== true) return { ok: false, status: "refused", code: "transfer_required", manifest: next };
  const row = next.members.find((member) => member.id === request.member);
  if (!row || !request.to || !Array.isArray(request.entries) || !request.entries.length) {
    return { ok: false, status: "refused", code: "transfer_required", manifest: next };
  }
  if (request.entries.some((entry) => !ENTRY_POINTS.includes(entry))) {
    return { ok: false, status: "refused", code: "unknown_entry", manifest: next };
  }
  row.transfer = {
    explicit: true,
    from: row.retained_owner,
    to: request.to,
    from_epoch: row.epoch,
    entries: [...request.entries],
  };
  row.owner = request.to;
  row.epoch += 1;
  row.rollback = null;
  next.epoch = Math.max(next.epoch, row.epoch);
  return { ok: true, status: "transferred", manifest: loadManifest(next) };
}

export function rollbackMember(manifest, request = {}) {
  const next = structuredClone(manifest);
  if (request.explicit !== true) return { ok: false, status: "refused", code: "rollback_required", manifest: next };
  const row = next.members.find((member) => member.id === request.member);
  if (!row) return { ok: false, status: "refused", code: "unknown_group", manifest: next };
  row.owner = row.retained_owner;
  row.epoch += 1;
  row.transfer = null;
  row.rollback = { explicit: true, from_epoch: row.epoch - 1 };
  next.epoch = Math.max(next.epoch, row.epoch);
  return { ok: true, status: "restored", manifest: loadManifest(next) };
}

function readManifest(file) {
  try {
    return loadManifest(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

async function main(argv) {
  let entry = null;
  let phase = "acquire";
  let manifestPath = DEFAULT_MANIFEST_PATH;
  let groupArgument = null;
  let tier = "all";
  let scope = "requested";
  let ticketFile = null;
  let writeTicket = null;
  let attempt = 1;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--entry") entry = argv[++i];
    else if (arg === "--phase") phase = argv[++i];
    else if (arg === "--manifest") manifestPath = path.resolve(argv[++i]);
    else if (arg === "--groups") {
      groupArgument = argv[++i];
      if (groupArgument === undefined) throw new Error("--groups requires a value");
    }
    else if (arg === "--tier") tier = argv[++i];
    else if (arg === "--scope") scope = argv[++i];
    else if (arg === "--ticket-file") ticketFile = path.resolve(argv[++i]);
    else if (arg === "--write-ticket") writeTicket = path.resolve(argv[++i]);
    else if (arg === "--attempt") attempt = Number(argv[++i]);
    else throw new Error(`unknown argument ${arg}`);
  }
  const groups = groupArgument === null ? null : groupArgument.split(",").filter(Boolean);
  let manifest = readManifest(manifestPath);
  if (manifest && manifestPath === DEFAULT_MANIFEST_PATH && process.env.CITYSCROLL_RETIREMENT_DECISION) {
    // Both acquisition and publication recheck the decision, including expiry.
    const { evaluateWorkflowGate } = await import("./schedule_retirement.mjs");
    const gate = evaluateWorkflowGate({ env: process.env });
    if (gate.deactivate) manifest = gate.owners;
  }
  let ticket = null;
  if (ticketFile) {
    try {
      ticket = JSON.parse(readFileSync(ticketFile, "utf8"));
    } catch {
      ticket = null;
    }
  }
  const receipt = manifest
    ? admit({ manifest, entry, phase, groups, tier, scope, ticket, attempt, credentialsPresent: false })
    : outage(entry, phase);
  if (receipt.ok && phase === "acquire" && writeTicket) writeFileSync(writeTicket, `${JSON.stringify(receipt.ticket)}\n`);
  process.stdout.write(`status=${receipt.status} admitted=${receipt.admitted.length} refused=${receipt.refused.length}\n`);
  return receipt.status === "outage" ? 4 : receipt.ok ? 0 : 3;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(error.message);
    process.exitCode = 4;
  });
}
