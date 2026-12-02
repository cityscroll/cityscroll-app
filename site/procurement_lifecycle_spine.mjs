/**
 * Canonical five-stage procurement lifecycle projection.
 *
 * One pure function turns a procurement object's retained process events and
 * projected facts into the same additive shape for every reader: the shared
 * read model, the Contracts and Notice API envelopes, and the rendered
 * Procurement and Notice documents. A stage is only ever "observed" when a
 * retained official record carries it, "not_observed" when none does, and
 * "discrepancy" when two sources state different figures for the same measure.
 * Nothing here estimates, fills or carries a value across stages.
 */

import { procurementProcessEvents } from "./procurement_process_events.mjs";
import { projectProcurementFacts } from "./procurement_fact_projection.mjs";
import { resolveScopedPaymentSummary } from "./procurement_payment_place_context.mjs";
import { deriveContractSignals } from "../capabilities/procurement_contract_signals.mjs";

export const LIFECYCLE_SPINE_SCHEMA = "cityscroll.procurement_lifecycle_spine.v1";

export const LIFECYCLE_STAGE_IDS = Object.freeze([
  "plan",
  "solicitation",
  "award",
  "registered_contract",
  "payments",
]);

export const LIFECYCLE_STAGE_LABELS = Object.freeze({
  plan: "Plan",
  solicitation: "Solicitation",
  award: "Award",
  registered_contract: "Registered contract",
  payments: "Payments",
});

export const LIFECYCLE_STAGE_STATUSES = Object.freeze(["observed", "not_observed", "discrepancy"]);

export const LIFECYCLE_NOT_OBSERVED_SUMMARY = "Not observed";

/** The vendor registers a standing flag would be read from. Not joined by an exact identifier yet. */
export const LIFECYCLE_VENDOR_STANDING_KEYS = Object.freeze(["doing_business", "sbs_mwbe", "sca", "nys_dol"]);

/** Process states that place an observation on each stage. Other states stay off the spine. */
const STAGE_BY_PROCESS_STATE = Object.freeze({
  planned: "plan",
  open: "solicitation",
  responses_closed: "solicitation",
  evaluation: "solicitation",
  selection_made: "solicitation",
  intent_to_negotiate: "solicitation",
  intent_to_award: "solicitation",
  award: "award",
  pending_registration: "registered_contract",
  registered: "registered_contract",
  payment: "payments",
});

/** The spine stage that shows this process event, or null when the spine does not place it. */
export function spineStageOfEvent(event) {
  return event?.source_observation_ref ? STAGE_BY_PROCESS_STATE[event?.state] || null : null;
}

const STATE_LABELS = Object.freeze({
  planned: "Planned",
  open: "Open",
  responses_closed: "Responses closed",
  evaluation: "Evaluation",
  selection_made: "Selection made",
  intent_to_negotiate: "Intent to negotiate",
  intent_to_award: "Intent to award",
  award: "Award notice",
  pending_registration: "Pending registration",
  registered: "Registered",
  payment: "Payment",
});

const SYSTEM_LABELS = Object.freeze({
  city_record: "City Record",
  city_record_procurement: "City Record",
  crol: "City Record",
  passport_public_rfx: "PASSPort Public solicitations",
  passport_public_contracts: "PASSPort Public contracts",
  checkbook_contracts: "Checkbook NYC contracts",
  checkbook_nycha_contracts: "Checkbook NYC NYCHA contracts",
  checkbook_spending: "Checkbook NYC spending",
  mta_annual_contracts: "MTA annual contracts",
  mta_cd_awards: "MTA competitive awards",
  mta_current_opportunities: "MTA opportunities",
  mta_bid_results: "MTA bid results",
  nys_contract_reporter: "NYS Contract Reporter",
});

// The publisher's own identifier field, named for the match key when no join
// receipt states which exact key tied the record to this contract.
const PUBLISHER_IDENTIFIER_FIELD = Object.freeze({
  city_record: "request_id",
  city_record_procurement: "request_id",
  crol: "request_id",
  passport_public_rfx: "rfp_id",
  passport_public_contracts: "contract_id",
  checkbook_contracts: "contract_id",
  checkbook_nycha_contracts: "contract_id",
  checkbook_spending: "document_id",
});

