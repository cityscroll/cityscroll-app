#!/usr/bin/env node

/**
 * Keep the provider-neutral preflight and required hosted validation jobs in parity.
 * Setup/reporting shell and local-only performance helpers are intentionally outside
 * the general command comparison. Functional checks additionally have reverse parity:
 * every required local browser command must appear in hosted CI.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const CI_PATH = join(ROOT, ".github", "workflows", "ci.yml");
const PREFLIGHT_PATH = join(ROOT, "tools", "preflight-required-checks.sh");
const A11Y_SHARD_RUNNER_PATH = join(ROOT, "tools", "run_a11y_ci_shard.sh");
// Source: the required validation graph declared in .github/workflows/ci.yml. The Unit
// aggregate owns the required status context; its matrix owns the hosted Unit commands.
const REQUIRED_JOBS = [
  "unit-family",
  "a11y-pr-shard",
  "required-functional-shard",
  "browser-journeys-pr",
  "reading-level",
];

function jobBlock(source, job) {
  const start = source.search(new RegExp(`^  ${job}:\\s*$`, "m"));
  if (start < 0) throw new Error(`required CI job is missing: ${job}`);
  const remainder = source.slice(start + 1);
  const nextJob = remainder.search(/^  [A-Za-z0-9_-]+:\s*$/m);
  return nextJob < 0 ? remainder : remainder.slice(0, nextJob);
}

function runBlocks(jobSource) {
  const lines = jobSource.split("\n");
  const blocks = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^        run:\s*(.*)$/);
    if (!match) continue;
    if (match[1] && match[1] !== "|") {
      blocks.push(match[1]);
      continue;
    }
    const block = [];
    for (let next = index + 1; next < lines.length; next += 1) {
      if (/^      - /.test(lines[next])) break;
      block.push(lines[next].replace(/^          /, ""));
      index = next;
    }
    blocks.push(block.join("\n"));
  }
  return blocks;
}

function joinShellContinuations(source) {
  const lines = source.split("\n");
  const commands = [];
  let current = "";
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    current += `${current ? " " : ""}${line.replace(/\\$/, "").trim()}`;
    if (!line.endsWith("\\")) {
      commands.push(current);
      current = "";
    }
  }
  if (current) commands.push(current);
  return commands;
}

function normalize(command) {
  return command
    .replace(/[;&]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isValidationCommand(command) {
  if (/^(?:if|then|else|fi|set|echo|sleep|gh|git)\b/.test(command)) return false;
  if (/^(?:python3|python)\s+-m\s+(?:pip|playwright)\b/.test(command)) return false;
  if (/^python3\s+tools\/local_site_server\.py\b/.test(command)) return false;
  if (/^node tools\/check_temp_leaks\.mjs\b/.test(command)) return false;
  // Each job that restores lookup-tail and meetings regenerates this lookup
  // before its own tests. It is per-job workspace setup, not a shared validation.
  if (/^node tools\/build_community_board_activity_lookup\.mjs$/.test(command)) return false;
  return /^(?:python3\s+test\/|node\s+(?:--test|tools\/)|npm\s+ci\b)/.test(command);
}

function parityKey(command) {
  // The local preflight checks the same no-disclaimer corpus without the hosted
  // runner's root/format flags. Keep that intentional invocation difference out
  // of the command-identity comparison.
  if (/^python3 test\/standards\/no_disclaimer_slop\.py\b/.test(command)) {
    return "python3 test/standards/no_disclaimer_slop.py";
  }
  // Hosted CI shards `test/*.test.mjs` 4 ways across parallel unit-family runners;
  // local preflight runs the full unsharded glob. Both cover the exact same corpus.
  if (/^node --test(?: --test-concurrency=\d+)? "\$\{shard_files\[@\]\}"$/.test(command)) {
    return "node --test test/*.test.mjs";
  }
  return command;
}

function hostedCommands(source, a11yShardRunnerSource = "") {
  const commands = [];
  for (const job of REQUIRED_JOBS) {
    for (const block of runBlocks(jobBlock(source, job))) {
      for (const command of joinShellContinuations(block).map(normalize)) {
        if (isValidationCommand(command)) commands.push({ job, command });
      }
    }
  }
  for (const command of joinShellContinuations(a11yShardRunnerSource).map(normalize)) {
    if (isValidationCommand(command)) {
      commands.push({ job: "a11y-shard-runner", command });
    }
  }
  return commands;
}

function localCommands(source) {
  const commands = [];
  const lines = source.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const marker = line.indexOf("run_and_fail ");
    const testMarker = /(?:^|\s)run_node_test(?:\s|$)/.exec(line);
    if (marker < 0 && !testMarker) continue;
    const isNodeTest = marker < 0;
    let command = isNodeTest
      ? line.slice(testMarker.index + testMarker[0].lastIndexOf("run_node_test") + "run_node_test".length).trim()
      : line.slice(marker + "run_and_fail ".length).trim();
    while (command.endsWith("\\") && index + 1 < lines.length) {
      command = `${command.slice(0, -1).trim()} ${lines[++index].trim()}`;
    }
    if (isNodeTest) command = `node --test ${command}`.trim();
    command = normalize(command.replace(/[)]+$/, ""));
    if (isValidationCommand(command)) commands.push(command);
  }
  return commands;
}

function functionalCommands(source) {
  const commands = [];
  const pattern = /\bpython3\s+test\/functional\/[A-Za-z0-9_./-]+\.py(?:\s+--[A-Za-z0-9_-]+)*/g;
  for (const command of joinShellContinuations(source)) {
    for (const match of command.matchAll(pattern)) commands.push(normalize(match[0]));
  }
  return [...new Set(commands)];
}

