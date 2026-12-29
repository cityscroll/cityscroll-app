/**
 * Public research handoff: approved observation identifiers and pinned controls.
 *
 * Each installed surface keeps its own grain. A solicitation class, a board
 * project code, a mandate filing, and a lobbying target are not interchangeable
 * evidence. This module publishes the descriptor a reader can inspect and the
 * admissions that refuse a weaker reading. It does not enable a feed.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  REQUEST_PROJECT_RELATION,
  REQUEST_PROJECT_REVIEWED_LINKS,
  REQUEST_PROJECT_REVIEWED_REFUSALS,
} from "../warehouse/lib/community_board_request_project_links.mjs";
import {
  HISTORICAL_RECEIPT_REL,
  RESOURCE_LIMITS,
  replayResearchInventory,
} from "./research_inventory.mjs";

export const HANDOFF_SCHEMA = "cityscroll.research_handoff.v1";
export const REPLAY_SCHEMA = "cityscroll.research_handoff_replay.v1";
export const CHECKPOINT_SCHEMA = "cityscroll.research_handoff_checkpoint.v1";

export const PARTICIPATION_VALUES = Object.freeze([
  "priced",
  "negative",
  "blank",
  "withdrawn",
  "unknown",
]);

/** Truck opening whose two classes price two bidders and one bidder. */
export const TRUCK_OPENING_ID = "85726B0004";
export const PINNED_TRUCK_PRICED = Object.freeze({ 1: 2, 2: 1 });

const CENSUS_FAMILY = Object.freeze({
  bid_classes: "procurement_classes",
  prior_cycles: "prior_cycles",
  board_projects: "sites",
  mandate_reports: "obligations",
  mandate_rules: "obligations",
  time_cuts: "time",
});

const SURFACES = Object.freeze([
  {
    id: "bid_classes",
    grain: "solicitation_class",
    supportedKeys: ["opening_id", "class_id", "bidder_id", "participation", "price_text", "awarded", "responsive"],
    authority: "application_bid_class_batch",
    sourceLocator: "worker/src/lib/bid_class_batch.mjs",
    contractId: "bid-tabulations-historical",
    version: "v1",
    effectivePeriod: { start: "2026-01-01", end: null },
    reuse: "class_grain_only",
  },
  {
    id: "prior_cycles",
    grain: "notice_cycle",
    supportedKeys: ["request_id", "pin", "agency_name", "start_date", "cycle_id"],
    authority: "application_prior_cycle",
    sourceLocator: "worker/src/lib/prior_cycle.mjs",
    contractId: null,
    version: "v1",
    effectivePeriod: { start: "2026-01-01", end: null },
    reuse: "same_agency_prior_interval",
  },
  {
    id: "agency_succession",
    grain: "agency_successor_edge",
    supportedKeys: ["edge_id", "former_surface", "current_name", "basis"],
    authority: "application_agency_successors",
    sourceLocator: "tools/lib/agency_successors.mjs",
    contractId: null,
    version: "v1",
    effectivePeriod: { start: "2026-01-01", end: null },
    reuse: "published_former_name_only",
  },
  {
    id: "board_projects",
    grain: "board_request_project_code",
    supportedKeys: ["board_id", "tracking_code", "project_code", "managing_agency", "relation"],
    authority: "application_board_project_links",
    sourceLocator: "warehouse/lib/community_board_request_project_links.mjs",
    contractId: "capital-projects-dashboard",
    version: "v1",
    effectivePeriod: { start: "2026-09-07", end: null },
    reuse: "reviewed_code_link_only",
  },
  {
    id: "mandate_reports",
    grain: "mandate_report_filing",
    supportedKeys: ["mandate_id", "agency_id", "request_id", "filing_observed"],
    authority: "application_mandate_reports",
    sourceLocator: "site/mandate_reports_receipt.mjs",
    contractId: null,
    version: "v1",
    effectivePeriod: { start: "2026-01-01", end: null },
    reuse: "observed_filing_only",
  },
  {
    id: "mandate_rules",
    grain: "mandate_rule",
    supportedKeys: ["mandate_id", "agency_id", "rule_id", "matched"],
    authority: "application_mandate_rules",
    sourceLocator: "site/mandate_rules_bridge.mjs",
    contractId: null,
    version: "v1",
    effectivePeriod: { start: "2026-01-01", end: null },
    reuse: "matched_rule_only",
  },
  {
    id: "lobbying_targets",
    grain: "lobbying_filing_target",
    supportedKeys: ["registration_id", "target_kind", "target_id", "activity_text"],
    authority: "application_lobbying_filings",
    sourceLocator: "entity_resolution/officials/lobby_targets.mjs",
    contractId: "city-clerk-elobbyist",
    version: "v1",
    effectivePeriod: { start: "2026-01-01", end: null },
    reuse: "target_is_not_activity",
  },
  {
    id: "time_cuts",
    grain: "as_of_day",
    supportedKeys: ["as_of_day", "subject_ref", "axis"],
    authority: "application_civic_time",
    sourceLocator: "site/civic_time_ledger.mjs",
    contractId: null,
    version: "v1",
    effectivePeriod: { start: "2026-01-01", end: null },
    reuse: "ledger_day_only",
  },
]);

