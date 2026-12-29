#!/usr/bin/env node

/** Refresh the retained BSA daily-session calendar from the official agenda. */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parseBsaAgendaPages, parseBsaAnnouncedSessions } from "../site/bsa_calendar.mjs";
import { assertCalendarReaderReady, readCalendarPdf } from "./lib/pdf_calendar_text.mjs";

const ROOT = join(fileURLToPath(new URL("..", import.meta.url)));
const OUT = join(ROOT, "site/data/bsa_calendar.json");
const UPCOMING_URL = "https://www.nyc.gov/site/bsa/public-hearings/upcoming-hearing-info.page";

function uniqueRegistrationLinks(html) {
  return [...new Set(
    [...String(html).matchAll(/https?:\/\/[^\s"'<>]*(?:zoomgov\.com|zoom\.us)[^\s"'<>]*/gi)]
      .map((match) => match[0].replaceAll("&amp;", "&").replace(/[),.;]+$/, ""))
      .filter((url) => /(?:register|registration)/i.test(url)),
  )];
}

async function fetchResponse(url, accept) {
  const response = await fetch(url, {
    headers: { Accept: accept, "User-Agent": "CityScrollBsaCalendar/1.0 (+https://cityscroll.org)" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`BSA source returned HTTP ${response.status}: ${url}`);
  return response;
}

function plainText(html) {
  return String(html)
    .replace(/<[^>]+>/g, " ")
    .replaceAll("&nbsp;", " ")
    .replaceAll("&amp;", "&")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * What the upcoming-hearing page says about the next agenda.
 *
 * Between hearings the Board names the next hearing and says its agenda "will
 * be released" later, with no document to read. That is the publisher's normal
 * state for weeks at a time, not a failed read. Only those words in the agenda
 * section count: a page with neither an agenda nor that statement is an error,
 * as before.
 */
export function upcomingAgenda(pageHtml) {
  const html = String(pageHtml);
  const agendaMatch = html.match(/(?:https?:\/\/[^\s"'<>]+)?\/assets\/bsa\/downloads\/pdf\/lineup\/[^\s"'<>]+\.pdf/i);
  if (agendaMatch) {
    return { state: "published", agenda_url: new URL(agendaMatch[0].replaceAll("&amp;", "&"), UPCOMING_URL).href };
  }
  const section = html.match(/<h[1-6][^>]*>\s*Upcoming Agenda\s*<\/h[1-6]>([\s\S]*?)(?=<h[1-6][\s>]|$)/i);
  const statement = section ? plainText(section[1]) : "";
  if (/\bwill be released\b/i.test(statement)) return { state: "awaiting_agenda", statement };
  throw new Error("BSA upcoming-hearing page did not publish an agenda PDF");
}

async function refresh({ fetchPage = fetchResponse, readPdf = readCalendarPdf, assertReaderReady = assertCalendarReaderReady } = {}) {
  await assertReaderReady();
  const pageResponse = await fetchPage(UPCOMING_URL, "text/html");
  const pageHtml = await pageResponse.text();
  const upcoming = upcomingAgenda(pageHtml);
  if (upcoming.state !== "published") return upcoming;
  const agendaUrl = upcoming.agenda_url;
  const pdfResponse = await fetchPage(agendaUrl, "application/pdf");
  const reading = await readPdf(new Uint8Array(await pdfResponse.arrayBuffer()));
  const text = reading.text;
  if (!text.trim() && !reading.ocr_text.trim()) {
    throw new Error(
      "BSA agenda PDF produced no extractable text (the document was not read; the official agenda still governs)",
    );
  }
  const registrationLinks = uniqueRegistrationLinks(pageHtml);
  const pagesFrom = (body) => body.split("\f").map((pageText, index) => ({
    page: index + 1,
    text: pageText,
    remote_registration_url: registrationLinks[index] || null,
    source_url: agendaUrl,
  }));
  const layerSessions = text.trim() ? parseBsaAgendaPages({
    pages: pagesFrom(text),
    notice: { source_url: UPCOMING_URL, agenda_url: agendaUrl },
    publication_date: new Date().toISOString().slice(0, 10),
  }) : [];
  const scannedSessions = reading.ocr_text.trim() ? parseBsaAgendaPages({
    pages: pagesFrom(reading.ocr_text).map((page) => ({ ...page, page: reading.ocr_pages[0] || page.page })),
    notice: { source_url: UPCOMING_URL, agenda_url: agendaUrl },
    publication_date: new Date().toISOString().slice(0, 10),
  }).filter((session) => !layerSessions.some((existing) => existing.event_date === session.event_date))
    .map((session) => ({
      ...session,
      text_source: "ocr",
      ocr_pages: reading.ocr_pages,
      reminder_eligible: false,
      scan_reading: {
        text_source: "ocr",
        ocr_pages: reading.ocr_pages,
        source_url: agendaUrl,
        note: "This date was read from a scanned calendar. The official calendar governs.",
      },
    })) : [];
  const sessions = [...layerSessions, ...scannedSessions];
  if (!sessions.length) throw new Error("BSA agenda PDF contained no dated sessions");
  return {
    state: "published",
    calendar: {
      schema: "cityscroll.bsa_calendar_materialization.v1",
      generated_at: new Date().toISOString(),
      source: { system: "bsa_calendar", url: UPCOMING_URL, agenda_url: agendaUrl },
      rows: sessions.map((session, index) => ({
        ...session,
        remote_registration_url: session.remote_registration_url || registrationLinks[index] || null,
      })),
    },
  };
}

/**
 * The calendar between agendas: the hearings the Board has announced, without
 * their agendas, and the sessions already read from the last agenda. The page
 * was read and this is what it says, so the calendar carries the day of this
 * read. An announcement that names no dated hearing leaves the file as it was.
 */
function announcedCalendar(statement, retained, readAt) {
  const announced = parseBsaAnnouncedSessions({ statement, source_url: UPCOMING_URL });
  if (!announced.length) return null;
  const dates = new Set(announced.map((session) => session.event_date.slice(0, 10)));
  const kept = (retained?.rows || []).filter((row) => row.agenda_items?.length && !dates.has(String(row.event_date).slice(0, 10)));
  return {
    schema: "cityscroll.bsa_calendar_materialization.v1",
    generated_at: readAt,
    source: { system: "bsa_calendar", url: UPCOMING_URL, agenda_url: null, announcement: statement },
    rows: [...kept, ...announced],
  };
}

/**
 * Read the official page and write the calendar it publishes: the sessions of
 * the agenda it links, or the hearings it announces while the agenda is not out.
 */
export async function refreshBsaCalendar({ out = OUT, fetchResponse: fetchPage, readPdf, assertReaderReady, now = () => new Date() } = {}) {
  const outcome = await refresh({ fetchPage, readPdf, assertReaderReady });
  if (outcome.state !== "published") {
    const retained = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : null;
    const calendar = announcedCalendar(outcome.statement, retained, now().toISOString());
    if (!calendar) return { ...outcome, rows: 0 };
    writeFileSync(out, `${JSON.stringify(calendar, null, 2)}\n`);
    return { ...outcome, rows: calendar.rows.length };
  }
  writeFileSync(out, `${JSON.stringify(outcome.calendar, null, 2)}\n`);
  return { state: "published", agenda_url: outcome.calendar.source.agenda_url, rows: outcome.calendar.rows.length };
}

function checkArtifact() {
  if (!existsSync(OUT)) throw new Error(`missing ${OUT}`);
  const artifact = JSON.parse(readFileSync(OUT, "utf8"));
  if (artifact.schema !== "cityscroll.bsa_calendar_materialization.v1") throw new Error("BSA artifact schema is invalid");
  if (!Array.isArray(artifact.rows) || !artifact.rows.length) throw new Error("BSA artifact has no retained sessions");
  if (!artifact.rows.every((row) => row.event_date && row.source_url && Array.isArray(row.agenda_items))) {
    throw new Error("BSA artifact has an incomplete session row");
  }
  console.log(`BSA calendar artifact is current rows=${artifact.rows.length}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--check")) {
    checkArtifact();
  } else {
    const outcome = await refreshBsaCalendar();
    if (outcome.state === "published") {
      console.log(`wrote ${OUT}`);
    } else if (outcome.rows) {
      console.log(`BSA has not released its next agenda: "${outcome.statement}". Wrote the hearings it announces.`);
    } else {
      console.log(`BSA has not released its next agenda: "${outcome.statement}". It names no dated hearing, so the retained calendar is unchanged.`);
    }
  }
}
