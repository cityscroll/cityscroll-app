#!/usr/bin/env node

import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildBaseline,
  buildCandidates,
  buildDriftOverlay,
  unavailableSnapshot,
} from "./lib/performance_drift.mjs";
import { evaluateDriftCoverage } from "./performance_metric_catalog.mjs";
import { readPerformanceAnalytics } from "../worker/src/lib/performance_query.mjs";
import {
  buildQueueDocument,
  emptyLedger,
  reconcileQueue,
  updateLedger,
} from "../ontology/card_queue.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const args = {
    out: resolve(ROOT, "artifacts/performance-drift"),
    baseline: null,
    ledger: null,
    generation: null,
    replay: null,
    now: null,
    sourceRun: process.env.GITHUB_RUN_ID || null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out") args.out = resolve(argv[++i]);
    else if (arg === "--baseline") args.baseline = resolve(argv[++i]);
    else if (arg === "--ledger") args.ledger = resolve(argv[++i]);
    else if (arg === "--generation") args.generation = resolve(argv[++i]);
    else if (arg === "--replay") args.replay = resolve(argv[++i]);
    else if (arg === "--now") args.now = new Date(argv[++i]);
    else if (arg === "--source-run") args.sourceRun = argv[++i];
    else if (arg === "--help" || arg === "-h") {
      console.log([
        "Usage: node tools/read_rum_drift.mjs [--out dir] [--baseline path] [--ledger path] [--now ISO]",
        "       node tools/read_rum_drift.mjs --replay rum-status.json [--now ISO]",
        "",
        "Exits 1 when an expected surface metric has reported no samples for three days, or when",
        "--generation was given and sample generation produced nothing. --replay re-checks a saved",
        "rum-status.json against the committed expected coverage without reading or writing anything.",
        "",
        "Reads each retained measurement group separately and reports them separately.",
        "To read one group on its own, use tools/read_rum_measurement_group.mjs --group <resident|synthetic>.",
      ].join("\n"));
      process.exit(0);
    } else throw new Error(`unknown argument: ${arg}`);
  }
  if (args.now && !Number.isFinite(args.now.getTime())) throw new Error("--now must be a valid ISO timestamp");
  return args;
}

