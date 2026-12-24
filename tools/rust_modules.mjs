#!/usr/bin/env node
/*
 * Reproducible build recipe for the two Worker Rust/WebAssembly modules:
 *
 *   rust/cityscroll-search-index-wasm  -> worker/src/lib/search_index_wasm.wasm
 *   worker/rust/keyword-matcher-wasm   -> worker/src/lib/keyword_matcher_wasm.wasm
 *
 * Modes:
 *   build  Builds each crate with --locked and path remapping, copies each
 *          binary to its committed location, and rewrites rust/modules.json.
 *   check  Rebuilds each crate into a temporary directory and fails, naming
 *          the module, when a committed binary or the manifest differs from
 *          the rebuild. Writes nothing into the repository.
 *   test   Runs each crate's unit tests with `cargo test --locked` on the
 *          host target. Does not cross-compile to WebAssembly and does not
 *          rewrite committed binaries.
 *
 * The toolchain is pinned by rust-toolchain.toml (channel + wasm32 target);
 * cargo and rustc are resolved through rustup so a system compiler without
 * the WebAssembly target is never picked up. Dependency versions come from
 * each crate's committed Cargo.lock (--locked fails the build when the lock
 * file is missing or stale). RUSTFLAGS remaps the checkout, home, and cargo
 * registry prefixes to fixed placeholders so the output bytes do not depend
 * on the checkout location or the account that runs the build.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const MANIFEST_PATH = path.join("rust", "modules.json");
export const MANIFEST_SCHEMA = "cityscroll.rust_modules.v1";
export const TOOLCHAIN_PATH = "rust-toolchain.toml";
export const WASM_TARGET = "wasm32-unknown-unknown";
/* Shared cargo target directory for `build` (kept out of Git by rust/.gitignore). */
export const BUILD_TARGET_DIR = path.join("rust", "target");

export const MODULES = Object.freeze([
  {
    name: "search_index_wasm",
    crate: "rust/cityscroll-search-index-wasm",
    wasmFile: "cityscroll_search_index_wasm.wasm",
    binary: "worker/src/lib/search_index_wasm.wasm",
  },
  {
    name: "keyword_matcher_wasm",
    crate: "worker/rust/keyword-matcher-wasm",
    wasmFile: "keyword_matcher_wasm.wasm",
    binary: "worker/src/lib/keyword_matcher_wasm.wasm",
  },
]);

function fail(message) {
  throw new Error(`rust_modules: ${message}`);
}

/** The pinned channel from rust-toolchain.toml (one exact release, e.g. "1.100.1"). */
export function readPinnedChannel(root = ROOT) {
  const filePath = path.join(root, TOOLCHAIN_PATH);
  if (!existsSync(filePath)) fail(`${TOOLCHAIN_PATH} is missing`);
  const match = readFileSync(filePath, "utf8").match(/^\s*channel\s*=\s*"([^"]+)"\s*$/m);
  if (!match) fail(`${TOOLCHAIN_PATH} does not pin a channel`);
  return match[1];
}

