// Atom feeds (/leads/feed.xml and /leads/<slug>/feed.xml) and daily alert
// digest builder/runner for followed leads over data/leads/changes.json.
//
// Each Atom feed emits one <entry> per day with new cases. Daily lead alerts
// list up to ten new cases with their case addresses, the count before and
// after, and the lead's ordinary explanation, and enforce at most one email
// per subscription per lead per day via ALERT_STATE.

import { isValidLeadChangesDocument } from "./lead_changes.mjs";
import { parseCivilDay } from "./lead_history.mjs";
import { projectLeadDetail } from "./leads.mjs";

export const LEAD_FEED_CONTENT_TYPE = "application/atom+xml; charset=utf-8";
export const LEAD_ALERT_CASES_MAX = 10;
const SITE_ORIGIN = "https://cityscroll.org";

function escapeXml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&apos;",
  }[char]));
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[char]));
}

function statementForCase(item) {
  if (typeof item?.statement === "string" && item.statement.trim()) return item.statement.trim();
  const first = Array.isArray(item?.records) ? item.records[0] : null;
  const values = first?.values && typeof first.values === "object" ? first.values : {};
  const parts = [values.agency || values.agency_name, values.short_title || values.title, values.printed_on]
    .filter((part) => typeof part === "string" && part.trim());
  return parts.length ? parts.join(" · ") : String(item?.id || "");
}

function resolveProjectedLead(leadsDocument, slug) {
  try {
    return projectLeadDetail(leadsDocument, slug);
  } catch {
    return null;
  }
}

function collectDayEntriesForBlock(dayEntry, block, leadsDocument, filterSlug, target) {
  const leadSlug = block?.lead;
  if (!leadSlug || (filterSlug && leadSlug !== filterSlug)) return;
  const lead = resolveProjectedLead(leadsDocument, leadSlug);
  if (!lead) return;
  const fresh = Array.isArray(block.new) ? block.new : [];
  if (!fresh.length) return;
  target.push({
    day: parseCivilDay(dayEntry.day),
    slug: leadSlug,
    title: lead.title,
    ordinary_explanation: Array.isArray(lead.ordinary_explanations) ? lead.ordinary_explanations[0] || "" : "",
    count_before: block.count_before ?? null,
    count_after: block.count_after ?? null,
    new_count: fresh.length,
    cases: fresh.slice(0, LEAD_ALERT_CASES_MAX).map((item) => ({
      id: String(item.id || ""),
      statement: statementForCase(item),
      url: `${SITE_ORIGIN}/case/${encodeURIComponent(String(item.id || ""))}`,
    })),
  });
}

function collectDayBlocks(dayEntry, leadsDocument, filterSlug, target) {
  if (!dayEntry?.compared || !parseCivilDay(dayEntry.day)) return;
  const blocks = Array.isArray(dayEntry.changes) ? dayEntry.changes : [];
  for (const block of blocks) {
    collectDayEntriesForBlock(dayEntry, block, leadsDocument, filterSlug, target);
  }
}

function insertOrderedEntries(entries) {
  const ordered = [];
  for (const entry of entries) {
    let pos = ordered.length;
    while (
      pos > 0
      && (
        ordered[pos - 1].day < entry.day
        || (ordered[pos - 1].day === entry.day && ordered[pos - 1].slug > entry.slug)
      )
    ) {
      pos -= 1;
    }
    ordered.splice(pos, 0, entry);
  }
  return ordered;
}

/** Extract ordered daily new-case entries from a changes document (newest day first, then slug). */
export function extractLeadDailyChangeEntries(leadsDocument, changesDocument, { slug = null } = {}) {
  if (!isValidLeadChangesDocument(changesDocument)) return [];
  const days = Array.isArray(changesDocument.days) ? changesDocument.days : [];
  const entries = [];
  for (const dayEntry of days) {
    collectDayBlocks(dayEntry, leadsDocument, slug, entries);
  }
  return insertOrderedEntries(entries);
}

