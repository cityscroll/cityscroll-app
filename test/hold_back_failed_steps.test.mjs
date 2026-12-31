// One failed rebuild step used to stop a whole night. On December 31, 2026 exam lists that were a day too
// old skipped 31 of 48 steps, and rules, appointments, Council matters, parcels and land projects waited.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { inputsStillMissing, NON_BLOCKING_SKIP_REASONS, readRegistry, rebuildProcessExitCode, runRebuildSequence, runRebuildSequenceAsync, stepsToKeep, writeRebuildReceipt } from "../ops/first-class-refresh/rebuild-committed-read-models.mjs";
import { FAILED_STEP_REPLAY_RECEIPT, REPLAYING } from "./helpers/failed_step_replay.mjs";
import { warehouseRebuildBlockers } from "../tools/first_class_refresh.mjs";
import { movedDatasets, NIGHT_DATASETS, planHoldBack, putBackDatasets, stepDatasets, takeDatasetsAgain } from "../tools/hold_back_failed_steps.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const EXAMS = "site/data/exam_sources/list.json";
const RULES = "site/data/rules_domain_observations.json";
const BSA = "site/data/bsa_calendar.json";
const PAGES = { list: "site/data/exam_list.json", exams: "site/data/exam_pages.json", rules: "site/data/rules_pages.json", bsa: "site/data/bsa_pages.json", both: "site/data/front_page.json" };

/**
 * Five steps over three datasets. Each copies the day of what it reads; `both` reads two datasets, and `list`
 * also stamps when it ran. `exams` is built from the list.
 */
function night(run) {
  const root = mkdtempSync(path.join(tmpdir(), "failed-step-"));
  const write = (file, text) => { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), text); };
  const read = (file) => readFileSync(path.join(root, file), "utf8");
  const git = (...args) => {
    const ran = spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim();
  };
  const builder = (id, inputs, output) => write(`tools/${id}.mjs`, `import { readFileSync, writeFileSync } from "node:fs";
if ((process.env.FAIL || "").split(",").includes(${JSON.stringify(id)}) && ${JSON.stringify(inputs)}.some((file) => readFileSync(file, "utf8").includes("tonight"))) { writeFileSync(${JSON.stringify(output)}, "half written"); process.exit(1); }
writeFileSync(${JSON.stringify(output)}, ${JSON.stringify(inputs)}.map((file) => readFileSync(file, "utf8")).join("+")${id === "list" ? ' + " at " + process.hrtime.bigint()' : ""});`);
  const registry = {
    schema: "cityscroll.committed_read_model_rebuild.v1", gate_family: "none", not_rebuilt: [], verification: [],
    published_paths: [{ path: "site", reason: "fixture" }],
    rebuild_sequence: [["list", [EXAMS]], ["exams", [EXAMS], ["list"]], ["rules", [RULES]], ["bsa", [BSA]], ["both", [RULES, BSA], ["rules", "bsa"]]].map(([id, inputs, after]) => {
      builder(id, inputs, PAGES[id]);
      return { id, command: [`tools/${id}.mjs`], ...(after ? { after } : {}) };
    }),
  };
  try {
    for (const file of [EXAMS, RULES, BSA]) write(file, "last night");
    for (const [id, file] of Object.entries(PAGES)) write(file, id === "both" ? "last night+last night" : "last night");
    git("init", "-q"); git("add", "-A"); git("commit", "-qm", "last night");
    for (const file of [EXAMS, RULES, BSA]) write(file, "tonight");
    git("add", "-A");
    const reads = stepDatasets(registry, root);
    /** What the nightly script does: put back, take the tree from the index again, and run the steps again. */
    const settle = (fail, passes = 4) => {
      let state = { keep: [], hold: [], new: true };
      const seen = [];
      for (let pass = 1; pass <= passes; pass += 1) {
        const { results } = runRebuildSequence(registry, root, { ...process.env, FAIL: fail }, { keepSteps: stepsToKeep(registry, state.keep) });
        const receipt = writeRebuildReceipt(root, results, { receiptPath: ".git/receipt.json" });
        const next = planHoldBack(receipt, { ...state, reads, moved: movedDatasets(root) });
        assert.ok(state.keep.every((id) => next.keep.includes(id)) && state.hold.every((id) => next.hold.includes(id)), "nothing leaves either list");
        seen.push(next);
        if (!next.new) return { ...next, seen, receipt };
        putBackDatasets({ worktree: root, ids: next.hold.filter((id) => !state.hold.includes(id)), putBackRelease: () => ({ status: "not_published" }) });
        git("checkout", "--", ".");
        state = next;
      }
      return { ...state, seen, refused: true };
    };
    const cwd = process.cwd();
    process.chdir(root);
    try { return run({ settle, read, git, registry, root, write }); } finally { process.chdir(cwd); }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a failed step holds back its own dataset with its old date, and the others are delivered", () => night(({ settle, read, git }) => {
  const settled = settle("exams");
  assert.deepEqual([settled.keep, settled.hold], [["exams"], ["staffing-exams"]]);
  assert.deepEqual(settled.seen[0].failed, [{ step: "exams", reason: "exit 1", datasets: ["staffing-exams"], unread: [] }]);
  assert.equal(settled.seen.length, 2, "the second pass had no new failure");
  assert.deepEqual([read(EXAMS), read(PAGES.exams)], ["last night", "last night"], "the half-written page is gone too");
  // The list worked. Rebuilt with a new stamp, it would no longer be the one the kept page was made from.
  assert.equal(read(PAGES.list), "last night");
  assert.deepEqual([read(PAGES.rules), read(PAGES.bsa), read(PAGES.both)], ["tonight", "tonight", "tonight+tonight"]);
  assert.deepEqual(git("diff", "--cached", "--name-only").split("\n"), [BSA, RULES], "the exam file is not in the commit");
  assert.equal(rebuildProcessExitCode(settled.receipt), 0);
  assert.deepEqual(settled.receipt.steps.filter((step) => step.skip_reason === "kept_prior_output").map((step) => step.id), ["list", "exams"]);
}));

