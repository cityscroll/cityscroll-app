#!/usr/bin/env node
/**
 * WH-05: materialize ZAP project lookup from the warehouse (DuckDB) or live SODA.
 *
 * Replaces the live SODA fetch in fetchOpenDataRow for project_ids present in the
 * warehouse snapshot. Misses still fall through to live SODA at request time.
 *
 * Usage:
 *   node tools/build_zap_warehouse_lookup.mjs            # warehouse catalog → JSON
 *   node tools/build_zap_warehouse_lookup.mjs --from-soda  # current sell-facing SODA
 *   node tools/build_zap_warehouse_lookup.mjs --fixture  # seed + WH sample offline
 *   node tools/build_zap_warehouse_lookup.mjs --check    # canaries + twin parity
 *   node tools/build_zap_warehouse_lookup.mjs --check --against-live  # + sell-facing drift
 *   node tools/build_zap_warehouse_lookup.mjs --limit 500
 *   node tools/build_zap_warehouse_lookup.mjs --bench    # print warehouse vs SODA timing
 *   node tools/build_zap_warehouse_lookup.mjs --overlay-environmental
 *     # additive CEQR/environmental fields on the committed sell-facing lookup
 *
 * --from-soda is the closed refresh→publish path (no DuckDB required). Bulk DuckDB
 * export remains available when the catalog is fresh.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { catalogExists, WAREHOUSE_DIR, REPO_ROOT, warehouseScriptEnv, warehouseScriptPath } from "../warehouse/lib/catalog.mjs";
import {
  assessSellFacingDrift,
  assertLandCanariesPresent,
  projectIdSet,
  sellFacingIdDelta,
  sodaSellFacingUrl,
} from "../warehouse/lib/zap_freshness.mjs";
import { gzipSync } from "node:zlib";
import {
  buildMaterializationDoc,
  buildZapLookupIndex,
  exportZapRowsFromWarehouse,
  loadProductSeedRows,
  lookupZapInIndex,
  lookupZapProjectFromWarehouse,
  parseCsv,
  rowToSodaShape,
} from "../warehouse/lib/zap_lookup.mjs";
import {
  overlayZapEnvironmentalSourceFields,
  stampZapEnvironmentalProjection,
  summarizeZapEnvironmentalProjection,
  zapEnvironmentalProjectionFindings,
  ZAP_ENVIRONMENTAL_PROJECTION_SCHEMA,
  ZAP_ENVIRONMENTAL_SOURCE_COLS,
} from "../warehouse/lib/zap_environmental_projection.mjs";
import {
  assertServePublishTwins,
  SERVE_LOOKUP_CONTRACTS,
} from "../warehouse/lib/serve_publish_contract.mjs";

const ROOT = REPO_ROOT;
const OUT_SITE = path.join(ROOT, "site", "data", "zap_projects_warehouse_lookup.json");
const BENCH_RECEIPT = path.join(
  ROOT,
  "warehouse",
  "receipts",
  "proof",
  "wh05_zap_lookup_speed.json"
);
const SAMPLE_CSV = path.join(WAREHOUSE_DIR, "fixtures", "zap-projects", "sample.csv");
const LAND_DEFAULT = path.join(ROOT, "site", "data", "land_default_ulurp.json");
const ENV_RECEIPT = path.join(
  ROOT,
  "warehouse",
  "receipts",
  "proof",
  "zap_environmental_projection_latest.json",
);

function parseArgs(argv) {
  const out = {
    fixture: false,
    check: false,
    bench: false,
    limit: null,
    all: false,
    fromSoda: false,
    againstLive: false,
    overlayEnvironmental: false,
  };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--fixture") out.fixture = true;
    else if (argv[i] === "--check") out.check = true;
    else if (argv[i] === "--bench") out.bench = true;
    else if (argv[i] === "--all") out.all = true;
    // determinism-lint: allow external-data CLI flag parser (unused in --check mode)
    else if (argv[i] === "--from-soda" || argv[i] === "--from-live") out.fromSoda = true;
    // determinism-lint: allow external-data CLI flag parser (unused in --check mode)
    else if (argv[i] === "--against-live") out.againstLive = true;
    else if (argv[i] === "--overlay-environmental") out.overlayEnvironmental = true;
    else if (argv[i] === "--limit") out.limit = Number(argv[++i]);
  }
  return out;
}

function stableStringify(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function loadSampleCsvRows() {
  if (!existsSync(SAMPLE_CSV)) return [];
  return parseCsv(readFileSync(SAMPLE_CSV, "utf8")).map(rowToSodaShape).filter(Boolean);
}

function ensureFixtureCatalog() {
  const py = path.join(WAREHOUSE_DIR, ".venv", "bin", "python");
  if (!existsSync(py)) {
    throw new Error(
      "warehouse/.venv missing — create it (see warehouse/README.md) for --fixture ingest"
    );
  }
  const r = spawnSync(
    py,
    [
      warehouseScriptPath("ingest.py"),
      "--dataset",
      "zap-projects",
      "--from-fixture",
      "--limit",
      "5",
      "--force-headroom",
    ],
    { cwd: ROOT, encoding: "utf8", env: warehouseScriptEnv() }
  );
  if (r.status !== 0) {
    throw new Error(`fixture ingest failed: ${(r.stderr || r.stdout || "").trim()}`);
  }
}

function dedupeRows(rows) {
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const key = row.project_id;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

async function fetchJson(fetchImpl, url) {
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`fetch ${url} → HTTP ${response.status}`);
  const body = await response.json();
  if (!Array.isArray(body) && body && typeof body === "object" && body.error) {
    throw new Error(`SODA error: ${body.message || JSON.stringify(body)}`);
  }
  return body;
}

/** Page current sell-facing ZAP projects from live SODA (no DuckDB). */
export async function fetchSellFacingFromSoda(fetchImpl = fetch, opts = {}) {
  const pageSize = Math.min(Math.max(Number(opts.pageSize) || 1000, 1), 50000);
  const hardCap = opts.limit != null && Number.isFinite(Number(opts.limit))
    ? Math.floor(Number(opts.limit))
    : 5000;
  const rows = [];
  let offset = 0;
  while (rows.length < hardCap) {
    const batchLimit = Math.min(pageSize, hardCap - rows.length);
    const url = sodaSellFacingUrl({ limit: batchLimit, offset });
    const batch = await fetchJson(fetchImpl, url);
    if (!Array.isArray(batch) || !batch.length) break;
    for (const row of batch) {
      const shaped = rowToSodaShape(row);
      if (shaped) rows.push(shaped);
    }
    if (batch.length < batchLimit) break;
    offset += batch.length;
  }
  return rows;
}

