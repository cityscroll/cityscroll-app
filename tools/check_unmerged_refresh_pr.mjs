#!/usr/bin/env node
// Name an open dated dataset-refresh pull request that has stayed unmerged
// past 24 hours. Production freshness fails at 36 hours, so this check is
// the earlier signal. It does not fail a publish that already succeeded:
// findings are printed and, with --write-findings, written for the owner
// alert. The scheduled job stays green either way so a later run can still
// report.
//
// Usage:
//   node tools/check_unmerged_refresh_pr.mjs
//   node tools/check_unmerged_refresh_pr.mjs --write-findings
//   node tools/check_unmerged_refresh_pr.mjs --from-file pulls.json

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const UNMERGED_REFRESH_HOLD_HOURS = 24;
export const PAGES_FRESHNESS_GATE_HOURS = 36;
export const REFRESH_BRANCH_PREFIXES = ["data/warehouse-refresh-", "data/first-class-refresh-"];
export const UNMERGED_REFRESH_FINDINGS_PATH = ".artifacts/unmerged-refresh-pr-findings.txt";

export function unmergedRefreshFindings(pulls, nowMs = Date.now()) {
  const now = Number(nowMs);
  return (Array.isArray(pulls) ? pulls : [])
    .filter((pull) => pull && (pull.state == null || pull.state === "OPEN"))
    .filter((pull) => REFRESH_BRANCH_PREFIXES.some((prefix) => String(pull.headRefName || "").startsWith(prefix)))
    .map((pull) => {
      const created = Date.parse(pull.createdAt);
      const ageHours = Number.isFinite(created) ? (now - created) / 3_600_000 : Number.NaN;
      return { pull, ageHours };
    })
    .filter((entry) => Number.isFinite(entry.ageHours) && entry.ageHours >= UNMERGED_REFRESH_HOLD_HOURS)
    .map(({ pull, ageHours }) => (
      `refresh data pull request #${pull.number} (${pull.headRefName}) is still unmerged after ${Math.floor(ageHours)}h; `
      + `production freshness fails at ${PAGES_FRESHNESS_GATE_HOURS}h.`
    ))
    .sort();
}

function loadPulls(argv) {
  const fromFile = argv.indexOf("--from-file");
  if (fromFile !== -1) {
    const file = argv[fromFile + 1];
    if (!file) throw new Error("--from-file needs a path");
    return JSON.parse(readFileSync(file, "utf8"));
  }
  const result = spawnSync("gh", [
    "pr", "list", "--state", "open", "--limit", "100",
    "--json", "number,headRefName,createdAt,state",
  ], { cwd: ROOT, encoding: "utf8" });
  if (result.status !== 0) {
    const detail = (result.stderr || result.error?.message || "gh pr list failed").trim();
    console.error(`unmerged refresh check could not list pull requests: ${detail}`);
    return [];
  }
  return JSON.parse(result.stdout || "[]");
}

function main(argv) {
  const findings = unmergedRefreshFindings(loadPulls(argv));
  if (argv.includes("--write-findings")) {
    const output = resolve(ROOT, UNMERGED_REFRESH_FINDINGS_PATH);
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, findings.length ? `${findings.join("\n")}\n` : "");
    console.log(`wrote ${UNMERGED_REFRESH_FINDINGS_PATH}: ${findings.length} finding(s)`);
  }
  for (const finding of findings) console.log(finding);
  if (!argv.includes("--write-findings")) {
    console.log(`${findings.length} finding(s)`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2));
}