function renderAtomEntry(entry) {
  const updated = `${entry.day}T00:00:00Z`;
  const leadUrl = `${SITE_ORIGIN}/leads/${entry.slug}@${entry.day}`;
  const countLine = entry.count_before !== null && entry.count_after !== null
    ? `Count changed from ${entry.count_before} to ${entry.count_after}.`
    : `${entry.new_count} new ${entry.new_count === 1 ? "case" : "cases"}.`;
  const caseLines = entry.cases.map((item) => `- ${item.statement} (${item.url})`).join("\n");
  const explanationLine = entry.ordinary_explanation ? `Ordinary explanation: ${entry.ordinary_explanation}` : "";
  const summaryText = [countLine, caseLines, explanationLine].filter(Boolean).join("\n");
  return `  <entry>
    <id>tag:cityscroll.org,${entry.day}:lead:${escapeXml(entry.slug)}</id>
    <title>${escapeXml(`${entry.title} — ${entry.new_count} new ${entry.new_count === 1 ? "case" : "cases"} on ${entry.day}`)}</title>
    <link rel="alternate" type="text/html" href="${escapeXml(leadUrl)}"/>
    <updated>${updated}</updated>
    <summary type="text">${escapeXml(summaryText)}</summary>
  </entry>`;
}

/** Render an Atom 1.0 XML feed for all leads (/leads/feed.xml) or one lead (/leads/<slug>/feed.xml). */
export function renderLeadAtomFeed({ leadsDocument, changesDocument = null, slug = null } = {}) {
  const singleLead = slug ? resolveProjectedLead(leadsDocument, slug) : null;
  if (slug && !singleLead) return null;

  const entries = extractLeadDailyChangeEntries(leadsDocument, changesDocument, { slug });
  const feedPath = slug ? `/leads/${slug}/feed.xml` : "/leads/feed.xml";
  const altPath = slug ? `/leads/${slug}` : "/leads/";
  const selfUrl = `${SITE_ORIGIN}${feedPath}`;
  const altUrl = `${SITE_ORIGIN}${altPath}`;
  const updatedDay = entries[0]?.day
    || parseCivilDay(changesDocument?.generated_at)
    || parseCivilDay(leadsDocument?.generated_at)
    || "2026-01-01";
  const updated = `${updatedDay}T00:00:00Z`;
  const feedTitle = singleLead
    ? `CityScroll Leads — ${singleLead.title}`
    : "CityScroll Leads — New cases";
  const feedId = slug ? `tag:cityscroll.org,2026:leads:${slug}` : "tag:cityscroll.org,2026:leads";

  const entryXml = entries.map(renderAtomEntry).join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>${escapeXml(feedId)}</id>
  <title>${escapeXml(feedTitle)}</title>
  <updated>${updated}</updated>
  <link rel="self" type="application/atom+xml" href="${escapeXml(selfUrl)}"/>
  <link rel="alternate" type="text/html" href="${escapeXml(altUrl)}"/>
  <author><name>CityScroll</name></author>${entryXml ? `\n${entryXml}` : ""}
</feed>
`;
}

/** Build the daily alert email (subject, plain text, HTML) for one followed lead with new cases. */
export function buildLeadAlertEmail({ entry, unsubscribeUrl = "", manageUrl = "" }) {
  const plural = entry.new_count === 1 ? "case" : "cases";
  const subject = `${entry.new_count} new ${plural}: ${entry.title}`;
  const leadUrl = `${SITE_ORIGIN}/leads/${entry.slug}`;
  const countLine = entry.count_before !== null && entry.count_after !== null
    ? `Count before: ${entry.count_before}. Count after: ${entry.count_after}.`
    : `New cases on ${entry.day}: ${entry.new_count}.`;

  const textLines = [
    entry.title,
    countLine,
    "",
    `New cases (showing up to ${LEAD_ALERT_CASES_MAX}):`,
    ...entry.cases.map((item) => `- ${item.statement}\n  ${item.url}`),
    "",
    ...(entry.ordinary_explanation ? [`Ordinary explanation: ${entry.ordinary_explanation}`, ""] : []),
    `Open lead: ${leadUrl}`,
    ...(manageUrl ? [`Manage alerts: ${manageUrl}`] : []),
    ...(unsubscribeUrl ? [`Unsubscribe: ${unsubscribeUrl}`] : []),
  ];

  const caseItemsHtml = entry.cases
    .map((item) => `<li><a href="${escapeHtml(item.url)}">${escapeHtml(item.statement)}</a></li>`)
    .join("");
  const html = `<!doctype html><html><body>
<h1>${escapeHtml(entry.title)}</h1>
<p>${escapeHtml(countLine)}</p>
<ul>${caseItemsHtml}</ul>
${entry.ordinary_explanation ? `<p><strong>Ordinary explanation:</strong> ${escapeHtml(entry.ordinary_explanation)}</p>` : ""}
<p><a href="${escapeHtml(leadUrl)}">Open lead</a>${manageUrl ? ` · <a href="${escapeHtml(manageUrl)}">Manage alerts</a>` : ""}${unsubscribeUrl ? ` · <a href="${escapeHtml(unsubscribeUrl)}">Unsubscribe</a>` : ""}</p>
</body></html>`;

  return {
    subject,
    text: `${textLines.join("\n")}\n`,
    html,
  };
}

function latestEntryBySlug(entries, targetDay) {
  const bySlug = new Map();
  for (const entry of entries) {
    if (targetDay && entry.day !== targetDay) continue;
    if (!bySlug.has(entry.slug)) bySlug.set(entry.slug, entry);
  }
  return bySlug;
}

/**
 * Run daily alert delivery for followed leads (`lens === "lead"`).
 * Guarantees at most one email per subscription per lead per day via `alertState`.
 */
export async function runLeadAlertJob({
  subscriptions = [],
  leadsDocument,
  changesDocument,
  alertState = null,
  sendEmail,
  unsubscribeLinkFor = async () => "",
  manageLinkFor = async () => "",
  day = null,
}) {
  const targetDay = parseCivilDay(day) || parseCivilDay(changesDocument?.generated_at);
  const allEntries = extractLeadDailyChangeEntries(leadsDocument, changesDocument);
  const bySlug = latestEntryBySlug(allEntries, targetDay);
  const sent = [];
  const skipped = [];

  for (const sub of subscriptions) {
    if (!sub || sub.paused || sub.lens !== "lead") continue;
    const slug = sub.filter?.lead_slug;
    if (!slug) {
      skipped.push({ key: sub.key || null, slug: null, reason: "missing-lead-slug" });
      continue;
    }
    const entry = bySlug.get(slug);
    if (!entry || entry.new_count <= 0) {
      skipped.push({ key: sub.key || null, slug, reason: "no-new-cases" });
      continue;
    }
    const dedupeKey = `lead-alert-sent:${sub.key || sub.email}:${slug}:${entry.day}`;
    if (alertState && await alertState.get(dedupeKey)) {
      skipped.push({ key: sub.key || null, slug, reason: "already-sent-today" });
      continue;
    }
    const [unsubscribeUrl, manageUrl] = await Promise.all([
      unsubscribeLinkFor(sub),
      manageLinkFor(sub),
    ]);
    const message = buildLeadAlertEmail({ entry, unsubscribeUrl, manageUrl });
    await sendEmail({
      to: sub.email,
      subject: message.subject,
      text: message.text,
      html: message.html,
      unsubscribeUrl,
      slug,
      day: entry.day,
    });
    if (alertState) {
      await alertState.put(dedupeKey, JSON.stringify({ sent_at: new Date().toISOString(), new_count: entry.new_count }));
    }
    sent.push({
      key: sub.key || null,
      email: sub.email,
      slug,
      day: entry.day,
      new_count: entry.new_count,
      subject: message.subject,
    });
  }

  return { day: targetDay, sent, skipped };
}
