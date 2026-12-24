import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  MANIFEST_SCHEMA,
  MODULES,
  hostTestArguments,
  loadManifest,
  main,
  readPinnedChannel,
  remapFlags,
  runCheck,
  sha256File,
} from "../tools/rust_modules.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

/*
 * Behavioural harness: a scratch root carrying fake module bytes, a matching
 * manifest, and a stub `build` that "rebuilds" from a pristine copy. No Rust
 * toolchain runs here; CI's rust-modules job exercises the real compiler.
 */
function makeHarness(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "rust-modules-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    path.join(root, "rust-toolchain.toml"),
    '[toolchain]\nchannel = "0.0.0-test"\nprofile = "minimal"\ntargets = ["wasm32-unknown-unknown"]\n',
  );
  const pristine = new Map();
  const modules = [];
  for (const module of MODULES) {
    const committed = path.join(root, module.binary);
    mkdirSync(path.dirname(committed), { recursive: true });
    const bytes = Buffer.from(`fake ${module.name} wasm bytes`);
    writeFileSync(committed, bytes);
    pristine.set(module.name, bytes);
    modules.push({
      name: module.name,
      crate: module.crate,
      binary: module.binary,
      sha256: sha256File(committed),
      bytes: bytes.length,
      toolchain: "0.0.0-test",
    });
  }
  const manifest = { schema: MANIFEST_SCHEMA, modules };
  const manifestDir = path.join(root, "rust");
  mkdirSync(manifestDir, { recursive: true });
  const manifestPath = path.join(manifestDir, "modules.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const build = ({ module, targetDir }) => {
    mkdirSync(targetDir, { recursive: true });
    const rebuilt = path.join(targetDir, module.wasmFile);
    // A rebuild returns the pristine source-built bytes even when the
    // committed binary has been tampered with.
    writeFileSync(rebuilt, pristine.get(module.name));
    return rebuilt;
  };
  const options = { root, build, detectToolchain: () => "0.0.0-test" };
  return { root, manifestPath, options };
}

test("readPinnedChannel reads the repository pin", () => {
  assert.equal(readPinnedChannel(REPO_ROOT), "1.100.1");
});

test("remapFlags ends with the registry mapping so the most specific prefix wins", () => {
  const home = path.join(path.sep, "home", "builder");
  const flags = remapFlags(REPO_ROOT, { HOME: home, CARGO_HOME: path.join(home, ".cargo") });
  assert.ok(flags.length >= 4, `expected at least 4 mappings, got ${flags.length}`);
  assert.ok(flags.at(-1).endsWith("=/cargo/registry/src"), `registry mapping must be last: ${flags.join(" ")}`);
  assert.ok(flags.some((flag) => flag === `--remap-path-prefix=${REPO_ROOT}=/cityscroll-app`));
  assert.ok(flags.some((flag) => flag === `--remap-path-prefix=${home}=/home`));
});

test("check passes when the manifest, committed binaries, and rebuild all agree", (t) => {
  const { options } = makeHarness(t);
  assert.deepEqual(runCheck(options), []);
});

test("check fails and names the module when a committed binary is tampered with", (t) => {
  const { root, options } = makeHarness(t);
  const victim = MODULES[0];
  writeFileSync(path.join(root, victim.binary), Buffer.from("tampered bytes"));
  const problems = runCheck(options);
  assert.ok(problems.length >= 2, `expected manifest and rebuild failures, got: ${problems.join("; ")}`);
  for (const problem of problems) {
    assert.match(problem, new RegExp(`^${victim.name} \\(${victim.binary.replaceAll("/", "\\/")}\\)`));
  }
  assert.ok(problems.some((problem) => problem.includes("differs from rust/modules.json")));
  assert.ok(problems.some((problem) => problem.includes("locked rebuild differs")));
});

test("check fails and names the module when the manifest is tampered with", (t) => {
  const { root, manifestPath, options } = makeHarness(t);
  const victim = MODULES[1];
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.modules.find((entry) => entry.name === victim.name).sha256 = "0".repeat(64);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const problems = runCheck(options);
  assert.equal(problems.length, 1, `expected one manifest failure, got: ${problems.join("; ")}`);
  assert.match(problems[0], new RegExp(`^${victim.name} \\(${victim.binary.replaceAll("/", "\\/")}\\)`));
  assert.match(problems[0], /differs from rust\/modules\.json/);
});

test("check fails when the manifest toolchain is not the pinned one", (t) => {
  const { manifestPath, options } = makeHarness(t);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.modules[0].toolchain = "0.0.0-other";
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const problems = runCheck(options);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /manifest toolchain 0\.0\.0-other != pinned 0\.0\.0-test/);
});

test("loadManifest rejects a missing or schema-foreign manifest", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "rust-modules-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => loadManifest(root), /rust\/modules\.json is missing/);
  mkdirSync(path.join(root, "rust"), { recursive: true });
  writeFileSync(path.join(root, "rust", "modules.json"), '{"schema":"other","modules":[]}\n');
  assert.throws(() => loadManifest(root), new RegExp(`not a ${MANIFEST_SCHEMA} document`));
});

test("remapFlags resolves symlinked CARGO_HOME so canonical registry paths remap too", (t) => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "rust-modules-symlink-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const realCargo = path.join(scratch, "usr-share-rust", ".cargo");
  const realRegistry = path.join(realCargo, "registry", "src");
  mkdirSync(realRegistry, { recursive: true });
  const home = path.join(scratch, "home-runner");
  mkdirSync(home, { recursive: true });
  const linkCargo = path.join(home, ".cargo");
  symlinkSync(realCargo, linkCargo);
  const flags = remapFlags(REPO_ROOT, { HOME: home, CARGO_HOME: linkCargo });
  const canonicalRegistry = realpathSync(realRegistry);
  assert.ok(flags.includes(`--remap-path-prefix=${path.join(linkCargo, "registry", "src")}=/cargo/registry/src`));
  assert.ok(flags.includes(`--remap-path-prefix=${canonicalRegistry}=/cargo/registry/src`));
  assert.ok(flags.at(-1).endsWith("=/cargo/registry/src"));
});

test("test subcommand runs cargo test --locked for each crate on the host target", () => {
  const calls = [];
  const root = path.join(path.sep, "cityscroll-app");
  const code = main(["test", "--root", root], {
    runCargoTest(invocation) {
      calls.push(invocation);
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(calls.map((call) => call.module.name), MODULES.map((module) => module.name));
  for (const call of calls) {
    const args = hostTestArguments(call.root, call.module);
    assert.deepEqual(args.slice(0, 2), ["test", "--locked"]);
    assert.equal(args.includes("--target"), false);
    assert.equal(args.some((arg) => String(arg).includes("wasm32")), false);
    assert.equal(args.at(-1), path.join(root, call.module.crate, "Cargo.toml"));
  }
});

test("an unknown rust_modules command is rejected", () => {
  assert.equal(main(["nope"]), 2);
});
