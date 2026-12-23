function esc(value) {
  return String(value || "").replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/([,;])/g, "\\$1");
}

function localParts(value) {
  const raw = String(value || "").trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(raw);
  if (!match) return null;
  const dateOnly = !match[4];
  const parts = {year: +match[1], month: +match[2], day: +match[3], hour: +(match[4] || 0), minute: +(match[5] || 0), second: +(match[6] || 0), dateOnly};
  const daysInMonth = new Date(Date.UTC(parts.year, parts.month, 0)).getUTCDate();
  if (parts.year < 1000 || parts.month < 1 || parts.month > 12
    || parts.day < 1 || parts.day > daysInMonth
    || parts.hour > 23 || parts.minute > 59 || parts.second > 59) return null;
  // Unsuffixed City Record timestamps are New York wall time; explicitly zoned
  // timestamps are instants and must be converted to that same wall-time zone.
  if (!dateOnly && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    const instant = new Date(raw);
    if (Number.isNaN(instant.getTime())) return null;
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(instant).filter(part => part.type !== "literal").map(part => [part.type, part.value]));
    return {year: +parts.year, month: +parts.month, day: +parts.day, hour: +parts.hour, minute: +parts.minute, second: +parts.second, dateOnly: false};
  }
  return parts;
}

/** Whether the calendar contract has a concrete clock time for this event. */
export function meetingCalendarHasEventTime(record = {}) {
  if (record?.text_source === "ocr" || record?.reminder_eligible === false) return false;
  const start = localParts(record?.event_date || record?.deadline);
  return Boolean(start && !start.dateOnly);
}

const MONTH_NAMES = Object.freeze([
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
]);

/**
 * Resident-facing New York wall time for a materialized meeting timestamp.
 * Naive publisher stamps stay in America/New_York; zoned instants convert.
 */
export function formatMeetingWhen(value) {
  const parts = localParts(value);
  if (!parts) return null;
  const month = MONTH_NAMES[parts.month - 1];
  const dateLabel = `${month} ${parts.day}, ${parts.year}`;
  if (parts.dateOnly) return dateLabel;
  const suffix = parts.hour >= 12 ? "PM" : "AM";
  const hour12 = parts.hour % 12 || 12;
  const minute = String(parts.minute).padStart(2, "0");
  return `${dateLabel} at ${hour12}:${minute} ${suffix} New York time`;
}

/**
 * A publisher stamp as a resident reads it: a date, with a time only when the
 * stamp carries one. Midnight is how publishers write "no time", so it stays
 * a date. A value that is not a stamp is returned as written.
 */
export function formatPublisherWhen(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  return formatMeetingWhen(text.replace(/T00:00(?::00(?:\.0+)?)?$/, "")) || text;
}

function stamp(parts) {
  const pad = value => String(value).padStart(2, "0");
  return `${parts.year}${pad(parts.month)}${pad(parts.day)}T${pad(parts.hour)}${pad(parts.minute)}${pad(parts.second)}`;
}

