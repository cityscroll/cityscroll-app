/**
 * Changed dates stated by an addendum or postponement notice.
 *
 * A sentence must name the date that changed and the new date. Every date read
 * from a notice, by these rules or by the general event rules, is checked: one
 * that contradicts its own weekday, the date it replaces, or the notice's own
 * date is recorded as an abstention and is never published as a date.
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
// A heading date. "Bid Opening Date:" and the like name another event's date.
const NOTICE_DATE = new RegExp(
  "(?<!\\b(?:bid|proposal|response|submission|due|opening|closing|conference|visit|start|end|effective|award|new|revised|original)\\s)"
  + `\\b(?:Dated?\\s*:|Issued\\s*:?)\\s*(${DATE})`,
  "i",
);
const ANY_DATE = new RegExp(DATE, "gi");
const WEEKDAY_BEFORE = new RegExp(`\\b(${WEEKDAYS.join("|")}),?\\s*$`, "i");
const WEEKDAY_AFTER = new RegExp(`^,?\\s*(?:(?:at|by|Time:)?\\s*${TIME}\\s*(?:E[SD]?T)?,?\\s*)?\\(?(${WEEKDAYS.join("|")})\\b`, "i");
const CHANGE_VERB = /\b(?:extended|revised|changed|postponed|rescheduled|moved)\b/i;
// No event pattern can match across this filler, so an excerpt stays verbatim.
const DELETED_FILL = ";\n\u0000";

function calendarDate(raw, parseLocalDate) {
  const iso = parseLocalDate(raw);
  if (!iso) return null;
  const date = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== iso
    ? null
    : { iso, weekday: WEEKDAYS[date.getUTCDay()] };
}

function contradiction({ next, weekday, replaced, issued, raw }) {
  if (!next) return `the date ${raw} is not a calendar date`;
  if (weekday && weekday.toLowerCase() !== next.weekday.toLowerCase()) {
    return `weekday and date disagree: the notice says ${weekday}, and ${raw} is a ${next.weekday}`;
  }
  if (replaced && next.iso < replaced.iso) return `the date ${raw} is earlier than the date it replaces`;
  if (issued && next.iso < issued.iso) return `the date ${raw} is earlier than the notice's own date`;
  return null;
}

/** The page without the wording an addendum deletes, at the same length so offsets hold. */
export function standingPage(page) {
  const normalized_text = page.normalized_text.replace(DELETED_QUOTE, (quote) => (
    DELETED_FILL.repeat(Math.ceil(quote.length / DELETED_FILL.length)).slice(0, quote.length)
  ));
  return normalized_text === page.normalized_text ? page : { ...page, normalized_text };
}

/** The date a notice gives itself at the top of its first two pages. */
export function noticeDate(pages, parseLocalDate) {
  for (const page of pages.slice(0, 2)) {
    const issued = calendarDate(NOTICE_DATE.exec(page.normalized_text.slice(0, 900))?.[1], parseLocalDate);
    if (issued) return issued;
  }
  return null;
}

/** Why a date quoted in a notice cannot be right, or null. `raw` is the date as printed in `statement`. */
export function noticeDateProblem({ statement, raw, issued, parseLocalDate, following = "" }) {
  const at = statement.lastIndexOf(raw);
  const before = statement.slice(0, at);
  const after = statement.slice(at + raw.length) + following;
  const replacedRaw = CHANGE_VERB.test(before) ? before.match(ANY_DATE)?.at(-1) : null;
  return contradiction({
    next: calendarDate(raw, parseLocalDate),
    weekday: (WEEKDAY_BEFORE.exec(before) ?? WEEKDAY_AFTER.exec(after))?.[1],
    replaced: calendarDate(replacedRaw, parseLocalDate),
    issued,
    raw,
  });
}

/** The full dates printed in a statement that fall on `day`, and whether it prints any full date. */
export function printedDates(statement, day, parseLocalDate) {
  const all = statement.match(ANY_DATE) ?? [];
  return { any: all.length > 0, onDay: all.filter((raw) => parseLocalDate(raw) === day) };
}

function readingsOnPage(page, { issued, parseLocalDate, parseLocalTime }) {
  const standing = page.normalized_text;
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
      excerpt: match[0].trim(),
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

/** The general rule's event when it agrees with a stated change, which decides otherwise. */
function agrees(older, change) {
  return older.event.local === change.local || (!change.local.includes("T") && older.event.local.startsWith(`${change.local}T`));
}

/**
 * Settle every date in one addendum or postponement. `pages` are standing pages
 * and `older` holds what the general event rules read from them. An explicit
 * change decides over a restated date.
 */
export function settleNoticeDates(pages, older, { parseLocalDate, parseLocalTime }) {
  const issued = noticeDate(pages, parseLocalDate);
  const readings = pages.flatMap((page) => readingsOnPage(page, { issued, parseLocalDate, parseLocalTime }));
  const events = [];
  const changes = [];
  const abstentions = [];
  const withhold = (id, { page, excerpt, reason }) => {
    abstentions.push({ id: `${id}-changed-date`, pdf_page: page.page_number, reason, excerpt });
  };
  const olderById = new Map(older.map((reading) => [reading.event.id, reading]));
  for (const [id, type] of Object.entries(EVENT_TYPES)) {
    const own = readings.filter((reading) => reading.ids.includes(id));
    const general = olderById.get(id);
    const change = own.length ? settle(own) : null;
    if (change?.reason) {
      withhold(id, change);
    } else if (change && !(general && agrees(general, change))) {
      changes.push({ id, type, local: change.local, pdf_page: change.page.page_number, excerpt: change.excerpt });
    } else if (general) {
      const { page, match, raw, event } = general;
      const following = page.normalized_text.slice(match.index + match[0].length, match.index + match[0].length + 40);
      const reason = noticeDateProblem({ statement: match[0], raw, issued, parseLocalDate, following });
      if (reason) withhold(id, { page, excerpt: event.excerpt, reason });
      else events.push(event);
    }
  }
  return { events, changes, abstentions };
}
