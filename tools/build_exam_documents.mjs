#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

import { retireLegacyDiamondLinks } from "../site/affordance_grammar.mjs";
import { renderCivicDocumentMast } from "../site/civic_document_chrome.mjs";
import { buildExamProcessSpine } from "../site/exam_process_spine.mjs";
import { buildExamPhaseView } from "../site/exam_phase_spine.mjs";
import {
  renderExamDocument,
  examDocumentPath,
  ELIGIBLE_LIST_GUIDE_HREF,
  EXAM_COHORT_HEADING,
  EXAM_FAMILY_HEADING,
  EXAM_LIST_TIMING_HEADING,
  examResearchAnswer,
  examLeadHtml,
  examPrimaryActionsHtml,
} from "../site/exam_document.mjs";
import { buildTitleCodeFamilyIndex } from "../site/title_code_family.mjs";
import { formatHumanDate, formatHumanDateRange } from "../site/human_date.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SITE = join(ROOT, "site");
const require = createRequire(import.meta.url);
const Staffing = require("../site/staffing.js");

export function examDocumentOutputs(artifact = JSON.parse(readFileSync(join(SITE, "data/staffing_exams.json"), "utf8"))) {
  const today = String(artifact.data_current_as_of || artifact.generated_at || "").slice(0, 10);
  const titleCodeFamilies = buildTitleCodeFamilyIndex(artifact.exams);
  const outputs = (artifact.exams || []).map((exam) => {
    const spine = buildExamProcessSpine(exam);
    const path = join(SITE, examDocumentPath(exam.exam_number), "index.html");
    const content = renderExamDocument(exam, {
      today,
      status: Staffing.statusFor(exam, today),
      feeSalary: Staffing.examFeeSalaryView(exam),
      outcome: Staffing.examOutcomeView(exam),
      phaseView: buildExamPhaseView(spine),
      titleCodeFamilyMembers: titleCodeFamilies[Staffing.titleCodeFamilyView(exam)?.code] || [],
    });
    return [path, content];
  });
  // Retained exam documents outlive the rolling input window. Refresh navigation
  // without regenerating their historical facts from today's incomplete corpus.
  const current = new Set(outputs.map(([path]) => path));
  const directory = join(SITE, "exams");
  if (existsSync(directory)) for (const entry of readdirSync(directory)) {
    const path = join(directory, entry, "index.html");
    if (!isExamDirectoryName(entry) || current.has(path) || !existsSync(path)) continue;
    const html = readFileSync(path, "utf8");
    outputs.push([path, refreshRetainedExamNavigation(html, { today })]);
  }
  return outputs;
}

function isExamDirectoryName(entry) {
  return /^\d+$/.test(entry);
}

function retainedEligibilityCohort(html) {
  if (/Eligibility<\/dt><dd>Promotion<\/dd>/i.test(html)) return "promotion";
  return "open_competitive";
}

function retainedCohortBenchmarkLabel(cohort) {
  if (cohort === "promotion") return "Promotion";
  if (cohort === "citywide") return "Citywide";
  return "Open-competitive";
}

/** Rewrite superseded cohort-only timing copy on retained exam pages. */
export function refreshRetainedExamListTiming(html) {
  if (!html.includes("Expect the eligible list about")) return html;
  if (html.includes("exam-prediction-window") || html.includes("Statistical range")) return html;
  const claim = html.match(
    /<p class="exam-prediction-claim"[^>]*data-prediction-value="(\d+)-months"[^>]*>Expect the eligible list about <strong>\1 months after applications close\.<\/strong><\/p>/,
  );
  const basis = html.match(
    /<p class="exam-muted">Historical cohort: ([\d,]+) past exams since (\d{4})\.\s*<a href="([^"]+)">How this range is calculated<\/a>\.<\/p>/,
  );
  if (!claim || !basis) return html;
  const months = claim[1];
  const n = basis[1].replaceAll(",", "");
  const year = basis[2];
  const href = basis[3];
  const cohort = retainedEligibilityCohort(html);
  const label = retainedCohortBenchmarkLabel(cohort);
  const nText = Number(n).toLocaleString("en-US");
  const replacement = [
    `<section class="node-section exam-section" aria-labelledby="exam-list-timing-benchmark-heading" data-export-class="exam_prediction">`,
    `<h2 id="exam-list-timing-benchmark-heading">${EXAM_LIST_TIMING_HEADING}</h2>`,
    `<p class="exam-answer" data-exam-answer="1">${examResearchAnswer({ n: Number(n), sinceYear: Number(year), medianMonths: Number(months) })}</p>`,
    `<p class="exam-list-timing-benchmark" data-staffing-list-benchmark="1" data-benchmark-subject="eligible-list-establishment" data-benchmark-cohort="${cohort}" data-benchmark-value="${months}-months" data-benchmark-n="${n}" data-benchmark-since-year="${year}">${label} benchmark: Across <strong>${nText} exams since ${year}</strong>, the median time from application close to eligible-list establishment was about <strong>${months} months</strong>.</p>`,
    `<p class="exam-muted"><a href="${href}">How this is calculated</a>.</p>`,
    `</section>`,
  ].join("");
  return html.replace(
    /<section class="node-section exam-section" aria-labelledby="exam-prediction-heading" data-export-class="exam_prediction"><h2 id="exam-prediction-heading">What may happen next<\/h2><p class="exam-prediction-claim"[^>]*>Expect the eligible list about <strong>\d+ months after applications close\.<\/strong><\/p>\s*<p class="exam-muted">Historical cohort: [\d,]+ past exams since \d{4}\.\s*<a href="[^"]+">How this range is calculated<\/a>\.<\/p><\/section>/,
    replacement,
  );
}

