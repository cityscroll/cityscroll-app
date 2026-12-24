/**
 * Read-only census of public research consumers and evidence boundaries.
 *
 * Replays the frozen historical bid-tabulation receipt. Eligible counts stay
 * separate from joined counts. A restricted historical subset rate is never
 * copied onto modern notices or a disabled population.
 */

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const INVENTORY_SCHEMA = "cityscroll.research_consumer_inventory.v1";
export const REPLAY_SCHEMA = "cityscroll.research_inventory_replay.v1";
export const CHECKPOINT_SCHEMA = "cityscroll.research_inventory_checkpoint.v1";

export const HISTORICAL_RECEIPT_REL =
  "site/data/bid_tabulation_sources/verification_receipts/bid_tabulations_historical_2026-07-30.json";

/** Shared publication limits for this census. One thread, no upgrade. */
export const RESOURCE_LIMITS = Object.freeze({
  threads: 1,
  rssBytes: 2 * 1024 * 1024 * 1024,
  scratchBytes: 1 * 1024 * 1024 * 1024,
  sliceMs: 20 * 60 * 1000,
  minFreeDiskRatio: 0.2,
  maxInputBytes: 8 * 1024 * 1024,
});

export const PINNED_JOINS = Object.freeze({
  historical_857_prefix_subset: { joined: 2127, eligible: 3180 },
  historical_notices_strict: { joined: 2158, eligible: 23804 },
  modern_notices_strict: { joined: 0, eligible: 7254 },
});

const RATE_KEYS = Object.freeze([
  "historical_857_prefix_subset",
  "historical_notices_strict",
  "modern_notices_strict",
  "historical_solicitation_strict",
  "historical_award_strict",
]);

const DISABLED_POPULATIONS = new Set([
  "modern_notices_strict",
  "historical_857_prefix_subset",
  "historical_notices_strict",
  "historical_solicitation_strict",
  "historical_award_strict",
]);

/**
 * One row per research family. Status is what this repository can show
 * without a sibling checkout or a new download.
 */
