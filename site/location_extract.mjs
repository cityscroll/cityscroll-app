// Shared, pure NYC location primitives for the static site and Worker. Lens-specific modules decide which text is
// scope evidence; this module only normalizes and extracts the evidence they provide.

import { plainText as cleanPlainText } from "./text_clean.mjs";

// Keep the shared notice-text cleaner available here so location callers can import plainText.
export { plainText, cleanNoticeText, decodeHtmlEntities, excerptPlain, excerptHtml, escapeHtml } from "./text_clean.mjs";

export const BOROUGHS = [
  ["Manhattan", /\b(?:manhattan|new york county)\b/i],
  ["Bronx", /\b(?:the bronx|bronx county|bronx)\b/i],
  ["Brooklyn", /\b(?:brooklyn|kings county)\b/i],
  ["Queens", /\b(?:queens|queens county)\b/i],
  ["Staten Island", /\b(?:staten island|richmond county)\b/i],
];

/** Publisher / notice shorthand (titles often end ", BX" or embed "MN04"). Case-sensitive for 2-letter codes so "si" units do not trip. */
export const BOROUGH_ABBREVS = [
  ["Bronx", /\bBX\b/],
  ["Brooklyn", /\bBK\b/],
  ["Manhattan", /\bMN\b/],
  ["Queens", /\bQN\b/],
  ["Staten Island", /\bSI\b/],
];

export const ADDRESS_RE = /\b\d{1,5}(?:-\d{1,5})?(?!\s*(?:feet|foot|ft\.?|square|sf)\b)\s+[A-Z0-9][A-Z0-9.'’ -]{1,60}?\b(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Place|Pl|Lane|Ln|Drive|Dr|Parkway|Pkwy|Broadway)\b/gi;

const APPLICATION_BOROUGHS = {
  M: "Manhattan",
  X: "Bronx",
  K: "Brooklyn",
  Q: "Queens",
  R: "Staten Island",
};
const BOARD_BOROUGHS = {
  M: "Manhattan",
  BX: "Bronx",
  BK: "Brooklyn",
  Q: "Queens",
  SI: "Staten Island",
};
const BBL_BOROUGH_CODES = {
  Manhattan: "1",
  Bronx: "2",
  Brooklyn: "3",
  Queens: "4",
  "Staten Island": "5",
};

// Local alias keeps call sites below short; body lives in text_clean.mjs (entity decode + tag strip).
const plainText = cleanPlainText;

export function unique(values) {
  return [...new Set((values || []).filter(Boolean))];
}

export function normalizeAddress(value) {
  return plainText(value)
    .replace(/\s*,\s*/g, ", ")
    .replace(/[.,;:\s]+$/, "")
    .trim();
}

export function boroughsIn(text) {
  const raw = String(text || "");
  const named = BOROUGHS.filter(([, pattern]) => pattern.test(raw)).map(([name]) => name);
  const abbrev = BOROUGH_ABBREVS.filter(([, pattern]) => pattern.test(raw)).map(([name]) => name);
  return unique([...named, ...abbrev]);
}

// A place name written as part of a mailing address says where mail goes: a vendor's, a
// permittee's, or an agency's own office. It is never evidence of where the matter is.
const PLACE_WORDS = "(?:[A-Z][A-Za-z.'’-]*\\s+){0,3}[A-Z][A-Za-z.'’-]*";
const STATE = "(?:N\\.?\\s?Y\\.?|New\\s+York|NEW\\s+YORK)";
// "<place>, NY 11435" · "<place>, New York, 11373" · "<place>, New York, NY 10038"
const PLACE_STATE_ZIP_RE = new RegExp(
  `(${PLACE_WORDS})(?=(?:\\s*,\\s*New\\s+York)?\\s*,?\\s*${STATE}(?![A-Za-z])\\.?\\s*,?\\s*\\d{5}(?:-\\d{4})?(?!\\d))`,
  "g",
);
const MAILING_STREET_START_RE = /(?<![\w-]|\)\s)\d{1,5}(?:-\d{1,5})?\s+(?=[^,;:()]{1,45}?\b(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Place|Pl|Plaza|Lane|Ln|Drive|Dr|Parkway|Pkwy|Broadway)\b)/g;
const PLACE_END = "(?=\\s*(?:[,;.)]|$))";
// "<name> Inc., <place>," — a place directly after a company name.
const AFTER_COMPANY_RE = new RegExp(
  `\\b(?:Inc|Incorporated|LLC|L\\.L\\.C|Corp|Corporation|Company|Co|Ltd|LLP|L\\.P|P\\.C)\\b\\.?\\s*[,(]\\s*(${PLACE_WORDS})${PLACE_END}`,
  "g",
);
// "Permittee: <name>, <place>" — a place directly after a labelled party.
const AFTER_LABELLED_PARTY_RE = new RegExp(
  `\\b(?:Permittee|Vendor|Contractor|Concessionaire|Licensee|Awardee|Franchisee)(?:\\s+Name)?\\s*:\\s*[^,;:.]{2,80},\\s*(${PLACE_WORDS})${PLACE_END}`,
  "g",
);
const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The text with every place name that is part of a mailing address replaced by spaces, so
 * offsets and length are unchanged. Three forms are a mailing address: a place followed by a
 * state and ZIP code; a place directly after the vendor's or permittee's name; and the
 * vendor's own address (the `vendor_address` column) repeated in the text. A caller looking
 * for where a matter is reads this text; a caller reading the vendor's address as the
 * vendor's keeps the original.
 */
