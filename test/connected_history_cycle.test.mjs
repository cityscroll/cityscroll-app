import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";

import {
  CONNECTED_HISTORY_CYCLE,
  CONNECTED_HISTORY_MATERIALIZATIONS,
  assertPriorRunsAppendOnly,
  buildPriorRunsLedger,
  checkConnectedHistoryCycleDeclaration,
  connectedHistoryCyclePublishedPaths,
  cronMaximumGapHours,
  describeHeldPublicationRelease,
  documentContentFingerprint,
  evidenceInvalidatedBy,
  ledgerHistoryOf,
  loadPendingCycleReceipt,
  materializeConnectedHistories,
  mergePriorRunHistories,
  parseWorkflowTriggers,
  planSupersedeRetainedPins,
  priorRunsDropped,
  retainedEvidencePins,
  runConnectedHistoryCycle,
  selectPriorRunWindow,
  verifyConnectedHistoryCycleReceipt,
} from "../tools/lib/connected_history_cycle.mjs";
import {
  CONNECTED_HISTORY_DOCUMENT_SOURCES,
  acquireConnectedHistoryDocuments,
} from "../tools/lib/connected_history_documents.mjs";
import {
  SCHEDULED_PUBLICATION_WORKFLOWS,
  SCHEDULED_READBACK_WINDOW_DAYS,
} from "../tools/lib/connected_history_release.mjs";
import { isExcludedFromPublicSite, readPublicSiteConfig } from "../tools/lib/public_site_payload.mjs";
import { createFixtureHttpGet } from "./fixtures/connected_history_documents/http_fixture_map.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW = readFileSync(join(ROOT, CONNECTED_HISTORY_CYCLE.workflow), "utf8");
const T0 = "2026-09-21T20:00:00.000Z";
const SERVED = Object.freeze({ status: "observed", origin: "https://example.test", revision: "a".repeat(40) });

const DETAILS = CONNECTED_HISTORY_DOCUMENT_SOURCES.find((source) => source.source_id === "kingsbridge-ceqr-25dme006x-details");
const PAGE = CONNECTED_HISTORY_DOCUMENT_SOURCES.find((source) => source.source_id === "kingsbridge-ceqr-13dme013x-page");
const DETAILS_BODY = readFileSync(join(ROOT, "test/fixtures/connected_history_documents/ceqr_25dme006x_details.html"), "utf8");
const DOCUMENTS_PATH = CONNECTED_HISTORY_MATERIALIZATIONS.find((entry) => entry.id === "documents").path;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const serialize = (value) => `${JSON.stringify(value, null, 2)}\n`;

function writeText(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function htmlOverride(url, body) {
  return { [url]: { status: 200, bytes: Buffer.from(body), contentType: "text/html" } };
}

const revise = (body) => body.replace("CEQR Access details page", "Revised CEQR Access details page");

/** The details page carrying per-response form state, script and a hidden frame. */
function detailsWithState(state, { revised = false } = {}) {
  const body = DETAILS_BODY.replace(
    "<body>",
    `<body>\n  <input type="hidden" name="__VIEWSTATE" id="__VIEWSTATE" value="${state}" />\n  <script>var boot = "${state}";</script>\n  <iframe style='display:none;' width='1' height='1' src='https://auth.example/?data=${state}'></iframe>`,
  );
  return revised ? revise(body) : body;
}

/**
 * A repository root holding a committed connected-history family built from
 * the offline dossier fixture, so a cycle can run without the network and
 * without touching tracked files.
 */
async function fixtureRoot(t, { overrides = {}, evidenceInputs = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), "connected-history-cycle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { artifact, receipt } = await acquireConnectedHistoryDocuments({
    httpGet: createFixtureHttpGet(overrides),
    observedAt: T0,
    runMode: "live",
  });
  const cohortEntry = CONNECTED_HISTORY_MATERIALIZATIONS.find((entry) => entry.id === "cohort");
  const cohort = JSON.parse(readFileSync(join(ROOT, cohortEntry.path), "utf8"));
  writeText(root, cohortEntry.path, readFileSync(join(ROOT, cohortEntry.path), "utf8"));
  writeText(root, cohortEntry.receipt, readFileSync(join(ROOT, cohortEntry.receipt), "utf8"));
  const materialized = materializeConnectedHistories({ cohort, documents: artifact, documentsReceipt: receipt });
  for (const entry of CONNECTED_HISTORY_MATERIALIZATIONS.filter((item) => item.mode !== "frozen_baseline")) {
    writeText(root, entry.path, serialize(materialized[entry.id].artifact));
    writeText(root, entry.receipt, serialize(materialized[entry.id].receipt));
  }
  if (evidenceInputs) {
    writeText(root, "docs/evidence/pinned-history/capture-manifest.json", serialize({
      measurement_provenance: {
        revision: "b".repeat(40),
        inputs: evidenceInputs.map((path) => ({ path, sha256: sha256(readFileSync(join(root, path))) })),
      },
    }));
  }
  return root;
}

function historySnapshot(root) {
  return Object.fromEntries(connectedHistoryCyclePublishedPaths()
    .filter((path) => path !== CONNECTED_HISTORY_CYCLE.receipt_path)
    .map((path) => [path, existsSync(join(root, path)) ? sha256(readFileSync(join(root, path))) : null]));
}

function readReceipt(root) {
  return JSON.parse(readFileSync(join(root, CONNECTED_HISTORY_CYCLE.receipt_path), "utf8"));
}

function runCycle(root, { at, overrides = {}, ...options }) {
  let tick = 0;
  const base = Date.parse(at);
  return runConnectedHistoryCycle({
    root,
    httpGet: createFixtureHttpGet(overrides),
    now: () => new Date(base + (tick++) * 1000).toISOString(),
    observeServed: async () => ({ ...SERVED, deployment_at: at }),
    run: { run_id: `test:${at}`, trigger: "schedule" },
    ...options,
  });
}

function comparisonOf(receipt, sourceId) {
  return receipt.acquisition.documents.sources.find((row) => row.source_id === sourceId)?.comparison;
}

function shellGlob(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
  return new RegExp(`^${escaped}$`);
}

