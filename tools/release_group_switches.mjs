#!/usr/bin/env node
/**
 * Resolve whether the warehouse refresh stages and activates a release group.
 *
 * The switches are reviewed repository configuration
 * (`ops/first-class-refresh/release-group-switches.json`), so turning a group
 * on or off is a code change rather than an edit to a host's environment. An
 * explicit `CITYSCROLL_R2_STAGE_GROUPS` / `CITYSCROLL_R2_ACTIVATE_GROUPS` of
 * `0` or `1` in the environment still overrides the file, which keeps an
 * operator's immediate off switch. Activation never happens without staging.
 * A malformed file or an undeclared group is an error, never a quiet default.
 *
 *   node tools/release_group_switches.mjs --group procurement
 *   -> "stage=1 activate=0" (one line, for the refresh script to read)
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SWITCHES_SCHEMA = "cityscroll.release_group_switches.v1";
export const DEFAULT_SWITCHES_PATH = path.join(ROOT, "ops/first-class-refresh/release-group-switches.json");
export const DEFAULT_REGISTRY_PATH = path.join(ROOT, "ops/first-class-refresh/r2-data-plane-datasets.json");

function envOverride(value, name) {
  if (value === undefined || value === "") return null;
  if (value === "1") return true;
  if (value === "0") return false;
  throw new Error(`${name} must be "0" or "1" when set, not ${JSON.stringify(value)}`);
}

export function resolveGroupSwitches({ switches, registry, group, env = {} }) {
  if (switches?.schema !== SWITCHES_SCHEMA) throw new Error(`release group switches must declare schema ${SWITCHES_SCHEMA}`);
  if (!registry?.release_groups?.[group]) throw new Error(`release group ${group} is not declared in the dataset registry`);
  const entry = switches.groups?.[group];
  if (!entry || typeof entry.stage !== "boolean" || typeof entry.activate !== "boolean") {
    throw new Error(`release group ${group} needs boolean stage and activate switches`);
  }
  for (const name of Object.keys(switches.groups)) {
    if (!registry.release_groups[name]) throw new Error(`switches name ${name}, which the dataset registry does not declare`);
  }
  const stageOverride = envOverride(env.CITYSCROLL_R2_STAGE_GROUPS, "CITYSCROLL_R2_STAGE_GROUPS");
  const activateOverride = envOverride(env.CITYSCROLL_R2_ACTIVATE_GROUPS, "CITYSCROLL_R2_ACTIVATE_GROUPS");
  const stage = stageOverride ?? entry.stage;
  const activate = stage && (activateOverride ?? entry.activate);
  return { stage, activate };
}

function main(argv) {
  let group = null;
  let switchesPath = DEFAULT_SWITCHES_PATH;
  let registryPath = DEFAULT_REGISTRY_PATH;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--group") group = argv[++i];
    else if (argv[i] === "--switches") switchesPath = path.resolve(argv[++i]);
    else if (argv[i] === "--registry") registryPath = path.resolve(argv[++i]);
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  if (!group) throw new Error("--group <name> is required");
  const { stage, activate } = resolveGroupSwitches({
    switches: JSON.parse(readFileSync(switchesPath, "utf8")),
    registry: JSON.parse(readFileSync(registryPath, "utf8")),
    group,
    env: process.env,
  });
  process.stdout.write(`stage=${stage ? 1 : 0} activate=${activate ? 1 : 0}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 2; }
}
