// The spine and awards pin rows advance with the procurement release group,
// and a group that the pin set cannot reproduce is refused before promotion.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  AWARDS_SOURCE_PATH,
  MTA_SOURCE_PATH,
  READ_MODEL_PATH,
  SPINE_SOURCE_PATH,
  sha256Bytes,
  sourceCohortFromBytes,
} from "../tools/lib/procurement_index_coherence.mjs";
import {
  checkoutProcurementSourceCohort,
  sealedCohortMatchesCheckout,
} from "../tools/lib/procurement_release_input.mjs";
import { CONTRACTS_AWARDS_PIN } from "../tools/lib/release_input_paths.mjs";
import {
  adoptProcurementInputPins,
  checkProcurementInputPins,
  describePinSetCoverage,
  pinSetCoverage,
  proposeProcurementInputPins,
} from "../tools/refresh_procurement_input_pins.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOOL = path.join(REPO, "tools/refresh_procurement_input_pins.mjs");
const VINTAGE = "2026-01-02T03:04:05.000Z";
const R2_ENV = { CITYSCROLL_R2_PUBLISH_BUCKET: "fixture-bucket", CITYSCROLL_R2_PUBLISH_CHANNEL: "rehearsal" };

function write(root, relative, text) {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return Buffer.from(text);
}

const row = (datasetId, releaseId, file, bytes) => ({
  dataset_id: datasetId,
  release_id: releaseId,
  files: [{ path: file, sha256: sha256Bytes(bytes), bytes: bytes.byteLength }],
});

/** A tree that pins `pinned` inputs and, with `produced`, holds a model sealed from those bytes. */
function makeTree({ pinned, produced = null }) {
  const root = mkdtempSync(path.join(os.tmpdir(), "procurement-input-pins-"));
  const mtaBytes = write(root, MTA_SOURCE_PATH, '{"mta":1}\n');
  const pin = {
    schema: "cityscroll.contracts_awards_release_pin.v1",
    origin: "https://example.invalid",
    datasets: [
      row("analytics-registered-contracts", "objects-registered", "site/data/analytics_registered_contracts.json", Buffer.from("{}")),
      row("procurement-spine-sources", "objects-old-spine", SPINE_SOURCE_PATH, Buffer.from(pinned.spine)),
      row("ocp-awards-warehouse-lookup", "objects-old-awards", AWARDS_SOURCE_PATH, Buffer.from(pinned.awards)),
      row("analytics-payments", "objects-payments", "site/data/analytics_payments.json", Buffer.from("{}")),
    ],
  };
  write(root, CONTRACTS_AWARDS_PIN, `${JSON.stringify(pin, null, 2)}\n`);
  // A hook-exported Git environment must not redirect these into the ambient repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(name)));
  execFileSync("git", ["init", "--quiet"], { cwd: root, env });
  execFileSync("git", ["add", MTA_SOURCE_PATH, CONTRACTS_AWARDS_PIN], { cwd: root, env });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "base"], { cwd: root, env });
  if (produced) {
    const spineBytes = write(root, SPINE_SOURCE_PATH, produced.spine);
    const awardsBytes = write(root, AWARDS_SOURCE_PATH, produced.awards);
    const cohort = sourceCohortFromBytes({ spineBytes, awardsBytes, mtaBytes });
    write(root, READ_MODEL_PATH, JSON.stringify({
      generated_at: VINTAGE,
      source_cohort: cohort,
      coherence_receipt: { source_model_fingerprint: cohort.source_model_fingerprint },
    }));
  }
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}

/** A stand-in for the release publisher: confirms the release it was asked to publish. */
function publisher({ fail = new Set() } = {}) {
  const calls = [];
  const spawn = (executable, args) => {
    const flag = (name) => args[args.indexOf(name) + 1];
    const datasetId = flag("--dataset");
    calls.push({ datasetId, args });
    if (fail.has(datasetId)) return { status: 1 };
    const bytes = readFileSync(path.join(flag("--root-dir"), flag("--path")));
    mkdirSync(path.dirname(flag("--receipt-out")), { recursive: true });
    writeFileSync(flag("--receipt-out"), JSON.stringify({ dataset_id: datasetId, release_id: `objects-${sha256Bytes(bytes).slice(0, 12)}` }));
    return { status: 0 };
  };
  return { spawn, calls };
}

