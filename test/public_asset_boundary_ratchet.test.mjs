import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_NEW_WAREHOUSE_FIXTURE_BYTES = 50 * 1024;

// Shrinking baseline allowlists for pre-existing fixtures.
// Entries may be removed as fixtures are retired or downsized, but must not grow
// and no unlisted compressed or >50 KiB warehouse fixture may be added.
const PINNED_COMPRESSED_FIXTURE_ALLOWLIST = Object.freeze([
  "test/fixtures/committee-co-service/committee_graph_lookup.json.gz",
  "test/fixtures/community_board_graph_census/community_board_meeting_index.combined.json.gz",
  "test/fixtures/near-you-location-activity/district_activity.json.gz",
  "warehouse/fixtures/agency-procurement-history/dycd-registered-contracts-2026-09-09.json.gz",
  "warehouse/fixtures/community-board-budget-register/publication-20260512.jsonl.gz",
  "warehouse/fixtures/community-board-budget-register/publication-20260630.jsonl.gz",
  "warehouse/fixtures/community-board-budget-register/publication-20270217.jsonl.gz",
  "warehouse/fixtures/land-filing-census/observation.v1.json.gz",
]);

const PINNED_LARGE_WAREHOUSE_FIXTURE_ALLOWLIST = Object.freeze([
  "warehouse/fixtures/agency-procurement-history/dycd-registered-contracts-2026-09-09.json.gz",
  "warehouse/fixtures/authority-native-procurement/mta-plan-holders/current-opportunities.html",
  "warehouse/fixtures/ceqr-project-milestone-reconciliation/source.v1.json",
  "warehouse/fixtures/city-record-agency-rules/agency_rules_history.json",
  "warehouse/fixtures/community-board-budget-register/publication-20260512.jsonl.gz",
  "warehouse/fixtures/community-board-budget-register/publication-20260630.jsonl.gz",
  "warehouse/fixtures/community-board-budget-register/publication-20270217.jsonl.gz",
  "warehouse/fixtures/community-board-hearing-context/brooklyn-cb-14.json",
  "warehouse/fixtures/community-board-payroll/fy2025_payroll_context.json",
  "warehouse/fixtures/dycd-program-sites/dycd-queens-fy2026.raw.json",
  "warehouse/fixtures/dycd-program-sites/ebkm-iyma-metadata.json",
  "warehouse/fixtures/e-designations/source.v1.json",
  "warehouse/fixtures/housing-project-activity/source.v1.json",
  "warehouse/fixtures/land-filing-census/observation.v1.json.gz",
  "warehouse/fixtures/land-use-prediction-v2/stance_backtest.v1.json",
  "warehouse/fixtures/procurement-evidence/board-request-signal-cases.json",
  "warehouse/fixtures/procurement-evidence/queens-cb12-budget-register.json",
  "warehouse/fixtures/procurement-intent-radar/shadow_mode.v1.json",
  "warehouse/fixtures/procurement-project-context/capital-ddc-project-index.json",
  "warehouse/fixtures/procurement-project-context/city-record-ddc-notices.json",
  "warehouse/fixtures/seqra-adapters/nys_dec_dart/2026-09-04-sample/raw/dataset_metadata.json",
  "warehouse/fixtures/seqra-adapters/zap_projects/2026-09-04-sample/raw/dataset_metadata.json",
  "warehouse/fixtures/seqra-institutional-signals/nyc_city_record_notices/2026-09-04-sample/raw/dataset_metadata.json",
  "warehouse/fixtures/seqra-institutional-signals/nyc_elobbyist/2026-09-04-sample/raw/dataset_metadata.json",
  "warehouse/fixtures/seqra-inventory/observation.v1.json",
]);

