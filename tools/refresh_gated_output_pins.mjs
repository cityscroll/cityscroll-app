#!/usr/bin/env node
/**
 * Publish the gated lookup-tail and organization-geography outputs and advance
 * their pin rows from the release manifest that was just stored.
 *
 *   --propose   publish each output whose bytes differ from its pin, then
 *               rewrite that pin row from the published manifest. A row is
 *               never rewritten from the local file alone.
 *   --check     exit non-zero unless every gated pin row names bytes its
 *               published release holds. This is the same fact a hydration
 *               into an empty root would prove for that dataset.
 *
 * Publication uses the warehouse release store. A pull-request check does not
 * run this command.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { splicePinDataset } from "./lib/linked_release_generation.mjs";
import {
  GATED_PIN_OUTPUTS,
  pinFilesFromManifest,
  pinRowHeldByRelease,
} from "./lib/gated_release_outputs.mjs";
import { r2ArgsFromEnv } from "./refresh_linked_land_generation.mjs";

export const GATED_OUTPUT_PIN_RECEIPT_SCHEMA = "cityscroll.gated_output_pin_receipt.v1";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VINTAGE_FIELDS = ["generated_at", "built_at", "as_of", "retrieved_at"];

function defaultSpawn(executable, args, options) {
  return spawnSync(executable, args, { cwd: options.cwd, env: options.env, encoding: "utf8" });
}

function readPinText(root, pinPath) {
  return readFileSync(path.join(root, pinPath), "utf8");
}

function writeReceipt(receiptPath, receipt) {
  if (!receiptPath) return;
  mkdirSync(path.dirname(receiptPath), { recursive: true });
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
}

function observedAt(root, rel) {
  try {
    const body = JSON.parse(readFileSync(path.join(root, rel), "utf8"));
    for (const field of VINTAGE_FIELDS) {
      const value = body?.[field];
      if (typeof value === "string" && value) return value;
    }
  } catch {
    return null;
  }
  return null;
}

function parseJsonFile(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function pinSlot(slots, pinPath) {
  for (let index = 0; index < 2; index += 1) {
    if (slots[index].pin === pinPath) return slots[index];
    if (slots[index].pin == null) {
      slots[index].pin = pinPath;
      return slots[index];
    }
  }
  return null;
}

function samePinFiles(left, right) {
  if (!left || !right || left.length !== right.length || left.length > 8) return false;
  for (let i = 0; i < 8; i += 1) {
    const file = left[i];
    if (!file) break;
    let found = false;
    for (let j = 0; j < 8; j += 1) {
      const item = right[j];
      if (!item) break;
      if (item.path === file.path && item.sha256 === file.sha256 && item.bytes === file.bytes) {
        found = true;
        break;
      }
    }
    if (!found) return false;
  }
  return true;
}

function filesForPrior(priorFiles, publishedFiles) {
  const files = [];
  if (!priorFiles || priorFiles.length > 8 || publishedFiles.length > 8) return files;
  for (let i = 0; i < 8; i += 1) {
    const entry = priorFiles[i];
    if (!entry) break;
    let match = null;
    for (let j = 0; j < 8; j += 1) {
      const file = publishedFiles[j];
      if (!file) break;
      if (file.path === entry.path) {
        match = file;
        break;
      }
    }
    if (match) files.push(match);
  }
  return files;
}

function datasetById(datasets, datasetId) {
  for (let index = 0; index < 8; index += 1) {
    const dataset = datasets[index];
    if (!dataset) break;
    if (dataset.dataset_id === datasetId) return dataset;
  }
  return null;
}

function rowForDataset(pin, datasetId) {
  const entries = pin?.datasets || [];
  for (let index = 0; index < entries.length; index += 1) {
    if (entries[index]?.dataset_id === datasetId) return entries[index];
  }
  return null;
}

/**
 * Publish changed outputs and splice pin rows from the release manifest.
 * `publish` returns `{ ok, manifest }` and must not invent a digest.
 */
