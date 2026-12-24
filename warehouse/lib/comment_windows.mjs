/**
 * Deterministic measurement of printed written-comment intervals on proposed
 * NYC contract notices, kept strictly independent from legal applicability,
 * amount quality, and revision history.
 *
 * Schema: contract_comment_window.v1
 * Spec contract: warehouse/lib/comment_windows.md
 */

import { createHash } from "node:crypto";
import {
  contractPublicCommentEvidence,
  extractContractCommentDeadline,
} from "../../worker/src/lib/action_registry.mjs";

export const COMMENT_WINDOW_SCHEMA = "contract_comment_window.v1";
export const DEFAULT_RULE_VERSION = "nyc_charter_326_ppb_2_11_v1";

export const INTERVAL_BANDS = Object.freeze({
  ZERO: "zero",
  ONE_TO_SIX: "one_to_six",
  SEVEN_OR_MORE: "seven_or_more",
  REVERSED: "reversed",
  UNKNOWN: "unknown",
});

export const APPLICABILITY_STATUSES = Object.freeze({
  COVERED: "covered",
  NOT_COVERED_THRESHOLD: "not_covered_threshold",
  EXEMPT: "exempt",
  EXCEPTION_REVIEW: "exception_review",
  SCOPE_UNDETERMINED: "scope_undetermined",
  OUTSIDE_VERIFIED_PERIOD: "outside_verified_period",
});

export const COMMENT_WINDOW_RULES = Object.freeze({
  [DEFAULT_RULE_VERSION]: Object.freeze({
    id: DEFAULT_RULE_VERSION,
    effective_from: "2025-05-21",
    effective_to: null,
    minimum_notice_days: 7,
    threshold_cents_exclusive: 10_000_000, // strictly over $100,000.00
    same_party_unchanged_cap_cents: 1_000_000_000, // $10,000,000.00 ceiling
    citations: Object.freeze({
      charter: "NYC Charter §326",
      charter_url: "https://codelibrary.amlegal.com/codes/newyorkcity/latest/NYCcharter/0-0-0-6748",
      ppb_rules: "PPB Rules §§1-02(e), 2-11",
      ppb_rules_url: "https://www.nyc.gov/assets/mocs/downloads/Regulations/PPB/PPBRules.pdf",
      transition: "MOCS written public-comment transition (2025-05-21)",
      transition_url: "https://www.nyc.gov/site/mocs/about/public-hearing.page",
    }),
  }),
});

const MS_PER_DAY = 86_400_000;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/;
const US_DAY_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const STRICT_USD_RE = /^\$?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\s*$/;

