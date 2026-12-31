#!/usr/bin/env node
// Build the Land defaults, both ZAP inputs, and the catalog as one generation.
// Publication uses the existing data-release publisher. A moved dependency,
// upload failure, mismatched digest, or failed consumer check restores the
// previous bytes and asks the publisher to roll the set back. Git pins change
// only after the whole set is bound and checked.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { replacingTheActiveRelease } from "./lib/active_release_baseline.mjs";
import {
  LAND_BUILDERS,
  LAND_CATALOG_PATH,
  LAND_DEFAULT_PATH,
  LAND_GIT_PATHS,
  LAND_LINKED_DATASETS,
  LAND_VERIFICATION,
  ZAP_BBL_PATH,
  ZAP_PROJECTS_PATH,
  bindLandGeneration,
  observedAtFor,
  proposeLandLinkedGeneration,
  updatePinText,
} from "./lib/linked_release_generation.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_PATHS = [LAND_DEFAULT_PATH, ZAP_BBL_PATH, ZAP_PROJECTS_PATH, LAND_CATALOG_PATH];
// Verification derives the tracked files here from the proposed catalog. A set
// that is not proposed must leave none of them behind.
const DERIVED_DIR = "site/data/land-project-geometry";
const HYDRATE_PINNED_INPUTS = ["tools/hydrate_r2_inputs.mjs", "--disposable-tree"];

function datasetForBuilder(command) {
  const script = command[0];
  if (script.includes("batch_precompute")) return "land-default";
  if (script.includes("zap_bbl")) return "zap-bbl-warehouse-lookup";
  if (script.includes("zap_warehouse")) return "zap-projects-warehouse-lookup";
  return "land-project-catalog";
}

function snapshot(root, paths) {
  const saved = new Map();
  for (const rel of paths) {
    const file = join(root, rel);
    saved.set(rel, existsSync(file) ? readFileSync(file) : null);
  }
  return saved;
}

function filesUnder(root, dir) {
  if (!dir || !existsSync(join(root, dir))) return [];
  const absolute = join(root, dir);
  return readdirSync(absolute, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1));
}

// The tracked Land files and every file under the derived directory, so a
// restore also removes what verification added there.
function snapshotGitState(root) {
  const saved = snapshot(root, [...LAND_GIT_PATHS, ...filesUnder(root, DERIVED_DIR)]);
  saved.derivedDir = DERIVED_DIR;
  return saved;
}