const FAMILY_CATALOG = Object.freeze([
  {
    id: "prior_cycles",
    vocabulary: "prior_cycles",
    label: "Prior procurement cycles",
    module: "worker/src/lib/prior_cycle.mjs",
    publicOwner: "application",
    privateOwner: "data_release",
    shippedStatus: "shipped",
    uiActions: ["as_of_navigation"],
    apiFields: ["cycle_id", "effective_interval"],
    exportRights: "compact_reference_only",
    filters: ["cycle"],
    transforms: ["prior_cycle_identity"],
    exampleId: "prior-cycle-module",
    reuse: 3,
    timeSaved: 2,
    marginalCost: "unknown",
  },
  {
    id: "procurement_classes",
    vocabulary: "procurement_classes",
    label: "Procurement classes",
    module: "worker/src/lib/bid_class_batch.mjs",
    publicOwner: "application",
    privateOwner: "data_release",
    shippedStatus: "measured_offline",
    uiActions: ["analytical_drill_through"],
    apiFields: ["class_id", "priced_bidder_count"],
    exportRights: "not_admitted_for_historical_feed",
    filters: ["solicitation", "award", "class"],
    transforms: ["class_grain"],
    exampleId: "historical_solicitation_strict",
    reuse: 3,
    timeSaved: 3,
    marginalCost: "unknown",
  },
  {
    id: "relationships",
    vocabulary: "relationships",
    label: "Typed relationships",
    module: "site/research_discovery.mjs",
    publicOwner: "application",
    privateOwner: "data_release",
    shippedStatus: "shipped",
    uiActions: ["check_connection_evidence"],
    apiFields: ["relation_direction", "evidence_path"],
    exportRights: "admitted_links_only",
    filters: ["relationship_type"],
    transforms: ["research_discovery_family"],
    exampleId: "evidence",
    reuse: 3,
    timeSaved: 2,
    marginalCost: "low",
    repeatHandler: "site/app/search-share.mjs",
  },
  {
    id: "repeated_clauses",
    vocabulary: "repeated_clauses",
    label: "Repeated clauses",
    module: "site/research_package.mjs",
    publicOwner: "application",
    privateOwner: "data_release",
    shippedStatus: "implemented_without_installed_evidence",
    uiActions: ["package_reference"],
    apiFields: ["observation_id"],
    exportRights: "compact_reference_only",
    filters: [],
    transforms: ["research_package_v1"],
    exampleId: "research-package-byte-cap",
    reuse: 2,
    timeSaved: 1,
    marginalCost: "unknown",
  },
  {
    id: "obligations",
    vocabulary: "obligations",
    label: "Obligations",
    module: "site/mandate_contracts_bridge.mjs",
    publicOwner: "application",
    privateOwner: "data_release",
    shippedStatus: "shipped",
    uiActions: ["mandate_bridge"],
    apiFields: ["mandate_id"],
    exportRights: "existing_bridge_only",
    filters: ["mandate"],
    transforms: ["mandate_contract_bridge"],
    exampleId: "mandate-bridge",
    reuse: 2,
    timeSaved: 2,
    marginalCost: "unknown",
  },
  {
    id: "sites",
    vocabulary: "sites",
    label: "Sites",
    module: "warehouse/lib/community_board_request_project_links.mjs",
    publicOwner: "application",
    privateOwner: "data_release",
    shippedStatus: "shipped",
    uiActions: ["project_link"],
    apiFields: ["project_id", "board_id"],
    exportRights: "verified_links_only",
    filters: ["site"],
    transforms: ["project_link_register"],
    exampleId: "board-project-link",
    reuse: 2,
    timeSaved: 2,
    marginalCost: "unknown",
  },
  {
    id: "time",
    vocabulary: "time",
    label: "Time and as-of cuts",
    module: "site/civic_time_ledger.mjs",
    publicOwner: "application",
    privateOwner: "data_release",
    shippedStatus: "shipped",
    uiActions: ["look_as_of_day"],
    apiFields: ["as_of_day", "knowledge_date"],
    exportRights: "ledger_contract",
    filters: ["as_of"],
    transforms: ["civic_time_ledger"],
    exampleId: "civic-time-ledger",
    reuse: 3,
    timeSaved: 3,
    marginalCost: "low",
  },
  {
    id: "cohorts",
    vocabulary: "cohorts",
    label: "Comparison cohorts",
    module: "site/analytical_projection_contract.mjs",
    publicOwner: "application",
    privateOwner: "data_release",
    shippedStatus: "shipped",
    uiActions: ["compare_related_contracts"],
    apiFields: ["fact", "dimension", "measure"],
    exportRights: "projection_contract",
    filters: ["agency", "period", "procurement_method"],
    transforms: ["analytical_projection_v1"],
    exampleId: "historical_857_prefix_subset",
    reuse: 3,
    timeSaved: 3,
    marginalCost: "low",
  },
  {
    id: "missingness",
    vocabulary: "missingness",
    label: "Missingness and exclusions",
    module: "site/derived_feature_rollup.mjs",
    publicOwner: "application",
    privateOwner: "data_release",
    shippedStatus: "measured_offline",
    uiActions: ["unknown_dimension_label"],
    apiFields: ["eligible", "joined", "excluded"],
    exportRights: "counts_only",
    filters: ["population"],
    transforms: ["eligible_versus_joined"],
    exampleId: "unjoinable_modern_pin",
    reuse: 3,
    timeSaved: 3,
    marginalCost: "low",
  },
]);

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

export function fileDigest(root, relativePath) {
  const absolute = join(root, relativePath);
  let info;
  try {
    info = statSync(absolute);
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
  if (!info.isFile()) return null;
  const bytes = readFileSync(absolute);
  return {
    path: relativePath,
    sha256: sha256Hex(bytes),
    bytes: bytes.length,
  };
}

/**
 * Read a historical receipt. Missing or unusable inputs fail closed.
 * A receipt that predates schema_version still reads when the pinned rates exist.
 */
export function readHistoricalReceipt(root, relativePath = HISTORICAL_RECEIPT_REL) {
  const digest = fileDigest(root, relativePath);
  if (!digest) {
    return {
      ok: false,
      reason: "absent_input",
      path: relativePath,
    };
  }
  if (digest.bytes > RESOURCE_LIMITS.maxInputBytes) {
    return {
      ok: false,
      reason: "input_over_byte_ceiling",
      path: relativePath,
      digest,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(root, relativePath), "utf8"));
  } catch {
    return { ok: false, reason: "unreadable_input", path: relativePath, digest };
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.join_measurement)) {
    return { ok: false, reason: "unsupported_shape", path: relativePath, digest };
  }
  const rates = parsed.join_measurement.rates;
  if (!isPlainObject(rates)) {
    return { ok: false, reason: "absent_rates", path: relativePath, digest };
  }
  return {
    ok: true,
    path: relativePath,
    digest,
    receipt: parsed,
    legacy: parsed.schema_version == null,
  };
}

