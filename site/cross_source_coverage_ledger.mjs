/**
 * Compact reader-facing cross-source coverage ledger for a bounded object.
 *
 * This is a lookup-state projection, not a world-absence claim. A checked
 * no-match stays a snapshot miss; stopped, unknown, and incomplete lookups
 * stay unresolved. AP-06 registered-contract coverage is a separate analytical
 * scope and never becomes a citywide rate here.
 */

import { CROSS_SOURCE_EVIDENCE_SOURCE_LABELS } from "./cross_source_evidence_receipt.mjs";
import defaultAboResidual from "./data/abo_award_residual_lookup.json" with { type: "json" };
import defaultSourceCoverage from "../entity_resolution/source_coverage.json" with { type: "json" };
import { affordanceDestinationKind, constellationLink, officialSourceLink } from "./affordance_grammar.mjs";
import { procurementSourceLinkDescriptors } from "./procurement_source_links.mjs";

const MEETING_DECLARED_SOURCES = Object.freeze(["city_record", "community_board"]);

export const CROSS_SOURCE_COVERAGE_LEDGER_SCHEMA = "cityscroll.cross_source_coverage_ledger.v1";
export const CROSS_SOURCE_COVERAGE_LEDGER_VERSION = 1;

export const CROSS_SOURCE_COVERAGE_STATES = Object.freeze([
  "corroborated",
  "checked-no-match",
  "not-checked",
  "ambiguous",
  "unavailable",
  "stale",
  "partial",
  "not-applicable",
]);

const STATE_LABELS = Object.freeze({
  corroborated: "Recorded in this source",
  "checked-no-match": "No exact match in this lookup",
  "not-checked": "Lookup not run",
  ambiguous: "Identity is ambiguous",
  unavailable: "Source unavailable",
  stale: "Source snapshot is stale",
  partial: "Partial coverage in this source",
  "not-applicable": "Not applicable to this record",
});

const NYC_PROCUREMENT_SOURCES = Object.freeze([
  "city_record",
  "passport_public_contracts",
  "passport_public_rfx",
  "checkbook_contracts",
  "checkbook_spending",
  "nys_abo_awards",
]);

const NATIVE_PROCUREMENT_SOURCES = Object.freeze([
  "nys_contract_reporter",
  "mta_current_opportunities",
  "mta_bid_results",
  "mta_annual_contracts",
  "mta_cd_awards",
]);

const CHECKBOOK_SOURCES = new Set(["checkbook_contracts", "checkbook_spending"]);
const STOPPED_BRIDGE = /stopped|below_threshold|not_enabled|held/;

function text(value) {
  const result = String(value ?? "").replace(/\s+/g, " ").trim();
  return result || null;
}

function lower(value) {
  return text(value)?.toLowerCase() || null;
}

function sourceName(system) {
  return CROSS_SOURCE_EVIDENCE_SOURCE_LABELS[system] || system || "Source";
}

/**
 * The served read model carries one observation list per shard, so the list
 * holds rows that belong to other objects. Only a row this object names, or
 * one carrying this object's id, says anything about which publishers it is
 * recorded in.
 */
function observationsOfObject(object, observations = []) {
  const refs = new Set(Array.isArray(object?.source_observation_refs) ? object.source_observation_refs : []);
  const objectId = text(object?.procurement_id || object?.meeting_id || object?.object_ref);
  return (Array.isArray(observations) ? observations : []).filter((row) => (
    (row?.source_observation_ref && refs.has(row.source_observation_ref))
    || (objectId && (row?.procurement_id === objectId || row?.meeting_id === objectId))
  ));
}

function isNativeProcurement(object, observations = []) {
  const refs = [
    ...(Array.isArray(object?.source_observation_refs) ? object.source_observation_refs : []),
    ...observationsOfObject(object, observations).map((row) => row?.source_system),
  ];
  return refs.some((ref) => NATIVE_PROCUREMENT_SOURCES.includes(String(ref || "").split(":")[0]));
}

