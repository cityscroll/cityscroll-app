// entity_resolution/candidate_generation — production candidate-pair boundary.
// The blocker remains pure: it only shapes pairs for downstream consumers and
// does not write links or mutate source records.

import {
  agencyCanonicalId,
  vendorStem,
} from "../normalizers/index.mjs";

export const BLOCKER_ID = "token_v0";
export const BLOCKER_VERSION = "0";
export const CANDIDATE_GENERATION_VERSION = `${BLOCKER_ID}_v${BLOCKER_VERSION}`;

const STOPWORDS = new Set([
  "A",
  "AN",
  "AND",
  "AT",
  "BY",
  "FOR",
  "IN",
  "OF",
  "ON",
  "OR",
  "THE",
  "TO",
  "DEPT",
  "DEPARTMENT",
  "OFFICE",
  "SERVICES",
  "SERVICE",
  "INC",
  "LLC",
  "CORP",
  "COMPANY",
  "CO",
  "LTD",
  "LIMITED",
  "LP",
  "LLP",
  "PLLC",
  "PC",
  "USA",
]);

export function cleanSurface(name) {
  return String(name || "")
    .replace(/<[^>]*>/g, " ")
    .toUpperCase()
    .replace(/[.,'’"&/()#:;+]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function identitySurface(side, entityType) {
  const name = side?.display_name ?? "";
  if (entityType === "agency") {
    const id = agencyCanonicalId(name);
    return { stemKey: id || "", tokenSurface: cleanSurface(name) };
  }
  if (entityType === "procurement") {
    const surface = cleanSurface(name);
    return { stemKey: "", tokenSurface: surface };
  }
  const stem = vendorStem(name);
  return { stemKey: stem, tokenSurface: stem || cleanSurface(name) };
}

export function significantTokens(surface) {
  if (!surface) return [];
  const out = [];
  for (const token of String(surface).split(/\s+/)) {
    if (token.length < 2) continue;
    if (STOPWORDS.has(token)) continue;
    out.push(token);
  }
  return out;
}

export function normalizePin(pin) {
  return String(pin || "")
    .toUpperCase()
    .replace(/[\s\-]/g, "")
    .trim();
}

export function blockKeysForSide(side, entityType) {
  const keys = new Set();
  if (!side || typeof side !== "object") return keys;

  const { stemKey, tokenSurface } = identitySurface(side, entityType);
  if (stemKey) keys.add(`stem:${stemKey}`);

  for (const token of significantTokens(tokenSurface)) {
    keys.add(`tok:${token}`);
  }

  for (const pin of [side.pin, side.epin, side.attrs?.pin, side.attrs?.epin]) {
    if (!pin) continue;
    const normalized = normalizePin(pin);
    if (normalized) keys.add(`pin:${normalized}`);
  }

  return keys;
}

export function sharedBlockKeys(left, right, entityType) {
  const a = blockKeysForSide(left, entityType);
  const b = blockKeysForSide(right, entityType);
  const shared = [];
  for (const key of a) {
    if (b.has(key)) shared.push(key);
  }
  return shared.sort();
}

export function isCandidatePair(left, right, entityType) {
  return sharedBlockKeys(left, right, entityType).length > 0;
}

/**
 * Produce deterministic candidate pairs using the token_v0 block keys.
 * Records must expose display_name (or vendor_name) and may carry attrs.pin.
 * The output is intentionally matcher-neutral so it can be used by shadow
 * runs without implying an entity merge.
 *
 * @param {Array<object>} records
 * @param {{ blocker?: string, entityType?: string }} [opts]
 * @returns {Array<{left: object, right: object, shared_keys: string[], blocker: string}>}
 */
export function generateCandidates(records = [], opts = {}) {
  const blocker = opts.blocker || BLOCKER_ID;
  if (blocker === "none") return [];
  if (blocker !== BLOCKER_ID && blocker !== "token_v0") {
    throw new Error(`unknown candidate blocker: ${blocker}`);
  }

  const buckets = new Map();
  const candidates = new Map();
  const list = Array.isArray(records) ? records : [];

  list.forEach((record, index) => {
    if (!record || typeof record !== "object") return;
    const side = record.display_name === undefined && record.vendor_name !== undefined
      ? { ...record, display_name: record.vendor_name }
      : record;
    const entityType = record.entity_type || opts.entityType || "vendor";
    for (const key of blockKeysForSide(side, entityType)) {
      const bucket = buckets.get(key) || [];
      for (const prior of bucket) {
        const pair = prior.index < index
          ? [prior.index, index]
          : [index, prior.index];
        const pairKey = `${pair[0]}:${pair[1]}`;
        const existing = candidates.get(pairKey) || {
          left: list[pair[0]],
          right: list[pair[1]],
          shared_keys: new Set(),
          blocker: BLOCKER_ID,
        };
        existing.shared_keys.add(key);
        candidates.set(pairKey, existing);
      }
      bucket.push({ index });
      buckets.set(key, bucket);
    }
  });

  return [...candidates.entries()]
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
    .map(([, pair]) => ({
      ...pair,
      shared_keys: [...pair.shared_keys].sort(),
    }));
}
