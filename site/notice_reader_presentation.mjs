/**
 * Shared notice reader presentation decisions: which relationships already
 * appear in primary facts, and where optional management utilities sit.
 *
 * Edge HTML and the client template both consume these helpers so hydration
 * cannot restore a second toolbar or restate an already-represented role.
 */

export const NOTICE_MORE_TOOLS_SUMMARY_KEY = "more_tools";
export const NOTICE_TOOLS_REGION_ATTR = "data-notice-tools-region";
export const NOTICE_PRIMARY_FACTS_ATTR = "data-notice-primary-facts";
export const NOTICE_ENRICHMENT_REGION_ATTR = "data-notice-enrichment-region";

/** Relation types that primary notice facts already present to the reader. */
export const NOTICE_PRIMARY_RELATION_TYPES = Object.freeze([
  "published_by_agency",
  "named_vendor",
  "related_land_use_project",
  "hosted_by_community_board",
]);

// Unique name: the module-dom inline reconstruction flattens static helpers into
// one classic script, so a generic `const clean` / cleanNoticeText collides with sibling helpers.
const noticeReaderClean = (value, max = 320) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

const defaultEscape = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}[char]));

function relationTypeOf(record = {}) {
  return noticeReaderClean(record.edge_type || record.relation_type || record.relation || record.relation_family, 120);
}

function targetIdentity(record = {}) {
  return noticeReaderClean(
    record.target_id
      || record.related_object_id
      || record.target_ref
      || record.node_id
      || record.target_name
      || record.related_object_label
      || record.label,
    320,
  ).toLowerCase();
}

/**
 * Stable meaning key for a represented relationship.
 * Dedupes by role + target identity, not by destination URL alone, so the same
 * organization can still appear under two distinct roles.
 */
export function noticeRelationshipKey(record = {}) {
  const relation = relationTypeOf(record);
  const target = targetIdentity(record);
  const kind = noticeReaderClean(record.target_kind || record.related_object_kind || "", 40).toLowerCase();
  if (!relation || !target) return "";
  return `${relation}|${kind}|${target}`;
}

/**
 * Build the set of relationships already shown in primary notice facts
 * (glance rows, subject links, and explicit entity pivots).
 */
export function representedNoticeRelationships({
  agency = null,
  vendor = null,
  project = null,
  communityBoard = null,
  subjects = [],
} = {}) {
  const represented = new Set();
  if (agency?.id || agency?.name) {
    represented.add(noticeRelationshipKey({
      edge_type: "published_by_agency",
      target_kind: "agency",
      target_id: agency.id || agency.name,
      target_name: agency.name || agency.id,
    }));
  }
  if (vendor?.id || vendor?.name) {
    represented.add(noticeRelationshipKey({
      edge_type: "named_vendor",
      target_kind: "vendor",
      target_id: vendor.id || vendor.name,
      target_name: vendor.name || vendor.id,
    }));
  }
  if (project?.id || project?.name) {
    represented.add(noticeRelationshipKey({
      edge_type: "related_land_use_project",
      target_kind: "project",
      target_id: project.id || project.name,
      target_name: project.name || project.id,
    }));
  }
  if (communityBoard?.id || communityBoard?.name) {
    represented.add(noticeRelationshipKey({
      edge_type: "hosted_by_community_board",
      target_kind: "community-board",
      target_id: communityBoard.id || communityBoard.name,
      target_name: communityBoard.name || communityBoard.id,
    }));
  }
  for (const subject of Array.isArray(subjects) ? subjects : []) {
    const key = noticeRelationshipKey({
      edge_type: "related_record",
      target_kind: subject.kind || subject.target_kind || "record",
      target_id: subject.id || subject.target_id,
      target_name: subject.label || subject.target_name,
    });
    if (key) represented.add(key);
  }
  return represented;
}

/**
 * Drop local-connection neighbors whose relation meaning is already present in
 * primary facts. Distinct roles for the same target remain.
 */
