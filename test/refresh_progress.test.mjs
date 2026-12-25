/**
 * A refresh that fails or is killed says what failed and when, and the next
 * attempt continues from what had finished. Every command here is a real child
 * process in a temporary tree; no publisher is contacted.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runRefreshCommands } from "../tools/first_class_refresh.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

const RUNNER = fileURLToPath(new URL("../tools/first_class_refresh.mjs", import.meta.url));
const NOW = "2026-12-24T12:00:00.000Z";
const clock = () => new Date(NOW);

/** One tool that logs its call, then behaves as `mode/<id>` says. */
const TOOL = `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
const id = process.argv[2];
appendFileSync("calls.log", id + "\\n");
const mode = existsSync("mode-" + id) ? readFileSync("mode-" + id, "utf8") : "ok";
console.log("reading " + id);
if (mode === "hang") setInterval(() => {}, 1000);
else if (mode === "fail") { console.error("Error: publisher said 503 for " + id); process.exit(7); }
else {
  mkdirSync("site/data/" + id, { recursive: true });
  const call = readFileSync("calls.log", "utf8").trim().split("\\n").length;
  writeFileSync("site/data/" + id + ".json", JSON.stringify({ id, call }));
  writeFileSync("site/data/" + id + "/shard-1.json", JSON.stringify({ id, call, shard: 1 }));
}
`;

function artifact(id, dependsOn = null) {
  const command = ["node", "tools/tool.mjs", id];
  return {
    id, source_contract_id: `source-${id}`, public_artifact_path: `site/data/${id}.json`,
    acquisition_command: command, builder_command: command, owning_builder: command[1],
    normal_refresh_cadence_hours: 24, vintage_fields: ["generated_at"], population_fields: ["rows"],
    dependent_materializers: ["tools/materialize.mjs"], ...(dependsOn ? { depends_on: dependsOn } : {}),
  };
}

const REGISTRY = { first_class_artifacts: [artifact("listings"), artifact("documents", ["listings"]), artifact("evidence")] };

function tree(directory) {
  const root = join(directory, "tree");
  mkdirSync(join(root, "tools"), { recursive: true });
  mkdirSync(join(root, "site/data"), { recursive: true });
  writeFileSync(join(root, "tools/tool.mjs"), TOOL);
  writeFileSync(join(root, "tools/materialize.mjs"), "import { appendFileSync } from 'node:fs'; appendFileSync('calls.log', 'materialize\\n');\n");
  const progressDir = join(directory, "progress");
  const mode = (id, value) => writeFileSync(join(root, `mode-${id}`), value);
  return {
    root, progressDir, mode,
    calls: () => (existsSync(join(root, "calls.log")) ? readFileSync(join(root, "calls.log"), "utf8").trim().split("\n") : []),
    forget: () => rmSync(join(root, "calls.log"), { force: true }),
    run: (options = {}) => runRefreshCommands(REGISTRY, {
      root, now: NOW, clock, all: true, rail: "all", stdio: "pipe", progressDir, dependentMaterializers: false,
      deliveryOwners: new Map(), ...options,
    }),
    journal: () => JSON.parse(readFileSync(join(progressDir, "run.json"), "utf8")),
    read: (path) => JSON.parse(readFileSync(join(root, path), "utf8")),
    // The scheduled job rebuilds its tree between attempts.
    wipeOutputs: () => { rmSync(join(root, "site/data"), { recursive: true }); mkdirSync(join(root, "site/data")); },
  };
}

const states = (receipt) => Object.fromEntries(receipt.artifacts.map(({ id, status }) => [id, status]));

test("a failed command records when it ran, its exit code and the error it printed", () => withTempDir("progress-fail", (directory) => {
  const box = tree(directory);
  box.mode("documents", "fail");
  const receipt = box.run();
  assert.equal(receipt.status, "partial");
  assert.deepEqual(states(receipt), { listings: "finished", documents: "unfinished", evidence: "finished" });
  const row = receipt.commands.find(({ status }) => status === "failed");
  assert.equal(row.exit_code, 7);
  assert.equal(row.started_at, NOW);
  assert.equal(row.finished_at, NOW);
  assert.match(row.output_tail, /publisher said 503 for documents/);
  const journal = box.journal();
  assert.equal(journal.status, "partial");
  const logged = journal.commands.find(({ status }) => status === "failed");
  assert.deepEqual(logged.command, ["node", "tools/tool.mjs", "documents"]);
  assert.match(readFileSync(logged.log, "utf8"), /reading documents\nError: publisher said 503/);
}));

