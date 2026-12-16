#!/usr/bin/env node

/**
 * Replay two historical CityScroll defects in disposable git worktrees.
 *
 * The same oracle runs on the verified pre-fix parent and the merged commit.
 * Results are historical coverage (`also_covers`), never `found_first`.
 * Requests and the preview instant are synthetic. No publisher is contacted.
 * Package stubs stand in only for modules the homepage branch does not call.
 *
 *   node tools/calibrate_invariant_replay.mjs --write-fixtures
 *   node tools/calibrate_invariant_replay.mjs --check
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CASES_PATH = "test/fixtures/invariant-calibration/cases.v1.json";
const REPLAY_PATH = "test/fixtures/invariant-calibration/replay.v1.json";
const REPLAY_SCHEMA = "cityscroll.invariant_calibration.v1";
const GIT_BINDINGS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
  "GIT_COMMON_DIR",
];

export const CALIBRATION_CONTROLS = Object.freeze([
  {
    control_id: "pr-3579-preview-no-acquisition",
    defect_id: "pr-3579-preview-side-effect",
    summary: "Pull request 3579: a refresh preview must not fall through into acquisition or writes.",
    layer: "tools/first_class_refresh.mjs",
    kind: "refresh-preview",
    before_sha: "7642b23f04851c94ab00568eab8e4279eb7273de",
    after_sha: "88e4e26140c0542c9509ee90731a6c378d079ab5",
  },
  {
    control_id: "pr-3458-tracking-query-homepage",
    defect_id: "pr-3458-tracking-query-homepage",
    summary: "Pull request 3458: a tracking-only root query stays on the homepage instead of the legacy Near You document.",
    layer: "worker/src/worker.mjs",
    kind: "homepage",
    entry: "worker",
    before_sha: "82d5de6cb912dcfe69bd4dd36e6c160631524df8",
    after_sha: "194099ab872e45e9ffa8791dfd141870578aa4b0",
  },
  {
    control_id: "pr-3461-pages-tracking-query",
    defect_id: "pr-3461-pages-tracking-query",
    summary: "Pull request 3461: the Pages edge keeps a tracking-only root query off the legacy Near You redirect.",
    layer: "site/_worker.js",
    kind: "homepage",
    entry: "pages",
    before_sha: "e8f492bec674df5398d6c9424cbe6deb916fb5f5",
    after_sha: "8646b0403b3d1e856129c20783959679731e34c7",
  },
]);

export function loadCalibrationCases(root = ROOT) {
  return JSON.parse(readFileSync(join(root, CASES_PATH), "utf8"));
}

export function selectsLegacyDocument(row) {
  if (row?.near_you_root === true) return true;
  if (typeof row?.location === "string" && row.location) {
    try {
      const path = new URL(row.location).pathname.replace(/\/+$/, "") || "/";
      if (path === "/near-you") return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function evaluateHomepageObservations(rows) {
  const byName = new Map((rows || []).map((row) => [row.name, row]));
  const problems = [];
  const bare = byName.get("bare");
  if (!bare || bare.status !== 200 || bare.location || selectsLegacyDocument(bare)) {
    problems.push({
      name: "bare",
      reason: "bare root was not a non-legacy 200 without a redirect",
    });
  }
  for (const name of ["tracking", "utm", "unknown"]) {
    const row = byName.get(name);
    if (!row) {
      problems.push({ name, reason: "missing observation" });
    } else if (selectsLegacyDocument(row) || row.status !== 200 || row.location) {
      problems.push({
        name,
        reason: "tracking or unrecognized query left the homepage",
        status: row.status,
        location: row.location,
        near_you_root: row.near_you_root === true,
      });
    }
  }
  for (const name of ["legacy", "mixed"]) {
    const row = byName.get(name);
    if (!row || !selectsLegacyDocument(row)) {
      problems.push({
        name,
        reason: "recognized Near You parameter did not select the legacy document",
      });
    }
  }
  return {
    pass: problems.length === 0,
    counterexample: problems[0] || null,
  };
}

export function evaluatePreviewRun(run) {
  const spawns = Array.isArray(run?.spawns) ? run.spawns : [];
  const previewOk = run?.stdout_schema === "cityscroll.first_class_due_list.v1" && Number(run?.due_count) > 0;
  const pass = run?.exit_code === 0 && spawns.length === 0 && previewOk && run?.worktree_clean === true;
  if (pass) return { pass: true, counterexample: null };
  if (spawns.length) {
    return {
      pass: false,
      counterexample: {
        reason: "preview spawned a producer",
        spawn: spawns[0],
        exit_code: run.exit_code,
      },
    };
  }
  return {
    pass: false,
    counterexample: {
      reason: "preview did not stay a read-only due list",
      exit_code: run?.exit_code ?? null,
      stdout_schema: run?.stdout_schema ?? null,
      due_count: run?.due_count ?? null,
      worktree_clean: run?.worktree_clean === true,
    },
  };
}

function gitEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of GIT_BINDINGS) delete env[key];
  delete env.FORCE_COLOR;
  return env;
}

function publicText(value, roots = []) {
  let text = String(value ?? "");
  for (const root of roots) {
    if (root) text = text.split(root).join("<worktree>");
  }
  return text
    .replace(/\/(?:Users|home)\/[A-Za-z0-9._-]+(?:\/[^\s"'`]*)?/g, "<home>")
    .replace(/\/Volumes\/[^\s"'`]*/g, "<volume>")
    .replace(/\/opt\/homebrew\/[^\s"'`]*/g, "node")
    .replace(/\/private\/var\/[^\s"'`]*/g, "<tmp>")
    .replace(/\/tmp\/[^\s"'`]*/g, "<tmp>");
}

function runGit(args, cwd) {
  return spawnSync("git", args, {
    cwd,
    env: gitEnv(),
    encoding: "utf8",
    timeout: 180_000,
  });
}

function assertGit(args, cwd) {
  const result = runGit(args, cwd);
  if (result.status !== 0) {
    throw new Error(publicText(`${args.join(" ")} failed: ${result.stderr || result.stdout}`, [cwd]));
  }
  return result;
}

function worktreeDirty(dir) {
  const result = assertGit(["status", "--porcelain"], dir);
  return result.stdout.split("\n").map((line) => line.trimEnd()).filter(Boolean);
}

function withWorktree(sha, fn) {
  const dir = mkdtempSync(join(tmpdir(), "invariant-calibration-"));
  rmSync(dir, { recursive: true, force: true });
  const added = runGit(["worktree", "add", "--detach", dir, sha], ROOT);
  if (added.status !== 0) {
    throw new Error(publicText(added.stderr || added.stdout, [dir]));
  }
  try {
    return fn(dir);
  } finally {
    runGit(["worktree", "remove", "--force", dir], ROOT);
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeSpawnTrap(logPath) {
  const trapPath = join(tmpdir(), `invariant-spawn-trap-${createHash("sha256").update(logPath).digest("hex").slice(0, 12)}.cjs`);
  writeFileSync(trapPath, `"use strict";
const fs = require("node:fs");
const cp = require("node:child_process");
const root = process.env.CALIBRATION_WORKTREE || "";
const log = process.env.CALIBRATION_SPAWN_LOG;
function rel(value) {
  const text = String(value);
  if (root && (text === root || text.startsWith(root + "/") || text.startsWith(root + "\\\\"))) {
    return text.slice(root.length).replace(/^[/\\\\]/, "") || ".";
  }
  if (text.includes("/") || text.includes("\\\\")) return text.split(/[/\\\\]/).pop();
  return text;
}
function record(kind, cmd, args) {
  const command = [rel(cmd), ...(Array.isArray(args) ? args.map(rel) : [])];
  fs.appendFileSync(log, JSON.stringify({ kind, command }) + "\\n");
  process.exit(86);
}
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]) {
  const original = cp[name];
  if (typeof original !== "function") continue;
  cp[name] = function (cmd, args, ...rest) {
    record(name, cmd, args);
    return original.apply(this, [cmd, args, ...rest]);
  };
}
`);
  return trapPath;
}

function installOfflineImportStubs(worktree) {
  const packages = [
    ["optin-token", "export function signToken(){return \"calibration-stub\"}\nexport function verifyToken(){return null}\nexport function listUnsubscribe(){return \"\"}\nexport function replyAddr(){return \"\"}\n"],
    ["@jimdc/sendcap", "export function capDecision(){return {allow:true}}\n"],
  ];
  for (const [name, source] of packages) {
    const dir = join(worktree, "worker/node_modules", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), `${JSON.stringify({
      name,
      version: "0.0.0-calibration-stub",
      type: "module",
      exports: "./index.mjs",
    })}\n`);
    writeFileSync(join(dir, "index.mjs"), source);
  }
}

function parsePreviewStdout(stdout) {
  try {
    const parsed = JSON.parse(stdout);
    return {
      stdout_schema: typeof parsed?.schema === "string" ? parsed.schema : null,
      due_count: Number.isInteger(parsed?.due_count) ? parsed.due_count : null,
    };
  } catch {
    return { stdout_schema: null, due_count: null };
  }
}

function sameDirtySet(before, after) {
  const left = [...before].sort();
  const right = [...after].sort();
  return left.length === right.length && left.every((line, index) => line === right[index]);
}

export function runRefreshPreview(root, cases = loadCalibrationCases()) {
  const logPath = join(tmpdir(), `invariant-spawn-${createHash("sha256").update(root).digest("hex").slice(0, 12)}.log`);
  rmSync(logPath, { force: true });
  const trapPath = writeSpawnTrap(logPath);
  const beforeDirty = worktreeDirty(root);
  try {
    const started = performance.now();
    const result = spawnSync(process.execPath, [
      "--require", trapPath, join(root, "tools/first_class_refresh.mjs"), ...cases.preview.argv,
    ], {
      cwd: root,
      env: gitEnv({
        CALIBRATION_WORKTREE: root,
        CALIBRATION_SPAWN_LOG: logPath,
      }),
      encoding: "utf8",
      timeout: 60_000,
    });
    const elapsed_ms = Math.round(performance.now() - started);
    let spawns = [];
    try {
      spawns = readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line).command);
    } catch {
      spawns = [];
    }
    const preview = parsePreviewStdout(result.stdout || "");
    return {
      exit_code: result.status,
      elapsed_ms,
      spawns,
      worktree_clean: sameDirtySet(beforeDirty, worktreeDirty(root)),
      stdout_schema: preview.stdout_schema,
      due_count: preview.due_count,
      stderr: publicText(result.stderr || "", [root]).slice(0, 500),
    };
  } finally {
    rmSync(logPath, { force: true });
    rmSync(trapPath, { force: true });
  }
}

function homepageProbeSource() {
  return `import { join } from "node:path";
import { pathToFileURL } from "node:url";
const root = process.env.CALIBRATION_WORKTREE;
const entry = process.env.CALIBRATION_ENTRY;
const cases = JSON.parse(process.env.CALIBRATION_CASES);
const target = entry === "worker" ? "worker/src/worker.mjs" : "site/_worker.js";
const loaded = await import(pathToFileURL(join(root, target)).href);
const handler = loaded.default.fetch.bind(loaded.default);
const env = entry === "pages" ? {
  ASSETS: {
    fetch(request) {
      const url = new URL(request.url);
      return new Response("<html><title>asset</title><main data-asset=\\"" + url.pathname + "\\">synthetic shell</main></html>", {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    },
  },
} : {};
const ctx = { waitUntil() {}, passThroughOnException() {} };
const rows = [];
for (const item of cases) {
  const response = await handler(new Request(item.url, { method: "GET", headers: { Accept: "text/html" } }), env, ctx);
  const body = await response.text();
  rows.push({
    name: item.name,
    status: response.status,
    location: response.headers.get("location"),
    bytes: body.length,
    near_you_root: body.includes("data-near-you-root"),
    promoted_marker: body.includes("Follow what New York City is doing"),
  });
}
process.stdout.write(JSON.stringify(rows));
`;
}

export function runHomepageProbe(root, entry, cases = loadCalibrationCases()) {
  if (entry === "worker") installOfflineImportStubs(root);
  const probePath = join(tmpdir(), `invariant-homepage-${entry}.mjs`);
  writeFileSync(probePath, homepageProbeSource());
  const beforeDirty = worktreeDirty(root);
  try {
    const started = performance.now();
    const result = spawnSync(process.execPath, [probePath], {
      cwd: root,
      env: gitEnv({
        CALIBRATION_WORKTREE: root,
        CALIBRATION_ENTRY: entry,
        CALIBRATION_CASES: JSON.stringify(cases.homepage_requests),
      }),
      encoding: "utf8",
      timeout: 60_000,
    });
    const elapsed_ms = Math.round(performance.now() - started);
    let rows = null;
    try {
      rows = JSON.parse(result.stdout || "");
    } catch {
      rows = null;
    }
    return {
      exit_code: result.status,
      elapsed_ms,
      rows,
      worktree_clean: sameDirtySet(beforeDirty, worktreeDirty(root)),
      stderr: publicText(result.stderr || "", [root]).slice(0, 500),
    };
  } finally {
    rmSync(probePath, { force: true });
  }
}

function sideRecord(control, sha, measured) {
  if (control.kind === "refresh-preview") {
    const verdict = evaluatePreviewRun(measured);
    return {
      sha,
      exit_code: measured.exit_code,
      worktree_clean: measured.worktree_clean,
      oracle_pass: verdict.pass,
      counterexample: verdict.counterexample,
      stdout_schema: measured.stdout_schema,
      due_count: measured.due_count,
      spawns: measured.spawns,
    };
  }
  const verdict = measured.rows
    ? evaluateHomepageObservations(measured.rows)
    : {
      pass: false,
      counterexample: {
        reason: "homepage probe produced no observations",
        exit_code: measured.exit_code,
        stderr: measured.stderr,
      },
    };
  return {
    sha,
    exit_code: measured.exit_code,
    worktree_clean: measured.worktree_clean,
    oracle_pass: verdict.pass,
    counterexample: verdict.counterexample,
    rows: measured.rows,
  };
}

function replaySide(control, sha, cases) {
  return withWorktree(sha, (dir) => {
    const measured = control.kind === "refresh-preview"
      ? runRefreshPreview(dir, cases)
      : runHomepageProbe(dir, control.entry, cases);
    return sideRecord(control, sha, measured);
  });
}

export function replayCalibration(root = ROOT) {
  const cases = loadCalibrationCases(root);
  const controls = CALIBRATION_CONTROLS.map((control) => {
    const before = replaySide(control, control.before_sha, cases);
    const after = replaySide(control, control.after_sha, cases);
    return {
      control_id: control.control_id,
      defect_id: control.defect_id,
      summary: control.summary,
      attribution: "also_covers",
      source_kind: "historical_replay",
      layer: control.layer,
      comparable: true,
      command: control.kind === "refresh-preview"
        ? ["node", "tools/first_class_refresh.mjs", ...cases.preview.argv]
        : ["node", "tools/calibrate_invariant_replay.mjs", "--write-fixtures"],
      requests: control.kind === "homepage" ? cases.homepage_requests.map((item) => item.url) : undefined,
      before,
      after,
    };
  });
  return {
    schema: REPLAY_SCHEMA,
    attribution: "also_covers",
    found_first: [],
    alternates_not_substituted: ["pr-3610", "pr-3205", "pr-3549"],
    alternate_note: "Pull requests 3579, 3458, and 3461 exposed comparable interfaces, so no synthetic mutant replaced an older API.",
    controls,
  };
}

export function calibrationReplayText(receipt) {
  return `${JSON.stringify(receipt, null, 2)}\n`;
}

function main() {
  const write = process.argv.includes("--write-fixtures");
  const check = process.argv.includes("--check");
  if (!write && !check) {
    console.error("usage: node tools/calibrate_invariant_replay.mjs --write-fixtures|--check");
    process.exitCode = 2;
    return;
  }
  const receipt = replayCalibration(ROOT);
  const text = calibrationReplayText(receipt);
  if (write) {
    writeFileSync(join(ROOT, REPLAY_PATH), text);
    console.log(`wrote ${REPLAY_PATH}`);
  }
  if (check) {
    const committed = readFileSync(join(ROOT, REPLAY_PATH), "utf8");
    if (committed !== text) {
      console.error("retained calibration replay does not match a fresh worktree replay");
      process.exitCode = 1;
      return;
    }
    console.log("calibration replay matches retained fixtures");
  }
  const failed = receipt.controls.filter((control) => control.before.oracle_pass || !control.after.oracle_pass);
  if (failed.length) {
    console.error(JSON.stringify(failed.map((control) => ({
      control_id: control.control_id,
      before: control.before.oracle_pass,
      after: control.after.oracle_pass,
      counterexample: control.before.counterexample,
    })), null, 2));
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main();
}
