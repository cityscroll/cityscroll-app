/**
 * Optional contract size signals shared by Search result cards.
 *
 * Every signal is a projection of a fact already observed on the source record,
 * its provenance, an open-notice lookup, or a packet subject digest. A missing
 * amount never becomes a zero/estimated value and an unknown size tier is
 * omitted rather than guessed.
 */

export const CONTRACT_SIZE_SIGNAL_SCHEMA = "cityscroll.contract_size_signals.v1";

export const CONTRACT_SIZE_TIERS = Object.freeze({
  SMALL_FAST_TRACK: "small_fast_track",
  MWBE_SMALL_PURCHASE: "mwbe_small_purchase",
  MID_COMPETITIVE: "mid_competitive",
  MAJOR: "major",
});

export const CONTRACT_SIZE_BOUNDARIES_USD = Object.freeze({
  small_fast_track_max_usd: 100_000,
  mwbe_small_purchase_max_usd: 1_500_000,
  major_min_usd: 5_000_000,
});

const MAX_SAFE_USD = Number.MAX_SAFE_INTEGER / 100;
const USD_TEXT = /^\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/;
const MWBE_METHOD = /\bM\s*\/?\s*WBE\b|\bM\s*WBE\b|MINORITY.{0,24}WOMEN/i;
const SMALL_PURCHASE_METHOD = /\bSMALL\s+PURCHASE\b|\bMICRO\s*-?\s*PURCHASE\b|\bTARGETED\s+SMALL\s+PURCHASE\b/i;

function cleanText(value, max = 240) {
  return String(value ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max) || null;
}

/** Parse only a positive finite USD figure from a number or explicit currency text. */
export function positiveContractUsd(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 && value <= MAX_SAFE_USD ? value : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !USD_TEXT.test(trimmed)) return null;
  const numeric = Number(trimmed.replace(/[$,]/g, ""));
  return Number.isFinite(numeric) && numeric > 0 && numeric <= MAX_SAFE_USD ? numeric : null;
}

function normalizedAmountPeriod(value, fallback = null) {
  const raw = cleanText(value, 40)?.toLowerCase().replace(/[\s-]+/g, "_");
  if (!raw) return fallback;
  if (raw === "full_term" || raw === "total" || raw === "contract_term" || raw === "term") return "full_term";
  if (raw === "annual" || raw === "yearly" || raw === "per_year" || raw === "annualized") return "annual";
  return fallback;
}

/** Classify a publisher selection-method label into the two statutory small-purchase families. */
export function contractSizeMethodFamily(selectionMethod) {
  const label = cleanText(selectionMethod, 240);
  if (!label) return null;
  if (MWBE_METHOD.test(label) && SMALL_PURCHASE_METHOD.test(label)) {
    return "mwbe_small_purchase";
  }
  if (SMALL_PURCHASE_METHOD.test(label)) return "small_purchase";
  return null;
}

/**
 * Derive the NYC statutory size tier from a measured amount and/or method.
 * Amount boundaries: <= $100K small/fast-track; >= $5M major; > $100K and
 * < $5M mid-competitive. An M/WBE noncompetitive small purchase stays in its
 * named tier only through its $1.5M ceiling. Unknown inputs return null.
 */
export function deriveContractSizeTier({
  amount_usd = null,
  amount = null,
  selection_method = null,
  packet_estimate = null,
} = {}) {
  const measuredAmount = positiveContractUsd(amount_usd ?? amount);
  const method = contractSizeMethodFamily(selection_method);
  const tierForAmount = (value) => {
    if (value >= CONTRACT_SIZE_BOUNDARIES_USD.major_min_usd) return CONTRACT_SIZE_TIERS.MAJOR;
    if (method === "mwbe_small_purchase") {
      return value <= CONTRACT_SIZE_BOUNDARIES_USD.mwbe_small_purchase_max_usd
        ? CONTRACT_SIZE_TIERS.MWBE_SMALL_PURCHASE
        : CONTRACT_SIZE_TIERS.MID_COMPETITIVE;
    }
    if (method === "small_purchase") return CONTRACT_SIZE_TIERS.SMALL_FAST_TRACK;
    if (value <= CONTRACT_SIZE_BOUNDARIES_USD.small_fast_track_max_usd) {
      return CONTRACT_SIZE_TIERS.SMALL_FAST_TRACK;
    }
    return CONTRACT_SIZE_TIERS.MID_COMPETITIVE;
  };
  if (measuredAmount != null) return tierForAmount(measuredAmount);
  if (method === "small_purchase") return CONTRACT_SIZE_TIERS.SMALL_FAST_TRACK;
  if (method === "mwbe_small_purchase") return CONTRACT_SIZE_TIERS.MWBE_SMALL_PURCHASE;
  const estimate = normalizePacketEstimate(packet_estimate);
  if (estimate) {
    const minTier = tierForAmount(estimate.min_usd);
    const maxTier = tierForAmount(estimate.max_usd);
    if (minTier === maxTier) return minTier;
  }
  return null;
}

