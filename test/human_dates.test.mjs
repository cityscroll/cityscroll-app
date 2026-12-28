import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { renderCivicTimeLedgerPanel } from "../site/civic_time_ledger.mjs";
import { renderComposedObjectDocument } from "../site/composed_object_documents.mjs";
import { buildConsultationCollection, buildConsultationDetail, renderConsultationCollectionDocument, renderConsultationDetailDocument } from "../site/consultation_documents.mjs";
import { renderExamDocument } from "../site/exam_document.mjs";
import { renderGuideArticle, renderGuideHome } from "../site/guide_view.mjs";
import { formatHumanDate, formatHumanDateRange, humanDateText } from "../site/human_date.mjs";
import { renderMeetingDocument } from "../site/meeting_document.mjs";
import { renderRegulatoryAgendaDocument } from "../site/regulatory_agenda_document.mjs";
import { buildUniversalSearchResultView, renderUniversalSearchResultHtml } from "../site/universal_search_relevance_ux.mjs";
import { refreshRetainedExamDates } from "../tools/build_exam_documents.mjs";
import { loadGuide } from "../tools/build_guide_documents.mjs";

const agenda = JSON.parse(readFileSync(new URL("../site/data/regulatory_agenda.json", import.meta.url), "utf8"));

/** What a resident reads: markup, attributes and embedded payloads removed. */
function visibleText(html) {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;|&#39;/g, "'")
    .replace(/\s+/g, " ");
}

function assertWordedDates(html) {
  const text = visibleText(html);
  assert.doesNotMatch(text, /\b\d{4}-\d{2}-\d{2}/);
  assert.doesNotMatch(text, /\b\d{2}\/\d{2}\/\d{4}\b/);
  assert.doesNotMatch(text, /Invalid Date|\b12:00 AM\b/);
  return text;
}

test("the day alone is the default, even when the stamp carries a clock", () => {
  assert.equal(formatHumanDate("2026-12-02"), "Dec 2, 2026");
  assert.equal(formatHumanDate("12/02/2026"), "Dec 2, 2026");
  assert.equal(formatHumanDate("2025-09-17T01:00:00"), "Sep 17, 2025");
  assert.equal(humanDateText("2026-12-02T10:00:00.000"), "Dec 2, 2026");
  assert.equal(formatHumanDateRange("2026-12-02T10:00:00", "2026-12-03T11:00:00"), "Dec 2, 2026 – Dec 3, 2026");
});

test("a caller can ask for the hour, and midnight still shows none", () => {
  const at = (value) => formatHumanDate(value, { time: true });
  assert.equal(at("2026-12-02T10:00:00.000"), "Dec 2, 2026, 10:00 AM");
  assert.equal(at("2026-12-02 13:05"), "Dec 2, 2026, 1:05 PM");
  assert.equal(at("2026-12-02T12:30:00"), "Dec 2, 2026, 12:30 PM");
  assert.equal(at("2026-12-02T00:00:00.000"), "Dec 2, 2026");
  assert.equal(at("2026-12-02"), "Dec 2, 2026");
});

test("date-only values keep their day and instants are read in New York", () => {
  assert.equal(formatHumanDate("2026-01-01"), "Jan 1, 2026");
  assert.equal(formatHumanDate("2026-01-01T00:00:00Z"), "Jan 1, 2026");
  assert.equal(formatHumanDate("2026-01-01T02:00:00Z"), "Dec 31, 2025");
  assert.equal(formatHumanDate("2026-01-01T02:00:00Z", { time: true }), "Dec 31, 2025, 9:00 PM");
  assert.equal(formatHumanDate("2026-07-01T14:00:00-04:00", { time: true }), "Jul 1, 2026, 2:00 PM");
  assert.match(formatHumanDate("2026-12-02", { lang: "es" }), /^2 dic\.? 2026$/);
  assert.match(formatHumanDate("2026-12-02", { lang: "zh-Hans" }), /2026年12月2日/);
  for (const lang of ["ar", "ur"]) assert.match(formatHumanDate("2026-12-02", { lang }), /2026/);
  assert.match(formatHumanDate("2026-12-02", { lang: "bn" }), /২০২৬/);
});

