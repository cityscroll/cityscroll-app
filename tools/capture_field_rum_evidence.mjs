#!/usr/bin/env node
/**
 * Read-only production field capture for the snappiness evidence readers.
 *
 * The deployed Worker's authenticated GET /admin/performance route returns only bounded
 * Analytics Engine aggregates. This producer records those aggregates with provenance in
 * a scratch directory under the operating system's temporary directory, or in the directory
 * given with --out; the read-backs are not tracked repository files. A read-back already in
 * that directory supplies the historical context carried into the next one. It never posts
 * to the Worker or writes production data.
 * The admin credential is accepted only through CITYSCROLL_ADMIN_KEY_FILE, read in-process.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  buildFieldPerformanceProvenance,
  validateFieldPerformanceEvidence,
} from "../site/field_performance_evidence.mjs";
import { buildNoticeContextReadinessEvidence } from "../site/notice_context_readiness.mjs";
import { buildNoticePrimaryReadinessEvidence } from "../site/notice_primary_readiness.mjs";

const DATASET = "crol_rum_observations_v1";
const DEFAULT_BASE_URL = "https://api.cityscroll.org";
const SAMPLE_FLOOR = 30;
export const DEFAULT_OUT_DIR = join(tmpdir(), "cityscroll-field-rum-evidence");
const OUTPUT_NAMES = Object.freeze({
  browse: "browse-contracts-first-page-read-back.json",
  context: "notice-context-readiness-read-back.json",
  primary: "notice-primary-readiness-read-back.json",
});
// Identity of a Browse Contracts read-back that has no earlier read-back to extend.
const BROWSE_HEADER = Object.freeze({
  schema: "cityscroll.browse_contracts_content_ready_readback.v1",
  version: 1,
  title: "Browse Contracts content-ready production read-back",
  metric_id: "content_ready_ms",
  surface_id: "browse-contracts",
  component_id: "none",
  traffic_class: "production",
  sample_floor: SAMPLE_FLOOR,
  p75_budget_ms: 2500,
  p95_budget_ms: 5000,
});

export function fieldRumOutputPaths(outDir = DEFAULT_OUT_DIR) {
  return Object.fromEntries(Object.entries(OUTPUT_NAMES).map(([name, file]) => [name, join(outDir, file)]));
}

const SPECS = Object.freeze({
  browse: { route: "/browse/contracts/", metric: "content_ready_ms", surface: "browse-contracts", component: "none" },
  context: { route: "/notice/", metric: "component_ready_ms", surface: "notice", component: "notice-context" },
  primary: { route: "/notice/", metric: "content_ready_ms", surface: "notice", component: "none" },
});

function readPrior(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function adminKey() {
  const path = process.env.CITYSCROLL_ADMIN_KEY_FILE;
  if (!path) throw new Error("CITYSCROLL_ADMIN_KEY_FILE is required");
  const stats = statSync(path);
  if (!stats.isFile() || (stats.mode & 0o777) !== 0o600) {
    throw new Error("CITYSCROLL_ADMIN_KEY_FILE must be a mode-0600 regular file");
  }
  const key = readFileSync(path, "utf8").trim();
  if (!key) throw new Error("CITYSCROLL_ADMIN_KEY_FILE is empty");
  return key;
}

async function getJson(fetchImpl, url, key) {
  const response = await fetchImpl(url, { headers: { authorization: `Bearer ${key}` } });
  let body = null;
  try { body = await response.json(); } catch { /* handled below */ }
  if (!response.ok || !body || typeof body !== "object") {
    throw new Error(`production field read failed (${response.status})`);
  }
  return body;
}

function aggregateFromSeries(series, retention, field) {
  const current = series?.[field] || {};
  return {
    sampledCount: Number.isSafeInteger(current.sampled_count) ? current.sampled_count : 0,
    estimatedCount: Number.isFinite(current.estimated_count) ? current.estimated_count : null,
    windowComplete: retention?.status === "complete",
    p50Ms: current.percentiles?.p50 ?? null,
    p75Ms: current.percentiles?.p75 ?? null,
    p95Ms: current.percentiles?.p95 ?? null,
  };
}

function windowFor(retention) {
  return {
    start: retention?.requested_start || null,
    end: retention?.requested_end || null,
    status: retention?.status || "unavailable",
    fraction: retention?.window_fraction ?? null,
  };
}

function vintageFor(series, dataset) {
  return {
    dataset,
    first_observation_at: series?.first_observation_at || null,
    latest_observation_at: series?.latest_observation_at || null,
  };
}

function provenanceFor(spec, body, revision) {
  const series = body.series?.[0];
  const currentWindow = windowFor(body.retention?.current);
  return buildFieldPerformanceProvenance({
    route: spec.route,
    codeRevision: revision.slice(0, 12),
    dataVintage: vintageFor(series, DATASET),
    observationWindow: {
      start: currentWindow.start,
      end: currentWindow.end,
    },
    sampleCount: series?.current?.sampled_count ?? 0,
    queriedAt: body.generated_at,
    dataset: DATASET,
  });
}