function populationFromRate(id, rate) {
  if (!isPlainObject(rate)) return null;
  const joined = rate.joined;
  const eligible = rate.total;
  if (!Number.isInteger(joined) || !Number.isInteger(eligible) || eligible < 0 || joined < 0) {
    return null;
  }
  if (joined > eligible) return null;
  return {
    id,
    eligible,
    joined,
    excluded: eligible - joined,
    rate: eligible === 0 ? null : joined / eligible,
    feed: "disabled",
    measured: true,
  };
}

export function populationsFromReceipt(receipt) {
  const rates = receipt?.join_measurement?.rates;
  if (!isPlainObject(rates)) {
    return { ok: false, reason: "absent_rates", populations: {} };
  }
  const populations = {};
  for (const id of RATE_KEYS) {
    const row = populationFromRate(id, rates[id]);
    if (!row) return { ok: false, reason: "unmeasured_population", population: id, populations: {} };
    populations[id] = row;
  }
  const productRule = String(receipt?.update_cadence?.product_rule || "");
  const disabled = /disabled/i.test(productRule) || receipt?.join_measurement?.verdict != null;
  return { ok: true, disabled: Boolean(disabled), populations };
}

export function matchesPinnedJoins(populations) {
  const differences = [];
  for (const [id, expected] of Object.entries(PINNED_JOINS)) {
    const actual = populations[id];
    if (!actual || actual.joined !== expected.joined || actual.eligible !== expected.eligible) {
      differences.push({
        population: id,
        expected,
        actual: actual
          ? { joined: actual.joined, eligible: actual.eligible }
          : null,
      });
    }
  }
  return differences;
}

/**
 * Refuse to copy a historical subset join rate onto another population.
 * Disabled populations keep their own measured counts and never inherit a rate.
 */
export function coverageForPopulation(populations, populationId, { applyRateFrom = null } = {}) {
  const target = populations?.[populationId];
  if (!target) {
    return { ok: false, reason: "unknown_population", population: populationId };
  }
  if (applyRateFrom) {
    return {
      ok: false,
      reason: "rate_transfer_refused",
      population: populationId,
      applyRateFrom,
      feed: "disabled",
    };
  }
  if (DISABLED_POPULATIONS.has(populationId)) {
    return {
      ok: true,
      population: populationId,
      eligible: target.eligible,
      joined: target.joined,
      excluded: target.excluded,
      rate: target.rate,
      rateSource: populationId,
      transferred: false,
      feed: "disabled",
      inheritedFromDisabled: false,
    };
  }
  return { ok: false, reason: "population_not_in_census", population: populationId };
}

function moduleStatus(root, family) {
  const digest = fileDigest(root, family.module);
  if (!digest) {
    return { status: "absent", modulePresent: false, moduleBytes: 0, moduleSha256: null };
  }
  return {
    status: family.shippedStatus,
    modulePresent: true,
    moduleBytes: digest.bytes,
    moduleSha256: digest.sha256,
  };
}

/** Catalog ceiling. The frozen family list is smaller; ranking never walks an open input. */
const FAMILY_RANK_BOUND = 16;

function gapWeight(row) {
  if (row.marginalCost === "unknown" || row.coverage === "unknown") return null;
  const cost = row.marginalCost === "low" ? 1 : 3;
  return (row.reuse * row.timeSaved * (row.coverage === "measured" ? 2 : 1)) / cost;
}

function gapBefore(left, right) {
  if (left.weight == null && right.weight == null) return left.index < right.index;
  if (left.weight == null) return false;
  if (right.weight == null) return true;
  if (left.weight !== right.weight) return left.weight > right.weight;
  return left.index < right.index;
}

