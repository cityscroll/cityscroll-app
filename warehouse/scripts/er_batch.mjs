#!/usr/bin/env node
/**
 * WH-04 ER batch CLI (identity work). Prefer the capped Python entrypoint:
 *   warehouse/.venv/bin/python warehouse/scripts/er_batch_run.py --from-fixture --limit 25
 *
 * Direct (still needs a prior headroom check for non-fixture):
 *   node warehouse/scripts/er_batch.mjs --from-fixture --limit 25
 *   node warehouse/scripts/er_batch.mjs --limit 200
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  catalogExists,
  getDataset,
  warehouseRoot,
  WAREHOUSE_DIR,
  REPO_ROOT,
} from "../lib/catalog.mjs";
import { queryWarehouse } from "../lib/query.mjs";
import {
  loadDefaultErWasm,
  normalizeErEngine,
  resolveErEngine,
} from "../../entity_resolution/index.mjs";
import {
  runErBatch,
  OCP_SOURCE_SYSTEM,
  DOING_BUSINESS_SOURCE_SYSTEM,
  ER_BATCH_VERSION,
  sqlVerifyVendorResolution,
  sqlWarehouseOcpSlice,
  pinnedOcpSnapshotFromReceipt,
  batchReportFromMetrics,
  promotionDecision,
  publicationGate,
  buildErBatchCheckpoint,
  erBatchCheckpointFindings,
  ER_BATCH_STAGE_FILES,
  OCP_BULK_PROOF_RELATIVE,
  MAX_LIVE_OCP_ROWS,
} from "../lib/er_batch.mjs";

const ROOT = REPO_ROOT;
export { MAX_LIVE_OCP_ROWS };
export const DEFAULT_ER_ENGINE = "wasm";
const OCP_SAMPLE = path.join(
  WAREHOUSE_DIR,
  "fixtures",
  "ocp-recent-contract-awards",
  "sample.csv"
);
const ER_VARIANTS = path.join(
  WAREHOUSE_DIR,
  "fixtures",
  "er-batch",
  "ocp_vendor_variants.csv"
);
const DB_FIXTURE = path.join(
  WAREHOUSE_DIR,
  "fixtures",
  "er-batch",
  "doing_business_sample.csv"
);

function parseArgs(argv) {
  const out = {
    fromFixture: false,
    limit: 200,
    force: false,
    skipMaterialize: false,
    snapshotDate: null,
    reviewReceipt: null,
    resume: false,
    engine: null,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--from-fixture") out.fromFixture = true;
    else if (a === "--force-headroom") out.force = true;
    else if (a === "--skip-materialize") out.skipMaterialize = true;
    else if (a === "--resume") out.resume = true;
    else if (a === "--limit") out.limit = Number(argv[++i]);
    else if (a === "--snapshot-date") out.snapshotDate = String(argv[++i]);
    else if (a === "--review-receipt") out.reviewReceipt = String(argv[++i]);
    else if (a === "--engine") out.engine = String(argv[++i]);
    else if (a === "--help" || a === "-h") out.help = true;
  }
  if (!Number.isFinite(out.limit) || out.limit < 1) {
    throw new Error("--limit must be a positive number");
  }
  if (!out.fromFixture && out.limit > MAX_LIVE_OCP_ROWS) {
    throw new Error(
      `--limit ${out.limit} exceeds the WH-04 live OCP cap of ${MAX_LIVE_OCP_ROWS}`
    );
  }
  return out;
}

/** Minimal CSV parser for fixture files (no quoted commas in our fixtures). */
function parseSimpleCsv(text) {
  const lines = String(text || "")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  if (lines.length < 2) return [];
  const headers = lines[0].split(",").map((h) => h.trim());
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(",").map((c) => c.trim());
    const obj = {};
    headers.forEach((h, j) => {
      obj[h] = cols[j] != null && cols[j] !== "" ? cols[j] : null;
    });
    rows.push(obj);
  }
  return rows;
}