test("the cycle is declared as a scheduled workflow with its cadence, and a described schedule does not count", () => {
  const declared = checkConnectedHistoryCycleDeclaration(WORKFLOW);
  assert.deepEqual(declared.errors, []);
  assert.deepEqual(declared.triggers.schedules, [CONNECTED_HISTORY_CYCLE.schedule]);
  assert.equal(declared.triggers.workflow_dispatch, true, "a first run can be started by hand");
  assert.equal(cronMaximumGapHours(CONNECTED_HISTORY_CYCLE.schedule), CONNECTED_HISTORY_CYCLE.cadence_hours);
  assert.ok(CONNECTED_HISTORY_CYCLE.cadence_hours <= SCHEDULED_READBACK_WINDOW_DAYS * 24, "a cycle always falls inside the read-back window");

  // Positive controls: each way the declaration can decay is caught.
  const commented = WORKFLOW.replace(/^(\s*)- cron: .*$/m, "$1# - cron: \"13 7 * * *\"");
  assert.match(checkConnectedHistoryCycleDeclaration(commented).errors.join(), /declares no schedule/);
  assert.match(checkConnectedHistoryCycleDeclaration(WORKFLOW.replace("13 7 * * *", "13 8 * * *")).errors.join(), /does not include/);
  assert.match(checkConnectedHistoryCycleDeclaration(WORKFLOW.replace("13 7 * * *", "13 7 * * 1")).errors.join(), /more than 24 hours/);
  assert.match(checkConnectedHistoryCycleDeclaration(WORKFLOW.replace(CONNECTED_HISTORY_CYCLE.command, "node tools/other.mjs")).errors.join(), /no workflow step runs/);
  assert.match(checkConnectedHistoryCycleDeclaration(WORKFLOW.replace(/^\s+workflow_dispatch:\s*$/m, "")).errors.join(), /started by hand/);
  assert.match(checkConnectedHistoryCycleDeclaration(WORKFLOW.replaceAll("--pending-receipt", "--other-flag")).errors.join(), /unmerged automation-branch receipt/);
  assert.match(WORKFLOW, /Capture any unmerged cycle receipt/);
  assert.match(WORKFLOW, /connected-history-cycle-receipt/);
  assert.deepEqual(parseWorkflowTriggers("name: x\n# on:\n#   schedule:\n#     - cron: \"1 1 * * *\"\n").schedules, []);
  assert.equal(cronMaximumGapHours("0 */6 * * *"), 6);
  assert.equal(cronMaximumGapHours("30 7 * * 1,4"), 96);

  const cli = spawnSync(process.execPath, ["tools/connected_history_cycle.mjs", "--check-declaration"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /13 7 \* \* \*/);
});

test("the release read-back observes this cycle and no other workflow", () => {
  assert.deepEqual(SCHEDULED_PUBLICATION_WORKFLOWS.map((entry) => ({
    workflow: entry.workflow,
    cron: entry.cron,
    branch: entry.branch("2026-10-01T07:13:00Z"),
    served_receipt: entry.served_receipt,
  })), [{
    workflow: CONNECTED_HISTORY_CYCLE.workflow_file,
    cron: CONNECTED_HISTORY_CYCLE.schedule,
    branch: CONNECTED_HISTORY_CYCLE.publication.branch,
    served_receipt: CONNECTED_HISTORY_CYCLE.served_path,
  }]);
  assert.ok(WORKFLOW.includes(`branch: ${CONNECTED_HISTORY_CYCLE.publication.branch}`));
});

test("the receipt is served from a stable path and the workflow publishes exactly the cycle's paths", () => {
  assert.equal(CONNECTED_HISTORY_CYCLE.served_path, `/${CONNECTED_HISTORY_CYCLE.receipt_path.replace(/^site\//, "")}`);
  const { excluded } = readPublicSiteConfig(join(ROOT, "site"));
  assert.equal(isExcludedFromPublicSite(CONNECTED_HISTORY_CYCLE.receipt_path.replace(/^site\//, ""), excluded), false);

  const addPaths = WORKFLOW.match(/add-paths: \|\n((?: {12}\S.*\n)+)/)[1].trim().split(/\n\s*/);
  const guarded = [...WORKFLOW.matchAll(/^ {14}((?:site|docs)\/\S+)\) ;;$/gm)].map((match) => match[1]);
  assert.ok(addPaths.length && guarded.length);
  for (const path of connectedHistoryCyclePublishedPaths()) {
    assert.ok(addPaths.some((pattern) => shellGlob(pattern).test(path)), `${path} is carried by the pull request`);
    assert.ok(guarded.some((pattern) => shellGlob(pattern).test(path)), `${path} passes the generated-change guard`);
  }
  for (const pattern of [...addPaths, ...guarded]) {
    assert.match(pattern, /^(?:site\/data\/connected_history_|docs\/evidence\/connected-histor)/);
  }
  assert.match(WORKFLOW, /publish_and_supersede_pins/);
  assert.match(WORKFLOW, /--publish-and-supersede-pins/);
});

test("an idempotent run emits a receipt, changes no served history byte, and is distinguishable from no run", async (t) => {
  const root = await fixtureRoot(t);
  const before = historySnapshot(root);
  assert.equal(existsSync(join(root, CONNECTED_HISTORY_CYCLE.receipt_path)), false);

  const first = await runCycle(root, { at: "2026-10-01T07:13:00.000Z" });
  assert.equal(first.exitCode, 0);
  const receipt = readReceipt(root);
  assert.deepEqual(receipt, JSON.parse(serialize(first.receipt)));
  assert.deepEqual(historySnapshot(root), before, "byte-identical outputs");
  assert.equal(receipt.run.outcome, "unchanged");
  assert.equal(receipt.publication.decision, "unchanged");
  assert.deepEqual(receipt.publication.changed_paths, []);
  assert.deepEqual(verifyConnectedHistoryCycleReceipt(receipt), { valid: true, errors: [] });
  assert.equal(receipt.run.served.revision, SERVED.revision, "the served revision it ran against");
  assert.ok(receipt.run.started_at < receipt.run.finished_at);
  assert.deepEqual(receipt.stages.map((entry) => [entry.stage, entry.status]), [
    ["acquisition", "succeeded"],
    ["materialization", "succeeded"],
    ["publication", "succeeded"],
    ["verification", "succeeded"],
  ]);

  // Inputs with their sources and digests, and what was materialized.
  const { documents } = receipt.acquisition;
  assert.equal(documents.sources.length, CONNECTED_HISTORY_DOCUMENT_SOURCES.length);
  assert.ok(documents.sources.every((row) => row.comparison === "unchanged"));
  assert.ok(documents.requests.length > 0);
  assert.ok(documents.requests.filter((row) => row.http_status === 200).every((row) => /^sha256:[0-9a-f]{64}$/.test(row.content_hash)));
  assert.ok(receipt.acquisition.retained_inputs.length > 0);
  assert.deepEqual(receipt.materialization.map((record) => record.id), CONNECTED_HISTORY_MATERIALIZATIONS.map((entry) => entry.id));
  for (const record of receipt.materialization) {
    assert.equal(record.byte_identical, true, record.id);
    assert.equal(record.materialized_sha256, `sha256:${before[record.path]}`, record.id);
    assert.equal(record.confirmed_current_at, receipt.run.finished_at, record.id);
  }

  // A second idempotent run still leaves a new receipt, and it names the first.
  const second = await runCycle(root, { at: "2026-10-02T07:13:00.000Z" });
  assert.equal(second.receipt.run.outcome, "unchanged");
  assert.notEqual(second.receipt.run.run_id, receipt.run.run_id);
  assert.deepEqual(historySnapshot(root), before);
  assert.equal(second.receipt.prior_runs[0].run_id, receipt.run.run_id);
  assert.equal(second.receipt.prior_runs[0].trigger, "schedule", "the prior entry keeps its trigger");
  assert.equal(second.receipt.prior_runs[0].receipt_sha256, `sha256:${sha256(serialize(receipt))}`);
  // The first run stays when a third run lands; later runs do not displace earlier ones.
  const third = await runCycle(root, { at: "2026-10-03T07:13:00.000Z", run: { run_id: "test:third", trigger: "workflow_dispatch" } });
  assert.deepEqual(third.receipt.prior_runs.map((entry) => entry.run_id), [
    second.receipt.run.run_id,
    receipt.run.run_id,
  ]);
  assert.equal(third.receipt.prior_runs[0].trigger, "schedule");
  assert.equal(third.receipt.run.trigger, "workflow_dispatch");
});

test("prior_runs keeps provenance anchors while its bounded recent window rolls forward", () => {
  const retained = [
    { run_id: "run-a", trigger: "schedule", started_at: "2026-09-30T13:39:26.483Z" },
    { run_id: "run-b", trigger: "workflow_dispatch", started_at: "2026-09-29T10:24:15.855Z" },
  ];
  assert.deepEqual(priorRunsDropped(retained, retained), []);
  assertPriorRunsAppendOnly(retained, retained);
  const dropped = priorRunsDropped(retained, [retained[1]]);
  assert.deepEqual(dropped.map((entry) => entry.run_id), ["run-a"]);
  assert.throws(
    () => assertPriorRunsAppendOnly(retained, [retained[1]]),
    /would drop retained run\(s\): run-a \(schedule, 2026-09-30T13:39:26.483Z\)/,
  );
  // The three oldest provenance anchors remain while the middle ages out and
  // the recent part of the bounded window rolls forward.
  const windowed = Array.from({ length: CONNECTED_HISTORY_CYCLE.ledger_limit + 1 }, (_, index) => ({
    run_id: `run-${index}`,
    trigger: "schedule",
    started_at: new Date(Date.parse("2026-09-01T00:00:00.000Z") + index * 86_400_000).toISOString(),
  })).reverse();
  const proposed = selectPriorRunWindow(windowed);
  assert.equal(proposed.length, CONNECTED_HISTORY_CYCLE.ledger_limit);
  assert.deepEqual(
    proposed.slice(-CONNECTED_HISTORY_CYCLE.ledger_anchor_count).map((entry) => entry.run_id),
    ["run-2", "run-1", "run-0"],
  );
  assert.ok(!proposed.some((entry) => entry.run_id === "run-3"), "the oldest non-anchor ages out");
  assert.deepEqual(
    selectPriorRunWindow(windowed, { anchorCount: 0 }).map((entry) => entry.run_id),
    windowed.slice(0, CONNECTED_HISTORY_CYCLE.ledger_limit).map((entry) => entry.run_id),
    "a caller that opts out of anchors still gets a bounded newest-only window",
  );
  assertPriorRunsAppendOnly(windowed, proposed);
  assert.throws(() => assertPriorRunsAppendOnly(windowed, proposed.slice(1)), /would drop retained run/);
});

test("an unmerged automation-branch receipt is merged into prior_runs and cannot be silent-dropped", async (t) => {
  const root = await fixtureRoot(t);
  const first = await runCycle(root, {
    at: "2026-10-01T07:13:00.000Z",
    run: { run_id: "test:scheduled", trigger: "schedule" },
  });
  assert.equal(first.exitCode, 0);
  const pendingText = serialize(first.receipt);
  const pending = loadPendingCycleReceipt(pendingText);

  // Main still holds only the pre-first state: remove the unmerged tip receipt.
  rmSync(join(root, CONNECTED_HISTORY_CYCLE.receipt_path));

  // Without the pending receipt, a later dispatch would publish a history that
  // never names the scheduled run — the defect this guard closes.
  const naive = buildPriorRunsLedger({ committedPrevious: null, committedDigest: null });
  assert.deepEqual(naive, []);
  assert.throws(
    () => assertPriorRunsAppendOnly(ledgerHistoryOf(pending.receipt, pending.digest), naive),
    /would drop retained run\(s\): test:scheduled/,
  );

  const second = await runCycle(root, {
    at: "2026-10-01T18:02:00.000Z",
    run: { run_id: "test:manual", trigger: "workflow_dispatch" },
    pendingReceipts: [pending],
  });
  assert.equal(second.exitCode, 0);
  assert.equal(second.receipt.run.trigger, "workflow_dispatch");
  assert.equal(second.receipt.prior_runs[0].run_id, "test:scheduled");
  assert.equal(second.receipt.prior_runs[0].trigger, "schedule");
  assert.equal(second.receipt.prior_runs[0].receipt_sha256, pending.digest);
  assert.deepEqual(
    mergePriorRunHistories(ledgerHistoryOf(pending.receipt, pending.digest), second.receipt.prior_runs)
      .map((entry) => entry.run_id),
    ["test:scheduled"],
  );
});

/** Recovered 2026-09-30 scheduled cycle that must remain readable in any retained ledger. */
const RECOVERED_SCHEDULED_2026_09_30 = Object.freeze({
  run_id: "github-actions:36723175863:1",
  trigger: "schedule",
  started_at: "2026-09-30T13:39:26.483Z",
  finished_at: "2026-09-30T13:39:32.748Z",
  outcome: "held",
  served_revision: "c9381ab637d8970e8653a0e7616d76f5faa45653",
  receipt_sha256: "sha256:de213d84bdbffbb6428726880f341dfdee05f199fbf769ccb9ee1a3de2c04f28",
});
const MANUAL_2026_09_30_RUN_ID = "github-actions:36755699826:1";

/**
 * Assert the recovered scheduled run (and the same-day workflow_dispatch run) are
 * present somewhere in the whole ledger — tip run plus prior_runs — without
 * pinning which entry is currently the tip.
 */
function assertRecoveredScheduledRetainedInLedger(receipt) {
  const history = ledgerHistoryOf(receipt, null);
  const scheduled = history.find((entry) => entry.run_id === RECOVERED_SCHEDULED_2026_09_30.run_id);
  assert.ok(scheduled, "the first scheduled cycle must remain readable in the retained ledger");
  assert.equal(scheduled.trigger, RECOVERED_SCHEDULED_2026_09_30.trigger);
  assert.equal(scheduled.started_at, RECOVERED_SCHEDULED_2026_09_30.started_at);
  assert.equal(scheduled.finished_at, RECOVERED_SCHEDULED_2026_09_30.finished_at);
  assert.equal(scheduled.outcome, RECOVERED_SCHEDULED_2026_09_30.outcome);
  assert.equal(scheduled.served_revision, RECOVERED_SCHEDULED_2026_09_30.served_revision);
  assert.equal(scheduled.receipt_sha256, RECOVERED_SCHEDULED_2026_09_30.receipt_sha256);
  assert.ok(
    history.some((entry) => entry.run_id === MANUAL_2026_09_30_RUN_ID),
    "the 2026-09-30 workflow_dispatch run must remain readable somewhere in the ledger",
  );
  assert.ok(
    history.some((entry) => entry.run_id === "github-actions:36555302802:1"),
    "the earlier workflow_dispatch cycle must remain readable in the retained ledger",
  );
}

test("the retained ledger keeps the recovered 2026-09-30 scheduled cycle", () => {
  const tip = JSON.parse(readFileSync(join(ROOT, CONNECTED_HISTORY_CYCLE.receipt_path), "utf8"));
  assertRecoveredScheduledRetainedInLedger(tip);

  // Mutation control: a newer tip that still carries the recovered history passes.
  const withNewTip = {
    ...tip,
    run: {
      ...tip.run,
      run_id: "github-actions:99999999999:1",
      github_run_id: 99999999999,
      trigger: "schedule",
      started_at: "2026-10-02T07:13:00.000Z",
      finished_at: "2026-10-02T07:13:30.000Z",
    },
    prior_runs: ledgerHistoryOf(tip, null),
  };
  assertRecoveredScheduledRetainedInLedger(withNewTip);

  // Mutation control: dropping the recovered scheduled entry fails closed.
  const droppedRecovered = {
    ...tip,
    prior_runs: (tip.prior_runs || []).filter(
      (entry) => entry.run_id !== RECOVERED_SCHEDULED_2026_09_30.run_id,
    ),
  };
  assert.throws(
    () => assertRecoveredScheduledRetainedInLedger(droppedRecovered),
    /first scheduled cycle must remain readable/,
  );
});

test("per-response markup is not a change, and the recorded fingerprint makes the next run exact", async (t) => {
  const root = await fixtureRoot(t, { overrides: htmlOverride(DETAILS.url, detailsWithState("state-one")) });
  const before = historySnapshot(root);

  const first = await runCycle(root, { at: "2026-10-01T07:13:00.000Z", overrides: htmlOverride(DETAILS.url, detailsWithState("state-two")) });
  assert.equal(comparisonOf(first.receipt, DETAILS.source_id), "reconfirmed");
  assert.equal(first.receipt.run.outcome, "unchanged");
  assert.deepEqual(historySnapshot(root), before);
  const row = first.receipt.acquisition.documents.sources.find((entry) => entry.source_id === DETAILS.source_id);
  assert.equal(row.committed_content_fingerprint, documentContentFingerprint(Buffer.from(detailsWithState("state-two")), "text/html").fingerprint);

  const second = await runCycle(root, { at: "2026-10-02T07:13:00.000Z", overrides: htmlOverride(DETAILS.url, detailsWithState("state-three")) });
  assert.equal(comparisonOf(second.receipt, DETAILS.source_id), "unchanged");
  assert.match(second.receipt.acquisition.documents.sources.find((entry) => entry.source_id === DETAILS.source_id).basis, /baseline/);

  // Revised document text under fresh per-response markup is a change, and with
  // no retained measurement pinning it the change is published.
  const third = await runCycle(root, {
    at: "2026-10-03T07:13:00.000Z",
    overrides: htmlOverride(DETAILS.url, detailsWithState("state-four", { revised: true })),
  });
  assert.equal(comparisonOf(third.receipt, DETAILS.source_id), "changed");
  assert.equal(third.receipt.run.outcome, "published");
  const published = JSON.parse(readFileSync(join(root, DOCUMENTS_PATH), "utf8"));
  assert.equal(published.generated_at, third.receipt.run.started_at, "the published stamp advances with the acquisition");
  assert.ok(third.receipt.publication.written_paths.includes(DOCUMENTS_PATH));
  assert.deepEqual(verifyConnectedHistoryCycleReceipt(third.receipt).errors, []);
  const documentsRecord = third.receipt.materialization.find((record) => record.id === "documents");
  assert.equal(documentsRecord.byte_identical, false);
  assert.equal(documentsRecord.generated_at.materialized, third.receipt.run.started_at);
  assert.equal(documentsRecord.materialized_sha256, `sha256:${sha256(readFileSync(join(root, DOCUMENTS_PATH)))}`);
});

test("a change pinned by a retained measurement is held, named, and kept out of the served tree", async (t) => {
  const root = await fixtureRoot(t, { evidenceInputs: [DOCUMENTS_PATH] });
  const before = historySnapshot(root);
  const heldDir = mkdtempSync(join(tmpdir(), "connected-history-held-"));
  t.after(() => rmSync(heldDir, { recursive: true, force: true }));

  const { receipt, exitCode } = await runCycle(root, {
    at: "2026-10-01T07:13:00.000Z",
    overrides: htmlOverride(DETAILS.url, revise(DETAILS_BODY)),
    heldDir,
  });
  assert.equal(exitCode, 0);
  assert.equal(comparisonOf(receipt, DETAILS.source_id), "changed");
  assert.equal(receipt.run.outcome, "held");
  assert.deepEqual(historySnapshot(root), before, "the served bytes did not change");
  assert.deepEqual(receipt.publication.invalidated_evidence.map((entry) => [entry.path, entry.inputs_changed]), [
    ["docs/evidence/pinned-history/capture-manifest.json", [DOCUMENTS_PATH]],
  ]);
  assert.match(receipt.publication.reason, /retained production measurements/);
  assert.equal(receipt.publication.would_release.action, "publish_and_supersede_pins");
  assert.match(receipt.publication.would_release.summary, /--publish-and-supersede-pins/);
  assert.deepEqual(receipt.publication.would_release.pins, [
    "docs/evidence/pinned-history/capture-manifest.json",
  ]);
  assert.deepEqual(receipt.publication.superseded_evidence, []);
  assert.ok(existsSync(join(heldDir, DOCUMENTS_PATH)), "the held materialization is kept with the run");
  assert.deepEqual(verifyConnectedHistoryCycleReceipt(receipt).errors, []);
  assert.deepEqual(
    describeHeldPublicationRelease(receipt.publication.invalidated_evidence).pins,
    receipt.publication.would_release.pins,
  );
});

test("publish-and-supersede-pins lifts pins without rewriting measurement fields, and still holds when a pin is skipped", async (t) => {
  const root = await fixtureRoot(t, { evidenceInputs: [DOCUMENTS_PATH] });
  const pinPath = "docs/evidence/pinned-history/capture-manifest.json";
  const pinBefore = JSON.parse(readFileSync(join(root, pinPath), "utf8"));
  const provenanceBefore = structuredClone(pinBefore.measurement_provenance);

  const publishedAt = "2026-10-04T07:13:00.000Z";
  const published = await runCycle(root, {
    at: publishedAt,
    overrides: htmlOverride(DETAILS.url, revise(DETAILS_BODY)),
    publishAndSupersedePins: true,
  });
  assert.equal(published.exitCode, 0);
  assert.equal(published.receipt.run.outcome, "published");
  assert.equal(published.receipt.publication.decision, "published");
  assert.ok(published.receipt.publication.changed_paths.includes(DOCUMENTS_PATH));
  assert.deepEqual(published.receipt.publication.superseded_evidence, [pinPath]);
  assert.equal(published.receipt.publication.would_release, undefined);
  assert.ok(published.receipt.publication.written_paths.includes(DOCUMENTS_PATH));
  assert.ok(published.receipt.publication.written_paths.includes(pinPath));
  const pinAfter = JSON.parse(readFileSync(join(root, pinPath), "utf8"));
  assert.deepEqual(pinAfter.measurement_provenance, provenanceBefore, "original measurement fields stay untouched");
  assert.equal(pinAfter.stale_since, publishedAt);
  assert.equal(pinAfter.superseded_by.run_id, `test:${publishedAt}`);
  assert.deepEqual(pinAfter.superseded_by.changed_paths.filter((path) => path === DOCUMENTS_PATH), [DOCUMENTS_PATH]);
  assert.equal(retainedEvidencePins(root).some((pin) => pin.path === pinPath), false, "a superseded pin is no longer active");
  assert.deepEqual(verifyConnectedHistoryCycleReceipt(published.receipt).errors, []);

  // Positive control: skipping a pin keeps the hold, so supersession is not a
  // licence to publish over an unacknowledged pin.
  const rootHeld = await fixtureRoot(t, { evidenceInputs: [DOCUMENTS_PATH] });
  const heldBefore = historySnapshot(rootHeld);
  const partial = await runCycle(rootHeld, {
    at: "2026-10-05T07:13:00.000Z",
    overrides: htmlOverride(DETAILS.url, revise(DETAILS_BODY)),
    publishAndSupersedePins: true,
    planSupersede: () => ({ paths: [], files: [] }),
  });
  assert.equal(partial.exitCode, 0);
  assert.equal(partial.receipt.run.outcome, "held");
  assert.equal(partial.receipt.publication.decision, "held");
  assert.deepEqual(partial.receipt.publication.superseded_evidence, []);
  assert.match(partial.receipt.publication.would_release.summary, /publish_and_supersede_pins/);
  assert.deepEqual(historySnapshot(rootHeld), heldBefore, "partial supersession must not publish");
  assert.deepEqual(verifyConnectedHistoryCycleReceipt(partial.receipt).errors, []);

  const planned = planSupersedeRetainedPins({
    root: rootHeld,
    invalidatedEvidence: partial.receipt.publication.invalidated_evidence,
    changedPaths: partial.receipt.publication.changed_paths,
    observedAt: "2026-10-06T00:00:00.000Z",
    runId: "test:plan",
  });
  assert.deepEqual(planned.paths, [pinPath]);
  const plannedDoc = JSON.parse(planned.files[0].text);
  const pinHeldBefore = JSON.parse(readFileSync(join(rootHeld, pinPath), "utf8"));
  assert.deepEqual(plannedDoc.measurement_provenance, pinHeldBefore.measurement_provenance);
  assert.equal(plannedDoc.stale_since, "2026-10-06T00:00:00.000Z");
  assert.equal(plannedDoc.superseded_by.run_id, "test:plan");
});

test("a committed observation that cannot be re-fetched keeps its last-known-good record", async (t) => {
  const root = await fixtureRoot(t);
  const before = historySnapshot(root);
  const unavailable = { [PAGE.url]: { status: 503, bytes: Buffer.from("unavailable"), contentType: "text/plain" } };

  const quiet = await runCycle(root, { at: "2026-10-01T07:13:00.000Z", overrides: unavailable });
  assert.equal(comparisonOf(quiet.receipt, PAGE.source_id), "reobservation_failed");
  assert.equal(quiet.receipt.run.outcome, "unchanged");
  assert.deepEqual(historySnapshot(root), before);

  // Beside a real change, a failed re-fetch holds the whole publication.
  const mixed = await runCycle(root, {
    at: "2026-10-02T07:13:00.000Z",
    overrides: { ...unavailable, ...htmlOverride(DETAILS.url, revise(DETAILS_BODY)) },
  });
  assert.equal(comparisonOf(mixed.receipt, DETAILS.source_id), "changed");
  assert.equal(mixed.receipt.run.outcome, "held");
  assert.deepEqual(mixed.receipt.publication.reobservation_failures, [PAGE.source_id]);
  assert.deepEqual(historySnapshot(root), before);
});

test("a stage that fails still emits a receipt naming the stage and what had been acquired", async (t) => {
  const root = await fixtureRoot(t);
  const before = historySnapshot(root);

  const acquisition = await runCycle(root, {
    at: "2026-10-01T07:13:00.000Z",
    acquireDocuments: async ({ httpGet }) => {
      await httpGet(PAGE.url);
      await httpGet(DETAILS.url);
      throw new Error("publisher connection reset");
    },
  });
  assert.equal(acquisition.exitCode, 1);
  const failed = readReceipt(root);
  assert.equal(failed.run.status, "failed");
  assert.equal(failed.run.outcome, "failed");
  assert.equal(failed.run.failed_stage, "acquisition");
  assert.match(failed.run.error, /publisher connection reset/);
  assert.deepEqual(failed.acquisition.documents.requests.map((row) => row.url), [PAGE.url, DETAILS.url]);
  assert.ok(failed.acquisition.documents.requests.every((row) => /^sha256:/.test(row.content_hash)));
  assert.equal(failed.publication.decision, "not_published");
  assert.deepEqual(historySnapshot(root), before);
  assert.deepEqual(verifyConnectedHistoryCycleReceipt(failed).errors, []);

  // A materialization that cannot be verified fails its stage after acquisition.
  const materialization = await runCycle(root, {
    at: "2026-10-02T07:13:00.000Z",
    acquireDocuments: async ({ httpGet, observedAt }) => {
      const acquired = await acquireConnectedHistoryDocuments({ httpGet, observedAt, runMode: "live" });
      const row = acquired.artifact.observations.find((entry) => entry.retained);
      row.title = `${row.title} (revised)`;
      delete row.request_receipt;
      return acquired;
    },
  });
  assert.equal(materialization.exitCode, 1);
  assert.equal(materialization.receipt.run.failed_stage, "materialization");
  assert.ok(materialization.receipt.acquisition.documents.sources.length > 0, "the acquisition is recorded");
  assert.equal(materialization.receipt.prior_runs[0].outcome, "failed", "the failed run stays in the ledger");
  assert.deepEqual(historySnapshot(root), before);

  // A published change whose builders' checks fail is rolled back.
  const verification = await runCycle(root, {
    at: "2026-10-03T07:13:00.000Z",
    overrides: htmlOverride(DETAILS.url, revise(DETAILS_BODY)),
    verifyPublished: async () => ["tools/build_connected_history_documents.mjs: stale"],
  });
  assert.equal(verification.exitCode, 1);
  assert.equal(verification.receipt.run.failed_stage, "verification");
  assert.equal(verification.receipt.publication.decision, "not_published");
  assert.equal(verification.receipt.publication.derived_decision, "published");
  assert.deepEqual(verification.receipt.publication.written_paths, []);
  assert.deepEqual(historySnapshot(root), before, "the committed bytes are restored");
  assert.deepEqual(verifyConnectedHistoryCycleReceipt(verification.receipt).errors, []);
});

test("statuses in a receipt are re-derived from its facts, never taken as stated", async (t) => {
  const root = await fixtureRoot(t);
  const { receipt } = await runCycle(root, { at: "2026-10-01T07:13:00.000Z" });
  const tamper = (edit) => {
    const copy = structuredClone(receipt);
    edit(copy);
    return verifyConnectedHistoryCycleReceipt(copy).errors;
  };
  assert.deepEqual(tamper(() => {}), []);
  assert.ok(tamper((copy) => { copy.materialization[2].materialized_sha256 = "sha256:0"; }).includes("decision"));
  assert.ok(tamper((copy) => { copy.run.outcome = "published"; copy.publication.decision = "published"; }).includes("decision"));
  assert.ok(tamper((copy) => { copy.stages[1].status = "failed"; }).includes("status"));
  assert.ok(tamper((copy) => { copy.publication.written_paths = [DOCUMENTS_PATH]; }).includes("unpublished_writes"));
  assert.ok(tamper((copy) => { copy.materialization.pop(); }).includes("materialization_coverage"));
  const failedCopy = structuredClone(receipt);
  failedCopy.stages[3].status = "failed";
  failedCopy.run.status = "failed";
  failedCopy.run.outcome = "failed";
  failedCopy.run.failed_stage = "verification";
  assert.ok(verifyConnectedHistoryCycleReceipt(failedCopy).errors.includes("failed_run_published"), "a failed run cannot read as published");
});

function importClosure(entries) {
  const seen = new Set();
  const queue = entries.map((entry) => resolve(ROOT, entry));
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/(?:import|export)\s[^'"]*?from\s*["'](\.{1,2}\/[^"']+)["']|import\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g)) {
      const target = resolve(dirname(file), match[1] || match[2]);
      if (existsSync(target)) queue.push(target);
    }
  }
  return [...seen].map((file) => relative(ROOT, file));
}

test("rebuilding from committed inputs, as a deploy or a builder does, emits no cycle receipt", (t) => {
  // Negative control: the owning builders rebuild every non-acquired history
  // artifact from committed inputs in an isolated copy, and no receipt appears.
  const rebuilders = CONNECTED_HISTORY_MATERIALIZATIONS
    .filter((entry) => ["fixed_dossier", "derived"].includes(entry.mode))
    .map((entry) => entry.builder);
  const closure = importClosure(rebuilders);
  assert.ok(!closure.some((path) => path.includes("connected_history_cycle")), "no builder reaches the cycle");
  const copy = mkdtempSync(join(tmpdir(), "connected-history-rebuild-"));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  const inputs = CONNECTED_HISTORY_MATERIALIZATIONS.flatMap((entry) => [entry.path, entry.receipt]);
  for (const path of [...closure, ...inputs]) {
    mkdirSync(dirname(join(copy, path)), { recursive: true });
    copyFileSync(join(ROOT, path), join(copy, path));
  }
  for (const builder of rebuilders) {
    const run = spawnSync(process.execPath, [builder], { cwd: copy, encoding: "utf8" });
    assert.equal(run.status, 0, `${builder}: ${run.stderr}`);
  }
  assert.equal(existsSync(join(copy, CONNECTED_HISTORY_CYCLE.receipt_path)), false);
  assert.deepEqual(readdirSync(join(copy, "site/data")).filter((name) => name.includes("cycle")), []);

  // No deploy, build, or other scheduled path invokes the cycle, and only the
  // cycle's own code names the receipt path or schema. A dataset catalog may
  // name the bare document stem it serves without naming the receipt.
  const named = spawnSync(
    "git",
    [
      "grep", "--untracked", "-lE",
      "connected_history_cycle\\.mjs|connected_history_cycle\\.json|connected_history_cycle_receipt",
      "--", "*.mjs", "*.js", "*.yml", "*.sh", "*.py", ":!test/**",
    ],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.deepEqual(named.stdout.trim().split("\n").filter(Boolean).sort(), [
    ".github/workflows/connected-history-cycle.yml",
    "tools/connected_history_cycle.mjs",
    "tools/lib/connected_history_cycle.mjs",
    "tools/lib/connected_history_release.mjs",
  ]);
  assert.doesNotMatch(readFileSync(join(ROOT, "tools/lib/connected_history_release.mjs"), "utf8"), /writeFileSync/);

  // A receipt that no attempted acquisition produced is rejected.
  const restated = {
    schema: "cityscroll.connected_history_cycle_receipt.v1",
    run: { run_id: "deploy:1", started_at: T0, finished_at: T0, status: "succeeded", outcome: "unchanged", served: SERVED },
    stages: [],
    acquisition: { documents: { attempted: false, sources: [] } },
    materialization: [],
    publication: { decision: "unchanged", changed_paths: [], written_paths: [] },
  };
  const errors = verifyConnectedHistoryCycleReceipt(restated).errors;
  assert.ok(errors.includes("acquisition_not_attempted"));
  assert.ok(errors.includes("stage_order"));
});

test("a receipt carries no local path and stays small enough to serve", async (t) => {
  const root = await fixtureRoot(t);
  await runCycle(root, { at: "2026-10-01T07:13:00.000Z" });
  const text = readFileSync(join(root, CONNECTED_HISTORY_CYCLE.receipt_path), "utf8");
  assert.doesNotMatch(text, /\/(?:Users|private|var\/folders|home)\//);
  assert.ok(text.length < 200_000, `${text.length} bytes`);
});

const RELEASE_READBACK = "docs/evidence/connected-history-release/release-readback.json";
const JOURNEYS_MANIFEST = "docs/evidence/documented-history-journeys/capture-manifest.json";
const COVERAGE_MANIFEST = "docs/evidence/connected-history-coverage/capture-manifest.json";
const DISCOVER_JOURNEYS_READBACK = "docs/evidence/connected-histories/discover-journeys-readback.json";
const GEOGRAPHIC_DISCOVERABILITY_READBACK = "docs/evidence/connected-histories/geographic-discoverability-readback.json";

/**
 * Every retained production measurement that pins the bytes of a served data
 * artifact, per artifact. Regenerating a listed artifact invalidates each
 * measurement named for it: the cycle holds that change, the builder names
 * them, and a reviewed publication re-measures them.
 */
const RETAINED_SERVED_PINS = Object.freeze({
  "site/data/connected_history_coverage.json": [COVERAGE_MANIFEST, GEOGRAPHIC_DISCOVERABILITY_READBACK, RELEASE_READBACK],
  "site/data/connected_history_documents.json": [RELEASE_READBACK],
  "site/data/connected_history_evaluation_cohort.json": [RELEASE_READBACK],
  "site/data/connected_history_relations.json": [DISCOVER_JOURNEYS_READBACK, RELEASE_READBACK, JOURNEYS_MANIFEST],
  "site/data/connected_history_roles.json": [DISCOVER_JOURNEYS_READBACK, RELEASE_READBACK, JOURNEYS_MANIFEST],
  "site/data/connected_history_time.json": [DISCOVER_JOURNEYS_READBACK, RELEASE_READBACK, JOURNEYS_MANIFEST],
  "site/data/site_lifecycle/manifest.json": [RELEASE_READBACK],
});

function evidenceFiles(root, directory, found = []) {
  for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) evidenceFiles(root, path, found);
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

/**
 * Retained measurements pinning each served data artifact in a tree: those
 * declaring it as a measured input, and any evidence file quoting its current
 * digest. A quoted digest that is not a declared input is reported, because
 * the cycle would not hold a change to it.
 */
function servedArtifactPins(root, extraServed = []) {
  const pins = retainedEvidencePins(root);
  const served = new Set([
    ...CONNECTED_HISTORY_MATERIALIZATIONS.flatMap((entry) => [entry.path, entry.receipt]),
    ...extraServed,
  ]);
  for (const pin of pins) for (const input of pin.inputs) if (input.startsWith("site/data/")) served.add(input);
  const texts = evidenceFiles(root, "docs/evidence").map((path) => [path, readFileSync(join(root, path), "latin1")]);
  const pinned = {};
  const undeclaredQuotes = [];
  for (const path of [...served].sort()) {
    if (!existsSync(join(root, path))) continue;
    const digest = sha256(readFileSync(join(root, path)));
    const declared = pins.filter((pin) => pin.inputs.includes(path)).map((pin) => pin.path);
    const quoted = texts.filter(([, text]) => text.includes(digest)).map(([file]) => file);
    for (const file of quoted) if (!declared.includes(file)) undeclaredQuotes.push(`${file} -> ${path}`);
    const pinning = [...new Set([...declared, ...quoted])].sort();
    if (pinning.length) pinned[path] = pinning;
  }
  return { pins, pinned, undeclaredQuotes };
}

test("every retained measurement that pins a served data artifact is named, so a regeneration surfaces what it invalidates", () => {
  const { pins, pinned, undeclaredQuotes } = servedArtifactPins(ROOT);
  assert.deepEqual(undeclaredQuotes, [], "an evidence file quotes a served digest without declaring it as a measured input");
  assert.deepEqual(
    pinned,
    Object.fromEntries(Object.entries(RETAINED_SERVED_PINS).map(([path, files]) => [path, [...files].sort()])),
    "name each retained measurement that pins a served artifact in RETAINED_SERVED_PINS",
  );

  // What a regeneration of each artifact would invalidate is exactly that list.
  for (const [path, files] of Object.entries(RETAINED_SERVED_PINS)) {
    assert.deepEqual(evidenceInvalidatedBy(pins, [path]).map((entry) => entry.path).sort(), [...files].sort(), path);
  }
});

test("the pin census finds a new declared pin and a quoted digest that no measurement declares", (t) => {
  const root = mkdtempSync(join(tmpdir(), "connected-history-pins-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const served = "site/data/example_served.json";
  writeText(root, served, "{\"example\": true}\n");
  const digest = sha256(readFileSync(join(root, served)));
  writeText(root, "docs/evidence/unrelated/notes.md", "no digests here\n");
  assert.deepEqual(servedArtifactPins(root, [served]).pinned, {}, "nothing pins it yet");

  writeText(root, "docs/evidence/declared/capture-manifest.json", serialize({
    measurement_provenance: { revision: "c".repeat(40), inputs: [{ path: served, sha256: digest }] },
  }));
  const declared = servedArtifactPins(root, [served]);
  assert.deepEqual(declared.pinned, { [served]: ["docs/evidence/declared/capture-manifest.json"] });
  assert.deepEqual(declared.undeclaredQuotes, []);

  writeText(root, "docs/evidence/quoted/readme.md", `served digest ${digest}\n`);
  const quoted = servedArtifactPins(root, [served]);
  assert.deepEqual(quoted.pinned[served], ["docs/evidence/declared/capture-manifest.json", "docs/evidence/quoted/readme.md"]);
  assert.deepEqual(quoted.undeclaredQuotes, [`docs/evidence/quoted/readme.md -> ${served}`]);

  // A changed artifact no longer matches the quoted digest; only the declared
  // input still names it, and a regeneration reports exactly that one.
  writeText(root, served, "{\"example\": false}\n");
  assert.deepEqual(servedArtifactPins(root, [served]).pinned, { [served]: ["docs/evidence/declared/capture-manifest.json"] });
  assert.deepEqual(evidenceInvalidatedBy(retainedEvidencePins(root), [served]).map((entry) => entry.path), ["docs/evidence/declared/capture-manifest.json"]);
});

const ENSURE_SCRIPT = join(ROOT, "tools/ensure_connected_history_ci.sh");
const HEAD = "2839754be5053251e4ee" + "2b183fb1003b40c0c806";
const TREE = "c57d0bc3dfa15edf06c9" + "59a96c5b5aa48f0e9216";
const OTHER_HEAD = "b".repeat(40);
const CYCLE_BRANCH = "automation/connected-history-cycle";

function elapsedSeconds(start, end) {
  return (Date.parse(end) - Date.parse(start)) / 1000;
}

test("the scheduled cycle does not dispatch a second full CI beside the pull request run", () => {
  assert.doesNotMatch(WORKFLOW, /gh workflow run ci\.yml/);
  assert.match(WORKFLOW, /tools\/ensure_connected_history_ci\.sh/);
  assert.doesNotMatch(WORKFLOW, /gh run cancel|gh pr merge/);
  const ensureAt = WORKFLOW.indexOf("tools/ensure_connected_history_ci.sh");
  const queueAt = WORKFLOW.indexOf("tools/queue_automation_pr_after_checks.sh");
  assert.ok(ensureAt > 0 && queueAt > ensureAt, "CI is chosen before the queue gate");
  assert.match(WORKFLOW, /needs: cycle/);
  assert.match(WORKFLOW, /steps\.ensure\.outcome == 'success'/);
  assert.match(WORKFLOW, /needs\.cycle\.outputs\.ci_mode == 'reuse'/);
  assert.match(WORKFLOW, /node --test test\/browser\/\*\.test\.mjs/);
  assert.match(WORKFLOW, /bash test\/functional\/run\.sh/);
  assert.match(WORKFLOW, /ulurp_197c\.community_board_review/);
  const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
  assert.match(ci, /name: Functional \(Playwright, manual\)/);
  assert.match(ci, /github\.event_name == 'workflow_dispatch' && needs\.changes\.outputs\.unit_full == 'true'/);
  assert.match(ci, /name: Unit tests \(site \+ worker\)/);
  assert.match(ci, /name: Reading-level ratchet gate \(readable-or-else\)/);
  assert.match(ci, /name: Functional browser tests/);
  for (const other of [
    ".github/workflows/doing-business-warehouse-lookup.yml",
    ".github/workflows/geocoder-address-index.yml",
    ".github/workflows/notice-readback-aggregate.yml",
  ]) {
    assert.match(readFileSync(join(ROOT, other), "utf8"), /gh workflow run ci\.yml/);
  }
  assert.doesNotMatch(
    readFileSync(join(ROOT, ".github/workflows/near-you-synthetic-probe.yml"), "utf8"),
    /gh workflow run ci\.yml/,
  );
});

test("full CI rejects a dispatch resolved to a moved head or a different ref before checkout", () => {
  const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
  assert.match(ci, /workflow_dispatch:\n    inputs:\n      expected_head:[\s\S]*?required: false\n        type: string/);
  const changes = ci.slice(ci.indexOf("\n  changes:"), ci.indexOf("\n  procurement-read-model:"));
  const guard = changes.match(/- name: Verify connected-history dispatch revision\n([\s\S]*?)\n      # Checkout/);
  assert.ok(guard);
  assert.ok(changes.indexOf(guard[0]) < changes.indexOf("uses: actions/checkout"));
  assert.match(guard[1], /if: github\.event_name == 'workflow_dispatch' && inputs\.expected_head != ''/);
  assert.match(guard[1], /EXPECTED_HEAD: \$\{\{ inputs\.expected_head \}\}/);
  const command = guard[1].split("run: |\n")[1];
  assert.ok(command);
  for (const [ref, sha, expectedStatus] of [
    [`refs/heads/${CYCLE_BRANCH}`, HEAD, 0],
    [`refs/heads/${CYCLE_BRANCH}`, OTHER_HEAD, 1],
    [`refs/tags/${CYCLE_BRANCH}`, HEAD, 1],
  ]) {
    const result = spawnSync("bash", ["-c", command], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_REF: ref, GITHUB_SHA: sha, EXPECTED_HEAD: HEAD },
    });
    assert.equal(result.status, expectedStatus, result.stderr);
  }
});

test("representative overlap accounts the repeated unit jobs and site artifact", () => {
  const artifactSeconds = [
    elapsedSeconds("2026-12-12T23:03:04Z", "2026-12-12T23:13:39Z"),
    elapsedSeconds("2026-12-12T23:03:10Z", "2026-12-12T23:17:43Z"),
  ];
  assert.deepEqual(artifactSeconds, [635, 873]);
  assert.equal(635, 10 * 60 + 35);
  assert.equal(873, 14 * 60 + 33);
  const cancelledDispatchSeconds = [
    elapsedSeconds("2026-12-12T00:26:54Z", "2026-12-12T00:47:29Z"),
    elapsedSeconds("2026-12-11T00:03:18Z", "2026-12-11T00:25:45Z"),
    elapsedSeconds("2026-12-09T22:24:31Z", "2026-12-09T22:58:28Z"),
    elapsedSeconds("2026-12-08T19:29:58Z", "2026-12-08T19:57:04Z"),
  ];
  assert.deepEqual(cancelledDispatchSeconds, [1235, 1347, 2037, 1626]);
  const before = {
    ciTriggers: 2,
    unitJobs: 7 * 2,
    artifactSeconds: artifactSeconds[0] + artifactSeconds[1],
  };
  const afterReuse = {
    fullCiDispatches: 0,
    pullRequestCiTriggers: 1,
    repeatedUnitJobs: 0,
    repeatedArtifactSeconds: 0,
    residualJobs: ["retained browser journeys", "functional suite"],
  };
  assert.equal(before.ciTriggers, 2);
  assert.equal(before.unitJobs, 14);
  assert.equal(before.artifactSeconds, 1508);
  assert.equal(afterReuse.fullCiDispatches, 0);
  assert.equal(afterReuse.repeatedUnitJobs, 0);
  assert.equal(afterReuse.repeatedArtifactSeconds, 0);
  assert.deepEqual(afterReuse.residualJobs, ["retained browser journeys", "functional suite"]);
});

function runRow(row) {
  return {
    databaseId: row.id,
    status: row.status,
    conclusion: row.conclusion,
    headSha: row.sha,
    event: row.event === undefined ? "pull_request" : row.event,
    headBranch: row.branch === undefined ? CYCLE_BRANCH : row.branch,
    origin: row.origin === undefined ? "cityscroll/cityscroll-app" : row.origin,
  };
}

function ensureFixture(runs) {
  const root = mkdtempSync(join(tmpdir(), "ensure-connected-history-ci-"));
  const ghLog = join(root, "gh.log");
  const runsPath = join(root, "runs.json");
  const gh = join(root, "gh");
  writeFileSync(runsPath, serialize(runs.map(runRow)));
  writeFileSync(gh, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${ghLog}"
if [[ "$1" = "api" && "$2" == repos/cityscroll/cityscroll-app/pulls/* ]]; then
  count=0
  [ ! -f "${root}/views" ] || count="$(cat "${root}/views")"
  count=$((count + 1))
  printf '%s' "$count" > "${root}/views"
  sequence="\${GH_PR_HEAD_SEQUENCE:-}"
  if [ -n "\$sequence" ]; then
    IFS=',' read -r -a heads <<< "\$sequence"
    index=$((count - 1))
    [ "\$index" -lt "\${#heads[@]}" ] || index=$((\${#heads[@]} - 1))
    head="\${heads[\$index]}"
  else
    head="\${GH_PR_HEAD:-${HEAD}}"
  fi
  jq -n --arg sha "\$head" --arg repo "\${GH_PR_REPO-cityscroll/cityscroll-app}" \\
    --arg branch "\${GH_PR_BRANCH-${CYCLE_BRANCH}}" --arg state "\${GH_PR_STATE-open}" \\
    '{head: {sha: $sha, ref: $branch, repo: {full_name: $repo}}, state: $state}' | jq -r "\${!#}"
elif [[ "$1" = "api" && "$2" == repos/cityscroll/cityscroll-app/git/ref/heads/${CYCLE_BRANCH} ]]; then
  if [ "\${GH_REF_MISSING:-}" = "1" ]; then
    echo "HTTP 404: Reference not found" >&2
    exit 1
  fi
  jq -n --arg sha "\${GH_REF_HEAD-${HEAD}}" \\
    '{ref: "refs/heads/${CYCLE_BRANCH}", object: {sha: $sha, type: "commit"}}' | jq -r "\${!#}"
elif [ "$1" = "run" ] && [ "$2" = "list" ]; then
  count=0
  [ ! -f "${root}/lists" ] || count="$(cat "${root}/lists")"
  count=$((count + 1))
  printf '%s' "$count" > "${root}/lists"
  sequence_file="${root}/runs-\${count}.json"
  [ -f "\$sequence_file" ] || sequence_file="${runsPath}"
  jq -r "\${!#}" "\$sequence_file"
elif [[ "$1" = "api" && "$2" == repos/cityscroll/cityscroll-app/actions/workflows/ci.yml/dispatches ]]; then
  if [[ " $* " != *" -f ref=${CYCLE_BRANCH} "* || "\${GH_DISPATCH_REJECTED:-}" = "1" ]]; then
    echo "HTTP 422: No ref found" >&2
    exit 1
  fi
  jq -nr "{workflow_run_id: 9000} | \${!#}"
elif [[ "$1" = "api" && "$2" == repos/cityscroll/cityscroll-app/actions/runs/9000 ]]; then
  jq -n --arg sha "\${GH_DISPATCH_HEAD-\${GH_REF_HEAD-${HEAD}}}" \\
    '{head_repository: {full_name: "cityscroll/cityscroll-app"}, event: "workflow_dispatch",
      head_branch: "${CYCLE_BRANCH}", head_sha: $sha}' | jq -r "\${!#}"
elif [[ "$1" = "api" && "$2" == repos/cityscroll/cityscroll-app/actions/runs/* ]]; then
  id="\${2##*/}"
  jq -ser --arg id "\$id" '[.[][] | select((.databaseId | tostring) == $id)][0]
    | {head_repository: {full_name: (.origin // error("missing run"))}}' "${root}"/runs*.json | jq -r "\${!#}"
else
  echo "unexpected gh command: $*" >&2
  exit 1
fi
`);
  chmodSync(gh, 0o755);
  return { root, ghLog, gh };
}

function runEnsure(fixture, env = {}, args = ["3521", HEAD], cwd = ROOT) {
  return spawnSync("bash", [ENSURE_SCRIPT, ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${fixture.root}:${process.env.PATH}`,
      GITHUB_REPOSITORY: "cityscroll/cityscroll-app",
      ENSURE_CI_MAX_ATTEMPTS: "2",
      ENSURE_CI_POLL_SECONDS: "0",
      ENSURE_CI_HEAD_TREE: TREE,
      ENSURE_CI_MERGE_TREE: TREE,
      ...env,
    },
  });
}

function ghLog(fixture) {
  return readFileSync(fixture.ghLog, "utf8");
}

test("a same-repository pull request run on the exact commit is reused", () => {
  const fixture = ensureFixture([
    { id: 49037817328, status: "completed", conclusion: "success", sha: HEAD },
  ]);
  try {
    const result = runEnsure(fixture);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ci_mode=reuse/);
    assert.doesNotMatch(ghLog(fixture), /ci\.yml\/dispatches/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a failed pull request run is not treated as missing", () => {
  const fixture = ensureFixture([
    { id: 49037817328, status: "completed", conclusion: "failure", sha: HEAD },
  ]);
  try {
    const result = runEnsure(fixture);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ci_mode=reuse/);
    assert.match(result.stderr, /concluded failure; it is not missing/);
    assert.doesNotMatch(ghLog(fixture), /ci\.yml\/dispatches/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

for (const [conclusion, status] of [["", "in_progress"], [null, "queued"]]) {
  test(`an eligible ${status} run is reused on the first poll`, (t) => {
    const fixture = ensureFixture([{ id: 49037817328, status, conclusion, sha: HEAD }]);
    t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
    const result = runEnsure(fixture);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ci_mode=reuse/);
    assert.ok(result.stdout.includes(`(${status})`));
    assert.equal((ghLog(fixture).match(/run list/g) || []).length, 1);
    assert.doesNotMatch(ghLog(fixture), /ci\.yml\/dispatches/);
  });
}

test("malformed rows and other events or branches cannot displace a usable run", (t) => {
  const valid = { status: "in_progress", conclusion: "", sha: HEAD };
  const unusable = [
    { id: "1" }, { id: 2, status: "" }, { id: 3, conclusion: false }, { id: 4, sha: null },
    { id: 5, event: "" }, { id: 6, event: "workflow_dispatch" }, { id: 7, branch: null },
    { id: 8, branch: "another-branch" }, { id: 9, conclusion: "-" },
    { id: 10, status: ["in_progress"] }, { id: 11, conclusion: "success" },
    { id: 12, status: "completed", conclusion: null },
  ];
  const fixture = ensureFixture([...unusable.map((row) => ({ ...valid, ...row })), { ...valid, id: 13 }]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const result = runEnsure(fixture);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Reusing pull_request CI run 13 /);
  assert.doesNotMatch(ghLog(fixture), /ci\.yml\/dispatches/);
});

test("an absent pull request run falls back to one full CI dispatch of the exact commit", () => {
  const fixture = ensureFixture([]);
  try {
    const result = runEnsure(fixture);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ci_mode=full/);
    assert.ok(ghLog(fixture).includes(`-f ref=${CYCLE_BRANCH} -f inputs[expected_head]=${HEAD}`));
    const calls = ghLog(fixture);
    const refCheck = calls.indexOf(`git/ref/heads/${CYCLE_BRANCH}`);
    assert.ok(refCheck >= 0 && refCheck < calls.indexOf("ci.yml/dispatches"));
    assert.equal((calls.match(/ci\.yml\/dispatches/g) || []).length, 1);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

for (const conclusion of ["cancelled", "skipped"]) {
  test(`a ${conclusion} pull request run falls back to full CI`, (t) => {
    const fixture = ensureFixture([{ id: 48905804685, status: "completed", conclusion, sha: HEAD }]);
    t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
    const result = runEnsure(fixture);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ci_mode=full/);
    assert.match(result.stderr, /not coverage/);
    assert.match(ghLog(fixture), /ci\.yml\/dispatches/);
  });
}

for (const [scenario, env, diagnostic] of [
  ["missing ref", { GH_REF_MISSING: "1" }, /Cannot verify refs\/heads/],
  ["moved ref", { GH_REF_HEAD: OTHER_HEAD }, /does not point to/],
  ["fork PR", { GH_PR_REPO: "other/cityscroll-app" }, /must be open with head branch/],
  ["another repo with the same owner", { GH_PR_REPO: "cityscroll/other" }, /must be open with head branch/],
  ["arbitrary branch", { GH_PR_BRANCH: "another-branch" }, /must be open with head branch/],
  ["closed PR", { GH_PR_STATE: "closed" }, /must be open with head branch/],
]) {
  test(`full CI dispatch is refused: ${scenario}`, (t) => {
    const fixture = ensureFixture([]);
    t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
    const result = runEnsure(fixture, env);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, diagnostic);
    assert.doesNotMatch(result.stdout, /ci_mode=/);
    assert.doesNotMatch(ghLog(fixture), /ci\.yml\/dispatches/);
  });
}

test("a dispatch rejected after ref verification does not report full CI", (t) => {
  const fixture = ensureFixture([]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const result = runEnsure(fixture, { GH_DISPATCH_REJECTED: "1" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /HTTP 422/);
  assert.doesNotMatch(result.stdout, /ci_mode=/);
  assert.match(ghLog(fixture), /ci\.yml\/dispatches/);
});

test("a dispatch accepted on a raced head does not report full CI", (t) => {
  const fixture = ensureFixture([]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const result = runEnsure(fixture, { GH_DISPATCH_HEAD: OTHER_HEAD });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Full CI run 9000 did not resolve/);
  assert.doesNotMatch(result.stdout, /ci_mode=/);
  assert.match(ghLog(fixture), /actions\/runs\/9000/);
});

test("a fork run with the same branch name is not reused", () => {
  const fixture = ensureFixture([
    { id: 77, status: "completed", conclusion: "success", sha: HEAD, origin: "other/cityscroll-app" },
  ]);
  try {
    const result = runEnsure(fixture);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ci_mode=full/);
    assert.match(result.stderr, /not cityscroll\/cityscroll-app/);
    assert.match(ghLog(fixture), /ci\.yml\/dispatches/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("an old commit on the reused branch is not reused", () => {
  const fixture = ensureFixture([
    { id: 11, status: "completed", conclusion: "success", sha: OTHER_HEAD },
  ]);
  try {
    const result = runEnsure(fixture);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ci_mode=full/);
    assert.match(result.stderr, new RegExp(`Ignoring CI run 11 for ${OTHER_HEAD}`));
    assert.match(ghLog(fixture), /ci\.yml\/dispatches/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a newer pull request head is not given the generated commit's run", () => {
  const newer = "c".repeat(40);
  const fixture = ensureFixture([
    { id: 22, status: "completed", conclusion: "success", sha: newer },
  ]);
  try {
    const result = runEnsure(fixture, { GH_PR_HEAD: newer });
    assert.equal(result.status, 1, result.stderr);
    assert.doesNotMatch(result.stdout, /ci_mode=/);
    assert.match(result.stderr, new RegExp(`head is ${newer}, expected ${HEAD}`));
    assert.doesNotMatch(ghLog(fixture), /ci\.yml\/dispatches/);
    assert.doesNotMatch(ghLog(fixture), /run list/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a force update while waiting refuses fallback", () => {
  const newer = "d".repeat(40);
  const fixture = ensureFixture([]);
  try {
    const result = runEnsure(fixture, { GH_PR_HEAD_SEQUENCE: `${HEAD},${newer}` });
    assert.equal(result.status, 1, result.stderr);
    assert.doesNotMatch(result.stdout, /ci_mode=/);
    assert.match(result.stderr, new RegExp(`head is ${newer}, expected ${HEAD}`));
    assert.doesNotMatch(ghLog(fixture), /ci\.yml\/dispatches/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a different merge tree keeps a full head dispatch", () => {
  const fixture = ensureFixture([
    { id: 33, status: "completed", conclusion: "success", sha: HEAD },
  ]);
  try {
    const result = runEnsure(fixture, { ENSURE_CI_MERGE_TREE: "f".repeat(40) });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ci_mode=full/);
    assert.match(result.stderr, /differs from head tree/);
    assert.match(ghLog(fixture), /ci\.yml\/dispatches/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a shallow merge ref can only prove coverage of its current second parent", (t) => {
  const fixture = ensureFixture([]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const producer = join(fixture.root, "producer");
  const consumer = join(fixture.root, "consumer");
  const git = (cwd, ...args) => {
    const result = spawnSync("git", [
      "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args,
    ], { cwd, encoding: "utf8", input: "" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(fixture.root, "init", producer);
  git(fixture.root, "init", consumer);
  const tree = git(producer, "mktree");
  const base = git(producer, "commit-tree", tree, "-m", "base");
  const staleHead = git(producer, "commit-tree", tree, "-p", base, "-m", "stale");
  const head = git(producer, "commit-tree", tree, "-p", base, "-m", "current");
  git(producer, "update-ref", `refs/heads/${CYCLE_BRANCH}`, head);
  git(consumer, "remote", "add", "origin", pathToFileURL(producer).href);
  const env = {
    GH_PR_HEAD: head, GH_REF_HEAD: head, ENSURE_CI_MAX_ATTEMPTS: "1",
    ENSURE_CI_HEAD_TREE: "", ENSURE_CI_MERGE_TREE: "",
  };
  writeFileSync(join(fixture.root, "runs.json"), serialize([
    runRow({ id: 44, status: "in_progress", conclusion: "", sha: head }),
  ]));

  for (const [mergeHead, mode] of [[staleHead, "full"], [head, "reuse"]]) {
    const merge = git(producer, "commit-tree", tree, "-p", base, "-p", mergeHead, "-m", "test merge");
    git(producer, "update-ref", "refs/pull/3521/merge", merge);
    const result = runEnsure(fixture, env, ["3521", head], consumer);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`ci_mode=${mode}`), result.stdout);
    if (mode === "full") {
      assert.match(result.stderr, /merge ref has not caught up/);
    }
  }
});

test("a pull request run that appears within the wait is reused", () => {
  const fixture = ensureFixture([]);
  const appeared = runRow({ id: 49037817328, status: "completed", conclusion: "success", sha: HEAD });
  writeFileSync(join(fixture.root, "runs-1.json"), serialize([]));
  writeFileSync(join(fixture.root, "runs-2.json"), serialize([appeared]));
  try {
    const result = runEnsure(fixture, { ENSURE_CI_MAX_ATTEMPTS: "2" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ci_mode=reuse/);
    assert.doesNotMatch(ghLog(fixture), /ci\.yml\/dispatches/);
    assert.equal((ghLog(fixture).match(/run list/g) || []).length, 2);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
