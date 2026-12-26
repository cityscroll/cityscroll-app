/**
 * The one way a hub record or list page writes a date for a resident.
 *
 *   day            Dec 2, 2026
 *   day and time   Dec 2, 2026, 10:00 AM
 *   range          Dec 2, 2026 – Jan 12, 2027
 *
 * The day alone is the default. A caller asks for the hour (`time: true`) only
 * when a resident acts on it: the start of a meeting or hearing, a next official
 * step, or a submission deadline. Record, publication, "as of" and contract
 * dates stay day-only even when the source stamp carries a clock.
 *
 * Only visible copy goes through here. `datetime` and `data-*` attributes,
 * URLs, downloads and sort keys keep the source's ISO value.
 *
 * A value with no offset is a New York wall-clock reading and is printed as
 * written. A value with an offset is an instant and is converted to New York
 * time, which can also settle which day is shown. Midnight is how publishers
 * write "no time", so it is never shown and never moves the day.
 *
 * Anything this cannot read returns "", so the caller keeps what it showed
 * before instead of printing an invented date.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const LOCALES = Object.freeze({
  es: "es",
  fr: "fr",
  ht: "fr-HT",
  ru: "ru",
  bn: "bn",
  "zh-Hans": "zh-Hans",
  ko: "ko",
  ar: "ar-u-nu-latn",
  ur: "ur-u-nu-latn",
  pl: "pl",
});

const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i;
const US_DAY = /^(\d{2})\/(\d{2})\/(\d{4})$/;

function newYorkClock(instant) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(instant).map((part) => [part.type, part.value]));
  return {
    year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
    hour: Number(parts.hour), minute: Number(parts.minute),
  };
}

function readClock(value) {
  const text = String(value ?? "").trim();
  const us = text.match(US_DAY);
  const iso = us ? null : text.match(ISO);
  if (!us && !iso) return null;
  const year = Number(us ? us[3] : iso[1]);
  const month = Number(us ? us[1] : iso[2]);
  const day = Number(us ? us[2] : iso[3]);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return null;

  const hour = Number(iso?.[4] ?? 0);
  const minute = Number(iso?.[5] ?? 0);
  if (hour > 23 || minute > 59) return null;
  if (!hour && !minute && !Number(iso?.[6] ?? 0)) return { year, month, day, timed: false };
  if (!iso[7]) return { year, month, day, hour, minute, timed: true };

  const offset = iso[7].toUpperCase().replace(/^([+-]\d{2})(\d{2})$/, "$1:$2");
  const instant = new Date(`${iso[1]}-${iso[2]}-${iso[3]}T${iso[4]}:${iso[5]}:${iso[6] || "00"}${offset}`);
  return Number.isNaN(instant.valueOf()) ? null : { ...newYorkClock(instant), timed: true };
}

/**
 * @param {unknown} value ISO day or date-time (or a publisher's MM/DD/YYYY day).
 * @param {{ lang?: string, time?: boolean }} [options] `time: true` adds a published clock time.
 * @returns {string} "" when the value cannot be read.
 */
export function formatHumanDate(value, { lang = "en", time = false } = {}) {
  const clock = readClock(value);
  if (!clock) return "";
  const timed = time && clock.timed;
  const locale = LOCALES[lang];
  if (!locale) {
    const day = `${MONTHS[clock.month - 1]} ${clock.day}, ${clock.year}`;
    if (!timed) return day;
    const minute = String(clock.minute).padStart(2, "0");
    return `${day}, ${clock.hour % 12 || 12}:${minute} ${clock.hour < 12 ? "AM" : "PM"}`;
  }
  // The clock is already in New York; formatting it as UTC keeps it unshifted.
  return new Intl.DateTimeFormat(locale, {
    year: "numeric", month: "short", day: "numeric",
    ...(timed ? { hour: "numeric", minute: "2-digit" } : {}),
    timeZone: "UTC",
  }).format(new Date(Date.UTC(clock.year, clock.month - 1, clock.day, clock.hour ?? 12, clock.minute ?? 0)));
}

/** The formatted value, or the value as it was when it cannot be read. */
export function humanDateText(value, options) {
  return formatHumanDate(value, options) || String(value ?? "");
}

/** Both ends with a spaced en dash; an end that cannot be read is kept as written. */
export function formatHumanDateRange(start, end, options) {
  return [start, end].map((value) => humanDateText(value, options)).filter(Boolean).join(" – ");
}