const OLD = { spine: '{"spine":"old"}\n', awards: '{"awards":"old"}\n' };
const NEW = { spine: '{"spine":"new"}\n', awards: '{"awards":"new"}\n' };

test("a group sealed from newer inputs than the pin is refused at promotion time, with each input named", () => {
  const tree = makeTree({ pinned: OLD, produced: NEW });
  try {
    const coverage = checkProcurementInputPins({ sourceRoot: tree.root });
    assert.equal(coverage.reproducible, false);
    assert.deepEqual(coverage.mismatched.map((entry) => entry.role), ["spine", "awards"]);
    const lines = describePinSetCoverage(coverage);
    assert.match(lines[0], /refusing to promote/);
    assert.match(lines.join("\n"), new RegExp(`spine input ${SPINE_SOURCE_PATH}: group sealed ${sha256Bytes(Buffer.from(NEW.spine))}`));
    const cli = spawnSync(process.execPath, [TOOL, "--check", "--source-root", tree.root], { encoding: "utf8" });
    assert.equal(cli.status, 1, cli.stderr);
    assert.match(cli.stderr, /cannot be reproduced from the pinned inputs/);
  } finally { tree.done(); }
});

test("the owning builder advances the spine and awards rows to the sealed bytes and the gate then passes", () => {
  const tree = makeTree({ pinned: OLD, produced: NEW });
  try {
    const before = readFileSync(path.join(tree.root, CONTRACTS_AWARDS_PIN), "utf8");
    const { spawn, calls } = publisher();
    const receipt = proposeProcurementInputPins({ sourceRoot: tree.root, spawn, env: R2_ENV });
    assert.equal(receipt.status, "pinned");
    assert.deepEqual(calls.map((call) => call.datasetId), ["procurement-spine-sources", "ocp-awards-warehouse-lookup"]);
    for (const call of calls) assert.equal(call.args[call.args.indexOf("--observed-at") + 1], VINTAGE);
    const pin = JSON.parse(readFileSync(path.join(tree.root, CONTRACTS_AWARDS_PIN), "utf8"));
    const spine = pin.datasets.find((entry) => entry.dataset_id === "procurement-spine-sources");
    assert.equal(spine.files[0].sha256, sha256Bytes(Buffer.from(NEW.spine)));
    assert.equal(spine.release_id, `objects-${sha256Bytes(Buffer.from(NEW.spine)).slice(0, 12)}`);
    // The rows this builder does not own are byte-for-byte unchanged.
    const prior = JSON.parse(before);
    for (const id of ["analytics-registered-contracts", "analytics-payments"]) {
      assert.deepEqual(pin.datasets.find((entry) => entry.dataset_id === id), prior.datasets.find((entry) => entry.dataset_id === id));
    }
    assert.equal(checkProcurementInputPins({ sourceRoot: tree.root }).reproducible, true);
    // A checkout restored from the advanced pin is the cohort the refresh selects on.
    const { cohort } = checkoutProcurementSourceCohort(tree.root);
    assert.equal(sealedCohortMatchesCheckout(receipt.source_cohort, cohort).reproducible, true);
    // A second run publishes nothing and leaves the pin as it is.
    const again = publisher();
    const text = readFileSync(path.join(tree.root, CONTRACTS_AWARDS_PIN), "utf8");
    assert.equal(proposeProcurementInputPins({ sourceRoot: tree.root, spawn: again.spawn, env: R2_ENV }).status, "pinned");
    assert.equal(again.calls.length, 0);
    assert.equal(readFileSync(path.join(tree.root, CONTRACTS_AWARDS_PIN), "utf8"), text);
  } finally { tree.done(); }
});

