// Exact, order-preserving keys for explicit spellings of an organization name.
export const ORG_NAME_KEY_METHOD = "org_name_key_v1";
export const ORG_NAME_KEY_VERSION = "1";

const ABBREVIATIONS = {
  ASSOC: "ASSOCIATION",
  ASSN: "ASSOCIATION",
  CTR: "CENTER",
  SVCS: "SERVICES",
  DEV: "DEVELOPMENT",
  MGMT: "MANAGEMENT",
  NATL: "NATIONAL",
  INTL: "INTERNATIONAL",
  UNIV: "UNIVERSITY",
  HOSP: "HOSPITAL",
  FDN: "FOUNDATION",
};
const LEGAL_SUFFIX = /\b(?:INCORPORATED|INC|CORPORATION|CORP|COMPANY|CO|LLC|LLP|PLLC|LTD|LIMITED|LP|PLC|PC)\b/g;
const ALIAS_MARKER = /\b(?:d\s*\/\s*b|[fa]\s*\/\s*k)\s*\/\s*a\b/gi;
const JUNK = new Set(["UNKNOWN", "VARIOUS", "NOT AVAILABLE", "NOT APPLICABLE", "NO CLIENT", "TO BE DETERMINED"]);

function exactKey(value) {
  const key = value.toUpperCase()
    .replace(/\b(?:L\.L\.C|L\.L\.P|P\.L\.L\.C|P\.C|L\.P)\b/g, (suffix) => suffix.replaceAll(".", ""))
    .replace(/['’\p{Dash_Punctuation}]/gu, "")
    .replaceAll("&", " AND ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\bNEW YORK CITY\b/g, "NYC")
    .replace(/\bNEW YORK\b/g, "NY")
    .replace(LEGAL_SUFFIX, " ")
    .replace(/^\s*THE\s+/u, "")
    .trim().split(/\s+/)
    .map((word) => Object.hasOwn(ABBREVIATIONS, word) ? ABBREVIATIONS[word] : word).join(" ");
  return !JUNK.has(key) && (key.includes(" ") || key.length >= 7) ? key : null;
}

/** Return one key per explicit name, in print order, with duplicates removed. */
export function orgNameKeys(name) {
  const keys = new Set();
  for (const part of String(name ?? "").normalize("NFC").split(ALIAS_MARKER)) {
    const shortNames = [];
    const base = part.replace(/\(([^()]*)\)/g, (full, shortName) => {
      const short = shortName.trim();
      if (!short || short.length > 30 || short.split(/\s+/).length > 4) return full;
      shortNames.push(short);
      return " ";
    });
    for (const spelling of [base, ...shortNames]) {
      const key = exactKey(spelling);
      if (key) keys.add(key);
    }
  }
  return [...keys];
}
