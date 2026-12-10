#!/usr/bin/env node
/**
 * Mechanical tracker for the site/data/ -> Cloudflare R2 migration.
 *
 * Uses the repository's authoritative R2 registry (ops/first-class-refresh/r2-data-plane-datasets.json),
 * Git tree sizes (`git ls-tree -r -l HEAD -- site/data`), and the exact retirement guards from
 * `ops/first-class-refresh/rebuild-committed-read-models.mjs` to measure:
 *   - Total tracked site/data/ MB and file count
 *   - Datasets with git_commit=false (commits stopped) vs files actually deleted from Git
 *   - Remaining MB still committed in Git per dataset, with exact blocking reader/gate counts
 *   - Unregistered site/data/ tail MB
 *
 * Usage:
 *   node tools/r2_migration_progress.mjs [--json-out <file>] [--markdown-out <file>]
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readR2DatasetRegistry,
  releaseGroupMemberIds,
  retiredDatasetReaders,
  retiredDatasetsGatedOnTrackedCopy,
  trackedFiles,
} from "../ops/first-class-refresh/rebuild-committed-read-models.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function round1(value) {
  return Math.round(value * 10) / 10;
}

function bytesToMb(bytes) {
  return round1(bytes / (1024 * 1024));
}

export function listTrackedSiteDataSizes(root = ROOT) {
  const out = execFileSync("git", ["-C", root, "ls-tree", "-r", "-l", "HEAD", "--", "site/data"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return out
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      const meta = line.slice(0, tab).trim().split(/\s+/);
      return { path: line.slice(tab + 1), bytes: Number(meta[3]) || 0 };
    });
}

/**
 * Pure report builder (accepts injected sizes, registry, contracts, and reader/gate evaluators
 * so unit tests can verify calculations deterministically without scanning the repo).
 */
export function buildR2MigrationProgress({
  r2Registry,
  siteDataEntries = [],
  sourceContracts = { first_class_artifacts: [] },
  evaluateReaders = () => [],
  evaluateGates = () => [],
  generatedAt = new Date().toISOString(),
} = {}) {
  const groupMembers = releaseGroupMemberIds(r2Registry);
  const matchedPaths = new Set();
  const datasets = [];

  for (const ds of r2Registry?.datasets || []) {
    const prefixes = ds.paths || [];
    let bytes = 0;
    let fileCount = 0;
    for (const entry of siteDataEntries) {
      if (prefixes.some((pre) => entry.path === pre || entry.path.startsWith(`${pre}/`))) {
        bytes += entry.bytes;
        fileCount += 1;
        matchedPaths.add(entry.path);
      }
    }

    const simulated = { ...r2Registry, datasets: [{ ...ds, git_commit: false }] };
    const readers = ds.git_commit === false
      ? []
      : evaluateReaders(simulated).map((v) => v.reader);
    const blockingGates = ds.git_commit === false
      ? []
      : evaluateGates(simulated, sourceContracts).map((v) => v.artifact_id || v.path);

    let stage;
    if (ds.git_commit === false && bytes === 0) {
      stage = "fully_retired";
    } else if (ds.git_commit === false && bytes > 0) {
      stage = "commits_stopped_files_remaining";
    } else if (readers.length === 0 && blockingGates.length === 0) {
      stage = "ready_to_retire";
    } else {
      stage = "blocked_by_readers_or_gates";
    }

    datasets.push({
      dataset_id: ds.dataset_id,
      tier: ds.tier || "unknown",
      in_release_group: groupMembers.has(ds.dataset_id),
      git_commit: ds.git_commit !== false,
      tracked_bytes: bytes,
      tracked_mb: bytesToMb(bytes),
      tracked_files: fileCount,
      blocking_reader_count: readers.length,
      blocking_gate_count: blockingGates.length,
      sample_readers: readers.slice(0, 5),
      blocking_gates: blockingGates,
      stage,
    });
  }

  datasets.sort((a, b) => b.tracked_bytes - a.tracked_bytes || a.dataset_id.localeCompare(b.dataset_id));

  let unregisteredBytes = 0;
  let unregisteredFiles = 0;
  for (const entry of siteDataEntries) {
    if (!matchedPaths.has(entry.path)) {
      unregisteredBytes += entry.bytes;
      unregisteredFiles += 1;
    }
  }

  const totalBytes = siteDataEntries.reduce((sum, e) => sum + e.bytes, 0);
  const stageCounts = {
    fully_retired: 0,
    commits_stopped_files_remaining: 0,
    ready_to_retire: 0,
    blocked_by_readers_or_gates: 0,
  };
  for (const row of datasets) stageCounts[row.stage] += 1;

  return {
    schema: "cityscroll.r2-migration-progress.v1",
    generated_at: generatedAt,
    summary: {
      total_site_data_mb: bytesToMb(totalBytes),
      total_site_data_files: siteDataEntries.length,
      registered_datasets: datasets.length,
      git_commit_false_count: datasets.filter((d) => !d.git_commit).length,
      fully_retired_count: stageCounts.fully_retired,
      commits_stopped_files_remaining_count: stageCounts.commits_stopped_files_remaining,
      commits_stopped_remaining_mb: bytesToMb(
        datasets.filter((d) => d.stage === "commits_stopped_files_remaining").reduce((s, d) => s + d.tracked_bytes, 0),
      ),
      ready_to_retire_count: stageCounts.ready_to_retire,
      ready_to_retire_mb: bytesToMb(
        datasets.filter((d) => d.stage === "ready_to_retire").reduce((s, d) => s + d.tracked_bytes, 0),
      ),
      blocked_count: stageCounts.blocked_by_readers_or_gates,
      blocked_mb: bytesToMb(
        datasets.filter((d) => d.stage === "blocked_by_readers_or_gates").reduce((s, d) => s + d.tracked_bytes, 0),
      ),
      unregistered_mb: bytesToMb(unregisteredBytes),
      unregistered_files: unregisteredFiles,
    },
    datasets,
  };
}

