// Published case files for the three leads of test/fixtures/leads/leads.json.
// Every notice, agency and number in them is invented.

import { createHash } from "node:crypto";

const DAY = "2026-11-10";
const NOTICE = "https://a856-cityrecord.nyc.gov/RequestDetail/";
export const LEAD_CASES_FIXTURE_COMMIT = "b".repeat(40);
export const LEAD_CASES_FIXTURE_LEAD = "short-deadlines";
export const LEAD_CASES_FIXTURE_COUNT = 30;

function side(number, extra = []) {
  return {
    record_kind: "Notices",
    source: "Sample notice register",
    publisher: "Sample publisher",
    record_url: `${NOTICE}${number}`,
    read_on: DAY,
    fields: [
      { name: "request_id", label: "Notice number", value: String(number) },
      { name: "agency", label: "Agency", value: "Department of Example Parks" },
      { name: "title", label: "Title", value: `Example services ${number}` },
      { name: "printed_on", label: "Printed", value: "2026-11-02" },
      { name: "due_on", label: "Responses due", value: "2026-11-05" },
      { name: "days", label: "Days from printing to the due date", value: 3 },
      ...extra,
    ],
  };
}

function caseOf(number, label = "accepted") {
  return {
    schema: "cityscroll.lead_case.v1",
    id: `crol-${number}`,
    lead: LEAD_CASES_FIXTURE_LEAD,
    mismatch_kind: "Dates out of order",
    statement: "Printed on {printed_on} with responses due {due_on}, {days} days later.",
    label,
    sides: [side(number)],
    differs: ["printed_on", "due_on"],
    timeline: [
      { date: "2026-11-02", event: "Notice printed", source: "Sample notice register" },
      { date: "2026-11-05", event: "Responses due", source: "Sample notice register" },
    ],
    searched: [],
    ordinary_explanation: "Many kinds of notice have no minimum period.",
    would_settle_it: "The original notice and any correction.",
    sources: [{ source: "Sample notice register", publisher: "Sample publisher", url: "https://example.org/notices", read_on: DAY }],
  };
}

/** The file of a case: one of 256, named by the first two characters of the SHA-256 of its id. */
export const leadCaseGroup = (id) => `leads/case/${createHash("sha256").update(id).digest("hex").slice(0, 2)}.json`;

function row(item) {
  const values = Object.fromEntries(item.sides[0].fields.map(({ name, value }) => [name, value]));
  return {
    id: item.id, label: item.label, date: values.printed_on, title: values.title, agency: values.agency,
    statement: item.statement, values: { printed_on: values.printed_on, due_on: values.due_on, days: values.days },
    sides: item.sides.length, record_url: item.sides[0].record_url, file: leadCaseGroup(item.id),
  };
}

/**
 * The files under `data/`, keyed by path. `refusedLabels` puts a row with each
 * label at the head of the page, as a publisher that failed its own check would.
 */
export function leadCaseFiles({ refusedLabels = [], pageSize = 200 } = {}) {
  const cases = Array.from({ length: LEAD_CASES_FIXTURE_COUNT }, (_, at) => caseOf(900000100 - at));
  const refused = refusedLabels.map((label, at) => caseOf(900000200 + at, label));
  const listed = [...refused, ...cases];
  const pages = Math.max(1, Math.ceil(listed.length / pageSize));
  const files = {};
  for (let page = 1; page <= pages; page += 1) {
    files[`leads/cases/${LEAD_CASES_FIXTURE_LEAD}/${page}.json`] = {
      schema: "cityscroll.lead_case_page.v1", lead: LEAD_CASES_FIXTURE_LEAD, page, pages, case_count: listed.length, read_on: DAY, order: "newest first",
      cases: listed.slice((page - 1) * pageSize, page * pageSize).map(row),
    };
  }
  const put = (item) => { (files[leadCaseGroup(item.id)] ??= { schema: "cityscroll.lead_case_group.v1", cases: {} }).cases[item.id] = item; };
  for (const item of listed) put(item);
  // One notice that is a case of two leads carries the second under `also`.
  put({
    ...cases[0],
    also: [
      { lead: "names-in-both-registers", statement: "The same notice is read again.", label: "candidate", differs: [], sides: cases[0].sides, timeline: [], ordinary_explanation: "Two people can share a name.", would_settle_it: "An identifier both records carry." },
      ...refusedLabels.map((label) => ({ lead: "names-in-both-registers", statement: "A refused row.", label, differs: [], sides: cases[0].sides, timeline: [], ordinary_explanation: "None.", would_settle_it: "None." })),
    ],
  });
  files["leads/index.json"] = {
    schema: "cityscroll.lead_cases_index.v1", generated_at: "2026-11-12", build_commit: LEAD_CASES_FIXTURE_COMMIT, page_size: pageSize,
    lead_file: { path: "leads/leads.json", sha256: "0".repeat(64) },
    leads: [
      { slug: LEAD_CASES_FIXTURE_LEAD, cases_available: true, case_count: listed.length, pages, page_sha256: [], rows_from: "sample-publisher", read_on: DAY },
      { slug: "names-in-both-registers", cases_available: false, case_count: null, pages: 0, page_sha256: [], rows_from: "offline", reason: "rows are produced by an offline run" },
    ],
  };
  return files;
}
