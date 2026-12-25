/**
 * Narrow waist from one admitted comparative story signal into Investigation.
 *
 * Measurement and admission already happened upstream. This module only validates,
 * clamps, and copies the frozen claim, subject, comparison basis, receipt reference,
 * and source-record evidence into the existing local-first Investigation item union.
 *
 * The inspectable comparison population for an admitted item is projected by
 * site/research_compare.mjs. Held states such as held_mnar never become a
 * denominator here; they stay unpublished.
 */

import {
  attachComparisonPopulation,
  comparisonPopulationFromAdmitted,
  renderComparisonPopulationView,
} from "./research_compare.mjs";

export const INVESTIGATION_COMPARATIVE_SIGNAL_SCHEMA = "cityscroll.investigation_comparative_signal.v1";
export const COMPARATIVE_FACT_REFERENCE_SCHEMA = "cityscroll.comparative_fact_reference.v1";
export const INVESTIGATION_SIGNAL_TYPE = "signal";
export const MAX_INV_SIGNAL_EVIDENCE = 12;

const STORY_SIGNAL_SCHEMA = "cityscroll.story_signal.v1";
const COMPARATIVE_FACT_SCHEMA = "cityscroll.comparative_fact.v1";

function text(value, max) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function nullableText(value, max) {
  const valueText = text(value, max);
  return valueText || null;
}

function integer(value, minimum = 0) {
  return Number.isInteger(value) && value >= minimum ? value : null;
}