const CITY_RECORD_SYSTEMS = new Set(["city_record", "city_record_procurement", "crol"]);

// Whole-dollar rounding is how the City Record publishes an amount, so two
// figures that agree to the dollar are one figure, not a disagreement.
const AMOUNT_EQUALITY_TOLERANCE = 1;

function text(value, max = 320) {
  const result = String(value ?? "").replace(/\s+/g, " ").trim();
  return result ? result.slice(0, max) : null;
}

function finite(value) {
  if (value == null || value === "") return null;
  const number = typeof value === "number" ? value : Number(String(value).replace(/[$,]/g, ""));
  return Number.isFinite(number) ? number : null;
}

function snapshotOf(observation) {
  return observation?.snapshot && typeof observation.snapshot === "object" ? observation.snapshot : {};
}

function systemOf(value) {
  return text(value?.source_system, 100)?.toLowerCase() || null;
}

export function lifecycleSystemLabel(system) {
  const key = text(system, 100)?.toLowerCase();
  return SYSTEM_LABELS[key] || key || "Public source";
}

function sameAmount(left, right) {
  return Math.abs(left - right) < AMOUNT_EQUALITY_TOLERANCE;
}

function dayOf(value) {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value ?? ""));
  return match ? match[1] : null;
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

/** Original and current amount an observation states, under the page's own field precedence. */
function observationAmounts(observation) {
  const row = snapshotOf(observation);
  const system = systemOf(observation);
  const actionRole = row.action_role === "action" ? "action" : "base";
  const original = finite(row.contract_amount ?? row.award_amount ?? row.original);
  // An amendment row's current_amount is the action's figure, not the contract
  // total, exactly as the fact projection reads it.
  let current = row.current_amount != null
    ? (actionRole === "base" ? finite(row.current_amount) : null)
    : finite(row.current);
  if (current == null && row.current_amount == null && row.current == null && actionRole === "base") current = finite(row.amount);
  return { system, original, current };
}

function bySourceThenRef(left, right) {
  return String(left.source_system || "").localeCompare(String(right.source_system || ""))
    || String(left.source_id || "").localeCompare(String(right.source_id || ""));
}

function comparison(measure, label, entries) {
  return {
    measure,
    label,
    values: entries.slice().sort(bySourceThenRef),
  };
}

function disagreeing(entries) {
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      if (entries[i].source_system !== entries[j].source_system
        && !sameAmount(entries[i].value, entries[j].value)) return true;
    }
  }
  return false;
}

function matchKeyFor(object, events) {
  const refs = new Set(events.map((event) => event.source_observation_ref));
  const systems = new Set(events.map((event) => event.source_system));
  const keys = [];
  for (const source of object?.procurement_source_lookup_receipt?.sources || []) {
    if (!systems.has(source?.source_system)) continue;
    for (const key of source.matched_identity_keys || []) keys.push(text(key, 160));
  }
  if (!keys.filter(Boolean).length) {
    for (const edge of object?.identity_edges || []) {
      if (edge?.status === "accepted" && refs.has(edge.source_observation_ref)) {
        keys.push(text(`${edge.basis}:${edge.matched_value}`, 160));
      }
    }
  }
  if (!keys.filter(Boolean).length) {
    for (const event of events) {
      const identifier = text(event?.metadata?.publisher_identifier, 120);
      if (identifier) keys.push(`${PUBLISHER_IDENTIFIER_FIELD[event.source_system] || "publisher_id"}:${identifier}`);
    }
  }
  const joined = unique(keys).sort().join("; ");
  return joined || null;
}

function stageDate(stage, events) {
  const dates = events.map((event) => dayOf(event.effective_at)).filter(Boolean).sort();
  if (!dates.length) return null;
  return stage === "plan" ? dates[0] : dates.at(-1);
}

function latestObservedAt(refs, observationByRef) {
  const stamps = refs.map((ref) => text(observationByRef.get(ref)?.ingested_at, 40)).filter(Boolean).sort();
  return stamps.at(-1) || null;
}

function notObservedStage(stage) {
  return {
    stage,
    status: "not_observed",
    amount: null,
    date: null,
    source_ids: [],
    match_key: null,
    summary: LIFECYCLE_NOT_OBSERVED_SUMMARY,
  };
}

