#!/usr/bin/env node
/**
 * Digest for the compiled application runtime.
 *
 *   node tools/site_module_architecture.mjs --check
 *   node tools/site_module_architecture.mjs --update
 *   node tools/site_module_architecture.mjs --print
 *
 * The browser loads content-hashed chunks. This check records the pinned
 * bundle digest, the twelve entrypoints, and the chunk count. It does not
 * read retired raw application modules.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runArchitectureFitness } from "./architecture_fitness.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PIN_PATH = path.join(ROOT, "ops/first-class-refresh/application-runtime-release-pin.json");
const PIN_SCHEMA = "cityscroll.application_runtime_release_pin.v1";

export function readApplicationRuntimePin() {
  return JSON.parse(readFileSync(PIN_PATH, "utf8"));
}

export function computeModuleGraphDigest() {
  const pin = readApplicationRuntimePin();
  return {
    normalized_source_bytes: pin.files.reduce((sum, file) => sum + (file.path.endsWith(".mjs") ? file.bytes : 0), 0),
    normalized_source_sha256: pin.bundle_sha256,
    module_count: pin.chunk_count,
  };
}

export function validateModuleGraph() {
  const pin = readApplicationRuntimePin();
  if (pin.schema !== PIN_SCHEMA) {
    throw new Error(`unexpected application runtime pin schema: ${pin.schema}`);
  }
  const entrypoints = Object.keys(pin.entrypoints || {});
  if (entrypoints.length !== pin.entrypoint_count || entrypoints.length !== 12) {
    throw new Error("application runtime pin does not name 12 entrypoints");
  }
  const chunks = (pin.files || []).filter((file) => file.path.endsWith(".mjs"));
  if (chunks.length !== pin.chunk_count || chunks.length !== 35) {
    throw new Error("application runtime pin does not name 35 chunks");
  }
  for (const name of entrypoints) {
    const entry = pin.entrypoints[name];
    if (!entry.bundle_url.startsWith("/wincitywork/assets/application-runtime/chunks/")) {
      throw new Error(`entrypoint ${name} is not a compiled runtime chunk`);
    }
    if (!chunks.some((file) => entry.bundle_url === `/${file.path}` && file.sha256 === entry.sha256)) {
      throw new Error(`entrypoint ${name} is missing from the pinned chunk list`);
    }
  }
  for (const route of ["notice", "other", "home"]) {
    if (!Array.isArray(pin.boot_chains?.[route]) || pin.boot_chains[route].length === 0) {
      throw new Error(`application runtime pin is missing the ${route} boot chain`);
    }
  }
}

function usage() {
  console.log(`Usage:
  node tools/site_module_architecture.mjs --check
  node tools/site_module_architecture.mjs --update
  node tools/site_module_architecture.mjs --print`);
}

function main(argv) {
  const args = new Set(argv);
  if (args.has("-h") || args.has("--help") || args.size === 0) {
    usage();
    process.exit(args.size === 0 ? 1 : 0);
  }

  const computed = computeModuleGraphDigest();

  if (args.has("--print")) {
    console.log(JSON.stringify(computed, null, 2));
    return;
  }

  if (args.has("--check") || args.has("--update")) {
    validateModuleGraph();
    runArchitectureFitness();
    console.log(
      `module-graph digest ok: ${computed.normalized_source_sha256} (${computed.normalized_source_bytes} bytes, ${computed.module_count} modules)`,
    );
    return;
  }

  usage();
  process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2));
}