function loadFixtureOcpRows() {
  const base = existsSync(OCP_SAMPLE)
    ? parseSimpleCsv(readFileSync(OCP_SAMPLE, "utf8"))
    : [];
  const variants = existsSync(ER_VARIANTS)
    ? parseSimpleCsv(readFileSync(ER_VARIANTS, "utf8"))
    : [];
  return [...base, ...variants];
}

function loadFixtureDoingBusiness() {
  if (!existsSync(DB_FIXTURE)) return [];
  return parseSimpleCsv(readFileSync(DB_FIXTURE, "utf8"));
}

function loadWarehouseOcp(limit) {
  if (!catalogExists()) {
    throw new Error(
      "DuckDB catalog missing. Run WH-01/WH-02 ingest or use --from-fixture."
    );
  }
  const table = getDataset(OCP_SOURCE_SYSTEM).table_name;
  return queryWarehouse(sqlWarehouseOcpSlice(table, limit));
}

function loadPinnedWarehouseSnapshot() {
  const bulkProof = path.join(ROOT, OCP_BULK_PROOF_RELATIVE);
  if (!existsSync(bulkProof)) {
    throw new Error(
      `WH-02 OCP bulk receipt missing at ${OCP_BULK_PROOF_RELATIVE}; ` +
        "WH-04 warehouse replay refuses a live API slice"
    );
  }
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(bulkProof, "utf8"));
  } catch (error) {
    throw new Error(`cannot read WH-02 OCP bulk receipt: ${error.message || error}`);
  }
  return pinnedOcpSnapshotFromReceipt(receipt, OCP_BULK_PROOF_RELATIVE);
}

function checkpointPath(stageDir) {
  return path.join(stageDir, "checkpoint.json");
}

function missingStageFiles(stageDir) {
  return ER_BATCH_STAGE_FILES.filter(
    (name) => !existsSync(path.join(stageDir, name))
  );
}

function readCheckpoint(stageDir) {
  const dest = checkpointPath(stageDir);
  if (!existsSync(dest)) return null;
  try {
    return JSON.parse(readFileSync(dest, "utf8"));
  } catch {
    return null;
  }
}

function writeCheckpoint(stageDir, checkpoint) {
  writeFileSync(
    checkpointPath(stageDir),
    `${JSON.stringify(checkpoint, null, 2)}\n`,
    "utf8"
  );
}

function loadWarehouseDoingBusiness(limit) {
  if (!catalogExists()) return [];
  let table;
  try {
    table = getDataset(DOING_BUSINESS_SOURCE_SYSTEM).table_name;
  } catch {
    return [];
  }
  // Probe existence: empty / missing view → skip quietly.
  try {
    const probe = queryWarehouse(
      `SELECT organization_name FROM ${table} LIMIT 1`
    );
    if (!probe.length) return [];
  } catch {
    return [];
  }
  const sql =
    `SELECT organization_name, ownership_structure_code, ` +
    `organization_phone, doing_business_start_date ` +
    `FROM ${table} ` +
    `WHERE organization_name IS NOT NULL AND CAST(organization_name AS VARCHAR) <> '' ` +
    `LIMIT ${Math.min(Number(limit) * 2, 2000)}`;
  try {
    return queryWarehouse(sql);
  } catch {
    return [];
  }
}

function loadWarehousePriorLinks() {
  if (!catalogExists()) return [];
  try {
    return queryWarehouse(
      `SELECT id, source_record_id, canonical_entity_id, decision, method, matcher_version
         FROM er_entity_link`
    );
  } catch {
    // The first ER run has no prior link view yet.
    return [];
  }
}

function snapshotDateUtc() {
  return new Date().toISOString().slice(0, 10);
}

function writeJsonl(filePath, rows) {
  const body = rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");
  writeFileSync(filePath, body, "utf8");
}

function readJsonl(filePath) {
  if (!existsSync(filePath)) return [];
  const text = readFileSync(filePath, "utf8").trim();
  if (!text) return [];
  return text.split(/\r?\n/).map((line) => JSON.parse(line));
}

