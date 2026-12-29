import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { refreshBsaCalendar, upcomingAgenda } from "../tools/build_bsa_calendar.mjs";

// The official page as served on 2026-12-26, between the December and January
// hearings: it names the next hearing and says its agenda is not out yet. The
// fixture is the page's content column, byte for byte, from its opening
// element to the heading after the annual calendar link. The site's shared
// header, footer and scripts are left out. The whole page as served had
// SHA-256 19c83d1b4a5f06eeb0de8084db486a821861ea6fc069120a0d55d933fa947929.
const PAGE_URL = "https://www.nyc.gov/site/bsa/public-hearings/upcoming-hearing-info.page";
const PAGE_SHA256 = "75c913c016668cda3992b64efd886346f666ab7ef9ccc19accd6207153eb65c2";
const pageBytes = readFileSync(new URL("./fixtures/bsa/upcoming-hearing-info-2026-12-26.html", import.meta.url));
const betweenHearings = pageBytes.toString("utf8");
const STATEMENT = "Monday, January 11, 2027 & Tuesday January 12, 2027, Public Hearing Agenda begins at 10:00 a.m. "
  + "(will be released the week prior to the hearing)";
const AGENDA_PATH = "/assets/bsa/downloads/pdf/lineup/december_14_15_2026_public_hearing.pdf";
// The same page with the agenda out: the section links the lineup PDF.
const published = betweenHearings.replace(
  /<h3>Upcoming Agenda<\/h3>\s*<p>[\s\S]*?<\/p>/,
  `<h3>Upcoming Agenda</h3>\n<p><a href="${AGENDA_PATH}">December 14 &amp; 15, 2026 Public Hearing Agenda</a></p>`,
);

function response(body) {
  return { ok: true, text: async () => body, arrayBuffer: async () => new TextEncoder().encode(body).buffer };
}

test("the pinned excerpt is the one cut from the page the publisher served", () => {
  assert.equal(createHash("sha256").update(pageBytes).digest("hex"), PAGE_SHA256);
  assert.notEqual(published, betweenHearings);
});

test("a page that says the next agenda is not out yet is read as waiting, with the publisher's words", () => {
  assert.deepEqual(upcomingAgenda(betweenHearings), { state: "awaiting_agenda", statement: STATEMENT });
});

test("a page that links the agenda is read as published, at the publisher's address", () => {
  assert.deepEqual(upcomingAgenda(published), { state: "published", agenda_url: `https://www.nyc.gov${AGENDA_PATH}` });
});

test("a page with neither an agenda nor a statement that one is coming is still an error", () => {
  const silent = betweenHearings.replace(/<h3>Upcoming Agenda<\/h3>\s*<p>[\s\S]*?<\/p>/, "<h3>Upcoming Agenda</h3>\n<p></p>");
  assert.throws(() => upcomingAgenda(silent), /did not publish an agenda PDF/);
  // The words elsewhere on the page do not stand in for the agenda section.
  const elsewhere = silent.replace("<h2>Participate</h2>", "<h2>Participate</h2><p>Decisions will be released later.</p>");
  assert.throws(() => upcomingAgenda(elsewhere), /did not publish an agenda PDF/);
  assert.throws(() => upcomingAgenda("<html><body>Service unavailable</body></html>"), /did not publish an agenda PDF/);
});

const READ_AT = "2026-12-29T12:00:00.000Z";
const lastAgenda = {
  schema: "cityscroll.bsa_calendar_materialization.v1",
  generated_at: "2026-12-16T06:27:52.000Z",
  rows: [{ meeting_id: "meeting:bsa_calendar:bsa-2026-12-14", event_date: "2026-12-14T10:00:00", agenda_items: [{ case_id: "2026-1-BZ" }] }],
};