function eventSummary(stage, events) {
  const ranked = events.slice().sort((left, right) => String(left.effective_at || "").localeCompare(String(right.effective_at || "")));
  const last = ranked.at(-1);
  const label = text(last?.publisher_state, 80) && stage === "solicitation"
    ? text(last.publisher_state, 80)
    : STATE_LABELS[last?.state] || LIFECYCLE_STAGE_LABELS[stage];
  const sources = unique(events.map((event) => lifecycleSystemLabel(event.source_system)));
  return `${label} · ${sources.join(", ")}`;
}

function chosenEntry(entries, kind, value) {
  if (value == null) return null;
  const wanted = finite(value);
  const candidates = (entries || []).filter((entry) => entry?.kind === kind);
  return candidates.find((entry) => finite(entry.value) === wanted) || null;
}

function provenanceOf(entry) {
  if (!entry) return null;
  return {
    source_system: entry.source_system || null,
    source_id: entry.source_observation_ref || null,
    source_field: entry.source_field || null,
    observed_at: entry.observation_vintage || null,
  };
}

/** Meaningful change between the original and current registered amount. Null otherwise. */
function valueDeltaFrom(facts, entries) {
  const original = finite(facts.originalAmount);
  const current = finite(facts.currentAmount);
  if (original == null || current == null || sameAmount(original, current)) return null;
  const change = Math.round((current - original) * 100) / 100;
  const percent = original > 0 ? Math.round(((current - original) / original) * 10000) / 100 : null;
  return {
    original_amount: original,
    current_amount: current,
    change_amount: change,
    change_percent: percent,
    direction: change > 0 ? "increase" : "decrease",
    original: provenanceOf(chosenEntry(entries, "original_amount", original)),
    current: provenanceOf(chosenEntry(entries, "current_amount", current)),
  };
}

export function agencyCountKey(agency) {
  const name = text(agency, 240);
  return name ? name.toUpperCase() : null;
}