test("the next attempt runs only what did not finish and serves the finished files unchanged", () => withTempDir("progress-resume", (directory) => {
  const box = tree(directory);
  box.mode("documents", "fail");
  box.run();
  const kept = [box.read("site/data/listings.json"), box.read("site/data/listings/shard-1.json")];
  box.mode("documents", "ok");
  box.forget();
  box.wipeOutputs();
  const receipt = box.run();
  assert.equal(receipt.status, "succeeded");
  assert.deepEqual(box.calls(), ["documents"]);
  assert.deepEqual(states(receipt), { listings: "resumed", documents: "finished", evidence: "resumed" });
  assert.deepEqual([box.read("site/data/listings.json"), box.read("site/data/listings/shard-1.json")], kept);
  // Repeating a complete run changes nothing and starts nothing.
  box.forget();
  assert.equal(box.run().status, "succeeded");
  assert.deepEqual(box.calls(), []);
}));

test("a run killed partway names the command it was in, and the next one continues", { timeout: 30_000 }, () => withTempDir("progress-kill", async (directory) => {
  const box = tree(directory);
  box.mode("documents", "hang");
  const driver = join(directory, "driver.mjs");
  writeFileSync(driver, `
import { runRefreshCommands } from ${JSON.stringify(RUNNER)};
runRefreshCommands(${JSON.stringify(REGISTRY)}, { root: ${JSON.stringify(box.root)}, now: ${JSON.stringify(NOW)}, all: true,
  rail: "all", progressDir: ${JSON.stringify(box.progressDir)}, dependentMaterializers: false, deliveryOwners: new Map(),
  clock: () => new Date(${JSON.stringify(NOW)}) });
`);
  const child = spawn(process.execPath, [driver], { cwd: box.root, stdio: "ignore", detached: true });
  const exited = once(child, "exit");
  // The tool records its call before it prints, and the print reaches the
  // journal's log through a pipe, so wait for the logged line itself.
  const loggedReading = () => {
    if (!box.calls().includes("documents") || !existsSync(join(box.progressDir, "run.json"))) return false;
    let running;
    try { running = box.journal().commands.find(({ status }) => status === "running"); } catch { return false; }
    return Boolean(running?.log && existsSync(running.log) && /reading documents/.test(readFileSync(running.log, "utf8")));
  };
  while (!loggedReading()) await delay(20);
  process.kill(-child.pid, "SIGKILL");
  await exited;

  // No receipt was ever written. The journal still answers what and when.
  const [stopped] = box.journal().commands.filter(({ status }) => status === "running");
  assert.deepEqual(stopped.command, ["node", "tools/tool.mjs", "documents"]);
  assert.equal(stopped.started_at, NOW);
  assert.match(readFileSync(stopped.log, "utf8"), /reading documents/);

  const before = box.calls();
  box.mode("documents", "ok");
  box.forget();
  box.wipeOutputs();
  const receipt = box.run();
  assert.equal(receipt.status, "succeeded");
  assert.ok(before.includes("listings"));
  assert.equal(box.calls().includes("listings"), false);
  assert.equal(states(receipt).listings, "resumed");
}));

test("what depends on a resumed file is rebuilt, and the receipt still names its producer", () => withTempDir("progress-dependents", (directory) => {
  const box = tree(directory);
  box.mode("documents", "fail");
  box.run();
  box.mode("documents", "ok");
  box.forget();
  box.wipeOutputs();
  const receipt = box.run({ dependentMaterializers: true });
  assert.equal(receipt.status, "succeeded");
  // The tree was rebuilt from Git, so the dependents of all three are missing.
  assert.deepEqual(box.calls(), ["documents", "materialize"]);
  const materializer = receipt.commands.find(({ kind }) => kind === "dependent-materializer");
  assert.equal(materializer.artifact_paths.length, 3);
  const resumed = receipt.commands.filter((row) => row.resumed);
  assert.deepEqual(resumed.map(({ kind, command }) => [kind, command[2]]), [["acquisition", "listings"], ["acquisition", "evidence"]]);
}));