test("ranges, including across years", () => {
  assert.equal(formatHumanDateRange("2026-12-02", "2026-12-20"), "Dec 2, 2026 – Dec 20, 2026");
  assert.equal(formatHumanDateRange("2026-12-02", "2027-01-12"), "Dec 2, 2026 – Jan 12, 2027");
  assert.equal(formatHumanDateRange("2026-12-02", ""), "Dec 2, 2026");
});

test("values that cannot be read are never turned into a date", () => {
  for (const value of ["", null, undefined, "soon", "2026-13-01", "2026-02-30", "2026-12-02 and later", "2026-12-02T25:00"]) {
    assert.equal(formatHumanDate(value), "", String(value));
    assert.equal(humanDateText(value), String(value ?? ""));
  }
});

function searchRecord(overrides) {
  return {
    title: "Fictional record",
    canonical_href: "/exams/9999/",
    object_ref: "exam:9999",
    match_fields: [{ field: "title", matched_term: "fictional" }],
    ...overrides,
  };
}

test("search results word the dates this product composed", () => {
  const exam = searchRecord({
    object_type: "civil_service_exam",
    summary: "scheduled · 2026-12-02 · 2027-01-12",
    search_text: "Fictional record scheduled 2026-12-02 2027-01-12",
    match_fields: [{ field: "search_text", matched_term: "scheduled" }],
  });
  assert.match(assertWordedDates(renderUniversalSearchResultHtml(exam)), /Dec 2, 2026 – Jan 12, 2027/);

  const meeting = (stamp) => searchRecord({
    object_type: "meeting",
    canonical_href: "/meetings/fictional-meeting",
    object_ref: "meeting:fictional",
    summary: `Fictional agency ${stamp}`,
    match_fields: [{ field: "summary", matched_term: "agency" }],
    match_evidence: {
      field: "summary",
      matched_normalized_term: "agency",
      snippet: { text: `Fictional agency ${stamp}`, mark_start: 10, mark_end: 16 },
    },
  });
  const timed = renderUniversalSearchResultHtml(meeting("2026-11-23T10:00:00.000"));
  assert.match(assertWordedDates(timed), /Nov 23, 2026, 10:00 AM/);
  assert.match(timed, /<mark>agency<\/mark> Nov 23, 2026/);
  const midnight = assertWordedDates(renderUniversalSearchResultHtml(meeting("2026-11-23T00:00:00.000")));
  assert.match(midnight, /Fictional agency Nov 23, 2026(?!,)/);

  for (const [object_type, summary] of [
    ["community_board_decision", "Fictional board · 2026-11-23 · Community board decision"],
    ["consultation", "Fictional office · Citywide · deadline 2026-11-23"],
  ]) {
    const stamped = summary.replace("2026-11-23", "2026-11-23T10:00:00");
    assert.match(assertWordedDates(renderUniversalSearchResultHtml(searchRecord({ object_type, summary: stamped }))), /Nov 23, 2026(?!,)/);
  }
});

test("search results leave publisher text and titles as published", () => {
  const view = buildUniversalSearchResultView(searchRecord({
    object_type: "meeting",
    title: "Report dated 2026-01-05",
    summary: "Comments were due 2026-01-05 per the publisher 2026-11-23T10:00:00",
  }));
  assert.equal(view.title, "Report dated 2026-01-05");
  assert.equal(view.summary, "Comments were due 2026-01-05 per the publisher Nov 23, 2026, 10:00 AM");
  const notice = buildUniversalSearchResultView(searchRecord({ object_type: "procurement", summary: "Filed 2026-01-05" }));
  assert.equal(notice.summary, "Filed 2026-01-05");
});

test("a parcel record stamped 01:00 shows the day alone", () => {
  const bbl = "1000000001";
  const text = assertWordedDates(renderComposedObjectDocument({
    kind: "parcel",
    id: bbl,
    bbl,
    parcel_ref: `bbl:${bbl}`,
    subject_ref: `bbl:${bbl}`,
    path: `/parcels/${bbl}/`,
    sections: {
      property: { status: "observed", items: [{ id: "disposition", label: "Fictional disposition", date: "2025-09-17T01:00:00" }] },
    },
  }));
  assert.match(text, /Sep 17, 2025/);
  assert.doesNotMatch(text, /\d:\d\d [AP]M/);
});