/**
 * Rows that must stay distinct. A blank is not a withdrawal, and neither is a price.
 */
export const PARTICIPATION_CONTROL = Object.freeze({
  opening_id: TRUCK_OPENING_ID,
  classes: [
    {
      class_id: "1",
      rows: [
        { bidder_id: "north", participation: "priced", price_text: "$100.00" },
        { bidder_id: "south", participation: "priced", price_text: "$90.00" },
        { bidder_id: "east", participation: "blank", price_text: null },
        { bidder_id: "west", participation: "negative", price_text: null },
      ],
    },
    {
      class_id: "2",
      rows: [
        { bidder_id: "north", participation: "priced", price_text: "$80.00" },
        { bidder_id: "south", participation: "withdrawn", price_text: null },
        { bidder_id: "east", participation: "unknown", price_text: null },
      ],
    },
  ],
});

function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function coverageFromCensus(censusRows, surfaceId) {
  const familyId = CENSUS_FAMILY[surfaceId];
  if (!familyId) {
    return { status: "unmeasured", eligible: null, joined: null, excluded: null, censusFamily: null };
  }
  const row = (censusRows || []).find((entry) => entry?.id === familyId);
  if (!row) {
    return { status: "unmeasured", eligible: null, joined: null, excluded: null, censusFamily: familyId };
  }
  return {
    status: row.coverage || "unmeasured",
    eligible: row.eligible ?? null,
    joined: row.joined ?? null,
    excluded: row.excluded ?? null,
    censusFamily: familyId,
  };
}

export function buildResearchDescriptors({ censusRows = [], contracts = [] } = {}) {
  const byId = new Map((contracts || []).filter((row) => row?.id).map((row) => [row.id, row]));
  return SURFACES.map((surface) => {
    const contract = surface.contractId ? byId.get(surface.contractId) || null : null;
    return {
      schema: HANDOFF_SCHEMA,
      id: surface.id,
      grain: surface.grain,
      supportedKeys: [...surface.supportedKeys],
      authority: {
        owner: "application",
        privateOwner: "data_release",
        name: surface.authority,
        status: contract?.status || "module",
      },
      sourceLocator: {
        module: surface.sourceLocator,
        contractId: surface.contractId,
        contractFound: surface.contractId ? Boolean(contract) : null,
      },
      version: surface.version,
      effectivePeriod: { ...surface.effectivePeriod },
      observedCoverage: coverageFromCensus(censusRows, surface.id),
      reuse: {
        permission: surface.reuse,
        feed: "disabled",
      },
    };
  });
}

/** Board-project surface, for the installed project-link tool. */
export function boardProjectSurface(options = {}) {
  return buildResearchDescriptors(options).find((row) => row.id === "board_projects");
}

/**
 * A descriptor written before this schema still reads when identity and keys
 * are present. A present schema that is not this one, or a v1 row missing a
 * required field, fails closed. Absent input fails closed.
 */