function objectSystems(object = {}, observations = []) {
  const systems = new Set();
  for (const ref of Array.isArray(object.source_observation_refs) ? object.source_observation_refs : []) {
    const system = String(ref || "").split(":")[0]?.toLowerCase();
    if (system) systems.add(system);
  }
  const objectId = text(object.procurement_id || object.meeting_id || object.object_ref);
  for (const observation of Array.isArray(observations) ? observations : []) {
    const system = lower(observation?.source_system);
    const ref = text(observation?.source_observation_ref)
      || (system && text(observation?.source_system_id || observation?.source_id)
        ? `${system}:${text(observation.source_system_id || observation.source_id)}`
        : null);
    const tied = (object.source_observation_refs || []).includes(ref)
      || (objectId && (observation?.procurement_id === objectId || observation?.meeting_id === objectId))
      || (object.source_system && system === lower(object.source_system));
    if (system && tied) systems.add(system);
  }
  if (object.source_system) systems.add(lower(object.source_system));
  return systems;
}

function inventoryRow(sourceCoverage, system) {
  const rows = Array.isArray(sourceCoverage?.sources) ? sourceCoverage.sources : [];
  return rows.find((row) => lower(row?.source_system) === system) || null;
}

function envelopeOf(sourceStatus, system) {
  const value = sourceStatus?.[system];
  if (!value) return null;
  if (typeof value === "string") return { source_system: system, status: lower(value) };
  return { ...value, status: lower(value.status) };
}

function lookupOf(lookups, system) {
  const value = lookups?.[system];
  if (!value || typeof value !== "object") return null;
  const state = lower(value.state || value.status);
  const match = lower(value.match);
  if (state === "stopped" || STOPPED_BRIDGE.test(state || "")) {
    return { state: "not-checked", stopped: true, ...value, as_of: text(value.as_of), basis: text(value.basis) };
  }
  if (CROSS_SOURCE_COVERAGE_STATES.includes(state)) {
    return { state, ...value, as_of: text(value.as_of), basis: text(value.basis) };
  }
  if (match === "ambiguous" || state === "needs_review" || state === "ambiguous") {
    return { state: "ambiguous", ...value, as_of: text(value.as_of), basis: text(value.basis) };
  }
  if (match === "none" || state === "checked" || state === "unknown") {
    return { state: "checked-no-match", ...value, as_of: text(value.as_of), basis: text(value.basis) };
  }
  if (match === "exact" || state === "matched" || state === "corroborated") {
    return { state: "corroborated", ...value, as_of: text(value.as_of), basis: text(value.basis) };
  }
  if (value.checked === false || state === "not-checked" || state === "not_checked") {
    return { state: "not-checked", ...value, as_of: text(value.as_of), basis: text(value.basis) };
  }
  return null;
}

function lookupReceiptOf(receipt, system) {
  const source = Array.isArray(receipt?.sources)
    ? receipt.sources.find((row) => row?.source_system === system)
    : receipt?.sources?.[system];
  if (!source) return null;
  return {
    ...source,
    state: source.applicability === "not-applicable" ? "not-applicable" : source.state,
    as_of: text(source.lookup_as_of),
    vintage: text(source.snapshot_vintage),
    basis: text(source.basis),
  };
}

function aboLookup(aboResidual) {
  const status = lower(aboResidual?.bridge?.status);
  if (!aboResidual) return null;
  if (status === "accepted") return null;
  if (!status || STOPPED_BRIDGE.test(status) || status === "gap") {
    return {
      state: "not-checked",
      stopped: true,
      as_of: text(aboResidual.observed_at),
      basis: text(aboResidual.bridge?.status),
      population: "fixed ABO residual sample",
      vintage: text(aboResidual.observed_at)?.slice(0, 10),
      denominator: Number.isFinite(Number(aboResidual.bridge?.total)) ? Number(aboResidual.bridge.total) : null,
    };
  }
  return { state: "not-checked", stopped: true, as_of: text(aboResidual.observed_at) };
}

function corroborationState(object) {
  const status = lower(object?.checkbook_corroboration?.status);
  if (!status) return null;
  if (status === "corroborated") return { state: "corroborated", basis: text(object.checkbook_corroboration.join_method) };
  if (status === "needs_review") return { state: "ambiguous", basis: text(object.checkbook_corroboration.join_method) };
  if (status === "unknown" || status === "related_instrument") {
    return { state: "checked-no-match", basis: text(object.checkbook_corroboration.join_method) };
  }
  return null;
}

