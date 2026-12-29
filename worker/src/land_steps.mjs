// The step each land use project has reached, one small record for the project list.
// The morning run writes it from the projects it has just stored. Until that has
// happened once, or when the record is old, it is worked out from the same store.

import { landProjectStep } from "../../site/land_project_step.mjs";
import { projectLandProject } from "./land_projects.mjs";
import { normProjectId } from "./lib/zap_outcomes.mjs";
import { readZapOutcomeRecord, ZAP_PREWARM_STATUSES } from "./zap_outcomes.mjs";

export const LAND_STEPS_KV_KEY = "land:steps:v1";
export const LAND_STEPS_MAX_AGE_MS = 36 * 60 * 60 * 1000;
const STORED_PROJECT = /^zap-outcome:v1:([A-Za-z0-9_-]+)$/;
const LAND_STEPS_READS_AT_ONCE = 6;

async function storedProjectIds(kv) {
  const ids = [];
  let cursor;
  do {
    const page = await kv.list({ prefix: "zap-outcome:v1:", cursor });
    for (const { name } of page.keys) {
      const id = STORED_PROJECT.exec(name)?.[1];
      if (id) ids.push(id);
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  return ids;
}

export async function buildLandSteps(env, { nowMs = Date.now() } = {}) {
  const steps = {};
  const queue = await storedProjectIds(env.ALERT_STATE);
  const readNext = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      const record = await readZapOutcomeRecord(env, id);
      if (!record?.project_id) continue;
      const project = projectLandProject(record, { richness: "exact", nowMs });
      const step = landProjectStep(project);
      if (step) steps[id] = { ...step, public_status: project.statuses.public_status, read_at: project.freshness.generated_at };
    }
  };
  await Promise.all(Array.from({ length: LAND_STEPS_READS_AT_ONCE }, readNext));
  return { schema: "cityscroll.land_steps.v1", generated_at: new Date(nowMs).toISOString(), steps };
}

/** Never replaces a record with an empty one. */
export async function refreshLandSteps(env, options) {
  const record = await buildLandSteps(env, options);
  const projects = Object.keys(record.steps).length;
  if (!projects) return { status: "failed", reason: "no-stored-projects" };
  await env.ALERT_STATE.put(LAND_STEPS_KV_KEY, JSON.stringify(record));
  return { status: "success", projects, generated_at: record.generated_at };
}

async function storedLandSteps(env, nowMs) {
  const raw = await env.ALERT_STATE.get(LAND_STEPS_KV_KEY);
  const record = raw ? JSON.parse(raw) : null;
  return record && nowMs - Date.parse(record.generated_at) < LAND_STEPS_MAX_AGE_MS ? record : null;
}

/**
 * Stored projects that still carry an open status but are no longer in the City's
 * list of open projects. The morning run reads each once more; its new status
 * then keeps it out of the next run. An unreadable store must not stop the run.
 */
export async function landProjectsLeftOpenList(env, openIds, { nowMs = Date.now() } = {}) {
  try {
    const open = new Set(openIds.map(normProjectId));
    const { steps } = await storedLandSteps(env, nowMs) || await buildLandSteps(env, { nowMs });
    return Object.entries(steps)
      .filter(([id, step]) => ZAP_PREWARM_STATUSES.includes(step.public_status) && !open.has(normProjectId(id)))
      .map(([id]) => id);
  } catch (error) {
    console.error("land projects that left the open list unavailable:", String(error?.message || error));
    return [];
  }
}

export async function handleLandSteps(request, env, { nowMs = Date.now() } = {}) {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "GET") return new Response(JSON.stringify({ ok: false, reason: "method" }), { status: 405, headers });
  try {
    const record = await storedLandSteps(env, nowMs) || await buildLandSteps(env, { nowMs });
    return new Response(JSON.stringify(record), { status: 200, headers: { ...headers, "Cache-Control": "public, max-age=900" } });
  } catch (error) {
    console.error("land steps unavailable:", String(error?.message || error));
    return new Response(JSON.stringify({ ok: false, reason: "unavailable" }), { status: 503, headers });
  }
}