export function readResearchDescriptor(input) {
  if (input == null) return { ok: false, reason: "absent_input", descriptor: null };
  if (!isPlainObject(input)) return { ok: false, reason: "unreadable_input", descriptor: null };
  const legacy = input.schema == null;
  if (!legacy && input.schema !== HANDOFF_SCHEMA) {
    return { ok: false, reason: "unsupported_schema", descriptor: null };
  }
  const required = legacy
    ? ["id", "grain", "supportedKeys"]
    : ["id", "grain", "supportedKeys", "authority", "sourceLocator", "version", "effectivePeriod", "observedCoverage", "reuse"];
  for (const field of required) {
    if (input[field] == null) return { ok: false, reason: "absent_field", field, descriptor: null };
  }
  if (!Array.isArray(input.supportedKeys) || input.supportedKeys.length === 0) {
    return { ok: false, reason: "absent_field", field: "supportedKeys", descriptor: null };
  }
  const spans = [];
  if (input.spans != null) {
    if (!Array.isArray(input.spans)) return { ok: false, reason: "missing_locator", descriptor: null };
    for (const span of input.spans) {
      const approved = approveSpanReference(span);
      if (!approved.ok) return { ok: false, reason: approved.reason, descriptor: null };
      spans.push(approved.span);
    }
  }
  return {
    ok: true,
    legacy,
    reason: null,
    descriptor: {
      schema: input.schema || null,
      id: input.id,
      grain: input.grain,
      supportedKeys: [...input.supportedKeys],
      version: input.version || null,
      spans,
    },
  };
}

function countParticipation(rows) {
  const counts = { priced: 0, negative: 0, blank: 0, withdrawn: 0, unknown: 0 };
  const list = Array.isArray(rows) ? rows : [];
  if (list.length > 8) return null;
  for (let index = 0; index < 8; index += 1) {
    if (index >= list.length) break;
    const value = list[index]?.participation;
    if (!Object.hasOwn(counts, value)) return null;
    counts[value] += 1;
  }
  return counts;
}

function copyRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const copied = [];
  for (let index = 0; index < 8; index += 1) {
    if (index >= list.length) break;
    const row = list[index];
    copied.push({
      bidder_id: row.bidder_id,
      participation: row.participation,
      price_text: row.price_text ?? null,
    });
  }
  return copied;
}

/**
 * Return the same class rows. Priced, negative, blank, withdrawn and unknown
 * stay separate counts. A class does not inherit another class's bidders.
 */
export function roundTripBidClasses(observation) {
  if (!isPlainObject(observation) || !Array.isArray(observation.classes)) {
    return { ok: false, reason: "absent_input", classes: null };
  }
  if (observation.classes.length > 8) return { ok: false, reason: "unreadable_participation", classes: null };
  const classes = [];
  for (let index = 0; index < 8; index += 1) {
    if (index >= observation.classes.length) break;
    const entry = observation.classes[index];
    const counts = countParticipation(entry?.rows);
    if (!entry?.class_id || !counts) {
      return { ok: false, reason: "unreadable_participation", class_id: entry?.class_id || null, classes: null };
    }
    classes.push({
      class_id: String(entry.class_id),
      priced_bidders: counts.priced,
      participation: counts,
      rows: copyRows(entry.rows),
    });
  }
  return { ok: true, reason: null, opening_id: observation.opening_id || null, classes };
}

function supportedKeySet(surfaceId) {
  const surface = SURFACES.find((row) => row.id === surfaceId);
  return surface ? new Set(surface.supportedKeys) : null;
}

function unauthorized(surfaceId, record) {
  const keys = supportedKeySet(surfaceId);
  if (!keys || !isPlainObject(record)) return "unknown_surface";
  for (const key of Object.keys(record)) {
    if (!keys.has(key)) return "unauthorized_field";
  }
  return null;
}

/**
 * Admit one record at its own grain. Name-only projects, a lobbying target
 * offered as activity, an award spread onto a class that was not observed,
 * a stale authority, and a field outside the descriptor are refused.
 */