export function compareRequiredCheckParity({ ciSource, preflightSource, a11yShardRunnerSource = "" }) {
  const hosted = hostedCommands(ciSource, a11yShardRunnerSource);
  const local = new Set(localCommands(preflightSource).map(parityKey));
  const missing = hosted.filter(({ command }) => !local.has(parityKey(command)));
  const duplicateHosted = hosted
    .map(({ command }) => command)
    .filter((command, index, all) => all.indexOf(command) !== index);
  const localFunctional = functionalCommands(preflightSource);
  const hostedFunctional = new Set([
    ...functionalCommands(ciSource),
    ...functionalCommands(a11yShardRunnerSource),
  ]);
  const missingHostedFunctional = localFunctional.filter((command) => !hostedFunctional.has(command));
  return {
    hosted,
    local: [...local].sort(),
    missing,
    missingHostedFunctional,
    duplicateHosted: [...new Set(duplicateHosted)],
  };
}

function main() {
  if (!process.argv.includes("--check")) {
    console.error("usage: node tools/audit-required-check-parity.mjs --check");
    process.exitCode = 2;
    return;
  }
  const result = compareRequiredCheckParity({
    ciSource: readFileSync(CI_PATH, "utf8"),
    preflightSource: readFileSync(PREFLIGHT_PATH, "utf8"),
    a11yShardRunnerSource: readFileSync(A11Y_SHARD_RUNNER_PATH, "utf8"),
  });
  if (result.duplicateHosted.length) {
    throw new Error(`duplicate validation commands in required CI jobs: ${result.duplicateHosted.join(", ")}`);
  }
  if (result.missing.length) {
    const details = result.missing.map(({ job, command }) => `  ${job}: ${command}`).join("\n");
    throw new Error(`required hosted commands missing from local preflight contract:\n${details}`);
  }
  if (result.missingHostedFunctional.length) {
    const details = result.missingHostedFunctional.map((command) => `  ${command}`).join("\n");
    throw new Error(`required local functional commands missing from hosted CI:\n${details}`);
  }
  console.log(`required-check parity green (${result.hosted.length} hosted commands represented locally)`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