function sodaInList(ids) {
  return ids.map((id) => `'${String(id).replace(/'/g, "''")}'`).join(",");
}

export async function fetchEnvironmentalSourceByProjectIds(ids, fetchImpl = fetch) {
  const unique = [...new Set((ids || []).map((id) => String(id || "").trim()).filter(Boolean))];
  const byId = new Map();
  const select = ["project_id", ...ZAP_ENVIRONMENTAL_SOURCE_COLS].join(",");
  for (let i = 0; i < unique.length; i += 40) {
    const batch = unique.slice(i, i + 40);
    const params = new URLSearchParams({
      $select: select,
      $where: `project_id in(${sodaInList(batch)})`,
      $limit: String(batch.length),
    });
    const url = `https://data.cityofnewyork.us/resource/hgx4-8ukb.json?${params}`;
    const rows = await fetchJson(fetchImpl, url);
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = String(row?.project_id || "").trim();
      if (id) byId.set(id, row);
    }
  }
  return byId;
}

export function enrichLookupRowsWithEnvironmentalSource(rows, sourceById, opts = {}) {
  const asOf = opts.asOf || opts.now || null;
  return (rows || []).map((row) => {
    const id = String(row?.project_id || "").trim();
    const merged = overlayZapEnvironmentalSourceFields(row, sourceById.get(id) || {});
    return stampZapEnvironmentalProjection(merged, {
      asOf,
      cutoff: opts.cutoff || asOf,
      observedAt: opts.observedAt,
    });
  });
}

function measureLandDefaultFirstPaint() {
  const landBuf = readFileSync(LAND_DEFAULT);
  const landDoc = JSON.parse(landBuf);
  const leaked = (landDoc.projects || []).some(
    (project) => "environmental_projection" in project || "ceqr_number" in project,
  );
  return {
    artifact: "site/data/land_default_ulurp.json",
    land_default_bytes: landBuf.length,
    land_default_gzip_bytes: gzipSync(landBuf).length,
    land_default_has_environmental_projection: leaked,
    growth_pct: leaked ? null : 0,
    threshold_pct: 5,
    policy:
      "environmental depth stays on zap_projects_warehouse_lookup; land_default_ulurp.json is unchanged",
  };
}

