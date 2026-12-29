// The production read-back capture tools write to a scratch location (the operating system's
// temporary directory, or an explicit --out), never into the tracked docs/evidence tree.

import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_OUT_DIR,
  captureFieldRumEvidence,
  fieldRumOutputPaths,
  parseArgs as parseFieldRumArgs,
} from "../tools/capture_field_rum_evidence.mjs";
import {
  evidencePath,
  main as owedDrainMain,
  parseArgs as parseOwedDrainArgs,
} from "../tools/digest_owed_drain_observation.mjs";
import { validateFieldPerformanceEvidence } from "../site/field_performance_evidence.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function insideRepository(path) {
  const rel = relative(ROOT, resolve(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function performanceBody({ sampled, generatedAt }) {
  const window = (start, end) => ({ status: "complete", requested_start: start, requested_end: end, window_fraction: 1 });
  const aggregate = (count) => ({
    status: "available",
    sampled_count: count,
    estimated_count: count,
    percentiles: { p50: 400, p75: 900, p95: 2100 },
  });
  return {
    generated_at: generatedAt,
    sample_floor: 30,
    retention: {
      current: window("2026-09-07T00:00:00.000Z", "2026-09-14T00:00:00.000Z"),
      previous: window("2026-08-31T00:00:00.000Z", "2026-09-07T00:00:00.000Z"),
    },
    series: [{
      first_observation_at: "2026-09-07T01:00:00.000Z",
      latest_observation_at: "2026-09-13T23:00:00.000Z",
      current: aggregate(sampled),
      previous: aggregate(sampled),
    }],
  };
}

function fixtureFetch({ sampled, generatedAt }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), method: init?.method || "GET" });
    const body = String(url).endsWith("/health")
      ? { commit: "a".repeat(40), environment: "production" }
      : performanceBody({ sampled, generatedAt });
    return { ok: true, status: 200, json: async () => body };
  };
  return { fetchImpl, calls };
}

async function withAdminKeyFile(dir, run) {
  const keyFile = join(dir, "admin-key");
  writeFileSync(keyFile, "fixture-key\n");
  chmodSync(keyFile, 0o600);
  const previous = process.env.CITYSCROLL_ADMIN_KEY_FILE;
  process.env.CITYSCROLL_ADMIN_KEY_FILE = keyFile;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.CITYSCROLL_ADMIN_KEY_FILE;
    else process.env.CITYSCROLL_ADMIN_KEY_FILE = previous;
  }
}

test("field capture defaults to a scratch directory outside the repository", () => {
  assert.equal(insideRepository(DEFAULT_OUT_DIR), false);
  assert.ok(DEFAULT_OUT_DIR.startsWith(tmpdir()));
  assert.equal(parseFieldRumArgs([]).outDir, DEFAULT_OUT_DIR);
  assert.equal(parseFieldRumArgs(["--out", "/some/dir"]).outDir, resolve("/some/dir"));
  assert.throws(() => parseFieldRumArgs(["--out"]), /--out requires a directory/);
  assert.throws(() => parseFieldRumArgs(["--elsewhere"]), /unknown argument/);
  for (const path of Object.values(fieldRumOutputPaths())) assert.equal(dirname(path), DEFAULT_OUT_DIR);
});

test("field capture writes three validated read-backs into the requested directory with no earlier read-back", async () => {
  await withTempDir("field-rum-capture", async (dir) => {
    const outDir = join(dir, "out", "nested");
    const { fetchImpl, calls } = fixtureFetch({ sampled: 64, generatedAt: "2026-09-14T00:00:05.000Z" });
    const result = await withAdminKeyFile(dir, () => captureFieldRumEvidence({
      baseUrl: "https://fixture.invalid",
      fetchImpl,
      outDir,
    }));
    assert.deepEqual(result.outputs, fieldRumOutputPaths(outDir));
    assert.ok(calls.every((call) => call.method === "GET"), "the capture only reads");
    for (const [name, path] of Object.entries(result.outputs)) {
      const written = JSON.parse(readFileSync(path, "utf8"));
      assert.deepEqual(written, JSON.parse(JSON.stringify(result.evidence[name])));
      assert.deepEqual(validateFieldPerformanceEvidence(written), { ok: true, errors: [] });
      assert.equal(written.provenance.source, "production field");
    }
    const browse = result.evidence.browse;
    assert.equal(browse.schema, "cityscroll.browse_contracts_content_ready_readback.v1");
    assert.equal(browse.surface_id, "browse-contracts");
    assert.equal(browse.primary.sampled_count, 64);
    assert.equal(browse.primary.slo_state, "pass");
    assert.equal(result.evidence.context.baseline, null, "no historical baseline is invented");
    assert.equal(result.evidence.primary.field_baseline, null, "no field baseline is invented");
  });
});

