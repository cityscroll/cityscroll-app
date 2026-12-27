/**
 * "Connected records" at the foot of a record page.
 *
 * The rows are admitted links from the existing reviewed-connection read model
 * (`research_connections.mjs`). This module does not match, score, join or
 * fetch. A caller hands in links it already holds. An unresolved candidate
 * never becomes a row, because only a verified link survives that read model.
 *
 * The relation name comes from CONNECTED_RECORD_RELATION_NAMES and nowhere
 * else. A kind that map does not name is left out, not titled from its id.
 * A record with no visible admitted link gets no section.
 */

import { humanDateText } from "./human_date.mjs";
import {
  RESEARCH_CONNECTIONS_SCHEMA,
  connectionGraph,
  connectionHref,
  followConnections,
} from "./research_connections.mjs";

export const CONNECTED_RECORDS_VISIBLE = 3;

/** One plain name per kind and side. This is the only reader naming table. */
export const CONNECTED_RECORD_RELATION_NAMES = Object.freeze({
  "request_project|out": Object.freeze({ key: "connected_rel_request_project_out", label: "Names a capital project" }),
  "request_project|in": Object.freeze({ key: "connected_rel_request_project_in", label: "Named in a budget request" }),
  "site_operator|out": Object.freeze({ key: "connected_rel_site_operator_out", label: "Operator" }),
  "site_operator|in": Object.freeze({ key: "connected_rel_site_operator_in", label: "Operated this site" }),
  "project_sibling|out": Object.freeze({ key: "connected_rel_project_sibling_out", label: "Sibling project" }),
  "project_sibling|in": Object.freeze({ key: "connected_rel_project_sibling_in", label: "Sibling project" }),
  "purchase_lineage|out": Object.freeze({ key: "connected_rel_purchase_lineage_out", label: "Followed by a later purchase" }),
  "purchase_lineage|in": Object.freeze({ key: "connected_rel_purchase_lineage_in", label: "Follows an earlier purchase" }),
  "organizational_role|out": Object.freeze({ key: "connected_rel_organizational_role_out", label: "Role held" }),
  "organizational_role|in": Object.freeze({ key: "connected_rel_organizational_role_in", label: "Had this role" }),
  "recurring_language|out": Object.freeze({ key: "connected_rel_recurring_language_out", label: "Same wording as" }),
  "recurring_language|in": Object.freeze({ key: "connected_rel_recurring_language_in", label: "Same wording as" }),
  "expected_action|out": Object.freeze({ key: "connected_rel_expected_action_out", label: "Expected action" }),
  "expected_action|in": Object.freeze({ key: "connected_rel_expected_action_in", label: "Expected from" }),
});

const ENGLISH = Object.freeze({
  connected_records_heading: "Connected records",
  connected_records_why: "why we think these are related",
  connected_records_all: "All {n} connections",
  ...Object.fromEntries(Object.values(CONNECTED_RECORD_RELATION_NAMES).map((entry) => [entry.key, entry.label])),
});