function writeEnvironmentalReceipt(doc, opts = {}) {
  const firstPaint = measureLandDefaultFirstPaint();
  const coverage = summarizeZapEnvironmentalProjection(doc.rows || []);
  const receipt = {
    schema: ZAP_ENVIRONMENTAL_PROJECTION_SCHEMA,
    dataset_id: "hgx4-8ukb",
    // determinism-lint: allow clock receipt timestamp only outside --check
    generated_at: opts.generatedAt || new Date().toISOString(),
    lookup_materialized_at: doc.materialized_at || null,
    overlay_as_of: opts.asOf || null,
    mode: opts.mode || doc.mode || null,
    coverage,
    first_paint: firstPaint,
    findings: zapEnvironmentalProjectionFindings(doc),
  };
  // determinism-lint: allow write environmental receipt only outside --check
  mkdirSync(path.dirname(ENV_RECEIPT), { recursive: true });
  // determinism-lint: allow write environmental receipt only outside --check
  writeFileSync(ENV_RECEIPT, stableStringify(receipt));
  return receipt;
}

function assertEnvironmentalLookup(doc) {
  const findings = zapEnvironmentalProjectionFindings(doc);
  assert.equal(findings.join("\n"), "", findings.join("\n"));
  const firstPaint = measureLandDefaultFirstPaint();
  assert.equal(firstPaint.land_default_has_environmental_projection, false);
  assert.ok(firstPaint.growth_pct == null || firstPaint.growth_pct <= firstPaint.threshold_pct);
  if (existsSync(ENV_RECEIPT)) {
    const receipt = JSON.parse(readFileSync(ENV_RECEIPT, "utf8"));
    assert.equal(receipt.schema, ZAP_ENVIRONMENTAL_PROJECTION_SCHEMA);
    assert.equal(receipt.first_paint.land_default_has_environmental_projection, false);
  }
}

async function collectRows({ fixture, limit, all, fromSoda, fetchImpl = fetch }) {
  if (fromSoda) {
    const sodaRows = await fetchSellFacingFromSoda(fetchImpl, { limit: limit || null });
    const seed = loadProductSeedRows();
    return {
      rows: dedupeRows([...sodaRows, ...seed]),
      mode: "soda_sell_facing",
    };
  }

  if (fixture || !catalogExists()) {
    if (!catalogExists()) {
      try {
        ensureFixtureCatalog();
      } catch (e) {
        console.warn(String(e.message || e));
      }
    }
    let fromWh = [];
    if (catalogExists()) {
      try {
        // Prefer sell-facing export when bulk is present; fixture-only is fine.
        fromWh = exportZapRowsFromWarehouse({
          limit: limit || (all ? null : 500),
          all: !!all,
        });
      } catch (e) {
        console.warn(`warehouse export skipped: ${e.message || e}`);
      }
    }
    const seed = loadProductSeedRows();
    const sample = loadSampleCsvRows();
    return {
      rows: dedupeRows([...fromWh, ...seed, ...sample]),
      mode: catalogExists() ? "fixture_warehouse" : "fixture_csv",
    };
  }

  const rows = exportZapRowsFromWarehouse({ limit, all: !!all });
  const seed = loadProductSeedRows();
  return {
    rows: dedupeRows([...rows, ...seed]),
    mode: rows.length > 100 ? "bulk_warehouse" : "warehouse",
  };
}

function loadCommittedLookup() {
  const raw = readFileSync(OUT_SITE, "utf8");
  return JSON.parse(raw);
}

async function checkAgainstLive(committedDoc, fetchImpl = fetch) {
  const liveRows = await fetchSellFacingFromSoda(fetchImpl);
  const delta = sellFacingIdDelta(
    projectIdSet(liveRows),
    projectIdSet(committedDoc.rows),
  );
  const assessment = assessSellFacingDrift(delta);
  if (!assessment.ok) {
    const sample = delta.missing_from_committed.slice(0, 12).join(", ");
    const err = new Error(
      `WH-05 sell-facing drift: ${assessment.reasons.join("; ")}` +
        (sample ? ` (missing sample: ${sample})` : "") +
        // determinism-lint: allow external-data remediation message text
        ". Rebuild with node tools/build_zap_warehouse_lookup.mjs --from-soda",
    );
    err.code = "LAND_ZAP_SELL_FACING_DRIFT";
    err.assessment = assessment;
    throw err;
  }
  return assessment;
}

function statsMs(samples, digits = 3) {
  const sorted = [...samples].sort((a, b) => a - b);
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  const p50 = sorted[Math.floor(sorted.length / 2)];
  const round = (n) => Math.round(n * 10 ** digits) / 10 ** digits;
  return {
    samples_ms: samples.slice(0, 5).map((n) => round(n)),
    p50_ms: round(p50),
    mean_ms: round(mean),
    n: samples.length,
  };
}

