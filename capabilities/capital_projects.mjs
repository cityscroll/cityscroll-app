// Transport-neutral contract for one question: what has the City budgeted for
// this capital project, and when does it say the work will be done? It answers
// from the published histories, one record per budget number (FMS id), with
// every report the City has published since May 2023. The project page, the
// tool and the HTTP answer all read the same view.

import { readingDay } from "./reading_day.mjs";
import { RESEARCH_STRUCTURED_MAX_BYTES, researchResponseBytes } from "./research_response_limits.mjs";

export const CAPITAL_PROJECT_CAPABILITY_ID = "capital.projects.get";
export const CAPITAL_PROJECT_CAPABILITY_VERSION = "1.0.1";
export const CAPITAL_PROJECT_CAPABILITY_REFERENCE = "capital.projects.get@1";
export const CAPITAL_PROJECT_PROVIDER_ID = "worker-r2.capital-projects.get";
export const CAPITAL_PROJECT_RECORD_SCHEMA = "cityscroll.capital_project_history.v1";
export const CAPITAL_PROJECT_LIMITS = Object.freeze({
  projectMaximumLength: 200,
  maximumMatches: 8,
  maximumWorks: 10,
  maximumOtherBudgets: 10,
  maximumResponseBytes: RESEARCH_STRUCTURED_MAX_BYTES,
});
export const CAPITAL_PROJECT_AVAILABILITY = Object.freeze(["available", "several_matches", "not_found", "unavailable"]);
export const CAPITAL_PROJECT_MATCHES = Object.freeze(["fms_id", "project_id", "name"]);
export const CAPITAL_PROJECT_REPRESENTATIONS = Object.freeze([
  Object.freeze({ id: "json", mediaType: "application/json", projection: "one capital project's reported budgets and completion dates" }),
  Object.freeze({ id: "text-summary", mediaType: "text/plain", projection: "the budget history in sentences, with the source" }),
]);

const INPUT_FIELDS = new Set(["project"]);
const OUTPUT_FIELDS = Object.freeze(["capability_reference", "availability", "project", "matched_by", "history", "matches", "coverage", "freshness", "error"]);
const SHA256 = /^[0-9a-f]{64}$/;
const PERIOD = /^\d{4}(?:0[1-9]|1[0-2])$/;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const AGENCIES = Object.freeze({
  ACS: "Children's Services", BPL: "Brooklyn Public Library", CUNY: "City University of New York",
  DCAS: "Citywide Administrative Services", DCLA: "Cultural Affairs", DDC: "Design and Construction",
  DEP: "Environmental Protection", DFTA: "Aging", DHS: "Homeless Services", DOC: "Correction",
  DOHMH: "Health and Mental Hygiene", DOT: "Transportation", DPR: "Parks and Recreation", DSNY: "Sanitation",
  EDC: "Economic Development Corporation", FDNY: "Fire Department", HHC: "Health + Hospitals",
  HPD: "Housing Preservation and Development", HRA: "Human Resources Administration", NYPD: "Police Department",
  NYPL: "New York Public Library", NYRL: "New York Research Libraries", OTI: "Technology and Innovation",
  QPL: "Queens Public Library",
});

const plain = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
const many = (value, one, plural = `${one}s`) => `${Number(value).toLocaleString("en-US")} ${value === 1 ? one : plural}`;

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

/** An agency's name for the City's short code, or the code when it is new. */
export function capitalAgencyName(code) {
  return AGENCIES[code] || code || "";
}

