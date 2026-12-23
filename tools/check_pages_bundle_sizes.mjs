#!/usr/bin/env node

import { readdirSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";

import { publicSitePayloadFiles, publicSiteSourceRoot } from "./lib/public_site_payload.mjs";

// Cloudflare Pages' per-file guard. The Worker has a separate uncompressed
// bundle ceiling: tools/worker_deploy_guard.mjs checks the pinned Wrangler
// dry-run metafile against the 64 MiB raw, 10 MB compressed, and startup budgets.
// Keep these checks separate because they measure different deploy artifacts.
export const MAX_PAGES_FILE_BYTES = 24 * 1024 * 1024;

// The production build refreshes source data on the runner before it builds, so
// a published file is larger at deploy time than the committed copy a pull
// request measured. That difference is why a file can pass every pull-request
// check and then fail the deploy. This is the margin reserved for it: a
// published file at or below the headroom mark has room for a refresh to grow
// it, and one above the mark is reported as out of headroom while it is still
// deploying rather than on the day it crosses the hard ceiling. It is the same
// figure the shared read model already packs its shards to
// (DEFAULT_PROCUREMENT_SHARD_MAX_BYTES in site/procurement_read_model_shards.mjs),
// so a sharded artifact satisfies it by construction.
export const PAGES_FILE_HEADROOM_BYTES = 18 * 1024 * 1024;

// Cloudflare Pages rejects deployments above 20,000 files on the current plan.
// Hold every built artifact below 19,000 files (hard CI and deploy ceiling) and
// warn above 18,000 files so retention or route growth is caught with headroom.
export const MAX_PAGES_FILE_COUNT = 19_000;
export const PAGES_FILE_COUNT_HEADROOM = 18_000;

function filesUnder(root) {
  const files = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  visit(root);
  return files;
}

function overLimit(files, limit) {
  return files
    .filter(({ bytes }) => bytes > limit)
    .sort((left, right) => left.path.localeCompare(right.path));
}

function builtPagesFiles(siteDir) {
  const root = resolve(siteDir);
  return filesUnder(root).map((path) => ({ path, bytes: statSync(path).size }));
}

export function oversizedPagesFiles(siteDir, limit = MAX_PAGES_FILE_BYTES) {
  return overLimit(builtPagesFiles(siteDir), limit);
}

/**
 * The same measurement taken against the site source instead of a built
 * payload, so the budget can be checked without a full build — in a unit
 * suite, or immediately after a build boundary regenerates a data artifact.
 * Only files the public site build actually publishes are measured.
 */
export function publishedSourceFiles(sourceDir = ".") {
  return publicSitePayloadFiles(publicSiteSourceRoot(resolve(sourceDir)));
}

export function oversizedPublishedSourceFiles(sourceDir = ".", limit = MAX_PAGES_FILE_BYTES) {
  return overLimit(publishedSourceFiles(sourceDir), limit);
}

export function topDirectoryFileCounts(files, root, topN = 8) {
  const counts = new Map();
  const base = resolve(root);
  for (const file of files) {
    const rel = (file.relativePath || relative(base, file.path)).replaceAll("\\", "/");
    const parts = rel.split("/");
    const bucket = parts.length <= 1 ? "(root)" : parts.slice(0, Math.min(2, parts.length - 1)).join("/");
    counts.set(bucket, (counts.get(bucket) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, topN)
    .map(([directory, count]) => ({ directory, count }));
}

export function checkPagesFileCount(
  files,
  { limit = MAX_PAGES_FILE_COUNT, headroom = PAGES_FILE_COUNT_HEADROOM } = {},
) {
  const count = files.length;
  return {
    count,
    limit,
    headroom,
    exceedsLimit: count > limit,
    exceedsHeadroom: count > headroom,
  };
}

function describe(finding) {
  const sizeMiB = (finding.bytes / (1024 * 1024)).toFixed(2);
  return `${relative(process.cwd(), finding.path)} (${finding.bytes} bytes, ${sizeMiB} MiB)`;
}

function parseFlag(argv, flag) {
  const index = argv.indexOf(flag);
  return index >= 0 && argv[index + 1] && !argv[index + 1].startsWith("--") ? argv[index + 1] : null;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  const argv = process.argv.slice(2);
  const sourceDir = parseFlag(argv, "--source-dir");
  const siteDirArg = parseFlag(argv, "--site-dir") || "_site";
  const measuredRoot = sourceDir ? publicSiteSourceRoot(resolve(sourceDir)) : resolve(siteDirArg);
  const files = sourceDir
    ? publishedSourceFiles(sourceDir)
    : builtPagesFiles(siteDirArg);
  const scope = sourceDir
    ? `the published files in ${sourceDir}`
    : `all files in ${siteDirArg}`;

  const findings = overLimit(files, MAX_PAGES_FILE_BYTES);
  for (const finding of findings) {
    console.error(
      `Cloudflare Pages bundle file exceeds the 24 MiB guard: ${describe(finding)}. `
      + "Pages rejects files over 25 MiB.",
    );
  }

  const fileCount = checkPagesFileCount(files);
  if (fileCount.exceedsLimit) {
    const topDirs = topDirectoryFileCounts(files, measuredRoot)
      .map(({ directory, count }) => `${directory}=${count}`)
      .join(", ");
    console.error(
      `Cloudflare Pages file count exceeds the ${fileCount.limit} file guard: `
      + `${fileCount.count} files in ${scope} (Pages rejects deployments over 20,000 files). `
      + `Top directories: ${topDirs}`,
    );
  } else if (fileCount.exceedsHeadroom) {
    console.warn(
      `Cloudflare Pages file count is out of headroom: ${fileCount.count} files in ${scope} `
      + `exceeds the ${fileCount.headroom} file headroom mark (hard ceiling ${fileCount.limit}).`,
    );
  }

  if (findings.length || fileCount.exceedsLimit) process.exitCode = 1;

  for (const finding of overLimit(files, PAGES_FILE_HEADROOM_BYTES)) {
    if (findings.includes(finding)) continue;
    console.warn(
      `Cloudflare Pages bundle file is out of refresh headroom: ${describe(finding)} is above the `
      + "18 MiB headroom mark, so a build-time source refresh can push it past the 24 MiB guard.",
    );
  }

  if (!findings.length && !fileCount.exceedsLimit) {
    console.log(
      `Cloudflare Pages bundle size guard passed: ${scope} `
      + `(${fileCount.count} files <= ${fileCount.limit}, all at or below 24 MiB)`,
    );
  }
}
