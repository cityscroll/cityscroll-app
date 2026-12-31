#!/usr/bin/env node
// Summarize a committed read-model rebuild that did not verify, from its own
// receipt and the refresh receipts that fed it. The scheduler keeps only the
// tail of the delivery's output, so this puts the failed and skipped steps,
// what blocked each, the failing gates and the refresh commands that did not
// succeed into a few short lines at the end of that output.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_LISTED = 6;
const MAX_TESTS = 6;

function listed(items, max = MAX_LISTED) {
  if (items.length <= max) return items.join(", ");
  return `${items.slice(0, max).join(", ")} (+${items.length - max} more)`;
}

// Per-line matchers stay in helpers so each line is tested once, outside the
// loops that call them.
function isErrorHead(entry) {
  return /^(\w*Error\b|Error \[)/.test(entry);
}

function mentionsError(entry) {
  return /error/i.test(entry);
}

function withoutDuration(name) {
  return name.replace(/\s*\([\d.]+m?s\)\s*$/, "");
}

function shortGateReason(reason) {
  return reason.replace(/^check gates failed:\s*/, "check gates: ");
}

function firstErrorLine(tail, root) {
  const lines = String(tail || "").split("\n").map((line) => line.trim()).filter(Boolean);
  const line = lines.find(isErrorHead) || lines.find(mentionsError) || lines.at(-1) || "";
  const local = root ? line.split(`${root}/`).join("") : line;
  return local.length > 160 ? `${local.slice(0, 157)}...` : local;
}

function failingTests(summary) {
  const names = [];
  for (const raw of String(summary || "").split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("✖ ") || line.includes("failing tests:")) continue;
    const name = withoutDuration(line.slice(2));
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

/**
 * @param {object} rebuild the first-class rebuild receipt
 * @param {object[]} refreshes the refresh receipts the rebuild read
 * @param {{root?: string}} [options] a checkout prefix to strip from messages
 */
export function summarizeRebuildFailure(rebuild, refreshes = [], options = {}) {
  const steps = Array.isArray(rebuild?.steps) ? rebuild.steps : [];
  const stepIds = new Set(steps.map((step) => step.id));
  const failed = steps.filter((step) => step.status === "failed");
  const skipped = steps.filter((step) => step.status === "skipped" && step.skip_reason !== "kept_prior_output");
  // A step skipped behind another step is a dependent. The steps skipped
  // behind an input (or with no recorded cause) are where the chain starts.
  const roots = skipped.filter((step) => !stepIds.has(step.blocked_by));
  const families = rebuild?.verification?.families || [];
  const failedFamilies = families.filter((family) => family.status !== "succeeded");
  const commands = refreshes.flatMap((receipt) => receipt?.commands || [])
    .filter((row) => (row.kind === "acquisition" || row.kind === "owning-builder") && row.status === "failed");

  const lines = [];
  if (failed.length) {
    lines.push(`Rebuild steps failed (${failed.length}): ${listed(failed.map((step) =>
      `${step.id}${step.exit_code != null ? ` exit ${step.exit_code}` : ""}`))}`);
  }
  if (skipped.length) {
    lines.push(roots.length
      ? `Rebuild steps skipped (${skipped.length}), blocked at: ${listed(roots.map((step) =>
        `${step.id} <- ${step.blocked_by || "unrecorded"}`))}; ${skipped.length - roots.length} more skipped behind those`
      : `Rebuild steps skipped (${skipped.length}), all behind the failed steps`);
  }
  for (const family of failedFamilies) {
    const tests = failingTests(family.failure_summary);
    const detail = family.reason
      ? shortGateReason(family.reason)
      : tests.length ? `tests: ${listed(tests, MAX_TESTS)}` : `exit ${family.exit_code ?? "unknown"}`;
    lines.push(`Gate ${family.family} failed: ${detail}`);
  }
  for (const row of commands) {
    lines.push(`Refresh command failed: ${row.command.slice(1).join(" ")}: ${firstErrorLine(row.output_tail, options.root)}`);
  }

  const parts = [];
  if (failedFamilies.length) parts.push(`gates failed: ${failedFamilies.map((family) => family.family).join(", ")}`);
  if (failed.length) parts.push(`${failed.length} step(s) failed`);
  if (skipped.length) {
    const inputs = [...new Set(roots.map((step) => step.blocked_by || "unrecorded"))];
    parts.push(`${skipped.length} step(s) skipped behind ${inputs.length ? listed(inputs, 3) : "the failed steps"}`);
  }
  if (commands.length) parts.push(`refresh failed: ${listed(commands.map((row) => row.command[1]), 3)}`);
  return { lines, headline: parts.join("; ") };
}

function main(argv) {
  let rebuildPath = null;
  const refreshPaths = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--rebuild-receipt") rebuildPath = argv[++index];
    else if (argv[index] === "--refresh-receipt") refreshPaths.push(argv[++index]);
  }
  if (!rebuildPath) throw new Error("--rebuild-receipt is required");
  const read = (path) => JSON.parse(readFileSync(resolve(path), "utf8"));
  if (!existsSync(resolve(rebuildPath))) {
    const line = "The rebuild wrote no receipt; its failed and skipped steps are unknown.";
    console.log(argv.includes("--headline") ? "no rebuild receipt" : line);
    return;
  }
  const summary = summarizeRebuildFailure(read(rebuildPath),
    refreshPaths.filter((path) => existsSync(resolve(path))).map(read), { root: process.cwd() });
  console.log(argv.includes("--headline") ? summary.headline : summary.lines.join("\n"));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
