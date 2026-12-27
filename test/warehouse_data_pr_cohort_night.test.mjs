// Pinned replay of the first warehouse delivery night that adopted an advanced
// procurement cohort. The fixtures are that night's rebuild receipt and refresh
// receipts, with the host checkout path replaced, frozen by content hash in
// replay-receipt.json. Nothing here touches the network.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { cohortInputBlockers, warehouseRebuildBlockers } from "../tools/first_class_refresh.mjs";
import { summarizeRebuildFailure } from "../tools/lib/rebuild_failure_summary.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FIXTURES = join(ROOT, "test/fixtures/warehouse_data_pr_cohort_night");
const replay = JSON.parse(readFileSync(join(FIXTURES, "replay-receipt.json"), "utf8"));
const read = (name) => JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
const refreshNames = replay.inputs.map((input) => input.path).filter((name) => name.startsWith("warehouse-"));
const refreshes = refreshNames.map(read);
const rebuild = read("first-class-rebuild-receipt.json");
const sourceContracts = JSON.parse(readFileSync(join(ROOT, "site/data/source_contracts.json"), "utf8"));
const steps = JSON.parse(readFileSync(join(ROOT, "ops/first-class-refresh/committed-read-models.json"), "utf8"))
  .rebuild_sequence;
const tail = readFileSync(join(ROOT, "ops/dagster/warehouse-data-pr.sh"), "utf8");

test("the replayed receipts are the frozen inputs", () => {
  for (const input of replay.inputs) {
    const bytes = readFileSync(join(FIXTURES, input.path));
    assert.equal(bytes.length, input.bytes, input.path);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), input.sha256, input.path);
  }
});

test("that night's Checkbook failure blocks the steps the rebuild receipt skipped at their root", () => {
  const roots = rebuild.steps
    .filter((step) => step.status === "skipped" && !rebuild.steps.some((other) => other.id === step.blocked_by))
    .map(({ id, blocked_by: input }) => ({ step: id, input }));
  assert.ok(roots.some(({ step }) => step === "procurement-crosswalk"));
  const blocked = cohortInputBlockers(sourceContracts, refreshes, steps);
  const currentSteps = new Set(steps.map((step) => step.id));
  // Retired builders stay in the frozen receipt. The live sequence only has to
  // block the skipped roots that are still rebuilt from those inputs.
  const liveRoots = roots.filter((root) => currentSteps.has(root.step));
  assert.ok(liveRoots.length > 0);
  for (const root of liveRoots) assert.ok(blocked.some((entry) => entry.step === root.step && entry.input === root.input),
    `${root.step} <- ${root.input}`);
  // pin-family-review and served-coverage-snapshot sit behind those roots.
  const skipped = new Set(rebuild.steps.filter((step) => step.status === "skipped").map((step) => step.id));
  assert.ok(skipped.has("pin-family-review") && skipped.has("served-coverage-snapshot"));
});

test("an adopted cohort is kept when its procurement inputs are not blocked", () => {
  const healed = refreshes.map((receipt) => ({
    ...receipt,
    commands: (receipt.commands || []).map((row) => row.status === "failed" && row.command[1] === "warehouse/scripts/checkbook_contracts.mjs"
      ? { ...row, status: "succeeded", exit_code: 0 } : row),
  }));
  assert.deepEqual(cohortInputBlockers(sourceContracts, healed, steps), []);
});

test("a blocker on a non-procurement input does not hold the cohort back", () => {
  const receipt = { commands: refreshes.flatMap((entry) => entry.commands || []) };
  const all = warehouseRebuildBlockers(sourceContracts, receipt, steps);
  const cohort = cohortInputBlockers(sourceContracts, refreshes, steps);
  assert.ok(cohort.length <= all.size);
  assert.ok(cohort.every(({ input }) =>
    ["contracts-registered", "procurement-spine-sources", "ocp-awards", "contracts-payments"].includes(input)));
});

test("the failure record names skipped roots, failing gates and failed refresh commands", () => {
  const { lines, headline } = summarizeRebuildFailure(rebuild, refreshes);
  const text = lines.join("\n");
  assert.match(text, /skipped \(42\)/);
  assert.match(text, /procurement-crosswalk <- procurement-spine-sources/);
  assert.match(text, /derived-json-build-boundary <- contracts-registered/);
  assert.match(text, /Gate static-standards failed: check gates: tools\/data_source_graph\.mjs --check/);
  assert.match(text, /Gate site-node failed: tests: committed JSON, report, and coverage receipt stay in lockstep/);
  assert.match(text, /Gate worker failed: tests: GET \/admin\/pin-family-verify lists the current ambiguous pairs/);
  assert.match(text, /Refresh command failed: warehouse\/scripts\/checkbook_contracts\.mjs --refresh --publish: Error \[ERR_MODULE_NOT_FOUND\]/);
  assert.match(headline, /gates failed: static-standards, site-node, worker/);
  assert.match(headline, /42 step\(s\) skipped behind procurement-spine-sources, contracts-registered/);
  // It has to survive a short output tail.
  assert.ok(text.length + headline.length < 3000, `${text.length + headline.length} characters`);
});

test("the failure record handles a rebuild that failed a step and verified nothing", () => {
  const { lines, headline } = summarizeRebuildFailure({
    steps: [{ id: "a", status: "failed", exit_code: 2 }, { id: "b", status: "skipped", blocked_by: "a" }],
  });
  assert.deepEqual(lines, [
    "Rebuild steps failed (1): a exit 2",
    "Rebuild steps skipped (1), all behind the failed steps",
  ]);
  assert.equal(headline, "1 step(s) failed; 1 step(s) skipped behind the failed steps");
});

test("the delivery tail restores pinned inputs before Checkbook runs", () => {
  const agency = tail.indexOf('refresh "$agency" "$agency_receipt"');
  const hydrate = tail.lastIndexOf("tools/hydrate_r2_inputs.mjs --disposable-tree", agency);
  const catalogs = tail.indexOf('refresh "$codes,$pin" "$catalogs_receipt"');
  assert.ok(catalogs > 0 && hydrate > catalogs && hydrate < agency,
    "the agency history refresh runs only after this night's pinned inputs are restored");
});

test("the delivery tail keeps the prior pins when the rebuild cannot carry the cohort", () => {
  const decide = tail.indexOf("tools/first_class_refresh.mjs --cohort-blockers");
  const rebuildCall = tail.indexOf('"$node" ops/first-class-refresh/rebuild-committed-read-models.mjs');
  assert.ok(decide > 0 && decide < rebuildCall, "the cohort decision is made before the rebuild");
  const block = tail.slice(decide, rebuildCall);
  for (const pin of ["$procurement_input_pin", "$notice_subject_pin", "$pinned_replay_input_pin"]) {
    assert.ok(block.includes(pin), `${pin} goes back to the committed pin`);
  }
  assert.match(block, /hydrate_contracts_awards_release\.mjs --disposable-tree/);
  assert.match(tail, /cohort_adopted=1/);
});

test("the delivery tail's failure line carries the rebuild summary", () => {
  assert.match(tail, /tools\/lib\/rebuild_failure_summary\.mjs "\$\{summary_args\[@\]\}" >&2/);
  assert.match(tail, /did not verify; refusing to publish this refresh\$\{headline:\+ \(\$headline\)\}\./);
});