const CONTRACT_FAMILY_RE = /contract award hearing|public comment.+contract award/i;
const JOIN_OR_STREAM_RE = /https:\/\/[^\s<>"')]*?(?:zoom\.us|teams\.microsoft\.com|webex\.com|meet\.google\.com|youtube\.com|youtu\.be|vimeo\.com|nyc\.gov\/[^\s<>"')]*livestream)/i;

const PPB_1_02_E_RE = /\b(?:ppb\s*)?(?:§\s*|section\s+)?1-02\s*\(\s*e\s*\)/i;
const COUNCIL_DISCRETIONARY_RE = /\b(?:city\s+council\s+discretionary|council\s+discretionary|discretionary\s+funding|line[\s-]item\s+appropriation)\b/i;
const EMERGENCY_RE = /\bemergency\b/i;
const ACCELERATED_RE = /\baccelerated\s+procurement\b/i;
const LITIGATION_RE = /\blitigation\b/i;
const COMPETITIVE_SEALED_BID_RE = /\bcompetitive\s+sealed\s+bid(?:ding|s)?\b/i;
const PREQUALIFIED_BID_RE = /\bpre[\s-]?qualified\b[^.\n]{0,40}\bbid|\bbid[^.\n]{0,40}\bpre[\s-]?qualified\b/i;
const BEST_VALUE_RE = /\bbest[\s-]value\b/i;
const RENEWAL_RE = /\brenewal\b/i;

function cleanText(value) {
  if (value == null) return "";
  return String(value).replace(/\s+/g, " ").trim();
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year, month) {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

/**
 * Parse a strict civil calendar date (YYYY-MM-DD, ISO date prefix, or MM/DD/YYYY)
 * without ambient timezone or Date rollover. Invalid dates such as 2026-02-30
 * fail explicitly with ok: false.
 */
export function parseCivilDay(value) {
  const raw = value == null ? null : String(value).trim();
  if (!raw) {
    return {
      ok: false,
      day: null,
      ordinal: null,
      year: null,
      month: null,
      dayOfMonth: null,
      reason: "missing_date",
      raw,
    };
  }
  let year = null;
  let month = null;
  let dayOfMonth = null;
  const iso = raw.match(ISO_DAY_RE);
  if (iso) {
    year = Number(iso[1]);
    month = Number(iso[2]);
    dayOfMonth = Number(iso[3]);
  } else {
    const us = raw.match(US_DAY_RE);
    if (us) {
      month = Number(us[1]);
      dayOfMonth = Number(us[2]);
      year = Number(us[3]);
    }
  }
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(dayOfMonth)) {
    return {
      ok: false,
      day: null,
      ordinal: null,
      year: null,
      month: null,
      dayOfMonth: null,
      reason: "unrecognized_date_format",
      raw,
    };
  }
  if (month < 1 || month > 12 || dayOfMonth < 1 || dayOfMonth > daysInMonth(year, month)) {
    return {
      ok: false,
      day: null,
      ordinal: null,
      year,
      month,
      dayOfMonth,
      reason: "impossible_calendar_date",
      raw,
    };
  }
  const day = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(dayOfMonth).padStart(2, "0")}`;
  const ordinal = Math.trunc(Date.UTC(year, month - 1, dayOfMonth) / MS_PER_DAY);
  return {
    ok: true,
    day,
    ordinal,
    year,
    month,
    dayOfMonth,
    reason: null,
    raw,
  };
}

export function classifyIntervalBand(days) {
  if (!Number.isInteger(days)) return INTERVAL_BANDS.UNKNOWN;
  if (days < 0) return INTERVAL_BANDS.REVERSED;
  if (days === 0) return INTERVAL_BANDS.ZERO;
  if (days <= 6) return INTERVAL_BANDS.ONE_TO_SIX;
  return INTERVAL_BANDS.SEVEN_OR_MORE;
}

/**
 * Compute exact civil-day difference (deadline - publication) using UTC calendar
 * ordinals so leap days and America/New_York DST transitions never distort counts.
 * Zero means same civil day, never zero hours.
 */
export function civilDayDifference(publicationValue, deadlineValue) {
  const pub = parseCivilDay(publicationValue);
  const due = parseCivilDay(deadlineValue);
  if (!pub.ok || !due.ok) {
    const reason = !pub.ok && !due.ok
      ? "missing_or_invalid_both_dates"
      : !pub.ok
        ? `publication_${pub.reason}`
        : `deadline_${due.reason}`;
    return {
      ok: false,
      publication_day: pub.ok ? pub.day : null,
      deadline_day: due.ok ? due.day : null,
      days: null,
      band: INTERVAL_BANDS.UNKNOWN,
      is_short: false,
      is_measured: false,
      needs_review: true,
      same_day_meaning: null,
      reason,
    };
  }
  const days = due.ordinal - pub.ordinal;
  const band = classifyIntervalBand(days);
  const isMeasured = band === INTERVAL_BANDS.ZERO
    || band === INTERVAL_BANDS.ONE_TO_SIX
    || band === INTERVAL_BANDS.SEVEN_OR_MORE;
  return {
    ok: true,
    publication_day: pub.day,
    deadline_day: due.day,
    days,
    band,
    is_short: band === INTERVAL_BANDS.ZERO || band === INTERVAL_BANDS.ONE_TO_SIX,
    is_measured: isMeasured,
    needs_review: band === INTERVAL_BANDS.REVERSED,
    same_day_meaning: band === INTERVAL_BANDS.ZERO ? "same_civil_day_not_zero_hours" : null,
    reason: band === INTERVAL_BANDS.REVERSED ? "deadline_precedes_publication" : null,
  };
}

/**
 * Parse a proposed maximum USD string or number strictly into exact integer cents.
 * Preserves raw text verbatim and rejects malformed punctuation such as
 * "$1,312.500.00" instead of fuzzy-repairing it. Never labels the result as a
 * contract award or payment.
 */
export function parseProposedMaximumCents(value) {
  if (value == null || String(value).trim() === "") {
    return {
      status: "missing",
      raw: null,
      cents: null,
      amount_basis: "proposed_maximum",
      inferred_payment: false,
      reason: "missing_amount",
    };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      return {
        status: "malformed",
        raw: String(value),
        cents: null,
        amount_basis: "proposed_maximum",
        inferred_payment: false,
        reason: "invalid_numeric_amount",
      };
    }
    const asText = String(value);
    if (/[eE]/.test(asText)) {
      return {
        status: "malformed",
        raw: asText,
        cents: null,
        amount_basis: "proposed_maximum",
        inferred_payment: false,
        reason: "scientific_notation_amount",
      };
    }
    return parseProposedMaximumCents(asText);
  }

  const raw = String(value);
  const trimmed = raw.trim();
  const match = trimmed.match(STRICT_USD_RE);
  if (!match) {
    return {
      status: "malformed",
      raw,
      cents: null,
      amount_basis: "proposed_maximum",
      inferred_payment: false,
      reason: "malformed_currency_format",
    };
  }
  const wholeDollars = Number(match[1].replace(/,/g, ""));
  const fracStr = (match[2] || "").padEnd(2, "0");
  const fracCents = fracStr ? Number(fracStr) : 0;
  const cents = wholeDollars * 100 + fracCents;
  if (!Number.isSafeInteger(cents) || cents < 0) {
    return {
      status: "malformed",
      raw,
      cents: null,
      amount_basis: "proposed_maximum",
      inferred_payment: false,
      reason: "amount_out_of_safe_integer_range",
    };
  }
  return {
    status: "parsed",
    raw,
    cents,
    amount_basis: "proposed_maximum",
    inferred_payment: false,
    reason: null,
  };
}

export function resolveCommentWindowRule(publicationDay, options = {}) {
  const rules = options.rules || COMMENT_WINDOW_RULES;
  const ruleVersion = options.ruleVersion || DEFAULT_RULE_VERSION;
  const rule = rules[ruleVersion] || null;
  if (!rule) {
    return {
      found: false,
      rule_version: ruleVersion,
      in_effective_period: false,
      reason: "unknown_rule_version",
      rule: null,
    };
  }
  const pub = parseCivilDay(publicationDay);
  if (!pub.ok) {
    return {
      found: true,
      rule_version: rule.id,
      in_effective_period: false,
      reason: "missing_or_invalid_publication_day",
      rule,
    };
  }
  if (rule.effective_from && pub.day < rule.effective_from) {
    return {
      found: true,
      rule_version: rule.id,
      in_effective_period: false,
      reason: "before_rule_effective_date",
      rule,
    };
  }
  const upperBound = options.verifiedThrough || rule.effective_to || null;
  if (upperBound && pub.day > upperBound) {
    return {
      found: true,
      rule_version: rule.id,
      in_effective_period: false,
      reason: "after_verified_rule_period",
      rule,
    };
  }
  return {
    found: true,
    rule_version: rule.id,
    in_effective_period: true,
    reason: null,
    rule,
  };
}

function stableCanonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableCanonicalJson).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableCanonicalJson(value[key])}`).join(",")}}`;
}

function computeInputDigest(notice) {
  return createHash("sha256").update(stableCanonicalJson(notice || {})).digest("hex");
}

function resolvePublicationEvidence(notice) {
  const m = notice || {};
  const officialRaw = m.issue_date ?? null;
  const onlineRaw = m.publication_date ?? m.start_date ?? null;
  const official = officialRaw != null && String(officialRaw).trim() !== ""
    ? parseCivilDay(officialRaw)
    : null;
  const online = onlineRaw != null && String(onlineRaw).trim() !== ""
    ? parseCivilDay(onlineRaw)
    : null;

  if (official && official.ok && online && online.ok) {
    const discrepancy = official.day !== online.day;
    return {
      publication_day: official.day,
      resolved_from: discrepancy ? "official_print_issue" : "official_issue_and_online",
      official_issue_day: official.day,
      official_issue_page: m.issue_page ?? null,
      official_issue_url: m.issue_url ?? null,
      online_start_day: online.day,
      discrepancy,
      invalid_raw: null,
      reason: null,
    };
  }
  if (official) {
    return {
      publication_day: official.ok ? official.day : null,
      resolved_from: "official_print_issue",
      official_issue_day: official.ok ? official.day : null,
      official_issue_page: m.issue_page ?? null,
      official_issue_url: m.issue_url ?? null,
      online_start_day: online && online.ok ? online.day : null,
      discrepancy: false,
      invalid_raw: official.ok ? null : official.raw,
      reason: official.ok ? null : official.reason,
    };
  }
  if (online) {
    return {
      publication_day: online.ok ? online.day : null,
      resolved_from: m.publication_date != null ? "publication_date" : "start_date",
      official_issue_day: null,
      official_issue_page: m.issue_page ?? null,
      official_issue_url: m.issue_url ?? null,
      online_start_day: online.ok ? online.day : null,
      discrepancy: false,
      invalid_raw: online.ok ? null : online.raw,
      reason: online.ok ? null : online.reason,
    };
  }
  return {
    publication_day: null,
    resolved_from: null,
    official_issue_day: null,
    official_issue_page: m.issue_page ?? null,
    official_issue_url: m.issue_url ?? null,
    online_start_day: null,
    discrepancy: false,
    invalid_raw: null,
    reason: "missing_date",
  };
}

function exclusionReasonForNonQualifyingNotice(notice) {
  const m = notice || {};
  const section = cleanText(m.section_name);
  const type = cleanText(m.type_of_notice_description);
  if (!CONTRACT_FAMILY_RE.test(section) && !CONTRACT_FAMILY_RE.test(type)) {
    return "outside_contract_comment_family";
  }
  const body = [
    m.notice_text,
    m.additional_description_1,
    m.additional_description_2,
    m.additional_description_3,
  ].filter(Boolean).join("\n");
  if (
    m.participation_url
    || m.street_address_1
    || m.building_name
    || JOIN_OR_STREAM_RE.test(body)
  ) {
    return "live_hearing_or_venue_present";
  }
  return "missing_written_comment_evidence";
}

function proposalCorpus(proposal, notice) {
  return [
    proposal.selection_method_description,
    proposal.special_case_reason_description,
    proposal.procurement_action,
    proposal.exemption_reason,
    proposal.statutory_citation,
    proposal.funding_source,
    notice.selection_method_description,
    notice.special_case_reason_description,
  ].map(cleanText).filter(Boolean).join(" | ");
}

function collectNonExemptFactors(proposal, notice, corpus) {
  const factors = [];
  if (proposal.ppb_1_02_e === true || notice.ppb_1_02_e === true || PPB_1_02_E_RE.test(corpus)) {
    factors.push({
      code: "ppb_1_02_e_source_selection_relief",
      effect: "source_selection_relief_only",
      waives_public_comment: false,
      citation: "PPB §1-02(e); NYC Charter §326; PPB §2-11",
      source: cleanText(proposal.statutory_citation || proposal.special_case_reason_description || notice.special_case_reason_description) || "notice_metadata",
      rationale: "PPB §1-02(e) provides source-selection relief only and does not waive public comment notice under NYC Charter §326 and PPB §2-11.",
    });
  }
  if (
    proposal.council_discretionary === true
    || notice.council_discretionary === true
    || COUNCIL_DISCRETIONARY_RE.test(corpus)
  ) {
    factors.push({
      code: "council_discretionary_funding",
      effect: "does_not_waive_notice",
      waives_public_comment: false,
      citation: "NYC Charter §326; PPB §2-11",
      source: cleanText(proposal.funding_source || proposal.special_case_reason_description || notice.special_case_reason_description) || "notice_metadata",
      rationale: "City Council discretionary funding alone does not waive written public comment notice.",
    });
  }
  return factors;
}

function screenStatutoryExceptions(proposal, notice, amount, rule, corpus) {
  const exceptions = [];
  const declared = cleanText(proposal.exemption || "").toLowerCase();
  const sourceLabel = cleanText(
    proposal.exemption_source
      || proposal.selection_method_description
      || proposal.special_case_reason_description
      || notice.selection_method_description
      || notice.special_case_reason_description
  ) || "notice_metadata";

  if (declared === "emergency" || EMERGENCY_RE.test(corpus)) {
    exceptions.push({
      code: "emergency_procurement",
      status: "exempt",
      waives_public_comment: true,
      citation: "NYC Charter §§315, 326; PPB §§2-11, 3-06",
      source: sourceLabel,
      rationale: "Emergency procurement exception documented in source metadata; routed to separate exception review.",
    });
  }

  if (declared === "accelerated_procurement" || ACCELERATED_RE.test(corpus)) {
    exceptions.push({
      code: "accelerated_procurement",
      status: "exempt",
      waives_public_comment: true,
      citation: "PPB §§2-11, 3-07",
      source: sourceLabel,
      rationale: "Accelerated procurement exception documented in source metadata; routed to separate exception review.",
    });
  }

  if (declared === "litigation" || LITIGATION_RE.test(corpus)) {
    exceptions.push({
      code: "litigation_procurement",
      status: "exempt",
      waives_public_comment: true,
      citation: "PPB §2-11",
      source: sourceLabel,
      rationale: "Litigation-related procurement exception documented in source metadata; routed to separate exception review.",
    });
  }

  const isPrequalifiedBid = declared === "prequalified_vendor_bid" || PREQUALIFIED_BID_RE.test(corpus);
  const isSealedBid = declared === "competitive_sealed_bid" || COMPETITIVE_SEALED_BID_RE.test(corpus);
  const isBestValue = proposal.best_value === true || notice.best_value === true || BEST_VALUE_RE.test(corpus);

  if (isPrequalifiedBid || isSealedBid) {
    if (isBestValue) {
      exceptions.push({
        code: "sealed_bid_best_value_qualification",
        status: "exception_review",
        waives_public_comment: false,
        citation: "NYC Charter §326; PPB §2-11",
        source: sourceLabel,
        rationale: "Sealed bidding with best-value qualification does not auto-exempt; held for separate applicability review.",
      });
    } else {
      exceptions.push({
        code: isPrequalifiedBid ? "prequalified_vendor_bid" : "competitive_sealed_bid",
        status: "exempt",
        waives_public_comment: true,
        citation: "NYC Charter §326; PPB §2-11",
        source: sourceLabel,
        rationale: isPrequalifiedBid
          ? "Competitive sealed bid from prequalified vendors without best-value qualification; routed to separate exception review."
          : "Competitive sealed bidding without best-value qualification; routed to separate exception review.",
      });
    }
  }

  const isRenewal = declared === "qualifying_renewal"
    || declared === "renewal"
    || cleanText(proposal.procurement_action).toLowerCase() === "renewal"
    || RENEWAL_RE.test(corpus);
  if (isRenewal) {
    const qualifying = proposal.renewal_qualifying === true
      || (declared === "qualifying_renewal" && Boolean(proposal.exemption_source || proposal.renewal_evidence?.verified === true));
    if (qualifying) {
      exceptions.push({
        code: "qualifying_renewal",
        status: "exempt",
        waives_public_comment: true,
        citation: "PPB §2-11",
        source: cleanText(proposal.renewal_evidence?.source || sourceLabel),
        rationale: "Verified qualifying renewal under PPB §2-11; routed to separate exception review.",
      });
    } else {
      exceptions.push({
        code: "unresolved_renewal",
        status: "exception_review",
        waives_public_comment: false,
        citation: "PPB §2-11",
        source: sourceLabel,
        rationale: "Renewal indicated without verified qualifying-renewal terms; held for separate applicability review.",
      });
    }
  }

  const samePartyFlag = declared === "materially_unchanged_same_party"
    || proposal.same_party === true
    || proposal.materially_unchanged === true;
  if (samePartyFlag) {
    if (amount.cents != null && amount.cents > rule.same_party_unchanged_cap_cents) {
      exceptions.push({
        code: "same_party_exceeds_10m_limit",
        status: "not_applicable",
        waives_public_comment: false,
        citation: "PPB §2-11",
        source: sourceLabel,
        rationale: "Proposed maximum exceeds the $10,000,000 cap for materially unchanged same-party contracts.",
      });
    } else if (proposal.same_party === true && proposal.materially_unchanged === true) {
      exceptions.push({
        code: "materially_unchanged_same_party",
        status: "exempt",
        waives_public_comment: true,
        citation: "PPB §2-11",
        source: sourceLabel,
        rationale: "Verified materially unchanged same-party contract at or below $10,000,000; routed to separate exception review.",
      });
    } else {
      exceptions.push({
        code: "same_party_unchanged_unverified",
        status: "exception_review",
        waives_public_comment: false,
        citation: "PPB §2-11",
        source: sourceLabel,
        rationale: "Same-party / materially unchanged claim lacks full verification; held for separate applicability review.",
      });
    }
  }

  return exceptions;
}

/**
 * Evaluate legal applicability for a single child proposal strictly independently
 * of printed interval arithmetic. Never issues an automated finding of illegality.
 */
export function evaluateProposalApplicability(proposal = {}, context = {}) {
  const notice = context.notice || {};
  const amount = proposal.amount || parseProposedMaximumCents(
    proposal.proposed_maximum ?? proposal.contract_amount ?? proposal.maximum_usd
  );
  const ruleResolution = resolveCommentWindowRule(context.publication_day, {
    ruleVersion: context.ruleVersion,
    rules: context.rules,
    verifiedThrough: context.verifiedThrough,
  });

  const base = {
    rule_version: ruleResolution.rule_version,
    effective_from: ruleResolution.rule ? ruleResolution.rule.effective_from : null,
    effective_to: ruleResolution.rule ? ruleResolution.rule.effective_to : null,
    citations: ruleResolution.rule ? ruleResolution.rule.citations : null,
    threshold_cents_exclusive: ruleResolution.rule ? ruleResolution.rule.threshold_cents_exclusive : null,
    threshold_met: null,
    exceptions: [],
    non_exempt_factors: [],
    review_bucket: null,
    no_illegality_finding: true,
    inferred_payment: false,
  };

  if (!ruleResolution.found) {
    return {
      ...base,
      status: APPLICABILITY_STATUSES.SCOPE_UNDETERMINED,
      reason: ruleResolution.reason,
    };
  }
  if (!ruleResolution.in_effective_period) {
    const isPeriodHold = ruleResolution.reason === "before_rule_effective_date"
      || ruleResolution.reason === "after_verified_rule_period";
    return {
      ...base,
      status: isPeriodHold
        ? APPLICABILITY_STATUSES.OUTSIDE_VERIFIED_PERIOD
        : APPLICABILITY_STATUSES.SCOPE_UNDETERMINED,
      reason: ruleResolution.reason,
    };
  }

  const rule = ruleResolution.rule;
  const corpus = proposalCorpus(proposal, notice);
  const nonExemptFactors = collectNonExemptFactors(proposal, notice, corpus);

  if (amount.status !== "parsed") {
    return {
      ...base,
      status: APPLICABILITY_STATUSES.SCOPE_UNDETERMINED,
      reason: amount.status === "malformed" ? "malformed_amount" : "missing_amount",
      non_exempt_factors: nonExemptFactors,
      review_bucket: "amount_review",
    };
  }

  if (amount.cents <= rule.threshold_cents_exclusive) {
    return {
      ...base,
      status: APPLICABILITY_STATUSES.NOT_COVERED_THRESHOLD,
      threshold_met: false,
      reason: "at_or_below_threshold",
      non_exempt_factors: nonExemptFactors,
    };
  }

  const exceptions = screenStatutoryExceptions(proposal, notice, amount, rule, corpus);
  const hasExempt = exceptions.some((item) => item.status === "exempt");
  const hasExceptionReview = exceptions.some((item) => item.status === "exception_review");

  if (hasExempt) {
    return {
      ...base,
      status: APPLICABILITY_STATUSES.EXEMPT,
      threshold_met: true,
      reason: exceptions.find((item) => item.status === "exempt").code,
      exceptions,
      non_exempt_factors: nonExemptFactors,
      review_bucket: "exception_review",
    };
  }
  if (hasExceptionReview) {
    return {
      ...base,
      status: APPLICABILITY_STATUSES.EXCEPTION_REVIEW,
      threshold_met: true,
      reason: exceptions.find((item) => item.status === "exception_review").code,
      exceptions,
      non_exempt_factors: nonExemptFactors,
      review_bucket: "exception_review",
    };
  }

  return {
    ...base,
    status: APPLICABILITY_STATUSES.COVERED,
    threshold_met: true,
    reason: "over_threshold_no_known_exemption",
    exceptions,
    non_exempt_factors: nonExemptFactors,
  };
}

function normalizeChildProposals(notice) {
  const m = notice || {};
  if (Array.isArray(m.proposals) && m.proposals.length > 0) {
    return m.proposals;
  }
  return [
    {
      proposal_id: m.proposal_id || null,
      epin: m.epin ?? m.pin ?? null,
      vendor_name: m.vendor_name ?? null,
      proposed_maximum: m.proposed_maximum ?? m.contract_amount ?? m.maximum_usd ?? null,
      selection_method_description: m.selection_method_description ?? null,
      special_case_reason_description: m.special_case_reason_description ?? null,
      procurement_action: m.procurement_action ?? null,
      exemption: m.exemption ?? null,
      exemption_source: m.exemption_source ?? null,
      exemption_reason: m.exemption_reason ?? null,
      best_value: m.best_value ?? false,
      renewal_qualifying: m.renewal_qualifying ?? false,
      renewal_evidence: m.renewal_evidence ?? null,
      same_party: m.same_party ?? false,
      materially_unchanged: m.materially_unchanged ?? false,
      ppb_1_02_e: m.ppb_1_02_e ?? false,
      council_discretionary: m.council_discretionary ?? false,
      statutory_citation: m.statutory_citation ?? null,
      funding_source: m.funding_source ?? null,
    },
  ];
}

function buildProposalMeasurement(rawProposal, index, notice, context) {
  const requestId = cleanText(notice.request_id) || "unknown";
  const rawEpin = rawProposal.epin != null && String(rawProposal.epin).trim() !== ""
    ? String(rawProposal.epin).trim()
    : (rawProposal.pin != null && String(rawProposal.pin).trim() !== "" ? String(rawProposal.pin).trim() : null);
  const vendorName = cleanText(rawProposal.vendor_name) || null;
  const proposalId = cleanText(rawProposal.proposal_id)
    || `${requestId}#${rawEpin || `proposal-${index + 1}`}`;
  const amount = parseProposedMaximumCents(
    rawProposal.proposed_maximum ?? rawProposal.contract_amount ?? rawProposal.maximum_usd
  );
  const applicability = evaluateProposalApplicability(
    { ...rawProposal, amount },
    context,
  );
  return {
    proposal_id: proposalId,
    epin: rawEpin, // preserved verbatim without fuzzy repair
    vendor_name: vendorName,
    amount,
    applicability,
  };
}