function readJson(path, fallback) {
  if (!path || !existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function readSnapshot(now, trafficClass) {
  try {
    return await readPerformanceAnalytics(process.env, {
      window: "7d",
      filters: { traffic_class: trafficClass },
      group_by: ["metric_id", "surface_id"],
    }, {
      now,
      sampleFloor: process.env.RUM_MIN_SAMPLED_ROWS || 30,
      coverage: trafficClass === "production",
    });
  } catch (error) {
    // A read failure is evidence, not an enforcement signal. Keep the run
    // successful so the unavailable overlay reaches human reviewers.
    return {
      ...unavailableSnapshot(String(error?.message || "rum-read-failed"), now),
      query: { filters: { traffic_class: trafficClass }, window: "7d", group_by: ["metric_id", "surface_id"] },
    };
  }
}

function reportCoverage(gate) {
  for (const failure of gate.failures) {
    console.error(`performance coverage: ${failure}`);
    // Surfaces the named page on the workflow run summary.
    if (process.env.GITHUB_ACTIONS) console.log(`::error title=Performance coverage::${failure}`);
  }
  if (gate.status === "fail") process.exitCode = 1;
}

function replay(args) {
  const overlay = JSON.parse(readFileSync(args.replay, "utf8"));
  const gate = evaluateDriftCoverage(overlay, { now: args.now || overlay.generated_at });
  console.log(JSON.stringify({
    replayed: overlay.generated_at,
    coverage: gate.status,
    reporting: `${gate.reporting_metric_count}/${gate.expected_metric_count}`,
    silent_surfaces: gate.silent_surfaces,
    generation: gate.generation.state,
  }));
  reportCoverage(gate);
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.replay) return replay(args);
  args.now ||= new Date();
  mkdirSync(args.out, { recursive: true });
  const baseline = readJson(args.baseline, null);
  // Each measurement group is read on its own query, filtered to its own traffic
  // class. There is no read here that spans two of them.
  const [snapshot, labSnapshot, syntheticSnapshot] = await Promise.all([
    readSnapshot(args.now, "production"),
    readSnapshot(args.now, "lab"),
    readSnapshot(args.now, "synthetic"),
  ]);
  const generation = readJson(args.generation, null);
  const overlay = buildDriftOverlay(snapshot, {
    baseline,
    labSnapshot,
    syntheticSnapshot,
    generation,
    now: args.now,
    sourceRun: args.sourceRun,
  });
  const candidates = buildCandidates(overlay);
  const ledger = readJson(args.ledger, emptyLedger({ updated_at: overlay.generated_at }));
  const reconciled = reconcileQueue(candidates, ledger, {
    refresh_open: true,
    limit: 100,
  });
  const queue = buildQueueDocument({
    cards: reconciled.cards,
    dimension_metrics: {
      surfaces: overlay.surfaces.length,
      flowing_metrics: overlay.surfaces.flatMap((surface) => Object.values(surface.metrics))
        .filter((metric) => metric.data_status === "flowing").length,
      candidates: candidates.length,
    },
    skipped: reconciled.skipped,
    regressions: reconciled.regressions,
    generated_at: overlay.generated_at,
    mode: "live",
    ledger_path: args.ledger,
  });
  const nextLedger = updateLedger(ledger, reconciled.cards, { seen_at: overlay.generated_at });
  const nextBaseline = buildBaseline(overlay);
  // Shrinking coverage is the one thing this run enforces: slow pages stay a
  // human-review candidate, but a page that stopped reporting fails the job.
  const coverageGate = evaluateDriftCoverage(overlay, {
    now: args.now,
    requireGeneration: Boolean(args.generation),
  });
  const receipt = {
    schema: "cityscroll.performance.drift_receipt.v1",
    generated_at: overlay.generated_at,
    source: "rum-daily",
    source_run: overlay.source_run,
    query_status: overlay.query_status,
    lab_query_status: overlay.lab?.query_status || "unavailable",
    synthetic_query_status: overlay.synthetic?.query_status || "unavailable",
    generation_verdict: overlay.generation?.verdict || "unavailable",
    evidence_hash: overlay.evidence_hash,
    query_hash: overlay.query_hash,
    candidate_count: candidates.length,
    emitted_count: queue.stats.card_count,
    skipped_count: queue.stats.skipped,
    regressions: queue.stats.regressions,
    enforcement: overlay.enforcement,
    coverage_gate: {
      status: coverageGate.status,
      reporting_metric_count: coverageGate.reporting_metric_count,
      expected_metric_count: coverageGate.expected_metric_count,
      silent_surfaces: coverageGate.silent_surfaces,
      generation: coverageGate.generation.state,
    },
  };
  writeJson(resolve(args.out, "rum-status.json"), overlay);
  writeFileSync(resolve(args.out, "rum-candidates.jsonl"), `${reconciled.cards.map((card) => JSON.stringify(card)).join("\n")}${reconciled.cards.length ? "\n" : ""}`);
  writeJson(resolve(args.out, "queue.json"), queue);
  writeJson(resolve(args.out, "receipt.json"), receipt);
  writeJson(resolve(args.out, "coverage-gate.json"), coverageGate);
  writeJson(resolve(args.out, "baseline.json"), nextBaseline);
  if (args.ledger) writeJson(args.ledger, nextLedger);
  console.log(JSON.stringify({
    query_status: overlay.query_status,
    surfaces: overlay.surfaces.length,
    candidates: queue.stats.card_count,
    evidence_hash: overlay.evidence_hash,
    coverage: coverageGate.status,
  }));
  reportCoverage(coverageGate);
}

main().catch((error) => {
  // A read or configuration failure is not evidence that a page went quiet, so
  // it stays non-fatal. A replay has no such excuse: an unreadable input fails.
  console.error(`performance drift unavailable: ${error.message}`);
  process.exitCode = process.argv.includes("--replay") ? 1 : 0;
});