test("an unconfirmed release keeps its prior row, so the promotion is still refused", () => {
  const tree = makeTree({ pinned: OLD, produced: NEW });
  try {
    const { spawn } = publisher({ fail: new Set(["ocp-awards-warehouse-lookup"]) });
    const receipt = proposeProcurementInputPins({ sourceRoot: tree.root, spawn, env: R2_ENV });
    assert.equal(receipt.status, "gap");
    assert.deepEqual(receipt.datasets.map((entry) => entry.status), ["advanced", "gap"]);
    const coverage = checkProcurementInputPins({ sourceRoot: tree.root });
    assert.equal(coverage.reproducible, false);
    assert.deepEqual(coverage.mismatched.map((entry) => entry.role), ["awards"]);
    // No release store configured: nothing is published and nothing advances.
    const offline = makeTree({ pinned: OLD, produced: NEW });
    try {
      const idle = publisher();
      assert.equal(proposeProcurementInputPins({ sourceRoot: offline.root, spawn: idle.spawn, env: {} }).status, "gap");
      assert.equal(idle.calls.length, 0);
    } finally { offline.done(); }
  } finally { tree.done(); }
});

test("an MTA file that differs from the committed copy is not reproducible from the pin set", () => {
  const tree = makeTree({ pinned: NEW, produced: NEW });
  try {
    assert.equal(checkProcurementInputPins({ sourceRoot: tree.root }).reproducible, true);
    const mtaBytes = write(tree.root, MTA_SOURCE_PATH, '{"mta":2}\n');
    const cohort = sourceCohortFromBytes({
      spineBytes: Buffer.from(NEW.spine), awardsBytes: Buffer.from(NEW.awards), mtaBytes,
    });
    write(tree.root, READ_MODEL_PATH, JSON.stringify({
      generated_at: VINTAGE, source_cohort: cohort, coherence_receipt: { source_model_fingerprint: cohort.source_model_fingerprint },
    }));
    const coverage = checkProcurementInputPins({ sourceRoot: tree.root });
    assert.equal(coverage.reproducible, false);
    assert.deepEqual(coverage.mismatched.map((entry) => entry.role), ["mta"]);
  } finally { tree.done(); }
});

test("the delivery tree adopts the producer's rows only when the producer's pin reproduces its model", () => {
  const producer = makeTree({ pinned: OLD, produced: NEW });
  const delivery = makeTree({ pinned: OLD });
  try {
    const before = readFileSync(path.join(delivery.root, CONTRACTS_AWARDS_PIN), "utf8");
    // The producer has not advanced its pin: nothing is carried.
    assert.equal(adoptProcurementInputPins({ sourceRoot: producer.root, worktree: delivery.root }).status, "kept");
    assert.equal(readFileSync(path.join(delivery.root, CONTRACTS_AWARDS_PIN), "utf8"), before);
    proposeProcurementInputPins({ sourceRoot: producer.root, spawn: publisher().spawn, env: R2_ENV });
    assert.equal(adoptProcurementInputPins({ sourceRoot: producer.root, worktree: delivery.root }).status, "adopted");
    assert.equal(
      readFileSync(path.join(delivery.root, CONTRACTS_AWARDS_PIN), "utf8"),
      readFileSync(path.join(producer.root, CONTRACTS_AWARDS_PIN), "utf8"),
    );
    assert.equal(adoptProcurementInputPins({ sourceRoot: producer.root, worktree: delivery.root }).status, "unchanged");
  } finally { producer.done(); delivery.done(); }
});