/**
 * Measure a proposed-contract notice into a versioned contract_comment_window.v1
 * receipt. Keeps printed civil-day interval arithmetic strictly independent from
 * per-proposal legal applicability and amount quality.
 */
export function measureCommentWindow(notice = {}, options = {}) {
  const m = notice || {};
  const requestId = cleanText(m.request_id) || null;
  const agencyName = cleanText(m.agency_name) || null;
  const publication = resolvePublicationEvidence(m);
  const publicCommentEvidence = contractPublicCommentEvidence(m);
  const deadlineExtraction = publicCommentEvidence
    ? publicCommentEvidence.deadline_extraction
    : extractContractCommentDeadline(m);

  const reviewReasons = [];
  let disposition = "excluded";
  let exclusionReason = null;
  let interval = {
    days: null,
    band: INTERVAL_BANDS.UNKNOWN,
    is_short: false,
    is_measured: false,
    needs_review: false,
    same_day_meaning: null,
    reason: null,
  };

  if (!publicCommentEvidence) {
    disposition = "excluded";
    exclusionReason = exclusionReasonForNonQualifyingNotice(m);
    interval.reason = exclusionReason;
  } else if (deadlineExtraction.conflicts.length > 0) {
    disposition = "unresolved";
    reviewReasons.push("deadline_evidence_conflict");
    interval.needs_review = true;
    interval.reason = "deadline_evidence_conflict";
  } else if (!deadlineExtraction.day) {
    disposition = "unresolved";
    reviewReasons.push("missing_explicit_comment_deadline");
    interval.needs_review = true;
    interval.reason = "missing_explicit_comment_deadline";
  } else {
    const diff = civilDayDifference(publication.publication_day, deadlineExtraction.day);
    interval = {
      days: diff.days,
      band: diff.band,
      is_short: diff.is_short,
      is_measured: diff.is_measured,
      needs_review: diff.needs_review,
      same_day_meaning: diff.same_day_meaning,
      reason: diff.reason,
    };
    if (!diff.ok) {
      disposition = "unresolved";
      reviewReasons.push(diff.reason || "invalid_publication_or_deadline_date");
    } else if (diff.band === INTERVAL_BANDS.REVERSED) {
      disposition = "unresolved";
      reviewReasons.push("reversed_dates");
    } else {
      disposition = "measured";
    }
  }

  if (publication.discrepancy) {
    reviewReasons.push("publication_date_discrepancy_resolved_to_print_issue");
  }

  const ruleVersion = options.ruleVersion || DEFAULT_RULE_VERSION;
  const ruleResolution = resolveCommentWindowRule(publication.publication_day, {
    ruleVersion,
    rules: options.rules,
    verifiedThrough: options.verifiedThrough,
  });

  const proposalContext = {
    notice: m,
    publication_day: publication.publication_day,
    ruleVersion,
    rules: options.rules,
    verifiedThrough: options.verifiedThrough,
  };
  const proposals = normalizeChildProposals(m).map((child, index) => (
    buildProposalMeasurement(child, index, m, proposalContext)
  ));

  const officialNoticeUrl = (publicCommentEvidence && publicCommentEvidence.official_notice_url)
    || m.official_notice_url
    || (requestId ? `https://a856-cityrecord.nyc.gov/RequestDetail/${encodeURIComponent(requestId)}` : null);

  return {
    schema_version: COMMENT_WINDOW_SCHEMA,
    request_id: requestId,
    agency_name: agencyName,
    section_name: cleanText(m.section_name) || null,
    type_of_notice_description: cleanText(m.type_of_notice_description) || null,
    official_notice_url: officialNoticeUrl,
    observed_at: options.observedAt ?? m.observed_at ?? null,
    vintage: options.vintage ?? m.snapshot_date ?? null,
    input_digest: computeInputDigest(m),
    disposition,
    exclusion_reason: exclusionReason,
    review_reasons: reviewReasons,
    publication,
    deadline: {
      day: deadlineExtraction.day,
      local_time: deadlineExtraction.local_time,
      operator: deadlineExtraction.operator,
      precision: deadlineExtraction.precision,
      source_span: deadlineExtraction.source_span,
      conflicts: deadlineExtraction.conflicts,
      timezone: "America/New_York",
    },
    interval,
    rule_version: ruleResolution.rule_version,
    rule_in_effective_period: ruleResolution.in_effective_period,
    proposals,
    lineage: {
      prior_references: [],
      successor_references: [],
      supersession_basis: null,
    },
    no_illegality_finding: true,
    inferred_payment: false,
  };
}

