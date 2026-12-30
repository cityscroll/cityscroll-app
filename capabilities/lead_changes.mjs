// Shared featured-lead rule and seven-day change summary over data/leads/changes.json.
//
// Both the Leads front page (site/leads_page.mjs), individual lead pages
// (site/lead_page.mjs), and the Worker endpoint GET /leads/changes
// (worker/src/leads.mjs) call this module so every surface chooses the same
// featured lead for the same reason from the exact same published file.

import { formatCivilDay, parseCivilDay } from "./lead_history.mjs";

export const LEAD_CHANGES_SCHEMA = "cityscroll.lead_changes.v1";
export const LEAD_CHANGES_PATH = "data/leads/changes.json";
export const LEAD_FEATURED_OVERRIDE_SCHEMA = "cityscroll.lead_featured_override.v1";
export const FEATURED_WINDOW_DAYS = 7;
export const FEATURED_CASES_MAX = 3;

const MS_PER_DAY = 86_400_000;

function dayToUtcMs(civilDay) {
  const valid = parseCivilDay(civilDay);
  if (!valid) return null;
  return Date.parse(`${valid}T00:00:00Z`);
}

/** Civil YYYY-MM-DD that is `count` days before `civilDay`. */
export function daysBeforeDay(civilDay, count) {
  const ms = dayToUtcMs(civilDay);
  if (ms === null) return null;
  return new Date(ms - count * MS_PER_DAY).toISOString().slice(0, 10);
}

function daysBetween(earlierDay, laterDay) {
  const a = dayToUtcMs(earlierDay);
  const b = dayToUtcMs(laterDay);
  if (a === null || b === null) return null;
  return Math.round((b - a) / MS_PER_DAY);
}

function newestReadOfLead(lead) {
  let latest = "";
  const readings = Array.isArray(lead?.what_was_read) ? lead.what_was_read : [];
  for (const reading of readings) {
    const day = parseCivilDay(reading?.read_on);
    if (day && day > latest) latest = day;
  }
  return latest;
}

/** Validate a hand-set featured override against the published lead file. */
export function validateFeaturedOverride(leadsDocument, override) {
  if (override === null || override === undefined) return { valid: true, slug: null, until: null, reason: null };
  if (typeof override !== "object" || Array.isArray(override)) {
    throw new Error("lead featured override must be an object");
  }
  if (override.schema !== LEAD_FEATURED_OVERRIDE_SCHEMA) {
    throw new Error(`lead featured override schema must be ${LEAD_FEATURED_OVERRIDE_SCHEMA}`);
  }
  const rawSlug = override.slug === null || override.slug === undefined ? "" : String(override.slug).trim();
  if (!rawSlug) {
    return { valid: true, slug: null, until: null, reason: null };
  }
  const leads = leadsDocument?.leads && typeof leadsDocument.leads === "object" ? leadsDocument.leads : {};
  if (!Object.hasOwn(leads, rawSlug)) {
    throw new Error(`lead featured override names unknown slug: ${rawSlug}`);
  }
  const until = parseCivilDay(override.until);
  if (!until) {
    throw new Error(`lead featured override for ${rawSlug} requires a valid YYYY-MM-DD until date`);
  }
  return {
    valid: true,
    slug: rawSlug,
    until,
    reason: typeof override.reason === "string" && override.reason.trim() ? override.reason.trim() : null,
  };
}

function firstValidDate(candidates) {
  for (const value of candidates) {
    const day = parseCivilDay(value);
    if (day) return day;
  }
  return null;
}

function formatMoneyValue(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return `$${new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(value)}`;
  }
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