function esc(value) {
  return String(value ?? "").replace(/[<>&"']/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

function translateWith(translate, key, vars) {
  const fallback = ENGLISH[key] || "";
  const raw = typeof translate === "function" ? translate(key, vars) : fallback;
  const text = raw && raw !== key ? String(raw) : fallback;
  return text.replace(/\{(\w+)\}/g, (_, name) => (vars && vars[name] != null ? String(vars[name]) : ""));
}

/**
 * The reader name for one admitted kind and side, or null when the map does
 * not name it. Never derives a name from the kind id.
 */
export function connectedRecordRelationName(kind, side, names = CONNECTED_RECORD_RELATION_NAMES) {
  const entry = names?.[`${kind}|${side === "in" ? "in" : "out"}`];
  return entry?.label ? entry : null;
}

function evidenceHref(link) {
  const href = link?.evidence?.source_url;
  return typeof href === "string" && href ? href : null;
}

function factsLine(link, other) {
  const start = link.role?.from ? humanDateText(link.role.from) : "";
  const end = link.role?.to ? humanDateText(link.role.to) : "";
  const when = start && end ? `${start} – ${end}` : start || end || "";
  return [other?.label, when].filter(Boolean).join(", ");
}

/**
 * Admitted links that touch `subjectRef`, named by the mapping, each with an
 * evidence address. Unmapped kinds and links with no evidence address are
 * omitted. Order is by kind, then link id.
 */
export function connectedRecordRows(links, subjectRef, names = CONNECTED_RECORD_RELATION_NAMES) {
  const graph = links?.schema === RESEARCH_CONNECTIONS_SCHEMA ? links : connectionGraph(links);
  if (!subjectRef || graph?.state !== "available") return [];
  const trace = followConnections(graph, { from: subjectRef, direction: "both" });
  if (trace.state !== "followed") return [];
  const rows = [];
  for (const group of trace.groups) {
    for (const entry of group.listed) {
      const side = entry.side === "in" ? "in" : "out";
      const relation = connectedRecordRelationName(entry.link.kind, side, names);
      const href = evidenceHref(entry.link);
      if (!relation || !href) continue;
      rows.push({
        id: entry.link.id,
        kind: entry.link.kind,
        side,
        relation,
        facts: factsLine(entry.link, entry.record),
        evidenceHref: href,
        recordHref: entry.record.href || null,
        recordLabel: entry.record.label,
      });
    }
  }
  rows.sort((a, b) => a.kind.localeCompare(b.kind) || a.side.localeCompare(b.side) || a.id.localeCompare(b.id));
  return rows;
}

/**
 * The visible section, or "" when nothing admitted is left to show.
 * The first three rows are in the page. "All n connections" appears only when
 * more admitted rows remain.
 */
export function renderConnectedRecordsSection({
  links = null,
  subjectRef = "",
  pagePath = "",
  translate = null,
  names = CONNECTED_RECORD_RELATION_NAMES,
} = {}) {
  const rows = connectedRecordRows(links, subjectRef, names);
  if (!rows.length) return "";
  const shown = rows.slice(0, CONNECTED_RECORDS_VISIBLE);
  const t = (key, vars) => translateWith(translate, key, vars);
  const items = shown.map((row) => {
    const name = t(row.relation.key);
    const why = t("connected_records_why");
    return `<li class="connected-records-item" data-connected-kind="${esc(row.kind)}" data-connected-side="${esc(row.side)}">`
      + `<p class="connected-records-relation" data-i18n="${esc(row.relation.key)}">${esc(name)}</p>`
      + `<p class="connected-records-facts">${esc(row.facts)}</p>`
      + `<a class="connected-records-evidence" href="${esc(row.evidenceHref)}" data-i18n="connected_records_why">${esc(why)}</a>`
      + `</li>`;
  }).join("");
  const more = rows.length > shown.length
    ? `<p class="connected-records-more"><a class="connected-records-all" href="${esc(connectionHref(pagePath || "/", { from: subjectRef }) || "#connected-records")}" data-i18n="connected_records_all">${esc(t("connected_records_all", { n: rows.length }))}</a></p>`
    : "";
  return `<section class="connected-records" id="connected-records" data-connected-records="1" data-connected-count="${rows.length}" aria-labelledby="connected-records-heading">`
    + `<h2 id="connected-records-heading" data-i18n="connected_records_heading">${esc(t("connected_records_heading"))}</h2>`
    + `<ol class="connected-records-list">${items}</ol>${more}</section>`;
}

/** Notice foot section. Edge and browser routes both call this. */
export function noticeConnectedRecordsHtml(row, translate = null) {
  const id = String(row?.request_id || "").trim();
  if (!id) return "";
  return renderConnectedRecordsSection({
    links: row?.reviewed_links || null,
    subjectRef: `notice:${id}`,
    pagePath: `/notices/${encodeURIComponent(id)}`,
    translate,
  });
}
