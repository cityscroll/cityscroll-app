export const PROCUREMENT_METHOD_GROUPS = Object.freeze([
  "small_purchase",
  "mwbe_small_purchase",
  "csb",
  "rfp",
  "pql",
  "negotiated_acquisition",
  "discretionary_council_bp",
  "other",
]);

export const MIN_METHOD_GROUP_SAMPLE = 10;

const DISCRETIONARY = /\b(?:DISCRETIONARY|BOROUGH PRESIDENT|BORO NEEDS|BOROUGH NEEDS|CITY COUNCIL|BP NEEDS|COUNCIL|BP)\b/;
const MWBE = /\bM\s+WBE\b|\bMWBE\b/;
const SMALL_PURCHASE = /(?:SMALL PURCH|SM PURCH|MICROPURCHASE)/;
const PQL = /(?:\bPQVL\b|\bPQL\b|PRE QUALIFIED LIST|PREQUALIFIED LIST)/;
const RFP = /(?:\bRFP\b|\bRFPS\b|REQUEST FOR PROPOSALS?|COMPETITIVE SEALED PROPOSALS?)/;
const CSB = /(?:COMPETITIVE SEALED BID|SEALED BID|REQUEST FOR BIDS?|INVITATION FOR BIDS?|PUBLIC BID)/;
const NEGOTIATED = /(?:NEGOTIATED ACQUISITION|NEGOTIATED PROCUREMENT)/;

export function normalizeMethodLabel(value) {
  return String(value ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9$]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function classifyMethodGroup(value) {
  const label = normalizeMethodLabel(value);
  if (!label) return "other";
  if (DISCRETIONARY.test(label)) return "discretionary_council_bp";
  if (MWBE.test(label) && SMALL_PURCHASE.test(label)) return "mwbe_small_purchase";
  if (SMALL_PURCHASE.test(label)) return "small_purchase";
  if (PQL.test(label)) return "pql";
  if (RFP.test(label)) return "rfp";
  if (CSB.test(label)) return "csb";
  if (NEGOTIATED.test(label)) return "negotiated_acquisition";
  return "other";
}

export function methodGroupRank(value) {
  const index = PROCUREMENT_METHOD_GROUPS.indexOf(value);
  return index === -1 ? PROCUREMENT_METHOD_GROUPS.length : index;
}