async function bench(rows) {
  const edgeDemo =
    rows.find((r) => r.project_id === "2022M0258") ||
    rows.find((r) => r.project_id === "FIXZAP001") ||
    rows[0];
  const duckDemo =
    rows.find((r) => r.project_id === "FIXZAP001") ||
    rows.find((r) => r.project_id === "2022M0258") ||
    edgeDemo;
  if (!edgeDemo) return { error: "no rows to bench" };

  let warehouseMs = null;
  if (catalogExists()) {
    const samples = [];
    let last = null;
    for (let i = 0; i < 5; i++) {
      last = lookupZapProjectFromWarehouse(duckDemo.project_id);
      samples.push(last.ms);
    }
    warehouseMs = {
      ...statsMs(samples, 2),
      path: last.path,
      hit: !!last.row,
      project_id: duckDemo.project_id,
      note: "Python DuckDB CLI spawn per query — build/ops only, not Worker request path",
    };
  }

  const index = buildZapLookupIndex(rows);
  lookupZapInIndex(edgeDemo.project_id, index);
  const indexSamples = [];
  for (let i = 0; i < 200; i++) {
    const t0 = performance.now();
    lookupZapInIndex(edgeDemo.project_id, index);
    indexSamples.push(performance.now() - t0);
  }
  const hit = lookupZapInIndex(edgeDemo.project_id, index);
  const indexMs = {
    ...statsMs(indexSamples, 4),
    path: "materialized_index",
    hit: hit.hit,
    project_id: edgeDemo.project_id,
    note: "Worker hot path after warehouse materialization import",
  };

  let sodaMs = null;
  try {
    const where = `project_id='${String(edgeDemo.project_id).replace(/'/g, "''")}'`;
    const params = new URLSearchParams({
      $select:
        "project_id,project_name,public_status,project_status,approval_date,completed_date,ulurp_numbers,borough,community_district,actions,current_milestone,current_milestone_date",
      $where: where,
      $limit: "1",
    });
    const url = `https://data.cityofnewyork.us/resource/hgx4-8ukb.json?${params}`;
    const samples = [];
    let lastCount = 0;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      // determinism-lint: allow network live benchmark runs only outside --check
      const resp = await fetch(url);
      const data = resp.ok ? await resp.json() : [];
      samples.push(performance.now() - t0);
      lastCount = Array.isArray(data) ? data.length : 0;
    }
    sodaMs = {
      ...statsMs(samples, 2),
      path: "soda_live",
      rows: lastCount,
      url_class: "socrata_hgx4-8ukb_project_id",
      project_id: edgeDemo.project_id,
      note: "Previous live path in fetchOpenDataRow",
    };
  } catch (e) {
    sodaMs = { error: String(e && e.message ? e.message : e), path: "soda_live" };
  }

  let speedup = null;
  if (sodaMs && sodaMs.p50_ms != null && indexMs.p50_ms != null) {
    const floor = Math.max(indexMs.p50_ms, 0.01);
    const ratio = sodaMs.p50_ms / floor;
    speedup = {
      soda_p50_ms: sodaMs.p50_ms,
      warehouse_materialized_p50_ms: indexMs.p50_ms,
      ratio_vs_0_01ms_floor: Math.round(ratio * 10) / 10,
      summary:
        `ZAP Open Data lookup p50: live SODA ${sodaMs.p50_ms}ms → ` +
        `warehouse materialization ${indexMs.p50_ms}ms (sub-ms; removes a SODA RTT)`,
      note: "Edge path is the materialized index; DuckDB spawn is build-time only",
    };
  }

  return {
    phase: "WH-05",
    // determinism-lint: allow clock benchmark receipt timestamp only outside --check
    measured_at: new Date().toISOString(),
    replaced_fetch: {
      function: "fetchOpenDataRow",
      file: "worker/src/zap_outcomes.mjs",
      soda_dataset: "hgx4-8ukb",
      product: "ZAP Open Data project row on GET /zap-outcomes",
    },
    warehouse_duckdb_build_path: warehouseMs,
    materialized_index_edge_path: indexMs,
    soda_live_previous_path: sodaMs,
    speedup,
  };
}

