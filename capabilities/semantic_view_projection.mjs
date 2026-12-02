/**
 * Transport-neutral semantic view projection for CityScroll capabilities.
 *
 * Projects any output from `CAPABILITY_REGISTRY` (`capabilities/*.mjs`) into a
 * deterministic UTF-8 XML representation (`Accept: application/xml` /
 * `?format=xml`) and extracts canonical parity tokens so MCP JSON, semantic
 * XML, and thin SSR HTML views stay 1:1 aligned without a browser.
 */

export const SEMANTIC_VIEW_XML_SCHEMA = "cityscroll.semantic_view_xml.v1";
export const SEMANTIC_VIEW_XML_CONTENT_TYPE = "application/xml; charset=utf-8";

// XML 1.0 forbids control characters outside HT (0x09), LF (0x0A), and CR (0x0D).
const ILLEGAL_XML_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const SAFE_XML_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

function sanitizeXmlText(value) {
  return String(value ?? "").replace(ILLEGAL_XML_CHARS, " ");
}

function escapeXml(value) {
  return sanitizeXmlText(value).replace(/[<>&"']/g, (ch) => ({
    "<": "&lt;",
    ">": "&gt;",
    "&": "&amp;",
    '"': "&quot;",
    "'": "&apos;",
  }[ch]));
}

function serializeNode(name, value, depth, maxDepth) {
  const indent = "  ".repeat(depth);
  const validName = SAFE_XML_NAME.test(name) && !/^xml/i.test(name);
  const tag = validName ? name : "entry";
  const keyAttr = validName ? "" : ` key="${escapeXml(name)}"`;

  if (value === null || value === undefined) {
    return `${indent}<${tag}${keyAttr} null="true"/>`;
  }
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    const typeAttr = typeof value === "string" ? "" : ` type="${typeof value}"`;
    return `${indent}<${tag}${keyAttr}${typeAttr}>${escapeXml(value)}</${tag}>`;
  }
  if (depth >= maxDepth) {
    return `${indent}<${tag}${keyAttr} truncated="true"/>`;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return `${indent}<${tag}${keyAttr} count="0"/>`;
    }
    const children = value
      .map((item, index) => serializeNode("item", item, depth + 1, maxDepth)
        .replace(/^(\s*<item\b)/, `$1 index="${index}"`))
      .join("\n");
    return `${indent}<${tag}${keyAttr} count="${value.length}">\n${children}\n${indent}</${tag}>`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value).sort();
    if (keys.length === 0) {
      return `${indent}<${tag}${keyAttr}/>`;
    }
    const children = keys
      .map((key) => serializeNode(key, value[key], depth + 1, maxDepth))
      .join("\n");
    return `${indent}<${tag}${keyAttr}>\n${children}\n${indent}</${tag}>`;
  }
  return `${indent}<${tag}${keyAttr}>${escapeXml(String(value))}</${tag}>`;
}

/**
 * Deterministically serialize any capability output into UTF-8 semantic XML.
 */
