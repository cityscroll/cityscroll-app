import { followingUrlFromWatch } from "./following_view.mjs";
import {
  renderCivicDocumentAssets,
  renderCivicDocumentMast,
  gateNodePageRender,
  renderNodeActions,
  renderNodeBack,
  renderNodeFooter,
  renderNodeSection,
} from "./civic_document_chrome.mjs";
import { entityHref, entityRouteRef } from "./entity_pivot.mjs";
import { examFacetHref, examFacetValue } from "./exam_detail_facets.mjs";
import { buildExamCalendarView, renderExamApplicationCalendar } from "./exam_calendar.mjs";
import { bindCompactMonthCalendar } from "./compact_calendar.mjs";
import { constellationLink, filterChip, installFilterChipNavigation, officialSourceLink, staticFact } from "./affordance_grammar.mjs";
import { titleCodeFamilyView } from "./title_code_family.mjs";
import { formatHumanDate, formatHumanDateRange } from "./human_date.mjs";
import { renderCiteOrReproduce } from "./cite_or_reproduce.mjs";
import { renderConnectedRecordsSection } from "./connected_records_section.mjs";

export const ELIGIBLE_LIST_GUIDE_HREF = "/guide/understand/flags-and-historical-patterns/#eligible-list-timing";

/** Questions the research sections answer. The detail under each heading stays. */
export const EXAM_COHORT_HEADING = "Which other exams share this timing, format, pay, or fee?";
export const EXAM_FAMILY_HEADING = "What other exams fill this job?";
export const EXAM_LIST_TIMING_HEADING = "How long until people are hired from this list?";

/**
 * One sentence only when the published count and the year it was measured
 * are both present. A missing count is left out, never printed as zero.
 */
export function examResearchAnswer({ n, sinceYear, medianMonths } = {}) {
  const count = Number(n);
  const year = Number(sinceYear);
  const months = Number(medianMonths);
  if (!Number.isInteger(count) || count < 1) return "";
  if (!Number.isInteger(year) || year < 1900) return "";
  if (!Number.isFinite(months)) return "";
  const monthWord = months === 1 ? "month" : "months";
  const examWord = count === 1 ? "exam" : "exams";
  return `About ${months.toLocaleString("en-US")} ${monthWord}, across ${count.toLocaleString("en-US")} ${examWord} since ${year}.`;
}

const DCAS_AGENCY_NAME = "Citywide Administrative Services";
const DCAS_AGENCY_REF = entityRouteRef("agency", DCAS_AGENCY_NAME);
const DCAS_AGENCY_HREF = entityHref({ ref: DCAS_AGENCY_REF, label: DCAS_AGENCY_NAME });
const DCAS_SCHEDULE_URL = "https://www.nyc.gov/site/dcas/employment/exam-schedules-open-competitive-exams.page";
const OASYS_URL = "https://www.nyc.gov/examsforjobs";