test("artifacts that share a command resume together or not at all", () => withTempDir("progress-shared", (directory) => {
  const box = tree(directory);
  const shared = ["node", "tools/tool.mjs", "shared"];
  const registry = { first_class_artifacts: ["listings", "evidence"].map((id) => ({ ...artifact(id), acquisition_command: shared })) };
  const run = () => runRefreshCommands(registry, {
    root: box.root, now: NOW, clock, all: true, rail: "all", stdio: "pipe", progressDir: box.progressDir,
    dependentMaterializers: false, deliveryOwners: new Map(),
  });
  box.mode("evidence", "fail");
  assert.equal(run().status, "partial");
  box.mode("evidence", "ok");
  box.forget();
  // Repeating the shared acquisition would write under the resumed listings.
  assert.equal(run().status, "succeeded");
  assert.deepEqual(box.calls().sort(), ["evidence", "listings", "shared"]);
  box.forget();
  assert.equal(run().status, "succeeded");
  assert.deepEqual(box.calls(), []);
}));

test("saved work is used only while it still answers the same question", () => withTempDir("progress-stale", (directory) => {
  const box = tree(directory);
  const rerun = (label, change, options) => {
    box.run();
    box.forget();
    change();
    const receipt = box.run(options);
    assert.equal(receipt.status, "succeeded", label);
    assert.ok(box.calls().includes("listings"), `${label}: listings must be fetched again`);
    // Documents were read from the listings, so they cannot outlive them.
    assert.ok(box.calls().includes("documents"), `${label}: documents follow their listings`);
    box.forget();
  };
  const record = join(box.progressDir, "finished/listings/record.json");
  rerun("older than the window", () => {
    const saved = JSON.parse(readFileSync(record, "utf8"));
    writeFileSync(record, JSON.stringify({ ...saved, finished_at: "2026-12-23T23:59:00.000Z" }));
  });
  rerun("damaged file", () => writeFileSync(join(box.progressDir, "finished/listings/files/site/data/listings.json"), "{}"));
  rerun("changed command", () => appendFileSync(join(box.root, "tools/tool.mjs"), "\n// changed\n"));
  rerun("new commit", () => {}, { progressRevision: "b".repeat(40) });
  rerun("no saved copy", () => rmSync(dirname(record), { recursive: true }));
}));

test("saved work is not put over a committed copy that moved", () => withTempDir("progress-git", (directory) => {
  const box = tree(directory);
  const git = (...args) => assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t", ...args], { cwd: box.root }).status, 0);
  writeFileSync(join(box.root, "site/data/listings.json"), "{\"committed\":1}");
  git("init", "-q");
  git("add", "site");
  git("commit", "-qm", "one");
  box.run();
  box.forget();
  assert.equal(states(box.run()).listings, "resumed");
  writeFileSync(join(box.root, "site/data/listings.json"), "{\"committed\":2}");
  git("add", "site/data/listings.json");
  git("commit", "-qm", "two");
  assert.equal(states(box.run()).listings, "finished");
  assert.ok(box.calls().includes("listings"));
}));

test("without a progress directory nothing is saved and the output streams as before", () => withTempDir("progress-off", (directory) => {
  const box = tree(directory);
  const seen = [];
  const receipt = box.run({
    progressDir: null, stdio: undefined, dependentMaterializers: undefined,
    spawn: (_command, _args, options) => { seen.push(options.stdio); return { status: 0 }; },
  });
  assert.equal(existsSync(box.progressDir), false);
  assert.deepEqual([...new Set(seen)], ["inherit"]);
  assert.equal(seen.length, 4);
  assert.equal(Object.hasOwn(receipt.commands[0], "started_at"), false);
}));
