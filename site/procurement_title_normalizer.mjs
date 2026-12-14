/**
 * Deterministic display titles for procurement records.
 *
 * The published title string stays verbatim on raw_title. display_title only
 * moves a leading PIN or EPIN into identifiers and, when the published title
 * is entirely uppercase, recases it. Publisher spelling is kept. Acronyms and
 * agency initialisms stay uppercase. Unobserved identifier slots stay null.
 * Counts and match flags are copied only from fields the record already has.
 */

import { publishedDisplayTitle } from "./display_title.mjs";
import { formatBridgeHref, resolveProcurementBridge } from "./external_bridge.mjs";

export const ACRONYMS = new Set([
  "NYC", "FDNY", "DEP", "DCAS", "M/WBE", "MWBE", "RFP", "RFPS", "HVAC", "IT",
  "NYCHA", "MTA", "DSNY", "DOT", "DOE", "NYPD", "HPD", "DOB", "DOF", "DPR",
  "DDC", "SBS", "TLC", "OGS", "BEV", "ACS", "HRA", "DHS", "DOC", "OEM", "CUNY",
  "DOHMH", "HHC", "OMB", "IDIQ", "JOC", "RFQ", "RFI", "RFB", "RFEI", "EPIN", "PIN",
  "LLC", "LLP", "LED", "GPM", "HPD", "DOITT", "OTI", "MOCS", "NYS", "WRRF", "CSO",
]);

export const SMALL_WORDS = new Set([
  "a", "an", "the", "and", "or", "of", "for", "to", "in", "on", "at", "by",
  "with", "from", "as",
]);

const IDENTIFIER_TOKEN = /^[A-Za-z0-9][A-Za-z0-9./-]{4,}$/;

function cleanId(value) {
  if (value == null) return null;
  const text = String(value).trim();
  return text || null;
}

function looksLikeIdentifier(token) {
  if (!IDENTIFIER_TOKEN.test(token)) return false;
  if (!/[0-9]/.test(token)) return false;
  return /[A-Za-z]/.test(token) || token.length >= 8;
}

function epinShaped(token) {
  const hyphen = token.indexOf("-");
  if (hyphen <= 0) return false;
  return /^[0-9]+$/.test(token.slice(hyphen + 1).split("-")[0]) && /^[0-9]+$/.test(token.slice(hyphen + 1));
}

// Share of letters, outside acronyms and identifier-like tokens, that must be
// uppercase before a title counts as shouting. A published title that mixes a
// short mixed-case label ("Bid Extension:") with an uppercase body still reads
// as shouting; ordinary headline capitalisation does not.
const SHOUTING_SHARE = 0.75;

export function isShouting(text) {
  let upper = 0;
  let total = 0;
  if ((text.match(/[A-Za-z]/g) || []).length < 8) return false;
  for (const token of text.split(/\s+/)) {
    const word = token.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
    if (!word || ACRONYMS.has(word.toUpperCase()) || /[0-9]/.test(word)) continue;
    for (const character of word) {
      if (!/[A-Za-z]/.test(character)) continue;
      total += 1;
      if (character === character.toUpperCase()) upper += 1;
    }
  }
  return total > 0 && upper / total >= SHOUTING_SHARE;
}

function recaseCore(core, shouting, position, count) {
  if (!core) return core;
  const upper = core.toUpperCase();
  if (ACRONYMS.has(upper)) return upper;
  if (!shouting || !/[A-Za-z]/.test(core)) return core;
  // A word the publisher already cased ("Bid", "McKinney") keeps its spelling.
  if (/[a-z]/.test(core) && /[A-Z]/.test(core.slice(0, 1))) return core;
  const lower = core.toLowerCase();
  if (SMALL_WORDS.has(lower) && position > 0 && position < count - 1) return lower;
  return core.charAt(0).toUpperCase() + core.slice(1).toLowerCase();
}

function recaseToken(token, shouting, position, count) {
  const parts = token.split(/([^A-Za-z0-9/]+)/);
  return parts.map((part) => (/^[A-Za-z0-9/]+$/.test(part)
    ? recaseCore(part, shouting, position, count)
    : part)).join("");
}

// A publisher sometimes joins the identifier to the first word of the title with
// a hyphen and no space ("84627B0012-Maintenance and Repair"). An identifier
// segment never reads as a plain word of six or more letters or as a slashed
// pair such as "TD/CSS", so the title
// starts at the first such segment.
const TITLE_WORD_SEGMENT = /^[A-Za-z]{6,}$/;

function splitJoinedTitle(token, rest) {
  const segments = token.split("-");
  const at = segments.findIndex((segment, index) => index > 0 && (TITLE_WORD_SEGMENT.test(segment) || segment.includes("/")));
  if (at < 1) return { token, rest };
  return {
    token: segments.slice(0, at).join("-"),
    rest: `${segments.slice(at).join("-")}${rest ? ` ${rest}` : ""}`,
  };
}