function isoDay(value) {
  const day = text(value, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const parsed = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== day ? null : day;
}

function safeLocalHref(value, max = 500) {
  const href = text(value, max);
  return href.startsWith("/") && !href.startsWith("//") ? href : null;
}

function safeHttpsHref(value) {
  const href = text(value, 500);
  try {
    const url = new URL(href);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function sourceVintage(value) {
  const sourceContractId = text(value?.source_contract_id, 160);
  const datasetId = text(value?.dataset_id, 160);
  const materializedAt = text(value?.materialized_at, 40);
  if (!sourceContractId || !datasetId || !materializedAt) return null;
  return {
    source_contract_id: sourceContractId,
    source_contract_schema_version: integer(value?.source_contract_schema_version),
    dataset_id: datasetId,
    materialized_at: materializedAt,
    row_count: integer(value?.row_count),
  };
}

function comparison(value) {
  const eligibleCount = integer(value?.eligible_count);
  const observedCount = integer(value?.observed_count);
  const rank = integer(value?.rank, 1);
  const start = isoDay(value?.window?.start);
  const end = isoDay(value?.window?.end);
  const objectType = text(value?.population?.object_type, 80);
  const sourceFamily = text(value?.population?.source_family, 160);
  if (eligibleCount == null || observedCount == null || rank == null || !start || !end || !objectType || !sourceFamily) {
    return null;
  }
  return {
    population: {
      object_type: objectType,
      source_family: sourceFamily,
      agency_id: nullableText(value?.population?.agency_id, 160),
      agency_name: nullableText(value?.population?.agency_name, 200),
    },
    eligible_count: eligibleCount,
    observed_count: observedCount,
    window: {
      start,
      end,
      end_inclusive: value?.window?.end_inclusive === true,
    },
    rank,
  };
}

function receiptReference(value) {
  const receiptId = text(value?.receipt_id, 500);
  const metricMethod = text(value?.metric_method, 160);
  const classId = text(value?.peer_basis?.class_id, 500);
  const generatedAt = text(value?.generated_at, 40);
  const vintages = Array.isArray(value?.peer_basis?.source_vintages)
    ? value.peer_basis.source_vintages.slice(0, 12).map(sourceVintage).filter(Boolean)
    : [];
  if (
    value?.schema !== COMPARATIVE_FACT_REFERENCE_SCHEMA
    || value?.receipt_schema !== COMPARATIVE_FACT_SCHEMA
    || !receiptId
    || !metricMethod
    || !classId
    || !generatedAt
    || !vintages.length
  ) return null;
  return {
    schema: COMPARATIVE_FACT_REFERENCE_SCHEMA,
    receipt_schema: COMPARATIVE_FACT_SCHEMA,
    receipt_id: receiptId,
    metric_method: metricMethod,
    peer_basis: {
      class_id: classId,
      observability_basis: text(value.peer_basis.observability_basis, 80),
      source_contract_versions: Array.isArray(value.peer_basis.source_contract_versions)
        ? value.peer_basis.source_contract_versions.slice(0, 12).map((item) => text(item, 200)).filter(Boolean)
        : [],
      source_vintages: vintages,
      inclusion_rule: text(value.peer_basis.inclusion_rule, 1000),
      identity_gate: text(value.peer_basis.identity_gate, 300),
      observation_quality_class: text(value.peer_basis.observation_quality_class, 200),
      censoring_class: text(value.peer_basis.censoring_class, 200),
      selected_level: text(value.peer_basis.selected_level, 160),
      small_n_policy_id: text(value.peer_basis.small_n_policy_id, 160),
    },
    generated_at: generatedAt,
  };
}

function evidenceReference(value) {
  const kind = text(value?.kind, 80);
  const sourceContractId = text(value?.source_contract_id, 160);
  const sourceRowId = text(value?.source_row_id, 200);
  const href = safeHttpsHref(value?.href);
  if (!kind || !sourceContractId || !sourceRowId || !href) return null;
  const result = { kind, source_contract_id: sourceContractId, source_row_id: sourceRowId, href };
  const sourceVaultSha256 = text(value?.source_vault_sha256, 64).toLowerCase();
  const sourceVaultRef = safeLocalHref(value?.source_vault_ref);
  if (/^[a-f0-9]{64}$/.test(sourceVaultSha256) && sourceVaultRef === `/source-vault/${sourceVaultSha256}`) {
    result.source_vault_sha256 = sourceVaultSha256;
    result.source_vault_ref = sourceVaultRef;
  }
  return result;
}

function subject(value) {
  const type = text(value?.type, 80);
  const id = text(value?.id, 160);
  const ref = text(value?.ref, 240);
  const label = text(value?.label, 300);
  return type && id && ref && label ? { type, id, ref, label } : null;
}

/** Copy an admitted story signal into the strict Investigation item contract. */
export function storySignalInvestigationItem(signal, { peerSetHref = "" } = {}) {
  if (
    signal?.schema !== STORY_SIGNAL_SCHEMA
    || Object.hasOwn(signal, "state")
    || Object.hasOwn(signal, "backstage")
    || Object.hasOwn(signal, "public_signal")
    || signal?.signal_id !== `story_signal:${signal?.fact_id || ""}`
  ) return null;
  const itemSubject = subject(signal.subject);
  if (!itemSubject) return null;
  return normalizeInvestigationComparativeSignal({
    schema: INVESTIGATION_COMPARATIVE_SIGNAL_SCHEMA,
    t: INVESTIGATION_SIGNAL_TYPE,
    id: signal.signal_id,
    title: itemSubject.label,
    meta: [signal?.metric?.id, `${signal?.comparison?.observed_count ?? ""} compared records`].filter(Boolean).join(" · "),
    claim: signal.basis_sentence,
    subject: itemSubject,
    subject_href: `/notices/${encodeURIComponent(itemSubject.id)}/`,
    peer_set_href: peerSetHref,
    comparison: signal.comparison,
    comparison_receipt: signal.comparison_receipt,
    evidence: signal.evidence,
    note: "",
    added: "",
  });
}

/** Add once by frozen signal identity. Shared-snapshot imports use the same path. */
export function addInvestigationComparativeSignal(items, candidate, { added = "" } = {}) {
  if (!Array.isArray(items)) return false;
  const normalized = normalizeInvestigationComparativeSignal({ ...candidate, added: candidate?.added || added });
  if (!normalized || items.some((item) => item?.t === INVESTIGATION_SIGNAL_TYPE && item?.id === normalized.id)) return false;
  items.push(normalized);
  return true;
}

function openedPrime(value) {
  if (!value || typeof value !== "object") return null;
  const primeContractId = text(value.prime_contract_id, 160);
  const contractVersion = text(value.contract_version, 40);
  const start = isoDay(value.contract_start_date);
  const registered = isoDay(value.registration_date);
  if (!primeContractId || !contractVersion || !start || !registered) return null;
  const href = safeLocalHref(value.href);
  const result = {
    prime_contract_id: primeContractId,
    contract_version: contractVersion,
    contract_start_date: start,
    registration_date: registered,
    registration_lag_days: Number.isInteger(value.registration_lag_days) ? value.registration_lag_days : null,
  };
  if (href) result.href = href;
  return result;
}

/** Validate and clamp a versioned comparative-signal Investigation item. */
export function normalizeInvestigationComparativeSignal(item) {
  if (
    item?.schema !== INVESTIGATION_COMPARATIVE_SIGNAL_SCHEMA
    || item?.t !== INVESTIGATION_SIGNAL_TYPE
    || Object.hasOwn(item, "state")
    || Object.hasOwn(item, "backstage")
    || Object.hasOwn(item, "public_signal")
  ) return null;
  const id = text(item.id, 500);
  const claim = text(item.claim, 1000);
  const itemSubject = subject(item.subject);
  const subjectHref = safeLocalHref(item.subject_href);
  const peerSetHref = safeLocalHref(item.peer_set_href);
  const itemComparison = comparison(item.comparison);
  const receipt = receiptReference(item.comparison_receipt);
  const evidence = Array.isArray(item.evidence)
    ? item.evidence.slice(0, MAX_INV_SIGNAL_EVIDENCE).map(evidenceReference).filter(Boolean)
    : [];
  if (
    !id
    || !claim
    || !itemSubject
    || !subjectHref
    || !peerSetHref
    || !itemComparison
    || !receipt
    || !evidence.length
    || id !== `story_signal:${receipt.receipt_id}`
    || !evidence.some((entry) => entry.source_row_id === itemSubject.id)
  ) return null;
  const normalized = {
    schema: INVESTIGATION_COMPARATIVE_SIGNAL_SCHEMA,
    t: INVESTIGATION_SIGNAL_TYPE,
    id,
    title: text(item.title || itemSubject.label, 300),
    meta: text(item.meta, 300),
    claim,
    subject: itemSubject,
    subject_href: subjectHref,
    peer_set_href: peerSetHref,
    comparison: itemComparison,
    comparison_receipt: receipt,
    evidence,
    note: text(item.note, 1000),
    added: isoDay(item.added) || "",
  };
  // Older saves omit this. A missing prime leaves the measured comparison usable.
  const prime = openedPrime(item.opened_prime);
  if (prime) normalized.opened_prime = prime;
  return normalized;
}

const CHECKBOOK_EXPENSE_DATASET = "checkbook-nyc-contracts";
const CHECKBOOK_EXPENSE_HREF = "https://www.checkbooknyc.com/api";
const REGISTRATION_CUTOFF_DAYS = 30;

function fiscalWindow(year) {
  const fy = Number(year);
  if (!Number.isInteger(fy)) return null;
  return { start: `${fy - 1}-07-01`, end: `${fy}-06-30`, end_inclusive: true };
}

function mixedReleases(options = {}) {
  const listed = []
    .concat(options.releases || [], options.source_releases || [])
    .map((value) => text(value, 200))
    .filter(Boolean);
  return new Set(listed).size > 1;
}

/**
 * Freeze one measured buyer comparison as an Investigation signal.
 * A missing receipt, an unmeasured cohort, or more than one source release
 * returns null and is not stored.
 */
export function buyerHistoryComparisonItem(history, openedCase = null, options = {}) {
  if (!history || history.state !== "available" || history.timing?.measurable !== true) return null;
  if (mixedReleases(options)) return null;
  if (options.receipt === null || options.receipt === false) return null;
  const observed = history.source_observation || {};
  const snapshot = isoDay(options.snapshot_date || observed.snapshot_date);
  const generatedAt = text(options.generated_at || observed.generated_at || snapshot, 40);
  if (!snapshot || !generatedAt) return null;
  const buyer = text(history.buyer?.label, 200);
  const denominator = integer(history.contract_count);
  const afterStart = integer(history.timing.after_start_count);
  const excluded = integer(history.timing.unknown_contract_count);
  const window = fiscalWindow(history.registration_fiscal_year) || { start: snapshot, end: snapshot, end_inclusive: true };
  if (!buyer || denominator == null || afterStart == null || excluded == null) return null;
  const prime = openedCase?.source_contract_id ? {
    prime_contract_id: openedCase.source_contract_id,
    contract_version: openedCase.contract_version,
    contract_start_date: openedCase.contract_start_date,
    registration_date: openedCase.registration_date,
    registration_lag_days: openedCase.registration_lag_days,
    href: safeLocalHref(options.prime_href),
  } : null;
  const primeKey = prime?.prime_contract_id && prime.contract_start_date
    ? `${text(prime.prime_contract_id, 80)}:start:${prime.contract_start_date}`
    : "cohort";
  const receiptId = `bh:${history.registration_fiscal_year ?? "all"}:${snapshot}:${primeKey}`;
  const scope = history.scope || {};
  const inclusion = [
    `buyer=${buyer}`,
    `registration_fiscal_year=${history.registration_fiscal_year ?? "all"}`,
    `industry=${scope.industry || "all"}`,
    `award_method=${scope.award_method || "all"}`,
    `contract_amount_band=${scope.contract_amount_band || "all"}`,
    "pinned=checkbook-registered-expense",
    "identity=prime_contract_id+observed_contract_version",
  ].join("; ");
  const claim = [
    `Registered after start: ${afterStart} of ${denominator}.`,
    `Metric: registered_after_start.`,
    `Cutoff: registration lag greater than ${REGISTRATION_CUTOFF_DAYS} days.`,
    `Excluded: ${excluded}.`,
    `Source: Checkbook NYC registered expense, observed ${snapshot}.`,
    prime?.prime_contract_id
      ? `Prime ${prime.prime_contract_id} version ${text(prime.contract_version, 40) || "unknown"} started ${prime.contract_start_date || "unknown"}.`
      : "",
  ].filter(Boolean).join(" ");
  const primeHref = safeLocalHref(options.prime_href) || safeLocalHref(history.all_cases_href);
  return normalizeInvestigationComparativeSignal({
    schema: INVESTIGATION_COMPARATIVE_SIGNAL_SCHEMA,
    t: INVESTIGATION_SIGNAL_TYPE,
    id: `story_signal:${receiptId}`,
    title: buyer,
    meta: `${afterStart} of ${denominator}`,
    claim,
    subject: {
      type: "buyer",
      id: buyer,
      ref: `agency:${buyer}`,
      label: buyer,
    },
    subject_href: primeHref,
    peer_set_href: history.all_cases_href,
    comparison: {
      population: {
        object_type: "registered_contract",
        source_family: CHECKBOOK_EXPENSE_DATASET,
        agency_name: buyer,
      },
      eligible_count: denominator,
      observed_count: afterStart,
      window,
      rank: 1,
    },
    comparison_receipt: {
      schema: COMPARATIVE_FACT_REFERENCE_SCHEMA,
      receipt_schema: COMPARATIVE_FACT_SCHEMA,
      receipt_id: receiptId,
      metric_method: "registered_after_start",
      peer_basis: {
        class_id: `buyer-history:${buyer}:fy${history.registration_fiscal_year ?? "all"}`,
        observability_basis: "prime_owned_civil_day",
        source_contract_versions: prime?.contract_version
          ? [`${prime.prime_contract_id}@${prime.contract_version}`]
          : [`${CHECKBOOK_EXPENSE_DATASET}@${snapshot}`],
        source_vintages: [{
          source_contract_id: CHECKBOOK_EXPENSE_DATASET,
          source_contract_schema_version: 1,
          dataset_id: CHECKBOOK_EXPENSE_DATASET,
          materialized_at: generatedAt,
          row_count: denominator,
        }],
        inclusion_rule: inclusion,
        identity_gate: "prime_contract_id+observed_contract_version",
        observation_quality_class: "prime_owned_civil_day",
        censoring_class: "missing_dates_and_contradictory_prime_dates_withheld",
        selected_level: "buyer",
        small_n_policy_id: "count_not_rate",
      },
      generated_at: generatedAt,
    },
    evidence: [{
      kind: "checkbook_registered_expense",
      source_contract_id: CHECKBOOK_EXPENSE_DATASET,
      source_row_id: buyer,
      href: CHECKBOOK_EXPENSE_HREF,
    }],
    opened_prime: prime,
    note: "",
    added: options.added || "",
  });
}

/** Save through the same add path as every other admitted signal. */
export function addBuyerHistoryComparison(items, history, openedCase = null, options = {}) {
  const item = buyerHistoryComparisonItem(history, openedCase, options);
  if (!item) return false;
  return addInvestigationComparativeSignal(items, item, { added: options.added || "" });
}

/** Read a saved export back into the comparison it froze. */
export function citedBuyerHistoryComparison(item) {
  const normalized = normalizeInvestigationComparativeSignal(item);
  if (!normalized) return null;
  const claim = normalized.claim;
  const cutoff = /Cutoff: registration lag greater than (\d+) days/.exec(claim);
  const excluded = /Excluded: (\d+)/.exec(claim);
  const source = /Source: ([^.]+)\./.exec(claim);
  return {
    eligible_count: normalized.comparison.eligible_count,
    observed_count: normalized.comparison.observed_count,
    metric: normalized.comparison_receipt.metric_method,
    cutoff_days: cutoff ? Number(cutoff[1]) : null,
    excluded_count: excluded ? Number(excluded[1]) : null,
    source: source ? source[1] : null,
    peer_set_href: normalized.peer_set_href,
    prime_href: normalized.opened_prime?.href || normalized.subject_href,
    opened_prime: normalized.opened_prime || null,
    receipt_id: normalized.comparison_receipt.receipt_id,
  };
}

/** Stable flattened fields for the existing Investigation CSV export. */
export function comparativeSignalCsvFields(item) {
  const normalized = normalizeInvestigationComparativeSignal(item);
  if (!normalized) return { claim: "", subject: "", peer_set: "", comparison_receipt: "", evidence: "" };
  return {
    claim: normalized.claim,
    subject: normalized.subject.label,
    peer_set: normalized.peer_set_href,
    comparison_receipt: normalized.comparison_receipt.receipt_id,
    evidence: normalized.evidence.map((entry) => `${entry.source_contract_id}:${entry.source_row_id} ${entry.href}`).join(" | "),
  };
}

function csvCell(value) {
  const cell = String(value ?? "");
  return /[",\n]/.test(cell) ? `"${cell.replaceAll("\"", "\"\"")}"` : cell;
}

/** Same five columns as the Investigation CSV, with the frozen citation in the claim. */
export function buyerHistoryCitationCsv(item) {
  const fields = comparativeSignalCsvFields(item);
  const headers = ["Claim", "Subject", "Peer set", "Comparison receipt", "Evidence"];
  const row = [fields.claim, fields.subject, fields.peer_set, fields.comparison_receipt, fields.evidence];
  return `${headers.join(",")}\n${row.map(csvCell).join(",")}\n`;
}

/**
 * Project the inspectable reference population for an admitted Investigation
 * signal. Held or unpublished inputs return unavailable and never invent peers.
 */
export function investigationComparisonPopulation(item, options = {}) {
  const normalized = normalizeInvestigationComparativeSignal(item);
  if (!normalized) {
    return comparisonPopulationFromAdmitted(item, options);
  }
  return comparisonPopulationFromAdmitted(normalized, {
    peer_set_href: normalized.peer_set_href,
    ...options,
  });
}

/** Attach the population to an Investigation payload without changing existing fields. */
export function attachInvestigationComparisonPopulation(payload, item, options = {}) {
  const population = investigationComparisonPopulation(item, options);
  return attachComparisonPopulation(payload, population, { surface: "investigation_signal" });
}

/** Render the population section for an Investigation drill-through. */
export function renderInvestigationComparisonPopulation(item, options = {}) {
  return renderComparisonPopulationView(investigationComparisonPopulation(item, options), options);
}