export function admitResearchRecord(surfaceId, record, context = {}) {
  if (record == null) return { ok: false, reason: "absent_input" };
  const extra = unauthorized(surfaceId, record);
  if (extra) return { ok: false, reason: extra };
  if (context.authorityStatus === "stale" || record.authority_status === "stale") {
    return { ok: false, reason: "stale_authority" };
  }
  if (surfaceId === "board_projects") {
    if (!record.project_code || record.relation !== REQUEST_PROJECT_RELATION) {
      return { ok: false, reason: "name_only_project" };
    }
    return { ok: true, reason: null, id: `${record.board_id}:${record.tracking_code}:${record.project_code}` };
  }
  if (surfaceId === "lobbying_targets") {
    if (!record.activity_text) return { ok: false, reason: "target_is_not_activity" };
    return { ok: true, reason: null, id: record.registration_id || null };
  }
  if (surfaceId === "bid_classes") {
    const observed = new Set(context.observedClassIds || []);
    if (context.awardClassId && !observed.has(String(context.awardClassId))) {
      return { ok: false, reason: "aggregate_award_unobserved_class" };
    }
    return { ok: true, reason: null, id: `${record.opening_id}:${record.class_id}` };
  }
  if (surfaceId === "mandate_reports") {
    if (record.filing_observed !== true || !record.request_id) {
      return { ok: false, reason: "unsupported_match" };
    }
    return { ok: true, reason: null, id: record.mandate_id || null };
  }
  if (surfaceId === "mandate_rules") {
    if (record.matched !== true || !record.rule_id) return { ok: false, reason: "unsupported_match" };
    return { ok: true, reason: null, id: record.rule_id };
  }
  return { ok: true, reason: null, id: record.request_id || record.edge_id || record.subject_ref || null };
}

export function contractFixtures() {
  const positive = REQUEST_PROJECT_REVIEWED_LINKS[0];
  const refused = REQUEST_PROJECT_REVIEWED_REFUSALS.find((row) => row.refusal_class === "name_similarity_only");
  return {
    participation: PARTICIPATION_CONTROL,
    boardPositive: {
      board_id: positive.board_id,
      tracking_code: positive.tracking_code,
      project_code: positive.project_code,
      managing_agency: positive.managing_agency,
      relation: REQUEST_PROJECT_RELATION,
    },
    boardNameOnly: {
      board_id: refused.board_id,
      tracking_code: refused.tracking_code,
      project_code: null,
      managing_agency: null,
      relation: null,
    },
    mandatePositive: {
      mandate_id: "report-filing-control",
      agency_id: "application",
      request_id: "notice-control",
      filing_observed: true,
    },
    mandateUnsupported: {
      mandate_id: "report-name-only",
      agency_id: "application",
      request_id: null,
      filing_observed: false,
    },
    rulePositive: {
      mandate_id: "rule-control",
      agency_id: "application",
      rule_id: "rule-1",
      matched: true,
    },
    ruleUnsupported: {
      mandate_id: "rule-name-only",
      agency_id: "application",
      rule_id: null,
      matched: false,
    },
  };
}

function readJson(root, relativePath) {
  try {
    const text = readFileSync(join(root, relativePath), "utf8");
    return { ok: true, text, value: JSON.parse(text), bytes: Buffer.byteLength(text) };
  } catch (error) {
    if (error && error.code === "ENOENT") return { ok: false, reason: "absent_input" };
    return { ok: false, reason: "unreadable_input" };
  }
}

function pricedInTally(opening) {
  const classes = opening?.independent_tally?.classes;
  const list = Array.isArray(classes) ? classes : [];
  const priced = { 1: 0, 2: 0 };
  for (let index = 0; index < 8; index += 1) {
    if (index >= list.length) break;
    const rows = Array.isArray(list[index]?.rows) ? list[index].rows : [];
    let count = 0;
    for (let rowIndex = 0; rowIndex < 8; rowIndex += 1) {
      if (rowIndex >= rows.length) break;
      if (rows[rowIndex]?.kind === "priced") count += 1;
    }
    const classId = String(list[index]?.class_id || "");
    if (classId === "1" || classId === "2") priced[classId] = count;
  }
  return priced;
}

