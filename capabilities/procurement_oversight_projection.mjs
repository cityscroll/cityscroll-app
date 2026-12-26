// Reader of the published procurement oversight read model
// (site/data/procurement_oversight_indicators.json). The model is built and
// published elsewhere: each indicator arrives already shaped, in its overview
// form and its detail form, with its headline sentence. This module checks the
// document's shape and its declared indicator ids and selects the forms a
// request asks for. It computes no figure, reads no store, no clock and no
// network, and it is the one reader the HTTP route, the MCP tool, the text
// summary and the /oversight page share.
//
// Every figure is a count or an exact decimal string measured over a whole
// published population, and none of them is a finding about a named party: each
// indicator carries the source's own scope note, and a count of matches between
// two public records carries its evidentiary status as published.

export const PROCUREMENT_OVERSIGHT_SCHEMA = "cityscroll.procurement_oversight_indicators.v3";
export const PROCUREMENT_OVERSIGHT_VERSION = 3;
export const PROCUREMENT_OVERSIGHT_URL = "data/procurement_oversight_indicators.json";

export const PROCUREMENT_OVERSIGHT_INDICATORS = Object.freeze([
  "purchase_order_threshold_bunching",
  "sub_vendor_reporting",
  "renewal_chains",
  "capital_project_overruns",
  "vendor_exclusion_overlaps",
  "audit_recommendation_accountability",
  "city_record_notice_timing",
  "solicitation_changes_and_mwbe_goals",
  "bid_competition",
  "parcel_ownership_and_city_leases",
  "vendor_registry_connections",
]);

// A screening indicator describes a population pattern that warrants a closer
// read. A candidate is a possible match between two public records that no
// identifier has confirmed. Neither is an accepted finding.
export const PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES = Object.freeze(["screening_indicator", "candidate"]);

// The statuses a count of matched records is published under.
export const PROCUREMENT_OVERSIGHT_MATCH_STATUSES = Object.freeze(["accepted", "candidate", "contradicted", "homonym"]);

const CIVIL_DAY = /^\d{4}-\d{2}-\d{2}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const FORM_FIELDS = Object.freeze(["id", "title", "headline", "evidence", "vintage", "figures", "source"]);

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sameList(left, right) {
  return Array.isArray(left) && left.length === right.length && left.every((value, index) => value === right[index]);
}

function checkForm(form, id, withDetail) {
  const where = `procurement oversight read model ${withDetail ? "detail" : "overview"} form for ${id}`;
  if (!isObject(form) || form.id !== id) throw new TypeError(`${where} is missing`);
  for (const field of FORM_FIELDS) if (!Object.hasOwn(form, field)) throw new TypeError(`${where} has no ${field}`);
  if (typeof form.title !== "string" || !form.title || typeof form.headline !== "string" || !form.headline) {
    throw new TypeError(`${where} has no title or headline`);
  }
  const { evidence, source } = form;
  if (!isObject(evidence) || evidence.basis !== "full_population_receipt" || evidence.classification !== "measured"
      || !PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES.includes(evidence.evidentiary_status)
      || typeof evidence.scope_note !== "string" || !evidence.scope_note) {
    throw new TypeError(`${where} has incomplete evidence`);
  }
  if (!isObject(form.vintage) || !isObject(form.figures)) throw new TypeError(`${where} has no vintage or figures`);
  if (!isObject(source) || typeof source.publisher !== "string" || typeof source.summary_schema !== "string"
      || !Array.isArray(source.receipts) || !source.receipts.length
      || source.receipts.some((receipt) => !isObject(receipt) || typeof receipt.schema !== "string" || !SHA256.test(String(receipt.sha256 || "")))
      || source.receipt_schema !== source.receipts[0].schema || source.receipt_sha256 !== source.receipts[0].sha256) {
    throw new TypeError(`${where} does not name its source receipts`);
  }
  if (withDetail ? !isObject(form.detail) : Object.hasOwn(form, "detail") || Object.hasOwn(evidence, "does_not_establish")) {
    throw new TypeError(`${where} does not match its form`);
  }
}

/** The read model, refused unless its shape and indicator ids are the declared ones. */
export function validateProcurementOversightDocument(document) {
  if (!isObject(document) || document.schema !== PROCUREMENT_OVERSIGHT_SCHEMA || document.version !== PROCUREMENT_OVERSIGHT_VERSION) {
    throw new TypeError("procurement oversight read model has an unexpected schema");
  }
  if (!CIVIL_DAY.test(String(document.generated_at || ""))) throw new TypeError("procurement oversight read model has no generated_at day");
  if (!sameList(document.indicator_ids, PROCUREMENT_OVERSIGHT_INDICATORS) || !isObject(document.indicators)
      || !sameList(Object.keys(document.indicators), PROCUREMENT_OVERSIGHT_INDICATORS)) {
    throw new TypeError("procurement oversight read model does not carry exactly the declared indicators");
  }
  if (!sameList(document.evidentiary_statuses, PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES)
      || !sameList(document.match_statuses, PROCUREMENT_OVERSIGHT_MATCH_STATUSES)) {
    throw new TypeError("procurement oversight read model declares other statuses");
  }
  if (typeof document.coverage_statement !== "string" || !document.coverage_statement) {
    throw new TypeError("procurement oversight read model has no coverage statement");
  }
  for (const id of PROCUREMENT_OVERSIGHT_INDICATORS) {
    const entry = document.indicators[id];
    if (!isObject(entry)) throw new TypeError(`procurement oversight read model has no entry for ${id}`);
    checkForm(entry.overview, id, false);
    checkForm(entry.detail, id, true);
  }
  return document;
}

function requireDeclared(id) {
  if (!PROCUREMENT_OVERSIGHT_INDICATORS.includes(id)) throw new TypeError(`indicator must be one of: ${PROCUREMENT_OVERSIGHT_INDICATORS.join(", ")}`);
}

/** One indicator with its detail, read from a validated read model. */
export function projectProcurementOversightIndicator(document, id) {
  requireDeclared(id);
  return structuredClone(validateProcurementOversightDocument(document).indicators[id].detail);
}

/**
 * The bounded answer: every indicator's overview form, or one indicator's detail
 * form when `indicator` names it.
 */
export function projectProcurementOversight(document, { indicator = null } = {}) {
  validateProcurementOversightDocument(document);
  if (indicator !== null) requireDeclared(indicator);
  const selected = indicator === null ? PROCUREMENT_OVERSIGHT_INDICATORS : [indicator];
  const form = indicator === null ? "overview" : "detail";
  return {
    indicator,
    indicators: selected.map((id) => structuredClone(document.indicators[id][form])),
    coverage: {
      state: "observed",
      indicator_count: PROCUREMENT_OVERSIGHT_INDICATORS.length,
      returned: selected.length,
      population_basis: "full_population_receipt",
      statement: document.coverage_statement,
    },
    // The day the summaries were pinned. Each indicator's vintage names the
    // fiscal years, reporting periods or register day it measures.
    freshness: { as_of: document.generated_at },
  };
}

/** The published headline sentence of an indicator already read. */
export function procurementOversightHeadline(indicator) {
  if (!isObject(indicator) || !PROCUREMENT_OVERSIGHT_INDICATORS.includes(indicator.id) || typeof indicator.headline !== "string" || !indicator.headline) {
    throw new TypeError("procurement oversight indicator is not recognized");
  }
  return indicator.headline;
}
