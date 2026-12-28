import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

import { buildExamPhaseView } from "../site/exam_phase_spine.mjs";
import { buildExamProcessSpine } from "../site/exam_process_spine.mjs";
import { detectNodePageCruft, gateNodePageRender } from "../site/civic_document_chrome.mjs";
import {
  examDocumentPath,
  examSubjectRef,
  examWatchUrl,
  renderExamDocument,
} from "../site/exam_document.mjs";
import { edgeRequestKind } from "../site/pages_edge.mjs";
import { migrateLegacyUrl } from "../site/route_migration.mjs";
import { examDocumentOutputs, refreshRetainedExamNavigation } from "../tools/build_exam_documents.mjs";
import { buildTitleCodeFamilyIndex } from "../site/title_code_family.mjs";
import { compileSub } from "../worker/src/lib/compile.mjs";
import { sanitize } from "../worker/src/lib/filter.mjs";
import { describeFilter } from "../worker/src/lib/confirm_email.mjs";
import { formatSubjectRef, parseSubjectRef } from "../worker/src/lib/subject_registry.mjs";
import { calendarSubscriptionHrefForBrowseView } from "../site/calendar_subscription.mjs";
import { buildExamsBrowseView } from "../site/exams_surface.mjs";
import { examFacetValue } from "../site/exam_detail_facets.mjs";

const require = createRequire(import.meta.url);
const Staffing = require("../site/staffing.js");
// Frozen staffing-exams vintage shared with deadline_exam_cards openness cases.
const artifact = JSON.parse(readFileSync(new URL("./fixtures/exam-openness/staffing_exams.json", import.meta.url)));

test("exam browse exposes a people-scoped calendar subscription", () => {
  const view = buildExamsBrowseView(artifact, new URLSearchParams("agency=Parks%20and%20Recreation"), { limit: 4 });
  const href = calendarSubscriptionHrefForBrowseView(view);
  assert.ok(href);
  const url = new URL(href);
  assert.equal(url.searchParams.get("lens"), "people");
  assert.deepEqual(JSON.parse(url.searchParams.get("filter")), {
    agency: "Parks and Recreation",
    view: "guide",
  });
});

test("exam documents have typed identity, attached context, and static-first affordances", () => {
  // Rendered against an exam that is inside its filing window on the artifact's
  // own clock. Naming one exam and one calendar day would make this fail the
  // day that exam's window closes, which says nothing about the renderer.
  const today = artifact.open_window_as_of || artifact.generated_at;
  const exam = artifact.exams.find(
    (row) => Staffing.statusFor(row, today) === "open"
      && row.fee != null && row.salary_min && row.exam_format && row.qualifications,
  );
  assert.ok(exam, "an open exam with published amounts is available to render");
  const html = renderExamDocument(exam, {
    today,
    status: Staffing.statusFor(exam, today),
    feeSalary: Staffing.examFeeSalaryView(exam),
    outcome: Staffing.examOutcomeView(exam),
    phaseView: buildExamPhaseView(buildExamProcessSpine(exam)),
  });
  assert.match(html, /data-exam-document="1"/);
  assert.match(html, /data-node-document="1"/);
  assert.match(html, /class="node-document exam-document"/);
  assert.match(html, /class="node-hero exam-hero"/);
  assert.match(html, /class="[^"]*node-actions/);
  assert.match(html, new RegExp(`data-subject-ref="exam:${exam.exam_number}"`));
  assert.match(html, /Published by DCAS/);
  assert.match(html, /class="ui-constellation-link exam-publisher-link"/);
  assert.match(html, /class="ui-official-source-link [^"]*exam-primary-action/);
  assert.match(html, new RegExp(`data-exam-watch="${exam.exam_number}"`));
  assert.match(html, /Email me changes/);
  assert.doesNotMatch(html, /Watch this exam/);
  assert.match(html, /data-export-class="exam_prediction"/);
  assert.match(html, /How long until people are hired from this list\?/);
  assert.match(html, /data-exam-answer="1"/);
  assert.match(html, /data-staffing-list-benchmark="1"/);
  assert.match(html, /data-benchmark-subject="eligible-list-establishment"/);
  assert.match(html, /data-benchmark-cohort=/);
  assert.match(html, /data-benchmark-value=/);
  assert.doesNotMatch(html, /data-prediction-subject=/);
  assert.doesNotMatch(html, /data-prediction-value=/);
  assert.doesNotMatch(html, /Expect the eligible list about/);
  assert.doesNotMatch(html, /Past exams like this/);
  assert.doesNotMatch(html, /What may happen next/);
  assert.match(html, /How this is calculated/);
  assert.match(html, /data-exam-copy/);
  assert.match(html, /data-exam-print/);
  assert.match(html, /data-exam-export="json"/);
  assert.match(html, /data-exam-export="xlsx"/);
  assert.match(html, new RegExp(`data-subject-ref="exam:${exam.exam_number}"`));
  assert.match(html, new RegExp(`class="ui-filter-chip exam-facet-pivot" aria-pressed="true"[^>]*data-scope-edge="people:format:${examFacetValue(exam, "format", { today })}"`));
  assert.match(html, new RegExp(`data-scope-edge="people:salary:${examFacetValue(exam, "salary", { today })}"`));
  assert.match(html, new RegExp(`data-scope-edge="people:fee:${examFacetValue(exam, "fee", { today })}"`));
  assert.match(html, new RegExp(`data-scope-edge="people:experience:${examFacetValue(exam, "experience", { today })}"`));
  assert.match(html, /data-scope-edge="people:window:open"/);
  assert.doesNotMatch(html, new RegExp(`href="#exam/${exam.exam_number}`));
  // Reader surface: no absence disclaimers or internal pipeline keys.
  assert.deepEqual(detectNodePageCruft(html), []);
  assert.doesNotMatch(html, /Snapshot source keys/i);
  assert.doesNotMatch(html, /Subject reference:/i);
  assert.doesNotMatch(html, /Post-cycle aggregates are not yet shown/i);
  assert.doesNotMatch(html, /Not published|Sources and limits|unpublished values remain unlinked/i);
});

