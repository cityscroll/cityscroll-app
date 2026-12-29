// Provider and HTTP adapter for capital.projects.get@1. Every read is of the
// published histories in the data store; NYC Open Data is never asked while a
// reader waits.

import {
  CAPITAL_PROJECT_CAPABILITY_REFERENCE,
  CAPITAL_PROJECT_LIMITS,
  CAPITAL_PROJECT_PROVIDER_ID,
  CAPITAL_PROJECT_REPRESENTATIONS,
  capitalProjectAnswer,
  capitalProjectView,
  executeCapitalProject,
  findCapitalProjects,
  formatCapitalProjectText,
  normalizeCapitalProjectInput,
} from "../../capabilities/capital_projects.mjs";
import { fetchCapitalProjectIndex, fetchCapitalProjectRecord } from "./lib/capital_project_history.mjs";

export const CAPITAL_PROJECT_HTTP_ADAPTER = Object.freeze({
  id: "worker-http.capital-projects@1",
  capabilityReference: CAPITAL_PROJECT_CAPABILITY_REFERENCE,
  providerId: CAPITAL_PROJECT_PROVIDER_ID,
  route: "GET /capital-projects",
  surface: "Capital project budgets",
  representations: CAPITAL_PROJECT_REPRESENTATIONS,
});

const CACHE_CONTROL = "public, max-age=60, s-maxage=300, stale-while-revalidate=3600";

async function readHistory(env, slug) {
  const held = await fetchCapitalProjectRecord(env, slug);
  // The list and the records are one release, so a listed project always has its record.
  if (!held) throw new Error(`the list names ${slug}, which has no record`);
  return capitalProjectView(held.document, { record: { url: held.url, sha256: held.sha256 } });
}

/** One of several matches: which project it is and its budgets, without its completion dates. */
function matchOf({ works, work_count: _count, source: _source, read_at: _read, spent: _spent, sponsor_agency: _sponsor, community_board: _board, first_listed: _listed, ...rest }) {
  return { ...rest, project_ids: works.map((work) => work.project_id) };
}

export function workerCapitalProjects(env) {
  return Object.freeze({
    capabilityReference: CAPITAL_PROJECT_CAPABILITY_REFERENCE,
    providerId: CAPITAL_PROJECT_PROVIDER_ID,
    async execute({ project }) {
      try {
        const index = await fetchCapitalProjectIndex(env);
        const { matched_by: matchedBy, rows } = findCapitalProjects(index, project);
        const shared = {
          coverage: { matching_projects: rows.length, first_report: index.first_report, latest_report: index.latest_report },
          freshness: { as_of: index.read_at, latest_report: index.latest_report },
        };
        if (!rows.length) return capitalProjectAnswer(project, { ...shared, availability: "not_found", error: "not-found" });
        if (rows.length === 1) {
          return capitalProjectAnswer(project, { ...shared, availability: "available", matched_by: matchedBy, history: await readHistory(env, rows[0].slug) });
        }
        const histories = await Promise.all(rows.slice(0, CAPITAL_PROJECT_LIMITS.maximumMatches).map((row) => readHistory(env, row.slug)));
        return capitalProjectAnswer(project, { ...shared, availability: "several_matches", matched_by: matchedBy, matches: histories.map(matchOf) });
      } catch (error) {
        console.error("capital project histories unavailable:", String(error?.message || error));
        return capitalProjectAnswer(project, { availability: "unavailable", error: "unavailable" });
      }
    },
  });
}

export function mcpCapitalProjectInput(args = {}) {
  return { project: String(args?.project ?? "") };
}

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Allow-Headers": "Accept, Content-Type" };

function reply(body, { status = 200, type = "application/json; charset=utf-8", cache = "no-store" } = {}) {
  return new Response(type.startsWith("application/json") ? JSON.stringify(body) : body, {
    status,
    headers: { ...CORS, "Content-Type": type, "Cache-Control": cache, "X-Content-Type-Options": "nosniff" },
  });
}

export async function handleCapitalProjects(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "GET") return reply({ ok: false, reason: "method" }, { status: 405 });
  const url = new URL(request.url);
  let input;
  try {
    input = normalizeCapitalProjectInput({ project: url.searchParams.get("project") || "" });
  } catch (error) {
    return reply({ ok: false, reason: "invalid-request", message: error.message }, { status: 400 });
  }
  const result = await executeCapitalProject(workerCapitalProjects(env), input);
  const status = { not_found: 404, unavailable: 503 }[result.availability] || 200;
  const cache = status === 200 ? CACHE_CONTROL : "no-store";
  const wantsText = url.searchParams.get("format") === "text" || (request.headers.get("accept") || "").includes("text/plain");
  return wantsText
    ? reply(formatCapitalProjectText(result), { status, cache, type: "text/plain; charset=utf-8" })
    : reply(result, { status, cache });
}