/** Build a short factual statement for one new case row when no statement is already printed. */
function caseStatement(item) {
  if (typeof item?.statement === "string" && item.statement.trim()) {
    return item.statement.trim();
  }
  const first = Array.isArray(item?.records) ? item.records[0] : null;
  const values = first?.values && typeof first.values === "object" ? first.values : {};
  const parts = [];
  const agency = values.agency || values.agency_name || "";
  const title = values.short_title || values.title || values.description || "";
  const vendor = values.vendor || values.vendor_name || "";
  if (agency) parts.push(String(agency));
  if (title) parts.push(String(title));
  else if (vendor) parts.push(String(vendor));
  const printedOn = parseCivilDay(values.printed_on);
  const closesOn = parseCivilDay(values.comments_close || values.due_on || values.response_due);
  const registeredOn = parseCivilDay(values.registered_on);
  const startDate = parseCivilDay(values.start_date);
  if (printedOn && closesOn) {
    parts.push(`printed ${printedOn}, closes ${closesOn}`);
  } else if (startDate && registeredOn) {
    parts.push(`starts ${startDate}, registered ${registeredOn}`);
  } else if (values.amount !== undefined && values.amount !== null) {
    const money = formatMoneyValue(values.amount);
    if (money) parts.push(money);
  }
  if (parts.length) return parts.join(" · ");
  const recordKind = first?.record_kind || "";
  return recordKind ? `${recordKind} (${item.id})` : String(item?.id || "");
}

/** Extract the newest civil date printed on one new case row. */
function caseDate(item, fallbackDay) {
  const first = Array.isArray(item?.records) ? item.records[0] : null;
  const values = first?.values && typeof first.values === "object" ? first.values : {};
  return firstValidDate([
    item?.date,
    values.printed_on,
    values.registered_on,
    values.award_date,
    values.comments_close,
    values.due_on,
    values.start_date,
    first?.read_on,
    fallbackDay,
  ]) || fallbackDay || null;
}

const TIMELINE_VALUE_KEYS = Object.freeze([
  ["printed_on", "Printed"],
  ["start_date", "Start date"],
  ["comments_close", "Comments close"],
  ["due_on", "Due"],
  ["response_due", "Responses due"],
  ["award_date", "Awarded"],
  ["registered_on", "Registered"],
  ["end_date", "End date"],
]);