function restore(root, saved) {
  for (const rel of filesUnder(root, saved.derivedDir)) {
    if (!saved.has(rel)) unlinkSync(join(root, rel));
  }
  for (const [rel, bytes] of saved) {
    const file = join(root, rel);
    if (bytes == null) {
      if (existsSync(file)) unlinkSync(file);
      continue;
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  }
}

/** Another job may be publishing. An evening step waits this long for its turn, then fails and says who holds it. */
export const PUBLISH_WAIT_MS = 5 * 60 * 1000;

export function r2ArgsFromEnv(env) {
  const bucket = String(env.CITYSCROLL_R2_PUBLISH_BUCKET || "").trim();
  if (!bucket) return null;
  const args = [
    "--r2-api-bucket", bucket,
    "--channel", env.CITYSCROLL_R2_PUBLISH_CHANNEL || "production",
  ];
  const token = String(env.CITYSCROLL_R2_TOKEN_FILE || "").trim();
  if (token) args.push("--token-file", token);
  const account = String(env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  if (account) args.push("--account-id", account);
  args.push("--lock-wait-ms", String(PUBLISH_WAIT_MS));
  return args;
}

function defaultSpawn(executable, args, options) {
  const timeout = Number(options.env?.FIRST_CLASS_REFRESH_STEP_TIMEOUT_MS);
  return spawnSync(executable, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    timeout: Number.isFinite(timeout) && timeout > 0 ? timeout : undefined,
    killSignal: "SIGKILL",
  });
}

/** The end of what a publisher printed. A refusal without it cannot be told from any other. */
function said(result) {
  return String(result.stderr || result.error?.message || "it printed no reason").trim().slice(-2000);
}

function readBound(root) {
  return bindLandGeneration({
    defaultsText: readFileSync(join(root, LAND_DEFAULT_PATH), "utf8"),
    zapBblText: readFileSync(join(root, ZAP_BBL_PATH), "utf8"),
    zapProjectsText: readFileSync(join(root, ZAP_PROJECTS_PATH), "utf8"),
    catalogText: readFileSync(join(root, LAND_CATALOG_PATH), "utf8"),
  });
}

function writeReceipt(path, decision) {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(decision, null, 2)}\n`);
}

export function runLandLinkedBuild({ root, spawn = defaultSpawn, env = process.env, receiptPath = null }) {
  const saved = snapshot(root, SOURCE_PATHS);
  const commands = [];
  for (const command of LAND_BUILDERS) {
    const result = spawn(process.execPath, [join(root, command[0]), ...command.slice(1)], { cwd: root, env });
    commands.push({ command: ["node", ...command], status: result.status ?? 1 });
    if ((result.status ?? 1) !== 0) {
      restore(root, saved);
      const decision = {
        propose: false,
        status: "gap",
        gaps: [{ dataset_id: datasetForBuilder(command), reason: "build_failed" }],
        commands,
      };
      writeReceipt(receiptPath, decision);
      return decision;
    }
  }
  let bindingResult;
  try {
    bindingResult = readBound(root);
  } catch {
    restore(root, saved);
    const decision = {
      propose: false,
      status: "gap",
      gaps: [{ dataset_id: "land-project-catalog", reason: "moved_dependency" }],
      commands,
    };
    writeReceipt(receiptPath, decision);
    return decision;
  }
  if (!bindingResult.ok) {
    restore(root, saved);
    const decision = { propose: false, status: "gap", gaps: bindingResult.gaps, commands };
    writeReceipt(receiptPath, decision);
    return decision;
  }
  const decision = { propose: false, status: "bound", gaps: [], binding: bindingResult.binding, commands };
  writeReceipt(receiptPath, decision);
  return decision;
}

function loadPins(worktree) {
  const pins = {};
  const texts = {};
  for (const dataset of LAND_LINKED_DATASETS) {
    if (texts[dataset.pin]) continue;
    const text = readFileSync(join(worktree, dataset.pin), "utf8");
    texts[dataset.pin] = text;
    pins[dataset.pin] = JSON.parse(text);
  }
  return { pins, texts };
}

function expectedOf(binding, datasetId) {
  if (datasetId === "land-project-catalog") return binding.catalog;
  if (datasetId === "zap-projects-warehouse-lookup") return binding.zap_projects;
  return binding.zap_bbl;
}

function rollbackChanged(decision, { spawn, env, cwd, r2 }) {
  for (const item of decision.rollbacks || []) {
    spawn(process.execPath, [
      join(cwd, "tools/publish_data_release.mjs"),
      ...r2,
      "--rollback", item.dataset_id,
      "--to-release", item.release_id,
    ], { cwd, env });
  }
}

/**
 * Publish, bind and check the Land set, or leave the worktree on the pinned
 * generation. The cohort builds the catalog and both ZAP inputs in place, so a
 * set that is not proposed hydrates the pinned bytes back over them: whatever
 * runs next derives from the generation the pins name, never from a mix.
 */
export function runLandLinkedPropose(options) {
  const { worktree, spawn = defaultSpawn, env = process.env, receiptPath = null } = options;
  const decision = proposeOnce({ ...options, spawn, env, receiptPath });
  if (decision.propose) return decision;
  const result = spawn(process.execPath, [join(worktree, HYDRATE_PINNED_INPUTS[0]), ...HYDRATE_PINNED_INPUTS.slice(1)], {
    cwd: worktree,
    env,
  });
  const retained = { ...decision, retained_sources: (result.status ?? 1) === 0 ? "hydrated" : "failed" };
  writeReceipt(receiptPath, retained);
  return retained;
}

function proposeOnce({
  sourceRoot,
  worktree,
  spawn,
  env,
  receiptPath,
}) {
  const bindingResult = readBound(sourceRoot);
  const { pins, texts } = loadPins(worktree);
  if (!bindingResult.ok) {
    const decision = proposeLandLinkedGeneration({ bindingResult, pins, publications: {}, checks: [] });
    writeReceipt(receiptPath, decision);
    return decision;
  }
  const r2 = r2ArgsFromEnv(env);
  const publications = {};
  let publicationFailure = null;
  if (!r2) {
    const decision = proposeLandLinkedGeneration({
      bindingResult,
      pins,
      publications: {
        "land-project-catalog": { ok: false, reason: "upload_failure", changed: false },
      },
      checks: [],
    });
    writeReceipt(receiptPath, decision);
    return decision;
  }
  for (const dataset of LAND_LINKED_DATASETS) {
    const previous = pins[dataset.pin]?.datasets?.find((row) => row.dataset_id === dataset.dataset_id)?.release_id || null;
    const observedAt = observedAtFor(bindingResult.binding, dataset.dataset_id);
    const receiptFile = join(worktree, ".artifacts", `land-release-${dataset.dataset_id}.json`);
    mkdirSync(dirname(receiptFile), { recursive: true });
    const args = [
      join(worktree, "tools/publish_data_release.mjs"),
      ...r2,
      "--dataset", dataset.dataset_id,
      "--path", dataset.path,
      "--root-dir", sourceRoot,
      "--observed-at", observedAt,
      "--receipt-out", receiptFile,
    ];
    if (previous) args.push("--expected-previous-release", previous);
    const result = spawn(process.execPath, args, { cwd: worktree, env });
    if ((result.status ?? 1) !== 0) {
      publications[dataset.dataset_id] = { ok: false, reason: "upload_failure", changed: false };
      publicationFailure = { dataset_id: dataset.dataset_id, exit_status: result.status ?? null, stderr_tail: said(result) };
      console.error(`publish ${dataset.dataset_id} failed (exit ${publicationFailure.exit_status}):\n${publicationFailure.stderr_tail}`);
      break;
    }
    const body = JSON.parse(readFileSync(receiptFile, "utf8"));
    const expected = expectedOf(bindingResult.binding, dataset.dataset_id);
    publications[dataset.dataset_id] = {
      ok: true,
      changed: body.changed !== false && body.release_id !== previous,
      release_id: body.release_id,
      previous_release_id: body.previous_release_id || previous,
      files: [{ path: dataset.path, sha256: expected.sha256, bytes: expected.bytes }],
    };
  }
  let decision = proposeLandLinkedGeneration({ bindingResult, pins, publications, checks: [] });
  if (publicationFailure) decision = { ...decision, publication_failures: [publicationFailure] };
  if (!decision.propose) {
    rollbackChanged(decision, { spawn, env, cwd: worktree, r2 });
    writeReceipt(receiptPath, decision);
    return decision;
  }
  const saved = snapshotGitState(worktree);
  let pinText = { ...texts };
  for (const dataset of LAND_LINKED_DATASETS) {
    const expected = expectedOf(bindingResult.binding, dataset.dataset_id);
    const releaseId = publications[dataset.dataset_id].release_id;
    const updated = updatePinText(pinText[dataset.pin], dataset.dataset_id, {
      release_id: releaseId,
      sha256: expected.sha256,
      bytes: expected.bytes,
    });
    if (updated == null) {
      decision = proposeLandLinkedGeneration({
        bindingResult,
        pins,
        publications,
        checks: [{ dataset_id: dataset.dataset_id, status: 1, reason: "moved_dependency" }],
      });
      restore(worktree, saved);
      rollbackChanged(decision, { spawn, env, cwd: worktree, r2 });
      writeReceipt(receiptPath, decision);
      return decision;
    }
    pinText = { ...pinText, [dataset.pin]: updated };
  }
  writeFileSync(join(worktree, LAND_DEFAULT_PATH), readFileSync(join(sourceRoot, LAND_DEFAULT_PATH)));
  for (const [rel, text] of Object.entries(pinText)) writeFileSync(join(worktree, rel), text);
  const checks = [];
  for (const command of LAND_VERIFICATION) {
    const result = spawn(process.execPath, [join(worktree, command[0]), ...command.slice(1)], { cwd: worktree, env });
    const status = result.status ?? 1;
    if (status !== 0) {
      checks.push({
        status,
        dataset_id: "land-project-catalog",
        reason: `check_failed:${command.join(" ")}`,
      });
      break;
    }
  }
  decision = proposeLandLinkedGeneration({ bindingResult, pins, publications, checks });
  if (!decision.propose) {
    restore(worktree, saved);
    rollbackChanged(decision, { spawn, env, cwd: worktree, r2 });
  } else if (decision.status === "unchanged") {
    restore(worktree, saved);
  } else {
    decision = { ...decision, stage_paths: LAND_GIT_PATHS.filter((rel) => existsSync(join(worktree, rel))) };
  }
  writeReceipt(receiptPath, decision);
  return decision;
}

function parseArgs(argv) {
  const out = { build: false, propose: false, sourceRoot: ROOT, worktree: ROOT, receiptPath: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--build") out.build = true;
    else if (arg === "--propose") out.propose = true;
    else if (arg === "--source-root") out.sourceRoot = resolve(argv[++i]);
    else if (arg === "--worktree") out.worktree = resolve(argv[++i]);
    else if (arg === "--receipt-out") out.receiptPath = resolve(argv[++i]);
    else throw new Error(`unexpected argument: ${arg}`);
  }
  if (out.build === out.propose) throw new Error("specify exactly one of --build or --propose");
  return out;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const decision = args.build
      ? runLandLinkedBuild({
        root: args.worktree,
        receiptPath: args.receiptPath || join(args.worktree, ".artifacts/land-linked-generation.json"),
      })
      : runLandLinkedPropose({
        sourceRoot: args.sourceRoot,
        worktree: args.worktree,
        // An upload replaces the release the channel has active, not the one a pin names.
        spawn: replacingTheActiveRelease({
          spawn: defaultSpawn,
          datasetIds: LAND_LINKED_DATASETS.map((row) => row.dataset_id),
        }),
        receiptPath: args.receiptPath || join(args.worktree, ".artifacts/land-linked-generation.json"),
      });
    process.stdout.write(`${JSON.stringify({ status: decision.status, gaps: decision.gaps })}\n`);
    if (decision.status === "gap") process.exitCode = 1;
  } catch (error) {
    console.error(error?.stack || error);
    process.exitCode = 1;
  }
}
