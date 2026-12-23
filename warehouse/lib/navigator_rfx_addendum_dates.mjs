/**
 * Changed dates stated by an addendum or postponement notice.
 *
 * A sentence must name the date that changed and the new date. A new date that
 * contradicts its own weekday, the date it replaces, or the notice's own date is
 * recorded as an abstention and is never published as a date.
 */
import { isOcrPage } from "./form_marks.mjs";
import { isInQuestion } from "./navigator_rfx_requirement_rules.mjs";

const WEEKDAYS = Object.freeze(["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]);
const DATE = "(?:\\d{1,2}\\/\\d{1,2}\\/20\\d{2}|(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec)\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+20\\d{2})";
const TIME = "\\d{1,2}(?:[:.]\\d{2})?\\s*[ap]\\.?m\\b\\.?";

const SUBJECTS = Object.freeze([
  ["(?:bid|response|proposal|submission)\\s+due\\s+date\\s+and\\s+bid\\s+opening\\s+date", ["response-deadline", "bid-opening"]],
  ["(?:(?:bid|response|proposal|submission)\\s+)?due\\s+date(?:\\s+and\\s+time)?", ["response-deadline"]],
  ["bid\\s+opening(?:\\s+date)?(?:\\s+and\\s+time)?", ["bid-opening"]],
  ["questions?\\s+deadline|deadline\\s+for\\s+(?:submitting\\s+|submission\\s+of\\s+)?questions", ["questions-deadline"]],
  ["pre-?\\s?(?:bid|proposal)\\s+conference", ["pre-bid-conference"]],
  ["site\\s+visit", ["site-visit"]],
]);
const EVENT_TYPES = Object.freeze({
  "response-deadline": "response_deadline",
  "bid-opening": "bid_opening",
  "questions-deadline": "questions_deadline",
  "pre-bid-conference": "pre_bid_conference",
  "site-visit": "site_visit",
});

// Another named event between the subject and its verb would take the date with it.
const OTHER_SUBJECT = "\\b(?:due\\s+date|deadline|opening|conference|visit)\\b";
const CHANGE = new RegExp(
  `\\b(?:${SUBJECTS.map(([source]) => `(${source})`).join("|")})\\b((?:(?!${OTHER_SUBJECT})[^.;:?]){0,120}?)`
  + "\\b(?:has|have|is|are)\\s+(?:(?:also|been|being|hereby)\\s+)*(?:extended|revised|changed|postponed|rescheduled|moved)"
  + `(?:\\s+from\\s*(?:from\\s*)?(${DATE})(?:,?\\s*at\\s*${TIME})?)?`
  + `\\s+to\\s+(?:(${WEEKDAYS.join("|")}),?\\s+)?(${DATE})(?:,?\\s*(?:at|by|from|@)\\s*(${TIME}))?`
  + "(?:,?\\s*close\\s+of\\s+business)?\\.?",
  "gi",
);
const NOT_STATED = /\b(?:if|whether|should|unless|request(?:s|ed|ing)?|asks?|asked)\b[^.;:?]*$/i;
const DELETED_QUOTE = /\bdelet(?:e|ed|es|ing)\b[^“”".]{0,60}[“"][^“”"]*[”"]/gi;
const NOTICE_DATE = new RegExp(`\\bDate:\\s*(${DATE})`, "i");

function calendarDate(raw, parseLocalDate) {
  const iso = parseLocalDate(raw);
  if (!iso) return null;
  const date = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== iso
    ? null
    : { iso, weekday: WEEKDAYS[date.getUTCDay()] };
}

function contradiction({ next, weekday, replaced, issued, raw }) {
  if (!next) return `the changed date ${raw} is not a calendar date`;
  if (weekday && weekday.toLowerCase() !== next.weekday.toLowerCase()) {
    return `weekday and date disagree: the notice says ${weekday}, and ${raw} is a ${next.weekday}`;
  }
  if (replaced && next.iso < replaced.iso) return `the changed date ${raw} is earlier than the date it replaces`;
  if (issued && next.iso < issued.iso) return `the changed date ${raw} is earlier than the notice's own date`;
  return null;
}

function readingsOnPage(page, { parseLocalDate, parseLocalTime }) {
  const text = page.normalized_text;
  // Wording an addendum deletes is blanked at the same length, so offsets hold.
  const standing = text.replace(DELETED_QUOTE, (quote) => " ".repeat(quote.length));
  const issued = calendarDate(NOTICE_DATE.exec(standing.slice(0, 600))?.[1], parseLocalDate);
  return [...standing.matchAll(CHANGE)].flatMap((match) => {
    const ids = SUBJECTS[match.slice(1, 1 + SUBJECTS.length).findIndex(Boolean)][1];
    const [between, replacedRaw, weekday, raw, timeRaw] = match.slice(1 + SUBJECTS.length);
    if (NOT_STATED.test(standing.slice(Math.max(0, match.index - 120), match.index) + between)) return [];
    if (isInQuestion(standing, match.index)) return [];
    const next = calendarDate(raw, parseLocalDate);
    const time = timeRaw
      ? parseLocalTime(timeRaw.replace(/^(\d{1,2})\.(\d{2})/, "$1:$2").replace(/([ap])\.?m\.?$/i, "$1m"))
      : null;
    return [{
      ids,
      page,
      excerpt: text.slice(match.index, match.index + match[0].length).trim(),
      day: next?.iso ?? null,
      // A notice that states no time publishes the day alone, never an assumed hour.
      local: next && (time ? `${next.iso}T${time}` : next.iso),
      reason: contradiction({ next, weekday, replaced: calendarDate(replacedRaw, parseLocalDate), issued, raw }),
    }];
  });
}

function settle(readings) {
  const typed = readings.filter(({ page }) => !isOcrPage(page));
  const pool = typed.length ? typed : readings;
  const contradicted = pool.find((reading) => reading.reason);
  if (contradicted) return contradicted;
  const timed = pool.filter((reading) => reading.local.includes("T"));
  const chosen = timed[0] ?? pool[0];
  const conflict = new Set(pool.map((reading) => reading.day)).size > 1
    || new Set(timed.map((reading) => reading.local)).size > 1;
  return conflict ? { ...chosen, reason: "the notice states more than one changed date for the same event" } : chosen;
}

/** Events and abstentions for changed dates, skipping any event id already read. */
export function readAddendumDateChanges(orderedPages, { answeredIds = new Set(), parseLocalDate, parseLocalTime }) {
  const readings = orderedPages.flatMap((page) => readingsOnPage(page, { parseLocalDate, parseLocalTime }));
  const events = [];
  const abstentions = [];
  for (const [id, type] of Object.entries(EVENT_TYPES)) {
    const own = readings.filter((reading) => reading.ids.includes(id));
    if (!own.length || answeredIds.has(id)) continue;
    const { page, excerpt, local, reason } = settle(own);
    if (reason) abstentions.push({ id: `${id}-changed-date`, pdf_page: page.page_number, reason, excerpt });
    else events.push({ id, type, local, pdf_page: page.page_number, excerpt });
  }
  return { events, abstentions };
}