test("exam documents expose title-code family navigation as a labeled browse aid", () => {
  const exam = artifact.exams.find((row) => row.exam_number === "7311");
  const html = renderExamDocument(exam, {
    today: "2026-08-05",
    status: Staffing.statusFor(exam, "2026-08-05"),
    feeSalary: Staffing.examFeeSalaryView(exam),
    outcome: Staffing.examOutcomeView(exam),
    phaseView: buildExamPhaseView(buildExamProcessSpine(exam)),
    titleCodeFamilyMembers: buildTitleCodeFamilyIndex(artifact.exams)[exam.title_code],
  });
  assert.match(html, /data-title-code-family-surface="navigational"/);
  assert.match(html, /data-consequence-tier="navigational_exploratory"/);
  assert.match(html, /What other exams fill this job\?/);
  assert.match(html, /Publisher-issued title code.*70210.*civil-service job title these exams fill/);
  assert.doesNotMatch(html, /navigational aid|authoritative determination/i);
  assert.match(html, /class="ui-constellation-link exam-title-family-link"[^>]*href="\/exams\//);
  assert.match(html, /data-title-code-family-member="7312"/);
  assert.deepEqual(detectNodePageCruft(html), []);
});

test("exam public outcomes render only when aggregates exist", () => {
  const withOutcomes = artifact.exams.find((row) => Staffing.examOutcomeView(row).kind === "joined"
    || Staffing.examOutcomeView(row).kind === "list_joined");
  assert.ok(withOutcomes, "fixture needs at least one exam with joined outcomes");
  const joinedHtml = renderExamDocument(withOutcomes, {
    today: "2026-08-05",
    status: Staffing.statusFor(withOutcomes, "2026-08-05"),
    feeSalary: Staffing.examFeeSalaryView(withOutcomes),
    outcome: Staffing.examOutcomeView(withOutcomes),
    phaseView: buildExamPhaseView(buildExamProcessSpine(withOutcomes)),
  });
  assert.match(joinedHtml, /data-export-class="exam_outcomes"/);
  assert.match(joinedHtml, /individual scores and ranks are not public/i);
  assert.deepEqual(detectNodePageCruft(joinedHtml), []);

  const missing = artifact.exams.find((row) => Staffing.examOutcomeView(row).kind === "not_yet_ingested");
  assert.ok(missing);
  const missingHtml = renderExamDocument(missing, {
    today: "2026-08-05",
    status: Staffing.statusFor(missing, "2026-08-05"),
    feeSalary: Staffing.examFeeSalaryView(missing),
    outcome: Staffing.examOutcomeView(missing),
    phaseView: buildExamPhaseView(buildExamProcessSpine(missing)),
  });
  assert.doesNotMatch(missingHtml, /data-export-class="exam_outcomes"/);
  assert.doesNotMatch(missingHtml, /Post-cycle aggregates are not yet shown/i);
  assert.deepEqual(detectNodePageCruft(missingHtml), []);
});

test("exam facts and cohort links omit unpublished values", () => {
  const exam = { exam_number: "9998", title: "Example exam", eligibility: "open_competitive" };
  const html = renderExamDocument(exam, { today: "2026-08-05", feeSalary: {} });
  assert.doesNotMatch(html, /Application window<\/dt>|Application window:/);
  assert.doesNotMatch(html, /Application fee|Starting salary|data-facet-value="unknown"/);
  assert.doesNotMatch(html, /Not published|Sources and limits|unpublished values remain unlinked/i);
});

test("node-page render gate rejects reader-facing cruft", () => {
  assert.equal(gateNodePageRender("<main>Useful fact</main>"), "<main>Useful fact</main>");
  for (const phrase of ["Not published", "Sources and limits", "No data", "None in this materialization"]) {
    assert.throws(() => gateNodePageRender(`<main>${phrase}</main>`), /reader-facing cruft/i);
  }
  assert.throws(
    () => renderExamDocument({ exam_number: "9997", title: "No data" }),
    /reader-facing cruft/i,
    "the exam renderer must enforce the gate at its final HTML boundary",
  );
});

const OLD_RESEARCH_HEADINGS = [
  "Explore exam cohorts",
  "Explore this title-code family",
  "Eligible-list timing benchmark",
];

function styledButtonsBeforeFirstSection(html) {
  const head = html.slice(0, html.indexOf("<section"));
  return [...head.matchAll(/<(button|a)\b([^>]*)>/gi)].filter((match) => {
    const classes = (match[2].match(/class="([^"]*)"/) || [])[1] || "";
    return match[1].toLowerCase() === "button" || /\b(node-action|exam-action|exam-primary-action)\b/.test(classes);
  });
}

function assertExamReaderOrder(html, label) {
  const head = html.slice(0, html.indexOf("<section"));
  const buttons = styledButtonsBeforeFirstSection(html);
  assert.ok(buttons.length <= 2, `${label} has ${buttons.length} button-styled controls before the first section`);
  assert.doesNotMatch(html, /Watch this exam/, label);
  for (const heading of OLD_RESEARCH_HEADINGS) {
    assert.equal(html.includes(`>${heading}<`), false, `${label} still uses ${heading}`);
  }
  const buttonAt = head.search(/exam-primary-action|node-action|<button\b/);
  for (const field of ["Starting salary", "Application fee"]) {
    const amount = html.match(new RegExp(`<dt>${field}</dt><dd>([^<]+)`));
    if (!amount) continue;
    const at = head.indexOf(amount[1]);
    assert.ok(at >= 0 && (buttonAt < 0 || at < buttonAt), `${label} shows ${field} before the first button`);
  }
  if (/data-exam-status="(?:open|upcoming)"/.test(head)) {
    assert.match(head, /days left|closes today|opens today|opens in/, `${label} names the days left in the filing window`);
  }
  for (const answer of html.matchAll(/<p class="exam-answer"[^>]*>([^<]+)/g)) {
    assert.match(answer[1], /\d[\d,]*/, `${label} answer has a count`);
    assert.match(answer[1], /\b(?:19|20)\d{2}\b/, `${label} answer has a date`);
  }
}

test("an open exam leads with the filing window, salary and fee, then two buttons", () => {
  const today = "2026-12-23";
  const exam = artifact.exams.find((row) => row.exam_number === "7020");
  assert.ok(exam);
  const html = renderExamDocument(exam, {
    today,
    status: Staffing.statusFor(exam, today),
    feeSalary: Staffing.examFeeSalaryView(exam),
    outcome: Staffing.examOutcomeView(exam),
    phaseView: buildExamPhaseView(buildExamProcessSpine(exam)),
  });
  assertExamReaderOrder(html, "exam 7020");
  assert.equal(styledButtonsBeforeFirstSection(html).length, 2);
  assert.match(html, />Apply<span/);
  assert.match(html, />Email me changes</);
  assert.match(html, /exam-notice-link[^>]*>Read the notice/);
  assert.match(html, /Which other exams share this timing, format, pay, or fee\?/);
  assert.match(html, /Filing closed Dec 22, 2026/);
  assert.match(html, /About 8 months, across 308 exams since 2018\./);
});

test("committed exam document pages are reproducible and contain useful no-JavaScript HTML", () => {
  const outputs = examDocumentOutputs();
  assert.ok(outputs.length >= artifact.exams.length, "current and retained exam documents are checked");
  for (const exam of artifact.exams) assert.ok(outputs.some(([path]) => path.endsWith(`/exams/${exam.exam_number}/index.html`)));
  for (const [path, html] of outputs) {
    assert.ok(existsSync(path), path);
    assert.equal(readFileSync(path, "utf8"), html, `${path} is stale`);
    assert.match(html, /<main id="main"/);
    assert.match(html, /<h1>/);
    assert.match(html, /data-exam-document="1"/);
    assert.match(html, /rel="canonical"/);
    assertExamReaderOrder(html, path);
  }
});

test("exam URL grammar forwards legacy hashes and carries validated language", () => {
  assert.equal(examDocumentPath("7016"), "/exams/7016/");
  assert.equal(examSubjectRef("7016"), "exam:7016");
  assert.equal(migrateLegacyUrl("/#exam/7016").target, "/exams/7016/");
  assert.equal(migrateLegacyUrl("/?lang=es#exam/7016").target, "/exams/7016/?lang=es");
  assert.equal(migrateLegacyUrl("/#exam/70").migrated, false);
  assert.equal(edgeRequestKind("https://cityscroll.org/exams/7016/"), "exam");
  assert.match(examWatchUrl("7016"), /lens=people/);
  assert.match(examWatchUrl("7016"), /subject_refs_all/);
});

test("exact exam watches survive worker sanitization and compile to one exam", () => {
  const filter = sanitize("people", { view: "guide", examNumber: "7016", interestArea: "public-safety" });
  assert.deepEqual(filter, {
    keywords: [], lookupType: null, view: "guide", interestArea: "public-safety", interestLabel: null, examNumber: "7016",
    subject_refs_all: [],
  });
  assert.match(describeFilter("people", filter), /exact exam updates/);
  const compiled = compileSub({ lens: "people", filter }, "2026-08-05");
  const rows = compiled.transformRows({ exams: [
    { exam_number: "7016", application_end: "2026-09-01" },
    { exam_number: "6125", application_end: "2026-09-01" },
  ] });
  assert.deepEqual(rows.map((row) => row.exam_number), ["7016"]);
});

test("exam subject references are closed and typed", () => {
  assert.equal(formatSubjectRef("exam", "7016"), "exam:7016");
  assert.deepEqual(parseSubjectRef("exam:7016"), { kind: "exam", id: "7016", ref: "exam:7016" });
  assert.equal(parseSubjectRef("exam:70 16"), null);
});


test("retained exam navigation migrates without replacing historical facts", () => {
  const before = '<body><p>Retained cohort: 308 exams</p><a href="/about.html#staffing-list-establishment-formula">Method</a></body>';
  const after = refreshRetainedExamNavigation(before);
  assert.match(after, /Retained cohort: 308 exams/);
  assert.match(after, /flags-and-historical-patterns\/#eligible-list-timing/);
  assert.match(after, /src="\/guide_navigation.mjs"/);
  assert.equal(refreshRetainedExamNavigation(after), after);
});

test("cohort-only exam documents name the exam-type benchmark for unrelated open titles and promotions", () => {
  const openA = artifact.exams.find((row) => row.exam_number === "7016");
  const openB = artifact.exams.find((row) => row.exam_number === "7006");
  const promotion = artifact.exams.find((row) => row.list_establishment_forecast?.cohort === "promotion");
  assert.ok(openA && openB && promotion);
  const render = (exam) => renderExamDocument(exam, {
    today: "2026-08-05",
    status: Staffing.statusFor(exam, "2026-08-05"),
    feeSalary: Staffing.examFeeSalaryView(exam),
    outcome: Staffing.examOutcomeView(exam),
    phaseView: buildExamPhaseView(buildExamProcessSpine(exam)),
  });
  const htmlA = render(openA);
  const htmlB = render(openB);
  const htmlPromo = render(promotion);
  for (const html of [htmlA, htmlB]) {
    assert.match(html, /Open-competitive benchmark/);
    assert.match(html, new RegExp(`data-benchmark-n="${openA.list_establishment_forecast.n}"`));
    assert.match(html, new RegExp(`data-benchmark-since-year="${openA.list_establishment_forecast.since_year}"`));
    assert.match(html, new RegExp(`${openA.list_establishment_forecast.median_months} months`));
    assert.match(html, /data-benchmark-cohort="open_competitive"/);
    assert.doesNotMatch(html, /Past exams like this|Expect the eligible list about|What may happen next/);
    assert.doesNotMatch(html, /data-prediction-subject=|data-prediction-value=/);
    assert.doesNotMatch(html, /Statistical range|exam-prediction-window/);
  }
  assert.match(htmlPromo, /Promotion benchmark/);
  assert.match(htmlPromo, /data-benchmark-cohort="promotion"/);
  assert.match(htmlPromo, new RegExp(`data-benchmark-n="${promotion.list_establishment_forecast.n}"`));
  assert.match(htmlPromo, new RegExp(`${promotion.list_establishment_forecast.median_months} months`));
  assert.doesNotMatch(htmlPromo, new RegExp(`data-benchmark-n="${openA.list_establishment_forecast.n}"`));
});

test("qualified per-exam prediction keeps forecast copy and prediction attributes", () => {
  const base = artifact.exams.find((row) => row.list_establishment_forecast?.cohort === "open_competitive");
  assert.ok(base);
  const exam = {
    ...base,
    list_establishment_forecast: {
      ...base.list_establishment_forecast,
      public_projection: "per_matter_projection",
      prediction: {
        predicted_window: { p10: "2026-09-01", p50: "2026-11-15", p90: "2027-02-01" },
      },
    },
  };
  const html = renderExamDocument(exam, {
    today: "2026-08-05",
    status: Staffing.statusFor(exam, "2026-08-05"),
    feeSalary: Staffing.examFeeSalaryView(exam),
    outcome: Staffing.examOutcomeView(exam),
    phaseView: buildExamPhaseView(buildExamProcessSpine(exam)),
  });
  assert.match(html, /What may happen next/);
  assert.match(html, /Expect the eligible list about/);
  assert.match(html, /data-prediction-subject="eligible-list-establishment"/);
  assert.match(html, /data-prediction-value=/);
  assert.match(html, /Statistical range/);
  assert.doesNotMatch(html, /data-staffing-list-benchmark=/);
  assert.doesNotMatch(html, /Eligible-list timing benchmark/);
});

test("retained cohort-only timing copy is rewritten to the benchmark claim", () => {
  const before = [
    '<body><div>Eligibility</dt><dd>Open competitive</dd>',
    '<section class="node-section exam-section" aria-labelledby="exam-prediction-heading" data-export-class="exam_prediction">',
    '<h2 id="exam-prediction-heading">What may happen next</h2>',
    '<p class="exam-prediction-claim" data-prediction-subject="eligible-list-establishment" data-prediction-value="8-months">Expect the eligible list about <strong>8 months after applications close.</strong></p>',
    '<p class="exam-muted">Historical cohort: 303 past exams since 2018. <a href="/guide/understand/flags-and-historical-patterns/#eligible-list-timing">How this range is calculated</a>.</p>',
    "</section></body>",
  ].join("");
  const after = refreshRetainedExamNavigation(before);
  assert.match(after, /How long until people are hired from this list\?/);
  assert.match(after, /data-exam-answer="1"/);
  assert.match(after, /About 8 months, across 303 exams since 2018\./);
  assert.match(after, /Open-competitive benchmark/);
  assert.match(after, /data-benchmark-n="303"/);
  assert.match(after, /data-benchmark-since-year="2018"/);
  assert.match(after, /data-benchmark-value="8-months"/);
  assert.doesNotMatch(after, /Expect the eligible list about|What may happen next|data-prediction-subject=/);
  assert.equal(refreshRetainedExamNavigation(after), after);
});