/** Build a small chronological timeline for a case when its records carry 2+ dated milestones. */
function caseTimeline(item) {
  if (Array.isArray(item?.timeline) && item.timeline.length >= 2) {
    const clean = item.timeline
      .map((step) => ({
        date: parseCivilDay(step?.date),
        label: typeof step?.label === "string" ? step.label.trim() : "",
      }))
      .filter((step) => step.date && step.label);
    if (clean.length >= 2) return insertSortedTimeline(clean);
  }
  const steps = [];
  const seen = new Set();
  const records = Array.isArray(item?.records) ? item.records : [];
  for (const rec of records) {
    const values = rec?.values && typeof rec.values === "object" ? rec.values : {};
    for (const [key, label] of TIMELINE_VALUE_KEYS) {
      const date = parseCivilDay(values[key]);
      if (!date) continue;
      const dedupeKey = `${date}|${label}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      steps.push({ date, label });
    }
  }
  if (steps.length < 2) return null;
  return insertSortedTimeline(steps).slice(0, 4);
}

function insertSortedTimeline(steps) {
  const ordered = [];
  for (const step of steps) {
    let pos = ordered.length;
    while (pos > 0 && ordered[pos - 1].date > step.date) pos -= 1;
    ordered.splice(pos, 0, step);
  }
  return ordered;
}

function compareNewCaseOrder(a, b) {
  const dateA = a.date || "";
  const dateB = b.date || "";
  if (dateA !== dateB) return dateB.localeCompare(dateA);
  return String(a.id).localeCompare(String(b.id));
}

function insertSortedCases(cases) {
  const ordered = [];
  for (const item of cases) {
    let pos = ordered.length;
    while (pos > 0 && compareNewCaseOrder(ordered[pos - 1], item) > 0) pos -= 1;
    ordered.splice(pos, 0, item);
  }
  return ordered;
}

function compareNewLeadOrder(a, b) {
  if (a.new_count !== b.new_count) return b.new_count - a.new_count;
  const dateA = a.newest_case_date || "";
  const dateB = b.newest_case_date || "";
  if (dateA !== dateB) return dateB.localeCompare(dateA);
  return a.slug.localeCompare(b.slug);
}

function insertSortedLeads(rows) {
  const ordered = [];
  for (const row of rows) {
    let pos = ordered.length;
    while (pos > 0 && compareNewLeadOrder(ordered[pos - 1], row) > 0) pos -= 1;
    ordered.splice(pos, 0, row);
  }
  return ordered;
}

/** Check whether a parsed object looks like a valid cityscroll.lead_changes.v1 document. */
export function isValidLeadChangesDocument(document) {
  return Boolean(
    document
    && typeof document === "object"
    && !Array.isArray(document)
    && document.schema === LEAD_CHANGES_SCHEMA
    && Array.isArray(document.leads)
  );
}

function collectBlockNewCases(entry, fresh, dayText) {
  for (const item of fresh) {
    const id = String(item?.id || "").trim();
    if (!id || entry.seen_ids.has(id)) continue;
    entry.seen_ids.add(id);
    entry.new_cases.push({
      id,
      label: item?.label ?? null,
      date: caseDate(item, dayText),
      statement: caseStatement(item),
      timeline: caseTimeline(item),
    });
  }
}

function collectDayEntryChanges(perSlug, dayEntry) {
  const dayText = parseCivilDay(dayEntry?.day);
  const changeBlocks = Array.isArray(dayEntry?.changes) ? dayEntry.changes : [];
  for (const block of changeBlocks) {
    const entry = perSlug.get(block?.lead);
    if (!entry) continue;
    entry.cases_available = true;
    const fresh = Array.isArray(block.new) ? block.new : [];
    collectBlockNewCases(entry, fresh, dayText);
  }
}

function populateWindowChanges(perSlug, changesDocument, referenceDay) {
  const topRows = new Map(changesDocument.leads.map((row) => [row?.slug, row]));
  for (const [slug, entry] of perSlug) {
    const top = topRows.get(slug);
    if (!top) continue;
    entry.cases_available = Boolean(top.cases_available);
    entry.left_count = Number(top.left_count || 0);
  }

  const days = Array.isArray(changesDocument.days) ? changesDocument.days : [];
  const windowDays = days.filter((dayEntry) => {
    const entryDay = parseCivilDay(dayEntry?.day);
    if (!entryDay || !referenceDay) return false;
    const age = daysBetween(entryDay, referenceDay);
    return age !== null && age >= 0 && age < FEATURED_WINDOW_DAYS;
  });

  let sinceDate = null;
  for (const dayEntry of windowDays) {
    if (!dayEntry?.compared) continue;
    const readBefore = parseCivilDay(dayEntry.read_before || dayEntry.published_before);
    if (readBefore && (!sinceDate || readBefore < sinceDate)) sinceDate = readBefore;
    collectDayEntryChanges(perSlug, dayEntry);
  }

  if (!windowDays.length && changesDocument.compared) {
    for (const [slug, entry] of perSlug) {
      const top = topRows.get(slug);
      if (top && Number(top.new_count) > 0) {
        entry.new_count = Number(top.new_count);
        entry.newest_case_date = parseCivilDay(top.newest_case_date || changesDocument.read_after || changesDocument.generated_at);
      }
    }
    sinceDate = parseCivilDay(changesDocument.read_before || changesDocument.published_before);
  } else {
    for (const entry of perSlug.values()) {
      if (entry.new_cases.length) {
        entry.new_cases = insertSortedCases(entry.new_cases);
        entry.new_count = entry.new_cases.length;
        entry.newest_case_date = entry.new_cases[0].date;
      }
    }
  }
  return sinceDate
    || parseCivilDay(changesDocument.read_before || changesDocument.published_before)
    || (referenceDay ? daysBeforeDay(referenceDay, FEATURED_WINDOW_DAYS) : null);
}

function initLeadEntries(leadList) {
  const perSlug = new Map();
  for (const lead of leadList) {
    perSlug.set(lead.slug, {
      slug: lead.slug,
      cases_available: false,
      new_count: 0,
      left_count: 0,
      newest_case_date: null,
      new_cases: [],
      seen_ids: new Set(),
      latest_read_on: newestReadOfLead(lead),
    });
  }
  return perSlug;
}

/**
 * Evaluate the featured-lead rule and seven-day change summary.
 *
 * Rule:
 * 1. If a valid hand-set override names a known lead slug and `referenceDay <= override.until`,
 *    feature that slug. Past its end date, the override is ignored.
 * 2. Otherwise, from `data/leads/changes.json`, pick the lead with the most cases new in
 *    the last seven days; ties go to the lead whose newest new case is most recent, then
 *    to slug order.
 * 3. If nothing is new in the last seven days (or `changes.json` cannot be read), fall back
 *    to the lead read most recently in `site/data/leads.json`.
 */
export function summarizeLeadChanges(leadsDocument, changesDocument, { override = null, asOfDay = null } = {}) {
  const leadsMap = leadsDocument?.leads && typeof leadsDocument.leads === "object" ? leadsDocument.leads : {};
  const leadList = Object.values(leadsMap);
  const validChanges = isValidLeadChangesDocument(changesDocument);

  const referenceDay = firstValidDate([
    asOfDay,
    validChanges ? changesDocument.generated_at : null,
    validChanges ? changesDocument.read_after : null,
    leadsDocument?.generated_at,
  ]);

  const perSlug = initLeadEntries(leadList);

  const sinceDate = validChanges ? populateWindowChanges(perSlug, changesDocument, referenceDay) : null;

  const allLeadRows = leadList.map((lead) => {
    const entry = perSlug.get(lead.slug);
    return {
      slug: entry.slug,
      new_count: entry.new_count,
      left_count: entry.left_count,
      cases_available: entry.cases_available,
      newest_case_date: entry.newest_case_date,
    };
  });

  const withNew = insertSortedLeads(
    [...perSlug.values()].filter((entry) => entry.new_count > 0),
  );

  // Check hand-set override first (ignore if unknown at runtime or expired).
  let overrideSlug = null;
  let overrideUntil = null;
  let overrideReason = null;
  let overrideExpired = false;
  if (override && typeof override === "object" && override.schema === LEAD_FEATURED_OVERRIDE_SCHEMA) {
    const candidateSlug = typeof override.slug === "string" ? override.slug.trim() : "";
    const candidateUntil = parseCivilDay(override.until);
    if (candidateSlug && candidateUntil && Object.hasOwn(leadsMap, candidateSlug)) {
      if (!referenceDay || referenceDay <= candidateUntil) {
        overrideSlug = candidateSlug;
        overrideUntil = candidateUntil;
        overrideReason = typeof override.reason === "string" && override.reason.trim() ? override.reason.trim() : null;
      } else {
        overrideExpired = true;
      }
    }
  }

  const mostRecentLead = leadList.length
    ? leadList.reduce((best, lead) => (newestReadOfLead(lead) > newestReadOfLead(best) ? lead : best))
    : null;

  let featuredSlug = null;
  let reason = "none";
  let reasonText = "No published leads.";

  if (overrideSlug) {
    featuredSlug = overrideSlug;
    reason = "override";
    reasonText = overrideReason
      ? `Hand-set override through ${formatCivilDay(overrideUntil)}: ${overrideReason}`
      : `Hand-set override through ${formatCivilDay(overrideUntil)}.`;
  } else if (withNew.length) {
    const winner = withNew[0];
    featuredSlug = winner.slug;
    const second = withNew[1] || null;
    if (!second || winner.new_count > second.new_count) {
      reason = "most_new_in_7_days";
      reasonText = `Most new cases in the last seven days (${winner.new_count}).`;
    } else if ((winner.newest_case_date || "") > (second.newest_case_date || "")) {
      reason = "tie_newest_case";
      reasonText = `Tied on new cases in the last seven days (${winner.new_count}); newest case is most recent (${winner.newest_case_date}).`;
    } else {
      reason = "tie_slug_order";
      reasonText = `Tied on new cases (${winner.new_count}) and newest case date; chosen by slug order.`;
    }
  } else if (mostRecentLead) {
    featuredSlug = mostRecentLead.slug;
    reason = validChanges ? "most_recently_read" : "changes_unavailable_fallback";
    reasonText = validChanges
      ? `No new cases in the last seven days; most recently read lead (${newestReadOfLead(mostRecentLead)}).`
      : `Changes file unavailable; falling back to the most recently read lead (${newestReadOfLead(mostRecentLead)}).`;
  }

  const featuredEntry = featuredSlug ? perSlug.get(featuredSlug) : null;
  const featuredNewCases = featuredEntry ? featuredEntry.new_cases.slice(0, FEATURED_CASES_MAX) : [];
  const featuredTimeline = featuredNewCases.length ? (featuredNewCases[0].timeline || null) : null;

  const newThisWeek = withNew.map((entry) => ({
    slug: entry.slug,
    title: leadsMap[entry.slug]?.title || entry.slug,
    new_count: entry.new_count,
    newest_case_date: entry.newest_case_date,
    since_date: sinceDate,
    new_cases: entry.new_cases.slice(0, FEATURED_CASES_MAX),
  }));

  const bySlug = Object.fromEntries(
    [...perSlug.values()].map((entry) => [entry.slug, {
      slug: entry.slug,
      new_count: entry.new_count,
      left_count: entry.left_count,
      cases_available: entry.cases_available,
      newest_case_date: entry.newest_case_date,
      since_date: sinceDate,
      new_cases: entry.new_cases.slice(0, FEATURED_CASES_MAX),
    }]),
  );

  return {
    changes_available: validChanges,
    reference_day: referenceDay,
    generated_at: validChanges ? (changesDocument.generated_at ?? null) : null,
    compared: validChanges ? Boolean(changesDocument.compared) : false,
    read_before: validChanges ? (changesDocument.read_before ?? null) : null,
    read_after: validChanges ? (changesDocument.read_after ?? null) : null,
    since_date: sinceDate,
    override: {
      active: Boolean(overrideSlug),
      expired: overrideExpired,
      slug: overrideSlug,
      until: overrideUntil,
      reason: overrideReason,
    },
    featured: featuredSlug ? {
      slug: featuredSlug,
      reason,
      reason_text: reasonText,
      new_count: featuredEntry?.new_count ?? 0,
      newest_case_date: featuredEntry?.newest_case_date ?? null,
      new_cases: featuredNewCases,
      timeline: featuredTimeline,
      override_active: Boolean(overrideSlug),
      override_until: overrideUntil,
    } : null,
    new_this_week: newThisWeek,
    by_slug: bySlug,
    leads: allLeadRows,
  };
}

/** Plain-text view of GET /leads/changes?format=text. */
export function formatLeadChangesText(summary) {
  const lines = [];
  if (summary.featured) {
    lines.push(`Featured lead: ${summary.featured.slug}`);
    lines.push(`Reason: ${summary.featured.reason} — ${summary.featured.reason_text}`);
  } else {
    lines.push("Featured lead: none");
  }
  lines.push(`Reference day: ${summary.reference_day || "unknown"}`);
  lines.push(`New in last 7 days: ${summary.leads.reduce((sum, row) => sum + row.new_count, 0)}`);
  for (const row of summary.leads) {
    if (row.new_count > 0) lines.push(`- ${row.slug}: ${row.new_count} new`);
  }
  return `${lines.join("\n")}\n`;
}
