// One record card for every list that draws a single civic record: Now, the
// Browse lists (Contracts, Exams, Meetings, Rules, Land and the static Browse
// facets) and Near you.
//
// The anatomy is fixed:
//
//   [kind chip] [agency]                         [deadline pill]
//   Linked title
//   One line of plain facts            [honest-gap chip]
//   [primary action] [quiet secondary action]
//
// Kinds differ only in the facts line. Reference numbers (notice numbers,
// PINs, exam numbers) never appear on a card; they stay on the record page.
//
// The data shape (`recordCardData`) is separate from its HTML
// (`renderRecordCardHTML`) so another renderer, such as an email template, can
// draw the same anatomy with its own markup.
//
// Dates on the card are written in words through site/human_date.mjs. The ISO
// value stays only in the `datetime` attribute.

import { formatHumanDate } from "./human_date.mjs";

export const RECORD_CARD_SCHEMA = "cityscroll.record_card.v1";

/** Days within which the deadline pill also says how many days are left. */
export const RECORD_CARD_RELATIVE_DAYS = 14;

export const RECORD_CARD_KINDS = Object.freeze([
  "bid", "award", "exam", "meeting", "hearing", "land_use", "rule", "property",
  "consultation", "notice", "record",
]);

const ENGLISH = Object.freeze({
  record_card_today: "Today",
  record_card_tomorrow: "Tomorrow",
  record_card_day_left: "1 day left",
  record_card_days_left: "{n} days left",
  record_card_in_days: "In {n} days",
});