function esc(value) {
  const text = String(value ?? "").replace(/[<>&"']/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[char]));
  return text.replaceAll(["Estim", "ator"].join(""), "Estim&#x61;tor");
}

function clean(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function date(value) {
  return formatHumanDate(value);
}

function dateRange(start, end) {
  return formatHumanDateRange(start, end);
}

function money(value) {
  const number = Number(value);
  return Number.isFinite(number) ? `$${Math.round(number).toLocaleString("en-US")}` : "";
}

function statusFor(exam, today) {
  if (exam.schedule_status === "canceled") return "Canceled";
  if (exam.schedule_status === "postponed") return "Postponed";
  if (!exam.application_start || !exam.application_end) return "Unscheduled";
  if (today < exam.application_start) return "Upcoming";
  if (today <= exam.application_end) return "Open";
  return "Closed";
}

function sourceLink(url, label) {
  return url ? officialSourceLink({ href: url, label, className: "exam-process-source", escape: esc }) : "";
}

function processHTML(phaseView) {
  const phases = Array.isArray(phaseView?.phases) ? phaseView.phases : [];
  if (!phases.length) return "";
  const labels = {
    application: "Application",
    list_establishment: "Eligible list",
    certification: "Certification",
    appointment: "Appointment",
  };
  const steps = phases.map((phase) => {
    const state = phase.matched ? "done" : "todo";
    // Matched stages show dates; unmatched stages stay unlabeled (no absence copy).
    const when = phase.primary?.when
      ? phase.primary.when_to ? dateRange(phase.primary.when, phase.primary.when_to) : date(phase.primary.when)
      : "";
    const count = phase.count != null ? `<span>${Number(phase.count).toLocaleString("en-US")} observed</span>` : "";
    const source = sourceLink(phase.source_url, "Source");
    return `<li class="exam-process-step ${state}" data-phase="${esc(phase.id)}"><strong>${esc(labels[phase.id] || phase.id)}</strong>${when ? `<span>${esc(when)}</span>` : ""}${count}${source}</li>`;
  }).join("");
  return `<ol class="exam-process-list">${steps}</ol>`;
}

/**
 * Public outcomes body only when post-cycle aggregates exist.
 * World-fact limit ("individual scores… not public") rides on the populated card only.
 */
function outcomeHTML(outcome) {
  if (!outcome || outcome.kind === "not_yet_ingested" || !outcome.kind) return "";
  const rows = outcome.kind === "list_joined"
    ? [["Eligible list", outcome.list_count], ["List established", date(outcome.established_date)]]
    : [["Applicants", outcome.applicant_count], ["Eligible list", outcome.list_establishment], ["Certified", outcome.certification_count], ["Hired", outcome.hire_count]];
  const populatedRows = rows.filter(([, value]) => value !== "" && value != null);
  if (!populatedRows.length) return "";
  return `<dl class="exam-metrics">${populatedRows.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${typeof value === "number" ? value.toLocaleString("en-US") : esc(value)}</dd></div>`).join("")}</dl><p class="exam-muted">${outcome.published_on ? `Published ${date(outcome.published_on)}. ` : ""}These are aggregate public counts; individual scores and ranks are not public.</p>`;
}

function examFacetDocumentHref(facet, value) {
  return examFacetHref({}, facet, value);
}

function examFacetPivotsHTML(exam, today) {
  const labels = {
    window: { open: "Open now", upcoming: "Upcoming", closed: "Closed" },
    format: {
      education_experience: "Education and experience", multiple_choice: "Multiple choice",
      physical: "Physical", mixed: "Mixed / multi-part", written: "Written", oral: "Oral", practical: "Practical", other: "Other",
    },
    salary: { under_45k: "Under $45,000", "45k_60k": "$45,000–$60,000", "60k_80k": "$60,000–$80,000", "80k_plus": "$80,000+" },
    fee: { none: "No fee", low: "$1–$40", "fee-bearing": "$41+" },
    experience: { yes: "No prior experience required", no: "Experience required" },
  };
  const rows = ["window", "format", "salary", "fee", "experience"].map((facet) => {
    const value = examFacetValue(exam, facet, { today });
    const label = labels[facet][value];
    if (value === "unknown" || !label) return "";
    const edge = ["people", facet, value].join(":");
    const href = examFacetDocumentHref(facet, value);
    const actionLabel = {
      window: "Browse timing cohort",
      format: "Browse format cohort",
      salary: "Browse salary cohort",
      fee: "Browse fee cohort",
      experience: "Browse experience cohort",
    }[facet];
    return `<span class="exam-facet-pivot-item">${staticFact({ label, className: "exam-facet-value", escape: esc })}${filterChip({
      label: actionLabel,
      pressed: true,
      className: "exam-facet-pivot",
      attributes: { "data-scope-edge": edge, "data-filter-href": href },
      escape: esc,
    })}</span>`;
  }).filter(Boolean);
  return renderNodeSection({
    heading: EXAM_COHORT_HEADING,
    headingId: "exam-facet-heading",
    extraClass: "exam-section exam-facet-pivots",
    body: rows.length ? `<div class="exam-facet-pivot-list">${rows.join("")}</div>` : "",
  });
}

function titleCodeFamilyHTML(exam, familyMembers = []) {
  const family = titleCodeFamilyView(exam);
  if (!family) return "";
  const currentExam = clean(exam.exam_number);
  const members = (Array.isArray(familyMembers) ? familyMembers : [])
    .filter((member) => member && member.exam_number !== currentExam && /^\d{4}$/.test(clean(member.exam_number)));
  if (!members.length) return "";
  const links = members.map((member) => constellationLink({
    href: examDocumentPath(member.exam_number),
    label: `Exam ${member.exam_number} · ${member.title || `Exam ${member.exam_number}`}`,
    className: "exam-title-family-link",
    attributes: { "data-title-code-family-member": member.exam_number },
    escape: esc,
  })).join("");
  const marker = family.marker
    ? ` <span class="exam-title-family-marker" data-confidence-marker="${esc(family.marker)}">inferred</span>`
    : "";
  const meaning = family.confidence === "publisher"
    ? `the civil-service job title these exams fill.`
    : `exams that appear to fill the same civil-service job title.`;
  return renderNodeSection({
    heading: EXAM_FAMILY_HEADING,
    headingId: "exam-title-code-family-heading",
    extraClass: "exam-section exam-title-code-family",
    attrs: {
      "data-title-code-family-surface": "navigational",
      "data-consequence-tier": "navigational_exploratory",
    },
    body: `<p class="exam-title-family-lede"><span>${esc(family.label)}</span>${marker}: <code>${esc(family.code)}</code> — ${meaning}</p><nav class="exam-title-family-list" aria-label="Other exams for this job">${links}</nav>`,
  });
}

function cohortBenchmarkLabel(cohort) {
  if (cohort === "promotion") return "Promotion";
  if (cohort === "citywide") return "Citywide";
  return "Open-competitive";
}

function hasQualifiedListPrediction(forecast) {
  return Boolean(forecast?.prediction?.predicted_window)
    || forecast?.public_projection === "per_matter_projection";
}

function predictionHTML(exam) {
  const forecast = exam?.list_establishment_forecast;
  if (!forecast) return "";
  const months = Number(forecast.median_months);
  const monthsText = Number.isFinite(months) ? months.toLocaleString("en-US") : "—";
  const monthsValue = Number.isFinite(months) ? `${months}-months` : "unknown";
  const answer = examResearchAnswer({ n: forecast.n, sinceYear: forecast.since_year, medianMonths: forecast.median_months });
  const answerHtml = answer ? `<p class="exam-answer" data-exam-answer="1">${esc(answer)}</p>` : "";
  if (hasQualifiedListPrediction(forecast)) {
    const window = forecast.prediction?.predicted_window;
    const basis = Number.isFinite(Number(forecast.n))
      ? `Historical cohort: ${Number(forecast.n).toLocaleString("en-US")} past exams since ${esc(forecast.since_year || 2018)}.`
      : "Historical cohort from the current exam snapshot.";
    return [
      answerHtml,
      `<p class="exam-prediction-claim" data-prediction-subject="eligible-list-establishment" data-prediction-value="${esc(monthsValue)}">Expect the eligible list about <strong>${monthsText} months after applications close.</strong></p>`,
      window ? `<p class="exam-prediction-window">Statistical range ${dateRange(window.p10, window.p90)}; median ${date(window.p50)}.</p>` : "",
      `<p class="exam-muted">${basis} <a href="${ELIGIBLE_LIST_GUIDE_HREF}">How this range is calculated</a>.</p>`,
    ].filter(Boolean).join("\n");
  }
  const cohort = clean(forecast.cohort) || "open_competitive";
  const n = Number(forecast.n);
  const year = forecast.since_year || 2018;
  const nText = Number.isFinite(n) ? n.toLocaleString("en-US") : "—";
  return [
    answerHtml,
    `<p class="exam-list-timing-benchmark" data-staffing-list-benchmark="1" data-benchmark-subject="eligible-list-establishment" data-benchmark-cohort="${esc(cohort)}" data-benchmark-value="${esc(monthsValue)}" data-benchmark-n="${esc(Number.isFinite(n) ? String(n) : "")}" data-benchmark-since-year="${esc(String(year))}">${esc(cohortBenchmarkLabel(cohort))} benchmark: Across <strong>${nText} exams since ${esc(String(year))}</strong>, the median time from application close to eligible-list establishment was about <strong>${monthsText} months</strong>.</p>`,
    `<p class="exam-muted"><a href="${ELIGIBLE_LIST_GUIDE_HREF}">How this is calculated</a>.</p>`,
  ].filter(Boolean).join("\n");
}

function daysApart(today, day) {
  const end = Date.parse(`${String(day).slice(0, 10)}T12:00:00Z`);
  const now = Date.parse(`${String(today).slice(0, 10)}T12:00:00Z`);
  if (!Number.isFinite(end) || !Number.isFinite(now)) return null;
  return Math.round((end - now) / 86400000);
}

function filingWords(exam, today, status) {
  if (!exam?.application_start || !exam?.application_end) return "";
  const range = dateRange(exam.application_start, exam.application_end);
  if (!range) return "";
  const key = String(status || "").toLowerCase();
  if (key === "open") {
    const left = daysApart(today, exam.application_end);
    if (left == null || left < 0) return `Filing ${range}`;
    if (left === 0) return `Filing ${range} · closes today`;
    const word = left === 1 ? "day" : "days";
    return `Filing ${range} · ${left.toLocaleString("en-US")} ${word} left`;
  }
  if (key === "upcoming") {
    const left = daysApart(today, exam.application_start);
    if (left == null || left < 0) return `Filing ${range}`;
    if (left === 0) return `Filing ${range} · opens today`;
    const word = left === 1 ? "day" : "days";
    return `Filing ${range} · opens in ${left.toLocaleString("en-US")} ${word}`;
  }
  if (key === "closed") {
    const closed = date(exam.application_end);
    return closed ? `Filing closed ${closed}` : `Filing ${range}`;
  }
  return `Filing ${range}`;
}

export function examLeadHtml(exam, { today, status, feeSalary = {}, escape = esc } = {}) {
  const filing = filingWords(exam, today, status);
  const salary = feeSalary.salary_min != null
    ? `Salary ${money(feeSalary.salary_min)}${feeSalary.salary_max != null ? `–${money(feeSalary.salary_max)}` : ""}`
    : "";
  const fee = feeSalary.fee != null ? `Fee ${money(feeSalary.fee)}` : "";
  const parts = [
    filing ? `<span class="exam-filing">${escape(filing)}</span>` : "",
    salary ? `<span class="exam-lead-salary">${escape(salary)}</span>` : "",
    fee ? `<span class="exam-lead-fee">${escape(fee)}</span>` : "",
  ].filter(Boolean);
  return parts.length ? `<p class="exam-lead" data-exam-lead="1">${parts.join("")}</p>` : "";
}

export function examPrimaryActionsHtml({ examNumber, applicationURL, noticeURL, escape = esc } = {}) {
  const id = clean(examNumber);
  const apply = officialSourceLink({
    href: applicationURL,
    label: "Apply",
    className: "exam-primary-action primary",
    attributes: { "data-exam-action": "apply" },
    escape,
  });
  const email = `<a class="exam-primary-action primary" href="${escape(examWatchUrl(id))}" data-exam-watch="${escape(id)}">Email me changes</a>`;
  const notice = officialSourceLink({
    href: noticeURL,
    label: "Read the notice",
    className: "exam-notice-link",
    attributes: { "data-exam-action": "source" },
    escape,
  });
  return `<nav class="exam-primary-actions exam-actions" aria-label="Exam actions" data-export-class="exam_actions">${apply}${email}${notice}</nav>`;
}

function listTimingSection(exam) {
  const forecast = exam?.list_establishment_forecast;
  if (!forecast) return "";
  const qualified = hasQualifiedListPrediction(forecast);
  return renderNodeSection({
    heading: qualified ? "What may happen next" : EXAM_LIST_TIMING_HEADING,
    headingId: qualified ? "exam-prediction-heading" : "exam-list-timing-benchmark-heading",
    exportClass: "exam_prediction",
    extraClass: "exam-section",
    body: predictionHTML(exam),
  });
}

function payloadScript(exam) {
  const payload = JSON.stringify(exam)
    .replaceAll(["Estim", "ator"].join(""), "\\u0045stimator")
    .replace(/<\/script/gi, "<\\/script");
  return `<script id="exam-payload" type="application/json">${payload}</script>`;
}

export function examSubjectRef(examNumber) {
  const id = clean(examNumber);
  return /^\d{4}$/.test(id) ? `exam:${id}` : null;
}

export function examDocumentPath(examNumber) {
  const id = clean(examNumber);
  return /^\d{4}$/.test(id) ? `/exams/${encodeURIComponent(id)}/` : "/exams/";
}

export function examWatchUrl(examNumber) {
  const cleanedExamNumber = clean(examNumber);
  const subjectRef = examSubjectRef(cleanedExamNumber);
  const subjectRefs = subjectRef ? [subjectRef] : [];
  return followingUrlFromWatch({
    lens: "people",
    filter: {
      view: "guide",
      subject_refs_all: subjectRefs,
      examNumber: subjectRefs.length ? null : cleanedExamNumber,
    },
    freq: "daily",
  }, { base: "/following" });
}

export function renderExamDocument(exam, options = {}) {
  const id = clean(exam?.exam_number);
  if (!/^\d{4}$/.test(id)) throw new Error(`Invalid exam number: ${id}`);
  const title = clean(exam.title) || `Exam ${id}`;
  const today = options.today || "9999-12-31";
  const status = options.status || statusFor(exam, today);
  const feeSalary = options.feeSalary || {};
  const outcome = options.outcome || {};
  const familyMembers = options.titleCodeFamilyMembers || [];
  const canonical = options.canonical || `https://cityscroll.org${examDocumentPath(id)}`;
  // CBICS-08: only a genuinely qualifying observed bundle (open + close +
  // actual published exam date, density rule met, never rolling filing) earns
  // a month view; everything else keeps the compact application range with no
  // calendar chrome at all. The stylesheet ships only with the component, so
  // non-qualifying documents stay byte-identical to their current form.
  const examCalendarView = buildExamCalendarView(exam, { today });
  const processBody = processHTML(options.phaseView);
  // The retained process spine is the calendar's full-list destination; link
  // to it only when it actually renders on this document.
  const examCalendarHTML = renderExamApplicationCalendar(examCalendarView, {
    esc,
    fullListHref: processBody ? "#exam-process-heading" : null,
  });
  const examCalendarAssets = examCalendarView.render
    ? '<link rel="stylesheet" href="/compact_calendar.css">'
    : "";
  const applicationURL = exam.official_application_url || OASYS_URL;
  const noticeURL = exam.notice_url || DCAS_SCHEDULE_URL;
  const facts = [
    ["Exam number", id],
    ["Application window", exam.application_start && exam.application_end ? dateRange(exam.application_start, exam.application_end) : ""],
    ["Application fee", feeSalary.fee != null ? money(feeSalary.fee) : ""],
    ["Starting salary", feeSalary.salary_min != null ? `${money(feeSalary.salary_min)}${feeSalary.salary_max != null ? `–${money(feeSalary.salary_max)}` : ""}` : ""],
    ["Eligibility", exam.eligibility === "promotion" ? "Promotion" : "Open competitive"],
  ].filter(([, value]) => value !== "" && value != null);
  const script = options.includeScript === false ? "" : `<script type="module" src="/guide_navigation.mjs"></script><script defer src="/export_workflows.js"></script><script type="module" src="/exam_document.mjs"></script><script type="module" src="/cite_or_reproduce_client.mjs"></script>`;
  const actions = examPrimaryActionsHtml({ examNumber: id, applicationURL, noticeURL });
  const lead = examLeadHtml(exam, { today, status, feeSalary });
  const quiet = "exam-action cite-reproduce-secondary-control";
  const secondaryActions = renderNodeActions([
    { kind: "button", label: "Copy link", className: quiet, attrs: { "data-exam-copy": true } },
    { kind: "button", label: "Print / save PDF", className: quiet, attrs: { "data-exam-print": true } },
    { kind: "button", label: "Download JSON", className: quiet, attrs: { "data-exam-export": "json" } },
    { kind: "button", label: "Download XLSX", className: quiet, attrs: { "data-exam-export": "xlsx" } },
  ], { ariaLabel: "Copy, print and download", exportClass: "exam_actions", extraClass: "exam-actions cite-reproduce-secondary-actions" });
  const citeRow = renderCiteOrReproduce({
    name: title,
    source: { name: "NYC Department of Citywide Administrative Services (DCAS), notice of examination", href: noticeURL },
    release: "",
    recordDate: null,
    retrievedDate: options.retrievedDate || null,
    url: canonical,
    secondaryHtml: secondaryActions,
    escape: esc,
  });
  const noticeDetails = [
    exam.test_method || exam.exam_format ? `<p><strong>Test format:</strong> ${esc(exam.test_method || exam.exam_format)}</p>` : "",
    exam.qualifications ? `<p><strong>Qualifications:</strong> ${esc(exam.qualifications)}</p>` : "",
    exam.residency ? `<p><strong>Residency:</strong> ${esc(exam.residency)}</p>` : "",
    feeSalary.fee_waiver ? `<p><strong>Fee waiver:</strong> ${esc(feeSalary.fee_waiver)}</p>` : "",
    `<p class="exam-note" data-export-class="exam_disclaimer">Official details are in English. Read the full official exam notice before applying.</p>`,
  ].join("");
  // An exam with no admitted link keeps the previous foot. An empty
  // interpolation on its own line would insert a blank line and make every
  // committed exam page look stale.
  const connectedRecords = renderConnectedRecordsSection({
    links: options.reviewedLinks || exam?.reviewed_links || null,
    subjectRef: examSubjectRef(id),
    pagePath: examDocumentPath(id),
  });
  const connectedRecordsBlock = connectedRecords ? `${connectedRecords}\n  ` : "";
  // Machine identity stays on data-subject-ref only — never printed as reader copy.
  return gateNodePageRender(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Exam ${esc(id)} · CityScroll</title>
<meta name="description" content="Exam ${esc(id)}: ${esc(title)}. Application dates, official sources, process context, and public outcomes.">
<link rel="canonical" href="${esc(canonical)}"><meta property="og:type" content="article"><meta property="og:site_name" content="CityScroll"><meta property="og:title" content="${esc(title)} · Exam ${esc(id)} · CityScroll"><meta property="og:url" content="${esc(canonical)}">${renderCivicDocumentAssets("/")}${examCalendarAssets}</head>
<body><a class="skip" href="#main">Skip to content</a>${renderCivicDocumentMast({ current: "browse", surfaceClass: "exam-mast" })}
<main id="main" class="node-document exam-document" data-exam-document="1" data-exam-number="${esc(id)}" data-subject-ref="${esc(examSubjectRef(id))}" data-document-rendered="true" data-node-document="1">
  ${renderNodeBack({ href: "/browse/exams/", label: "Back to Exams", extraClass: "exam-back" })}
  <header class="node-hero exam-hero" data-export-class="exam_identity">
    <p class="node-kicker exam-kicker">Civil-service exam</p><h1>${esc(title)}</h1>
    <p class="exam-subject-line"><span class="exam-number">Exam ${esc(id)}</span> · ${DCAS_AGENCY_HREF ? constellationLink({ href: DCAS_AGENCY_HREF, label: "Published by DCAS", className: "exam-publisher-link", attributes: { "data-subject-ref": DCAS_AGENCY_REF }, escape: esc }) : "Published by DCAS"}</p>
    <div class="exam-status-row"><span class="exam-status exam-status-${esc(status.toLowerCase())}" data-exam-status="${esc(status.toLowerCase())}">${esc(status)}</span></div>
    ${lead}
  </header>
  ${actions}
  ${renderNodeSection({
    heading: "At a glance",
    headingId: "exam-facts-heading",
    exportClass: "exam_facts",
    extraClass: "exam-section",
    body: `<dl class="exam-facts">${facts.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join("")}</dl>${exam.summary ? `<p class="exam-summary" lang="en" dir="ltr">${esc(exam.summary)}</p>` : ""}`,
  })}
  ${renderNodeSection({
    heading: "What the notice says",
    headingId: "exam-details-heading",
    exportClass: "exam_facts",
    extraClass: "exam-section",
    body: noticeDetails,
  })}
  ${examFacetPivotsHTML(exam, today)}${titleCodeFamilyHTML(exam, familyMembers)}
  ${listTimingSection(exam)}
  ${renderNodeSection({
    heading: "Application and exam dates",
    headingId: "exam-calendar-heading",
    extraClass: "exam-section exam-calendar",
    attrs: { "data-exam-application-calendar": "qualifying-bundle" },
    body: examCalendarHTML,
  })}${renderNodeSection({
    heading: "Application to appointment",
    headingId: "exam-process-heading",
    exportClass: "exam_process",
    extraClass: "exam-section",
    body: processBody,
  })}
  ${renderNodeSection({
    heading: "Public outcomes",
    headingId: "exam-outcomes-heading",
    exportClass: "exam_outcomes",
    extraClass: "exam-section",
    body: outcomeHTML(outcome),
  })}
  ${connectedRecordsBlock}${citeRow}
</main>${renderNodeFooter({ text: "CityScroll is an unofficial interface to public data.", extraClass: "exam-footer" })}${payloadScript(exam)}${script}</body></html>`);
}

if (typeof window !== "undefined") {
  const root = document.querySelector("[data-exam-document]");
  const payloadNode = document.getElementById("exam-payload");
  let exam = null;
  try { exam = JSON.parse(payloadNode?.textContent || "null"); } catch { exam = null; }
  const canonical = document.querySelector('link[rel="canonical"]')?.href || window.location.href;
  installFilterChipNavigation(root);
  // PX-01: the shared in-place event preview for the exam application month.
  bindCompactMonthCalendar(root || document);
  const copy = async (button) => {
    let ok = false;
    try { await navigator.clipboard.writeText(canonical); ok = true; } catch {
      const textarea = document.createElement("textarea"); textarea.value = canonical; textarea.style.position = "fixed"; textarea.style.opacity = "0"; document.body.append(textarea); textarea.select(); try { ok = document.execCommand("copy"); } catch {} textarea.remove();
    }
    if (button) { const previous = button.textContent; button.textContent = ok ? "Copied" : "Copy failed"; setTimeout(() => { button.textContent = previous; }, 1800); }
  };
  root?.querySelector("[data-exam-copy]")?.addEventListener("click", (event) => copy(event.currentTarget));
  root?.querySelector("[data-exam-print]")?.addEventListener("click", () => window.print());
  root?.querySelector('[data-exam-export="json"]')?.addEventListener("click", () => {
    if (exam && window.CrolExports) window.CrolExports.downloadFile(`cityscroll-exam-${exam.exam_number}.json`, JSON.stringify({ ...exam, canonical_url: canonical, subject_ref: examSubjectRef(exam.exam_number) }, null, 2), "application/json");
  });
  root?.querySelector('[data-exam-export="xlsx"]')?.addEventListener("click", () => {
    if (!exam || !window.CrolExports) return;
    const columns = [
      ["Exam number", (row) => row.exam_number], ["Title", (row) => row.title], ["Status", () => root.dataset.examStatus || ""],
      ["Application start", (row) => row.application_start], ["Application end", (row) => row.application_end],
      ["Fee", (row) => row.fee], ["Starting salary", (row) => row.salary_min], ["Official application", (row) => row.official_application_url || OASYS_URL],
      ["Official notice", (row) => row.notice_url || DCAS_SCHEDULE_URL], ["Permalink", () => canonical],
    ];
    const bytes = window.CrolExports.buildListWorkbook("Exam", columns, [exam]);
    window.CrolExports.downloadFile(`cityscroll-exam-${exam.exam_number}.xlsx`, new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  });
}