test("parcel page", () => {
  const bbl = "1000000001";
  const item = (id, date) => ({ id, label: `Fictional ${id}`, date });
  const html = renderComposedObjectDocument({
    kind: "parcel",
    id: bbl,
    bbl,
    parcel_ref: `bbl:${bbl}`,
    subject_ref: `bbl:${bbl}`,
    path: `/parcels/${bbl}/`,
    sections: {
      property: { status: "observed", items: [item("disposition", "2026-12-02T10:00:00.000"), item("notice", "2026-12-03T00:00:00.000")] },
      cofo: { status: "observed", items: [item("certificate", "2025-09-17")] },
    },
  });
  const text = assertWordedDates(html);
  assert.match(text, /Dec 2, 2026(?!,)/);
  assert.match(text, /Dec 3, 2026(?!,)/);
  assert.match(text, /Sep 17, 2025/);
  assertWordedDates(renderCivicTimeLedgerPanel({
    path: `/parcels/${bbl}/`,
    asOfDay: "2026-01-02",
    summary: { now: { item_count: 2 }, as_of_counts: { item_count: 1 }, arrived_after: [{ id: "later", date: "2026-12-02" }] },
  }).replace(/<input[^>]*>/g, ""));
});

const exam = {
  exam_number: "9999",
  title: "Fictional Examiner",
  application_start: "2026-12-02",
  application_end: "2027-01-12",
  schedule_status: "scheduled",
};

test("exam record page", () => {
  const html = renderExamDocument(exam, {
    today: "2026-12-25",
    outcome: { kind: "list_joined", list_count: 3, established_date: "2027-06-01", published_on: "2027-06-02T00:00:00.000" },
    phaseView: { phases: [{ id: "application", matched: true, primary: { when: "2026-12-02", when_to: "2027-01-12" } }] },
  });
  const text = assertWordedDates(html);
  assert.match(text, /Filing Dec 2, 2026 – Jan 12, 2027 · 18 days left/);
  assert.match(text, /Published Jun 2, 2027\./);
});

test("retained exam pages are reworded without touching their payload", () => {
  const retained = '<span>Application window: 12/02/2026–01/12/2027</span><dd>12/02/2026–01/12/2027</dd><span>12/02/2026</span><p>Published 01/15/2027. Counts.</p><script>{"d":"12/02/2026"}</script>';
  const updated = refreshRetainedExamDates(retained);
  assertWordedDates(updated);
  assert.match(updated, /<dd>Dec 2, 2026 – Jan 12, 2027<\/dd>/);
  assert.match(updated, /\{"d":"12\/02\/2026"\}/);
  assert.equal(refreshRetainedExamDates(updated), updated);
});

test("guide last-reviewed lines", () => {
  const { home, articles } = loadGuide();
  const article = { ...articles[0], last_reviewed: "2026-12-22", bodyHtml: "" };
  for (const html of [
    renderGuideHome({ ...home, last_reviewed: "2026-12-22", sections: new Map() }, [article]),
    renderGuideArticle(article),
  ]) {
    assert.match(assertWordedDates(html), /Last reviewed Dec 22, 2026/);
  }
  assert.match(visibleText(renderGuideArticle(article, { locale: "es" })), /22 dic\.? 2026/);
});

test("meeting record page", () => {
  const html = renderMeetingDocument({
    meeting_id: "meeting:fictional:1",
    title: "Fictional Committee",
    source_system: "community_board",
    event_date: "2026-12-02T10:00:00.000",
    documents: [
      { label: "Agenda", role: "agenda", href: "https://example.org/agenda.pdf", date: "2026-11-30" },
      { label: "Minutes", role: "minutes", href: "https://example.org/minutes.pdf", date: "2026-12-09T00:00:00.000" },
    ],
  });
  assertWordedDates(html);
});

test("consultation and regulatory agenda pages", () => {
  assertWordedDates(renderConsultationCollectionDocument(buildConsultationCollection()));
  assertWordedDates(renderConsultationDetailDocument(buildConsultationDetail("dot-fast-buses-central-brooklyn")));
  const item = agenda.agenda_items[0];
  assertWordedDates(renderRegulatoryAgendaDocument({ ...item, source: { ...item.source, published_at: "2026-10-01T00:00:00.000" } }));
});
