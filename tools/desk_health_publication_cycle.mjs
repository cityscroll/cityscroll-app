#!/usr/bin/env node

import { readFileSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const CONTRACT_PATH = "data/desk-health-publication-cycle.v1.json";
export const PUBLICATION_CYCLE_SCHEMA = "cityscroll.desk_health_publication_cycle.v1";
export const PUBLICATION_RECEIPT_SCHEMA = "cityscroll.desk_publication_receipt.v1";
export const PUBLICATION_CYCLE_EXTENSION_VERSION = 1;

export const FAILING_STAGES = Object.freeze([
  "missing-trigger",
  "rejected-heartbeat",
  "collector-failure",
  "frozen-publication",
]);

const HOUR_MS = 60 * 60 * 1000;
export const PUBLICATION_WITHIN_OBSERVATION_MS = 2 * HOUR_MS;
export const CONSECUTIVE_UNATTENDED_CYCLE_MS = 26 * HOUR_MS;

export function loadPublicationCycleContract(root = ROOT) {
  return JSON.parse(readFileSync(join(root, CONTRACT_PATH), "utf8"));
}

export function hourMs(hours) {
  const value = Number(hours);
  return Number.isFinite(value) && value > 0 ? value * HOUR_MS : null;
}

function validAt(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const epoch = Date.parse(value);
  return Number.isFinite(epoch) ? new Date(epoch).toISOString() : null;
}

export function cycleClock(value, basis = null) {
  const at = validAt(value);
  return at
    ? { at, state: "KNOWN", basis: basis || "reported_timestamp" }
    : { at: null, state: "UNKNOWN", basis: null };
}

export function retainLastSuccess(prior, next, succeeded) {
  if (succeeded === true && next?.state === "KNOWN") return next;
  if (prior?.state === "KNOWN") return prior;
  return cycleClock(null);
}

export function classifyPublicationEvent(event = {}) {
  const kind = String(event.kind || event.type || "");
  if (kind === "pull-request" || kind === "pr-created" || event.pull_request_opened === true) {
    return {
      publication: false,
      backlog: true,
      reason: "opening-a-pull-request-is-not-publication",
    };
  }
  if (event.status === "succeeded" && event.destination) {
    return { publication: true, backlog: false, reason: null };
  }
  return { publication: false, backlog: false, reason: event.reason || "publication-not-succeeded" };
}

function parseNow(value) {
  const at = validAt(value instanceof Date ? value.toISOString() : value);
  if (!at) throw new Error("publication cycle evaluation requires a valid now timestamp");
  return at;
}

function budgetsFrom(contract, overrides = {}) {
  const budgets = { ...(contract?.budgets || {}), ...overrides };
  const monitor = hourMs(budgets.monitor_interval_hours);
  const grace = hourMs(budgets.missed_monitor_grace_hours);
  const publication = hourMs(budgets.publication_target_hours_after_completed_cycle);
  if (monitor == null || monitor > 24 * HOUR_MS) {
    throw new Error("monitor interval must be declared and no slower than 24 hours");
  }
  if (grace == null || grace !== 2 * HOUR_MS) {
    throw new Error("missed-monitor grace must be declared as two hours");
  }
  if (publication == null || publication !== 2 * HOUR_MS) {
    throw new Error("publication target must be declared as two hours after a completed evidence cycle");
  }
  return {
    monitor_interval_hours: budgets.monitor_interval_hours,
    missed_monitor_grace_hours: budgets.missed_monitor_grace_hours,
    publication_target_hours_after_completed_cycle: budgets.publication_target_hours_after_completed_cycle,
    monitor_ms: monitor,
    grace_ms: grace,
    publication_ms: publication,
    overdue_monitor_ms: monitor + grace,
  };
}

/**
 * Operator-service clocks for the Desk evidence-publication chain.
 * Publisher vintage is an input, never overwritten by a monitoring success.
 */
export function evaluatePublicationCycle(input = {}, contract = loadPublicationCycleContract()) {
  const now = parseNow(input.now);
  const nowMs = Date.parse(now);
  const budgets = budgetsFrom(contract, input.budgets);
  const isolated = input.isolated === true;
  const evidenceClass = isolated
    ? "isolated"
    : (input.evidence_class || "live-production-read");
  const prior = input.prior || {};
  const collectionStatus = String(input.collection?.status || "unknown");
  const collectionSucceeded = collectionStatus === "succeeded";
  const publicationEvent = classifyPublicationEvent(input.publication || {});
  const publicationSucceeded = publicationEvent.publication === true;

  const lastMonitorAttempt = cycleClock(
    input.monitor_attempt?.at || input.heartbeat?.attempted_at,
    input.monitor_attempt?.basis || "monitor-attempt",
  );
  const lastSuccessfulObservation = retainLastSuccess(
    cycleClock(prior.last_successful_observation?.at, prior.last_successful_observation?.basis),
    cycleClock(input.collection?.completed_at, "successful-observation"),
    collectionSucceeded,
  );
  const evidenceRevision = collectionSucceeded
    ? (input.evidence_revision || prior.evidence_revision || null)
    : (prior.evidence_revision || input.evidence_revision || null);
  const lastSuccessfulPublication = retainLastSuccess(
    cycleClock(prior.last_successful_desk_publication?.at, prior.last_successful_desk_publication?.basis),
    cycleClock(input.publication?.completed_at, "successful-desk-publication"),
    publicationSucceeded,
  );

  const reasons = [];
  let failingStage = null;

  if (input.heartbeat?.rejected === true) {
    failingStage = "rejected-heartbeat";
    reasons.push("heartbeat-rejected");
  } else if (collectionStatus === "failed") {
    failingStage = "collector-failure";
    reasons.push("collector-failed");
  } else if (input.trigger?.installed !== true && !lastMonitorAttempt.at) {
    failingStage = "missing-trigger";
    reasons.push(input.scheduler_input?.present === false
      ? "scheduler-input-missing"
      : "trigger-missing");
  } else if (collectionSucceeded && !publicationSucceeded) {
    const completed = Date.parse(input.collection?.completed_at || "");
    if (input.publication?.status === "failed") {
      failingStage = "frozen-publication";
      reasons.push("publication-failed");
    } else if (Number.isFinite(completed) && nowMs - completed > budgets.publication_ms) {
      failingStage = "frozen-publication";
      reasons.push("publication-overdue");
    }
  }

  if (
    lastMonitorAttempt.at
    && nowMs - Date.parse(lastMonitorAttempt.at) > budgets.overdue_monitor_ms
    && failingStage !== "rejected-heartbeat"
    && failingStage !== "collector-failure"
  ) {
    failingStage = failingStage || "missing-trigger";
    reasons.push("monitor-overdue");
  }

  if (input.scheduler_input?.present === false) {
    reasons.push("scheduler-input-missing-is-not-stopped-collector");
  }
  if (input.unrelated_deployment?.status === "succeeded") {
    reasons.push("unrelated-deployment-is-not-publication");
  }
  if (publicationEvent.backlog) {
    reasons.push(publicationEvent.reason);
  }
  if (collectionSucceeded && input.publisher_vintage_changed === false) {
    reasons.push("unchanged-data-advances-observation-not-publisher-vintage");
  }

  const sourceReceipts = Array.isArray(input.source_receipts) ? input.source_receipts : [];
  const markedCurrent = [...new Set(sourceReceipts
    .filter((row) => row?.status === "succeeded")
    .map((row) => row.source_id)
    .filter(Boolean))];

  return {
    schema: PUBLICATION_CYCLE_SCHEMA,
    isolated,
    evidence_class: evidenceClass,
    observed_at: now,
    budgets: {
      monitor_interval_hours: budgets.monitor_interval_hours,
      missed_monitor_grace_hours: budgets.missed_monitor_grace_hours,
      publication_target_hours_after_completed_cycle: budgets.publication_target_hours_after_completed_cycle,
    },
    trigger: input.trigger || contract.installed_trigger,
    run_identity: input.run_identity || null,
    destination: input.destination || contract.destination,
    publication_dependency: input.publication_dependency || contract.publication_dependency,
    backlog: {
      open_data_pull_requests: input.backlog?.open_data_pull_requests || [],
      pending_outbox: Number(input.backlog?.pending_outbox) || 0,
      note: "Opening a pull request is not successful publication.",
      ...(publicationEvent.backlog ? { last_event: publicationEvent.reason } : {}),
    },
    clocks: {
      last_monitor_attempt: lastMonitorAttempt,
      last_successful_observation: lastSuccessfulObservation,
      evidence_revision: evidenceRevision,
      last_successful_desk_publication: lastSuccessfulPublication,
    },
    publisher_vintage: cycleClock(input.publisher_vintage?.at, input.publisher_vintage?.basis || "publisher_updated"),
    failing_stage: failingStage,
    reasons: [...new Set(reasons)],
    last_good_retained: Boolean(
      !publicationSucceeded && lastSuccessfulPublication.state === "KNOWN",
    ),
    sources_marked_current_by_one_receipt: markedCurrent,
    checks_current_with_old_publisher: Boolean(
      input.checks_current === true && input.publisher_vintage_stale === true,
    ),
    event: input.event || null,
  };
}

/**
 * Independent observer: uses the cycle clocks, never the generator's self-report
 * alone, and keeps the named failing stage.
 */
export function independentWatchdogFinding(cycle, options = {}) {
  const now = parseNow(options.now || cycle?.observed_at);
  const nowMs = Date.parse(now);
  const contract = options.contract || loadPublicationCycleContract();
  const budgets = budgetsFrom(contract, cycle?.budgets);
  const isolated = options.isolated === true || cycle?.isolated === true;
  const lastMonitor = cycle?.clocks?.last_monitor_attempt;
  const lastObservation = cycle?.clocks?.last_successful_observation;
  const lastPublication = cycle?.clocks?.last_successful_desk_publication;
  const findings = [];
  const notes = [];
  let failingStage = cycle?.failing_stage || null;

  if (!lastMonitor?.at) {
    failingStage = failingStage || "missing-trigger";
    findings.push("monitor attempt is missing");
  } else if (nowMs - Date.parse(lastMonitor.at) > budgets.overdue_monitor_ms) {
    failingStage = failingStage || "missing-trigger";
    findings.push("missed monitor cycle");
  }

  if (lastObservation?.at && !lastPublication?.at) {
    if (nowMs - Date.parse(lastObservation.at) > budgets.publication_ms) {
      failingStage = "frozen-publication";
      findings.push("publication overdue after a completed evidence cycle");
    }
  } else if (
    lastObservation?.at
    && lastPublication?.at
    && Date.parse(lastPublication.at) + budgets.publication_ms < Date.parse(lastObservation.at)
    && nowMs - Date.parse(lastObservation.at) > budgets.publication_ms
  ) {
    failingStage = "frozen-publication";
    findings.push("publication did not advance after a completed evidence cycle");
  }

  if (cycle?.checks_current_with_old_publisher) {
    notes.push("old publisher vintage is not a monitor failure while checks are current");
  }

  return {
    schema: "cityscroll.desk_publication_watchdog_finding.v1",
    isolated,
    evidence_class: isolated ? "isolated" : (options.evidence_class || "live-production-read"),
    observer: options.observer || contract.installed_trigger.independent_watchdog,
    observed_at: now,
    ok: findings.length === 0 && !failingStage,
    failing_stage: failingStage,
    findings,
    notes,
    named_failing_stage_preserved: failingStage || null,
  };
}

export function publicationReceiptFromCycle(cycle, extras = {}) {
  return {
    schema: PUBLICATION_RECEIPT_SCHEMA,
    isolated: cycle.isolated === true,
    event: extras.event ?? cycle.event ?? null,
    run_identity: cycle.run_identity,
    destination: cycle.destination,
    evidence_revision: cycle.clocks.evidence_revision,
    data_revision: cycle.data_revision || cycle.clocks.evidence_revision || null,
    code_revision: cycle.code_revision || null,
    run_started_at: cycle.run_started_at || null,
    run_finished_at: cycle.run_finished_at || null,
    outcome: cycle.outcome || "pending",
    collection_counts: cycle.collection_counts || { receipts: 0 },
    publication_counts: cycle.publication_counts || { receipts: 0 },
    failing_stage: cycle.failing_stage,
    clocks: cycle.clocks,
    ...extras,
  };
}

/**
 * Per-run receipt clocks describe this cycle only. Collection success does not
 * stamp publication; publication is stamped only after the graph artifact is
 * staged and the scheduler heartbeat is accepted.
 */
export function buildPerRunPublicationCycle(input = {}, contract = loadPublicationCycleContract()) {
  const collectionSucceeded = input.collectionStatus === "succeeded";
  const heartbeatRejected = input.heartbeatRejected === true;
  const heartbeatAccepted = input.heartbeatAccepted === true && !heartbeatRejected;
  const publicationAt = input.publicationAt || null;
  const publicationSucceeded = heartbeatAccepted && collectionSucceeded && Boolean(publicationAt);
  const outcome = publicationSucceeded
    ? "succeeded"
    : (heartbeatRejected || !collectionSucceeded ? "failed" : "pending");
  const cycle = evaluatePublicationCycle({
    now: input.now,
    isolated: input.isolated === true,
    event: input.event || null,
    trigger: { installed: true },
    monitor_attempt: {
      at: input.monitorAt || input.now,
      basis: "pages-build-monitor-attempt",
    },
    collection: {
      status: collectionSucceeded ? "succeeded" : "failed",
      completed_at: input.observationAt || input.now,
    },
    publication: publicationSucceeded
      ? {
        status: "succeeded",
        completed_at: publicationAt,
        destination: input.destination || contract.destination.operator_visible,
      }
      : { status: heartbeatRejected ? "failed" : "pending" },
    heartbeat: heartbeatRejected
      ? { rejected: true, attempted_at: input.now }
      : undefined,
    evidence_revision: input.evidenceRevision || null,
    run_identity: input.runIdentity || null,
    destination: input.destination || contract.destination,
  }, contract);
  return {
    ...cycle,
    code_revision: input.codeRevision || process.env.GITHUB_SHA || "local-build",
    data_revision: input.dataRevision || input.evidenceRevision || null,
    run_started_at: validAt(input.runStartedAt || input.monitorAt || input.now),
    run_finished_at: publicationSucceeded ? validAt(publicationAt) : null,
    outcome,
    collection_counts: input.collectionCounts || { receipts: collectionSucceeded ? 1 : 0 },
    publication_counts: input.publicationCounts || { receipts: publicationSucceeded ? 1 : 0 },
  };
}

export function stampDeskPublication(receipt, {
  publicationAt = null,
  heartbeatAccepted = false,
} = {}) {
  if (!receipt || receipt.schema !== PUBLICATION_RECEIPT_SCHEMA) {
    throw new Error("publication stamp requires an existing cityscroll.desk_publication_receipt.v1 receipt");
  }
  if (heartbeatAccepted !== true) {
    return {
      ...receipt,
      failing_stage: receipt.failing_stage || "rejected-heartbeat",
      clocks: {
        ...receipt.clocks,
        last_successful_desk_publication: cycleClock(null),
      },
    };
  }
  const at = validAt(publicationAt);
  if (!at) {
    throw new Error("publication stamp requires an injected --publication-at clock");
  }
  return {
    ...receipt,
    failing_stage: null,
    clocks: {
      ...receipt.clocks,
      last_successful_desk_publication: cycleClock(at, "successful-desk-publication"),
    },
    run_finished_at: at,
    outcome: "succeeded",
    publication_counts: {
      ...(receipt.publication_counts || {}),
      receipts: 1,
    },
  };
}

function clockAt(clocks, name) {
  const at = clocks?.[name]?.at;
  if (typeof at !== "string" || !at.trim()) return null;
  const epoch = Date.parse(at);
  return Number.isFinite(epoch) ? epoch : null;
}

function hasDestination(value) {
  if (typeof value === "string") return value.trim().length > 0;
  if (!value || typeof value !== "object") return false;
  return Boolean(value.operator_visible || value.artifact);
}

/**
 * Independent reader of a retained per-run publication receipt.
 * Returns every reason the receipt cannot count. Never fills missing fields
 * from GitHub run metadata.
 */
export function publicationReceiptQualificationFindings(receipt) {
  if (!receipt || receipt.schema !== PUBLICATION_RECEIPT_SCHEMA) {
    return ["not a cityscroll.desk_publication_receipt.v1 receipt"];
  }
  const findings = [];
  if (receipt.isolated !== false) findings.push("receipt is not a live production cycle");
  if (receipt.event !== "schedule") findings.push("receipt does not record event=schedule");
  const runIdentity = receipt.run_identity == null ? "" : String(receipt.run_identity).trim();
  if (!runIdentity) findings.push("receipt is missing run_identity");
  if (!hasDestination(receipt.destination)) findings.push("receipt is missing destination");
  if (receipt.evidence_revision == null || String(receipt.evidence_revision).trim() === "") {
    findings.push("receipt is missing evidence_revision");
  }
  if (receipt.data_revision == null || String(receipt.data_revision).trim() === "") {
    findings.push("receipt is missing data_revision");
  }
  if (receipt.code_revision == null || String(receipt.code_revision).trim() === "") {
    findings.push("receipt is missing code_revision");
  }
  if (!validAt(receipt.run_started_at) || !validAt(receipt.run_finished_at)) {
    findings.push("receipt run timestamps are incomplete");
  }
  if (receipt.outcome !== "succeeded") findings.push("receipt outcome is not succeeded");
  if (!receipt.collection_counts || !receipt.publication_counts) {
    findings.push("receipt collection/publication counts are incomplete");
  }
  if (receipt.failing_stage !== null) findings.push("receipt failing_stage is not null");
  const monitor = clockAt(receipt.clocks, "last_monitor_attempt");
  const observation = clockAt(receipt.clocks, "last_successful_observation");
  const publication = clockAt(receipt.clocks, "last_successful_desk_publication");
  if (monitor == null || observation == null || publication == null) {
    findings.push("receipt clocks are incomplete");
    return findings;
  }
  if (!(monitor <= observation && observation <= publication)) {
    findings.push("receipt clocks are not ordered last_monitor_attempt <= last_successful_observation <= last_successful_desk_publication");
  }
  if (observation === publication) {
    findings.push("receipt collapses collection and publication to one timestamp");
  }
  if (publication - observation > PUBLICATION_WITHIN_OBSERVATION_MS) {
    findings.push("publication is more than two hours after observation");
  }
  return findings;
}

export function publicationReceiptQualificationFinding(receipt) {
  return publicationReceiptQualificationFindings(receipt)[0] || null;
}

export function isQualifyingUnattendedPublicationReceipt(receipt) {
  return publicationReceiptQualificationFindings(receipt).length === 0;
}

/**
 * Trailing streak of qualifying unattended publication receipts, oldest first.
 * Adjacent cycles must fall within 26 hours; run identities must be unique.
 */
export function consecutiveUnattendedPublicationCycles(receipts) {
  const qualifying = (Array.isArray(receipts) ? receipts : [])
    .filter(isQualifyingUnattendedPublicationReceipt)
    .slice()
    .sort((left, right) => (
      Date.parse(right.clocks.last_successful_desk_publication.at)
      - Date.parse(left.clocks.last_successful_desk_publication.at)
    ));
  const streak = [];
  const seen = new Set();
  for (const receipt of qualifying) {
    const identity = String(receipt.run_identity);
    if (seen.has(identity)) continue;
    if (streak.length) {
      const newer = Date.parse(streak[streak.length - 1].clocks.last_successful_desk_publication.at);
      const older = Date.parse(receipt.clocks.last_successful_desk_publication.at);
      if (newer - older > CONSECUTIVE_UNATTENDED_CYCLE_MS) break;
    }
    seen.add(identity);
    streak.push(receipt);
  }
  return streak.slice().reverse();
}

export function publicationReceiptRetentionGap(retrieved) {
  const rows = Array.isArray(retrieved) ? retrieved : [];
  if (!rows.length) {
    return "No per-run cityscroll.desk_publication_receipt.v1 file was retained for the consecutive scheduled Pages runs.";
  }
  const reasons = [];
  const seen = new Set();
  for (const receipt of rows) {
    for (const finding of publicationReceiptQualificationFindings(receipt)) {
      if (seen.has(finding)) continue;
      seen.add(finding);
      reasons.push(finding);
    }
  }
  if (!reasons.length) return null;
  return `Retained per-run receipts do not satisfy the liveness reader: ${reasons.join("; ")}. The envelope leaves consecutive_unattended_publication_cycles empty rather than synthesizing those fields from GitHub run metadata.`;
}

export function writePublicationReceiptFile(path, receipt) {
  // determinism-lint: allow write non-check graph materialization only
  mkdirSync(dirname(path), { recursive: true });
  // determinism-lint: allow write non-check graph materialization only
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

export function writePublicationCycleReceipt(path, cycle, extras = {}) {
  return writePublicationReceiptFile(path, publicationReceiptFromCycle(cycle, extras));
}

export function readPublicationCycleReceipt(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function parseArgs(argv) {
  const args = {
    check: false,
    write: null,
    now: null,
    fromGraph: null,
    runId: null,
    result: "succeeded",
    event: null,
    stampPublication: false,
    publicationAt: null,
    heartbeatAccepted: false,
    heartbeatRejected: false,
    heartbeatRetired: false,
    observationAt: null,
    monitorAt: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--check") args.check = true;
    else if (argv[index] === "--write") {
      args.write = argv[index + 1];
      index += 1;
    } else if (argv[index] === "--now") {
      args.now = argv[index + 1];
      index += 1;
    } else if (argv[index] === "--from-graph") {
      args.fromGraph = argv[index + 1];
      index += 1;
    } else if (argv[index] === "--run-id") {
      args.runId = argv[index + 1];
      index += 1;
    } else if (argv[index] === "--result") {
      args.result = argv[index + 1];
      index += 1;
    } else if (argv[index] === "--event") {
      args.event = argv[index + 1];
      index += 1;
    } else if (argv[index] === "--stamp-publication") args.stampPublication = true;
    else if (argv[index] === "--publication-at") {
      args.publicationAt = argv[index + 1];
      index += 1;
    } else if (argv[index] === "--heartbeat-accepted") args.heartbeatAccepted = true;
    else if (argv[index] === "--heartbeat-rejected") args.heartbeatRejected = true;
    else if (argv[index] === "--heartbeat-retired") args.heartbeatRetired = true;
    else if (argv[index] === "--observation-at") {
      args.observationAt = argv[index + 1];
      index += 1;
    } else if (argv[index] === "--monitor-at") {
      args.monitorAt = argv[index + 1];
      index += 1;
    } else throw new Error(`unknown argument: ${argv[index]}`);
  }
  return args;
}

/**
 * Whether this run may stamp publication on the heartbeat's account. The
 * scheduler heartbeat route was retired with the watchdog that read it, so a
 * run declares --heartbeat-retired instead of claiming an acceptance that no
 * receiver gave; a rejected heartbeat still wins over either.
 */
function heartbeatCleared(args) {
  return (args.heartbeatAccepted === true || args.heartbeatRetired === true) && args.heartbeatRejected !== true;
}

function receiptEvent(args) {
  return args.event || process.env.GITHUB_EVENT_NAME || null;
}

function receiptExtras(args, cycle) {
  return {
    event: receiptEvent(args) || cycle.event || null,
    workflow: process.env.GITHUB_WORKFLOW || "Deploy Cloudflare Pages",
    source_revision: process.env.GITHUB_SHA || null,
    result: args.stampPublication && heartbeatCleared(args) ? "succeeded" : args.result,
  };
}

function cycleFromGraph(path, args, contract, now) {
  const graph = JSON.parse(readFileSync(path, "utf8"));
  return buildPerRunPublicationCycle({
    now,
    event: receiptEvent(args),
    isolated: false,
    monitorAt: args.monitorAt || now,
    observationAt: args.observationAt || now,
    runStartedAt: process.env.DESK_PUBLICATION_STARTED_AT || args.monitorAt || now,
    codeRevision: process.env.GITHUB_SHA || null,
    dataRevision: graph.sources_hash || null,
    collectionCounts: {
      ...(graph.counts || {}),
      receipts: 1,
    },
    publicationCounts: { receipts: 0, artifacts: 0, destinations: 0 },
    publicationAt: args.publicationAt || null,
    heartbeatAccepted: heartbeatCleared(args),
    heartbeatRejected: args.heartbeatRejected,
    collectionStatus: args.result,
    evidenceRevision: graph.sources_hash || graph.publication_cycle?.clocks?.evidence_revision || null,
    runIdentity: args.runId || process.env.GITHUB_RUN_ID || null,
    destination: contract.destination,
  }, contract);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const contract = loadPublicationCycleContract();
  budgetsFrom(contract);
  if (args.check) {
    console.log("desk health publication cycle contract is current");
    return;
  }
  if (args.stampPublication && args.write && !args.fromGraph) {
    const existing = readPublicationCycleReceipt(args.write);
    const stamped = stampDeskPublication(existing, {
      publicationAt: args.publicationAt,
      heartbeatAccepted: heartbeatCleared(args),
    });
    writePublicationReceiptFile(args.write, {
      ...stamped,
      event: receiptEvent(args) || stamped.event || null,
    });
    console.log(JSON.stringify({
      schema: stamped.schema,
      failing_stage: stamped.failing_stage,
      run_identity: stamped.run_identity,
      evidence_revision: stamped.evidence_revision,
      event: receiptEvent(args) || stamped.event || null,
    }, null, 2));
    return;
  }
  if (!args.now) {
    throw new Error("publication cycle write requires an injected --now clock; --check does not read the ambient clock");
  }
  const now = args.now;
  const cycle = args.fromGraph
    ? cycleFromGraph(args.fromGraph, args, contract, now)
    : buildPerRunPublicationCycle({
      now,
      event: receiptEvent(args),
      isolated: false,
      monitorAt: args.monitorAt || now,
      observationAt: args.observationAt || now,
      publicationAt: args.publicationAt || null,
      heartbeatAccepted: heartbeatCleared(args),
      heartbeatRejected: args.heartbeatRejected,
      collectionStatus: args.result,
      runIdentity: args.runId || process.env.GITHUB_RUN_ID || null,
      destination: contract.destination,
    }, contract);
  if (args.write) writePublicationCycleReceipt(args.write, cycle, receiptExtras(args, cycle));
  console.log(JSON.stringify({
    schema: cycle.schema,
    failing_stage: cycle.failing_stage,
    run_identity: cycle.run_identity,
    evidence_revision: cycle.clocks.evidence_revision,
    event: cycle.event,
  }, null, 2));
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  try { main(); } catch (error) {
    console.error(error?.stack || error);
    process.exitCode = 1;
  }
}