export function rankGaps(rows) {
  if (rows.length > FAMILY_RANK_BOUND) {
    throw new Error(`research inventory ranks at most ${FAMILY_RANK_BOUND} families`);
  }
  const placed = [];
  for (let index = 0; index < 16; index += 1) {
    if (index >= rows.length) break;
    const entry = { row: rows[index], index, weight: gapWeight(rows[index]) };
    let slot = placed.length;
    for (let cursor = 0; cursor < 16; cursor += 1) {
      if (cursor >= placed.length) break;
      if (gapBefore(entry, placed[cursor])) {
        slot = cursor;
        break;
      }
    }
    placed.splice(slot, 0, entry);
  }
  const ranked = [];
  for (let rank = 0; rank < 16; rank += 1) {
    if (rank >= placed.length) break;
    const entry = placed[rank];
    ranked.push({ ...entry.row, gapRank: rank + 1, gapScore: entry.weight });
  }
  return ranked;
}

function workingExample(receipt, familyId) {
  const cases = receipt?.field_cases || {};
  if (familyId === "cohorts") {
    return {
      id: "historical_857_prefix_subset",
      pin: cases.joined_agency_prefix_pin || null,
      note: "Restricted historical subset. Not a modern coverage rate.",
    };
  }
  if (familyId === "missingness") {
    return {
      id: "unjoinable_modern_pin",
      pin: cases.unjoinable_modern_pin || null,
      note: "Modern notice with no historical bid join.",
    };
  }
  if (familyId === "procurement_classes") {
    return {
      id: "class_rates_measured_separately",
      note: "Solicitation and award strict rates stay on their own denominators.",
    };
  }
  return { id: familyId, note: "Module presence is the working example. Coverage is not inferred from the historical subset." };
}

function costRecord(population) {
  if (!population) {
    return { kind: "unknown", rowsRead: null, dollarCost: "unknown" };
  }
  return {
    kind: "measured",
    rowsRead: population.eligible,
    joinedRows: population.joined,
    dollarCost: "unknown",
  };
}

export function buildInventoryRows(root, receipt) {
  const parsed = populationsFromReceipt(receipt);
  const populations = parsed.ok ? parsed.populations : {};
  const rows = [];
  for (const family of FAMILY_CATALOG) {
    const presence = moduleStatus(root, family);
    const populationId = PINNED_JOINS[family.exampleId] ? family.exampleId : null;
    const population = populationId ? populations[populationId] : null;
    const coverage = population ? "measured" : presence.modulePresent ? "unmeasured" : "unknown";
    rows.push({
      id: family.id,
      vocabulary: family.vocabulary,
      label: family.label,
      status: presence.status,
      publicOwner: family.publicOwner,
      privateOwner: family.privateOwner,
      module: family.module,
      moduleSha256: presence.moduleSha256,
      transforms: family.transforms,
      filters: family.filters,
      uiActions: family.uiActions,
      apiFields: family.apiFields,
      exportRights: family.exportRights,
      eligible: population ? population.eligible : null,
      joined: population ? population.joined : null,
      excluded: population ? population.excluded : null,
      coverage,
      cost: costRecord(population),
      example: workingExample(receipt, family.id),
      reuse: family.reuse,
      timeSaved: family.timeSaved,
      marginalCost: family.marginalCost,
      feed: "disabled",
      repeatComputation: Boolean(family.repeatHandler),
    });
  }
  return rankGaps(rows);
}

export function findRepeatComputations(receipt, sourceContract = null) {
  const repeats = [];
  const receiptRates = receipt?.join_measurement?.rates;
  const contractRates = sourceContract?.join_measurement?.rates;
  if (isPlainObject(receiptRates) && isPlainObject(contractRates)) {
    for (const id of RATE_KEYS) {
      const left = receiptRates[id];
      const right = contractRates[id];
      if (!isPlainObject(left) || !isPlainObject(right)) continue;
      if (left.joined === right.joined && left.total === right.total) {
        repeats.push({
          id: `join_rate:${id}`,
          kind: "same_measurement_recorded_twice",
          owners: ["verification_receipt", "source_contract"],
          joined: left.joined,
          eligible: left.total,
          recomputed: false,
        });
      }
    }
  }
  repeats.push({
    id: "share_export_print",
    kind: "shared_handler",
    owners: ["application"],
    module: "site/app/search-share.mjs",
    families: ["share", "export", "print"],
    recomputed: false,
  });
  return repeats;
}

export function historicalContractStatus(sourceContracts) {
  const list = Array.isArray(sourceContracts?.contracts)
    ? sourceContracts.contracts
    : Array.isArray(sourceContracts)
      ? sourceContracts
      : [];
  const match = list.find((entry) => entry && entry.id === "bid-tabulations-historical");
  if (!match) return { found: false, status: "unknown", enabled: false };
  return {
    found: true,
    status: match.status || "unknown",
    enabled: match.status === "enabled",
  };
}

