// Fails when worker/src fetches a public cityscroll.org/data address for a
// dataset that ops/first-class-refresh/r2-data-plane-datasets.json lists with
// git_commit false. Reads through readDataPlaneJson or handleDataPlaneRequest
// are the allowed path.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const workerSrc = path.join(repoRoot, "worker/src");
const manifestPath = path.join(repoRoot, "ops/first-class-refresh/r2-data-plane-datasets.json");

function movedDataPaths() {
  const document = JSON.parse(readFileSync(manifestPath, "utf8"));
  const files = new Set();
  const directories = [];
  for (const dataset of document.datasets || []) {
    if (dataset.git_commit !== false) continue;
    for (const entry of dataset.paths || []) {
      if (!entry.startsWith("site/data/")) continue;
      const relative = entry.slice("site/".length);
      if (/\.[a-z0-9]+$/i.test(relative)) files.add(relative);
      else directories.push(relative.endsWith("/") ? relative : `${relative}/`);
    }
  }
  return { files, directories };
}

function isMoved(pathname, moved) {
  const relative = String(pathname || "").replace(/^\//, "").split("?")[0];
  if (moved.files.has(relative)) return relative;
  const directory = moved.directories.find((prefix) => relative.startsWith(prefix));
  return directory ? relative : null;
}

function walk(dir) {
  const files = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) files.push(...walk(full));
    else if (name.endsWith(".mjs")) files.push(full);
  }
  return files;
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function stringBindings(source) {
  const bindings = new Map();
  const pattern = /\b(?:const|let)\s+([A-Z0-9_]+)\s*=\s*(["'`])(https:\/\/cityscroll\.org\/data\/[^"'`]+)\2/g;
  for (const match of source.matchAll(pattern)) bindings.set(match[1], match[3]);
  return bindings;
}

function callArguments(source, callee) {
  const found = [];
  const needle = `${callee}(`;
  let from = 0;
  while (from < source.length) {
    const start = source.indexOf(needle, from);
    if (start < 0) break;
    const open = start + needle.length - 1;
    let depth = 0;
    let end = open;
    for (; end < source.length; end += 1) {
      const char = source[end];
      if (char === "(") depth += 1;
      else if (char === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    found.push(source.slice(open + 1, end));
    from = end + 1;
  }
  return found;
}

function urlsIn(text, bindings) {
  const urls = [];
  for (const match of text.matchAll(/https:\/\/cityscroll\.org\/data\/[A-Za-z0-9_./-]+/g)) urls.push(match[0]);
  for (const [name, url] of bindings) {
    if (new RegExp(`\\b${name}\\b`).test(text)) urls.push(url);
  }
  return urls;
}

function compiledQueryLeak(source, bindings, moved) {
  if (!source.includes("fetchImpl(") || !source.includes("readDataPlaneJson")) {
    // Handled by the direct fetch scan when there is no data-store branch.
  }
  const leaks = [];
  const covered = new Set();
  const setMatch = source.match(/new Set\(\[([^\]]+)\]\)/);
  if (setMatch && source.includes("DATA_PLANE_JSON_URLS.has(q.url)") && source.includes("readDataPlaneJson(env, q.url)")) {
    for (const name of setMatch[1].split(",").map((part) => part.trim()).filter(Boolean)) {
      if (bindings.has(name)) covered.add(name);
    }
  }
  if (/q\.url\s*===\s*STAFFING_EXAMS/.test(source) && !/fetch(?:Impl)?\s*\(\s*STAFFING_EXAMS/.test(source)) {
    covered.add("STAFFING_EXAMS");
  }
  for (const [name, url] of bindings) {
    if (covered.has(name)) continue;
    if (!new RegExp(`url:\\s*${name}\\b`).test(source)) continue;
    const pathname = new URL(url).pathname;
    if (!isMoved(pathname, moved)) continue;
    if (source.includes("fetchImpl(") && /\$\{q\.url\}/.test(source)) leaks.push(`${name} -> ${pathname}`);
  }
  return leaks;
}

test("worker source does not fetch a moved cityscroll.org/data dataset by its public address", () => {
  const moved = movedDataPaths();
  assert.ok(moved.files.has("data/people_organizations_read_model.json"));
  const violations = [];
  for (const file of walk(workerSrc)) {
    if (file.endsWith(`${path.sep}data_plane_json.mjs`)) continue;
    const source = stripComments(readFileSync(file, "utf8"));
    const bindings = stringBindings(source);
    const fetches = [...callArguments(source, "fetch"), ...callArguments(source, "fetchImpl")];
    for (const args of fetches) {
      for (const url of urlsIn(args, bindings)) {
        const pathname = new URL(url).pathname;
        const hit = isMoved(pathname, moved);
        if (hit) violations.push(`${path.relative(repoRoot, file)} fetches ${hit}`);
      }
    }
    for (const leak of compiledQueryLeak(source, bindings, moved)) {
      violations.push(`${path.relative(repoRoot, file)} compiled query still fetches ${leak}`);
    }
  }
  assert.deepEqual(violations, []);
});