export function serializeCapabilityXml(
  capabilityRef,
  payload,
  {
    route = "",
    generatedAt = null,
    schema = null,
    maxDepth = 12,
  } = {},
) {
  const ref = String(capabilityRef || "").trim();
  if (!ref) {
    throw new TypeError("serializeCapabilityXml requires a non-empty capabilityRef");
  }
  const attrs = [
    `schema="${escapeXml(SEMANTIC_VIEW_XML_SCHEMA)}"`,
    `capability="${escapeXml(ref)}"`,
  ];
  if (route) attrs.push(`route="${escapeXml(route)}"`);
  const payloadSchema = schema || (payload && typeof payload === "object" ? payload.schema : null);
  if (payloadSchema) attrs.push(`payload-schema="${escapeXml(payloadSchema)}"`);
  if (generatedAt) attrs.push(`generated-at="${escapeXml(generatedAt)}"`);

  const body = serializeNode("payload", payload, 1, maxDepth);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<cityscroll-view ${attrs.join(" ")}>\n${body}\n</cityscroll-view>\n`;
}

/**
 * Determine whether an HTTP request explicitly asks for the semantic XML view
 * via `?format=xml` or an explicit `Accept: application/xml` / `text/xml`
 * header (never matching wildcard media ranges, so browsers always receive HTML).
 */
export function wantsSemanticXml(requestOrHeaders, urlInput = null) {
  let url = urlInput;
  let headers = requestOrHeaders;
  if (requestOrHeaders && typeof requestOrHeaders === "object" && "headers" in requestOrHeaders) {
    headers = requestOrHeaders.headers;
    if (!url && requestOrHeaders.url) url = requestOrHeaders.url;
  }
  if (url) {
    try {
      const parsed = url instanceof URL ? url : new URL(String(url), "https://cityscroll.org");
      if (parsed.searchParams.get("format")?.toLowerCase() === "xml") return true;
    } catch {
      // Ignore malformed URLs and fall through to Accept header inspection.
    }
  }
  let accept = "";
  if (headers && typeof headers.get === "function") {
    accept = String(headers.get("accept") || "");
  } else if (headers && typeof headers === "object") {
    accept = String(headers.accept || headers.Accept || "");
  }
  if (!accept) return false;
  const parts = accept.split(",").map((part) => part.trim().toLowerCase()).filter(Boolean);
  let xmlQ = 0;
  let htmlQ = 0;
  for (const part of parts) {
    const [media, ...params] = part.split(";").map((s) => s.trim());
    const qParam = params.find((p) => p.startsWith("q="));
    const q = qParam ? Number.parseFloat(qParam.slice(2)) : 1;
    if (!Number.isFinite(q) || q <= 0) continue;
    if (media === "application/xml" || media === "text/xml") xmlQ = Math.max(xmlQ, q);
    if (media === "text/html" || media === "application/xhtml+xml") htmlQ = Math.max(htmlQ, q);
  }
  return xmlQ > 0 && xmlQ >= htmlQ;
}

const TOKEN_ID_KEYS = ["id", "request_id", "contract_id", "procurement_id", "canonical_id", "exam_number", "meeting_id"];
const TOKEN_TITLE_KEYS = ["display_title", "title", "display_name", "name", "short_title"];

/**
 * Extract canonical identity/title/count tokens from a capability payload so
 * pure-Node Tier 1 checks can prove 1:1 parity across MCP JSON, semantic XML,
 * and thin SSR HTML.
 */
export function extractCapabilityParityTokens(payload, { maxItems = 25 } = {}) {
  const ids = new Set();
  const titles = new Set();
  const counts = {};

  if (!payload || typeof payload !== "object") {
    return Object.freeze({ ids: [], titles: [], counts });
  }

  for (const key of ["total_count", "total", "count", "matched_count", "available_count"]) {
    if (Number.isInteger(payload[key]) && payload[key] >= 0) {
      counts[key] = payload[key];
    }
  }

  const collectRecord = (record) => {
    if (!record || typeof record !== "object") return;
    for (const key of TOKEN_ID_KEYS) {
      const val = record[key];
      if (typeof val === "string" && val.trim()) {
        ids.add(val.trim());
        break;
      }
    }
    for (const key of TOKEN_TITLE_KEYS) {
      const val = record[key];
      if (typeof val === "string" && val.trim()) {
        titles.add(val.trim());
        break;
      }
    }
  };

  collectRecord(payload);
  for (const listKey of ["items", "results", "records", "notices", "contracts", "meetings", "rules", "exams"]) {
    const list = payload[listKey];
    if (Array.isArray(list)) {
      for (const entry of list.slice(0, maxItems)) collectRecord(entry);
    }
  }

  return Object.freeze({
    ids: Object.freeze([...ids]),
    titles: Object.freeze([...titles]),
    counts: Object.freeze(counts),
  });
}
