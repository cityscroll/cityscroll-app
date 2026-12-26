// Reader-facing pieces of the digest emails: dates in words, the short item block,
// the one button, and the count-and-kind headline shared by headings and subjects.
// Pure: no I/O, and nothing here decides what is selected or when mail is sent.

import { parseDeadlineValue } from "../../../site/procurement_deadline_projection.mjs";
import { daysUntilEvent, digestItemAwareness, isRollingDeadline, adoptionLagAwarenessLine } from "./digest_item_awareness.mjs";
import { emailT } from "./i18n.mjs";

export { newsHeadline, newsNounFor } from "../../../site/digest_news_headline.mjs";

export const FOOTER_STYLE = "color:#5b6470;font-size:13.5px";
export const BUTTON_STYLE = "display:inline-block;background:#1a44e0;color:#ffffff;font:bold 15px system-ui,sans-serif;text-decoration:none;padding:11px 18px;border-radius:8px";

const DATE_WORDS = {
  en: {
    days: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
    months: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  },
  es: {
    days: ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"],
    months: ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"],
  },
};

const today10 = (today) => String(today || new Date().toISOString()).slice(0, 10);

function dayInWords(day, lang, today) {
  const words = DATE_WORDS[lang] || DATE_WORDS.en;
  const [year, month, date] = day.split("-").map(Number);
  const weekday = words.days[new Date(`${day}T12:00:00Z`).getUTCDay()];
  const monthDay = lang === "es" ? `${date} ${words.months[month - 1]}` : `${words.months[month - 1]} ${date}`;
  const otherYear = String(year) !== today10(today).slice(0, 4);
  return `${weekday}, ${monthDay}${otherYear ? `, ${year}` : ""}`;
}

function clockInWords(wallTime, lang) {
  const [hour, minute] = String(wallTime || "").split(":").map(Number);
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || (hour === 0 && minute === 0)) return "";
  const mm = String(minute).padStart(2, "0");
  if (lang === "es") return `${hour}:${mm}`;
  return `${hour % 12 || 12}:${mm} ${hour < 12 ? "AM" : "PM"}`;
}

/** "Tue, Dec 29", with the time when the value carries one. "" when unreadable. */
export function emailDate(value, lang = "en", today = null) {
  const parsed = parseDeadlineValue(value);
  if (!parsed?.ok) return "";
  const clock = clockInWords(parsed.wall_time, lang);
  return `${dayInWords(parsed.date, lang, today)}${clock ? `, ${clock}` : ""}`;
}

/** Rewrite ISO dates inside our own composed lines (never inside quoted publisher text). */
export function wordDates(text, lang = "en", today = null) {
  return String(text ?? "").replace(
    /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/g,
    (match) => emailDate(match, lang, today) || match,
  );
}

function daysSuffix(day, lang, today) {
  const days = daysUntilEvent(day, today);
  if (days == null || days < 0) return "";
  if (days === 0) return ` · ${emailT(lang, "digest_today")}`;
  if (days === 1) return ` · ${emailT(lang, "digest_tomorrow")}`;
  return ` · ${emailT(lang, "digest_days_left", { n: days })}`;
}

function dayOf(value) {
  const parsed = parseDeadlineValue(value);
  return parsed?.ok ? parsed.date : "";
}

/**
 * The single "when" of an item.
 * @returns {{ text: string, day: string, meeting: boolean }} `day` is set only for a
 * date still ahead of the reader (used for "next due" in the heading and subject).
 */