function truckControl(root) {
  const batch = readJson(root, "test/fixtures/bid_tabulations/class_batch.json");
  if (!batch.ok) return { ok: false, reason: batch.reason };
  const openings = Array.isArray(batch.value?.openings) ? batch.value.openings : [];
  let opening = null;
  for (let index = 0; index < 8; index += 1) {
    if (index >= openings.length) break;
    if (openings[index]?.opening_id === TRUCK_OPENING_ID) opening = openings[index];
  }
  if (!opening) return { ok: false, reason: "absent_truck_opening" };
  const priced = pricedInTally(opening);
  const differences = [];
  if (priced[1] !== PINNED_TRUCK_PRICED[1]) {
    differences.push({ class_id: "1", expected: PINNED_TRUCK_PRICED[1], actual: priced[1] });
  }
  if (priced[2] !== PINNED_TRUCK_PRICED[2]) {
    differences.push({ class_id: "2", expected: PINNED_TRUCK_PRICED[2], actual: priced[2] });
  }
  return {
    ok: differences.length === 0,
    differences,
    opening_id: opening.opening_id,
    digest: sha256Hex(batch.text),
    bytes: batch.bytes,
  };
}

function checkpoint(reason, completed, nextId) {
  return {
    schema: CHECKPOINT_SCHEMA,
    status: completed.length === 0 ? "refused" : "checkpoint",
    resumable: true,
    reason,
    completedSurfaceIds: completed.map((row) => row.id),
    resumeFrom: nextId,
    preservedRows: completed.length,
  };
}

function limitsFrom(options = {}) {
  return {
    rssBytes: options.rssBytes ?? RESOURCE_LIMITS.rssBytes,
    scratchBytes: options.scratchBytes ?? RESOURCE_LIMITS.scratchBytes,
    sliceMs: options.sliceMs ?? RESOURCE_LIMITS.sliceMs,
    maxSurfaces: options.maxSurfaces ?? SURFACES.length,
    maxInputBytes: options.maxInputBytes ?? RESOURCE_LIMITS.maxInputBytes,
  };
}

/**
 * Pinned replay of the handoff. An induced limit returns a refusal or a
 * resumable checkpoint and keeps completed descriptors.
 */