function listTrackedFiles(repoRoot = ROOT) {
  const raw = execFileSync("git", ["ls-files", "-z"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return raw.split("\0").filter(Boolean);
}

function safeFileSize(repoRoot, relPath) {
  try {
    const stat = lstatSync(path.join(repoRoot, relPath));
    return stat.isFile() ? stat.size : 0;
  } catch (err) {
    if (err && err.code === "ENOENT") return 0;
    throw err;
  }
}

function evaluateAssetBoundaryRatchet({
  trackedFiles,
  fileSizesByPath,
  compressedAllowlist = PINNED_COMPRESSED_FIXTURE_ALLOWLIST,
  largeWarehouseAllowlist = PINNED_LARGE_WAREHOUSE_FIXTURE_ALLOWLIST,
  maxWarehouseFixtureBytes = MAX_NEW_WAREHOUSE_FIXTURE_BYTES,
}) {
  const errors = [];

  const forbiddenExtensions = trackedFiles
    .filter((file) => {
      const lower = file.toLowerCase();
      return lower.endsWith(".parquet") || lower.endsWith(".map");
    })
    .sort();
  if (forbiddenExtensions.length > 0) {
    errors.push(`Forbidden tracked .parquet/.map files found: ${forbiddenExtensions.join(", ")}`);
  }

  const compressedAllowSet = new Set(compressedAllowlist);
  const compressedFixtures = trackedFiles
    .filter((file) => {
      const inFixtureDir = file.startsWith("warehouse/fixtures/") || file.startsWith("test/fixtures/");
      if (!inFixtureDir) return false;
      const lower = file.toLowerCase();
      return lower.endsWith(".jsonl.gz") || lower.endsWith(".json.gz");
    })
    .sort();

  const unexpectedCompressed = compressedFixtures.filter((file) => !compressedAllowSet.has(file));
  if (unexpectedCompressed.length > 0) {
    errors.push(
      `New compressed fixture(s) outside pinned baseline allowlist: ${unexpectedCompressed.join(", ")}`,
    );
  }
  if (compressedFixtures.length > compressedAllowlist.length) {
    errors.push(
      `Compressed fixture count (${compressedFixtures.length}) exceeds pinned baseline ceiling (${compressedAllowlist.length})`,
    );
  }

  const largeAllowSet = new Set(largeWarehouseAllowlist);
  const largeWarehouseFixtures = trackedFiles
    .filter((file) => file.startsWith("warehouse/fixtures/"))
    .filter((file) => (fileSizesByPath.get(file) ?? 0) > maxWarehouseFixtureBytes)
    .sort();

  const unexpectedLarge = largeWarehouseFixtures.filter((file) => !largeAllowSet.has(file));
  if (unexpectedLarge.length > 0) {
    const details = unexpectedLarge.map((file) => `${file} (${fileSizesByPath.get(file)} bytes)`);
    errors.push(
      `New >${maxWarehouseFixtureBytes} byte warehouse fixture(s) outside pinned baseline: ${details.join(", ")}`,
    );
  }
  if (largeWarehouseFixtures.length > largeWarehouseAllowlist.length) {
    errors.push(
      `Large (>50 KiB) warehouse fixture count (${largeWarehouseFixtures.length}) exceeds pinned baseline ceiling (${largeWarehouseAllowlist.length})`,
    );
  }

  return errors;
}

test("tracked repository tree contains zero .parquet or .map files", () => {
  const trackedFiles = listTrackedFiles();
  const forbidden = trackedFiles.filter((file) => {
    const lower = file.toLowerCase();
    return lower.endsWith(".parquet") || lower.endsWith(".map");
  });
  assert.deepEqual(forbidden, [], `unexpected tracked .parquet/.map files: ${forbidden.join(", ")}`);
});

test("compressed fixtures under warehouse/fixtures/ and test/fixtures/ stay within pinned shrinking allowlist", () => {
  const trackedFiles = listTrackedFiles();
  const allowSet = new Set(PINNED_COMPRESSED_FIXTURE_ALLOWLIST);
  const compressed = trackedFiles
    .filter((file) => {
      const inScope = file.startsWith("warehouse/fixtures/") || file.startsWith("test/fixtures/");
      if (!inScope) return false;
      const lower = file.toLowerCase();
      return lower.endsWith(".jsonl.gz") || lower.endsWith(".json.gz");
    })
    .sort();

  const unexpected = compressed.filter((file) => !allowSet.has(file));
  assert.deepEqual(
    unexpected,
    [],
    `new compressed fixtures are disallowed: ${unexpected.join(", ")}`,
  );
  assert.ok(
    compressed.length <= PINNED_COMPRESSED_FIXTURE_ALLOWLIST.length,
    `compressed fixture count ${compressed.length} exceeds pinned baseline ${PINNED_COMPRESSED_FIXTURE_ALLOWLIST.length}`,
  );
});

test("warehouse/fixtures/ contains zero new >50 KiB files beyond the pinned baseline", () => {
  const trackedFiles = listTrackedFiles();
  const fileSizesByPath = new Map();
  for (const file of trackedFiles) {
    if (file.startsWith("warehouse/fixtures/")) {
      fileSizesByPath.set(file, safeFileSize(ROOT, file));
    }
  }

  const errors = evaluateAssetBoundaryRatchet({ trackedFiles, fileSizesByPath });
  assert.deepEqual(errors, []);
});

test("ratchet evaluator blocks regressions and permits shrinking the baseline", () => {
  const baselineSizes = new Map(
    PINNED_LARGE_WAREHOUSE_FIXTURE_ALLOWLIST.map((file) => [file, 60 * 1024]),
  );
  const baselineFiles = [
    ...new Set([
      ...PINNED_COMPRESSED_FIXTURE_ALLOWLIST,
      ...PINNED_LARGE_WAREHOUSE_FIXTURE_ALLOWLIST,
    ]),
  ];

  // Shrinking (retiring an allowlisted compressed/large fixture) must pass.
  const shrunkFiles = baselineFiles.filter(
    (file) => file !== PINNED_COMPRESSED_FIXTURE_ALLOWLIST[0],
  );
  assert.deepEqual(
    evaluateAssetBoundaryRatchet({
      trackedFiles: shrunkFiles,
      fileSizesByPath: baselineSizes,
    }),
    [],
  );

  // Adding a .parquet or .map file anywhere must fail.
  const withForbiddenExt = evaluateAssetBoundaryRatchet({
    trackedFiles: [...baselineFiles, "warehouse/data/sample.parquet", "site/app.mjs.map"],
    fileSizesByPath: baselineSizes,
  });
  assert.ok(withForbiddenExt.some((e) => e.includes("sample.parquet")));
  assert.ok(withForbiddenExt.some((e) => e.includes("app.mjs.map")));

  // Swapping in an unlisted compressed fixture even at the same total count must fail.
  const swappedCompressed = evaluateAssetBoundaryRatchet({
    trackedFiles: [...shrunkFiles, "test/fixtures/new-suite/corpus.jsonl.gz"],
    fileSizesByPath: baselineSizes,
  });
  assert.ok(swappedCompressed.some((e) => e.includes("test/fixtures/new-suite/corpus.jsonl.gz")));

  // Adding a new >50 KiB warehouse fixture must fail.
  const enlargedSizes = new Map(baselineSizes);
  enlargedSizes.set("warehouse/fixtures/new-suite/oversized.json", 51 * 1024);
  const withNewLarge = evaluateAssetBoundaryRatchet({
    trackedFiles: [...baselineFiles, "warehouse/fixtures/new-suite/oversized.json"],
    fileSizesByPath: enlargedSizes,
  });
  assert.ok(withNewLarge.some((e) => e.includes("warehouse/fixtures/new-suite/oversized.json")));
});