export function proposeGatedOutputPins({
  sourceRoot = ROOT,
  worktree = sourceRoot,
  datasets = GATED_PIN_OUTPUTS,
  publish,
  receiptPath = null,
} = {}) {
  if (datasets.length > 8) throw new Error("gated pin cohort exceeds 8 outputs");
  const slots = [{ pin: null, text: null }, { pin: null, text: null }];
  const rows = [];
  for (let index = 0; index < 8; index += 1) {
    const dataset = datasets[index];
    if (!dataset) break;
    const local = path.join(sourceRoot, dataset.path);
    if (!existsSync(local)) {
      rows.push({ dataset_id: dataset.dataset_id, status: "gap", reason: "the rebuilt output is not in the tree" });
      continue;
    }
    const slot = pinSlot(slots, dataset.pin);
    if (!slot) {
      rows.push({ dataset_id: dataset.dataset_id, status: "gap", reason: "the pin cohort uses more than two pin files" });
      continue;
    }
    if (slot.text == null) slot.text = readPinText(worktree, dataset.pin);
    const pin = JSON.parse(slot.text);
    const prior = rowForDataset(pin, dataset.dataset_id);
    if (!prior) {
      rows.push({ dataset_id: dataset.dataset_id, status: "gap", reason: "the pin has no row for this dataset" });
      continue;
    }
    const vintage = observedAt(sourceRoot, dataset.path);
    if (!vintage) {
      rows.push({ dataset_id: dataset.dataset_id, status: "gap", reason: "the output carries no vintage" });
      continue;
    }
    const published = publish({ dataset, sourceRoot, worktree, observedAt: vintage, prior });
    const manifest = published?.manifest;
    if (!published?.ok || !pinRowHeldByRelease({ ...prior, release_id: manifest?.release_id, files: pinFilesFromManifest(manifest) }, manifest)) {
      rows.push({ dataset_id: dataset.dataset_id, status: "gap", reason: published?.reason || "the release manifest was not confirmed" });
      continue;
    }
    const publishedFiles = pinFilesFromManifest(manifest);
    const files = filesForPrior(prior.files, publishedFiles);
    if (files.length !== prior.files.length) {
      rows.push({ dataset_id: dataset.dataset_id, status: "gap", reason: "the release manifest does not cover the pin paths" });
      continue;
    }
    const unchanged = prior.release_id === manifest.release_id && samePinFiles(prior.files, files);
    if (unchanged) {
      rows.push({ dataset_id: dataset.dataset_id, status: "unchanged", release_id: prior.release_id });
      continue;
    }
    const updated = splicePinDataset(slot.text, dataset.dataset_id, {
      dataset_id: dataset.dataset_id,
      release_id: manifest.release_id,
      files,
    });
    if (updated == null) {
      rows.push({ dataset_id: dataset.dataset_id, status: "gap", reason: "the pin row could not be located" });
      continue;
    }
    slot.text = updated;
    rows.push({
      dataset_id: dataset.dataset_id,
      status: "advanced",
      release_id: manifest.release_id,
      previous_release_id: prior.release_id,
    });
  }
  for (let slotIndex = 0; slotIndex < 2; slotIndex += 1) {
    const slot = slots[slotIndex];
    if (!slot.pin || slot.text == null) continue;
    let advanced = false;
    for (let rowIndex = 0; rowIndex < 8; rowIndex += 1) {
      const row = rows[rowIndex];
      if (!row) break;
      if (row.status !== "advanced") continue;
      const dataset = datasetById(datasets, row.dataset_id);
      if (dataset?.pin === slot.pin) advanced = true;
    }
    if (advanced) {
      // determinism-lint: allow write the owning builder advances its gated pin rows from a published manifest
      writeFileSync(path.join(worktree, slot.pin), slot.text.endsWith("\n") ? slot.text : `${slot.text}\n`);
    }
  }
  let gap = false;
  for (let rowIndex = 0; rowIndex < 8; rowIndex += 1) {
    const row = rows[rowIndex];
    if (!row) break;
    if (row.status === "gap") gap = true;
  }
  const receipt = {
    schema: GATED_OUTPUT_PIN_RECEIPT_SCHEMA,
    status: gap ? "gap" : "pinned",
    datasets: rows,
  };
  writeReceipt(receiptPath, receipt);
  return receipt;
}