test("both producer rails gate promotion on the pin set, and both delivery paths carry the pin", () => {
  const assets = readFileSync(path.join(REPO, "ops/dagster/cityscroll_dagster/assets.py"), "utf8");
  const cohort = assets.slice(assets.indexOf("def cohort_procurement"), assets.indexOf("def cohort_contracts_awards"));
  assert.match(assets, /PROCUREMENT_INPUT_PIN_TOOL = "tools\/refresh_procurement_input_pins\.mjs"/);
  const order = ['"--stage-group"', 'PROCUREMENT_INPUT_PIN_TOOL, "--propose"', 'PROCUREMENT_INPUT_PIN_TOOL, "--check"', '"--promote-group"']
    .map((needle) => cohort.indexOf(needle));
  assert.ok(order.every((at) => at > 0) && order.every((at, index) => index === 0 || order[index - 1] < at), "stage, advance, check, promote");

  const runner = readFileSync(path.join(REPO, "ops/first-class-refresh/run-warehouse-refresh.sh"), "utf8");
  const gate = runner.indexOf("refresh_procurement_input_pins.mjs --check");
  assert.ok(runner.indexOf("--stage-group procurement") < runner.indexOf("refresh_procurement_input_pins.mjs --propose"));
  assert.ok(runner.indexOf("refresh_procurement_input_pins.mjs --propose") < gate && gate < runner.indexOf("--promote-group procurement"));
  assert.match(runner.slice(gate, runner.indexOf("--promote-group procurement")), /&& node tools\/publish_data_release\.mjs/, "a failed check short-circuits the promotion");
  assert.match(runner, /commit_paths\+=\("\$procurement_input_pin"\)/);

  const tail = readFileSync(path.join(REPO, "ops/dagster/warehouse-data-pr.sh"), "utf8");
  const adopt = tail.indexOf("refresh_procurement_input_pins.mjs\" --adopt");
  assert.ok(adopt > 0 && adopt < tail.indexOf("tools/hydrate_contracts_awards_release.mjs --disposable-tree"));
  assert.ok(adopt < tail.indexOf("rebuild-committed-read-models.mjs"), "the pin advances before the read models are rebuilt");
  assert.match(tail, /git add -u -- "\$procurement_input_pin"/);
});

// A real promoted group manifest, extracted verbatim from production group
// 20261219T115949Z-c911acbf578a: the descriptor and the sealed source cohort of
// its shared_procurement_read_model.json manifest.
const REAL_GROUP = JSON.parse(readFileSync(
  path.join(REPO, "test/fixtures/procurement_release_groups/20261219T115949Z-c911acbf578a.json"),
  "utf8",
));

const STALE_PIN_ROWS = {
  spine: { release_id: "objects-710a21a1c637", sha256: "b835f77dad8102f6ef6f2790f19fe0e02bbce0032d6407a5239c98725621f48d", bytes: 28166225 },
  awards: { release_id: "objects-ae325013b339", sha256: "8aaefcd81fd62841b8b414762a42db446447c3fd9eeeca4de82b38b541d28501", bytes: 19753584 },
};

function stalePin() {
  const pin = JSON.parse(readFileSync(path.join(REPO, CONTRACTS_AWARDS_PIN), "utf8"));
  for (const [role, datasetId] of [["spine", "procurement-spine-sources"], ["awards", "ocp-awards-warehouse-lookup"]]) {
    const row = pin.datasets.find((entry) => entry.dataset_id === datasetId);
    const stale = STALE_PIN_ROWS[role];
    row.release_id = stale.release_id;
    row.files = [{ ...row.files[0], sha256: stale.sha256, bytes: stale.bytes }];
  }
  return pin;
}

function makeRealCohortTree({ pin, withModel, overwrittenInputs }) {
  const root = mkdtempSync(path.join(os.tmpdir(), "procurement-real-group-"));
  const mtaBytes = readFileSync(path.join(REPO, MTA_SOURCE_PATH));
  write(root, MTA_SOURCE_PATH, mtaBytes);
  write(root, CONTRACTS_AWARDS_PIN, `${JSON.stringify(pin, null, 2)}\n`);
  if (withModel) {
    write(root, READ_MODEL_PATH, JSON.stringify(REAL_GROUP.manifest));
    const spine = REAL_GROUP.manifest.source_cohort.sources.find((source) => source.role === "spine");
    const awards = REAL_GROUP.manifest.source_cohort.sources.find((source) => source.role === "awards");
    write(root, spine.path, overwrittenInputs ? '{"spine":"advanced by a later cohort"}\n' : "{}");
    write(root, awards.path, overwrittenInputs ? '{"awards":"advanced by a later cohort"}\n' : "{}");
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(name)));
  execFileSync("git", ["init", "--quiet"], { cwd: root, env });
  execFileSync("git", ["add", "-A"], { cwd: root, env });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "base"], { cwd: root, env });
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}