function accumulateProposalSummary(record, state) {
  const proposals = Array.isArray(record.proposals) ? record.proposals : [];
  for (const proposal of proposals) {
    state.proposalCounts.total += 1;
    const status = proposal.applicability && proposal.applicability.status
      ? proposal.applicability.status
      : APPLICABILITY_STATUSES.SCOPE_UNDETERMINED;
    state.proposalCounts.by_applicability[status] = (state.proposalCounts.by_applicability[status] || 0) + 1;

    const dedupeKey = proposal.proposal_id || `${record.request_id || "unknown"}:${proposal.epin || ""}:${proposal.vendor_name || ""}`;
    if (proposal.amount && proposal.amount.status === "parsed") {
      state.proposalCounts.usable_amount += 1;
      if (!state.seenProposalKeys.has(dedupeKey)) {
        state.seenProposalKeys.add(dedupeKey);
        state.usableCents += proposal.amount.cents;
        state.usableProposalCount += 1;
      }
    } else if (proposal.amount && proposal.amount.status === "malformed") {
      state.proposalCounts.malformed_amount += 1;
      state.unresolvedProposalCount += 1;
    } else {
      state.proposalCounts.missing_amount += 1;
      state.unresolvedProposalCount += 1;
    }
  }
}

function ensureAgencyMonthBucket(buckets, agency, month) {
  const key = `${agency}::${month}`;
  if (!buckets.has(key)) {
    buckets.set(key, {
      agency_name: agency,
      month,
      candidates: 0,
      excluded: 0,
      unresolved: 0,
      measured: 0,
      zero: 0,
      one_to_six: 0,
      seven_or_more: 0,
      short: 0,
      proposal_count: 0,
      source_request_ids: [],
    });
  }
  return buckets.get(key);
}

