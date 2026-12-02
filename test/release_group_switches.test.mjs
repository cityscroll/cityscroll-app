/**
 * Release-group switches are reviewed repository configuration: the shipped
 * file is off, the environment can only override with an explicit 0 or 1,
 * activation never happens without staging, and a malformed file fails loudly.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  DEFAULT_REGISTRY_PATH,
  DEFAULT_SWITCHES_PATH,
  SWITCHES_SCHEMA,
  resolveGroupSwitches,
} from "../tools/release_group_switches.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const registry = JSON.parse(readFileSync(DEFAULT_REGISTRY_PATH, "utf8"));
const shipped = JSON.parse(readFileSync(DEFAULT_SWITCHES_PATH, "utf8"));
const make = (stage, activate) => ({ schema: SWITCHES_SCHEMA, groups: { procurement: { stage, activate } } });
const resolve = (switches, env = {}) => resolveGroupSwitches({ switches, registry, group: "procurement", env });

test("the shipped switches stage and activate the procurement group", () => {
  assert.deepEqual(Object.keys(shipped.groups).sort(), Object.keys(registry.release_groups).sort());
  assert.deepEqual(shipped.groups.procurement, { stage: true, activate: true });
  assert.deepEqual(resolve(shipped), { stage: true, activate: true });
  // An operator's explicit off still wins over the file, and activation alone is the next level down.
  assert.deepEqual(resolve(shipped, { CITYSCROLL_R2_STAGE_GROUPS: "0" }), { stage: false, activate: false });
  assert.deepEqual(resolve(shipped, { CITYSCROLL_R2_ACTIVATE_GROUPS: "0" }), { stage: true, activate: false });
});

test("the file decides, the environment overrides only with an explicit 0 or 1, and activation needs staging", () => {
  assert.deepEqual(resolve(make(true, true)), { stage: true, activate: true });
  assert.deepEqual(resolve(make(true, false)), { stage: true, activate: false });
  assert.deepEqual(resolve(make(false, true)), { stage: false, activate: false }, "activation without staging never happens");
  assert.deepEqual(resolve(make(true, true), { CITYSCROLL_R2_ACTIVATE_GROUPS: "0" }), { stage: true, activate: false });
  assert.deepEqual(resolve(make(true, true), { CITYSCROLL_R2_STAGE_GROUPS: "0" }), { stage: false, activate: false }, "an operator's off switch wins");
  assert.deepEqual(resolve(make(false, false), { CITYSCROLL_R2_STAGE_GROUPS: "1", CITYSCROLL_R2_ACTIVATE_GROUPS: "1" }), { stage: true, activate: true });
  assert.deepEqual(resolve(make(true, false), { CITYSCROLL_R2_STAGE_GROUPS: "", CITYSCROLL_R2_ACTIVATE_GROUPS: "" }), { stage: true, activate: false });
});

test("malformed switches, an unknown value or an undeclared group are errors, never a quiet default", () => {
  assert.throws(() => resolve({ ...make(true, true), schema: "other" }), /schema/);
  assert.throws(() => resolve({ schema: SWITCHES_SCHEMA, groups: {} }), /boolean stage and activate/);
  assert.throws(() => resolve(make("yes", false)), /boolean stage and activate/);
  assert.throws(() => resolve(make(true, true), { CITYSCROLL_R2_STAGE_GROUPS: "true" }), /must be "0" or "1"/);
  assert.throws(() => resolve({ schema: SWITCHES_SCHEMA, groups: { procurement: { stage: false, activate: false }, extra: { stage: true, activate: true } } }), /does not declare/);
  assert.throws(() => resolveGroupSwitches({ switches: make(true, true), registry, group: "unknown" }), /not declared/);
});

test("the CLI prints one line for the refresh script and exits non-zero on a bad override", () => {
  const run = (env) => spawnSync(process.execPath, ["tools/release_group_switches.mjs", "--group", "procurement"], {
    cwd: REPO, encoding: "utf8", env: { PATH: process.env.PATH, ...env },
  });
  const shippedState = run({});
  assert.equal(shippedState.status, 0);
  assert.equal(shippedState.stdout, "stage=1 activate=1\n");
  assert.equal(run({ CITYSCROLL_R2_STAGE_GROUPS: "0" }).stdout, "stage=0 activate=0\n");
  assert.equal(run({ CITYSCROLL_R2_STAGE_GROUPS: "1", CITYSCROLL_R2_ACTIVATE_GROUPS: "1" }).stdout, "stage=1 activate=1\n");
  const bad = run({ CITYSCROLL_R2_STAGE_GROUPS: "maybe" });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /must be "0" or "1"/);
});

test("the warehouse refresh script takes its group switches from the tool and fails the run when it cannot", () => {
  const script = readFileSync(path.join(REPO, "ops/first-class-refresh/run-warehouse-refresh.sh"), "utf8");
  assert.match(script, /group_switches="\$\(node tools\/release_group_switches\.mjs --group procurement\)" \|\| exit 1/);
  assert.match(script, /\[\[ "\$group_switches" == stage=1\* \]\]/);
  assert.match(script, /\[\[ "\$group_switches" == \*"activate=1" \]\]/);
  assert.doesNotMatch(script, /\$\{CITYSCROLL_R2_(STAGE|ACTIVATE)_GROUPS:-0\}/, "the script no longer reads the switches straight from the host environment");
});
