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

test("between hearings the refresh keeps the retained calendar and reads no document", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "bsa-between-hearings-"));
  try {
    const out = path.join(root, "bsa_calendar.json");
    const retained = `${JSON.stringify({ schema: "cityscroll.bsa_calendar_materialization.v1", rows: [{ event_date: "2026-12-14T10:00:00" }] })}\n`;
    writeFileSync(out, retained);
    const fetched = [];
    const outcome = await refreshBsaCalendar({
      out,
      assertReaderReady: async () => {},
      fetchResponse: async (url) => {
        fetched.push(url);
        return response(betweenHearings);
      },
      readPdf: async () => assert.fail("no agenda is published, so no document may be read"),
    });
    assert.deepEqual(outcome, { state: "awaiting_agenda", statement: STATEMENT });
    assert.deepEqual(fetched, [PAGE_URL]);
    assert.equal(readFileSync(out, "utf8"), retained);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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