function browseEvidence(body, provenance, priorPath) {
  const existing = { ...BROWSE_HEADER, ...readPrior(priorPath) };
  const series = body.series?.[0] || {};
  const current = series.current || {};
  const window = windowFor(body.retention?.current);
  const sufficient = current.status === "available" && current.sampled_count >= SAMPLE_FLOOR;
  const p75 = sufficient ? current.percentiles?.p75 ?? null : null;
  const p95 = sufficient ? current.percentiles?.p95 ?? null : null;
  const sloState = !sufficient ? "insufficient_sample" : p75 <= 2500 && p95 <= 5000 ? "pass" : "needs-work";
  const evidence = {
    ...existing,
    queried_at: body.generated_at,
    measurement_class: "field",
    provenance,
    primary: {
      ...existing.primary,
      label: "seven-day-production",
      window: { label: "7d", timezone: "UTC", start: window.start, end: window.end, status: window.status, fraction: window.fraction },
      first_observation_at: series.first_observation_at || null,
      latest_observation_at: series.latest_observation_at || null,
      sampled_count: current.sampled_count || 0,
      estimated_count: current.estimated_count ?? null,
      window_complete: window.status === "complete",
      p50_ms: sufficient ? current.percentiles?.p50 ?? null : null,
      p75_ms: p75,
      p95_ms: p95,
      slo_state: sloState,
      acceptance_A3: {
        sample_floor_met: (current.sampled_count || 0) >= SAMPLE_FLOOR,
        p75_within_budget: p75 != null && p75 <= 2500,
        p95_within_budget: p95 != null && p95 <= 5000,
        pass: sloState === "pass",
        note: sloState === "insufficient_sample"
          ? `Only ${current.sampled_count || 0} retained observations are available in the complete window; percentiles are withheld below the ${SAMPLE_FLOOR}-row floor.`
          : "Production field percentiles are evaluated against the p75 <= 2500 ms / p95 <= 5000 ms budgets.",
      },
    },
  };
  const validation = validateFieldPerformanceEvidence(evidence);
  if (!validation.ok) throw new Error(validation.errors.join("; "));
  return evidence;
}

function contextEvidence(body, provenance, priorPath) {
  const existing = readPrior(priorPath);
  const series = body.series?.[0] || {};
  const evidence = buildNoticeContextReadinessEvidence({
    primaryAggregate: aggregateFromSeries(series, body.retention?.current, "current"),
    windowComplete: body.retention?.current?.status === "complete",
    sampleFloor: body.sample_floor || SAMPLE_FLOOR,
    baseline: existing.baseline,
    branchObservations: [],
    provenance,
  });
  const validation = validateFieldPerformanceEvidence(evidence);
  if (!validation.ok) throw new Error(validation.errors.join("; "));
  return evidence;
}

function primaryEvidence(body, provenance, priorPath) {
  const existing = readPrior(priorPath);
  const series = body.series?.[0] || {};
  const currentWindow = body.retention?.current;
  const previousWindow = body.retention?.previous;
  const current = aggregateFromSeries(series, currentWindow, "current");
  const previous = aggregateFromSeries(series, previousWindow, "previous");
  const evidence = buildNoticePrimaryReadinessEvidence({
    beforeAggregate: previous,
    afterAggregate: current,
    beforeWindow: previousWindow ? `${previousWindow.requested_start}/${previousWindow.requested_end}` : null,
    afterWindow: currentWindow ? `${currentWindow.requested_start}/${currentWindow.requested_end}` : null,
    beforeWindowComplete: previousWindow?.status === "complete",
    afterWindowComplete: currentWindow?.status === "complete",
    sampleFloor: body.sample_floor || SAMPLE_FLOOR,
    fieldBaseline: existing.field_baseline,
    ownerCallTiming: existing.owner_call_timing,
    provenance,
  });
  const validation = validateFieldPerformanceEvidence(evidence);
  if (!validation.ok) throw new Error(validation.errors.join("; "));
  return evidence;
}

export async function captureFieldRumEvidence({
  baseUrl = process.env.CITYSCROLL_PERFORMANCE_URL || DEFAULT_BASE_URL,
  fetchImpl = globalThis.fetch,
  outDir = DEFAULT_OUT_DIR,
} = {}) {
  const outputs = fieldRumOutputPaths(outDir);
  if (typeof fetchImpl !== "function") throw new Error("fetch is required");
  const admin = adminKey();
  const health = await getJson(fetchImpl, `${baseUrl.replace(/\/$/, "")}/health`, admin);
  if (!/^[a-f0-9]{40}$/.test(health.commit || "")) throw new Error("production health did not return a code revision");
  const bodies = {};
  for (const [name, spec] of Object.entries(SPECS)) {
    const query = new URLSearchParams({ window: "7d", metric: spec.metric, surface: spec.surface, component: spec.component });
    bodies[name] = await getJson(
      fetchImpl,
      `${baseUrl.replace(/\/$/, "")}/admin/performance?${query}`,
      admin,
    );
  }
  const evidence = {
    browse: browseEvidence(bodies.browse, provenanceFor(SPECS.browse, bodies.browse, health.commit), outputs.browse),
    context: contextEvidence(bodies.context, provenanceFor(SPECS.context, bodies.context, health.commit), outputs.context),
    primary: primaryEvidence(bodies.primary, provenanceFor(SPECS.primary, bodies.primary, health.commit), outputs.primary),
  };
  writeJson(outputs.browse, evidence.browse);
  writeJson(outputs.context, evidence.context);
  writeJson(outputs.primary, evidence.primary);
  return { revision: health.commit, evidence, outputs };
}

export function parseArgs(argv = process.argv.slice(2)) {
  const args = { outDir: DEFAULT_OUT_DIR };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out") {
      const value = argv[++i];
      if (!value) throw new Error("--out requires a directory");
      args.outDir = resolve(value);
    } else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

async function main() {
  const result = await captureFieldRumEvidence({ outDir: parseArgs().outDir });
  console.log(JSON.stringify({
    source: "production field",
    out_dir: dirname(result.outputs.browse),
    code_revision: result.revision,
    browse: result.evidence.browse.primary.sampled_count,
    notice_context: result.evidence.context.primary.sampled_count,
    notice_primary: result.evidence.primary.after.sampled_count,
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`production field capture unavailable: ${error.message}`);
    process.exitCode = 1;
  });
}