function englishT(key, vars = {}) {
  const text = ENGLISH[key] || key;
  return text.replace(/\{(\w+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
}

function defaultEsc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

const cleanRecordCardText = (value, max = 400) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})/;

/** The New York calendar day of an instant (or of a wall-clock ISO value). */
function newYorkDay(value) {
  if (value == null || value === "") return "";
  if (typeof value === "string") {
    const text = value.trim();
    // A value with no offset is already a New York wall-clock reading.
    if (ISO_DAY.test(text) && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) return text.slice(0, 10);
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.valueOf())) return "";
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function daySpan(fromDay, toDay) {
  const start = Date.parse(`${fromDay}T00:00:00Z`);
  const end = Date.parse(`${toDay}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.round((end - start) / 86_400_000);
}

/**
 * The deadline pill: the date in words, and inside RECORD_CARD_RELATIVE_DAYS a
 * relative phrase. `mode: "left"` is a deadline ("4 days left"), `mode: "in"`
 * is an event ("In 4 days"), `mode: "none"` never adds a phrase (a past or
 * record date). A value that cannot be read gives null: no pill, never an
 * invented date.
 */
export function recordCardDeadline(value, { now = null, lang = "en", time = false, mode = "left", label = "", text: written = "", t = englishT } = {}) {
  // A caller that has already written the date in words (a meeting whose
  // published start has no exact time, say) passes it as `text`; an ISO value
  // is never accepted as visible text.
  const supplied = cleanRecordCardText(written, 80);
  const text = supplied && !ISO_DAY.test(supplied) ? supplied : formatHumanDate(value, { lang, time });
  if (!text || !newYorkDay(value)) return null;
  let relative = "";
  const today = now ? newYorkDay(now) : "";
  const day = newYorkDay(value);
  const span = today && day ? daySpan(today, day) : null;
  if (mode !== "none" && span != null && span >= 0 && span <= RECORD_CARD_RELATIVE_DAYS) {
    if (span === 0) relative = t("record_card_today");
    else if (span === 1) relative = mode === "in" ? t("record_card_tomorrow") : t("record_card_day_left");
    else relative = t(mode === "in" ? "record_card_in_days" : "record_card_days_left", { n: span });
  }
  return Object.freeze({
    datetime: cleanRecordCardText(value, 40),
    text,
    label: cleanRecordCardText(label, 80),
    relative,
    days: span,
  });
}

function action(value) {
  if (!value || !value.href || !value.label) return null;
  return Object.freeze({
    label: cleanRecordCardText(value.label, 160),
    href: String(value.href),
    external: Boolean(value.external),
    attributes: value.attributes || "",
    html: value.html || "",
    class_name: value.className ? cleanRecordCardText(value.className, 120) : "",
  });
}

/**
 * The card's data, free of markup. Every field a renderer needs is here; a
 * caller never passes a reference number, and an empty fact is dropped rather
 * than shown as zero.
 */
export function recordCardData(input = {}) {
  const kind = RECORD_CARD_KINDS.includes(input.kind) ? input.kind : "record";
  // A fact is plain text. A surface that needs a hook on one (a test or a
  // script reads it) passes `{ text, className, attributes }`; the hook is kept
  // apart so `facts` stays plain text for any other renderer.
  const factParts = (Array.isArray(input.facts) ? input.facts : [])
    .map((fact) => (fact && typeof fact === "object"
      ? { text: cleanRecordCardText(fact.text, 200), class_name: cleanRecordCardText(fact.className, 120), attributes: fact.attributes || "" }
      : { text: cleanRecordCardText(fact, 200), class_name: "", attributes: "" }))
    .filter((fact) => fact.text);
  const facts = factParts.map((fact) => fact.text);
  const gaps = (Array.isArray(input.gaps) ? input.gaps : [])
    .map((gap) => cleanRecordCardText(gap, 80))
    .filter(Boolean);
  const primary = action(input.primary);
  const secondary = primary ? action(input.secondary) : null;
  return Object.freeze({
    schema: RECORD_CARD_SCHEMA,
    id: cleanRecordCardText(input.id, 240),
    kind,
    kind_label: cleanRecordCardText(input.kindLabel, 60),
    agency: cleanRecordCardText(input.agency, 200),
    agency_href: input.agencyHref ? String(input.agencyHref) : "",
    deadline: input.deadline || null,
    title: cleanRecordCardText(input.title, 400),
    href: input.href ? String(input.href) : "",
    facts: Object.freeze(facts),
    fact_hooks: Object.freeze(factParts.map((fact) => Object.freeze({ class_name: fact.class_name, attributes: fact.attributes }))),
    gaps: Object.freeze(gaps),
    primary,
    secondary,
  });
}

function actionHTML(item, className, esc) {
  if (!item) return "";
  const rel = item.external && !/\brel=/.test(item.attributes) ? ' rel="noopener noreferrer"' : "";
  const classes = ["record-card-action", className, item.class_name].filter(Boolean).join(" ");
  return `<a class="${esc(classes)}" href="${esc(item.href)}"${item.attributes}${rel}>${esc(item.label)}${item.html}</a>`;
}

/**
 * The one HTML drawing of a card.
 *
 * `options.slots` lets a surface add what is genuinely its own without a second
 * card: `title` replaces the plain title link (an inspect control), `agency` replaces
 * the agency name with a pivot link, `afterTitle`,
 * `afterFacts` and `end` add blocks. `options.tag`, `options.className` and
 * `options.attributes` keep the surface's list semantics and hooks.
 * `options.idAttribute: false` drops `data-record-card-id` for a surface whose
 * own attributes already carry the record id, so a byte-budgeted list does not
 * print every id twice.
 */
export function renderRecordCardHTML(card, options = {}) {
  const esc = options.esc || defaultEsc;
  const tag = options.tag || "li";
  const heading = options.heading || "h3";
  const slots = options.slots || {};
  const className = [options.className, "record-card"].filter(Boolean).join(" ");
  const agency = slots.agency ? slots.agency : card.agency
    ? (card.agency_href
      ? `<a class="record-card-agency" href="${esc(card.agency_href)}">${esc(card.agency)}</a>`
      : `<span class="record-card-agency">${esc(card.agency)}</span>`)
    : "";
  const kind = card.kind_label ? `<span class="record-card-kind">${esc(card.kind_label)}</span>` : "";
  const deadline = card.deadline
    ? `<p class="record-card-deadline${card.deadline.relative ? " record-card-deadline-soon" : ""}">${card.deadline.label ? `<span class="record-card-deadline-label">${esc(card.deadline.label)}</span> ` : ""}<time datetime="${esc(card.deadline.datetime)}">${esc(card.deadline.text)}</time>${card.deadline.relative ? ` <span class="record-card-relative">${esc(card.deadline.relative)}</span>` : ""}</p>`
    : "";
  const head = kind || agency || deadline
    ? `<div class="record-card-head"><p class="record-card-tags">${kind}${agency}</p>${deadline}</div>`
    : "";
  const titleInner = slots.title || (card.href
    ? `<a class="record-card-title-link" href="${esc(card.href)}">${esc(card.title)}</a>`
    : esc(card.title));
  const gaps = card.gaps.map((gap) => `<span class="record-card-gap">${esc(gap)}</span>`).join("");
  const facts = card.facts.length || gaps
    ? `<p class="record-card-facts">${card.facts.map((text, index) => {
      const hook = card.fact_hooks?.[index];
      return hook && (hook.class_name || hook.attributes)
        ? `<span${hook.class_name ? ` class="${esc(hook.class_name)}"` : ""}${hook.attributes}>${esc(text)}</span>`
        : esc(text);
    }).join(" · ")}${gaps}</p>`
    : "";
  const actions = card.primary
    ? `<div class="record-card-actions">${actionHTML(card.primary, "record-card-primary", esc)}${actionHTML(card.secondary, "record-card-secondary", esc)}</div>`
    : "";
  return `<${tag} class="${esc(className)}" data-record-card="${esc(card.kind)}"${card.id && options.idAttribute !== false ? ` data-record-card-id="${esc(card.id)}"` : ""}${options.attributes || ""}>${head}<${heading} class="${esc(["record-card-title", options.headingClassName].filter(Boolean).join(" "))}"${options.headingAttributes || ""}>${titleInner}</${heading}>${slots.afterTitle || ""}${facts}${slots.afterFacts || ""}${actions}${slots.end || ""}</${tag}>`;
}

/** Convenience: build the data and draw it in one call. */
export function recordCardHTML(input, options) {
  return renderRecordCardHTML(recordCardData(input), options);
}
