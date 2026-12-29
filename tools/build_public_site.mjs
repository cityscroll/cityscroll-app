#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { discoverClientModuleGraph } from "./client_module_graph.mjs";
import { assertGeneratedOutputs } from "./generation_output_guard.mjs";
import { publicSiteSourceRoot, walkPublicSitePayload } from "./lib/public_site_payload.mjs";

const scriptRoot = dirname(fileURLToPath(import.meta.url));

function usage() {
  console.error("Usage: node tools/build_public_site.mjs [--source-dir DIR] [--site-dir DIR] [--capture-data officials]");
  process.exit(2);
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) usage();
    const key = arg.slice(2);
    if (key === "help") usage();
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) usage();
    result[key] = value;
    index += 1;
  }
  return result;
}

function copyTree(sourceRoot, destinationRoot) {
  rmSync(destinationRoot, { recursive: true, force: true });
  mkdirSync(destinationRoot, { recursive: true });
  const largeFilesByDirectory = new Map();
  walkPublicSitePayload(sourceRoot, ({ sourcePath, relativePath, entry }) => {
    const destinationPath = join(destinationRoot, relativePath.replaceAll("/", sep));
    const directory = dirname(destinationPath);
    mkdirSync(directory, { recursive: true });
    if (process.platform === "darwin" && entry.isFile() && statSync(sourcePath).size >= 256 * 1024) {
      if (!largeFilesByDirectory.has(directory)) largeFilesByDirectory.set(directory, []);
      largeFilesByDirectory.get(directory).push(sourcePath);
    } else {
      cpSync(sourcePath, destinationPath, { dereference: false });
    }
  });
  // Apple's cp clones APFS extents and falls back to copying across volumes.
  // Keep the existing file selection and symlink handling in the payload walker.
  for (const [directory, files] of largeFilesByDirectory) {
    for (let index = 0; index < files.length; index += 32) {
      execFileSync("/bin/cp", ["-c", ...files.slice(index, index + 32), directory]);
    }
  }
}

function publishClientCapabilityModules(sourceDir, siteSource, siteDir) {
  // The runtime overlay is already in siteDir. Walk that built tree so imports
  // inside the compiled chunks publish the capability modules they still load.
  const graph = discoverClientModuleGraph({
    rootDir: siteDir,
    sourceRoots: [siteDir, siteSource, sourceDir],
  });
  if (graph.missing.length) {
    throw new Error(`Client module graph has missing source modules: ${graph.missing.join(", ")}`);
  }

  const siteRoot = resolve(siteDir);
  const sitePrefix = siteRoot.endsWith(sep) ? siteRoot : `${siteRoot}${sep}`;
  for (const [urlPath, { sourcePath }] of graph.modules.entries()) {
    const resolvedSource = resolve(sourcePath);
    if (resolvedSource === siteRoot || resolvedSource.startsWith(sitePrefix)) continue;
    if (!urlPath.startsWith("/capabilities/") && !urlPath.startsWith("/site/")) {
      throw new Error(`Client module graph reaches a module outside the public payload: ${urlPath}`);
    }
    const destinationPath = join(siteDir, ...urlPath.slice(1).split("/"));
    mkdirSync(dirname(destinationPath), { recursive: true });
    cpSync(sourcePath, destinationPath);
  }
}

function publishTopicAppDocument(siteSource, siteDir) {
  const sourcePath = join(siteSource, "index.html");
  if (!existsSync(sourcePath)) return;
  const destinationPath = join(siteDir, "app", "index.html");
  mkdirSync(dirname(destinationPath), { recursive: true });
  cpSync(sourcePath, destinationPath);
}

const args = parseArgs(process.argv.slice(2));
const cwd = process.cwd();
const sourceDir = resolve(cwd, args["source-dir"] || ".");
const siteSource = publicSiteSourceRoot(sourceDir);
const siteDir = resolve(cwd, args["site-dir"] || "_site");

if (siteDir === sourceDir || siteDir === siteSource || siteDir.startsWith(`${sourceDir}${sep}`) && siteDir.startsWith(`${siteSource}${sep}`)) {
  throw new Error(`Refusing to overwrite source tree: ${siteDir}`);
}

copyTree(siteSource, siteDir);
// Pages and browser checks read the compiled runtime from the built site.
// The pin is absent for tiny fixtures that do not ship the public shell.
const runtimePin = join(sourceDir, "ops/application-runtime-release-pin.json");
if (existsSync(runtimePin)) {
  execFileSync(process.execPath, [
    join(scriptRoot, "hydrate_application_runtime_release.mjs"),
    "--source-dir", sourceDir,
    "--disposable-tree",
    "--overlay-site-dir", siteDir,
  ], { cwd: sourceDir, stdio: "inherit" });
}
// The refresh capture server has no Worker. Mirror only the two Worker data
// routes the official and committee pages read, using the same inputs the
// capture scripts use to select examples. Pages continues to exclude them.
if (args["capture-data"]) {
  if (args["capture-data"] !== "officials") usage();
  mkdirSync(join(siteDir, "data"), { recursive: true });
  for (const file of ["committee_graph_lookup.json", "person_hub_lookup.json"]) {
    cpSync(join(siteSource, "data", file), join(siteDir, "data", file));
  }
}
// Cloudflare Pages canonicalizes /index.html back to /. Publish the topic SPA
// as a directory document so root hash ingress has a stable destination that
// cannot collapse back onto the Near You home document.
publishTopicAppDocument(siteSource, siteDir);
publishClientCapabilityModules(sourceDir, siteSource, siteDir);
assertGeneratedOutputs({
  rootDir: cwd,
  boundary: "public-site-generation",
  outputs: [join(siteDir, "index.html"), join(siteDir, "app", "index.html")],
});
console.log(`Built public site from ${relative(cwd, siteSource) || "."} to ${relative(cwd, siteDir) || "."}`);