/** Normalize a cited packet estimate to the public card shape. */
export function normalizePacketEstimate(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw.value && typeof raw.value === "object" && !Array.isArray(raw.value) ? raw.value : raw;
  const sourceRef = cleanText(raw.source_ref ?? value.source_ref, 600);
  if (!sourceRef) return null;
  const minUsd = positiveContractUsd(raw.min_usd ?? raw.low_usd ?? value.min_usd ?? value.low_usd);
  const maxUsd = positiveContractUsd(raw.max_usd ?? raw.high_usd ?? value.max_usd ?? value.high_usd);
  if (minUsd == null || maxUsd == null || maxUsd < minUsd) return null;
  return Object.freeze({
    min_usd: minUsd,
    max_usd: maxUsd,
    source_ref: sourceRef,
  });
}

function lookupFrom(source, keys) {
  if (!source) return null;
  if (source instanceof Map) {
    for (const key of keys) {
      if (!key) continue;
      const hit = source.get(key);
      if (hit != null) return hit;
    }
    return null;
  }
  if (typeof source !== "object") return null;
  for (const key of keys) {
    if (!key) continue;
    if (Object.hasOwn(source, key) && source[key] != null) return source[key];
  }
  return null;
}

function normalizedLookup(source) {
  if (source instanceof Map) return source;
  if (!source || typeof source !== "object") return null;
  return source;
}

function noticeIdsFor(document, browse, digest, openNotice) {
  const ids = [
    browse?.request_id,
    document?.request_id,
    digest?.request_id,
    openNotice?.request_id,
  ];
  const refs = [
    ...(Array.isArray(document?.source_observation_refs) ? document.source_observation_refs : []),
    ...(Array.isArray(document?.provenance?.notice_evidence)
      ? document.provenance.notice_evidence.map((entry) => entry?.href || entry?.request_id)
      : []),
  ];
  for (const ref of refs) {
    const text = cleanText(ref, 240);
    if (!text) continue;
    const match = /^(?:notice|ocp_award|city_record|city_record_notice):(\d{6,})$/i.exec(text)
      || /^\/notices\/(\d{6,})$/i.exec(text);
    ids.push(match ? match[1] : text.replace(/^notice:/i, ""));
  }
  return [...new Set(ids.map((id) => cleanText(id, 160)).filter(Boolean))];
}

function findDigest(lookups, noticeIds, rfpIds) {
  const byNotice = normalizedLookup(
    lookups?.subjectDigests
    || lookups?.digests
    || lookups?.subject_digests
    || lookups?.procurementDocuments?.subject_digests
    || lookups?.procurement_documents?.subject_digests,
  );
  const keys = [];
  for (const id of noticeIds) {
    keys.push(`notice:${id}`, id);
  }
  const direct = lookupFrom(byNotice, keys);
  if (direct) return direct;
  const byRfp = normalizedLookup(lookups?.digestsByRfpId || lookups?.rfpDigests);
  if (byRfp && rfpIds.length) {
    const hit = lookupFrom(byRfp, rfpIds);
    if (hit) return hit;
  }
  return null;
}

function findOpenNotice(lookups, noticeIds) {
  const source = lookups?.openNotices
    || lookups?.openSolicitations
    || lookups?.money_open_solicitations;
  if (!source) return null;
  if (Array.isArray(source)) {
    return source.find((row) => noticeIds.includes(cleanText(row?.request_id, 160))) || null;
  }
  if (Array.isArray(source?.notices)) {
    return source.notices.find((row) => noticeIds.includes(cleanText(row?.request_id, 160))) || null;
  }
  return lookupFrom(source, noticeIds);
}

function firstText(candidates, max = 240) {
  for (const candidate of candidates) {
    const text = cleanText(candidate, max);
    if (text) return text;
  }
  return null;
}

function evidenceMetadataMethods(document) {
  const metadata = document?.provenance?.evidence_metadata;
  if (!metadata) return [];
  if (Array.isArray(metadata)) return metadata;
  return [metadata];
}

function budgetAmount(budget) {
  if (!budget || typeof budget !== "object" || Array.isArray(budget)) return null;
  if (budget.meaning != null && budget.meaning !== "solicitation_budget") return null;
  if (budget.origin != null && budget.origin !== "published") return null;
  return positiveContractUsd(budget.amount_usd);
}