export function replayResearchHandoff(root, options = {}) {
  const started = performance.now();
  const limits = limitsFrom(options);
  const observedRss = options.observedRssBytes ?? 0;
  const observedScratch = options.observedScratchBytes ?? 0;
  if (observedRss > limits.rssBytes || observedScratch > limits.scratchBytes || limits.maxSurfaces <= 0) {
    const stop = checkpoint(
      observedRss > limits.rssBytes ? "rss_ceiling" : observedScratch > limits.scratchBytes ? "scratch_ceiling" : "surface_budget",
      [],
      SURFACES[0]?.id || null,
    );
    return finish(started, options, limits, { ok: false, ...stop, descriptors: [], differences: [] });
  }

  const census = replayResearchInventory(root, {
    command: "node --test test/research-handoff.test.mjs",
    maxInputBytes: limits.maxInputBytes,
  });
  if (!census.ok && census.reason === "absent_input") {
    return finish(started, options, limits, {
      ok: false,
      status: "unavailable",
      resumable: false,
      reason: "absent_input",
      descriptors: [],
      differences: [],
      inputs: census.inputs || [],
    });
  }

  const contractsFile = readJson(root, "site/data/source_contracts.json");
  if (!contractsFile.ok) {
    return finish(started, options, limits, {
      ok: false,
      status: "unavailable",
      resumable: false,
      reason: contractsFile.reason,
      descriptors: [],
      differences: [],
    });
  }
  if (contractsFile.bytes > limits.maxInputBytes) {
    const stop = checkpoint("input_byte_ceiling", [], SURFACES[0]?.id || null);
    return finish(started, options, limits, { ok: false, ...stop, descriptors: [], differences: [] });
  }

  const contracts = Array.isArray(contractsFile.value?.contracts) ? contractsFile.value.contracts : [];
  const censusRows = census.inventory?.rows || [];
  const built = buildResearchDescriptors({ censusRows, contracts });
  const descriptors = [];
  for (const surface of built) {
    if (descriptors.length >= limits.maxSurfaces) {
      const stop = checkpoint("surface_budget", descriptors, surface.id);
      return finish(started, options, limits, {
        ok: false,
        ...stop,
        descriptors,
        differences: [],
        census,
      });
    }
    if (performance.now() - started > limits.sliceMs) {
      const stop = checkpoint("slice_deadline", descriptors, surface.id);
      return finish(started, options, limits, {
        ok: false,
        ...stop,
        descriptors,
        differences: [],
        census,
      });
    }
    descriptors.push(surface);
  }

  const fixtures = contractFixtures();
  const trip = roundTripBidClasses(fixtures.participation);
  const differences = [];
  if (!trip.ok) differences.push({ check: "participation", reason: trip.reason });
  else {
    const priced = trip.classes.map((row) => row.priced_bidders);
    if (priced[0] !== 2 || priced[1] !== 1) {
      differences.push({ check: "participation_priced", expected: [2, 1], actual: priced });
    }
    const second = trip.classes[1].participation;
    if (second.withdrawn !== 1 || second.unknown !== 1 || trip.classes[0].participation.blank !== 1 || trip.classes[0].participation.negative !== 1) {
      differences.push({ check: "participation_retained", actual: trip.classes.map((row) => row.participation) });
    }
  }

  const trucks = truckControl(root);
  if (!trucks.ok && trucks.reason) differences.push({ check: "truck_control", reason: trucks.reason });
  for (const row of trucks.differences || []) differences.push({ check: "truck_priced", ...row });

  const boardYes = admitResearchRecord("board_projects", fixtures.boardPositive);
  const boardNo = admitResearchRecord("board_projects", fixtures.boardNameOnly);
  const reportYes = admitResearchRecord("mandate_reports", fixtures.mandatePositive);
  const reportNo = admitResearchRecord("mandate_reports", fixtures.mandateUnsupported);
  const ruleYes = admitResearchRecord("mandate_rules", fixtures.rulePositive);
  const ruleNo = admitResearchRecord("mandate_rules", fixtures.ruleUnsupported);
  if (!boardYes.ok) differences.push({ check: "board_positive", reason: boardYes.reason });
  if (boardNo.ok || boardNo.reason !== "name_only_project") differences.push({ check: "board_name_only", reason: boardNo.reason });
  if (!reportYes.ok || !ruleYes.ok) differences.push({ check: "mandate_positive" });
  if (reportNo.ok || ruleNo.ok || reportNo.reason !== "unsupported_match") {
    differences.push({ check: "mandate_unsupported", report: reportNo.reason, rule: ruleNo.reason });
  }

  const stale = admitResearchRecord("prior_cycles", {
    request_id: "r",
    pin: "p",
    agency_name: "a",
    start_date: "2020-01-01",
    cycle_id: "c",
  }, { authorityStatus: "stale" });
  const extra = admitResearchRecord("time_cuts", { as_of_day: "2026-01-01", subject_ref: "s", axis: "valid", note: "no" });
  const award = admitResearchRecord("bid_classes", {
    opening_id: TRUCK_OPENING_ID,
    class_id: "1",
    bidder_id: "north",
    participation: "priced",
    price_text: "$1.00",
    awarded: null,
    responsive: null,
  }, { observedClassIds: ["1"], awardClassId: "9" });
  const target = admitResearchRecord("lobbying_targets", {
    registration_id: "reg",
    target_kind: "agency",
    target_id: "agency",
    activity_text: null,
  });
  if (stale.ok || stale.reason !== "stale_authority") differences.push({ check: "stale_authority", reason: stale.reason });
  if (extra.ok || extra.reason !== "unauthorized_field") differences.push({ check: "unauthorized_field", reason: extra.reason });
  if (award.ok || award.reason !== "aggregate_award_unobserved_class") differences.push({ check: "unobserved_award", reason: award.reason });
  if (target.ok || target.reason !== "target_is_not_activity") differences.push({ check: "lobbying_target", reason: target.reason });

  const inputDigest = census.inputs?.[0] || null;
  return finish(started, options, limits, {
    ok: differences.length === 0 && census.ok === true,
    status: differences.length === 0 && census.ok ? "pass" : "fail",
    resumable: false,
    reason: differences.length === 0 ? null : "handoff_difference",
    descriptors,
    differences,
    censusVerdict: census.verdict,
    inputs: [
      ...(census.inputs || []),
      trucks.digest ? { path: "test/fixtures/bid_tabulations/class_batch.json", sha256: trucks.digest, bytes: trucks.bytes } : null,
      { path: "site/data/source_contracts.json", sha256: sha256Hex(contractsFile.text), bytes: contractsFile.bytes },
    ].filter(Boolean),
    trip,
    inputDigest,
    compared: true,
  });
}