/** Fail when a pin row names bytes the release manifest does not hold. */
export function checkGatedOutputPins({
  worktree = ROOT,
  datasets = GATED_PIN_OUTPUTS,
  readManifest,
} = {}) {
  if (datasets.length > 8) throw new Error("gated pin cohort exceeds 8 outputs");
  const mismatched = [];
  for (let index = 0; index < 8; index += 1) {
    const dataset = datasets[index];
    if (!dataset) break;
    let row = null;
    try {
      const pin = JSON.parse(readPinText(worktree, dataset.pin));
      row = rowForDataset(pin, dataset.dataset_id);
    } catch (error) {
      mismatched.push({ dataset_id: dataset.dataset_id, reason: error.message });
      continue;
    }
    if (!row?.release_id) {
      mismatched.push({ dataset_id: dataset.dataset_id, reason: "the pin row is missing" });
      continue;
    }
    const manifest = readManifest(dataset.dataset_id, row.release_id);
    if (!pinRowHeldByRelease(row, manifest)) {
      mismatched.push({
        dataset_id: dataset.dataset_id,
        release_id: row.release_id,
        reason: "the pin names bytes its release does not hold",
      });
    }
  }
  return { ok: mismatched.length === 0, mismatched };
}

function spawnPublish(dataset, { sourceRoot, worktree, observedAt: vintage, env }) {
  const r2 = r2ArgsFromEnv(env);
  if (!r2) return { ok: false, reason: "no release store is configured" };
  const receiptFile = path.join(worktree, ".artifacts", `gated-output-pin-${dataset.dataset_id}.json`);
  mkdirSync(path.dirname(receiptFile), { recursive: true });
  const result = defaultSpawn(process.execPath, [
    path.join(worktree, "tools/gated_dataset_release.mjs"),
    ...r2,
    "--dataset", dataset.dataset_id,
    "--path", dataset.path,
    "--root-dir", sourceRoot,
    "--observed-at", vintage,
    "--include-manifest-files",
    "--receipt-out", receiptFile,
  ], { cwd: worktree, env });
  if ((result?.status ?? 1) !== 0) return { ok: false, reason: "the release was not confirmed" };
  const body = parseJsonFile(receiptFile);
  if (!body || body.dataset_id !== dataset.dataset_id || !body.release_id || !body.manifest_files) {
    return { ok: false, reason: "the release manifest was not confirmed" };
  }
  return {
    ok: true,
    manifest: {
      dataset_id: body.dataset_id,
      release_id: body.release_id,
      files: body.manifest_files,
    },
  };
}

function spawnReadManifest(datasetId, releaseId, { worktree, env }) {
  const r2 = r2ArgsFromEnv(env);
  if (!r2) return null;
  const receiptFile = path.join(worktree, ".artifacts", `gated-output-release-${datasetId}.json`);
  mkdirSync(path.dirname(receiptFile), { recursive: true });
  const result = defaultSpawn(process.execPath, [
    path.join(worktree, "tools/gated_dataset_release.mjs"),
    ...r2,
    "--show-release", datasetId,
    "--release-id", releaseId,
    "--receipt-out", receiptFile,
  ], { cwd: worktree, env });
  if ((result?.status ?? 1) !== 0) return null;
  return parseJsonFile(receiptFile);
}

function parseArgs(argv) {
  const out = { propose: false, check: false, sourceRoot: ROOT, worktree: ROOT, receiptPath: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--propose") out.propose = true;
    else if (arg === "--check") out.check = true;
    else if (arg === "--source-root") out.sourceRoot = path.resolve(argv[++i]);
    else if (arg === "--worktree") out.worktree = path.resolve(argv[++i]);
    else if (arg === "--receipt-out") out.receiptPath = path.resolve(argv[++i]);
    else throw new Error(`unexpected argument: ${arg}`);
  }
  if (out.propose === out.check) throw new Error("specify one of --propose or --check");
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.propose) {
      const receipt = proposeGatedOutputPins({
        sourceRoot: args.sourceRoot,
        worktree: args.worktree,
        receiptPath: args.receiptPath || path.join(args.worktree, ".artifacts/gated-output-pin-receipt.json"),
        publish: (spec) => spawnPublish(spec.dataset, { ...spec, env: process.env }),
      });
      process.stdout.write(`${JSON.stringify({ status: receipt.status, datasets: receipt.datasets })}\n`);
      if (receipt.status !== "pinned") process.exitCode = 1;
    } else {
      const coverage = checkGatedOutputPins({
        worktree: args.worktree,
        readManifest: (datasetId, releaseId) => spawnReadManifest(datasetId, releaseId, {
          worktree: args.worktree,
          env: process.env,
        }),
      });
      process.stdout.write(`${JSON.stringify(coverage)}\n`);
      if (!coverage.ok) process.exitCode = 1;
    }
  } catch (error) {
    console.error(error?.stack || error);
    process.exitCode = 1;
  }
}