export function filterNoticeConstellationNeighbors(neighbors = [], represented = new Set()) {
  const keys = represented instanceof Set ? represented : new Set(represented || []);
  if (!keys.size) return Array.isArray(neighbors) ? [...neighbors] : [];
  return (Array.isArray(neighbors) ? neighbors : []).filter((neighbor) => {
    const key = noticeRelationshipKey(neighbor);
    if (!key) return true;
    return !keys.has(key);
  });
}

/**
 * Native, initially closed disclosure for optional notice management utilities.
 * Callers supply already-built control markup so existing IDs and handlers stay intact.
 */
export function renderNoticeMoreToolsDisclosure({
  bodyHtml = "",
  summary = "",
  open = false,
  escape = defaultEscape,
} = {}) {
  const body = String(bodyHtml || "").trim();
  const label = String(summary || "").trim();
  if (!body || !label) return "";
  const openAttr = open ? " open" : "";
  return `<details class="notice-more-tools" ${NOTICE_TOOLS_REGION_ATTR}="1"${openAttr}>
    <summary data-i18n="${NOTICE_MORE_TOOLS_SUMMARY_KEY}">${escape(label)}</summary>
    <div class="notice-more-tools-body actions">${body}</div>
  </details>`;
}

/**
 * Wrap optional enrichment so missing content can leave no empty heading.
 * Empty body yields an empty string.
 */
export function renderNoticeEnrichmentRegion({
  region,
  bodyHtml = "",
  escape = defaultEscape,
} = {}) {
  const body = String(bodyHtml || "").trim();
  if (!body) return "";
  const name = noticeReaderClean(region, 80);
  if (!name) return body;
  return `<div ${NOTICE_ENRICHMENT_REGION_ATTR}="${escape(name)}">${body}</div>`;
}

export function noticeMoreToolsSummaryLabel(translate) {
  if (typeof translate !== "function") {
    throw new TypeError("noticeMoreToolsSummaryLabel requires t() or an equivalent translator");
  }
  return translate(NOTICE_MORE_TOOLS_SUMMARY_KEY);
}

// ---------------------------------------------------------------------------
// Readable dates, deadline state, and notice text.
//
// The City Record publishes local Eastern wall-clock values with no zone, as
// `2026-12-02T10:00:00.000`. They are read as published, never converted.
// ---------------------------------------------------------------------------

const MONTH_NAMES = Object.freeze(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);

function wallClockParts(value) {
  const match = String(value ?? "").match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/);
  if (!match) return null;
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const hour = match[4] == null ? null : Number(match[4]);
  const minute = match[5] == null ? null : Number(match[5]);
  const hasTime = hour != null && !(hour === 0 && minute === 0);
  return { year: Number(match[1]), month, day, hour: hasTime ? hour : null, minute: hasTime ? minute : null };
}

function dayLabel({ year, month, day }) {
  return `${MONTH_NAMES[month - 1]} ${day}, ${year}`;
}

/**
 * "Dec 2, 2026, 10:00 AM ET" for a published date and time, "Oct 21, 2026" for
 * a date published without a time of day. An unreadable value yields "".
 */
export function formatNoticeMoment(value) {
  const parts = wallClockParts(value);
  if (!parts) return "";
  if (parts.hour == null) return dayLabel(parts);
  const hour12 = parts.hour % 12 || 12;
  const minute = String(parts.minute).padStart(2, "0");
  return `${dayLabel(parts)}, ${hour12}:${minute} ${parts.hour < 12 ? "AM" : "PM"} ET`;
}

function easternWallClock(now) {
  const formatted = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now);
  const get = (type) => formatted.find((part) => part.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}