/** Reword the numeric dates earlier builds composed into a retained page. */
export function refreshRetainedExamDates(html) {
  const day = String.raw`\d{2}/\d{2}/\d{4}`;
  return html
    .replace(new RegExp(`(>|Application window: )(${day})–(${day})(?=<)`, "g"),
      (whole, lead, start, end) => `${lead}${formatHumanDateRange(start, end)}`)
    .replace(new RegExp(`(<span>|<dd>|Published )(${day})(?=</span>|</dd>|\\. )`, "g"),
      (whole, lead, value) => `${lead}${formatHumanDate(value) || value}`);
}

function decodeAttr(value) {
  return String(value || "").replaceAll("&amp;", "&").replaceAll("&quot;", '"').replaceAll("&#39;", "'");
}

/** Bring a retained exam page's reader order in line with the current document. */
export function refreshRetainedExamReaderChrome(html, { today } = {}) {
  let updated = html
    .replaceAll(">Explore exam cohorts<", `>${EXAM_COHORT_HEADING}<`)
    .replaceAll(">Explore this title-code family<", `>${EXAM_FAMILY_HEADING}<`)
    .replaceAll(">Eligible-list timing benchmark<", `>${EXAM_LIST_TIMING_HEADING}<`);
  if (!updated.includes('data-exam-answer="1"')) {
    updated = updated.replace(
      /(<h2 id="exam-list-timing-benchmark-heading">[\s\S]*?<\/h2>)(\s*)(<p class="exam-list-timing-benchmark"[^>]*>)/,
      (whole, heading, space, paragraph) => {
        const count = paragraph.match(/data-benchmark-n="(\d+)"/);
        const year = paragraph.match(/data-benchmark-since-year="(\d{4})"/);
        const months = paragraph.match(/data-benchmark-value="(\d+)-months"/);
        if (!count || !year || !months) return whole;
        const sentence = examResearchAnswer({
          n: Number(count[1]),
          sinceYear: Number(year[1]),
          medianMonths: Number(months[1]),
        });
        if (!sentence) return whole;
        return `${heading}${space}<p class="exam-answer" data-exam-answer="1">${sentence}</p>${space}${paragraph}`;
      },
    );
  }
  updated = updated.replace(
    /<nav class="node-actions exam-actions" aria-label="Exam actions" data-export-class="exam_actions">[\s\S]*?<\/nav>/,
    (nav) => {
      const hrefs = [...nav.matchAll(/href="([^"]+)"/g)].map((match) => decodeAttr(match[1]));
      const id = (nav.match(/data-exam-watch="(\d+)"/) || [])[1];
      if (!id || hrefs.length < 2) return nav;
      return examPrimaryActionsHtml({ examNumber: id, applicationURL: hrefs[0], noticeURL: hrefs[1] });
    },
  );
  updated = updated.replace(
    /<nav class="exam-primary-actions"(?! exam-actions)/g,
    '<nav class="exam-primary-actions exam-actions"',
  );
  if (today && !updated.includes('data-exam-lead="1"')) {
    const payload = updated.match(/<script id="exam-payload" type="application\/json">([\s\S]*?)<\/script>/);
    if (payload) {
      let exam = null;
      try { exam = JSON.parse(payload[1]); } catch { exam = null; }
      if (exam) {
        const lead = examLeadHtml(exam, {
          today,
          status: Staffing.statusFor(exam, today),
          feeSalary: Staffing.examFeeSalaryView(exam),
        });
        if (lead) {
          updated = updated.replace(/<span>Application window: [^<]*<\/span>/, "");
          updated = updated.replace(
            /<nav class="exam-primary-actions(?: exam-actions)?"/,
            (nav) => `${lead}\n  ${nav}`,
          );
        }
      }
    }
  }
  return updated;
}

export function refreshRetainedExamNavigation(retained, options = {}) {
  // A retained page keeps its published facts, but never the retired link prefix.
  const html = refreshRetainedExamDates(retireLegacyDiamondLinks(retained))
    .replace(/<header class="document-mast[^"]*">[\s\S]*?<\/header>/, renderCivicDocumentMast({ current: "browse", surfaceClass: "exam-mast" }));
  const oldHref = "/about.html#staffing-list-establishment-formula";
  let updated = html;
  if (html.includes(oldHref) || html.includes(ELIGIBLE_LIST_GUIDE_HREF) || html.includes("Expect the eligible list about")) {
    updated = html.replaceAll(oldHref, ELIGIBLE_LIST_GUIDE_HREF);
    updated = refreshRetainedExamListTiming(updated);
    if (!updated.includes('src="/guide_navigation.mjs"')) {
      updated = updated.replace("</body>", '<script type="module" src="/guide_navigation.mjs"></script></body>');
    }
  }
  updated = refreshRetainedExamReaderChrome(updated, options);
  return updated;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const check = process.argv.includes("--check");
  let stale = 0;
  for (const [path, content] of examDocumentOutputs()) {
    if (!existsSync(path) || readFileSync(path, "utf8") !== content) {
      stale += 1;
      if (!check) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
        console.log("wrote", path);
      }
    }
  }
  if (check && stale) {
    console.error(`${stale} exam document artifact(s) are stale`);
    process.exit(1);
  }
  console.log(check ? `Exam documents are current (${examDocumentOutputs().length})` : `Exam documents built (${examDocumentOutputs().length})`);
}