function wallTimeValue(parts) {
  if (!parts || parts.dateOnly) return null;
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

function fold(line) {
  const encoder = new TextEncoder();
  const chunks = [];
  let chunk = "", bytes = 0, limit = 75;
  for (const character of String(line)) {
    const size = encoder.encode(character).length;
    if (chunk && bytes + size > limit) {
      chunks.push(chunk); chunk = character; bytes = size; limit = 74;
    } else { chunk += character; bytes += size; }
  }
  chunks.push(chunk);
  return chunks.join("\r\n ");
}

function httpsUrl(value) {
  try { const url = new URL(value); return url.protocol === "https:" ? url.toString() : null; }
  catch (_error) { return null; }
}

/** Importable meeting event with an explicit New York wall-time contract. */
export function meetingCalendarICS(record, options = {}) {
  const r = record || {};
  const start = localParts(r.event_date || r.deadline);
  if (!start) return null;
  const id = String(r.meeting_id || r.request_id || r.id || stamp(start)).trim();
  const title = String(r.short_title || r.title || "Public hearing").trim();
  const agency = String(r.agency_name || r.agency || "").trim();
  const venue = r.venue || {};
  const access = r.meeting_access || {};
  const location = access.in_person_location
    || [venue.name || venue.building || r.building_name, venue.address || [r.street_address_1, r.street_address_2, r.city, r.state, r.zip_code].filter(Boolean).join(", ")].filter(Boolean).join(" · ");
  const joinUrl = access.remote_join_url
    || r.remote_join_url
    || r.participation?.remote_join_url
    || r.participation?.links?.find((link) => link?.label === "Join online")?.url
    || null;
  const dialIn = access.dial_in || r.participation?.phones || [];
  const mode = access.mode === "remote" ? "Online"
    : access.mode === "hybrid" ? "Hybrid"
      : access.mode === "in-person" ? "In person" : null;
  const calendarLocation = location || mode;
  const source = httpsUrl(r.official_notice_url) || httpsUrl(r.source_url) || null;
  const now = options.now ? new Date(options.now) : new Date();
  const dtstamp = (Number.isNaN(now.getTime()) ? new Date() : now).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//CityScroll//Hearing Attend Pack//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "BEGIN:VTIMEZONE", "TZID:America/New_York", "X-LIC-LOCATION:America/New_York",
    "BEGIN:DAYLIGHT", "TZOFFSETFROM:-0500", "TZOFFSETTO:-0400", "TZNAME:EDT", "DTSTART:19700308T020000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU", "END:DAYLIGHT",
    "BEGIN:STANDARD", "TZOFFSETFROM:-0400", "TZOFFSETTO:-0500", "TZNAME:EST", "DTSTART:19701101T020000", "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU", "END:STANDARD",
    "END:VTIMEZONE", "BEGIN:VEVENT", `UID:${esc(id)}@cityscroll.org`, `DTSTAMP:${dtstamp}`,
  ];
  if (start.dateOnly) {
    const pad = value => String(value).padStart(2, "0");
    lines.push(`DTSTART;VALUE=DATE:${start.year}${pad(start.month)}${pad(start.day)}`);
    const end = new Date(Date.UTC(start.year, start.month - 1, start.day + 1));
    lines.push(`DTEND;VALUE=DATE:${end.getUTCFullYear()}${pad(end.getUTCMonth() + 1)}${pad(end.getUTCDate())}`);
  } else {
    const suppliedEnd = localParts(r.event_end || r.end_at);
    const value = new Date(Date.UTC(start.year, start.month - 1, start.day, start.hour + 1, start.minute, start.second));
    const fallbackEnd = {year: value.getUTCFullYear(), month: value.getUTCMonth() + 1, day: value.getUTCDate(), hour: value.getUTCHours(), minute: value.getUTCMinutes(), second: value.getUTCSeconds()};
    const end = wallTimeValue(suppliedEnd) > wallTimeValue(start) ? suppliedEnd : fallbackEnd;
    lines.push(`DTSTART;TZID=America/New_York:${stamp(start)}`, `DTEND;TZID=America/New_York:${stamp(end)}`);
  }
  const cancelled = r.status === "cancelled" || r.lifecycle === "cancelled";
  const sequence = Number(r.sequence);
  const lastModified = r.last_modified || r.modified_at;
  const lastModifiedStamp = lastModified && !Number.isNaN(new Date(lastModified).getTime())
    ? new Date(lastModified).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")
    : null;
  const sourceLabel = r.source_system === "nyc_legistar_events" || r.source_system === "legistar"
    ? "NYC Council Legistar"
    : "Official source";
  lines.push(`SUMMARY:${esc(title)}`, ...(calendarLocation ? [`LOCATION:${esc(calendarLocation)}`] : []),
    ...(joinUrl ? [`URL:${esc(joinUrl)}`] : []),
    ...(Number.isSafeInteger(sequence) && sequence >= 0 ? [`SEQUENCE:${sequence}`] : []),
    ...(lastModifiedStamp ? [`LAST-MODIFIED:${lastModifiedStamp}`] : []),
    ...(cancelled ? ["STATUS:CANCELLED"] : []),
    `DESCRIPTION:${esc([agency, mode ? `Mode: ${mode}` : null, location ? `Location: ${location}` : null, joinUrl ? `Join online: ${joinUrl}` : null, dialIn.length ? `Dial-in: ${dialIn.join(", ")}` : null, access.passcode ? `Passcode: ${access.passcode}` : null, source ? `${sourceLabel}: ${source}` : null].filter(Boolean).join("\n"))}`,
    "BEGIN:VALARM", "TRIGGER:-P1D", "ACTION:DISPLAY", "DESCRIPTION:Hearing tomorrow", "END:VALARM", "END:VEVENT", "END:VCALENDAR", "");
  return lines.map(fold).join("\r\n");
}

// Compatibility name for the hearing action rail and existing callers.
export const hearingCalendarICS = meetingCalendarICS;