export function formatR2ProgressMarkdown(report) {
  const s = report.summary;
  const lines = [
    "## `site/data/` → Cloudflare R2 Migration Progress",
    "",
    `- **Generated:** ${report.generated_at}`,
    `- **Tracked \`site/data/\` footprint:** **${s.total_site_data_mb} MB** (${s.total_site_data_files} files)`,
    `- **R2-registered datasets:** ${s.registered_datasets} total — **${s.fully_retired_count} fully retired** (0 MB in Git), **${s.commits_stopped_files_remaining_count} commits stopped** (${s.commits_stopped_remaining_mb} MB awaiting deletion), **${s.ready_to_retire_count} ready to retire** (${s.ready_to_retire_mb} MB), **${s.blocked_count} blocked by readers/gates** (${s.blocked_mb} MB)`,
    `- **Unregistered \`site/data/\` tail:** ${s.unregistered_mb} MB (${s.unregistered_files} files)`,
    "",
    "### Top remaining tracked datasets",
    "",
    "| Dataset | Tier | Tracked MB | Files | `git_commit` | Stage | Blockers |",
    "| --- | --- | ---: | ---: | --- | --- | --- |",
  ];

  const top = report.datasets.filter((d) => d.tracked_bytes > 0).slice(0, 15);
  for (const d of top) {
    const blockers = d.stage === "commits_stopped_files_remaining"
      ? "awaiting clean-checkout deletion"
      : d.blocking_reader_count === 0 && d.blocking_gate_count === 0
        ? "none"
        : `${d.blocking_reader_count} readers, ${d.blocking_gate_count} gates`;
    lines.push(`| \`${d.dataset_id}\` | ${d.tier} | ${d.tracked_mb} | ${d.tracked_files} | \`${d.git_commit}\` | ${d.stage} | ${blockers} |`);
  }
  return `${lines.join("\n")}\n`;
}

export function measureRepositoryR2Progress(root = ROOT) {
  const r2Registry = readR2DatasetRegistry(root);
  const sourceContracts = JSON.parse(readFileSync(path.join(root, "site/data/source_contracts.json"), "utf8"));
  const files = trackedFiles(root);
  const siteDataEntries = listTrackedSiteDataSizes(root);
  return buildR2MigrationProgress({
    r2Registry,
    siteDataEntries,
    sourceContracts,
    evaluateReaders: (sim) => retiredDatasetReaders(sim, { root, files }),
    evaluateGates: (sim, contracts) => retiredDatasetsGatedOnTrackedCopy(sim, contracts),
  });
}

function main(argv = process.argv.slice(2)) {
  let jsonOut = "";
  let markdownOut = "";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--json-out") jsonOut = argv[(i += 1)];
    else if (argv[i] === "--markdown-out") markdownOut = argv[(i += 1)];
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  const report = measureRepositoryR2Progress(ROOT);
  const md = formatR2ProgressMarkdown(report);
  if (jsonOut) writeFileSync(jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  if (markdownOut) writeFileSync(markdownOut, md, "utf8");
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, md, { encoding: "utf8", flag: "a" });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