export function itemWhen(row, { kind = null, lang = "en", today = null, intent = false } = {}) {
  const now = today10(today);
  const none = { text: "", day: "", meeting: false };
  const dated = (key, value, { countdown = true, meeting = false } = {}) => {
    const day = dayOf(value);
    if (!day) return none;
    const ahead = day >= now;
    return {
      text: `${emailT(lang, key, { date: emailDate(value, lang, now) })}${countdown && ahead ? daysSuffix(day, lang, now) : ""}`,
      day: ahead ? day : "",
      meeting,
    };
  };

  if (kind === "exam") {
    const start = emailDate(row.application_start, lang, now);
    const end = emailDate(row.application_end, lang, now);
    if (!start || !end) return none;
    const day = dayOf(row.application_end);
    return {
      text: `${emailT(lang, "digest_when_apply", { start, end })}${day >= now ? daysSuffix(day, lang, now) : ""}`,
      day: day >= now ? day : "",
      meeting: false,
    };
  }
  if (kind === "obligation") {
    const predicted = row.predicted_event === true || !!row.expected_event_kind;
    if (!row.deadline_date) {
      return {
        ...none,
        text: row.deadline_text
          ? wordDates(emailT(lang, "digest_when_deadline_text", { text: row.deadline_text }), lang, now)
          : emailT(lang, "digest_when_no_deadline"),
      };
    }
    const day = dayOf(row.deadline_date);
    const date = emailDate(row.deadline_date, lang, now);
    const remaining = predicted && Number.isFinite(row.days_to_deadline) && row.days_to_deadline >= 0
      ? ` · ${emailT(lang, "digest_days_left", { n: row.days_to_deadline })}`
      : "";
    return {
      text: `${emailT(lang, predicted ? "digest_when_expected" : "digest_when_statutory", { date })}${remaining}`,
      day: day >= now ? day : "",
      meeting: false,
    };
  }
  if (kind === "council-matter") return none;
  if (kind === "meetings" && row.meeting_id) return dated("digest_when_event", row.event_date, { meeting: true });

  if (intent) {
    const day = dayOf(row.due_date);
    if (!day) return { ...none, text: emailT(lang, "digest_intent_no_date") };
    return dated("digest_intent_when", row.due_date);
  }

  // Transported deadline facts keep their timed precision and unconfirmed conflicts.
  const response = row.response_deadline;
  if (response?.status === "deadline_unconfirmed") return { ...none, text: emailT(lang, "digest_when_unconfirmed") };
  const transported = response?.date ? { fact: response, key: "digest_when_due" }
    : row.bid_opening?.date ? { fact: row.bid_opening, key: "digest_when_bid_opening" }
      : null;
  if (transported) {
    const { date, wall_time: wallTime, timezone } = transported.fact;
    const result = dated(transported.key, wallTime ? `${date}T${wallTime}` : date);
    const zone = wallTime && clockInWords(wallTime, lang) && timezone === "America/New_York" ? " ET" : "";
    return zone ? { ...result, text: result.text.replace(/( [AP]M| \d{1,2}:\d{2})(?= ·|$)/, `$1${zone}`) } : result;
  }

  const temporal = row.temporal_action;
  if (temporal?.kind === "rules-comment-open" && temporal.event_at) return dated("rules_comment_open", temporal.event_at);

  const lag = adoptionLagAwarenessLine(row);
  if (lag) return { ...none, text: wordDates(lag, lang, now) };

  const awareness = digestItemAwareness(row, { kind, today: now });
  const meeting = awareness.matter_kind === "hearing";
  if (awareness.deadline.state === "rolling" || isRollingDeadline(row.due_date)) {
    return { ...none, text: emailT(lang, "digest_deadline_rolling") };
  }
  const eventAt = awareness.deadline.event_at;
  if (eventAt) {
    // Prefer the row's own value when it is the same day, so a published time survives.
    const value = [row.due_date, row.event_date].find((candidate) => dayOf(candidate) === eventAt) || eventAt;
    if (awareness.deadline.state === "closed") return dated("digest_when_closed", value, { countdown: false });
    const key = meeting || awareness.matter_kind === "zoning" ? "digest_when_event"
      : awareness.matter_kind === "rule" ? "digest_when_comments_close"
        : "digest_when_due";
    const result = dated(key, value, { meeting });
    return awareness.matter_kind === "zoning" ? { ...result, day: "" } : result;
  }
  if (row.event_date) return dated("digest_when_event", row.event_date, { meeting: true });
  if (awareness.matter_kind !== "award" && row.due_date) return dated("digest_when_due", row.due_date);
  return none;
}

const AWARD_PHASES = ["Intent to Award", "Intent to Negotiate", "Vendor List", "Award"];

/** Phase word worth a place on the facts line (award family only). */
export function itemPhase(row, { kind = null, today = null } = {}) {
  const { phase } = digestItemAwareness(row, { kind, today: today10(today) });
  return AWARD_PHASES.includes(phase) ? phase : "";
}

/**
 * One button, then the official-source link. `extra` holds the few actions the
 * email itself is for (a hearing's calendar entry and join link).
 */
export function actionLine(primary, source = null, extra = []) {
  const button = `<a href="${primary.href}" style="${BUTTON_STYLE}">${primary.label}</a>`;
  const links = [source, ...extra]
    .filter(Boolean)
    .map((link) => ` &nbsp; <a href="${link.href}" style="font-size:14px">${link.label}</a>`)
    .join("");
  return `<div style="margin:8px 0 0">${button}${links}</div>`;
}

/** "next due Tue, Dec 29" across { rows, kind } groups; "" when no row has a date ahead. */
export function nextDateLine(groups = [], { lang = "en", today = null } = {}) {
  const now = today10(today);
  let best = null;
  for (const { rows = [], kind } of groups) {
    for (const row of rows) {
      const rowKind = kind === "district" ? row.district_kind : kind;
      const intent = row.notice_role === "intent_to_award" || /^Intent to Award$/i.test(String(row.type_of_notice_description || ""));
      const matterKind = row.matter_update_key || row.council_matter_watch?.update_key ? "council-matter" : rowKind;
      const when = itemWhen(row, { kind: matterKind, lang, today: now, intent: intent && rowKind === "rfp" });
      if (when.day && (!best || when.day < best.day)) best = when;
    }
  }
  if (!best) return "";
  return emailT(lang, best.meeting ? "digest_next_meeting" : "digest_next_due", { date: dayInWords(best.day, lang, now) });
}