/** Absolute path to a tool inside the pinned rustup toolchain (never the system compiler). */
function toolchainTool(root, tool) {
  const channel = readPinnedChannel(root);
  try {
    return execFileSync("rustup", ["which", "--toolchain", channel, tool], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    fail(
      `rustup could not resolve ${tool} for toolchain ${channel}; ` +
        `install it with: rustup toolchain install ${channel} --profile minimal --target ${WASM_TARGET}`,
    );
  }
}

/** The rustc release the build actually uses; must equal the pinned channel. */
export function toolchainVersion(root = ROOT) {
  const rustc = toolchainTool(root, "rustc");
  const output = execFileSync(rustc, ["--version"], { encoding: "utf8" });
  const match = output.match(/^rustc\s+(\S+)/);
  if (!match) fail(`could not parse rustc version from: ${output.trim()}`);
  const channel = readPinnedChannel(root);
  if (match[1] !== channel) {
    fail(`pinned channel ${channel} resolves to rustc ${match[1]}; re-pin or reinstall the toolchain`);
  }
  return match[1];
}

/**
 * Host triple of the pinned rustc. WebAssembly from this recipe matches across
 * aarch64 macOS and aarch64 Linux, and differs on x86_64.
 */
export function toolchainHost(root = ROOT) {
  const rustc = toolchainTool(root, "rustc");
  const output = execFileSync(rustc, ["-vV"], { encoding: "utf8" });
  const match = output.match(/^host:\s*(\S+)/m);
  if (!match) fail(`could not parse rustc host from: ${output.trim()}`);
  return match[1];
}

export function assertReproducibleHost(root = ROOT) {
  const host = toolchainHost(root);
  if (!host.startsWith("aarch64-")) {
    fail(
      `pinned rustc host ${host} does not reproduce the committed WebAssembly binaries; ` +
        `use an aarch64 toolchain (macOS arm64 or Linux arm64). CI runs this check on ubuntu-24.04-arm`,
    );
  }
  return host;
}

function resolveReal(filePath) {
  if (!filePath) return "";
  try {
    return realpathSync(filePath);
  } catch {
    return "";
  }
}

/*
 * rustc applies the LAST matching --remap-path-prefix, so the flags are
 * ordered from least to most specific: the registry source root must stay
 * last so it wins over the home-directory and cargo-home mappings.
 *
 * Each prefix also emits its canonical realpath when it differs (a cargo
 * home that is a symlink, or /var versus /private/var on macOS), so
 * cargo-canonicalized paths remap identically.
 *
 * Byte-identical wasm requires an aarch64 rustc host. The same 1.100.1
 * release on x86_64 emits different code, so `build` and `check` refuse any
 * other host. CI runs this on ubuntu-24.04-arm.
 */
export function remapFlags(root = ROOT, env = process.env, targetDir = "") {
  const home = env.HOME || os.homedir();
  const cargoHome = env.CARGO_HOME || path.join(home, ".cargo");
  const registrySrc = path.join(cargoHome, "registry", "src");
  const baseMappings = [
    [home, "/home"],
    [cargoHome, "/cargo-home"],
    [root, "/cityscroll-app"],
    ...(targetDir ? [[targetDir, "/build"]] : []),
    [registrySrc, "/cargo/registry/src"],
  ];
  const seen = new Set();
  const flags = [];
  const pushMapping = (from, to) => {
    if (!from || from === to || seen.has(from)) return;
    seen.add(from);
    flags.push(`--remap-path-prefix=${from}=${to}`);
  };
  for (const [from, to] of baseMappings) {
    pushMapping(from, to);
    const real = resolveReal(from);
    if (real && real !== from) pushMapping(real, to);
  }
  return flags;
}

/**
 * Builds one crate with locked dependencies into targetDir and returns the
 * path of the produced WebAssembly binary. Injectable so tests can verify
 * the build/check behaviour without a Rust toolchain.
 */
export function buildCrate({ root = ROOT, module, targetDir, env = process.env }) {
  assertReproducibleHost(root);
  const cargo = toolchainTool(root, "cargo");
  const rustc = toolchainTool(root, "rustc");
  const crateDir = path.join(root, module.crate);
  if (!existsSync(path.join(crateDir, "Cargo.lock"))) {
    fail(`${module.name}: ${module.crate}/Cargo.lock is missing; run \`build\` to create it`);
  }
  const childEnv = { ...env };
  delete childEnv.RUSTFLAGS;
  childEnv.RUSTC = rustc;
  childEnv.CARGO_ENCODED_RUSTFLAGS = remapFlags(root, env, targetDir).join("\x1f");
  execFileSync(
    cargo,
    ["build", "--release", "--locked", "--target", WASM_TARGET, "--target-dir", targetDir],
    {
      cwd: crateDir,
      stdio: "inherit",
      env: childEnv,
    },
  );
  const wasmPath = path.join(targetDir, WASM_TARGET, "release", module.wasmFile);
  if (!existsSync(wasmPath)) fail(`${module.name}: build produced no ${module.wasmFile}`);
  return wasmPath;
}

export function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function manifestEntry(module, wasmPath, toolchain) {
  return {
    name: module.name,
    crate: module.crate,
    binary: module.binary,
    sha256: sha256File(wasmPath),
    bytes: statSync(wasmPath).size,
    toolchain,
  };
}

export function loadManifest(root = ROOT) {
  const filePath = path.join(root, MANIFEST_PATH);
  if (!existsSync(filePath)) fail(`${MANIFEST_PATH} is missing; run \`build\` first`);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    fail(`${MANIFEST_PATH} is not valid JSON`);
  }
  if (!manifest || manifest.schema !== MANIFEST_SCHEMA || !Array.isArray(manifest.modules)) {
    fail(`${MANIFEST_PATH} is not a ${MANIFEST_SCHEMA} document`);
  }
  return manifest;
}

/** build: compile every module, copy the binary to its committed path, rewrite the manifest. */
export function runBuild({ root = ROOT, build = buildCrate } = {}) {
  const toolchain = toolchainVersion(root);
  const targetDir = path.join(root, BUILD_TARGET_DIR);
  const modules = [];
  for (const module of MODULES) {
    const wasmPath = build({ root, module, targetDir });
    const destination = path.join(root, module.binary);
    copyFileSync(wasmPath, destination);
    const entry = manifestEntry(module, destination, toolchain);
    modules.push(entry);
    console.log(`built ${module.name}: ${module.binary} (${entry.bytes} bytes, sha256 ${entry.sha256})`);
  }
  const manifest = { schema: MANIFEST_SCHEMA, modules };
  writeFileSync(path.join(root, MANIFEST_PATH), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`wrote ${MANIFEST_PATH} (toolchain ${toolchain})`);
  return manifest;
}