test("field capture carries context forward from a read-back already in the output directory and never pads a thin sample", async () => {
  await withTempDir("field-rum-capture-prior", async (dir) => {
    const paths = fieldRumOutputPaths(dir);
    const baseline = { source: "earlier-field-snapshot", sampled_count: 68, p50_ms: 1809.5, p75_ms: 3264.1, p95_ms: 9622 };
    writeFileSync(paths.browse, JSON.stringify({ baseline, primary: { label: "stale", carried: "kept" } }));
    const { fetchImpl } = fixtureFetch({ sampled: 29, generatedAt: "2026-09-14T00:00:05.000Z" });
    const { evidence } = await withAdminKeyFile(dir, () => captureFieldRumEvidence({
      baseUrl: "https://fixture.invalid/",
      fetchImpl,
      outDir: dir,
    }));
    assert.deepEqual(evidence.browse.baseline, baseline);
    assert.equal(evidence.browse.primary.carried, "kept");
    assert.equal(evidence.browse.primary.label, "seven-day-production");
    assert.equal(evidence.browse.primary.sampled_count, 29);
    assert.equal(evidence.browse.primary.slo_state, "insufficient_sample");
    assert.equal(evidence.browse.primary.p75_ms, null);
  });
});

test("owed-drain observation defaults to a scratch file and honors --out for both phases and the check", async () => {
  assert.equal(insideRepository(evidencePath()), false);
  assert.ok(evidencePath().startsWith(tmpdir()));
  assert.equal(parseOwedDrainArgs([]).out, null);
  assert.throws(() => parseOwedDrainArgs(["--out"]), /--out requires a path/);
  await withTempDir("owed-drain-out", async (dir) => {
    const out = join(dir, "nested", "owed-drain.json");
    const backlog = {
      generated_at: "2026-09-10T13:00:00.000Z",
      summary: { subscriber_count: 1, owed_count: 4, overdue_subscriber_count: 1 },
      subscribers: [{
        subscriber_id: "subscriber:fixture",
        owed_count: 4,
        oldest_owed_at: "2026-07-01T00:00:00.000Z",
        oldest_lens: "district",
        oldest_item_id: "district:land:fixture",
        last_sent_at: "2026-09-01T13:00:00.000Z",
        last_delivery_status: "sent",
      }],
    };
    const revision = "b".repeat(40);
    await owedDrainMain(["--phase", "before", "--out", out], { backlog, sourceRevision: revision });
    assert.equal(JSON.parse(readFileSync(out, "utf8")).reads.length, 1);
    await owedDrainMain(["--phase", "after", "--out", out], {
      backlog: {
        ...backlog,
        generated_at: "2026-09-11T13:00:00.000Z",
        summary: { ...backlog.summary, owed_count: 0 },
        subscribers: [{ ...backlog.subscribers[0], owed_count: 0, last_sent_at: "2026-09-11T12:00:00.000Z" }],
      },
      sourceRevision: revision,
      health: { commit: "c".repeat(40), environment: "production" },
    });
    const checked = await owedDrainMain(["--check", "--out", out]);
    assert.deepEqual(checked.reads.map((row) => row.phase), ["before", "after"]);
    assert.equal(checked.verification.owed_count_fell, true);
  });
});

test("no capture tool names a tracked docs/evidence file as its retired default output", () => {
  const retired = [
    ["tools/capture_board_acquisition_deployed_parity.mjs", "docs/evidence/board-acquisition/deployed-parity-readback.json"],
    ["tools/capture_field_rum_evidence.mjs", "docs/evidence/browse-contracts-first-page-read-back/read-back.json"],
    ["tools/digest_owed_drain_observation.mjs", "docs/evidence/digest-owed-drain/district-owed-drain-read.json"],
  ];
  for (const [tool, path] of retired) {
    const source = readFileSync(join(ROOT, tool), "utf8");
    assert.equal(source.includes("docs/evidence/"), false, `${tool} must not write into docs/evidence`);
    assert.match(source, /tmpdir\(\)/, `${tool} defaults to the temporary directory`);
    assert.equal(existsSync(join(ROOT, path)), false, `${path} stays retired`);
  }
});