function limitsFrom(options = {}) {
  return {
    rssBytes: options.rssBytes ?? RESOURCE_LIMITS.rssBytes,
    scratchBytes: options.scratchBytes ?? RESOURCE_LIMITS.scratchBytes,
    sliceMs: options.sliceMs ?? RESOURCE_LIMITS.sliceMs,
    maxFamilies: options.maxFamilies ?? FAMILY_CATALOG.length,
    maxInputBytes: options.maxInputBytes ?? RESOURCE_LIMITS.maxInputBytes,
  };
}

function checkpoint(reason, completed, nextId) {
  return {
    schema: CHECKPOINT_SCHEMA,
    status: completed.length === 0 ? "refused" : "checkpoint",
    resumable: true,
    reason,
    completedFamilyIds: completed.map((row) => row.id),
    resumeFrom: nextId,
    preservedRows: completed.length,
  };
}

/**
 * Pinned replay. An induced resource limit returns a refusal or a resumable
 * checkpoint and does not drop completed rows.
 */
export function replayResearchInventory(root, options = {}) {
  const started = performance.now();
  const limits = limitsFrom(options);
  const observedRss = options.observedRssBytes ?? 0;
  const observedScratch = options.observedScratchBytes ?? 0;
  if (observedRss > limits.rssBytes || observedScratch > limits.scratchBytes || limits.maxFamilies <= 0) {
    const stop = checkpoint(
      observedRss > limits.rssBytes
        ? "rss_ceiling"
        : observedScratch > limits.scratchBytes
          ? "scratch_ceiling"
          : "family_budget",
      [],
      FAMILY_CATALOG[0]?.id || null,
    );
    return finishReplay(root, options, started, {
      ok: false,
      ...stop,
      inventory: null,
    });
  }

  const loaded = readHistoricalReceipt(root, options.receiptPath || HISTORICAL_RECEIPT_REL);
  if (!loaded.ok) {
    return finishReplay(root, options, started, {
      ok: false,
      status: "unavailable",
      resumable: false,
      reason: loaded.reason,
      inventory: null,
      input: loaded.digest || null,
    });
  }
  if (loaded.digest.bytes > limits.maxInputBytes) {
    const stop = checkpoint("input_byte_ceiling", [], FAMILY_CATALOG[0]?.id || null);
    return finishReplay(root, options, started, { ok: false, ...stop, inventory: null, input: loaded.digest });
  }

  const parsed = populationsFromReceipt(loaded.receipt);
  if (!parsed.ok) {
    return finishReplay(root, options, started, {
      ok: false,
      status: "unavailable",
      resumable: false,
      reason: parsed.reason,
      inventory: null,
      input: loaded.digest,
    });
  }

  const contractDigest = fileDigest(root, "site/data/source_contracts.json");
  let sourceContract = null;
  let contractDocument = null;
  if (contractDigest && contractDigest.bytes <= limits.maxInputBytes) {
    try {
      contractDocument = JSON.parse(readFileSync(join(root, "site/data/source_contracts.json"), "utf8"));
      const list = contractDocument.contracts || contractDocument;
      sourceContract = (Array.isArray(list) ? list : []).find((entry) => entry?.id === "bid-tabulations-historical") || null;
    } catch {
      sourceContract = null;
    }
  }

  const feed = historicalContractStatus(contractDocument || { contracts: sourceContract ? [sourceContract] : [] });
  const rows = [];
  for (const family of FAMILY_CATALOG) {
    if (rows.length >= limits.maxFamilies) {
      const stop = checkpoint("family_budget", rows, family.id);
      return finishReplay(root, options, started, {
        ok: false,
        ...stop,
        inventory: partialInventory(loaded, parsed, rows, feed),
        input: loaded.digest,
        populations: parsed.populations,
      });
    }
    if (performance.now() - started > limits.sliceMs) {
      const stop = checkpoint("slice_deadline", rows, family.id);
      return finishReplay(root, options, started, {
        ok: false,
        ...stop,
        inventory: partialInventory(loaded, parsed, rows, feed),
        input: loaded.digest,
        populations: parsed.populations,
      });
    }
    const built = buildInventoryRows(root, loaded.receipt).find((row) => row.id === family.id);
    rows.push(built);
  }

  const differences = matchesPinnedJoins(parsed.populations);
  const modern = coverageForPopulation(parsed.populations, "modern_notices_strict");
  const subset = coverageForPopulation(parsed.populations, "historical_857_prefix_subset");
  const overall = coverageForPopulation(parsed.populations, "historical_notices_strict");
  const transfer = coverageForPopulation(parsed.populations, "modern_notices_strict", {
    applyRateFrom: "historical_857_prefix_subset",
  });
  const ranked = rankGaps(rows);
  const inventory = {
    schema: INVENTORY_SCHEMA,
    historicalFeed: {
      contractId: "bid-tabulations-historical",
      status: feed.status,
      enabled: feed.enabled,
      productRule: loaded.receipt.update_cadence?.product_rule || null,
    },
    populations: {
      historical_857_prefix_subset: subset,
      historical_notices_strict: overall,
      modern_notices_strict: modern,
    },
    rateTransferRefused: transfer.ok === false && transfer.reason === "rate_transfer_refused",
    owners: {
      public: ["application"],
      private: ["data_release"],
    },
    repeatComputations: findRepeatComputations(loaded.receipt, sourceContract),
    rows: ranked,
    costs: {
      measured: ["eligible_counts", "joined_counts", "input_bytes"],
      unknown: ["dollar_cost", "marginal_serving_cost"],
    },
    legacyRead: loaded.legacy,
  };

  return finishReplay(root, options, started, {
    ok: differences.length === 0 && modern.transferred === false && feed.enabled === false && transfer.ok === false,
    status: differences.length === 0 && feed.enabled === false ? "pass" : "fail",
    resumable: false,
    reason: differences.length === 0 ? null : "pinned_count_mismatch",
    inventory,
    input: loaded.digest,
    populations: parsed.populations,
    differences,
  });
}