/**
 * check: verify manifest, committed binaries, and a fresh rebuild all agree.
 * Returns the list of problems (empty when the recipe reproduces every byte).
 */
export function runCheck({
  root = ROOT,
  build = buildCrate,
  detectToolchain = toolchainVersion,
  tempBase = os.tmpdir(),
} = {}) {
  const problems = [];
  const toolchain = detectToolchain(root);
  const manifest = loadManifest(root);
  const scratch = mkdtempSync(path.join(tempBase, "cityscroll-rust-modules-"));
  try {
    for (const module of MODULES) {
      const label = `${module.name} (${module.binary})`;
      const entry = manifest.modules.find((candidate) => candidate && candidate.name === module.name);
      if (!entry) {
        problems.push(`${label}: no entry in ${MANIFEST_PATH}`);
        continue;
      }
      if (entry.crate !== module.crate || entry.binary !== module.binary) {
        problems.push(`${label}: manifest paths moved (crate ${entry.crate}, binary ${entry.binary})`);
        continue;
      }
      if (entry.toolchain !== toolchain) {
        problems.push(`${label}: manifest toolchain ${entry.toolchain} != pinned ${toolchain}`);
      }
      const committedPath = path.join(root, module.binary);
      if (!existsSync(committedPath)) {
        problems.push(`${label}: committed binary is missing`);
        continue;
      }
      const committedSha = sha256File(committedPath);
      if (entry.sha256 !== committedSha || entry.bytes !== statSync(committedPath).size) {
        problems.push(
          `${label}: committed binary differs from ${MANIFEST_PATH} ` +
            `(manifest sha256 ${entry.sha256}, committed sha256 ${committedSha})`,
        );
      }
      const rebuiltPath = build({ root, module, targetDir: path.join(scratch, module.name) });
      const rebuiltSha = sha256File(rebuiltPath);
      if (rebuiltSha !== committedSha) {
        problems.push(
          `${label}: locked rebuild differs from the committed binary ` +
            `(rebuilt sha256 ${rebuiltSha}, committed sha256 ${committedSha})`,
        );
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return problems;
}

/**
 * Arguments for one crate's host-target unit tests. No `--target`: the
 * WebAssembly target cannot run the Rust test harness, and these tests are
 * the host check that sits beside the byte-for-byte wasm rebuild.
 */
export function hostTestArguments(root, module) {
  return ["test", "--locked", "--manifest-path", path.join(root, module.crate, "Cargo.toml")];
}

function runCargoTest({ root, module, env = process.env }) {
  const cargo = toolchainTool(root, "cargo");
  const rustc = toolchainTool(root, "rustc");
  // Call the pinned rustc binary directly. The rustup proxy on PATH otherwise
  // re-enters toolchain setup from parallel build scripts and races (two
  // processes downloading the same component, then "could not rename").
  const childEnv = { ...env, RUSTC: rustc };
  execFileSync(cargo, hostTestArguments(root, module), {
    cwd: root,
    stdio: "inherit",
    env: childEnv,
  });
}

/** test: `cargo test --locked` for every module on the host target. */
export function runTests({ root = ROOT, run = runCargoTest } = {}) {
  for (const module of MODULES) {
    console.log(`testing ${module.name}: cargo test --locked (${module.crate})`);
    run({ root, module });
  }
}

function usage() {
  console.error("Usage: node tools/rust_modules.mjs <build|check|test> [--root DIR]");
  return 2;
}

export function main(argv = process.argv.slice(2), hooks = {}) {
  const [command, ...rest] = argv;
  let root = ROOT;
  const rootFlag = rest.indexOf("--root");
  if (rootFlag >= 0) {
    root = path.resolve(rest[rootFlag + 1] || "");
  } else if (rest.length > 0) {
    return usage();
  }
  try {
    if (command === "build") {
      runBuild({ root });
      return 0;
    }
    if (command === "check") {
      const problems = runCheck({ root });
      if (problems.length > 0) {
        for (const problem of problems) console.error(`FAIL ${problem}`);
        return 1;
      }
      console.log(`rust modules: both committed binaries reproduce byte for byte (${MODULES.map((m) => m.name).join(", ")})`);
      return 0;
    }
    if (command === "test") {
      runTests({ root, ...(hooks.runCargoTest ? { run: hooks.runCargoTest } : {}) });
      return 0;
    }
    return usage();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