export function withoutMailingAddressPlaces(text, { vendorName = "", vendorAddress = "" } = {}) {
  const raw = String(text || "");
  if (!raw) return raw;
  const blanks = [];
  const blank = (start, length) => {
    if (start >= 0 && length > 0) blanks.push([start, start + length]);
  };
  for (const match of raw.matchAll(PLACE_STATE_ZIP_RE)) {
    blank(match.index, match[1].length);
    // The street line of the same address ("100 Hillside Avenue, 2nd Floor, ") goes with it.
    const from = Math.max(0, match.index - 90);
    const before = raw.slice(from, match.index);
    const street = [...before.matchAll(MAILING_STREET_START_RE)].find((entry) => !/[;:()]/.test(before.slice(entry.index)));
    if (street) blank(from + street.index, before.length - street.index);
  }
  for (const pattern of [AFTER_COMPANY_RE, AFTER_LABELLED_PARTY_RE]) {
    for (const match of raw.matchAll(pattern)) {
      blank(match.index + match[0].length - match[1].length, match[1].length);
    }
  }
  const name = plainText(vendorName).replace(/[\s,.]+$/, "");
  if (name.length >= 3) {
    const nameRe = new RegExp(`${escapeRegExp(name).replace(/(?:\\?[\s,.])+/g, "[\\s,.]*")}[\\s,.]*[,(]\\s*`, "gi");
    const placeRe = new RegExp(`(${PLACE_WORDS})${PLACE_END}`, "y");
    for (const match of raw.matchAll(nameRe)) {
      placeRe.lastIndex = match.index + match[0].length;
      const place = placeRe.exec(raw);
      if (place) blank(place.index, place[1].length);
    }
  }
  // The vendor's address repeated in the text: from its house number, blank the neighborhood
  // or city words the column carries after the street, for the length of an address.
  const address = plainText(vendorAddress);
  const houseNumber = address.match(/^\s*(\d{1,5}(?:-\d{1,5})?)\b/)?.[1];
  const street = address.match(/\b(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Place|Pl|Lane|Ln|Drive|Dr|Parkway|Pkwy|Broadway)\b\.?/i);
  const comma = address.indexOf(",");
  const cityFrom = street ? street.index + street[0].length : comma;
  if (houseNumber && cityFrom >= 0) {
    const words = unique(address.slice(cityFrom)
      .split(/[\s,]+/)
      .map((word) => word.replace(/[^A-Za-z]/g, ""))
      .filter((word) => word.length >= 4 && !/^(?:york|floor|suite|room|unit)$/i.test(word)));
    if (words.length) {
      const start = new RegExp(`(?<![\\d-])${escapeRegExp(houseNumber)}(?![\\d-])`, "g");
      const word = new RegExp(`\\b(?:${words.map(escapeRegExp).join("|")})\\b`, "gi");
      for (const match of raw.matchAll(start)) {
        const from = match.index + match[0].length;
        for (const inner of raw.slice(from, from + 100).matchAll(word)) blank(from + inner.index, inner[0].length);
      }
    }
  }
  if (!blanks.length) return raw;
  const out = raw.split("");
  for (const [start, end] of blanks) {
    for (let index = start; index < end && index < out.length; index += 1) out[index] = " ";
  }
  return out.join("");
}