test("a step that reads a shared file holds all of it back, and every page built from it stays one generation", () => night(({ settle, read }) => {
  const settled = settle("both");
  assert.deepEqual([settled.keep, settled.hold], [["both"], ["rules-domain", "bsa-calendar"]]);
  // Rules and appeals go back everywhere, also on the pages whose own steps worked. Exams go ahead.
  assert.deepEqual([read(PAGES.both), read(PAGES.rules), read(PAGES.bsa), read(PAGES.exams)], ["last night+last night", "last night", "last night", "tonight"]);
}));

test("a second failure adds to what the first held back, and the passes are bounded", () => night(({ settle, git, root, read }) => {
  const tree = git("write-tree");
  const settled = settle("exams,rules");
  assert.deepEqual([settled.keep, settled.hold], [["exams", "rules"], ["staffing-exams", "rules-domain"]]);
  assert.equal(settle("bsa", 1).refused, true);
  // A night refused whole can be checked again with everything it acquired, but for a release that went back.
  assert.deepEqual(takeDatasetsAgain({ worktree: root, ids: ["staffing-exams", "bsa-calendar", "rules-domain"], tree }), ["rules-domain"]);
  assert.deepEqual([read(EXAMS), read(BSA), read(RULES)], ["tonight", "tonight", "last night"]);
}));

test("a store that keeps the night's release leaves every file where it was", () => night(({ root, read }) => {
  assert.throws(() => putBackDatasets({ worktree: root, ids: ["staffing-exams", "rules-domain"], putBackRelease: () => ({ status: "kept", reason: "store_rollback_failed" }) }), /could not be put back: store_rollback_failed/);
  assert.deepEqual([read(EXAMS), read(RULES)], ["tonight", "tonight"]);
}));

test("a step whose input was not acquired is held back like a failed one, and one that waited for it is not", async () => {
  const receipt = { steps: [{ id: "exams", status: "skipped", blocked_by: "staffing-exams" }, { id: "search", status: "skipped", blocked_by: "exams" }] };
  const plan = planHoldBack(receipt, { reads: new Map([["exams", new Set(["staffing-exams"])], ["search", new Set(["rules-domain"])]]), moved: ["rules-domain"] });
  assert.deepEqual([plan.keep, plan.hold], [["exams"], []], "a dataset the night did not move has nothing to put back");
  // The kept step runs in neither runner, although its input is still missing.
  const registry = readRegistry(ROOT);
  const one = { ...registry, not_rebuilt: [], rebuild_sequence: registry.rebuild_sequence.filter(({ id }) => id === "publication-guard") };
  const options = { keepSteps: new Set(["publication-guard"]), inputBlockers: new Map([["publication-guard", "rules-domain"]]) };
  for (const { results } of [runRebuildSequence(one, ROOT, process.env, options), await runRebuildSequenceAsync(one, ROOT, process.env, { ...options, concurrency: 2 })]) {
    assert.deepEqual(results.map(({ status, skip_reason: reason }) => [status, reason]), [["skipped", "kept_prior_output"]]);
  }
  assert.ok(NON_BLOCKING_SKIP_REASONS.has("kept_prior_output"));
});

