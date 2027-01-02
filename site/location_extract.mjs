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

// ---- Lines labelled as the school or site of the work -------------------------------------
//
// "School: PS 130 (Bronx)" / "Site: 74 Eldert Lane Brooklyn, NY 11208" say where the work is.
// The label decides: the same address after "Pre-Bid Site Visit Location:", "Contractor
// Address:" or a bare "Location:" is response logistics or somebody's office, not the place.

const SITE_LABEL_RE = /^(?:school(?: name)?|(?:project )?site(?: (?:address(?:es)?|location|name))?|premises|project (?:location|address)|development(?: name)?)$/i;
const SITE_LABEL_WORD_RE = /\b(?:school|site|premises|project\s+(?:location|address)|development)\b/i;
// A bare label that is read only as the line directly under a school or site line.
const SITE_CONTINUATION_LABEL_RE = /^(?:location|address|street address|school address|borough)$/i;
// Words a following label commonly starts with; the site's own text stops before them.
const LABEL_HEAD_RE = /^(?:e-?pin|pin|term|renewal|contract|contractor|contactor|vendor|location|address|borough|pre-?bid|walk|date|time|scope|units|maximum|procurement|site|school|contact|phone|e-?mail|amount|round|due|mandatory)$/i;
const LABEL_WORD_RE = /^[A-Za-z][A-Za-z/&'’#-]*$/;
const SITE_STREET_TYPES = "Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Place|Pl|Plaza|Lane|Ln|Drive|Dr|Parkway|Pkwy|Broadway|Terrace|Court|Ct|Expressway|Expwy|Turnpike|Highway|Concourse";
const SITE_STREET_RE = new RegExp(
  `(?<![\\w-])\\d{1,5}(?:\\s?-\\s?\\d{1,5})?(?!\\s*(?:feet|foot|ft\\.?|square|sf)\\b)\\s+(?:[A-Za-z0-9][A-Za-z0-9.'’/-]*\\s+){0,5}?(?:${SITE_STREET_TYPES})\\b\\.?`,
  "gi",
);
const SITE_UNIT_RE = /^\s*,?\s*(?:\d{1,2}\s?(?:st|nd|rd|th)\s+(?:Floor|Fl)\b\.?|(?:Suite|Ste|Floor|Fl|Room|Rm|Unit)\b\.?\s*#?[A-Za-z0-9-]+)/i;
const SITE_CITY = "([A-Za-z][A-Za-z.'’ -]{1,28}?)";
const SITE_STATE = "(N\\.?\\s?Y\\.?|New\\s+York|[A-Z]{2})";
const SITE_LOCALITY_RES = [
  // "<city>, NY 10455" · "<city> NY 10461" · "<city>, New York, 11101" · "NY, NY 10029"
  new RegExp(`^\\s*,?\\s*${SITE_CITY}\\s*,?\\s*${SITE_STATE}(?![A-Za-z])\\.?\\s*,?\\s*(\\d{5})(?:-\\d{4})?(?!\\d)`),
  // "<city>, NY" with no ZIP code
  new RegExp(`^\\s*,?\\s*${SITE_CITY}\\s*,\\s*(N\\.?\\s?Y\\.?|New\\s+York)(?![A-Za-z])\\.?`),
  // "Bronx 10453" · ", Brooklyn"
  /^\s*,?\s*((?:the\s+)?Bronx|Brooklyn|Manhattan|Queens|Staten\s+Island)\b()\s*,?\s*(\d{5})?(?!\d)/i,
];
const BOROUGH_NAME = "(?:the\\s+)?(Bronx|Brooklyn|Manhattan|Queens|Staten\\s+Island)";
const PAREN_BOROUGH_RE = new RegExp(`\\(\\s*${BOROUGH_NAME}\\s*\\)`, "gi");
// A borough written as the site's locality: after a comma, or before the state.
const TRAILING_BOROUGH_RE = new RegExp(
  `,\\s*${BOROUGH_NAME}\\b(?!\\s+(?:${SITE_STREET_TYPES}|Bridge|River|Beach)\\b)|\\b${BOROUGH_NAME}\\s*,?\\s*(?:N\\.?\\s?Y\\.?|New\\s+York)(?![A-Za-z])`,
  "gi",
);
const NEW_YORK_CITY_NAME_RE = /^(?:new\s+york(?:\s+city)?|n\.?\s?y\.?(?:\s?c\.?)?)$/i;
// ZIP codes that take in land of two boroughs: Marble Hill (Manhattan) with Kingsbridge (the
// Bronx), and Rikers Island (the Bronx) with East Elmhurst (Queens).
const TWO_BOROUGH_ZIPS = new Set(["10463", "11370"]);
const ZIP_PREFIX_BOROUGHS = {
  100: "Manhattan", 101: "Manhattan", 102: "Manhattan",
  103: "Staten Island",
  104: "Bronx",
  111: "Queens", 113: "Queens", 114: "Queens", 116: "Queens",
  112: "Brooklyn",
};
const QUEENS_110_ZIPS = new Set(["11004", "11005"]);

/**
 * The borough a five-digit ZIP code lies in, or null when the ZIP code is outside the city,
 * is shared with Nassau County, or takes in land of two boroughs.
 */
export function boroughForZip(zip) {
  const code = String(zip ?? "").trim().match(/^(\d{5})(?:-\d{4})?$/)?.[1];
  if (!code || TWO_BOROUGH_ZIPS.has(code)) return null;
  if (QUEENS_110_ZIPS.has(code)) return "Queens";
  return ZIP_PREFIX_BOROUGHS[code.slice(0, 3)] || null;
}

function boroughNamed(value) {
  const match = String(value || "").trim().match(new RegExp(`^${BOROUGH_NAME}$`, "i"));
  return match ? canonicalBorough(match[1]) : null;
}

/** House number and street name, so the same address written two ways compares equal. */
export function streetIdentity(value) {
  SITE_STREET_RE.lastIndex = 0;
  const street = SITE_STREET_RE.exec(plainText(value))?.[0];
  SITE_STREET_RE.lastIndex = 0;
  if (!street) return null;
  const number = street.match(/^\d{1,5}(?:\s?-\s?\d{1,5})?/)[0].replace(/\s+/g, "");
  const abbreviations = {
    st: "street", ave: "avenue", rd: "road", blvd: "boulevard", pl: "place", ln: "lane", dr: "drive",
    pkwy: "parkway", ct: "court", expwy: "expressway", e: "east", w: "west", n: "north", s: "south",
  };
  const name = street
    .replace(/^\d{1,5}(?:\s?-\s?\d{1,5})?\s+/, "")
    .toLowerCase()
    .replace(/(\d+)\s?(?:st|nd|rd|th)\b/g, "$1")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .map((word) => abbreviations[word] || word)
    .join(" ");
  return name ? `${number}|${name}` : null;
}

/** The notice text as the lines the publisher set: one per paragraph, break or list item. Still markup. */
function publishedLines(html) {
  return String(html || "")
    .split(/<\s*(?:br\s*\/?|\/p|\/div|\/li|\/tr|\/h[1-6])\s*>|\n/i)
    .filter((line) => /[^\s<>]/.test(line.replace(/<[^>]*>|&nbsp;/g, "")));
}

/** One line cut into its labelled parts: "School: PS 9 (Bronx) Location: 1 Main St" is two. */
function labelledSegments(line) {
  const labels = [];
  const blank = (index) => index < 0 || /\s/.test(line[index]);
  for (const colon of line.matchAll(/:(?!\/\/)/g)) {
    if (/\d/.test(line[colon.index - 1] || "") && /\d/.test(line[colon.index + 1] || "")) continue; // a time, 11:00
    // Walk back over the plain words that make up the label, five at most.
    const words = [];
    let cursor = colon.index;
    while (words.length < 5) {
      let end = cursor;
      while (end > 0 && blank(end - 1)) end -= 1;
      let start = end;
      while (start > 0 && !blank(start - 1)) start -= 1;
      const text = line.slice(start, end);
      if (!LABEL_WORD_RE.test(text)) break;
      words.unshift({ text, start });
      cursor = start;
    }
    if (!words.length) continue;
    // The label is at a boundary when no plain word runs into it: it opens the line, or follows
    // a sentence end, a closing bracket or a number ("…, NY 11206 Site: …").
    let previous = cursor - 1;
    while (previous >= 0 && blank(previous)) previous -= 1;
    const bounded = words.length < 5 && !(previous >= 0 && /[A-Za-z]/.test(line[previous]));
    const phrase = words.map((word) => word.text).join(" ");
    const head = words.find((word) => LABEL_HEAD_RE.test(word.text));
    let kind = "other";
    if (bounded && /^[A-Z]/.test(phrase)) {
      if (SITE_LABEL_RE.test(phrase)) kind = "site";
      else if (SITE_CONTINUATION_LABEL_RE.test(phrase)) kind = "continuation";
    }
    labels.push({
      kind,
      label: phrase,
      start: kind === "other" ? (head || words[words.length - 1]).start : words[0].start,
      valueStart: colon.index + 1,
    });
  }
  const segments = [];
  const lead = line.slice(0, labels.length ? labels[0].start : line.length).trim();
  if (lead) segments.push({ kind: "text", label: null, value: lead });
  labels.forEach((entry, index) => {
    const end = index + 1 < labels.length ? labels[index + 1].start : line.length;
    segments.push({ kind: entry.kind, label: entry.label, value: line.slice(entry.valueStart, Math.max(entry.valueStart, end)).trim() });
  });
  return segments;
}

/** The site's own text: up to the end of its sentence, never past 260 characters. */
function siteValue(value) {
  const text = String(value || "").slice(0, 260);
  const streetType = new RegExp(`^(?:${SITE_STREET_TYPES})$`, "i");
  let end = text.length;
  for (const stop of text.matchAll(/\.(?=\s*[A-Z])|;/g)) {
    const word = text.slice(0, stop.index).match(/([A-Za-z0-9]+)$/)?.[1] || "";
    if (stop[0] === ";" || /^\d{5}$/.test(word) || (/^[A-Za-z]{4,}$/.test(word) && !streetType.test(word))) {
      end = stop.index;
      break;
    }
  }
  return text.slice(0, end).replace(/[.,;\s]+$/, "");
}

/** Street addresses in a site's text, each with what its own locality says of where it is. */
function siteAddressesIn(text, { postalCityBorough, isExcludedAddress }) {
  const found = [];
  let rest = text;
  SITE_STREET_RE.lastIndex = 0;
  for (const street of [...text.matchAll(SITE_STREET_RE)]) {
    let end = street.index + street[0].length;
    for (let unit = SITE_UNIT_RE.exec(text.slice(end)); unit; unit = SITE_UNIT_RE.exec(text.slice(end))) end += unit[0].length;
    let city = "";
    let state = "";
    let zip = "";
    for (const pattern of SITE_LOCALITY_RES) {
      const locality = pattern.exec(text.slice(end));
      if (!locality) continue;
      [, city = "", state = "", zip = ""] = locality;
      end += locality[0].length;
      break;
    }
    const label = normalizeAddress(text.slice(street.index, end));
    const inNewYorkState = !state || /^(?:n\.?\s?y\.?|new\s+york)$/i.test(state.trim());
    const named = boroughNamed(city) || (inNewYorkState && postalCityBorough ? postalCityBorough(city.trim()) : null);
    let borough = null;
    let jurisdiction = "unknown";
    if (!inNewYorkState) jurisdiction = "outside";
    else if (named) borough = named;
    else if (zip) {
      borough = boroughForZip(zip);
      if (!borough && !TWO_BOROUGH_ZIPS.has(zip)) jurisdiction = "outside";
    } else if (state && NEW_YORK_CITY_NAME_RE.test(city.trim())) borough = "Manhattan";
    if (borough) jurisdiction = "nyc";
    // Blank the whole address so its locality is not read a second time as a bare borough.
    rest = rest.slice(0, street.index) + " ".repeat(end - street.index) + rest.slice(end);
    if (isExcludedAddress && isExcludedAddress(label)) continue;
    found.push({ label, borough, jurisdiction });
  }
  SITE_STREET_RE.lastIndex = 0;
  return { found, rest };
}

/**
 * The schools and sites a notice text names on labelled lines.
 *
 * A line labelled School, Site, Premises, Project Location or Development (with the variants
 * "Site Address", "Project Site", "School Name" …) is read when the label opens the line or
 * follows a sentence end or a number, and is written with a capital. A line labelled
 * Location, Address or Borough directly under it, and address lines with no label under it,
 * belong to the same site. Any other label ends the site, so a walk-through, pick-up,
 * delivery or contractor address is never returned.
 *
 * A site is returned only when the text shows it is in the city: a borough in parentheses
 * after the name, a borough or postal city in its address, or a ZIP code that lies in one
 * borough. The borough in parentheses decides when it is given. A named borough or postal
 * city wins over a ZIP code that disagrees with it.
 *
 * @param {string} html one published text column of the notice
 * @param {{ postalCityBorough?: (name: string) => string|null, isExcludedAddress?: (label: string) => boolean }} [options]
 * @returns {{ label: string, boroughs: string[], addresses: string[], evidence: string }[]}
 */
export function labelledSiteLines(html, options = {}) {
  const sites = [];
  // Most notices carry no such label: decide that before the text is cut into lines.
  if (!SITE_LABEL_WORD_RE.test(String(html || ""))) return sites;
  const text = publishedLines(html);
  // Only a line that may carry the label, and the few lines under it, are cleaned and cut.
  const cut = new Map();
  const segmentsOf = (index) => {
    if (!cut.has(index)) cut.set(index, labelledSegments(plainText(text[index])));
    return cut.get(index);
  };
  const lines = { slice: (from, to) => text.slice(from, to).map((_, offset) => segmentsOf(from + offset)) };
  text.forEach((line, lineIndex) => {
    if (!SITE_LABEL_WORD_RE.test(line)) return;
    const segments = segmentsOf(lineIndex);
    segments.forEach((segment, segmentIndex) => {
      if (segment.kind !== "site") return;
      const value = siteValue(segment.value);
      if (!value || /^https?:/i.test(value)) return;
      const evidence = [`${segment.label}: ${value}`];
      const own = siteAddressesIn(value, options);
      const addresses = [...own.found];
      const named = [...value.matchAll(PAREN_BOROUGH_RE)].map((match) => canonicalBorough(match[1]));
      const trailing = [...own.rest.matchAll(TRAILING_BOROUGH_RE)].map((match) => canonicalBorough(match[1] || match[2]));
      // The line directly under the site line, then unlabelled address lines under that.
      const following = [
        ...segments.slice(segmentIndex + 1),
        ...lines.slice(lineIndex + 1, lineIndex + 8).flat(),
      ];
      let labelledContinuation = false;
      for (const next of following) {
        const continues = next.kind === "continuation" && !labelledContinuation && value === segment.value;
        const addressLine = next.kind === "text" && /^\d{1,5}(?:\s?-\s?\d{1,5})?\s/.test(next.value);
        if (!continues && !addressLine) break;
        const under = siteAddressesIn(siteValue(next.value), options);
        if (continues) {
          labelledContinuation = true;
          const borough = boroughNamed(next.value.replace(/[.,;\s]+$/, ""));
          if (borough) trailing.push(borough);
          trailing.push(...[...under.rest.matchAll(TRAILING_BOROUGH_RE)].map((match) => canonicalBorough(match[1] || match[2])));
        } else if (!under.found.length) break;
        addresses.push(...under.found);
        evidence.push(continues ? `${next.label}: ${siteValue(next.value)}` : siteValue(next.value));
      }
      const inCity = addresses.filter((address) => address.jurisdiction === "nyc");
      const boroughs = unique(named.length ? named : [...inCity.map((address) => address.borough), ...trailing]);
      if (!boroughs.length) return;
      // With the borough given beside the name, an address with no locality of its own is the
      // site's; without it, only an address shown to be in the city is kept.
      const kept = addresses.filter((address) =>
        address.jurisdiction === "nyc" || (named.length && address.jurisdiction === "unknown"));
      sites.push({
        label: segment.label,
        boroughs,
        addresses: unique(kept.map((address) => address.label)),
        evidence: evidence.join(" · ").slice(0, 280),
      });
    });
  });
  return sites;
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