function sha256Text(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function fixtureSnapshot(ocpRows, snap) {
  const sample = existsSync(OCP_SAMPLE) ? readFileSync(OCP_SAMPLE, "utf8") : "";
  const variants = existsSync(ER_VARIANTS) ? readFileSync(ER_VARIANTS, "utf8") : "";
  return {
    source_snapshot_hash: sha256Text(`${sample}\n${variants}`),
    source_row_count: Array.isArray(ocpRows) ? ocpRows.length : 0,
    snapshot_date: snap,
    source_receipt: path.relative(ROOT, OCP_SAMPLE),
    socrata_dataset_id: null,
    source_contract_id: OCP_SOURCE_SYSTEM,
    mode: "fixture",
  };
}

function materializeWithPython(stageDir, snap) {
  const py = path.join(WAREHOUSE_DIR, ".venv", "bin", "python");
  if (!existsSync(py)) {
    throw new Error(
      "warehouse/.venv missing — create it (see warehouse/README.md) to materialize parquet"
    );
  }
  const script = path.join(WAREHOUSE_DIR, "scripts", "materialize_er_batch.py");
  const r = spawnSync(
    py,
    [script, "--stage-dir", stageDir, "--snapshot-date", snap],
    { cwd: ROOT, encoding: "utf8" }
  );
  if (r.status !== 0) {
    throw new Error(
      `materialize_er_batch failed: ${(r.stderr || r.stdout || "").trim()}`
    );
  }
  return r.stdout.trim();
}

function writeProofReceipt(payload, { fromFixture = false } = {}) {
  const dir = fromFixture
    ? path.join(WAREHOUSE_DIR, "receipts")
    : path.join(WAREHOUSE_DIR, "receipts", "proof");
  mkdirSync(dir, { recursive: true });
  const dest = path.join(
    dir,
    fromFixture ? "wh04_er_batch_fixture.json" : "wh04_er_batch_latest.json"
  );
  writeFileSync(dest, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return dest;
}

function relativeRepoPath(filePath) {
  if (!filePath) return null;
  const absolute = path.resolve(String(filePath));
  const relative = path.relative(ROOT, absolute);
  return relative.startsWith("..") ? null : relative;
}

function loadSourceFetchReceipt(snapshotDate) {
  const candidates = [
    path.join(
      WAREHOUSE_DIR,
      "receipts",
      `${OCP_SOURCE_SYSTEM}_${snapshotDate}.json`
    ),
    path.join(
      WAREHOUSE_DIR,
      "receipts",
      "proof",
      `${OCP_SOURCE_SYSTEM}_bulk_latest.json`
    ),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const source = JSON.parse(readFileSync(candidate, "utf8"));
    if (source.snapshot_date !== snapshotDate) continue;
    return {
      receipt: path.relative(ROOT, candidate),
      observed_at: source.observed_at || null,
      snapshot_date: source.snapshot_date || null,
      source_contract_id: source.source_contract_id || OCP_SOURCE_SYSTEM,
      socrata_dataset_id: source.socrata_dataset_id || null,
      mode: source.raw?.mode || null,
      requested_row_cap: source.limit,
      fetched_row_count: source.raw?.row_count ?? null,
      http_status: source.raw?.http_status ?? null,
      elapsed_s: source.raw?.elapsed_s ?? null,
      last_modified: source.raw?.last_modified || null,
      bytes: source.raw?.bytes ?? null,
      sha256: source.raw?.sha256 || null,
      request_url: source.raw?.url || null,
      raw_path: relativeRepoPath(source.raw?.path),
    };
  }
  return null;
}

function loadQualityReview(reviewPath, { metrics, sourceFetch }) {
  if (!reviewPath) return null;
  const absolute = path.resolve(ROOT, reviewPath);
  if (!existsSync(absolute)) {
    throw new Error(`Quality review receipt not found: ${reviewPath}`);
  }
  const review = JSON.parse(readFileSync(absolute, "utf8"));
  if (review.source_raw_sha256 !== sourceFetch?.sha256) {
    throw new Error("Quality review source_raw_sha256 does not match the live source receipt");
  }
  if (review.candidate_pairs !== metrics.pair_candidates) {
    throw new Error("Quality review candidate_pairs does not match this ER run");
  }
  if (review.accepted_pair_candidates !== metrics.pair_same) {
    throw new Error("Quality review accepted_pair_candidates does not match this ER run");
  }
  if (review.ambiguous_pair_candidates !== metrics.pair_unresolved) {
    throw new Error("Quality review ambiguous_pair_candidates does not match this ER run");
  }
  return {
    receipt: path.relative(ROOT, absolute),
    ...review,
  };
}

async function main(argv = process.argv) {
  const startedNs = process.hrtime.bigint();
  const args = parseArgs(argv);
  if (args.help) {
    console.log(`WH-04 batch ER over warehouse tables

Usage:
  node warehouse/scripts/er_batch.mjs --from-fixture --limit 25
  node warehouse/scripts/er_batch.mjs --limit 200
  node warehouse/scripts/er_batch.mjs --limit 200 --resume
  node warehouse/scripts/er_batch.mjs --limit 200 --engine js

Prefer the capped runner:
  warehouse/.venv/bin/python warehouse/scripts/er_batch_run.py --from-fixture --limit 25
`);
    return 0;
  }

  const requestedEngine =
    args.engine != null
      ? normalizeErEngine(args.engine, DEFAULT_ER_ENGINE)
      : resolveErEngine(process.env, DEFAULT_ER_ENGINE);
  let adapter = null;
  let engineLoadError = null;
  if (requestedEngine !== "js") {
    try {
      adapter = await loadDefaultErWasm();
    } catch (err) {
      engineLoadError = err?.message || String(err);
    }
  }
  const engineEvents = [];

  const mode = args.fromFixture ? "fixture" : "warehouse";
  const sourceSnapshot = args.fromFixture
    ? null
    : loadPinnedWarehouseSnapshot();
  const snap =
    args.snapshotDate ||
    sourceSnapshot?.snapshot_date ||
    snapshotDateUtc();
  const warehouseQuery = args.fromFixture
    ? null
    : sqlWarehouseOcpSlice(
        getDataset(OCP_SOURCE_SYSTEM).table_name,
        args.limit
      );

  const root = warehouseRoot();
  const stageDir = path.join(
    root,
    "raw",
    "er-batch",
    `snapshot_date=${snap}`
  );
  mkdirSync(stageDir, { recursive: true });

  let ocpRows;
  let doingBusinessRows = [];
  if (args.fromFixture) {
    ocpRows = loadFixtureOcpRows();
    doingBusinessRows = loadFixtureDoingBusiness();
  }

  const pinnedSnapshot =
    sourceSnapshot || fixtureSnapshot(ocpRows || [], snap);

  let resumed = false;
  let batch;
  if (args.resume) {
    const checkpoint = readCheckpoint(stageDir);
    const resumeErrors = erBatchCheckpointFindings(checkpoint, {
      snapshot: pinnedSnapshot,
      limit: args.limit,
      missingFiles: missingStageFiles(stageDir),
    });
    if (resumeErrors.length) {
      throw new Error(
        `WH-04 --resume refused: ${resumeErrors.join("; ")}`
      );
    }
    resumed = true;
    batch = {
      entity_links: readJsonl(path.join(stageDir, "entity_link.jsonl")),
      canonical_entities: readJsonl(
        path.join(stageDir, "canonical_entity.jsonl")
      ),
      resolution_run: readJsonl(
        path.join(stageDir, "resolution_run.jsonl")
      )[0],
      pair_receipts: readJsonl(path.join(stageDir, "pair_receipt.jsonl")),
      entity_link_supersessions: readJsonl(
        path.join(stageDir, "entity_link_supersession.jsonl")
      ),
      metrics: JSON.parse(
        readFileSync(path.join(stageDir, "metrics.json"), "utf8")
      ),
      provenance: null,
    };
  } else {
    if (!args.fromFixture) {
      ocpRows = loadWarehouseOcp(args.limit);
      doingBusinessRows = loadWarehouseDoingBusiness(args.limit);
    }
    const sourceFetchPreview = args.fromFixture
      ? null
      : loadSourceFetchReceipt(snap);
    const watermarks = {
      [OCP_SOURCE_SYSTEM]: {
        snapshot_date: pinnedSnapshot.snapshot_date || snap,
        observed_at: sourceFetchPreview?.observed_at || null,
        source_sha256: pinnedSnapshot.source_snapshot_hash,
        last_modified: sourceFetchPreview?.last_modified || null,
      },
      ...(doingBusinessRows.length
        ? { [DOING_BUSINESS_SOURCE_SYSTEM]: { snapshot_date: snap } }
        : {}),
    };
    batch = runErBatch({
      ocpRows,
      doingBusinessRows,
      limit: args.fromFixture ? args.limit : null, // warehouse path already LIMITed
      scopeNote:
        mode === "fixture"
          ? "WH-04 fixture proof (OCP sample + vendor variants + optional DB sample)"
          : `WH-04 warehouse slice limit=${args.limit} snapshot=${pinnedSnapshot.source_snapshot_hash}`,
      priorEntityLinks: args.fromFixture ? [] : loadWarehousePriorLinks(),
      watermarks,
      engine: requestedEngine,
      adapter,
      engineLoadError,
      onTelemetry: (event) => engineEvents.push(event),
    });
    writeJsonl(path.join(stageDir, "entity_link.jsonl"), batch.entity_links);
    writeJsonl(
      path.join(stageDir, "canonical_entity.jsonl"),
      batch.canonical_entities
    );
    writeJsonl(path.join(stageDir, "resolution_run.jsonl"), [
      batch.resolution_run,
    ]);
    writeJsonl(path.join(stageDir, "pair_receipt.jsonl"), batch.pair_receipts);
    writeJsonl(
      path.join(stageDir, "entity_link_supersession.jsonl"),
      batch.entity_link_supersessions
    );
    writeFileSync(
      path.join(stageDir, "metrics.json"),
      `${JSON.stringify(batch.metrics, null, 2)}\n`,
      "utf8"
    );
    writeCheckpoint(
      stageDir,
      buildErBatchCheckpoint({
        snapshot: pinnedSnapshot,
        limit: args.limit,
        metrics: batch.metrics,
        query: warehouseQuery,
        created_at: new Date().toISOString(),
      })
    );
  }

  const sourceFetch = args.fromFixture ? null : loadSourceFetchReceipt(snap);
  const qualityReview = loadQualityReview(args.reviewReceipt, {
    metrics: batch.metrics,
    sourceFetch: sourceFetch
      ? { ...sourceFetch, sha256: pinnedSnapshot.source_snapshot_hash }
      : { sha256: pinnedSnapshot.source_snapshot_hash },
  });

  let materialize = null;
  if (!args.skipMaterialize) {
    const out = materializeWithPython(stageDir, snap);
    try {
      materialize = JSON.parse(out);
    } catch {
      materialize = { raw: out };
    }
  }

  // Derive multi-record stems for the proof summary (fixture / slice evidence).
  const stemCounts = new Map();
  for (const link of batch.entity_links) {
    if (link.entity_type !== "vendor" || link.decision !== "auto_link") continue;
    const id = link.canonical_entity_id;
    if (!id) continue;
    stemCounts.set(id, (stemCounts.get(id) || 0) + 1);
  }
  const multiSourceStems = {}; // code structure (not a sourced data table)
  for (const [id, n] of stemCounts) {
    if (n >= 2) {
      const short = String(id).replace(/^vendor:stem:/, "");
      multiSourceStems[short] = `${n} source_records → ${id}`;
    }
  }

  const runtimeMs = Number(process.hrtime.bigint() - startedNs) / 1_000_000;
  const promotion = promotionDecision({ limit: args.limit });
  const scoringEngine =
    batch.scoring_engine ||
    {
      requested: batch.metrics.engine_requested ?? requestedEngine,
      used: batch.metrics.engine_used ?? (resumed ? null : requestedEngine),
      fallback: batch.metrics.engine_fallback ?? false,
      fallback_count: batch.metrics.engine_fallback_count ?? 0,
      fallback_stage: batch.metrics.engine_fallback_stage ?? null,
      fallback_reason:
        batch.metrics.engine_fallback_reason ??
        (engineLoadError ? `load: ${engineLoadError}` : null),
      pairs: batch.metrics.engine_pairs ?? batch.metrics.pair_candidates ?? null,
      js_pairs: batch.metrics.engine_js_pairs ?? null,
      wasm_pairs: batch.metrics.engine_wasm_pairs ?? 0,
      oracle_checked_pairs: batch.metrics.engine_oracle_checked_pairs ?? 0,
      shadow_mismatches: batch.metrics.engine_shadow_mismatches ?? 0,
      adapter_version: batch.metrics.engine_adapter_version ?? adapter?.version ?? null,
    };
  scoringEngine.telemetry_events = engineEvents
    .map((event) => event?.event)
    .filter(Boolean);
  const receipt = {
    schema_version: 1,
    phase: "WH-04",
    title: "Batch entity-resolution over warehouse tables",
    er_batch_version: ER_BATCH_VERSION,
    mode,
    snapshot_date: snap,
    observed_at: new Date().toISOString(),
    limit: args.limit,
    live_ocp_cap: MAX_LIVE_OCP_ROWS,
    runtime_ms: runtimeMs,
    resumed,
    source_snapshot: pinnedSnapshot,
    batch_report: batchReportFromMetrics(batch.metrics, runtimeMs),
    publication_gate: publicationGate(),
    promotion,
    source_fetch: sourceFetch,
    metrics: batch.metrics,
    engine: scoringEngine.used,
    scoring_engine: scoringEngine,
    provenance: batch.provenance,
    link_supersessions: batch.entity_link_supersessions,
    resolution_run_id: batch.resolution_run?.id || null,
    stage_dir: relativeRepoPath(stageDir),
    checkpoint: relativeRepoPath(checkpointPath(stageDir)),
    materialize,
    verify_sql: "warehouse/sql/examples/er_entity_links_verify.sql",
    verify_sql_inline: sqlVerifyVendorResolution({ limit: 20 }),
    cpu_discipline: {
      single_job_lock: true,
      headroom_gate: true,
      taskpolicy_or_nice_wrap: true,
      duckdb_threads: 1,
      default_limit: 200,
      live_ocp_hard_cap: MAX_LIVE_OCP_ROWS,
      incremental: true,
      resumable: true,
    },
    reuse: {
      entity_resolution: [
        "vendorStem / VENDOR_STEM_METHOD",
        "generateCandidates (token_v0)",
        "scorePair (conventional_v2)",
        "blockAndScore Rust/WASM batch + JS oracle check",
        "canonicalAgency",
      ],
      worker_entity_link: ["buildExactStemAutoCase", "canonicalVendorIdForStem"],
    },
    what_resolved: {
      vendor_entities: batch.metrics.unique_vendor_entities,
      agency_entities: batch.metrics.unique_agency_entities,
      entity_link_rows: batch.metrics.entity_link_rows,
      pair_candidates: batch.metrics.pair_candidates,
      pair_same: batch.metrics.pair_same,
      multi_source_stems: multiSourceStems,
      cross_source_stem_hits: batch.metrics.cross_source_stem_hits,
    },
    quality_review: qualityReview,
    residual: args.fromFixture
      ? "Fixture evidence only; live-slice quality remains unmeasured."
      : "This receipt characterizes one bounded 200-row OCP slice only. Unresolved candidates remain unlinked, optional Doing Business rows reflect the currently registered warehouse snapshot, and no full-corpus safety or precision claim is inferred.",
    next_step:
      "Keep the 200-row cap. A wider or full-corpus ER run requires a separate decision and new resource and precision evidence.",
  };

  const proofPath = writeProofReceipt(receipt, { fromFixture: args.fromFixture });
  console.log(
    JSON.stringify(
      {
        ok: true,
        mode,
        snapshot_date: snap,
        metrics: batch.metrics,
        proof: path.relative(ROOT, proofPath),
        resumed,
        materialize,
      },
      null,
      2
    )
  );
  console.log("OK");
  return 0;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err?.stack || String(err));
      process.exitCode = 1;
    });
}

export {
  main,
  parseArgs,
  loadFixtureOcpRows,
  parseSimpleCsv,
  loadPinnedWarehouseSnapshot,
};
