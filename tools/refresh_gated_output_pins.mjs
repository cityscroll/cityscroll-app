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
  const texts = new Map();
  const rows = [];
  for (const dataset of datasets) {
    const local = path.join(sourceRoot, dataset.path);
    if (!existsSync(local)) {
      rows.push({ dataset_id: dataset.dataset_id, status: "gap", reason: "the rebuilt output is not in the tree" });
      continue;
    }
    if (!texts.has(dataset.pin)) texts.set(dataset.pin, readPinText(worktree, dataset.pin));
    const pin = JSON.parse(texts.get(dataset.pin));
    const prior = pin.datasets?.find((entry) => entry.dataset_id === dataset.dataset_id);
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
    const files = prior.files.map((entry) => publishedFiles.find((file) => file.path === entry.path)).filter(Boolean);
    if (files.length !== prior.files.length) {
      rows.push({ dataset_id: dataset.dataset_id, status: "gap", reason: "the release manifest does not cover the pin paths" });
      continue;
    }
    const unchanged = prior.release_id === manifest.release_id
      && prior.files.length === files.length
      && prior.files.every((file) => files.some((item) => item.path === file.path && item.sha256 === file.sha256 && item.bytes === file.bytes));
    if (unchanged) {
      rows.push({ dataset_id: dataset.dataset_id, status: "unchanged", release_id: prior.release_id });
      continue;
    }
    const updated = splicePinDataset(texts.get(dataset.pin), dataset.dataset_id, {
      dataset_id: dataset.dataset_id,
      release_id: manifest.release_id,
      files,
    });
    if (updated == null) {
      rows.push({ dataset_id: dataset.dataset_id, status: "gap", reason: "the pin row could not be located" });
      continue;
    }
    texts.set(dataset.pin, updated);
    rows.push({
      dataset_id: dataset.dataset_id,
      status: "advanced",
      release_id: manifest.release_id,
      previous_release_id: prior.release_id,
    });
  }
  for (const [pinPath, text] of texts) {
    if (rows.some((row) => row.status === "advanced" && datasets.find((dataset) => dataset.dataset_id === row.dataset_id)?.pin === pinPath)) {
      // determinism-lint: allow write the owning builder advances its gated pin rows from a published manifest
      writeFileSync(path.join(worktree, pinPath), text.endsWith("\n") ? text : `${text}\n`);
    }
  }
  const receipt = {
    schema: GATED_OUTPUT_PIN_RECEIPT_SCHEMA,
    status: rows.some((row) => row.status === "gap") ? "gap" : "pinned",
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
  const mismatched = [];
  for (const dataset of datasets) {
    let row = null;
    try {
      const pin = JSON.parse(readPinText(worktree, dataset.pin));
      row = pin.datasets?.find((entry) => entry.dataset_id === dataset.dataset_id) || null;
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
    path.join(worktree, "tools/publish_data_release.mjs"),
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
    path.join(worktree, "tools/publish_data_release.mjs"),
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