/**
 * Reconcile a set of measured comment-window records while keeping notice counts
 * and proposal counts strictly separate and summing unambiguous proposed maxima
 * in exact integer cents.
 */
export function summarizeCommentWindows(records = []) {
  const noticeCounts = {
    candidates: 0,
    excluded: 0,
    unresolved: 0,
    measured: 0,
    short: 0,
    by_band: {
      [INTERVAL_BANDS.ZERO]: 0,
      [INTERVAL_BANDS.ONE_TO_SIX]: 0,
      [INTERVAL_BANDS.SEVEN_OR_MORE]: 0,
      [INTERVAL_BANDS.REVERSED]: 0,
      [INTERVAL_BANDS.UNKNOWN]: 0,
    },
  };
  const proposalState = {
    proposalCounts: {
      total: 0,
      usable_amount: 0,
      malformed_amount: 0,
      missing_amount: 0,
      by_applicability: {
        [APPLICABILITY_STATUSES.COVERED]: 0,
        [APPLICABILITY_STATUSES.NOT_COVERED_THRESHOLD]: 0,
        [APPLICABILITY_STATUSES.EXEMPT]: 0,
        [APPLICABILITY_STATUSES.EXCEPTION_REVIEW]: 0,
        [APPLICABILITY_STATUSES.SCOPE_UNDETERMINED]: 0,
        [APPLICABILITY_STATUSES.OUTSIDE_VERIFIED_PERIOD]: 0,
      },
    },
    seenProposalKeys: new Set(),
    usableCents: 0,
    usableProposalCount: 0,
    unresolvedProposalCount: 0,
  };
  const publicationDays = new Set();
  const measuredPublicationDays = new Set();
  const agencyMonthBuckets = new Map();

  for (const record of records) {
    noticeCounts.candidates += 1;
    if (record.disposition === "excluded") noticeCounts.excluded += 1;
    else if (record.disposition === "unresolved") noticeCounts.unresolved += 1;
    else if (record.disposition === "measured") noticeCounts.measured += 1;

    const band = record.interval?.band || INTERVAL_BANDS.UNKNOWN;
    noticeCounts.by_band[band] = (noticeCounts.by_band[band] || 0) + 1;
    if (record.disposition === "measured" && record.interval?.is_short) {
      noticeCounts.short += 1;
    }

    const pubDay = record.publication?.publication_day || null;
    if (pubDay) {
      publicationDays.add(pubDay);
      if (record.disposition === "measured") measuredPublicationDays.add(pubDay);
    }

    const bucket = ensureAgencyMonthBucket(
      agencyMonthBuckets,
      record.agency_name || "Unknown Agency",
      pubDay ? pubDay.slice(0, 7) : "unknown",
    );
    bucket.candidates += 1;
    if (record.disposition === "excluded") bucket.excluded += 1;
    else if (record.disposition === "unresolved") bucket.unresolved += 1;
    else if (record.disposition === "measured") {
      bucket.measured += 1;
      if (band === INTERVAL_BANDS.ZERO) bucket.zero += 1;
      else if (band === INTERVAL_BANDS.ONE_TO_SIX) bucket.one_to_six += 1;
      else if (band === INTERVAL_BANDS.SEVEN_OR_MORE) bucket.seven_or_more += 1;
      if (record.interval?.is_short) bucket.short += 1;
    }
    bucket.proposal_count += Array.isArray(record.proposals) ? record.proposals.length : 0;
    if (record.request_id) bucket.source_request_ids.push(record.request_id);

    accumulateProposalSummary(record, proposalState);
  }

  return {
    schema_version: COMMENT_WINDOW_SCHEMA,
    notice_counts: noticeCounts,
    publication_days: [...publicationDays].sort(),
    measured_publication_days: [...measuredPublicationDays].sort(),
    proposal_counts: proposalState.proposalCounts,
    proposed_maxima: {
      amount_basis: "proposed_maximum",
      inferred_payment: false,
      usable_cents: proposalState.usableCents,
      usable_proposal_count: proposalState.usableProposalCount,
      unresolved_proposal_count: proposalState.unresolvedProposalCount,
      distinct_proposal_keys: [...proposalState.seenProposalKeys].sort(),
    },
    by_agency_month: [...agencyMonthBuckets.values()].sort((a, b) => (
      a.agency_name.localeCompare(b.agency_name) || a.month.localeCompare(b.month)
    )),
  };
}