function dayNumber({ year, month, day }) {
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

/**
 * The reader-facing deadline line for a response due date. `now` is passed in by
 * the edge boundary; without it only the published moment is stated.
 * Returns { state: "open" | "closed" | "dated", text } or null.
 */
export function noticeDeadline(dueValue, now = null) {
  const due = wallClockParts(dueValue);
  if (!due) return null;
  const moment = formatNoticeMoment(dueValue);
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    return { state: "dated", text: `Responses due ${moment}` };
  }
  const current = wallClockParts(easternWallClock(now));
  const dueKey = `${String(due.year).padStart(4, "0")}-${String(due.month).padStart(2, "0")}-${String(due.day).padStart(2, "0")}T${String(due.hour ?? 23).padStart(2, "0")}:${String(due.minute ?? 59).padStart(2, "0")}`;
  const nowKey = easternWallClock(now);
  if (dueKey < nowKey) return { state: "closed", text: `Closed ${dayLabel(due)}` };
  const days = dayNumber(due) - dayNumber(current);
  const lead = days <= 0 ? "Due today" : days === 1 ? "Due tomorrow" : `Due in ${days} days`;
  return { state: "open", text: `${lead} · ${moment}` };
}

const NAMED_ENTITIES = Object.freeze({ amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", ndash: "–", mdash: "—" });

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number(body.slice(1));
      return Number.isInteger(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

// The publisher's export replaces typographic quotes and apostrophes with the
// ASCII substitute control character. Restore the readable mark; any other
// control character is dropped.
function repairControlCharacters(text) {
  return text
    .replace(/(^|[\s(\[“"])\u001a/g, "$1“")
    .replace(/\u001a(?=[\s).,;:!?\]”"]|$)/g, "”")
    .replace(/\u001a/g, "’")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

/**
 * Reduce a published notice body to plain paragraphs and lists. Tags are read
 * as structure and never rendered; entity-encoded markup is read once as markup;
 * every returned string is plain text for the caller to escape.
 * Returns [{ kind: "p", text } | { kind: "ul" | "ol", items: [text] }].
 */
export function noticeTextBlocks(value) {
  let source = repairControlCharacters(String(value ?? ""));
  if (!/<\/?[a-z][^>]*>/i.test(source) && /&lt;\/?(?:p|br|ul|ol|li|div|strong|em|b|i|span|a)\b/i.test(source)) {
    source = decodeEntities(source);
  }
  const blocks = [];
  let current = "";
  let list = null;
  const flush = () => {
    const text = decodeEntities(current).replace(/[ \t ]+/g, " ").replace(/ ?\n ?/g, "\n").trim();
    current = "";
    if (!text) return;
    if (list) list.items.push(text);
    else blocks.push({ kind: "p", text });
  };
  const closeList = () => {
    flush();
    if (list && list.items.length) blocks.push(list);
    list = null;
  };
  const tag = /<(\/?)([a-z][a-z0-9]*)\b[^>]*>/gi;
  let cursor = 0;
  let match;
  while ((match = tag.exec(source))) {
    current += source.slice(cursor, match.index);
    cursor = match.index + match[0].length;
    const closing = match[1] === "/";
    const name = match[2].toLowerCase();
    if (name === "br") current += "\n";
    else if (name === "ul" || name === "ol") {
      closeList();
      if (!closing) list = { kind: name, items: [] };
    } else if (name === "li") flush();
    else if (["p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "table", "blockquote"].includes(name)) {
      if (list) flush(); else flush();
    }
  }
  current += source.slice(cursor);
  closeList();
  return blocks;
}

/** Notice text as escaped paragraph and list markup. */
export function renderNoticeTextHtml(value, escape) {
  return noticeTextBlocks(value).map((block) => {
    if (block.kind === "p") {
      return `<p>${escape(block.text).replaceAll("\n", "<br>")}</p>`;
    }
    return `<${block.kind}>${block.items.map((item) => `<li>${escape(item).replaceAll("\n", "<br>")}</li>`).join("")}</${block.kind}>`;
  }).join("");
}
