/**
 * Pure PASSPort public Navigator listing-page parser and budget-fact helper.
 *
 * Extracts document listing metadata, detail summary fields, and published
 * Estimated Procurement Value controls from saved anonymous Navigator HTML.
 * Performs no network requests, PDF/Office text extraction, OCR, or fact rules.
 */

export const NAVIGATOR_DOCUMENT_SCHEMA = "cityscroll.procurement_document_read_model_shard.v1";
export const NAVIGATOR_MANIFEST_SCHEMA = "cityscroll.procurement_document_read_model.v1";
export const NAVIGATOR_SOURCE_ID = "passport_navigator_rfx";
export const NAVIGATOR_HOST = "passport.cityofnewyork.us";
export const NAVIGATOR_BASE_URL =
  `https://${NAVIGATOR_HOST}/page.aspx/en/bpm/process_manage_extranet`;
export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
export const OFFLINE_MAX_DOCUMENT_BYTES = 300 * 1024 * 1024;

function failure(type, details = {}) {
  return Object.freeze({ type, ...details });
}

function cleanText(value) {
  return String(value ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanRichText(value) {
  const decoded = String(value ?? "")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
  return cleanText(decoded);
}

const DETAIL_CONTROL_PREFIX = "body_x_tabc_rfp_ext_prxrfp_ext_x_";
const DETAIL_TAG = "(?:[^>\"']|\"[^\"]*\"|'[^']*')*";
const HEX_SUFFIX_RE = "(?:_[0-9A-F]{8})?";

function isAsciiDigits(text) {
  if (!text) return false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function decodeAmpersand(value) {
  return String(value || "").replaceAll("&amp;", "&").replaceAll("&AMP;", "&");
}

function readDetailInputValue(html, control) {
  const idPattern = `${DETAIL_CONTROL_PREFIX}${control}${HEX_SUFFIX_RE}`;
  const tagRe = new RegExp(`<input\\b${DETAIL_TAG}\\bid=["']${idPattern}["']${DETAIL_TAG}>`, "i");
  const tagMatch = tagRe.exec(html);
  if (!tagMatch) return null;
  const valMatch = /\bvalue=(?:"([^"]*)"|'([^']*)')/i.exec(tagMatch[0]);
  if (!valMatch) return null;
  const cleaned = cleanText(valMatch[1] ?? valMatch[2] ?? "");
  if (!cleaned || /^(?:h:mm:ss tt|delete all values)/i.test(cleaned)) return null;
  return cleaned;
}

function readDetailElementText(html, control, { richHtml = false } = {}) {
  const idPattern = `${DETAIL_CONTROL_PREFIX}${control}${HEX_SUFFIX_RE}`;
  const elemRe = new RegExp(
    `<(textarea|span|div|td)\\b${DETAIL_TAG}\\bid=["']${idPattern}["']${DETAIL_TAG}>([\\s\\S]*?)<\\/\\1>`,
    "i",
  );
  const match = elemRe.exec(html);
  if (!match) return readDetailInputValue(html, control);
  const cleaned = (richHtml ? cleanRichText : cleanText)(match[2] ?? "");
  if (!cleaned || /^(?:h:mm:ss tt|delete all values)/i.test(cleaned)) return null;
  return cleaned;
}

export function parseNavigatorRfxDetailFields(html) {
  const source = String(html || "");
  const description = readDetailElementText(source, "txtRfpProcess", { richHtml: true });
  const firstName = readDetailInputValue(source, "txtRfpVendorContact") || readDetailElementText(source, "txtRfpVendorContact");
  const lastName = readDetailInputValue(source, "txtRfpContactLstName") || readDetailElementText(source, "txtRfpContactLstName");
  const email = readDetailInputValue(source, "txtRfpEmail") || readDetailElementText(source, "txtRfpEmail");
  const name = [firstName, lastName].filter(Boolean).join(" ") || null;
  const contact = (name || email || firstName || lastName)
    ? Object.freeze({ name, first_name: firstName, last_name: lastName, email })
    : null;
  const dates = Object.freeze({
    release_label: readDetailElementText(source, "lblBeginDate"),
    release: readDetailInputValue(source, "txtRfpBeginDate") || readDetailElementText(source, "txtRfpBeginDate"),
    due: readDetailInputValue(source, "txtRfpEndDate") || readDetailElementText(source, "txtRfpEndDate"),
    questions_due: readDetailInputValue(source, "txtRfpQuestion") || readDetailElementText(source, "txtRfpQuestion"),
    bid_opening: readDetailInputValue(source, "txtRfpBidOpening") || readDetailElementText(source, "txtRfpBidOpening"),
  });
  return Object.freeze({ description, contact, dates });
}

const ESTIMATED_PROCUREMENT_VALUE_LABEL = "Estimated Procurement Value";
const POSITIVE_USD_TEXT = /^(?:\$)?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/;

function attributeValue(tag, name) {
  const match = String(tag || "").match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return match ? (match[1] ?? match[2] ?? match[3] ?? "") : null;
}

function isEstimatedProcurementValueLabel(text) {
  const normalized = cleanText(text).replace(/\s+/g, " ").replace(/:+$/, "").trim();
  return /^estimated\s+procurement\s+value(?:\s*\([^)]*\))?$/i.test(normalized);
}

function inputControlValue(tag) {
  const raw = attributeValue(tag, "value");
  if (raw != null) return { raw, anchor: attributeValue(tag, "id") || attributeValue(tag, "name") || null };
  const dataValue = attributeValue(tag, "data-value");
  return { raw: dataValue, anchor: attributeValue(tag, "id") || attributeValue(tag, "name") || null };
}

function scanControls(markup, predicate = () => true, { requireControlRole = false } = {}) {
  const source = String(markup || "");
  for (const match of source.matchAll(/<input\b([^>]*)>?/gi)) {
    const tag = `<input ${match[1]}>`;
    if (!predicate(tag)) continue;
    const value = inputControlValue(tag);
    return { raw: value.raw, anchor: value.anchor };
  }
  for (const match of source.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi)) {
    const tag = `<textarea ${match[1]}>`;
    if (!predicate(tag)) continue;
    return { raw: cleanText(match[2]), anchor: attributeValue(tag, "id") || attributeValue(tag, "name") || null };
  }
  for (const match of source.matchAll(/<(span|div|td)\b([^>]*)>([\s\S]*?)<\/\1>/gi)) {
    const tag = `<${match[1]} ${match[2]}>`;
    if (requireControlRole && !/\bdata-iv-role\s*=\s*["']?control/i.test(tag)) continue;
    if (!predicate(tag)) continue;
    return { raw: cleanText(match[3]), anchor: attributeValue(tag, "id") || attributeValue(tag, "name") || null };
  }
  return null;
}

function controlForLabel(source, attrs, inner, labelId) {
  const direct = scanControls(inner, () => true, { requireControlRole: true });
  if (direct) return direct;
  const controlId = cleanText(attributeValue(attrs, "for") || "");
  if (controlId) {
    const byId = scanControls(source, (tag) => attributeValue(tag, "id") === controlId);
    if (byId) return byId;
    const byName = scanControls(source, (tag) => attributeValue(tag, "name") === controlId);
    if (byName) return byName;
  }
  if (labelId) {
    const labelled = scanControls(source, (tag) => (
      String(attributeValue(tag, "aria-labelledby") || "").split(/\s+/).includes(labelId)
    ));
    if (labelled) return labelled;
  }
  return null;
}

function findEstimatedProcurementLabel(source) {
  for (const match of source.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/gi)) {
    if (isEstimatedProcurementValueLabel(match[2])) {
      return { attrs: match[1], inner: match[2] };
    }
  }
  return null;
}

export function parseEstimatedProcurementValue(html, { navigatorUrl = null } = {}) {
  const source = String(html || "");
  const label = findEstimatedProcurementLabel(source);
  if (!label) return null;
  const labelId = cleanText(attributeValue(label.attrs, "id") || "");
  const control = controlForLabel(source, label.attrs, label.inner, labelId || null);
  const controlId = cleanText(
    control?.anchor
    || attributeValue(label.attrs, "for")
    || labelId
    || ESTIMATED_PROCUREMENT_VALUE_LABEL.toLowerCase().replace(/\s+/g, "-"),
  );
  const rawText = cleanText(control?.raw || "");
  const page = navigatorUrl ? String(navigatorUrl).split("#")[0] : "";
  let amountUsd = null;
  if (rawText && POSITIVE_USD_TEXT.test(rawText)) {
    const numeric = Number(rawText.replace(/[$,]/g, ""));
    if (Number.isFinite(numeric) && numeric > 0) amountUsd = numeric;
  }
  return Object.freeze({
    raw: rawText || null,
    amount_usd: amountUsd,
    source_ref: page ? `${page}#${controlId}` : controlId,
  });
}

export function solicitationBudgetFact(estimated) {
  const amount = estimated?.amount_usd;
  const published = typeof amount === "number"
    && Number.isFinite(amount)
    && amount > 0
    && typeof estimated?.raw === "string"
    && estimated.raw.length > 0;
  return Object.freeze({
    meaning: "solicitation_budget",
    origin: published ? "published" : "missing",
    raw: published ? estimated.raw : (estimated?.raw || null),
    amount_usd: published ? amount : null,
    currency: "USD",
    source_ref: estimated?.source_ref || null,
  });
}

export function navigatorUrlForRfpId(rfpId) {
  const id = String(rfpId ?? "").trim();
  if (!/^\d{3,}$/.test(id)) throw new Error(`invalid rfp_id ${JSON.stringify(rfpId)}`);
  return `${NAVIGATOR_BASE_URL}/${encodeURIComponent(id)}`;
}

export function looksLikeLoginHtml(html) {
  const source = String(html || "");
  return /<input\b[^>]*type=["']?password/i.test(source)
    || /<form\b[^>]*(?:action|id|class)=["'][^"']*(?:login|signin|logon)/i.test(source);
}

function parseAnchorDocumentEntry(match, navigatorUrl) {
  const href = match[2] || match[3] || match[4] || "";
  let url;
  try {
    url = new URL(decodeAmpersand(href), navigatorUrl).toString();
  } catch {
    return null;
  }
  let documentId = null;
  try {
    documentId = new URL(url).searchParams.get("documentId");
  } catch {
    // The URL was already parsed above; retain the defensive branch.
  }
  if (!isAsciiDigits(documentId)) return null;
  return Object.freeze({
    document_id: documentId,
    label: cleanText(match[5]),
    official_url: url,
  });
}

/** Parse one saved anonymous Navigator response without executing page scripts. */
export function parseNavigatorRfxHtml(html, { navigatorUrl = NAVIGATOR_BASE_URL } = {}) {
  const source = String(html || "");
  if (looksLikeLoginHtml(source)) {
    return { ok: false, access_state: "access_required", failure: failure("access_required") };
  }

  const title = cleanText(source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "");
  const identity = /\((\d+)\)\s*-\s*Lot\s*:\s*(.*?)\s*\/\s*Round\s*:\s*([^:<]+)/i.exec(title);
  if (!identity) {
    return { ok: false, failure: failure("navigator_identity_missing") };
  }

  const anchorPattern = /<a\b([^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*)>([\s\S]*?)<\/a>/gi;
  const matches = [...source.matchAll(anchorPattern)];
  const seen = Object.create(null);
  const documents = [];
  for (const match of matches) {
    const entry = parseAnchorDocumentEntry(match, navigatorUrl);
    if (!entry || seen[entry.document_id]) continue;
    seen[entry.document_id] = true;
    documents.push(entry);
  }

  return {
    ok: true,
    access_state: "public_viewable",
    title,
    displayed_id: identity[1],
    lot_label: cleanText(identity[2]) || null,
    round_label: cleanText(identity[3]),
    detail: parseNavigatorRfxDetailFields(source),
    documents: Object.freeze(documents),
    estimated_procurement_value: parseEstimatedProcurementValue(source, { navigatorUrl }),
  };
}