test("an exam reading that failed holds back the exam steps, and every other step runs", () => {
  // On December 31, 2026 the City's site answered 503. The exam step was then blocked by an input that has its
  // own name, was taken for a step waiting on another, and held nothing back: 32 steps were skipped.
  const registry = readRegistry(ROOT);
  const contracts = JSON.parse(readFileSync(path.join(ROOT, "site/data/source_contracts.json"), "utf8"));
  const { acquisition_command: command } = contracts.first_class_artifacts.find(({ id }) => id === "staffing-exams");
  const blockers = warehouseRebuildBlockers(contracts, { commands: [{ kind: "acquisition", status: "failed", command }] }, registry.rebuild_sequence);
  assert.equal(blockers.get("staffing-exams"), "staffing-exams");
  const root = mkdtempSync(path.join(tmpdir(), "failed-reading-"));
  try {
    writeFileSync(path.join(root, "step.mjs"), "");
    const quiet = { ...registry, rebuild_sequence: registry.rebuild_sequence.map(({ id, after }) => ({ id, after, command: ["step.mjs"] })) };
    const pass = (keep) => {
      const kept = stepsToKeep(registry, keep);
      return { steps: runRebuildSequence(quiet, root, process.env, { keepSteps: kept, inputBlockers: inputsStillMissing(blockers, kept) }).results };
    };
    const reads = stepDatasets(registry, ROOT);
    const first = planHoldBack(pass([]), { reads, moved: ["rules-domain", "council-matters"] });
    assert.deepEqual([first.new, first.keep, first.hold], [true, ["staffing-exams"], []]);
    assert.match(first.failed[0].reason, /its input staffing-exams was not acquired/);
    assert.deepEqual(first.unread, ["staffing-exams"], "the night can name the dataset that stayed behind");
    const second = pass(first.keep);
    assert.deepEqual(second.steps.filter(({ status }) => status !== "succeeded").map(({ id }) => id).sort(), ["list-depth-closed-exams", "staffing-exams"]);
    assert.equal(planHoldBack(second, { ...first, reads, moved: ["rules-domain", "council-matters"] }).new, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a step whose input is named after a step that worked counts as failed", () => {
  const receipt = { steps: [{ id: "agency-demand-hierarchy", status: "succeeded" }, { id: "pages", status: "skipped", blocked_by: "agency-demand-hierarchy" }] };
  assert.deepEqual(planHoldBack(receipt, { reads: new Map(), moved: [] }).keep, ["pages"]);
});

test("the exam step of the real registry holds back exams alone", () => {
  const reads = stepDatasets(readRegistry(ROOT), ROOT);
  assert.deepEqual([...reads.get("staffing-exams")], ["staffing-exams"]);
  assert.deepEqual([...stepsToKeep(readRegistry(ROOT), ["staffing-exams"])], ["staffing-exams", "list-depth-closed-exams"]);
  assert.deepEqual([...reads.get("rules-semantic")], ["rules-domain"]);
  assert.deepEqual([...reads.get("legislative-matters")], ["council-matters"]);
  // The step that writes every derived file reads nearly all of them. So does what is built from its files.
  for (const id of ["staffing-exams", "rules-domain", "land-projects", "council-matters", "upcoming-council-meetings", "meetings-domain"]) {
    assert.ok(reads.get("derived-json-build-boundary").has(id), id);
  }
  const ids = NIGHT_DATASETS.map(({ id }) => id);
  assert.equal(new Set(ids).size, ids.length);
});

// The rebuild of December 31, 2026, step by step: its exam lists could not be read, and the exam step and the
// 31 behind it were skipped. Each row is a step and, for a skipped one, what it was blocked by.
const DECEMBER_31_STEPS = [
  ["publication-guard"],
  ["comment-window-refresh"],
  ["council-committee-proceedings"],
  ["person-votes-lookup"],
  ["legal-code-search"],
  ["procurement-code-manifest"],
  ["list-depth-closed-exams"],
  ["staffing-exams", "staffing-exams"],
  ["project-agency-vendor-evidence"],
  ["rules-semantic"],
  ["legislative-matters"],
  ["board-land-positions"],
  ["board-budget-requests-lookup"],
  ["board-graph-census"],
  ["council-land-links"],
  ["property-cross-domain"],
  ["property-cohort"],
  ["derived-json-build-boundary", "staffing-exams"],
  ["agency-demand-hierarchy", "derived-json-build-boundary"],
  ["agency-entity-records", "derived-json-build-boundary"],
  ["full-board-meetings", "derived-json-build-boundary"],
  ["procurement-evidence", "derived-json-build-boundary"],
  ["source-health-observations", "derived-json-build-boundary"],
  ["source-vintage-observations", "source-health-observations"],
  ["source-health-public", "source-health-observations"],
  ["refresh-report", "source-health-public"],
  ["source-contract-docs", "source-health-public"],
  ["depot-registry", "source-contract-docs"],
  ["data-source-graph", "source-contract-docs"],
  ["served-coverage-snapshot", "data-source-graph"],
  ["data-health-page", "source-health-public"],
  ["agency-identity-snapshot", "agency-entity-records"],
  ["notice-mandate-backlinks", "derived-json-build-boundary"],
  ["cross-spine-census", "derived-json-build-boundary"],
  ["land-project-map-points", "derived-json-build-boundary"],
  ["land-authority-summary", "land-project-map-points"],
  ["comparative-evaluation", "derived-json-build-boundary"],
  ["story-signal-projection", "comparative-evaluation"],
  ["institution-census-review", "derived-json-build-boundary"],
  ["capability-topology", "agency-entity-records"],
  ["integration-client", "capability-topology"],
  ["remote-mcp-receipt", "staffing-exams"],
  ["capture-site", "data-health-page"],
  ["official-colleagues-capture", "capture-site"],
  ["committee-capture-fixtures", "capture-site"],
  ["committee-members-capture", "capture-site"],
  ["board-position-capture-fixtures", "capture-site"],
  ["board-position-capture", "board-position-capture-fixtures"]
];

test("a step blocked by its own input of the same name is held back, and the 31 that waited for it run next pass", () => {
  const registry = readRegistry(ROOT);
  const order = registry.rebuild_sequence.map(({ id }) => id);
  assert.deepEqual(DECEMBER_31_STEPS.map(([id]) => id), order.filter((id) => DECEMBER_31_STEPS.some(([step]) => step === id)), "the rows are the registry's steps in its order");
  const receipt = { steps: DECEMBER_31_STEPS.map(([id, blockedBy]) => blockedBy
    ? { id, status: "skipped", blocked_by: blockedBy }
    : { id, status: "succeeded" }) };
  assert.equal(receipt.steps.filter(({ status }) => status === "skipped").length, 32);
  const plan = planHoldBack(receipt, { reads: stepDatasets(registry, ROOT), moved: ["staffing-exams"] });
  assert.deepEqual([plan.new, plan.keep, plan.hold], [true, ["staffing-exams"], ["staffing-exams"]]);
  assert.deepEqual(plan.failed, [{ step: "staffing-exams", reason: "its input staffing-exams was not acquired", datasets: ["staffing-exams"], unread: ["staffing-exams"] }]);
});

test("a dataset named like an earlier step that succeeded still holds back the step it blocked", () => night(({ registry, root, read }) => {
  // `both` reads rules and appeals; tonight its rules input could not be acquired, and the dataset is named like the step `rules`.
  const run = (keep) => runRebuildSequence(registry, root, process.env, { keepSteps: new Set(keep), inputBlockers: new Map([["both", "rules"]]) }).results;
  const receipt = writeRebuildReceipt(root, run([]), { receiptPath: ".git/receipt.json" });
  assert.deepEqual(receipt.steps.map(({ id, status }) => [id, status]), [["list", "succeeded"], ["exams", "succeeded"], ["rules", "succeeded"], ["bsa", "succeeded"], ["both", "skipped"]]);
  const plan = planHoldBack(receipt, { reads: stepDatasets(registry, root), moved: movedDatasets(root) });
  assert.deepEqual(plan.keep, ["both"]);
  assert.equal(plan.failed[0].reason, "its input rules was not acquired");
  // A step that waited for a failed step of that name is still only a wait.
  const waited = { steps: [{ id: "rules", status: "failed", exit_code: 1 }, { id: "both", status: "skipped", blocked_by: "rules" }] };
  assert.deepEqual(planHoldBack(waited, { reads: new Map(), moved: [] }).keep, ["rules"]);
  assert.equal(read(PAGES.both), "last night+last night");
}));

test("on a real night's files the checks pass with the earlier steps kept, and fail without them", { skip: process.env[REPLAYING] === "1" && "the replay is writing this receipt" }, () => {
  const { inputs, result } = JSON.parse(readFileSync(path.join(ROOT, FAILED_STEP_REPLAY_RECEIPT), "utf8"));
  assert.ok(inputs.length && inputs.every(({ sha256, bytes }) => /^[a-f0-9]{64}$/.test(sha256) && bytes > 0));
  assert.deepEqual(result.first_pass.failed, ["staffing-exams"]);
  assert.deepEqual([result.after.failed, result.after.kept], [[], ["list-depth-closed-exams", "staffing-exams"]]);
  assert.deepEqual(result.after.checks.filter(({ status }) => status !== "succeeded"), []);
  assert.deepEqual(result.before.run_again, ["list-depth-closed-exams"]);
  assert.ok(result.before.checks.some(({ failing_tests: tests }) => tests.length > 0));
  const { first_pass: first, after } = result.failed_reading;
  assert.deepEqual(first.held, ["staffing-exams"]);
  assert.ok(first.skipped > 1, "the reading stopped more steps than its own");
  assert.deepEqual([after.unfinished, after.kept], [[], ["list-depth-closed-exams", "staffing-exams"]]);
  assert.deepEqual(after.checks.filter(({ status }) => status !== "succeeded"), []);
});
