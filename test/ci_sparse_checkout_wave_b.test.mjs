import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("ci.yml uses blobless sparse-checkout on non-data jobs (changes, worker/contract, reading-level)", () => {
  const ci = readFileSync(path.join(REPO, ".github/workflows/ci.yml"), "utf8");

  // First checkout (changes) keeps fetch-depth: 0 and skips site/data/
  assert.match(
    ci,
    /actions\/checkout@v4\n\s+with:\n\s+persist-credentials: false\n\s+fetch-depth: 0\n\s+filter: blob:none\n\s+sparse-checkout-cone-mode: false\n\s+sparse-checkout: \|\n\s+\/\*\n\s+!\/site\/data\//,
  );

  // worker/contract checkout skips heavy bulk shard directories with blobless partial clone
  assert.match(
    ci,
    /if: matrix\.family == 'worker' \|\| matrix\.family == 'contract'\n\s+with:\n\s+persist-credentials: false\n\s+filter: blob:none\n\s+sparse-checkout-cone-mode: false\n\s+sparse-checkout: \|\n\s+\/\*\n[\s\S]*?!\/site\/data\/parcel-geography\//,
  );

  // reading-level skips site/data/ completely
  assert.match(
    ci,
    /if: needs\.changes\.outputs\.unit_full == 'true' && needs\.changes\.outputs\.frontend == 'true'\n\s+with:\n\s+persist-credentials: false\n\s+filter: blob:none\n\s+sparse-checkout-cone-mode: false\n\s+sparse-checkout: \|\n\s+\/\*\n\s+!\/site\/data\//,
  );
});

test("merge-queue-audit.yml uses sparse-checkout and wires R2 migration progress reporting", () => {
  const wf = readFileSync(path.join(REPO, ".github/workflows/merge-queue-audit.yml"), "utf8");
  assert.match(wf, /filter: blob:none/);
  assert.match(wf, /sparse-checkout-cone-mode: false/);
  assert.match(wf, /!\/site\/data\//);
  assert.match(wf, /\/site\/data\/source_contracts\.json/);
  assert.match(wf, /tools\/r2_migration_progress\.mjs/);
  assert.doesNotMatch(wf, /^  (?:pull_request|merge_group|push):/m);
});