function crosswalkState(object, crosswalk, system) {
  if (!crosswalk || (system !== "passport_public_contracts" && system !== "checkbook_contracts")) return null;
  const metrics = crosswalk.metrics || {};
  const denominator = Number(metrics.checkbook_contracts || metrics.denominator_count);
  const vintage = text(crosswalk.observed_on || crosswalk.generated_at)?.slice(0, 10);
  const population = text(metrics.denominator) || "bounded Checkbook ↔ PASSPort crosswalk";
  const contractIds = new Set((object?.identity_keys?.contract_ids || [])
    .map((value) => String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "")));
  const pins = new Set((object?.identity_keys?.epins || [])
    .map((value) => String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "")));
  const rows = Array.isArray(crosswalk.rows) ? crosswalk.rows : [];
  const hits = rows.filter((row) => {
    const checkbook = String(row.checkbook_contract_id || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const passport = String(row.passport_contract_id || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const pin = String(row.checkbook_pin || row.passport_epin || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    return contractIds.has(checkbook) || contractIds.has(passport) || (pin && pins.has(pin));
  });
  if (!hits.length) return null;
  const matched = hits.some((row) => lower(row.status) === "matched");
  const ambiguous = hits.some((row) => lower(row.status) === "ambiguous");
  const state = matched ? "corroborated" : ambiguous ? "ambiguous" : "checked-no-match";
  return {
    state,
    basis: text(hits[0]?.join_method) || "bounded_crosswalk",
    denominator: Number.isFinite(denominator) ? denominator : null,
    vintage,
    population,
  };
}

function meetingOtherState(object, system) {
  if (!object?.meeting_id) return null;
  const home = lower(object.source_system);
  if (!home || home === system) return null;
  const join = lower(object.join_status || object.meeting_join?.status || object.community_board_source_join?.status);
  if (join === "matched" || join === "official") return { state: "corroborated", basis: "exact_board_date_publisher_identifier" };
  if (join === "ambiguous") return { state: "ambiguous", basis: "exact_board_date_publisher_identifier" };
  if (join === "unknown" || join === "held" || join === "not_applicable") {
    return { state: "not-checked", basis: text(object.join_status) };
  }
  return null;
}

function declaredSources(kind, object, observations) {
  if (kind === "meeting") return [...MEETING_DECLARED_SOURCES];
  if (isNativeProcurement(object, observations)) return [...NATIVE_PROCUREMENT_SOURCES];
  const systems = objectSystems(object, observations);
  const nycPresent = NYC_PROCUREMENT_SOURCES.some((source) => source !== "nys_abo_awards" && systems.has(source));
  if (systems.has("checkbook_nycha_contracts") && !nycPresent) {
    return ["checkbook_nycha_contracts"];
  }
  const declared = [...NYC_PROCUREMENT_SOURCES];
  const lookupAbo = Array.isArray(object?.procurement_source_lookup_receipt?.sources)
    && object.procurement_source_lookup_receipt.sources.find((row) => row.source_system === "nys_abo_awards");
  if (lookupAbo?.applicability === "not-applicable") {
    return declared.filter((source) => source !== "nys_abo_awards");
  }
  if (systems.has("checkbook_nycha_contracts")) declared.push("checkbook_nycha_contracts");
  return declared;
}

function classifySource({
  system,
  present,
  envelope,
  inventory,
  lookup,
  corroboration,
  crosswalk,
  meetingJoin,
}) {
  if (lookup?.state) return lookup;
  if (present) return { state: "corroborated" };
  if (envelope?.status === "unavailable") return { state: "unavailable" };
  if (envelope?.status === "stale") return { state: "stale" };
  const live = lower(inventory?.dual_write?.after || inventory?.live_observation?.status);
  if (!present && live === "stale") return { state: "stale" };
  if (!present && (live === "empty-declared-live")) return { state: "unavailable" };
  if (corroboration && CHECKBOOK_SOURCES.has(system)) return corroboration;
  if (crosswalk) return crosswalk;
  if (meetingJoin) return meetingJoin;
  return { state: "not-checked" };
}

/**
 * Project EBCG-01 measured coverage only when a named population and vintage exist.
 * Partial populations stay partial; a missing denominator never becomes a rate.
 */
export function measuredCoverageFromInventory(sourceCoverage) {
  const measurement = sourceCoverage?.measurement;
  const covered = Number(measurement?.after?.covered);
  const total = Number(measurement?.after?.total);
  const vintage = text(measurement?.observed_at);
  const population = text(measurement?.unit);
  if (!Number.isFinite(covered) || !Number.isFinite(total) || total <= 0 || !vintage || !population) {
    return null;
  }
  const partial = Number(measurement?.by_status?.partial) > 0;
  return Object.freeze({
    scope: "source_coverage",
    covered,
    total,
    rate: Number((covered / total).toFixed(4)),
    vintage,
    population,
    partial,
    basis: text(measurement.after?.basis) || text(measurement.basis),
  });
}

function ap06Scope(registeredContractCoverage) {
  if (!registeredContractCoverage || typeof registeredContractCoverage !== "object") return null;
  const exact = Number(registeredContractCoverage.exact ?? registeredContractCoverage.city_record_matched_contract_count);
  const none = Number(registeredContractCoverage.none ?? registeredContractCoverage.city_record_unmatched_contract_count);
  const missingPin = Number(
    registeredContractCoverage.cannot_evaluate_missing_pin
      ?? registeredContractCoverage.city_record_missing_pin_contract_count,
  );
  const denominator = Number(
    registeredContractCoverage.denominator
      ?? registeredContractCoverage.city_record_eligible_contract_count
      ?? registeredContractCoverage.eligible,
  );
  const vintage = text(registeredContractCoverage.vintage || registeredContractCoverage.observed_at);
  const population = text(registeredContractCoverage.population)
    || "registered Checkbook expense contracts";
  if (![exact, none, missingPin, denominator].every(Number.isFinite) || !vintage) return null;
  return Object.freeze({
    scope: "ap06_registered_contracts",
    exact,
    none,
    cannot_evaluate_missing_pin: missingPin,
    denominator,
    vintage,
    population,
    citywide: false,
  });
}

function sourceRow({
  system,
  classification,
  link,
  envelope,
  inventory,
}) {
  const lookupAsOf = text(classification.as_of);
  const vintage = text(classification.vintage) || text(inventory?.live_observation?.measured_at)?.slice(0, 10);
  // Inventory is a health/census view, not proof that this lookup searched
  // that population. Only an explicit lookup receipt or bounded lookup
  // supplies a denominator for a negative result.
  const denominator = Number.isFinite(Number(classification.denominator))
    ? Number(classification.denominator) : null;
  const population = text(classification.population)
    || (denominator != null ? text(inventory?.id) && `${sourceName(system)} retained observations` : null);
  const unresolved = ["not-checked", "ambiguous", "unavailable", "stale", "partial"].includes(classification.state);
  return Object.freeze({
    source_system: system,
    source_name: sourceName(system),
    state: classification.state,
    state_label: STATE_LABELS[classification.state],
    lookup_as_of: lookupAsOf,
    vintage: vintage || null,
    lookup_basis: text(classification.basis) || null,
    denominator,
    population,
    stopped: Boolean(classification.stopped),
    unresolved,
    envelope_status: envelope?.status || null,
    record_href: link?.record_href || null,
    official_href: link?.official_href || null,
    official_label: link?.official_label || null,
    search_href: link?.search_href || null,
    search_label: link?.search_label || null,
  });
}

/**
 * Build one compact ledger for a procurement or meeting object.
 */
export function buildCrossSourceCoverageLedger({
  object = {},
  observations = [],
  sourceStatus = {},
  sourceCoverage,
  lookups = {},
  lookupReceipt = null,
  aboResidual,
  crosswalk = null,
  registeredContractCoverage = null,
  kind = null,
} = {}) {
  const objectKind = kind
    || (object.meeting_id ? "meeting" : "procurement");
  const objectRef = text(object.procurement_id || object.meeting_id || object.object_ref || object.subject_ref);
  if (!objectRef) return null;
  const coverageInventory = sourceCoverage === undefined && objectKind === "procurement"
    ? defaultSourceCoverage
    : sourceCoverage;
  const residual = aboResidual === undefined && objectKind === "procurement"
    ? defaultAboResidual
    : aboResidual;
  const present = objectSystems(object, observations);
  const corroboration = corroborationState(object);
  const links = objectKind === "procurement"
    ? procurementSourceLinkDescriptors(object, observations, { lookupReceipt })
    : new Map();
  const abo = objectKind === "procurement" ? aboLookup(residual) : null;
  const sources = declaredSources(objectKind, object, observations).map((system) => {
    const envelope = envelopeOf(sourceStatus, system);
    const inventory = inventoryRow(coverageInventory, system);
    const explicit = lookupReceiptOf(lookupReceipt, system)
      || lookupOf(lookups, system)
      || (system === "nys_abo_awards" ? abo : null);
    const classification = classifySource({
      system,
      present: present.has(system) || present.has(system.replace("nys_abo_awards", "abo")),
      envelope,
      inventory,
      lookup: explicit,
      corroboration,
      crosswalk: crosswalkState(object, crosswalk, system),
      meetingJoin: meetingOtherState(object, system),
    });
    return sourceRow({
      system,
      classification,
      link: links.get(system),
      envelope,
      inventory,
    });
  });
  if (!sources.length) return null;
  return Object.freeze({
    schema: CROSS_SOURCE_COVERAGE_LEDGER_SCHEMA,
    version: CROSS_SOURCE_COVERAGE_LEDGER_VERSION,
    object_kind: objectKind,
    object_ref: objectRef,
    sources: Object.freeze(sources),
    measured_coverage: measuredCoverageFromInventory(coverageInventory),
    analytical_scopes: Object.freeze({
      ap06_registered_contracts: ap06Scope(registeredContractCoverage),
    }),
  });
}

function esc(value) {
  return String(value ?? "").replace(/[<>&"']/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

function rateHtml(coverage) {
  if (!coverage || coverage.total == null || !coverage.vintage || !coverage.population) return "";
  const percent = `${(coverage.rate * 100).toFixed(1)}%`;
  const partial = coverage.partial ? " Partial streams remain in the denominator." : "";
  return `<p class="cross-source-coverage-rate" data-coverage-scope="${esc(coverage.scope)}">Importer coverage: ${esc(coverage.covered)} of ${esc(coverage.total)} ${esc(coverage.population)} (${esc(percent)}) as of ${esc(coverage.vintage)}.${esc(partial)}</p>`;
}

function humanizeLookupBasis(value) {
  const raw = text(value);
  if (!raw || raw === "not_applicable" || raw === "none") return null;
  const known = {
    exact_pin: "exact PIN",
    exact_id: "exact ID",
    pin_family: "PIN family",
    contract_id: "contract ID",
  };
  return known[raw] || raw.replace(/_/g, " ");
}

function sourceMeta(source) {
  const basis = humanizeLookupBasis(source.lookup_basis);
  const parts = [
    source.lookup_as_of ? `checked ${source.lookup_as_of}` : null,
    basis ? `matched by ${basis}` : null,
    source.denominator != null && source.population
      ? `${source.denominator} in ${source.population}`
      : (source.vintage ? ["Source snapshot", source.vintage].join(" ") : null),
    source.stopped ? "stopped lookup" : null,
  ].filter(Boolean);
  return parts.join(" · ");
}

/** Render a compact object-view ledger. Empty or incomplete input paints nothing. */
export function renderCrossSourceCoverageLedger(ledger) {
  if (!ledger || !Array.isArray(ledger.sources) || !ledger.sources.length) return "";
  const items = ledger.sources.filter((source) => source.state !== "not-applicable").map((source) => {
    const meta = sourceMeta(source);
    const concrete = source.record_href && officialSourceLink({ href: source.record_href, label: source.source_name, className: "cross-source-coverage-name", escape: esc });
    const name = concrete || `<span class="cross-source-coverage-name">${esc(source.source_name)}</span>`;
    const action = source.official_href
      ? officialSourceLink({ href: source.official_href, label: source.official_label || "Open official record", className: "cross-source-coverage-action", escape: esc })
      : source.search_href
        ? officialSourceLink({ href: source.search_href, label: source.search_label || "Search official source", className: "cross-source-coverage-action", escape: esc })
        : "";
    return `<li class="cross-source-coverage-source" data-source-system="${esc(source.source_system)}" data-coverage-state="${esc(source.state)}" data-unresolved="${source.unresolved ? "1" : "0"}">${name}<span class="cross-source-coverage-state">${esc(source.state_label)}</span>${action}${meta ? `<span class="cross-source-coverage-meta">${esc(meta)}</span>` : ""}</li>`;
  }).join("");
  if (!items) return "";
  return `<section class="node-section node-card cross-source-coverage-ledger" data-cross-source-coverage-ledger="1" aria-labelledby="cross-source-coverage-heading"><h2 id="cross-source-coverage-heading">Source coverage</h2><p class="cross-source-coverage-lead">Official sources checked for this record. A snapshot miss means it was not in the latest sync, not that the agency never issued it.</p><ul class="cross-source-coverage-sources">${items}</ul>${rateHtml(ledger.measured_coverage)}</section>`;
}

export const COVERAGE_READER_PROJECTION_SCHEMA = "cityscroll.coverage_reader_projection.v1";

/** States that change how a reader should treat a nearby money or completeness claim. */
const CLAIM_CONSEQUENTIAL_STATES = Object.freeze(new Set([
  "checked-no-match",
  "unavailable",
  "stale",
  "not-checked",
  "ambiguous",
  "partial",
]));

const PAYMENT_CLAIM_SOURCES = Object.freeze(new Set([
  "checkbook_spending",
]));

const AMOUNT_CLAIM_SOURCES = Object.freeze(new Set([
  "checkbook_contracts",
  "checkbook_nycha_contracts",
]));

const READER_STATE_SUMMARY = Object.freeze({
  corroborated: "recorded",
  "checked-no-match": "no exact match",
  unavailable: "unavailable",
  stale: "stale",
  "not-checked": "not checked",
  ambiguous: "ambiguous",
  partial: "partial",
});

function dayStamp(value) {
  return text(value)?.match(/\d{4}-\d{2}-\d{2}/)?.[0] || null;
}

function observationContext(source) {
  const asOf = dayStamp(source.lookup_as_of);
  const vintage = dayStamp(source.vintage);
  if (asOf && vintage && asOf !== vintage) {
    return `Checked ${asOf}; source as of ${vintage}`;
  }
  if (asOf) return `Checked ${asOf}`;
  if (vintage) return `Source as of ${vintage}`;
  return null;
}

function claimCaveatFor(source) {
  if (!CLAIM_CONSEQUENTIAL_STATES.has(source.state)) return null;
  if (PAYMENT_CLAIM_SOURCES.has(source.source_system)) {
    if (source.state === "unavailable") {
      return Object.freeze({
        claim: "paid_amount",
        source_system: source.source_system,
        state: source.state,
        text: `${source.source_name} could not be retrieved for this contract, so a paid total is not shown as complete.`,
      });
    }
    if (source.state === "checked-no-match") {
      return Object.freeze({
        claim: "paid_amount",
        source_system: source.source_system,
        state: source.state,
        text: `${source.source_name} had no exact payment match in this snapshot. That is a miss in the lookup, not a paid total of zero.`,
      });
    }
    if (source.state === "stale") {
      return Object.freeze({
        claim: "paid_amount",
        source_system: source.source_system,
        state: source.state,
        text: `${source.source_name} is stale for this contract, so any paid total may be incomplete.`,
      });
    }
    if (source.state === "not-checked") {
      return Object.freeze({
        claim: "paid_amount",
        source_system: source.source_system,
        state: source.state,
        text: `${source.source_name} has not been checked for this contract, so a paid total is not treated as complete.`,
      });
    }
    if (source.state === "partial") {
      return Object.freeze({
        claim: "paid_amount",
        source_system: source.source_system,
        state: source.state,
        text: `${source.source_name} has only partial coverage for this contract, so a paid total is not treated as complete.`,
      });
    }
  }
  if (AMOUNT_CLAIM_SOURCES.has(source.source_system) && source.state === "unavailable") {
    return Object.freeze({
      claim: "amount",
      source_system: source.source_system,
      state: source.state,
      text: `${source.source_name} could not be retrieved, so contract amounts from that source stay incomplete.`,
    });
  }
  return null;
}

/**
 * Project the coverage ledger for residents: consequential states and links stay;
 * lookup basis, denominators, importer rates, and repair metadata stay out.
 */
export function projectCoverageForReaders(ledger) {
  if (!ledger || !Array.isArray(ledger.sources) || !ledger.sources.length) return null;
  const sources = ledger.sources
    .filter((source) => source.state !== "not-applicable")
    .map((source) => Object.freeze({
      source_system: source.source_system,
      source_name: source.source_name,
      state: source.state,
      state_label: source.state_label || STATE_LABELS[source.state] || source.state,
      unresolved: Boolean(source.unresolved),
      consequential: CLAIM_CONSEQUENTIAL_STATES.has(source.state),
      observation_context: observationContext(source),
      record_href: source.record_href || null,
      official_href: source.official_href || null,
      official_label: source.official_label || null,
      search_href: source.search_href || null,
      search_label: source.search_label || null,
    }));
  if (!sources.length) return null;
  const recorded = sources.filter((source) => source.state === "corroborated").length;
  const consequential = sources.filter((source) => source.consequential);
  const claimCaveats = sources.map(claimCaveatFor).filter(Boolean);
  const headlineParts = [
    recorded ? `${recorded} recorded` : null,
    consequential.length ? `${consequential.length} with limitations` : null,
  ].filter(Boolean);
  return Object.freeze({
    schema: COVERAGE_READER_PROJECTION_SCHEMA,
    object_kind: ledger.object_kind || null,
    object_ref: ledger.object_ref || null,
    summary: Object.freeze({
      recorded_count: recorded,
      consequential_count: consequential.length,
      source_count: sources.length,
      headline: headlineParts.join(" · ") || `${sources.length} sources`,
    }),
    sources: Object.freeze(sources),
    claim_caveats: Object.freeze(claimCaveats),
  });
}

/**
 * A source link by where it leads: a page of this site navigates in the same
 * tab and ends in an arrow; only a publisher address is a new-tab hand-off.
 */
function readerSourceLink({ href, label, className }) {
  return affordanceDestinationKind(href) === "internal"
    ? constellationLink({ href, label, className, signify: true, escape: esc })
    : officialSourceLink({ href, label, className, escape: esc });
}

function readerSourceAction(source) {
  if (source.official_href) {
    return readerSourceLink({
      href: source.official_href,
      label: source.official_label || "Open official record",
      className: "coverage-reader-action",
    });
  }
  if (source.search_href) {
    return readerSourceLink({
      href: source.search_href,
      label: source.search_label || "Search official source",
      className: "coverage-reader-action",
    });
  }
  return "";
}

function readerSourceName(source) {
  if (source.record_href) {
    return readerSourceLink({
      href: source.record_href,
      label: source.source_name,
      className: "coverage-reader-name",
    });
  }
  return `<span class="coverage-reader-name">${esc(source.source_name)}</span>`;
}

/**
 * Compact resident Sources block: closed by default, inspectable without diagnostics.
 */
export function renderCoverageReaderProjection(projection) {
  if (!projection || !Array.isArray(projection.sources) || !projection.sources.length) return "";
  const items = projection.sources.map((source) => {
    const context = source.observation_context
      ? `<span class="coverage-reader-context">${esc(source.observation_context)}</span>`
      : "";
    const action = readerSourceAction(source);
    return `<li class="coverage-reader-source" data-source-system="${esc(source.source_system)}" data-coverage-state="${esc(source.state)}" data-unresolved="${source.unresolved ? "1" : "0"}" data-consequential="${source.consequential ? "1" : "0"}">${readerSourceName(source)}<span class="coverage-reader-state">${esc(source.state_label)}</span>${action}${context}</li>`;
  }).join("");
  const lead = projection.summary?.consequential_count
    ? "Publisher records that support this contract, including limitations that affect nearby claims."
    : "Publisher records that support this contract.";
  return `<section class="node-section node-card coverage-reader-sources" data-coverage-reader-projection="1" data-coverage-schema="${esc(projection.schema)}" aria-labelledby="coverage-reader-heading">
<h2 id="coverage-reader-heading">Sources</h2>
<p class="coverage-reader-summary" data-coverage-summary="1">${esc(projection.summary.headline)}</p>
<p class="coverage-reader-lead">${esc(lead)}</p>
<details class="coverage-reader-disclosure" data-coverage-disclosure="1">
<summary>Inspect source details</summary>
<ul class="coverage-reader-list">${items}</ul>
</details>
</section>`;
}

/** Claim-adjacent caveats for payment/amount limitations that must not hide in Sources. */
export function renderCoverageClaimCaveats(projection) {
  if (!projection || !Array.isArray(projection.claim_caveats) || !projection.claim_caveats.length) return "";
  return projection.claim_caveats.map((caveat) => (
    `<p class="procurement-claim-caveat" data-claim-caveat="${esc(caveat.claim)}" data-source-system="${esc(caveat.source_system)}" data-coverage-state="${esc(caveat.state)}">${esc(caveat.text)}</p>`
  )).join("");
}

export const CROSS_SOURCE_COVERAGE_STATE_LABELS = STATE_LABELS;
export const NYC_PROCUREMENT_COVERAGE_SOURCES = NYC_PROCUREMENT_SOURCES;
export const COVERAGE_READER_STATE_SUMMARY = READER_STATE_SUMMARY;