function finish(started, options, limits, result) {
  const elapsedMs = Math.round((performance.now() - started) * 1000) / 1000;
  const rowsCompared = Array.isArray(result.differences) ? 12 : 0;
  return {
    schema: REPLAY_SCHEMA,
    ok: Boolean(result.ok),
    status: result.status,
    resumable: Boolean(result.resumable),
    reason: result.reason || null,
    completedSurfaceIds: result.completedSurfaceIds || null,
    resumeFrom: result.resumeFrom || null,
    preservedRows: result.preservedRows ?? null,
    command: options.command || "node --test test/research-handoff.test.mjs",
    inputs: result.inputs || [],
    rowsCompared: result.compared ? rowsCompared : (result.differences || []).length,
    differences: result.differences || [],
    elapsedMs,
    verdict: result.ok ? "pass" : result.status || "fail",
    cost: {
      elapsedMs,
      inputBytes: (result.inputs || []).reduce((sum, row) => sum + (row.bytes || 0), 0),
      dollarCost: "unknown",
      threads: RESOURCE_LIMITS.threads,
    },
    resource: { limits: RESOURCE_LIMITS, applied: limits },
    descriptors: result.descriptors || [],
    doesNotEstablish: [
      "That a lobbying target is lobbying activity",
      "That a project name is a project code",
      "That an aggregate award belongs to a class that was not observed",
      "Permission to copy a historical join rate onto another population",
    ],
  };
}

function repoRootFromHere() {
  return join(import.meta.dirname, "..");
}

function main() {
  const root = process.env.RESEARCH_HANDOFF_ROOT || repoRootFromHere();
  const induce = process.argv.includes("--induce-limit");
  const result = replayResearchHandoff(root, induce ? { maxSurfaces: 0, command: "node tools/research_handoff.mjs --induce-limit" } : { command: "node tools/research_handoff.mjs" });
  process.stdout.write(`${JSON.stringify({
    schema: result.schema,
    ok: result.ok,
    verdict: result.verdict,
    reason: result.reason,
    rowsCompared: result.rowsCompared,
    differences: result.differences,
    elapsedMs: result.elapsedMs,
    inputs: result.inputs,
    surfaces: (result.descriptors || []).map((row) => ({
      id: row.id,
      grain: row.grain,
      coverage: row.observedCoverage?.status,
      reuse: row.reuse?.permission,
    })),
    resumable: result.resumable,
    preservedRows: result.preservedRows,
    doesNotEstablish: result.doesNotEstablish,
  })}\n`);
  process.exit(result.ok ? 0 : 1);
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) main();

export const HISTORICAL_INPUT = HISTORICAL_RECEIPT_REL;

/** Families a clause comparison may cover. Each input still names its own version. */
export const COMPARISON_FAMILIES = Object.freeze([
  "board_answers",
  "environmental_exchanges",
  "prior_purchases",
  "class_evidence",
  "dated_intent",
]);

const SPAN_DIGEST = /^[a-f0-9]{64}$/;

/**
 * An optional span on a research descriptor. Absent spans stay valid.
 * A present span needs a digest, a locator, and a versioned availability.
 * The passage text stays at the locator.
 */
export function approveSpanReference(span) {
  if (span == null) return { ok: false, reason: "missing_locator", span: null };
  if (!isPlainObject(span)) return { ok: false, reason: "unreadable_input", span: null };
  const locator = span.locator;
  if (!isPlainObject(locator) || !locator.path || !locator.pointer) {
    return { ok: false, reason: "missing_locator", span: null };
  }
  if (!SPAN_DIGEST.test(String(span.digest || ""))) {
    return { ok: false, reason: "missing_digest", span: null };
  }
  const availability = span.availability;
  if (!isPlainObject(availability) || !availability.version) {
    return { ok: false, reason: "missing_availability", span: null };
  }
  return {
    ok: true,
    reason: null,
    span: {
      digest: span.digest,
      locator: { path: String(locator.path), pointer: String(locator.pointer) },
      role: span.role ? String(span.role) : null,
      availability: { version: String(availability.version), status: availability.status || "retained" },
    },
  };
}