function partialInventory(loaded, parsed, rows, feed) {
  return {
    schema: INVENTORY_SCHEMA,
    partial: true,
    historicalFeed: {
      contractId: "bid-tabulations-historical",
      status: feed.status,
      enabled: feed.enabled,
    },
    rows: rankGaps(rows),
    legacyRead: loaded.legacy,
  };
}

function finishReplay(root, options, started, result) {
  const input = result.input;
  const rowsCompared = result.differences
    ? Object.keys(PINNED_JOINS).length
    : 0;
  const elapsedMs = Math.round((performance.now() - started) * 1000) / 1000;
  return {
    schema: REPLAY_SCHEMA,
    ok: Boolean(result.ok),
    status: result.status,
    resumable: Boolean(result.resumable),
    reason: result.reason || null,
    completedFamilyIds: result.completedFamilyIds || null,
    resumeFrom: result.resumeFrom || null,
    preservedRows: result.preservedRows ?? null,
    command: options.command || "node --test test/research-inventory.test.mjs",
    inputs: input ? [input] : [],
    rowsCompared,
    differences: result.differences || [],
    elapsedMs,
    verdict: result.ok ? "pass" : result.status || "fail",
    cost: {
      elapsedMs,
      inputBytes: input?.bytes ?? 0,
      dollarCost: "unknown",
      threads: RESOURCE_LIMITS.threads,
    },
    resource: {
      limits: RESOURCE_LIMITS,
      applied: limitsFrom(options),
    },
    doesNotEstablish: [
      "A live join against current notices",
      "Coverage of any population other than the measured receipt rows",
      "A dollar cost for serving or recomputing the historical feed",
      "Permission to enable the historical bid-tabulation feed",
    ],
    inventory: result.inventory,
  };
}

function repoRootFromHere() {
  return join(import.meta.dirname, "..");
}

function main() {
  const root = process.env.RESEARCH_INVENTORY_ROOT || repoRootFromHere();
  const induce = process.argv.includes("--induce-limit");
  const result = replayResearchInventory(root, induce ? { maxFamilies: 0 } : {});
  process.stdout.write(`${JSON.stringify({
    schema: result.schema,
    ok: result.ok,
    status: result.status,
    verdict: result.verdict,
    rowsCompared: result.rowsCompared,
    differences: result.differences,
    elapsedMs: result.elapsedMs,
    inputs: result.inputs,
    reason: result.reason,
    historicalFeed: result.inventory?.historicalFeed || null,
    populations: result.inventory?.populations || null,
    doesNotEstablish: result.doesNotEstablish,
  })}\n`);
  process.exit(result.ok ? 0 : 1);
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) main();