function stripLeadingIdentifier(raw) {
  const labeled = raw.match(/^(?:PIN|EPIN)\s*[:#]?\s*([A-Za-z0-9][A-Za-z0-9./-]{4,})\s+([\s\S]*)$/i);
  if (labeled && looksLikeIdentifier(labeled[1])) {
    return { token: labeled[1], body: labeled[2] };
  }
  const match = raw.match(/^([A-Za-z0-9][A-Za-z0-9./-]{4,})(?:\s+|$)([\s\S]*)$/);
  if (match && looksLikeIdentifier(match[1])) {
    const joined = splitJoinedTitle(match[1], match[2].replace(/^\s+/, ""));
    // A separator the publisher put between the identifier and the title goes with it.
    if (looksLikeIdentifier(joined.token)) return { token: joined.token, body: joined.rest.replace(/^[\s\-–—:]+/, "") };
  }
  return { token: null, body: raw };
}

// Status labels a publisher puts ahead of the identifier or the title.
const LEADING_LABEL = /^((?:Bid Extension|Addendum(?: (?:No\.? ?)?\d+)?|Amendment(?: (?:No\.? ?)?\d+)?|Extension|Cancellation|Cancelled|Revised|Re-?Solicitation)):\s+([\s\S]+)$/i;

function peelLeadingLabel(raw) {
  const match = raw.match(LEADING_LABEL);
  return match ? { label: match[1], rest: match[2] } : { label: null, rest: raw };
}

function classifyIdentifier(token, context) {
  const identifiers = {
    pin: cleanId(context?.pin),
    epin: cleanId(context?.epin),
    contract_id: cleanId(context?.contract_id),
    request_id: cleanId(context?.request_id),
  };
  if (!token) return identifiers;
  if (token === identifiers.contract_id || token === identifiers.request_id) return identifiers;
  if (token === identifiers.epin || token === identifiers.pin) return identifiers;
  if (epinShaped(token)) {
    if (!identifiers.epin) identifiers.epin = token;
    return identifiers;
  }
  if (!identifiers.pin) identifiers.pin = token;
  return identifiers;
}

function displayBody(body, shouting) {
  if (!shouting) return body;
  const tokens = body.split(/\s+/).filter(Boolean);
  return tokens.map((token, index) => recaseToken(token, true, index, tokens.length)).join(" ");
}

/**
 * @param {unknown} raw
 * @param {{ pin?: unknown, epin?: unknown, contract_id?: unknown, request_id?: unknown }} [context]
 */
export function normalizeProcurementTitle(raw, context = {}) {
  const identifiers = classifyIdentifier(null, context);
  if (typeof raw !== "string") {
    return { raw_title: null, display_title: null, identifiers };
  }
  const { label, rest } = peelLeadingLabel(raw);
  const { token, body } = stripLeadingIdentifier(rest);
  const shouting = isShouting(body);
  const display = displayBody(body, shouting);
  const labelled = label && display ? `${label.charAt(0).toUpperCase()}${label.slice(1)}: ${display}` : display;
  return {
    raw_title: raw,
    display_title: labelled || (token || ""),
    identifiers: classifyIdentifier(token, context),
    leading_identifier: token || null,
  };
}

function integerField(record, keys) {
  for (const key of keys) {
    const value = record?.[key];
    if (typeof value === "number" && Number.isInteger(value)) return value;
  }
  return null;
}

/** Copy only match flags and counts the record already states. */
export function connectionBadgesFromRecord(record = {}) {
  if (!record || typeof record !== "object") return null;
  const badges = {};
  const commodity = record.main_commodity_category;
  if (commodity && commodity.source === "passport_public_rfx"
    && (commodity.state === "matched" || commodity.status === "matched")) {
    badges.passport_rfx_matched = true;
  }
  const pdfCount = integerField(record, ["pdf_listing_count", "document_listing_count", "open_notice_document_count"]);
  if (pdfCount != null) badges.pdf_listing_count = pdfCount;
  const priorAwards = integerField(record, ["prior_agency_award_count"]);
  if (priorAwards != null) badges.prior_agency_award_count = priorAwards;
  return Object.keys(badges).length ? badges : null;
}

/**
 * Card title fields. The published title is read through the current rules every
 * time, so a snapshot written under earlier rules never keeps a shouting title
 * or a leading PIN on screen. A stored display title stands only when the record
 * carries no published title to read.
 */
export function moneyCardDisplay(row) {
  const source = typeof row?.raw_title === "string" ? row.raw_title : (row?.short_title || row?.title || "");
  const published = typeof source === "string" ? source : "";
  const stored = publishedDisplayTitle(row?.display_title);
  const normalized = published
    ? normalizeProcurementTitle(published, {
      pin: row?.pin || null,
      epin: row?.epin || row?.identifiers?.epin || null,
      contract_id: row?.contract_id || row?.identifiers?.contract_id || null,
      request_id: row?.request_id || null,
    })
    : { display_title: stored, raw_title: published, identifiers: row?.identifiers || null };
  return {
    ...normalized,
    display_title: publishedDisplayTitle(normalized.display_title) || stored || null,
    connection_badges: row?.connection_badges || connectionBadgesFromRecord(row),
  };
}

/** Observed connection chips. The page supplies translation and escaping. */
function moneyConnectionChipsHtml(badges, translate, escapeHtml) {
  if (!badges || typeof badges !== "object" || typeof translate !== "function" || typeof escapeHtml !== "function") return "";
  const chips = [];
  if (badges.passport_rfx_matched === true) chips.push(`<span class="tag">${escapeHtml(translate("money_passport_rfx_chip"))}</span>`);
  if (Number.isInteger(badges.pdf_listing_count)) chips.push(`<span class="tag">${escapeHtml(translate("money_pdf_count_chip", { n: String(badges.pdf_listing_count) }))}</span>`);
  if (Number.isInteger(badges.prior_agency_award_count)) chips.push(`<span class="tag">${escapeHtml(translate("money_prior_awards_chip", { n: String(badges.prior_agency_award_count) }))}</span>`);
  return chips.length ? `<p class="money-connection-chips">${chips.join(" ")}</p>` : "";
}

/** Quiet identifier, published title, connection chips, and the readiness link. */
export function moneyNoticeExtrasHtml(row, shown, isAward, translate, escapeHtml, options = {}) {
  const title = shown?.display_title || "";
  const epin = shown?.identifiers?.epin && shown.identifiers.epin !== row?.pin
    ? ` <span class="pin">${escapeHtml(translate("money_epin_chip", { id: shown.identifiers.epin }))}</span>`
    : "";
  const publishedText = publishedDisplayTitle(shown?.raw_title);
  const published = publishedText && publishedText !== title
    ? `<span class="money-title-published">${escapeHtml(translate("money_published_as"))}: ${escapeHtml(shown.raw_title)}</span>`
    : "";
  const chips = moneyConnectionChipsHtml(shown?.connection_badges, translate, escapeHtml);
  const bridge = resolveProcurementBridge(options);
  const readinessHref = !isAward && row?.request_id && bridge?.noticeFitHrefTemplate
    ? formatBridgeHref(bridge.noticeFitHrefTemplate, { request_id: row.request_id })
    : "";
  const readinessLabel = bridge?.moneyReadinessLabel || bridge?.noticeFitLabel || "";
  const readiness = readinessHref && readinessLabel
    ? `<p class="money-external-bridge"><a href="${escapeHtml(readinessHref)}">${escapeHtml(readinessLabel)}</a></p>`
    : "";
  return { epin, published, after: `${chips}${readiness}` };
}

/** Additive list-card fields. Existing keys, including short_title, stay put. */
export function attachMoneyNoticeDisplay(row) {
  if (!row || typeof row !== "object") return row;
  const normalized = normalizeProcurementTitle(typeof row.short_title === "string" ? row.short_title : "", {
    pin: row.pin,
    epin: row.epin || row.identifiers?.epin,
    contract_id: row.contract_id || row.identifiers?.contract_id,
    request_id: row.request_id,
  });
  const badges = connectionBadgesFromRecord(row);
  return {
    ...row,
    raw_title: normalized.raw_title,
    display_title: normalized.display_title,
    identifiers: normalized.identifiers,
    ...(badges ? { connection_badges: badges } : {}),
  };
}

function observationTitle(entry) {
  const snapshot = entry?.snapshot || {};
  if (entry?.source_system === "city_record" && typeof snapshot.short_title === "string" && snapshot.short_title) {
    return { raw: snapshot.short_title, snapshot, rank: 0 };
  }
  if (typeof snapshot.short_title === "string" && snapshot.short_title) {
    return { raw: snapshot.short_title, snapshot, rank: 1 };
  }
  if (typeof snapshot.purpose === "string" && snapshot.purpose) {
    return { raw: snapshot.purpose, snapshot, rank: 2 };
  }
  if (typeof snapshot.title === "string" && snapshot.title) {
    return { raw: snapshot.title, snapshot, rank: 3 };
  }
  return null;
}

/** Title fields for one procurement object, taken from its own observations. */
export function procurementDisplayFromObservations(object, observations) {
  const ranked = (Array.isArray(observations) ? observations : [])
    .map(observationTitle)
    .filter(Boolean)
    .sort((left, right) => left.rank - right.rank);
  const chosen = ranked[0];
  if (!chosen) return null;
  const identity = object?.identity_keys || {};
  return normalizeProcurementTitle(chosen.raw, {
    pin: chosen.snapshot.pin,
    epin: Array.isArray(identity.epins) ? identity.epins[0] : null,
    contract_id: Array.isArray(identity.contract_ids) ? identity.contract_ids[0] : null,
    request_id: chosen.snapshot.request_id,
  });
}

/** Attach display fields onto a procurement object. Snapshot text is not rewritten. */
export function attachProcurementObjectDisplay(object, observations) {
  if (!object || typeof object !== "object") return object;
  const display = procurementDisplayFromObservations(object, observations);
  if (!display || typeof display.raw_title !== "string" || !display.raw_title) return object;
  object.raw_title = display.raw_title;
  object.display_title = display.display_title;
  object.identifiers = display.identifiers;
  const badges = connectionBadgesFromRecord(object);
  if (badges) object.connection_badges = badges;
  return object;
}