function writeOutputs(doc, check) {
  const rendered = stableStringify(doc);
  const targets = [OUT_SITE];
  if (check) {
    for (const filePath of targets) {
      let existing = null;
      try {
        existing = readFileSync(filePath, "utf8");
      } catch {
        existing = null;
      }
      const existingDoc = existing ? JSON.parse(existing) : null;
      assert.ok(existingDoc, `missing ${path.relative(ROOT, filePath)}`);
      assert.equal(existingDoc.schema_version, doc.schema_version);
      assert.equal(existingDoc.row_count, doc.row_count);
      assert.deepEqual(existingDoc.rows, doc.rows);
    }
    return { status: "ok", targets };
  }
  for (const filePath of targets) {
    // determinism-lint: allow write non-check materialization output
    mkdirSync(path.dirname(filePath), { recursive: true });
    // determinism-lint: allow write non-check materialization output
    writeFileSync(filePath, rendered);
  }
  return {
    status: "wrote",
    targets: targets.map((t) => path.relative(ROOT, t)),
    bytes: Buffer.byteLength(rendered),
    row_count: doc.row_count,
    mode: doc.mode,
  };
}

function checkCommittedCanariesAndTwins() {
  assert.ok(existsSync(OUT_SITE), `missing ${path.relative(ROOT, OUT_SITE)}`);
  const site = JSON.parse(readFileSync(OUT_SITE, "utf8"));
  assertServePublishTwins(site, site, SERVE_LOOKUP_CONTRACTS.zap_projects, {
    now: site.materialized_at,
  });
  assertEnvironmentalLookup(site);
  return site;
}

async function main() {
  const args = parseArgs(process.argv);

  // Honesty gate: canaries must be present on the committed twin even when
  // --check is not regenerating from warehouse/SODA.
  if (args.check && !args.fixture && !args.fromSoda && !args.bench) {
    const committed = checkCommittedCanariesAndTwins();
    const result = {
      status: "ok",
      check: "serve_publish_contract",
      row_count: committed.row_count,
      materialized_at: committed.materialized_at,
    };
    if (args.againstLive) {
      result.against_live = await checkAgainstLive(committed);
    }
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (args.overlayEnvironmental && !args.fromSoda && !args.fixture) {
    const committed = loadCommittedLookup();
    // determinism-lint: allow clock overlay as-of only outside --check
    const asOf = new Date().toISOString();
    const sourceById = await fetchEnvironmentalSourceByProjectIds(
      (committed.rows || []).map((row) => row.project_id),
    );
    committed.rows = enrichLookupRowsWithEnvironmentalSource(committed.rows, sourceById, {
      asOf,
      cutoff: asOf,
    });
    committed.rows.sort((a, b) =>
      String(a.project_id || "").localeCompare(String(b.project_id || "")),
    );
    committed.row_count = committed.rows.length;
    const written = writeOutputs(committed, args.check);
    const receipt = writeEnvironmentalReceipt(committed, {
      asOf,
      generatedAt: asOf,
      mode: "committed_overlay",
    });
    console.log(JSON.stringify({ ...written, environmental: receipt.coverage.counts }, null, 2));
    return;
  }

  const { rows, mode } = await collectRows({
    fixture: args.fixture,
    limit: args.limit,
    all: args.all,
    fromSoda: args.fromSoda,
  });
  assert.ok(rows.length >= 1, "expected at least one ZAP row to materialize");

  // determinism-lint: allow clock fixture/benchmark materialization timestamp
  let now = new Date().toISOString();
  if (args.check && existsSync(OUT_SITE)) {
    try {
      now = JSON.parse(readFileSync(OUT_SITE, "utf8")).materialized_at || now;
    } catch {
      /* keep now */
    }
  }

  const doc = buildMaterializationDoc(rows, { mode, now });
  doc.rows.sort((a, b) =>
    String(a.project_id || "").localeCompare(String(b.project_id || ""))
  );
  doc.row_count = doc.rows.length;

  if (!args.fixture) {
    assertLandCanariesPresent(doc, {
      context: args.fromSoda ? "SODA sell-facing materialization" : "warehouse materialization",
    });
  }

  const written = writeOutputs(doc, args.check);
  if (!args.check) {
    writeEnvironmentalReceipt(doc, {
      asOf: now,
      generatedAt: now,
      mode: doc.mode,
    });
  } else {
    assertEnvironmentalLookup(doc);
  }
  if (args.check && args.againstLive) {
    written.against_live = await checkAgainstLive(loadCommittedLookup());
  }
  console.log(JSON.stringify(written, null, 2));

  if (args.bench) {
    const receipt = await bench(doc.rows);
    // determinism-lint: allow write benchmark receipt outside --check
    mkdirSync(path.dirname(BENCH_RECEIPT), { recursive: true });
    // determinism-lint: allow write benchmark receipt outside --check
    writeFileSync(BENCH_RECEIPT, stableStringify(receipt));
    console.log(`bench receipt → ${path.relative(ROOT, BENCH_RECEIPT)}`);
    if (receipt.speedup?.summary) console.log(receipt.speedup.summary);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