export function canonicalBorough(value) {
  return BOROUGHS.find(([, pattern]) => pattern.test(value))?.[0] || plainText(value);
}

export function applicationSignals(text) {
  const numbers = [];
  const boroughs = [];
  const patterns = [
    /\b(?:C|N)?\s*\d{6}\s*(?:ZM|ZR|ZS|ZA|ZC|MM|HA|LD|PC|PP)([MXKQR])\b/gi,
    /\b(?:ZM|ZR|ZS|ZA|ZC|MM|HA|LD|PC|PP)\s*\d{6}\s*(?:ZM|ZR|ZS|ZA|ZC|MM|HA|LD|PC|PP)?([MXKQR])\b/gi,
    /\b\d{2}[A-Z]{3}\d{3}([MXKQR])\b/gi,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      numbers.push(plainText(match[0]).replace(/\s+/g, ""));
      boroughs.push(APPLICATION_BOROUGHS[match[1].toUpperCase()]);
    }
  }
  return { numbers: unique(numbers), boroughs: unique(boroughs) };
}

export function communityBoardSignals(text) {
  const boards = [];
  const boroughs = [];
  for (const match of text.matchAll(/\bcommunity board\s*#?\s*(\d{1,2})\s*(BX|BK|SI|M|Q)\b/gi)) {
    const borough = BOARD_BOROUGHS[match[2].toUpperCase()];
    boards.push(`Community Board ${Number(match[1])}, ${borough}`);
    boroughs.push(borough);
  }
  for (const match of text.matchAll(/\bcommunity board\s+(BX|BK|SI|M|Q)\s*0?(\d{1,2})\b/gi)) {
    const borough = BOARD_BOROUGHS[match[1].toUpperCase()];
    boards.push(`Community Board ${Number(match[2])}, ${borough}`);
    boroughs.push(borough);
  }
  for (const match of text.matchAll(/\bborough of (?:the )?(Manhattan|Brooklyn|Queens|Bronx|Staten Island).{0,55}?\bcommunity board(?:\s+no\.?|\s*#)?\s*0?(\d{1,2})\b/gi)) {
    const borough = canonicalBorough(match[1]);
    boards.push(`Community Board ${Number(match[2])}, ${borough}`);
    boroughs.push(borough);
  }
  return { boards: unique(boards), boroughs: unique(boroughs) };
}

export function streetRangesIn(text) {
  const ranges = [
    ...text.matchAll(/\b([A-Z0-9][A-Za-z0-9.'’ -]{1,80}?(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Place|Pl|Lane|Ln|Drive|Dr|Parkway|Pkwy|Broadway))\s+between\s+([A-Z0-9][A-Za-z0-9.'’ -]{1,80}?(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Place|Pl|Lane|Ln|Drive|Dr|Parkway|Pkwy|Broadway))\s+and\s+([A-Z0-9][A-Za-z0-9.'’ -]{1,80}?(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Place|Pl|Lane|Ln|Drive|Dr|Parkway|Pkwy|Broadway))/gi),
  ].map((match) => normalizeAddress(match[0]));
  for (const match of text.matchAll(/\bbounded by\s+(.{10,360}?)(?=;|\.\s|,\s*(?:Borough|Community District)|$)/gi)) {
    ranges.push(normalizeAddress(`bounded by ${match[1]}`));
  }
  return unique(ranges);
}

export function taxLotsIn(text) {
  return unique([...text.matchAll(/\b(?:tax\s+)?block\s*\d+[A-Z]?(?:\s*[,/&-]\s*(?:p\/o\s+|part of\s+)?lot(?:\(s\)|s)?\s*(?:\d+[A-Z]?(?:\s*(?:,|and|&|\/|-)\s*(?:p\/o\s+|part of\s+)?\d+[A-Z]?)*))?/gi)]
    .map((match) => plainText(match[0])));
}

export function bblFor(borough, block, lot) {
  const code = BBL_BOROUGH_CODES[canonicalBorough(borough)];
  const blockNumber = String(block || "").match(/\d+/)?.[0];
  const lotNumber = String(lot || "").match(/\d+/)?.[0];
  if (!code || !blockNumber || !lotNumber || blockNumber.length > 5 || lotNumber.length > 4) {
    return null;
  }
  return `${code}${blockNumber.padStart(5, "0")}${lotNumber.padStart(4, "0")}`;
}