async function refreshBetweenHearings(page, retained, times = 1) {
  const root = mkdtempSync(path.join(tmpdir(), "bsa-between-hearings-"));
  try {
    const out = path.join(root, "bsa_calendar.json");
    writeFileSync(out, `${JSON.stringify(retained)}\n`);
    const fetched = [];
    let outcome;
    for (let i = 0; i < times; i += 1) {
      outcome = await refreshBsaCalendar({
        out,
        now: () => new Date(READ_AT),
        assertReaderReady: async () => {},
        fetchResponse: async (url) => { fetched.push(url); return response(page); },
        readPdf: async () => assert.fail("no agenda is published, so no document may be read"),
      });
    }
    return { outcome, fetched, written: JSON.parse(readFileSync(out, "utf8")) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("between hearings the calendar lists the hearings the page announces and is dated by this read", async () => {
  const { outcome, fetched, written } = await refreshBetweenHearings(betweenHearings, lastAgenda);
  assert.deepEqual(outcome, { state: "awaiting_agenda", statement: STATEMENT, rows: 3 });
  assert.deepEqual(fetched, [PAGE_URL]);
  assert.equal(written.generated_at, READ_AT);
  assert.deepEqual(written.rows.map((row) => row.event_date), ["2026-12-14T10:00:00", "2027-01-11T10:00:00", "2027-01-12T10:00:00"]);
  assert.deepEqual(written.rows[0], lastAgenda.rows[0]);
});

test("an announced hearing claims nothing the announcement leaves out", async () => {
  const { written } = await refreshBetweenHearings(betweenHearings, lastAgenda);
  assert.equal(written.rows.length, 3);
  for (const row of written.rows.slice(1)) {
    assert.deepEqual(row.agenda_items, []);
    assert.equal(row.agenda_url, null);
    assert.equal(row.publication_date, null);
    assert.equal(row.source_url, PAGE_URL);
    assert.doesNotMatch(JSON.stringify(row), /Reade Street|Spector/);
  }
});

test("reading the same announcement again does not list a hearing twice", async () => {
  const { written } = await refreshBetweenHearings(betweenHearings, lastAgenda, 2);
  assert.equal(written.rows.length, 3);
});

test("an announcement with no dated hearing leaves the calendar and its date alone", async () => {
  const undated = betweenHearings.replace(/(<h3>Upcoming Agenda<\/h3>\s*)<p>[\s\S]*?<\/p>/, "$1<p>The next Public Hearing Agenda will be released the week prior to the hearing</p>");
  assert.notEqual(undated, betweenHearings);
  const { outcome, written } = await refreshBetweenHearings(undated, lastAgenda);
  assert.equal(outcome.state, "awaiting_agenda");
  assert.equal(outcome.rows, 0);
  assert.deepEqual(written, lastAgenda);
});

test("a published agenda is still fetched, read and written", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "bsa-published-"));
  try {
    const out = path.join(root, "bsa_calendar.json");
    const layout = readFileSync(new URL("./fixtures/bsa/september-14-15-2026-layout.txt", import.meta.url), "utf8");
    const fetched = [];
    const outcome = await refreshBsaCalendar({
      out,
      assertReaderReady: async () => {},
      fetchResponse: async (url) => {
        fetched.push(url);
        return response(url === PAGE_URL ? published : "%PDF-1.4");
      },
      readPdf: async () => ({ text: layout, ocr_text: "", ocr_pages: [] }),
    });
    assert.equal(outcome.state, "published");
    assert.deepEqual(fetched, [PAGE_URL, `https://www.nyc.gov${AGENDA_PATH}`]);
    const written = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(written.schema, "cityscroll.bsa_calendar_materialization.v1");
    assert.equal(written.source.agenda_url, `https://www.nyc.gov${AGENDA_PATH}`);
    assert.deepEqual(written.rows.map((row) => row.event_date), ["2026-09-14T10:00:00", "2026-09-15T10:00:00"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a broken page fails the refresh and leaves the retained calendar alone", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "bsa-broken-"));
  try {
    const out = path.join(root, "bsa_calendar.json");
    writeFileSync(out, "retained\n");
    await assert.rejects(refreshBsaCalendar({
      out,
      assertReaderReady: async () => {},
      fetchResponse: async () => response("<html><body>Service unavailable</body></html>"),
      readPdf: async () => assert.fail("no document may be read"),
    }), /did not publish an agenda PDF/);
    assert.equal(readFileSync(out, "utf8"), "retained\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