/** The address of a budget number: upper case, anything but letters and digits as one hyphen. */
export function capitalProjectSlug(id) {
  return String(id ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export function capitalProjectPath(slug) {
  return `/capital-projects/${slug}/`;
}

export function capitalProjectUrl(slug) {
  return `https://cityscroll.org${capitalProjectPath(slug)}`;
}

/** Whole dollars, exact. */
export function exactDollars(value) {
  return `${value < 0 ? "-" : ""}$${Math.abs(value).toLocaleString("en-US")}`;
}

/** Dollars as a person says them: $38.4 million. Below a million they stay exact. */
export function roundDollars(value) {
  const size = Math.abs(value);
  const [unit, word] = size >= 999_950_000 ? [1e9, "billion"] : [1e6, "million"];
  if (size < 1e6) return exactDollars(value);
  const digits = unit === 1e9 ? 2 : 1;
  return `${value < 0 ? "-" : ""}$${(size / unit).toLocaleString("en-US", { maximumFractionDigits: digits })} ${word}`;
}

/** 202609 as September 2026. */
export function reportName(period) {
  return `${MONTHS[Number(period.slice(4)) - 1]} ${period.slice(0, 4)}`;
}

/** The reports that gave the same figure, newest or not: "September 2025 to May 2026", "January to May 2025". */
export function reportRange(first, last) {
  if (first === last) return reportName(first);
  const start = first.slice(0, 4) === last.slice(0, 4) ? reportName(first).split(" ")[0] : reportName(first);
  return `${start} to ${reportName(last)}`;
}

/** 2029-06-18 as June 18, 2029. */
export function dayName(date) {
  const [year, month, day] = String(date).slice(0, 10).split("-");
  return `${MONTHS[Number(month) - 1]} ${Number(day)}, ${year}`;
}

// The City reports each January, May and September. A missing report breaks a
// run, so a range never covers a report the project was not in.
function followingReport(period) {
  const month = period.slice(4);
  return month === "09" ? `${Number(period.slice(0, 4)) + 1}01` : `${period.slice(0, 4)}${{ "01": "05", "05": "09" }[month] || "00"}`;
}

/** Groups reports in date order that say the same thing one after another. Newest group first. */
function runsOf(rows, sameAs, fields) {
  const runs = [];
  for (const row of rows) {
    const open = runs.findLast((run) => run.agency === row.managing_agency);
    if (open && open.key === sameAs(row) && followingReport(open.reports.at(-1)) === row.period) open.reports.push(row.period);
    else runs.push({ agency: row.managing_agency, key: sameAs(row), reports: [row.period], fields: fields(row) });
  }
  return runs
    .sort((left, right) => right.reports.at(-1).localeCompare(left.reports.at(-1)) || String(left.agency).localeCompare(String(right.agency)))
    .map(({ reports, fields: shown }) => ({ label: reportRange(reports[0], reports.at(-1)), reports, ...shown }));
}

/** Every budget the City reported, newest first, with reports that repeat a figure as one row. */
export function reportedBudgets(document) {
  return runsOf(document.budgets, (row) => row.total_budget_usd, (row) => ({ managing_agency: row.managing_agency, total_budget_usd: row.total_budget_usd }));
}

function reportedCompletion(rows) {
  return runsOf(rows, (row) => `${row.forecast_completion}|${row.completed_on}`, (row) => ({ forecast_completion: row.forecast_completion, completed_on: row.completed_on }));
}

/** One published record as the bounded block every reader gets. */
export function capitalProjectView(document, { record = null, works = CAPITAL_PROJECT_LIMITS.maximumWorks } = {}) {
  if (document?.schema !== CAPITAL_PROJECT_RECORD_SCHEMA || !document.slug || !Array.isArray(document.budgets) || !document.budgets.length || !document.change) {
    throw new TypeError("capital project record has an unexpected shape");
  }
  const listed = document.units.map((unit) => unit.city_history_first).filter(Boolean)
    .sort((left, right) => left.period.localeCompare(right.period))[0] || null;
  return {
    fms_id: document.fms_id,
    slug: document.slug,
    name: plain(document.name),
    budget_name: plain(document.budget_name) || null,
    url: capitalProjectUrl(document.slug),
    managing_agency: document.managing_agency,
    managing_agency_name: capitalAgencyName(document.managing_agency),
    sponsor_agency: document.sponsor_agency,
    borough: document.borough,
    community_board: document.community_board,
    category: document.category,
    in_latest_report: document.in_latest_report,
    latest_report: document.latest_report,
    change: document.change,
    budgets: reportedBudgets(document),
    spent: (({ period, spent_usd: spentUsd }) => ({ period, spent_usd: spentUsd }))(
      document.budgets.findLast((row) => row.managing_agency === document.managing_agency)),
    agencies: document.units.map((unit) => ({
      managing_agency: unit.managing_agency, name: capitalAgencyName(unit.managing_agency),
      latest_period: unit.latest_period, latest_budget_usd: unit.latest_budget_usd, in_latest_report: unit.in_latest_report,
    })),
    agencies_overlap: Boolean(document.agencies_overlap),
    first_listed: listed && listed.period < document.change.first_period ? listed : null,
    work_count: document.projects.length,
    works: document.projects.slice(0, works).map((work) => ({
      project_id: work.project_id,
      name: plain(work.name),
      description: plain(work.description) || null,
      phase: work.phase,
      completion: reportedCompletion(work.completion),
      other_budget_count: work.other_budgets.length,
      other_budgets: work.other_budgets.slice(0, CAPITAL_PROJECT_LIMITS.maximumOtherBudgets)
        .map((budget) => ({ ...budget, name: plain(budget.name), url: capitalProjectUrl(budget.slug) })),
    })),
    source: document.source,
    read_at: document.read_at,
    record,
  };
}

/** The budget now, how it moved, and its peak, in one or two sentences. */
export function budgetSentences({ change, in_latest_report: current }) {
  const { latest_budget_usd: latest, first_budget_usd: first, highest_budget_usd: highest } = change;
  // Two figures that round alike are printed exactly, so a change never reads as none.
  const say = (value, other) => (value !== other && roundDollars(value) === roundDollars(other) ? exactDollars(value) : roundDollars(value));
  const opening = current
    ? `The budget is ${say(latest, first)}`
    : `The last budget the City reported was ${say(latest, first)}, in ${reportName(change.latest_period)}`;
  let moved;
  if (change.change_usd === null) moved = current ? `, first reported in ${reportName(change.first_period)}` : "";
  else if (latest === first) moved = `${current ? "," : " and"} the same as in ${reportName(change.first_period)}`;
  else moved = `, ${latest > first ? "up" : "down"} from ${say(first, latest)} in ${reportName(change.first_period)}`;
  const peak = highest > Math.max(latest, first)
    ? `It peaked at ${say(highest, Math.max(latest, first))} in ${reportName(change.highest_period)}.`
    : "";
  return { lead: `${opening}${moved}.`, peak };
}

/** When the work is due, for the newest report of one project. */
export function completionText({ forecast_completion: forecast, completed_on: completed }) {
  if (completed) return `Finished ${dayName(completed)}`;
  return forecast ? dayName(forecast) : "No date given";
}

// ── Finding a project ────────────────────────────────────────────────────

// The City writes one street many ways. Each spelling is read as the same word.
const SAME_WORD = Object.freeze(Object.fromEntries([
  ["road", "rd"], ["street", "st", "saint"], ["avenue", "ave", "av"], ["boulevard", "blvd"], ["parkway", "pkwy"], ["place", "pl"],
  ["highway", "hwy"], ["drive", "dr"], ["bridge", "br"], ["lane", "ln"], ["square", "sq"], ["expressway", "expy"],
  ["reconstruction", "recon"], ["rehabilitation", "rehab"], ["playground", "plgd"], ["park", "pk"], ["library", "lib"],
  ["sewer", "swr"], ["center", "ctr", "centre"], ["building", "bldg"],
].flatMap(([word, ...others]) => others.map((other) => [other, word]))));

const words = (value) => String(value ?? "").toLowerCase().replace(/['’]/g, "").split(/[^a-z0-9]+/).filter(Boolean)
  .map((word) => (Object.hasOwn(SAME_WORD, word) ? SAME_WORD[word] : word));

/** The published list of every project, ready to search by number or name. */
export function capitalProjectIndex(document) {
  const { columns, projects } = document || {};
  if (!Array.isArray(columns) || !Array.isArray(projects) || !projects.length) throw new TypeError("the list of capital projects has an unexpected shape");
  const rows = projects.map((values) => Object.fromEntries(columns.map((column, index) => [column, values[index]])));
  const current = (row) => row.latest_period === document.latest_report;
  rows.sort((left, right) => current(right) - current(left) || right.latest_budget_usd - left.latest_budget_usd || left.slug.localeCompare(right.slug));
  let texts = null;
  return {
    read_at: document.read_at,
    latest_report: document.latest_report,
    first_report: rows.reduce((first, row) => (row.first_period < first ? row.first_period : first), document.latest_report),
    source: document.source,
    rows,
    text: () => (texts ||= rows.map((row) => ` ${words(`${row.name} ${row.budget_name} ${row.fms_id}`).join(" ")}`)),
  };
}

/**
 * The projects a reader named, best first: `{ matched_by, rows }`. A budget
 * number wins over a project id, and either wins over words in a name.
 */
export function findCapitalProjects(index, query) {
  const slug = capitalProjectSlug(query);
  const compact = slug.replaceAll("-", "");
  const numbered = index.rows.filter((row) => row.slug === slug);
  const exact = numbered.length ? numbered : index.rows.filter((row) => row.slug.replaceAll("-", "") === compact);
  if (exact.length) return { matched_by: "fms_id", rows: exact };
  const id = /^\s*(?:project\s*(?:id|number|no\.?)?\s*[:#]?\s*)?(\d{1,9})\s*$/i.exec(String(query))?.[1];
  const works = id ? index.rows.filter((row) => row.project_ids.includes(Number(id))) : [];
  if (works.length) return { matched_by: "project_id", rows: works };
  const wanted = words(query);
  if (!wanted.length) return { matched_by: "name", rows: [] };
  const phrase = ` ${wanted.join(" ")}`;
  const texts = index.text();
  const [together, apart] = [[], []];
  index.rows.forEach((row, at) => {
    if (texts[at].includes(phrase)) together.push(row);
    else if (wanted.every((word) => texts[at].includes(` ${word}`))) apart.push(row);
  });
  return { matched_by: "name", rows: [...together, ...apart] };
}

// ── Capability ───────────────────────────────────────────────────────────

export const CAPITAL_PROJECT_CAPABILITY = deepFreeze({
  id: CAPITAL_PROJECT_CAPABILITY_ID,
  version: CAPITAL_PROJECT_CAPABILITY_VERSION,
  reference: CAPITAL_PROJECT_CAPABILITY_REFERENCE,
  owner: "procurement",
  operation: "read",
  authority: { class: "public-read", sideEffect: "none", approval: "none" },
  cost: { class: "bounded-object-read", machineFanOut: "low" },
  bounds: {
    input: { projectMaximumLength: CAPITAL_PROJECT_LIMITS.projectMaximumLength },
    output: {
      maximumMatches: CAPITAL_PROJECT_LIMITS.maximumMatches,
      maximumWorks: CAPITAL_PROJECT_LIMITS.maximumWorks,
      maximumOtherBudgets: CAPITAL_PROJECT_LIMITS.maximumOtherBudgets,
      maximumBytes: RESEARCH_STRUCTURED_MAX_BYTES,
    },
  },
  input: {
    schema: "cityscroll.capability.capital_projects_get.input.v1",
    filters: { project: "a budget number (FMS id), a project id, or words from the project's name" },
    limits: CAPITAL_PROJECT_LIMITS,
  },
  output: {
    schema: "cityscroll.capability.capital_projects_get.output.v1",
    fields: OUTPUT_FIELDS,
    availability: CAPITAL_PROJECT_AVAILABILITY,
    matchedBy: CAPITAL_PROJECT_MATCHES,
    representations: CAPITAL_PROJECT_REPRESENTATIONS,
    recordStates: "budgets are whole dollars as the City reported them; a report is named by the year and month it was published, six digits; one row covers reports in a row that repeat a figure; amounts from two agencies under one number stay separate and are never added; several_matches gives each project's own budget history",
  },
  provenance: {
    readModel: "capital-project-history release in the data store",
    identity: "history.fms_id, the City's budget number for the project",
    sourceObservation: "history.record.url and history.record.sha256, the published record the answer was read from",
    coverage: "every project in the City's capital project reports since May 2023, including projects that have left the newest report",
  },
  freshness: {
    owner: "capital-project-history release",
    projection: "freshness.as_of is when the reports were read; freshness.latest_report names the newest report held",
  },
  provider: {
    id: CAPITAL_PROJECT_PROVIDER_ID,
    module: "worker/src/capital_projects.mjs",
    export: "workerCapitalProjects",
    store: "published capital project histories in the data store",
    readModel: CAPITAL_PROJECT_RECORD_SCHEMA,
  },
  examples: [
    {
      input: { project: "RED-366" },
      output: { availability: "available", matched_by: "fms_id", latest_period: "202609", latest_budget_usd: 38400822, first_period: "202305", first_budget_usd: 27895366 },
    },
    { input: { project: "Arthur Kill Road" }, output: { availability: "several_matches", maximumMatches: CAPITAL_PROJECT_LIMITS.maximumMatches } },
  ],
  adapters: [
    {
      id: "worker-http.capital-projects@1",
      module: "worker/src/capital_projects.mjs",
      kind: "http-route",
      route: "GET /capital-projects",
      surface: "Capital project budgets",
      representations: CAPITAL_PROJECT_REPRESENTATIONS,
    },
    {
      id: "mcp.get_capital_project@1",
      module: "worker/src/mcp.mjs",
      kind: "mcp-tool",
      tool: "get_capital_project",
      route: "POST /mcp",
      surface: "MCP",
      representations: CAPITAL_PROJECT_REPRESENTATIONS,
    },
  ],
});

// The tool reads one project; a request for all of them is told where the count is.
const EVERY_PROJECT = /^(?:\*|all(?: projects)?|every project)$/i;

export function normalizeCapitalProjectInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("capital.projects.get input must be an object");
  for (const field of Object.keys(input)) {
    if (!INPUT_FIELDS.has(field)) throw new TypeError(`capital.projects.get does not accept field: ${field}`);
  }
  const project = plain(input.project);
  if (typeof input.project !== "string" || !/[a-z0-9]/i.test(project) || EVERY_PROJECT.test(project)) {
    throw new TypeError("project is required: this tool reads one project. To count across all projects, call get_procurement_oversight with indicator capital_project_overruns.");
  }
  if (project.length > CAPITAL_PROJECT_LIMITS.projectMaximumLength) {
    throw new TypeError(`project must be ${CAPITAL_PROJECT_LIMITS.projectMaximumLength} characters or fewer`);
  }
  return { project };
}

export function capitalProjectAnswer(project, fields) {
  return {
    capability_reference: CAPITAL_PROJECT_CAPABILITY_REFERENCE,
    project,
    matched_by: null,
    history: null,
    matches: null,
    coverage: null,
    freshness: null,
    error: null,
    ...fields,
  };
}

function checkBudgets(budgets, where) {
  if (!budgets?.length || budgets.some((row) => !row.reports?.length || row.reports.some((period) => !PERIOD.test(period)) || !Number.isInteger(row.total_budget_usd))) {
    throw new TypeError(`capital.projects.get ${where} is incomplete`);
  }
}

export function validateCapitalProjectOutput(result, input) {
  const { project } = normalizeCapitalProjectInput(input);
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new TypeError("capital.projects.get provider must return an object");
  if (result.capability_reference !== CAPITAL_PROJECT_CAPABILITY_REFERENCE) throw new TypeError("capital.projects.get capability reference drifted");
  if (Object.keys(result).length !== OUTPUT_FIELDS.length || OUTPUT_FIELDS.some((field) => !Object.hasOwn(result, field))) {
    throw new TypeError("capital.projects.get output fields drifted");
  }
  const { availability, history, matches } = result;
  if (!CAPITAL_PROJECT_AVAILABILITY.includes(availability)) throw new TypeError("capital.projects.get availability is invalid");
  if (result.project !== project) throw new TypeError("capital.projects.get answered another question");
  if ((history !== null) !== (availability === "available") || (matches !== null) !== (availability === "several_matches")) {
    throw new TypeError("capital.projects.get availability is inconsistent");
  }
  if (result.error !== ({ not_found: "not-found", unavailable: "unavailable" }[availability] ?? null)) throw new TypeError("capital.projects.get error is inconsistent");
  if ((history || matches) && !CAPITAL_PROJECT_MATCHES.includes(result.matched_by)) throw new TypeError("capital.projects.get match is unnamed");
  if (history) {
    if (!SHA256.test(String(history.record?.sha256))) throw new TypeError("capital.projects.get history names no record");
    checkBudgets(history.budgets, "history");
  }
  if (matches) {
    if (matches.length < 1 || matches.length > CAPITAL_PROJECT_LIMITS.maximumMatches || !(result.coverage?.matching_projects >= matches.length)) {
      throw new TypeError("capital.projects.get matches are invalid");
    }
    for (const match of matches) checkBudgets(match.budgets, "match");
  }
  if (researchResponseBytes(result) > RESEARCH_STRUCTURED_MAX_BYTES) throw new TypeError("capital.projects.get output exceeds the research response budget");
  return result;
}

export async function executeCapitalProject(provider, input) {
  const normalized = normalizeCapitalProjectInput(input);
  if (!provider || provider.capabilityReference !== CAPITAL_PROJECT_CAPABILITY_REFERENCE
      || provider.providerId !== CAPITAL_PROJECT_PROVIDER_ID || typeof provider.execute !== "function") {
    throw new TypeError("capital.projects.get requires the registered explicit provider");
  }
  return validateCapitalProjectOutput(await provider.execute(normalized), input);
}

const budgetList = (history) => history.budgets.map((row) => (
  `${row.label}: ${exactDollars(row.total_budget_usd)}${history.agencies.length > 1 ? ` (${capitalAgencyName(row.managing_agency)})` : ""}`
));
const title = (history) => `${history.name} (${history.fms_id})`;

/** One project's history in sentences and short lists. */
export function formatCapitalProjectBlock(history) {
  const { lead, peak } = budgetSentences(history);
  const lines = [`${title(history)}. ${lead}${peak ? ` ${peak}` : ""}`];
  if (history.budget_name && history.budget_name !== history.name) lines.push(`City budget name: ${history.budget_name}`);
  lines.push(`Managed by ${history.managing_agency_name}${history.borough ? `, ${history.borough}` : ""}.`);
  lines.push("Budgets the City reported, newest first:", ...budgetList(history).map((line) => `- ${line}`));
  if (history.agencies_overlap) lines.push("More than one agency reports its own budget under this number. The amounts are separate and are not added together.");
  for (const work of history.works) {
    lines.push(`Completion date for project ${work.project_id}, ${work.name}, newest first:`, ...work.completion.map((row) => `- ${row.label}: ${completionText(row)}`));
    if (work.other_budgets.length) {
      lines.push(`Project ${work.project_id} also has these budgets, reported separately:`, ...work.other_budgets.map((row) => `- ${row.name} (${row.fms_id}): ${exactDollars(row.total_budget_usd)} in ${reportName(row.period)}`));
    }
  }
  if (history.work_count > history.works.length) lines.push(`${many(history.work_count - history.works.length, "more project")} under this number: see the page.`);
  if (history.first_listed) lines.push(`First listed by the City in ${reportName(history.first_listed.period)}, at ${exactDollars(history.first_listed.total_budget_usd)}.`);
  lines.push(`Page: ${history.url}`, `Source: ${history.source.name}, ${history.source.url}, read ${readingDay(history.read_at)}. Record: ${history.record?.url || history.slug}`);
  return lines.join("\n");
}

export function formatCapitalProjectText(result) {
  if (result.availability === "unavailable") return "Capital project histories are unavailable right now.";
  if (result.availability === "not_found") {
    return `No project in the City's capital project reports since ${reportName(result.coverage.first_report)} matches "${result.project}". Try fewer words of the name, or the budget number (FMS id). To count across all projects, for example how many budgets grew or how many completion dates moved later, call get_procurement_oversight with indicator capital_project_overruns.`;
  }
  if (result.availability === "several_matches") {
    const { matching_projects: count } = result.coverage;
    return [
      `${many(count, "capital budget")} match "${result.project}"${count > result.matches.length ? `. These ${result.matches.length} have the largest budgets` : ""}. Each has its own budget; they are not added together. Ask again with a budget number for completion dates.`,
      ...result.matches.map((match, index) => `${index + 1}. ${title(match)}${match.budget_name && match.budget_name !== match.name ? `, "${match.budget_name}"` : ""}. ${budgetSentences(match).lead} ${budgetList(match).join("; ")}. ${match.url}`),
    ].join("\n");
  }
  return formatCapitalProjectBlock(result.history);
}