function realGroupPin() {
  const pin = JSON.parse(readFileSync(path.join(REPO, CONTRACTS_AWARDS_PIN), "utf8"));
  for (const [role, datasetId] of [["spine", "procurement-spine-sources"], ["awards", "ocp-awards-warehouse-lookup"]]) {
    const source = REAL_GROUP.manifest.source_cohort.sources.find((entry) => entry.role === role);
    const row = pin.datasets.find((entry) => entry.dataset_id === datasetId);
    row.files = [{ path: source.path, sha256: source.sha256, bytes: source.bytes }];
  }
  return pin;
}

test("the committed pin reproduces a real promoted group manifest, and the delivery tail adopts it after later cohorts advance the inputs", () => {
  const producerPin = realGroupPin();
  const producer = makeRealCohortTree({ pin: producerPin, withModel: true, overwrittenInputs: true });
  const delivery = makeRealCohortTree({ pin: stalePin(), withModel: false, overwrittenInputs: false });
  try {
    // A later cohort rewrote the spine and awards lookup after promotion, so
    // the promotion gate's on-disk check no longer matches the sealed model.
    const gate = checkProcurementInputPins({ sourceRoot: producer.root, worktree: producer.root });
    assert.equal(gate.reproducible, false);
    assert.match(gate.reason, /do not match the sealed source cohort/);

    // The producer's pin still names its sealed cohort, so the delivery tail
    // carries the real rows into the checkout instead of keeping the stale pin.
    const receipt = adoptProcurementInputPins({ sourceRoot: producer.root, worktree: delivery.root });
    assert.equal(receipt.status, "adopted");
    const delivered = JSON.parse(readFileSync(path.join(delivery.root, CONTRACTS_AWARDS_PIN), "utf8"));
    for (const [role, datasetId] of [["spine", "procurement-spine-sources"], ["awards", "ocp-awards-warehouse-lookup"]]) {
      const source = REAL_GROUP.manifest.source_cohort.sources.find((entry) => entry.role === role);
      const row = delivered.datasets.find((entry) => entry.dataset_id === datasetId);
      assert.deepEqual(row.files, [{ path: source.path, sha256: source.sha256, bytes: source.bytes }]);
    }
    const mta = sha256Bytes(readFileSync(path.join(REPO, MTA_SOURCE_PATH)));
    assert.equal(pinSetCoverage(REAL_GROUP.manifest.source_cohort, { pin: producerPin, mtaSha256: mta }).reproducible, true);

    // Structural check on the live committed pin (advances past Dec 19 with promoted cohorts).
    const committed = JSON.parse(readFileSync(path.join(REPO, CONTRACTS_AWARDS_PIN), "utf8"));
    assert.equal(committed.schema, "cityscroll.contracts_awards_release_pin.v1");
    for (const datasetId of ["procurement-spine-sources", "ocp-awards-warehouse-lookup"]) {
      const row = committed.datasets.find((entry) => entry.dataset_id === datasetId);
      assert.ok(row && Array.isArray(row.files) && row.files.length > 0, `missing pin row for ${datasetId}`);
      for (const file of row.files) {
        assert.match(file.sha256, /^[a-f0-9]{64}$/);
        assert.ok(Number.isInteger(file.bytes) && file.bytes > 0);
      }
    }
  } finally {
    producer.done();
    delivery.done();
  }
});