function firstMeasuredAmount({ document, browse, noticeFields, digest, openNotice }) {
  const direct = positiveContractUsd(document?.amount_usd);
  if (direct != null) {
    return {
      amount: direct,
      period: normalizedAmountPeriod(document?.amount_period, "full_term"),
    };
  }
  for (const budget of [
    browse?.solicitation_budget,
    browse?.budget,
    document?.solicitation_budget,
    document?.budget,
    document?.fields?.budget,
    document?.provenance?.solicitation_budget,
  ]) {
    const amount = budgetAmount(budget);
    if (amount != null) {
      return {
        amount,
        period: normalizedAmountPeriod(budget?.amount_period || browse?.amount_period || document?.amount_period, "full_term"),
      };
    }
  }
  for (const candidate of [
    browse?.estimated_value_usd,
    document?.estimated_value_usd,
    digest?.estimated_value_usd,
    openNotice?.estimated_value_usd,
  ]) {
    const amount = positiveContractUsd(candidate);
    if (amount != null) {
      return {
        amount,
        period: normalizedAmountPeriod(
          browse?.amount_period || document?.amount_period || digest?.amount_period || openNotice?.amount_period,
          "full_term",
        ),
      };
    }
  }
  for (const candidate of [
    browse?.contract_amount,
    noticeFields?.contract_amount,
    browse?.award_amount,
    browse?.current_contract_amount,
    browse?.original_contract_amount,
    browse?.action_amount,
    document?.contract_amount,
    document?.award_amount,
    openNotice?.contract_amount,
  ]) {
    const amount = positiveContractUsd(candidate);
    if (amount != null) {
      return {
        amount,
        period: normalizedAmountPeriod(
          browse?.amount_period || document?.amount_period || openNotice?.amount_period,
          "full_term",
        ),
      };
    }
  }
  return null;
}

function normalizePct(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const numeric = Number(value.trim().replace(/%$/, ""));
  return Number.isFinite(numeric) && numeric >= 0 && numeric <= 100 ? numeric : null;
}

function packetEstimateCandidate(document, browse, digest, openNotice, lookups, keys) {
  const rawCandidates = [
    document?.packet_estimate,
    browse?.packet_estimate,
    document?.provenance?.packet_estimate,
    digest?.packet_estimate,
    openNotice?.packet_estimate,
    lookupFrom(lookups?.packetEstimates, keys),
  ];
  for (const raw of rawCandidates) {
    const normalized = normalizePacketEstimate(raw);
    if (normalized) return normalized;
  }
  return null;
}

/**
 * Project optional contract-size fields for one Search result document.
 * Absent evidence is omitted; present fields are direct copies of measured
 * source facts, never inferred defaults.
 */
export function projectContractSizeSignals(document, lookups = {}) {
  const browse = document?.provenance?.browse_record || document?.browse_record || {};
  const noticeFields = document?.provenance?.notice_fields || {};
  const metadata = evidenceMetadataMethods(document);

  let digest = null;
  let openNotice = null;
  const rfpIds = [
    browse?.rfp_id,
    document?.rfp_id,
    document?.provenance?.rfp_id,
  ].map((value) => cleanText(value, 120)).filter(Boolean);
  const preliminaryIds = noticeIdsFor(document, browse, null, null);
  digest = findDigest(lookups, preliminaryIds, rfpIds);
  openNotice = findOpenNotice(lookups, preliminaryIds);
  const noticeIds = noticeIdsFor(document, browse, digest, openNotice);
  if (!digest) digest = findDigest(lookups, noticeIds, rfpIds);
  if (!openNotice) openNotice = findOpenNotice(lookups, noticeIds);

  const selectionMethod = firstText([
    document?.selection_method,
    document?.selection_method_description,
    noticeFields?.selection_method_description,
    noticeFields?.selection_method,
    browse?.selection_method_description,
    browse?.selection_method,
    browse?.award_method,
    browse?.procurement_method,
    openNotice?.selection_method_description,
    openNotice?.selection_method,
    openNotice?.award_method,
    openNotice?.procurement_method,
    ...metadata.map((entry) => entry?.selection_method_description
      || entry?.selection_method
      || entry?.award_method
      || entry?.procurement_method),
  ], 240);

  const packetEstimate = packetEstimateCandidate(
    document,
    browse,
    digest,
    openNotice,
    lookups,
    noticeIds,
  );
  let measured = firstMeasuredAmount({ document, browse, noticeFields, digest, openNotice });
  if (!measured && packetEstimate && packetEstimate.min_usd === packetEstimate.max_usd) {
    measured = {
      amount: packetEstimate.min_usd,
      period: normalizedAmountPeriod(
        document?.amount_period || browse?.amount_period || digest?.amount_period,
        null,
      ),
    };
  }

  const mwbeGoalPct = normalizePct(
    digest?.mwbe_goal_pct
    ?? openNotice?.mwbe_goal_pct
    ?? document?.mwbe_goal_pct
    ?? browse?.mwbe_goal_pct,
  );
  const bidBond = firstText([
    digest?.bid_bond,
    openNotice?.bid_bond,
    document?.bid_bond,
    browse?.bid_bond,
  ], 80);
  const sizeTier = deriveContractSizeTier({
    amount_usd: measured?.amount ?? null,
    selection_method: selectionMethod,
    packet_estimate: packetEstimate,
  });

  const fields = {};
  if (selectionMethod) fields.selection_method = selectionMethod;
  if (measured) {
    fields.amount_usd = measured.amount;
    fields.amount_period = measured.period ?? null;
  }
  if (packetEstimate) fields.packet_estimate = packetEstimate;
  if (sizeTier) fields.size_tier = sizeTier;
  if (mwbeGoalPct != null) fields.mwbe_goal_pct = mwbeGoalPct;
  if (bidBond) fields.bid_bond = bidBond;
  return Object.freeze(fields);
}

export {
  cleanText as contractSizeSignalText,
  noticeIdsFor as contractSizeNoticeIds,
};