/** Count of objects per published agency name, over objects already projected. */
export function agencyContractCounts(agencyNames) {
  const counts = new Map();
  for (const name of agencyNames) {
    const key = agencyCountKey(name);
    if (key) counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

function relatedCountsFor(agency, agencyCounts) {
  const key = agencyCountKey(agency);
  const count = key && agencyCounts?.has(key) ? agencyCounts.get(key) : null;
  return {
    agency_contract_count: Number.isInteger(count) ? count : null,
    vendor_standing: Object.fromEntries(LIFECYCLE_VENDOR_STANDING_KEYS.map((flag) => [flag, "not_yet_joined"])),
  };
}

/** The published agency name this object would be counted under. */
export function lifecycleAgencyName(object, observations) {
  const byRef = new Map((observations || []).filter(Boolean).map((entry) => [entry.source_observation_ref, entry]));
  const observed = (object?.source_observation_refs || []).map((ref) => byRef.get(ref)).filter(Boolean);
  return projectProcurementFacts(object, observed).facts.agency || null;
}

/**
 * Project one procurement object onto the canonical spine.
 *
 * `agencyCounts` is the per-agency population count the caller already holds;
 * without it the count is reported as unavailable rather than guessed.
 */
export function buildProcurementLifecycleSpine(object = {}, observations = [], {
  paymentEvidence = null,
  agencyCounts = null,
} = {}) {
  const byRef = new Map((Array.isArray(observations) ? observations : [])
    .filter(Boolean).map((entry) => [entry.source_observation_ref, entry]));
  const objectObservations = (object?.source_observation_refs || []).map((ref) => byRef.get(ref)).filter(Boolean);
  const events = Array.isArray(object?.process_events)
    ? object.process_events
    : procurementProcessEvents(object, observations);
  const projection = projectProcurementFacts(object, objectObservations);
  const facts = projection.facts;

  const eventsByStage = Object.fromEntries(LIFECYCLE_STAGE_IDS.map((stage) => [stage, []]));
  for (const event of events) {
    const stage = STAGE_BY_PROCESS_STATE[event?.state];
    if (stage && event.source_observation_ref) eventsByStage[stage].push(event);
  }

  const stages = [];
  let paidAmount = null;
  for (const stage of LIFECYCLE_STAGE_IDS) {
    const stageEvents = eventsByStage[stage];
    const payment = stage === "payments"
      ? resolveScopedPaymentSummary({
        paidEntries: projection.entries.filter((entry) => entry.kind === "paid_amount"),
        paymentEvidence,
        encumberedAmount: facts.encumberedAmount,
      })
      : null;
    if (payment) paidAmount = payment.paidAmount ?? null;
    const hasPayment = payment?.paidAmount != null;
    if (!stageEvents.length && !hasPayment) {
      stages.push(notObservedStage(stage));
      continue;
    }

    const refs = unique(stageEvents.map((event) => event.source_observation_ref)).sort();
    const stageObservations = refs.map((ref) => byRef.get(ref)).filter(Boolean);
    const amounts = stageObservations.map(observationAmounts);
    let amount = null;
    let comparisons = [];

    if (stage === "award") {
      const stated = stageObservations.map((observation, index) => ({
        source_system: amounts[index].system,
        source_id: observation.source_observation_ref,
        value: amounts[index].original,
      })).filter((entry) => entry.value != null);
      stated.sort(bySourceThenRef);
      amount = stated.length ? stated[0].value : null;
      if (disagreeing(stated)) {
        comparisons.push(comparison("original_amount", "Award amount", stated));
        amount = null;
      }
    } else if (stage === "registered_contract") {
      const current = stageObservations.map((observation, index) => ({
        source_system: amounts[index].system,
        source_id: observation.source_observation_ref,
        value: amounts[index].current,
      })).filter((entry) => entry.value != null);
      const original = stageObservations.map((observation, index) => ({
        source_system: amounts[index].system,
        source_id: observation.source_observation_ref,
        value: amounts[index].original,
      })).filter((entry) => entry.value != null);
      current.sort(bySourceThenRef);
      original.sort(bySourceThenRef);
      amount = current.length ? current[0].value : original.length ? original[0].value : null;
      if (disagreeing(current)) {
        comparisons.push(comparison("current_amount", "Current amount", current));
        amount = null;
      }
      // The award notice and the registered contract each state an original
      // amount; when they differ both figures are shown, neither is preferred.
      const awardStated = eventsByStage.award
        .map((event) => byRef.get(event.source_observation_ref))
        .filter(Boolean)
        .map((observation) => ({
          source_system: systemOf(observation),
          source_id: observation.source_observation_ref,
          value: observationAmounts(observation).original,
        }))
        .filter((entry) => entry.value != null)
        .sort(bySourceThenRef);
      const crossStage = [...awardStated.slice(0, 1), ...original];
      if (disagreeing(crossStage)) {
        comparisons.push(comparison("original_amount", "Original amount", crossStage));
        // The stage amount reads the original only when no current figure exists.
        if (!current.length) amount = null;
      }
    } else if (stage === "payments") {
      amount = payment.paidAmount;
    }

    const primary = payment?.primary || null;
    // A payment total carried by a retained observation names that observation;
    // one carried by the exact-contract lifecycle names its payment rows.
    const sourceIds = stage === "payments" && !refs.length
      ? unique([
        text(primary?.source_observation_ref, 200),
        ...(paymentEvidence?.payment_rows || []).map((row) => text(row?.source_observation_ref, 200)),
      ]).sort().slice(0, 10)
      : refs;
    const paymentDate = stage === "payments" && paymentEvidence?.latest_payment_date
      ? dayOf(paymentEvidence.latest_payment_date)
      : null;
    const matchEvents = stageEvents.length
      ? stageEvents
      : sourceIds.map((ref) => ({
        source_system: systemOf(byRef.get(ref)) || text(primary?.source_system, 100)?.toLowerCase() || null,
        source_observation_ref: ref,
      }));
    const paymentSystem = primary?.source_system || systemOf(byRef.get(sourceIds[0])) || "checkbook_spending";
    const entry = {
      stage,
      status: comparisons.length ? "discrepancy" : "observed",
      amount,
      date: paymentDate || stageDate(stage, stageEvents),
      source_ids: sourceIds,
      match_key: (matchEvents.length ? matchKeyFor(object, matchEvents) : null)
        || (stage === "payments" && paymentEvidence?.contract_id
          ? text(`contract_id:${paymentEvidence.contract_id}`, 160)
          : null),
      summary: comparisons.length
        ? `Sources state different ${comparisons.map((item) => item.label.toLowerCase()).join(" and ")} figures`
        : stageEvents.length
          ? eventSummary(stage, stageEvents)
          : `Payments · ${lifecycleSystemLabel(paymentSystem)}`,
    };
    const observedAt = latestObservedAt(sourceIds, byRef);
    if (observedAt) entry.observed_at = observedAt;
    if (comparisons.length) entry.comparisons = comparisons;
    stages.push(entry);
  }

  const valueDelta = valueDeltaFrom(facts, projection.entries);
  return {
    lifecycle_stages: stages,
    value_delta: valueDelta,
    related_counts: relatedCountsFor(facts.agency, agencyCounts),
    contract_signals: deriveContractSignals({
      method: facts.method,
      startDate: facts.start_date || facts.startDate,
      registrationDate: facts.registrationDate,
      valueDelta,
      paidAmount,
      currentAmount: facts.currentAmount,
    }),
  };
}

/** Attach the spine fields to an object in place, never replacing a field it already carries. */
export function attachProcurementLifecycleSpine(object, observations, options = {}) {
  if (!object || typeof object !== "object") return object;
  const spine = buildProcurementLifecycleSpine(object, observations, options);
  object.lifecycle_stages = spine.lifecycle_stages;
  object.value_delta = spine.value_delta;
  object.related_counts = spine.related_counts;
  return object;
}

/**
 * The executive signals for one contract, derived from the same facts the spine
 * reads. They are not stored on the shared read model: every reader derives
 * them through this one function, so a reader of an older model gets the same
 * answer as a reader of the newest one and the tracked model never restales.
 */
export function contractSignalsFor(object, observations, options = {}) {
  return buildProcurementLifecycleSpine(object, observations, options).contract_signals;
}

/** True when a stored value is a well-formed five-stage spine. */
export function isLifecycleStageList(value) {
  return Array.isArray(value)
    && value.length === LIFECYCLE_STAGE_IDS.length
    && value.every((entry, index) => entry?.stage === LIFECYCLE_STAGE_IDS[index]
      && LIFECYCLE_STAGE_STATUSES.includes(entry.status));
}

/** Stage that should open first: a discrepancy, else the latest observed, else the first. */
export function defaultLifecycleStage(stages) {
  const list = Array.isArray(stages) ? stages : [];
  const discrepancy = list.find((entry) => entry.status === "discrepancy");
  if (discrepancy) return discrepancy.stage;
  const observed = list.filter((entry) => entry.status === "observed");
  return (observed.at(-1) || list[0] || { stage: LIFECYCLE_STAGE_IDS[0] }).stage;
}

/** Whole-dollar-or-cents display, the way the rest of the document formats an amount. */
export function formatLifecycleAmount(value) {
  const number = finite(value);
  if (number == null) return null;
  // A figure with cents always shows two digits ($253,549.70, never $253,549.7).
  const cents = Number.isInteger(number) ? undefined : { minimumFractionDigits: 2, maximumFractionDigits: 2 };
  return `$${number.toLocaleString("en-US", cents)}`;
}

/** Short money form for a badge: $150.8K, $272.0K, $1.2M. */
export function formatLifecycleCompactAmount(value) {
  const number = finite(value);
  if (number == null) return null;
  const abs = Math.abs(number);
  if (abs >= 1e9) return `$${(number / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `$${(number / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `$${(number / 1e3).toFixed(1)}K`;
  return `$${number.toLocaleString("en-US")}`;
}

export function formatLifecyclePercent(percent) {
  const number = finite(percent);
  if (number == null) return null;
  const sign = number > 0 ? "+" : number < 0 ? "−" : "";
  const abs = Math.abs(number);
  // A real change never reads as "0%".
  if (abs > 0 && abs < 0.1) return `${sign}<0.1%`;
  const rounded = abs >= 1 ? Math.round(abs) : Math.round(abs * 10) / 10;
  return `${sign}${rounded}%`;
}

export function isCityRecordSystem(system) {
  return CITY_RECORD_SYSTEMS.has(String(system || "").toLowerCase());
}
