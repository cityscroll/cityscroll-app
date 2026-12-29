#!/usr/bin/env node
// Pinned replay for retiring the unbundled site/app modules.
//
// Builds the public site twice, offline, from frozen inputs: once from a base
// revision that still tracks site/app/*.mjs and once from the current checkout
// that does not. Every published file is hashed on both sides and compared.
//
//   node test/pinned-replay/unbundled_module_retirement_replay.mjs --base <revision> [--declared a,b] [--receipt FILE]
//
// --declared names published files this change edits on purpose. Exit status is 0
// only when every other published file has the same bytes on both sides.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const RETIRED_DIR = "site/app";
const RUNTIME_PIN = "ops/application-runtime-release-pin.json";
const COMMAND = "node test/pinned-replay/unbundled_module_retirement_replay.mjs --base <revision>";

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || value === undefined) {
      console.error(`Usage: ${COMMAND} [--receipt FILE]`);
      process.exit(2);
    }
    args[key.slice(2)] = value;
  }
  return args;
}

const git = (args, cwd = ROOT) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28 });
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function hashTree(root) {
  const files = new Map();
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const bytes = readFileSync(path);
    files.set(relative(root, path).split(sep).join("/"), { sha256: sha256(bytes), bytes: bytes.length });
  }
  return files;
}

function treeDigest(files) {
  const hash = createHash("sha256");
  for (const path of [...files.keys()].sort()) hash.update(`${path}\0${files.get(path).sha256}\n`);
  return hash.digest("hex");
}

function build(checkout, siteDir) {
  execFileSync(process.execPath, [join(checkout, "tools/build_public_site.mjs"), "--site-dir", siteDir], {
    cwd: checkout,
    stdio: ["ignore", "ignore", "inherit"],
  });
  return hashTree(siteDir);
}

const args = parseArgs(process.argv.slice(2));
if (!args.base) {
  console.error(`Usage: ${COMMAND} [--receipt FILE]`);
  process.exit(2);
}

const started = performance.now();
const declared_arg = args.declared ?? "";
const baseRevision = git(["rev-parse", `${args.base}^{commit}`]).trim();
const scratch = mkdtempSync(join(tmpdir(), "module-retirement-replay-"));
const baseCheckout = join(scratch, "base");
let receipt;
try {
  git(["worktree", "add", "--detach", "--quiet", baseCheckout, baseRevision]);

  // Frozen inputs: the modules as the base revision tracks them, and the pin
  // that names the compiled runtime both builds publish.
  const retired = git(["ls-tree", "-r", "--name-only", baseRevision, "--", RETIRED_DIR])
    .split("\n")
    .filter((path) => path.endsWith(".mjs"))
    .sort()
    .map((path) => {
      const bytes = readFileSync(join(baseCheckout, path));
      return { path, sha256: sha256(bytes), bytes: bytes.length };
    });
  const pinInputs = [
    ["base", baseCheckout],
    ["head", ROOT],
  ].map(([side, checkout]) => {
    const bytes = readFileSync(join(checkout, RUNTIME_PIN));
    return { side, path: RUNTIME_PIN, sha256: sha256(bytes), bytes: bytes.length };
  });
  const headModules = readdirSync(join(ROOT, "site"), { withFileTypes: true }).some(
    (entry) => entry.name === "app" && entry.isDirectory(),
  )
    ? readdirSync(join(ROOT, RETIRED_DIR), { recursive: true }).filter((name) => String(name).endsWith(".mjs")).length
    : 0;

  const base = build(baseCheckout, join(scratch, "site-base"));
  const head = build(ROOT, join(scratch, "site-head"));

  const declared = new Set(String(args.declared ?? "").split(",").filter(Boolean));
  const differences = [];
  for (const path of [...new Set([...base.keys(), ...head.keys()])].sort()) {
    const before = base.get(path);
    const after = head.get(path);
    if (before && after && before.sha256 === after.sha256) continue;
    differences.push({
      path,
      kind: !before ? "only_in_head" : !after ? "only_in_base" : "changed",
      declared: declared.has(path),
      base_sha256: before?.sha256 ?? null,
      head_sha256: after?.sha256 ?? null,
    });
  }

  receipt = {
    schema: "cityscroll.unbundled-module-retirement-replay.v1",
    command: COMMAND.replace("<revision>", baseRevision) + (declared_arg ? ` --declared ${declared_arg}` : ""),
    base_revision: baseRevision,
    inputs: {
      retired_modules: retired,
      retired_module_count: retired.length,
      retired_module_bytes: retired.reduce((sum, item) => sum + item.bytes, 0),
      runtime_pin: pinInputs,
      head_modules_under_retired_directory: headModules,
    },
    compared: {
      unit: "published site files",
      base_files: base.size,
      head_files: head.size,
      base_tree_sha256: treeDigest(base),
      head_tree_sha256: treeDigest(head),
    },
    differences: {
      count: differences.length,
      declared_count: differences.filter((item) => item.declared).length,
      undeclared_count: differences.filter((item) => !item.declared).length,
      examples: differences.slice(0, 20),
    },
    run_time_ms: Math.round(performance.now() - started),
    verdict: headModules !== 0 || differences.some((item) => !item.declared)
      ? "different"
      : differences.length === 0 ? "identical" : "identical_except_declared",
    not_established: [
      "That the compiled runtime behaves like the retired modules in a browser; its behavior tests live with its source.",
      "That the deployed site matches this local build; deployment is checked by the release workflow.",
      "Anything about generated data absent from both checkouts; both sides build from the same tracked inputs.",
    ],
  };
} finally {
  try { git(["worktree", "remove", "--force", baseCheckout]); } catch { /* the scratch directory is removed below */ }
  rmSync(scratch, { recursive: true, force: true });
  try { git(["worktree", "prune"]); } catch { /* nothing to prune */ }
}

const text = `${JSON.stringify(receipt, null, 2)}\n`;
if (args.receipt) writeFileSync(resolve(args.receipt), text);
console.log(
  `${receipt.verdict}: ${receipt.compared.base_files} base files, ${receipt.compared.head_files} head files, ` +
    `${receipt.differences.count} difference(s), ${receipt.inputs.retired_module_count} retired module(s), ${receipt.run_time_ms} ms`,
);
process.exit(receipt.verdict === "different" ? 1 : 0);
