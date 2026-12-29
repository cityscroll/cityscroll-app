import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { buildCouncilLandMatterLinksLookup } from "../tools/build_council_land_matter_links.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

// A tree holding only the two published inputs. The full bridge measurement was
// retired from the repository, so the builder must not need it as a file.
function treeWithPublishedInputsOnly() {
  const root = mkdtempSync(path.join(tmpdir(), "land-links-"));
  mkdirSync(path.join(root, "site/data"), { recursive: true });
  writeFileSync(path.join(root, "site/data/meeting_outcomes_snapshot.json"), JSON.stringify({
    generated_at: "2026-12-06T10:35:06.524Z",
    record_count: 1,
    present_count: 1,
    absent_count: 0,
    records: [],
  }));
  writeFileSync(path.join(root, "site/data/zap_projects_warehouse_lookup.json"), JSON.stringify({
    materialized_at: "2026-12-10T23:16:39.443Z",
    rows: [{ project_id: "2025Q0155", project_name: "158-06 Northern Boulevard", ulurp_numbers: "C260171ZMQ" }],
  }));
  return root;
}

test("the land matter lookup builds from its published inputs alone", () => {
  const root = treeWithPublishedInputsOnly();
  try {
    const lookup = JSON.parse(buildCouncilLandMatterLinksLookup({ root }));
    assert.equal(lookup.generated_at, "2026-09-05T00:00:00.000Z");
    assert.deepEqual(lookup.source_vintage, {
      meeting_outcomes_snapshot_counts: { absent_count: 0, present_count: 1, record_count: 1 },
      meeting_outcomes_snapshot_generated_at: "2026-12-06T10:35:06.524Z",
      zap_projects_warehouse_lookup_materialized_at: "2026-12-10T23:16:39.443Z",
    });
    assert.equal(buildCouncilLandMatterLinksLookup({ root }), buildCouncilLandMatterLinksLookup({ root }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("no committed rebuild step names a builder that is not in the repository", () => {
  const registry = JSON.parse(readFileSync(path.join(ROOT, "ops/first-class-refresh/committed-read-models.json"), "utf8"));
  const tracked = new Set(execFileSync("git", ["ls-files", "tools"], { cwd: ROOT, encoding: "utf8" }).split("\n"));
  const steps = Object.values(registry).filter(Array.isArray).flat().filter((step) => step?.command);
  assert.ok(steps.some((step) => step.id === "council-land-links"));
  assert.deepEqual(steps.map((step) => step.command[0]).filter((tool) => tool.startsWith("tools/") && !tracked.has(tool)), []);
});
