#!/usr/bin/env node
// Rebuild the committed read models that continuous integration re-derives in
// check mode, so a dataset refresh publishes its inputs and its read models in
// the same change.
//
// The scheduled refresh runs each dataset's owning builder and stops there. The
// keyword search index, the agency constellation documents, and the generated
// source-contract projections are all built from those datasets and are
// committed to the repository, so a refresh that does not rebuild them opens a
// pull request that fails its own freshness gates.
//
// committed-read-models.json binds the two lists together: every check-mode gate
// in the static-standards unit family appears there exactly once, either as
// something this script rebuilds or as something it deliberately does not, with
// the reason. The companion test fails when the workflow grows a gate this
// registry has not accounted for.
//
// Running the builder is only half of publishing it. Both halves of the refresh
// commit a fixed list of pathspecs, so a read model rebuilt outside that list is
// regenerated and then silently discarded, and the gate that re-derives it in
// check mode fails on the refresh's own pull request. The registry declares that
// list as published_paths, the commit scripts read it from here rather than
// restating it, and this script fails the run when the rebuild dirtied anything
// the list does not cover. The same reproducibility rule binds the pinned
// releases: pull request checks hydrate the pinned bytes and re-derive every
// gated artifact from them, so a rebuild that advanced a pinned release output
// past its pin cannot be proposed until that release and its pin advance. On
// the Git-only path the pinned outputs stay at those release bytes for the
// whole rebuild: the derived-JSON step holds the families that emit them, and
// Git-tracked files the rebuild itself writes that are inputs of a pinned
// output are restored before later steps and before verification. The
// publication gate below still withholds a tree that advanced a pin.
//
// Usage:
//   node ops/first-class-refresh/rebuild-committed-read-models.mjs
//   node ops/first-class-refresh/rebuild-committed-read-models.mjs --list
//   node ops/first-class-refresh/rebuild-committed-read-models.mjs --check-registry
//   node ops/first-class-refresh/rebuild-committed-read-models.mjs --published-paths

import { prefetchHistory } from "../../ops/unit_history/prefetch.mjs";
import { hostedReleasePins, resealAdvancedReleasePins, verifyReleasePins, withPublicationCheckpoint } from "../../tools/lib/refresh_publication.mjs";
import {
  deferredRebuildInputFinding,
  deriveRebuildPinnedInputs,
  HOLD_PINNED_OUTPUTS,
  restoreDeferredGatedInputs,
  restorePinnedReleaseBytes,
  snapshotDeclaredInputs,
  snapshotPinnedReleaseBytes,
} from "../../tools/lib/gated_release_outputs.mjs";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, "../..");
export const REGISTRY_PATH = join(HERE, "committed-read-models.json");
export const R2_REGISTRY_PATH = join(HERE, "r2-data-plane-datasets.json");
export const EXCLUSIVE_STEP_IDS = new Set(["derived-json-build-boundary"]);
export const VISUAL_CAPTURE_STEP_IDS = new Set([
  "capture-site",
  "official-colleagues-capture",
  "committee-capture-fixtures",
  "committee-members-capture",
  "board-position-capture-fixtures",
  "board-position-capture",
]);

export function readRegistry(root = ROOT) {
  const registry = JSON.parse(readFileSync(join(root, "ops/first-class-refresh/committed-read-models.json"), "utf8"));
  if (registry.schema !== "cityscroll.committed_read_model_rebuild.v1") {
    throw new Error("unexpected committed read-model registry schema");
  }
  if (!Array.isArray(registry.rebuild_sequence) || !registry.rebuild_sequence.length) {
    throw new Error("committed read-model registry has no rebuild sequence");
  }
  if (!Array.isArray(registry.not_rebuilt)) {
    throw new Error("committed read-model registry has no not_rebuilt list");
  }
  if (!Array.isArray(registry.published_paths) || !registry.published_paths.length) {
    throw new Error("committed read-model registry declares no published paths");
  }
  for (const entry of registry.published_paths) {
    if (!entry?.path) throw new Error("every published path needs a path");
    if (!entry.reason) throw new Error(`published path ${entry.path} needs a stated reason`);
  }
  const preparationIds = new Set();
  for (const entry of registry.verification_preparation || []) {
    if (!Array.isArray(entry?.command) || !entry.command.length) throw new Error("every verification preparation needs a command");
    if (!Array.isArray(entry.restores) || !entry.restores.length) {
      throw new Error(`verification preparation ${entry.command[0]} must name the release bytes it restores`);
    }
    if (entry.sets_aside !== undefined && !Array.isArray(entry.sets_aside)) {
      throw new Error(`verification preparation ${entry.command[0]} must list the files it sets aside`);
    }
    if (!entry.reason) throw new Error(`verification preparation ${entry.command[0]} needs a stated reason`);
    if (entry.id) {
      if (preparationIds.has(entry.id)) throw new Error(`duplicate verification preparation: ${entry.id}`);
      preparationIds.add(entry.id);
    }
  }
  for (const step of registry.rebuild_sequence) {
    for (const id of step.prepared_like_pull_request_ci || []) {
      if (!preparationIds.has(id)) throw new Error(`rebuild step ${step.id} names an unknown verification preparation: ${id}`);
    }
  }
  for (const entry of registry.verification || []) {
    if (entry.workflow_check_gates && !registry.gate_workflow) {
      throw new Error(`verification family ${entry.family} reads check gates from an undeclared workflow`);
    }
  }
  return registry;
}

// The pathspecs both halves of the refresh stage when they commit. The commit
// scripts read these rather than keeping their own copy.
export function publishedPaths(registry) {
  return registry.published_paths.map((entry) => entry.path);
}

export function readR2DatasetRegistry(root = ROOT) {
  const file = join(root, "ops/first-class-refresh/r2-data-plane-datasets.json");
  if (!existsSync(file)) return { datasets: [] };
  return JSON.parse(readFileSync(file, "utf8"));
}

export function r2GitRetiredPaths(r2Registry) {
  const retired = [];
  for (const entry of r2Registry?.datasets || []) {
    if (entry?.git_commit !== false) continue;
    for (const rel of entry.paths || []) {
      const clean = String(rel || "").replace(/^\/+/, "").replace(/\/+$/, "");
      if (clean && !retired.includes(clean)) retired.push(clean);
    }
  }
  return retired;
}

export function releaseGroupMemberIds(r2Registry) {
  const ids = new Set();
  for (const group of Object.values(r2Registry?.release_groups || {})) {
    for (const member of group?.members || []) {
      if (member?.dataset_id) ids.add(member.dataset_id);
    }
  }
  return ids;
}

// Additions and modifications only. A deletion of a retired path is the later
// file removal, and the caller must not pass those paths in.
export function retiredPathViolations(changedPaths, r2Registry) {
  const retired = r2GitRetiredPaths(r2Registry);
  const violations = [];
  for (const raw of changedPaths || []) {
    const file = String(raw).replace(/^\/+/, "");
    if (!file) continue;
    for (const rel of retired) {
      if (file === rel || file.startsWith(`${rel}/`)) {
        violations.push({ path: file, retired: rel });
        break;
      }
    }
  }
  return violations;
}

// A dataset may stop being committed to Git only while nothing else in the
// repository reads it. The committed read models and their freshness gates are
// re-derived in continuous integration from the tracked copy of each input, and
// the refresh derives them from the fresh copy on its own host. Once the tracked
// copy stops advancing, the two disagree and the gate that re-derives the read
// model fails on the refresh's own pull request.
//
// This guard returns every tracked source file (outside tests, documentation and
// data) that names a retired dataset and is not one of the owner files the
// registry lists for it. The scan is by the dataset's file or directory name, so a
// reader that spells the name differently is outside what it can see; the
// registry's `owner_files` list is the reviewed statement that the named files
// only publish or measure the dataset and derive nothing committed from it.
// The two agency purchasing-history builders are the exception. Each commits a
// dated output built from the checkout copy of the registered contracts.
// Continuous integration does not rebuild either one from another copy: the
// by-agency tests read the committed file alone, and the other builder's check
// compares bytes only when the checkout holds the manifest the output names.
// `served_reader_files` lists reviewed callers that read the published release
// over HTTP without consuming the checkout copy or writing tracked outputs.
// The local tool server (`tools/serve_local_mcp.mjs`) is listed with them: it
// answers requests from whatever copy the checkout holds and writes no file.
// `release_recording_reader_files` lists reviewed builders that do write a tracked
// output from the dataset. Each reads one published release, never a checkout
// copy, and writes that release's id and the SHA-256 of the bytes it read into
// the output. The output's input is then fixed by what the output records and
// stays readable by that digest, so no tracked copy exists for continuous
// integration to disagree with.
const READER_SCAN_EXTENSIONS = /\.(?:mjs|js|py|sh)$/;
const READER_SCAN_EXCLUDED = /^(?:test|worker\/test|ops\/dagster\/tests|docs|site\/data|warehouse\/fixtures)\//;

export function trackedFiles(root = ROOT) {
  const listed = spawnSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  return listed.stdout.split("\0").filter(Boolean);
}

export function retiredDatasetReaders(r2Registry, { root = ROOT, files = null } = {}) {
  const candidates = (files ?? trackedFiles(root)).filter(
    (file) => READER_SCAN_EXTENSIONS.test(file) && !READER_SCAN_EXCLUDED.test(file),
  );
  const excused = releaseGroupMemberIds(r2Registry);
  const violations = [];
  for (const entry of r2Registry?.datasets || []) {
    if (entry?.git_commit !== false) continue;
    // A proved release group is read as one immutable cohort. Continuous
    // integration rebuilds its derived outputs from committed sources before
    // comparing them, so a tracked copy that stops advancing does not make
    // that check disagree. Every other dataset keeps this guard.
    if (excused.has(entry.dataset_id)) continue;
    // Reviewed served readers use published URLs only and never derive a
    // committed artifact from the bytes the registry is retiring.
    const owners = new Set([
      ...(entry.owner_files || []),
      ...(entry.served_reader_files || []),
      ...(entry.release_recording_reader_files || []),
    ]);
    const names = new Set(
      (entry.paths || [])
        .map((rel) => {
          const clean = String(rel || "").replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.json$/, "");
          const underData = clean.replace(/^site\/data\//, "");
          return underData.includes("/") ? underData : clean.split("/").pop();
        })
        .filter(Boolean),
    );
    for (const file of candidates) {
      if (owners.has(file)) continue;
      const text = readFileSync(join(root, file), "utf8");
      for (const name of names) {
        if (new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(text)) {
          violations.push({ dataset_id: entry.dataset_id, reader: file, name });
          break;
        }
      }
    }
  }
  return violations;
}

// The production freshness gate reads each first-class artifact's tracked copy,
// not the release the Worker serves, unless the artifact declares
// `freshness_source: "served_release"`. A dataset the gate blocks on from the
// tracked copy therefore must keep its Git commits: once that copy stops
// advancing, the next Pages deploy fails as soon as the copy passes its hard
// maximum age. A gate set to `report_only` records the surface without failing
// the build. A served-release artifact takes vintage and population from the
// Pages build's served override and does not need the checkout copy. A member
// of a proved release group is the other exception: the Pages build passes the
// served group's vintage into that report, and a fetch that finds nothing
// leaves the tracked vintage in place.
export function retiredDatasetsGatedOnTrackedCopy(r2Registry, sourceContracts) {
  const gated = new Map();
  for (const artifact of sourceContracts?.first_class_artifacts || []) {
    if (artifact?.production_freshness_gate === "report_only" || artifact?.freshness_source === "served_release" || !artifact?.public_artifact_path) continue;
    gated.set(String(artifact.public_artifact_path).replace(/^\/+/, ""), artifact.id);
  }
  const excused = releaseGroupMemberIds(r2Registry);
  const violations = [];
  for (const entry of r2Registry?.datasets || []) {
    if (entry?.git_commit !== false) continue;
    if (excused.has(entry.dataset_id)) continue;
    for (const rel of entry.paths || []) {
      const clean = String(rel || "").replace(/^\/+/, "").replace(/\/+$/, "");
      const gateId = gated.get(clean);
      if (gateId) violations.push({ dataset_id: entry.dataset_id, artifact_id: gateId, path: clean });
    }
  }
  return violations;
}

export function describeGatedRetirementViolations(violations) {
  return violations.map(
    (v) => `${v.dataset_id} is marked git_commit=false but the production freshness gate blocks on the tracked copy of ${v.path} (${v.artifact_id}); keep committing it to Git until the gate reads the served release`,
  );
}

export function describeRetirementViolations(violations) {
  return violations.map(
    (v) => `${v.dataset_id} is marked git_commit=false but ${v.reader} reads ${v.name}; a committed artifact may derive from it, so keep committing it to Git`,
  );
}

export function publishedGitPathspecs(registry, { r2Registry = null, excludeR2Retired = false } = {}) {
  const base = publishedPaths(registry);
  if (!excludeR2Retired || !r2Registry) return base;
  const retired = r2GitRetiredPaths(r2Registry);
  return [...base, ...retired.map((rel) => `:(exclude)${rel}`)];
}

export function coveredByPublishedPaths(file, paths) {
  return paths.some((root) => file === root || file.startsWith(`${root}/`));
}

// Every builder path the registry accounts for, whichever side of the split it
// falls on. The test compares this set with the workflow's gate set.
export function registryBuilders(registry) {
  const covered = registry.rebuild_sequence.flatMap((step) => step.covers ?? []);
  const declined = registry.not_rebuilt.map((entry) => entry.builder);
  return [...covered, ...declined];
}

// Read the check-mode gates out of the workflow definition rather than
// restating them, so the comparison is against the file CI actually runs.
export function workflowGateBuilders(root = ROOT, { workflow, family } = {}) {
  const registry = readRegistry(root);
  const workflowPath = workflow ?? registry.gate_workflow;
  const gateFamily = family ?? registry.gate_family;
  const text = readFileSync(join(root, workflowPath), "utf8");
  const builders = new Set();
  // Steps start at a fixed indent in this workflow; splitting on that keeps each
  // step's family condition attached to its own commands.
  for (const step of text.split(/^ {6}- /m).slice(1)) {
    if (!step.includes(`matrix.family == '${gateFamily}'`)) continue;
    for (const line of step.split("\n")) {
      const match = /\bnode\s+(tools\/[A-Za-z0-9._-]+\.mjs)\b[^\n]*--check\b/.exec(line);
      if (match) builders.add(match[1]);
    }
  }
  return [...builders].sort();
}

// The check-mode gate commands of one workflow family, in workflow order and
// with their own arguments, so verification runs what CI runs rather than a
// restatement of it. A gate line that needs the shell cannot be run faithfully
// here, so it is refused instead of being approximated.
export function workflowGateCommands(root, registry, { family } = {}) {
  const gateFamily = family ?? registry.gate_family;
  const text = readFileSync(join(root, registry.gate_workflow), "utf8");
  const commands = [];
  const seen = new Set();
  for (const step of text.split(/^ {6}- /m).slice(1)) {
    if (!step.includes(`matrix.family == '${gateFamily}'`)) continue;
    for (const line of step.split("\n")) {
      const match = /\bnode\s+(tools\/[A-Za-z0-9._-]+\.mjs)\b[^\n]*--check\b/.exec(line);
      if (!match) continue;
      const command = line.slice(match.index).trim();
      if (/[$`"'|&;<>(){}*\\]/.test(command)) {
        throw new Error(`check gate needs a shell and cannot be verified before publication: ${command}`);
      }
      if (seen.has(command)) continue;
      seen.add(command);
      commands.push(command.split(/\s+/).slice(1));
    }
  }
  return commands;
}

const REFRESHED_PATH_LITERAL = /^(?:site|worker|docs|artifacts|test\/fixtures|warehouse\/fixtures|entity_resolution)\//;

function trackedRepositoryPaths(root = ROOT) {
  const result = spawnSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (result.status !== 0) return new Set();
  return new Set(result.stdout.split("\0").filter(Boolean));
}

function pathValueMap(text) {
  const constants = new Map();
  const objects = new Map();
  const addConstant = (name, value) => {
    if (value && REFRESHED_PATH_LITERAL.test(value)) constants.set(name, value);
  };
  for (const match of text.matchAll(/(?:export\s+)?const\s+([A-Za-z0-9_]+)\s*=\s*["'`]([^"'`]+)["'`]/g)) {
    addConstant(match[1], match[2]);
  }
  for (const match of text.matchAll(/(?:export\s+)?const\s+([A-Za-z0-9_]+)\s*=\s*(?:path\.)?join\(\s*(?:ROOT|root)\s*,\s*["']([^"']+)["']\s*\)/g)) {
    addConstant(match[1], match[2]);
  }
  for (const match of text.matchAll(/(?:export\s+)?const\s+([A-Za-z0-9_]+)\s*=\s*\{([^{}]*)\}/gs)) {
    const props = new Map();
    for (const prop of match[2].matchAll(/([A-Za-z0-9_]+)\s*:\s*(?:path\.)?join\(\s*(?:ROOT|root)\s*,\s*["']([^"']+)["']\s*\)/g)) {
      if (REFRESHED_PATH_LITERAL.test(prop[2])) props.set(prop[1], prop[2]);
    }
    for (const prop of match[2].matchAll(/([A-Za-z0-9_]+)\s*:\s*["'`]([^"'`]+)["'`]/g)) {
      if (REFRESHED_PATH_LITERAL.test(prop[2])) props.set(prop[1], prop[2]);
    }
    for (const prop of match[2].matchAll(/([A-Za-z0-9_]+)\s*:\s*([A-Za-z0-9_]+)\s*[,}]/g)) {
      if (constants.has(prop[2])) props.set(prop[1], constants.get(prop[2]));
    }
    if (props.size) objects.set(match[1], props);
  }
  // Resolve local aliases declared from another known constant, e.g.
  // const payloadPath = path.join(root, PAYLOAD_JSON).
  for (let pass = 0; pass < 4; pass += 1) {
    for (const match of text.matchAll(/(?:export\s+)?const\s+([A-Za-z0-9_]+)\s*=\s*(?:path\.)?join\(\s*(?:ROOT|root)\s*,\s*([A-Za-z0-9_]+)\s*\)/g)) {
      if (constants.has(match[2]) && !constants.has(match[1])) constants.set(match[1], constants.get(match[2]));
    }
  }
  return { constants, objects };
}

export function builderWrittenPaths(sourceRoot, builder) {
  const file = join(sourceRoot, builder);
  if (!existsSync(file)) return [];
  const text = readFileSync(file, "utf8");
  const { constants, objects } = pathValueMap(text);
  const resolveTarget = (raw) => {
    const target = String(raw || "").trim();
    let match = target.match(/^(?:path\.)?join\(\s*(?:ROOT|root)\s*,\s*["']([^"']+)["']\s*\)$/);
    if (match) return match[1];
    match = target.match(/^(?:path\.)?join\(\s*(?:ROOT|root)\s*,\s*([A-Za-z0-9_]+)\s*\)$/);
    if (match) return constants.get(match[1]) || null;
    match = target.match(/^["']([^"']+)["']$/);
    if (match) return match[1];
    match = target.match(/^([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)$/);
    if (match) return objects.get(match[1])?.get(match[2]) || null;
    match = target.match(/^([A-Za-z0-9_]+)$/);
    if (match) return constants.get(match[1]) || null;
    return null;
  };
  const outputs = new Set();
  for (const match of text.matchAll(/(?:writeFileSync|writeFile|writeFileSync\.call)\(\s*([^,\n)]+(?:\)[^,\n)]*)?)/g)) {
    const written = resolveTarget(match[1]);
    if (written && REFRESHED_PATH_LITERAL.test(written)) outputs.add(written);
  }
  return [...outputs].sort();
}

// Paths whose committed contents are rewritten by the scheduled refresh: every
// declared first-class output plus the additional committed files an owning
// builder writes beside its declared artifact. Only tracked files can change a
// data pull request, so untracked/ignored release inputs do not enter the set.
export function refreshedInputPaths(root = ROOT) {
  const tracked = trackedRepositoryPaths(root);
  const contracts = JSON.parse(readFileSync(join(root, "site/data/source_contracts.json"), "utf8"));
  const inputs = new Set();
  for (const artifact of contracts.first_class_artifacts || []) {
    const path = artifact.public_artifact_path;
    if (path && tracked.has(path)) inputs.add(path);
    const builder = artifact.owning_builder;
    if (!builder) continue;
    for (const written of builderWrittenPaths(root, builder)) {
      if (tracked.has(written)) inputs.add(written);
    }
  }
  return [...inputs].sort();
}

function importedIdentifiersFrom(text, builder) {
  const escaped = builder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const identifiers = new Set();
  for (const match of text.matchAll(new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*["'](?:\\.\\./)+${escaped}["']`, "g"))) {
    for (const piece of match[1].split(",")) {
      const parts = piece.trim().split(/\s+as\s+/);
      const name = (parts[1] || parts[0] || "").trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) identifiers.add(name);
    }
  }
  return identifiers;
}

// Builders that a committed-artifact reproducibility test re-derives from a
// refreshed input. The test has to both recompute (--check or an imported
// builder function) and read the committed output; a builder only mentioned in
// passing does not qualify.
export function reproducibilityTestBuilders(root = ROOT) {
  const tracked = trackedRepositoryPaths(root);
  if (!tracked.size) return [];
  const refreshed = refreshedInputPaths(root);
  const registry = readRegistry(root);
  const published = publishedPaths(registry);
  const contracts = JSON.parse(readFileSync(join(root, "site/data/source_contracts.json"), "utf8"));
  const owningBuilders = new Set((contracts.first_class_artifacts || []).map((artifact) => artifact.owning_builder).filter(Boolean));
  const found = new Set();
  const testDirectories = ["test", "worker/test"];
  for (const directory of testDirectories) {
    const absoluteDirectory = join(root, directory);
    if (!existsSync(absoluteDirectory)) continue;
    for (const name of readdirSync(absoluteDirectory)) {
      if (!name.endsWith(".test.mjs")) continue;
      const relativeTest = `${directory}/${name}`;
      if (!tracked.has(relativeTest)) continue;
      const text = readFileSync(join(root, relativeTest), "utf8");
      const referencedBuilders = new Set();
      for (const match of text.matchAll(/tools\/[A-Za-z0-9_.-]+\.(?:mjs|py)/g)) referencedBuilders.add(match[0]);
      for (const match of text.matchAll(/from\s+["'](?:\.\.\/)+tools\/([A-Za-z0-9_.-]+\.(?:mjs|py))["']/g)) {
        referencedBuilders.add(`tools/${match[1]}`);
      }
      for (const builder of referencedBuilders) {
        if (owningBuilders.has(builder) || !existsSync(join(root, builder))) continue;
        const builderText = readFileSync(join(root, builder), "utf8");
        if (!refreshed.some((input) => builderText.includes(input))) continue;
        const outputs = builderWrittenPaths(root, builder)
          .filter((output) => tracked.has(output) && coveredByPublishedPaths(output, published));
        if (!outputs.length) continue;
        const readsOutput = outputs.some((output) => {
          if (text.includes(output)) return true;
          const name = basename(output);
          if (name.length >= 18 && text.includes(name)) return true;
          return false;
        }) || [...builderText.matchAll(/export\s+const\s+([A-Za-z0-9_]+)\s*=\s*["'`]([^"'`]+)["'`]/g)]
          .some(([, exported, value]) => outputs.includes(value) && new RegExp(`\\b${exported}\\b`).test(text));
        if (!readsOutput) continue;
        const identifiers = importedIdentifiersFrom(text, builder);
        const callsImported = [...identifiers].some((identifier) => new RegExp(`\\b${identifier}\\s*\\(`).test(text));
        const checkInvocation = text.includes("--check") && text.includes(builder);
        if (!callsImported && !checkInvocation) continue;
        found.add(builder);
      }
    }
  }
  return [...found].sort();
}

// A drift report both the self-check and the test render.
export function registryDrift(root = ROOT, registry = readRegistry(root)) {
  const gates = new Set([
    ...workflowGateBuilders(root),
    ...(registry.additional_gate_builders || []),
    ...reproducibilityTestBuilders(root),
  ]);
  const accounted = registryBuilders(registry);
  const accountedSet = new Set(accounted);
  const duplicated = accounted.filter((builder, index) => accounted.indexOf(builder) !== index);
  return {
    unaccountedGates: [...gates].filter((builder) => !accountedSet.has(builder)).sort(),
    absentGates: [...accountedSet].filter((builder) => !gates.has(builder)).sort(),
    duplicated: [...new Set(duplicated)].sort(),
  };
}

export function describeDrift(drift) {
  const lines = [];
  for (const builder of drift.unaccountedGates) {
    lines.push(`gate not accounted for by the refresh: ${builder}`);
  }
  for (const builder of drift.absentGates) {
    lines.push(`registry names a builder that is no longer a gate: ${builder}`);
  }
  for (const builder of drift.duplicated) {
    lines.push(`builder accounted for more than once: ${builder}`);
  }
  return lines;
}

// What the working tree currently reports as changed, including untracked files
// so a builder that starts writing a brand-new output is caught too. Ignored
// build outputs stay out of it, and a checkout that is not a git working tree
// returns null so the guard below stands down rather than failing the refresh.
export function dirtyPaths(root = ROOT) {
  const result = spawnSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    cwd: root,
    encoding: "utf8",
  });
  if (result.error || result.status !== 0) return null;
  const fields = result.stdout.split("\0");
  const files = [];
  for (let index = 0; index < fields.length; index += 1) {
    const record = fields[index];
    if (!record) continue;
    files.push(record.slice(3));
    // A rename or copy records its source as the following field.
    if (record[0] === "R" || record[0] === "C") index += 1;
  }
  return files;
}

// The refresh commits a declared list of pathspecs. A read model rebuilt
// outside that list is regenerated and then dropped, which is how a refresh
// opens a pull request that fails the very gate its rebuild was meant to
// satisfy. Comparing the tree before and after the sequence keeps the guard
// about what this run wrote, not about whatever the checkout was already
// carrying.
export function unpublishedRebuildOutputs(before, after, paths) {
  if (!before || !after) return [];
  const already = new Set(before);
  return after
    .filter((file) => !already.has(file))
    .filter((file) => !coveredByPublishedPaths(file, paths))
    .sort();
}

function assertExecutables(registry, root) {
  const completed = new Set();
  for (const step of registry.rebuild_sequence) {
    const [tool] = step.command;
    if (!statSync(join(root, tool)).isFile()) throw new Error(`rebuild step ${step.id} names a missing tool: ${tool}`);
    if (!["node", "python3"].includes(step.runtime || "node")) throw new Error(`unsupported runtime for ${step.id}`);
    for (const dependency of step.after || []) {
      if (!completed.has(dependency)) throw new Error(`${step.id} must run after ${dependency}`);
    }
    if (completed.has(step.id)) throw new Error(`duplicate rebuild step: ${step.id}`);
    completed.add(step.id);
  }
}

export const REBUILD_RECEIPT_SCHEMA = "cityscroll.first_class_rebuild_receipt.v1";
export const REBUILD_RECEIPT_PATH = ".artifacts/first-class-rebuild-receipt.json";
export const NON_BLOCKING_SKIP_REASONS = new Set([
  "visual_captures_skipped",
  "retained_release_pin",
  "retained_release_expired",
  "kept_prior_output",
]);

// Every step waits for the first, which writes nothing. The second writes every derived file, and most of the
// steps after it read one or two of them.
const NOT_AN_INPUT = new Set(["publication-guard", "derived-json-build-boundary"]);

/**
 * The steps that failed, and the earlier steps each was built from. Those worked, but a rebuilt file with
 * today's stamp beside the failed step's previous output is refused by the checks.
 */
export function stepsToKeep(registry, failed) {
  const keep = new Set(failed);
  for (const step of [...registry.rebuild_sequence].reverse()) {
    if (keep.has(step.id)) (step.after || []).filter((id) => !NOT_AN_INPUT.has(id)).forEach((id) => keep.add(id));
  }
  return keep;
}

/**
 * The inputs this pass still has to wait for. An input whose own step keeps its previous output is no longer
 * one: its files are the previous ones too, and the other steps that read them can run.
 */
export function inputsStillMissing(blockers, keepSteps) {
  return new Map([...blockers].filter(([, input]) => !keepSteps.has(input)));
}

/**
 * A step that failed in an earlier pass of the same night keeps the output it had before it. The datasets it
 * reads were put back, so that output still describes them, and the steps after it can use it.
 */
function keepPriorOutput(step, keepSteps) {
  if (!keepSteps?.has(step.id)) return null;
  console.log(`keeping the previous output of ${step.id}: it failed earlier this night, or a step that did is built from it`);
  return { id: step.id, tool: step.command[0], status: "skipped", skip_reason: "kept_prior_output" };
}

// A hosted publication restores every pinned release after the rebuild. Re-running
// the staffing builder against wall-clock today fails its source window, and a
// successful run would still be thrown away after restamping tracked receipts.
// Keep the verified generation while its open-window clock is inside the
// artifact's hard maximum age. Past that age the step keeps those same bytes and
// records the expiry, but it does not block the other read models: the data
// plane owns advancing this pin, and one stale pin must not freeze every dataset.
export function retainedReleaseDecision(step, { releasePins, root, buildDay } = {}) {
  const output = step?.retained_release_output;
  if (!output || !releasePins?.has?.(output)) return null;
  const maxHours = Number(step.retained_release_max_age_hours);
  if (!Number.isInteger(maxHours) || maxHours <= 0) {
    return { status: "failed", reason: `${step.id} retained release is missing a positive whole-hour maximum` };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(buildDay || ""))) {
    return { status: "failed", reason: `${step.id} retained release check has no build day` };
  }
  let artifact;
  try {
    artifact = JSON.parse(readFileSync(join(root, output), "utf8"));
  } catch {
    return { status: "failed", reason: `${step.id} retained release output is unreadable: ${output}` };
  }
  const clock = artifact?.open_window_as_of || artifact?.sources_retrieved_as_of || "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clock)) {
    return { status: "failed", reason: `${step.id} retained release has no open-window clock` };
  }
  const ageDays = Math.max(0, Math.floor(
    (Date.parse(`${buildDay}T00:00:00Z`) - Date.parse(`${clock}T00:00:00Z`)) / 86_400_000,
  ));
  if (!Number.isFinite(ageDays)) {
    return { status: "failed", reason: `${step.id} retained release clock is not a calendar day` };
  }
  if (ageDays * 24 > maxHours) {
    return {
      status: "failed",
      reason: `${step.id} retained release is past its ${maxHours}h hard maximum (${ageDays} days; clock ${clock})`,
    };
  }
  return {
    status: "skipped",
    skip_reason: "retained_release_pin",
    retained_clock: clock,
    age_days: ageDays,
  };
}

function takeRetainedRelease(step, { releasePins, root, env }) {
  const decision = retainedReleaseDecision(step, {
    releasePins,
    root,
    buildDay: env?.CROL_BUILD_DAY,
  });
  if (!decision) return null;
  const tool = step.command[0];
  if (decision.status === "failed") {
    const expired = decision.reason.includes("hard maximum");
    if (expired) {
      console.error(
        `rebuild step ${step.id} kept its retained release past the hard maximum; other read models still rebuild (${decision.reason})`,
      );
      return {
        id: step.id,
        tool,
        status: "skipped",
        skip_reason: "retained_release_expired",
        reason: decision.reason,
        block: false,
      };
    }
    console.error(`rebuild step ${step.id} failed (${tool}): ${decision.reason}`);
    return { id: step.id, tool, status: "failed", reason: decision.reason, block: true };
  }
  console.log(
    `skipping ${step.id}: retained release pin ${step.retained_release_output} at ${decision.retained_clock} (${decision.age_days} days)`,
  );
  return {
    id: step.id,
    tool,
    status: "skipped",
    skip_reason: decision.skip_reason,
    retained_clock: decision.retained_clock,
    age_days: decision.age_days,
    block: false,
  };
}

/**
 * Run every declared rebuild step, in registry order, without letting one
 * step's failure stop the ones after it. A step whose `after` list names an
 * already-failed-or-skipped step is skipped rather than attempted, and that
 * skip propagates to whatever depends on it in turn — so a step with no
 * dependents (an evidence capture with nothing downstream, for instance) can
 * fail on its own without taking any other dataset's rebuild down with it,
 * while a genuinely required predecessor still blocks only its real
 * descendants. Every step's outcome is recorded and returned; nothing here
 * throws or exits for an individual step failure, so a caller always gets a
 * complete accounting of what ran, what failed, and what was blocked.
 */
// Release pins the derived-JSON boundary is allowed to replace. The checkpoint
// otherwise restores every pin after a successful command, which puts the
// previous lookup back beside the inputs the boundary just read.
// Award links can arrive from a newer procurement release than the Housing
// Authority list this run pins. The consistency gate reads both files, so the
// links that already used that list are joined again before the gate runs.
// The file names stay in the snapshot's owner, which already publishes the links.

//
// The Git-only rebuild (HOLD_PINNED_OUTPUTS) advances none of them. Its pull
// request checks hydrate every pinned release, so a kept output only changes
// what this run's later builders and verification read. The entity-intelligence
// steps used to keep a restamped lookup here, and the held agency constellation
// and process-conformance lookups then failed their freshness gates against it.
export function hostedAdvanceableOutputs(registry, root = ROOT, env = {}) {
  if (env?.[HOLD_PINNED_OUTPUTS] === "1") return [];
  const outputs = new Set(derivedReleaseOutputs(root));
  for (const step of registry?.rebuild_sequence || []) {
    for (const path of step.keeps_release_outputs || []) outputs.add(path);
  }
  return [...outputs];
}

export function derivedReleaseOutputs(root = ROOT) {
  const manifestPath = join(root, "warehouse/derived_json_build_manifest.json");
  // Scratch rebuild fixtures have no warehouse manifest and no derived pins to keep.
  if (!existsSync(manifestPath)) return [];
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const outputs = [];
  for (const family of manifest.generated_families || []) {
    for (const path of family.output_paths || []) outputs.push(path);
  }
  return outputs;
}

export function runRebuildSequence(registry, root, env, { inputBlockers = new Map(), keepSteps, isolatePublication, checkpoint, releasePins, afterStep } = {}) {
  if (isolatePublication) {
    return withPublicationCheckpoint(root, publishedPaths(registry), finish =>
      runRebuildSequence(registry, root, env, { inputBlockers, keepSteps, checkpoint: finish, releasePins, afterStep }), releasePins, hostedAdvanceableOutputs(registry, root, env));
  }
  assertExecutables(registry, root);
  const before = dirtyPaths(root);
  const gaps = `\n### Read-model rebuild boundaries\n\n${registry.not_rebuilt.map((entry) => `- ${entry.builder} (${entry.disposition}): ${entry.reason}`).join("\n")}\n`;
  console.log(gaps);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, gaps);
  const results = [];
  const blocked = new Map();
  for (const step of registry.rebuild_sequence) {
    const kept = keepPriorOutput(step, keepSteps);
    if (kept) {
      results.push(kept);
      afterStep?.(step);
      continue;
    }
    const missingInput = inputBlockers.get(step.id);
    const blockingDependency = missingInput || (step.after || []).find((dependency) => blocked.has(dependency));
    if (blockingDependency) {
      console.error(`skipping ${step.id}: blocked by ${blockingDependency}, which did not succeed`);
      results.push({ id: step.id, tool: step.command[0], status: "skipped", blocked_by: blockingDependency, ...(missingInput ? { blocked_by_input: true } : {}) });
      blocked.set(step.id, blockingDependency);
      afterStep?.(step);
      continue;
    }
    const retained = takeRetainedRelease(step, { releasePins, root, env });
    if (retained) {
      const { block, ...row } = retained;
      results.push(row);
      if (block) blocked.set(step.id, step.id);
      afterStep?.(step);
      continue;
    }
    const [tool, ...args] = step.command;
    console.log(`rebuilding ${step.id}: ${tool} ${args.join(" ")}`.trimEnd());
    // Serial by design. These builders are the repository's heavy ones and the
    // derived JSON boundary measures itself against a declared cold-build time
    // budget; running them side by side would make that measurement meaningless.
    const executable = step.runtime === "python3" ? "python3" : process.execPath;
    const result = runPreparedStep(registry, root, env, step,
      () => spawnSync(executable, [join(root, tool), ...args], { cwd: root, stdio: "inherit", env }));
    checkpoint?.(result);
    if (result.error) {
      console.error(`rebuild step ${step.id} failed (${tool}): ${result.error.message}`);
      results.push({ id: step.id, tool, status: "failed", reason: result.error.message });
      blocked.set(step.id, step.id);
      afterStep?.(step);
      continue;
    }
    if (result.status !== 0) {
      console.error(`rebuild step ${step.id} failed (${tool}), exit code ${result.status}`);
      results.push({ id: step.id, tool, status: "failed", exit_code: result.status });
      blocked.set(step.id, step.id);
      afterStep?.(step);
      continue;
    }
    results.push({ id: step.id, tool, status: "succeeded" });
    afterStep?.(step);
  }
  const stranded = unpublishedRebuildOutputs(before, dirtyPaths(root), publishedPaths(registry));
  return { results, stranded };
}

function spawnStepAsync(executable, args, { cwd, env }) {
  return new Promise((resolvePromise) => {
    const child = spawn(executable, args, { cwd, stdio: "inherit", env });
    child.on("error", (error) => resolvePromise({ error, status: null }));
    child.on("close", (status) => resolvePromise({ error: null, status }));
  });
}

function withDerivedCacheEnv(env) {
  if (env.CITYSCROLL_DERIVED_JSON_CACHE) return env;
  if (env.CITYSCROLL_WAREHOUSE_ROOT) {
    return {
      ...env,
      CITYSCROLL_DERIVED_JSON_CACHE: join(env.CITYSCROLL_WAREHOUSE_ROOT, "cache", "derived-json-build-cache.json"),
    };
  }
  return env;
}

/**
 * DAG-aware async rebuild runner supporting bounded parallel waves for
 * independent steps while preserving exclusive execution for steps whose
 * timing budget requires no concurrent siblings (derived-json-build-boundary),
 * plus optional --skip-captures for data-only refreshes.
 */
export async function runRebuildSequenceAsync(
  registry,
  root,
  env,
  { concurrency = 1, skipCaptures = false, inputBlockers = new Map(), keepSteps, releasePins, afterStep } = {},
) {
  assertExecutables(registry, root);
  const effectiveEnv = withDerivedCacheEnv(env);
  const maxConcurrency = Math.max(1, Number.parseInt(String(concurrency), 10) || 1);
  const before = dirtyPaths(root);
  const gaps = `\n### Read-model rebuild boundaries\n\n${registry.not_rebuilt.map((entry) => `- ${entry.builder} (${entry.disposition}): ${entry.reason}`).join("\n")}\n`;
  console.log(gaps);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, gaps);

  const steps = registry.rebuild_sequence;
  const resultsById = new Map();
  const blocked = new Map();
  const pending = new Set(steps.map((step) => step.id));
  const stepById = new Map(steps.map((step) => [step.id, step]));

  while (pending.size > 0) {
    let progressed = false;
    const ready = [];
    for (const id of [...pending]) {
      const step = stepById.get(id);
      const deps = step.after || [];
      const kept = keepPriorOutput(step, keepSteps);
      if (kept) {
        resultsById.set(id, kept);
        pending.delete(id);
        progressed = true;
        afterStep?.(step);
        continue;
      }
      const missingInput = inputBlockers.get(id);
      const blockingDependency = missingInput || deps.find((dependency) => blocked.has(dependency));
      if (blockingDependency) {
        console.error(`skipping ${step.id}: blocked by ${blockingDependency}, which did not succeed`);
        resultsById.set(step.id, { id: step.id, tool: step.command[0], status: "skipped", blocked_by: blockingDependency, ...(missingInput ? { blocked_by_input: true } : {}) });
        blocked.set(step.id, blockingDependency);
        pending.delete(id);
        progressed = true;
        afterStep?.(step);
        continue;
      }
      if (deps.every((dependency) => resultsById.has(dependency))) {
        if (skipCaptures && VISUAL_CAPTURE_STEP_IDS.has(step.id)) {
          console.log(`skipping ${step.id}: visual captures skipped for data-only refresh`);
          resultsById.set(step.id, {
            id: step.id,
            tool: step.command[0],
            status: "skipped",
            skip_reason: "visual_captures_skipped",
          });
          pending.delete(id);
          progressed = true;
          afterStep?.(step);
          continue;
        }
        const retained = takeRetainedRelease(step, { releasePins, root, env: effectiveEnv });
        if (retained) {
          const { block, ...row } = retained;
          resultsById.set(step.id, row);
          if (block) blocked.set(step.id, step.id);
          pending.delete(id);
          progressed = true;
          afterStep?.(step);
          continue;
        }
        ready.push(step);
      }
    }
    if (!ready.length) {
      if (!progressed) throw new Error(`unresolvable rebuild DAG cycle among: ${[...pending].join(", ")}`);
      continue;
    }

    // A prepared step rewrites shared inputs for its own run, so nothing runs beside it.
    const exclusive = ready.find((step) => EXCLUSIVE_STEP_IDS.has(step.id) || stepPreparations(registry, step).length);
    const wave = exclusive ? [exclusive] : ready.slice(0, maxConcurrency);
    for (const step of wave) pending.delete(step.id);

    await Promise.all(wave.map(async (step) => {
      const [tool, ...args] = step.command;
      console.log(`rebuilding ${step.id}: ${tool} ${args.join(" ")}`.trimEnd());
      const executable = step.runtime === "python3" ? "python3" : process.execPath;
      const result = await runPreparedStepAsync(registry, root, effectiveEnv, step, () => spawnStepAsync(executable, [join(root, tool), ...args], {
        cwd: root,
        env: effectiveEnv,
      }));
      if (result.error) {
        console.error(`rebuild step ${step.id} failed (${tool}): ${result.error.message}`);
        resultsById.set(step.id, { id: step.id, tool, status: "failed", reason: result.error.message });
        blocked.set(step.id, step.id);
        afterStep?.(step);
        return;
      }
      if (result.status !== 0) {
        console.error(`rebuild step ${step.id} failed (${tool}), exit code ${result.status}`);
        resultsById.set(step.id, { id: step.id, tool, status: "failed", exit_code: result.status });
        blocked.set(step.id, step.id);
        afterStep?.(step);
        return;
      }
      resultsById.set(step.id, { id: step.id, tool, status: "succeeded" });
      afterStep?.(step);
    }));
  }

  const results = steps.map((step) => resultsById.get(step.id));
  const stranded = unpublishedRebuildOutputs(before, dirtyPaths(root), publishedPaths(registry));
  return { results, stranded };
}

export function writeRebuildReceipt(root, results, options = {}) {
  const verificationRows = options.verification || null;
  const stranded = options.stranded || [];
  const receipt = {
    schema: REBUILD_RECEIPT_SCHEMA,
    generated_at: options.now || new Date().toISOString(),
    total_steps: results.length,
    succeeded: results.filter((row) => row.status === "succeeded").length,
    failed: results.filter((row) => row.status === "failed").length,
    skipped: results.filter((row) => row.status === "skipped").length,
    steps: results,
  };
  if (stranded.length) receipt.stranded = stranded;
  if (verificationRows) {
    receipt.verification = {
      total_families: verificationRows.length,
      succeeded: verificationRows.filter((row) => row.status === "succeeded").length,
      failed: verificationRows.filter((row) => row.status !== "succeeded").length,
      families: verificationRows,
    };
  }
  if (options.deferred_pin_inputs) receipt.deferred_pin_inputs = options.deferred_pin_inputs;
  if (options.deferred_rebuild_inputs) receipt.deferred_rebuild_inputs = options.deferred_rebuild_inputs;
  if (options.deferred_pinned_outputs) receipt.deferred_pinned_outputs = options.deferred_pinned_outputs;
  const output = join(root, options.receiptPath || REBUILD_RECEIPT_PATH);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

/**
 * Exit status the rebuild entrypoint must use for a given receipt. A red exit
 * without a matching receipt field is how a run can look like "45 succeeded,
 * 0 failed" while the workflow still treats the rebuild step as a failure.
 * Intentional opt-in skips (e.g. visual_captures_skipped) are non-blocking.
 */
export function rebuildProcessExitCode(receipt) {
  if (!receipt) return 0;
  if ((receipt.stranded || []).length) return 1;
  if (receipt.failed > 0) return 1;
  const blockingSkips = Array.isArray(receipt.steps)
    ? receipt.steps.filter((row) => row.status === "skipped" && !NON_BLOCKING_SKIP_REASONS.has(row.skip_reason)).length
    : receipt.skipped;
  if (blockingSkips > 0) return 1;
  if ((receipt.verification?.failed || 0) > 0) return 1;
  return 0;
}

async function runSequence(registry, root, env, options = {}) {
  const { results, stranded } = options.concurrency > 1 || options.skipCaptures
    ? await runRebuildSequenceAsync(registry, root, env, options)
    : runRebuildSequence(registry, root, withDerivedCacheEnv(env), options);
  // Write the receipt before any exit so a stranded-path failure still names
  // its cause the same way a per-step failure does.
  const receipt = writeRebuildReceipt(root, results, { stranded });
  if (stranded.length) {
    console.error("the rebuild wrote files outside the paths the refresh commits:");
    for (const file of stranded) console.error(`  ${file}`);
    console.error(
      "Add the path to published_paths in ops/first-class-refresh/committed-read-models.json, " +
        "or make the builder write inside a path already listed there. Left as it is, the refresh " +
        "would publish the input and discard the read model derived from it.",
    );
    process.exitCode = 1;
  }
  const problems = results.filter(
    (row) => row.status !== "succeeded" && !["visual_captures_skipped", "kept_prior_output"].includes(row.skip_reason),
  );
  if (problems.length) {
    const summary = problems.map((row) => `${row.id} (${row.status}${row.blocked_by ? `: blocked by ${row.blocked_by}` : ""})`).join(", ");
    console.error(
      `rebuild sequence completed with ${problems.length} of ${results.length} step(s) not succeeding: ${summary}. ` +
        "Every other step still ran, and the datasets it rebuilt are still eligible for publication; " +
        `see ${REBUILD_RECEIPT_PATH} for the complete accounting.`,
    );
  } else if (!stranded.length) {
    console.log(`rebuilt ${registry.rebuild_sequence.length} committed read-model steps`);
  }
  return receipt;
}

export function verificationCommands(registry, root = ROOT) {
  return registry.verification.map((entry) => entry.workflow_check_gates
    ? { family: entry.family, cwd: root, gates: workflowGateCommands(root, registry, { family: entry.family }) }
    : entry.family === "worker"
    ? { family: entry.family, cwd: join(root, "worker"), args: ["--test"] }
    : { family: entry.family, cwd: root, args: ["--test", ...readdirSync(join(root, entry.directory)).filter((file) => file.endsWith(entry.pattern)).sort().map((file) => `${entry.directory}/${file}`)] });
}

export function verificationSpawnArgs(args, env = process.env) {
  const raw = env?.CITYSCROLL_VERIFY_TEST_CONCURRENCY;
  const concurrency = Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isInteger(concurrency) || concurrency <= 0) return args;
  const idx = args.indexOf("--test");
  if (idx === -1) return args;
  return [...args.slice(0, idx + 1), `--test-concurrency=${concurrency}`, ...args.slice(idx + 1)];
}

// The test families stand in for pull request CI, which has neither a retained
// warehouse nor the host orchestrator's document reader, step timeout, proof
// path, or publisher settings. Strip those host-only keys so fixture runs
// observe the same baseline environment as CI while leaving the rebuild and
// check gates untouched.
const VERIFICATION_HOST_ENV_KEYS = [
  "CITYSCROLL_WAREHOUSE_ROOT",
  "CITYSCROLL_DOCUMENT_READER",
  "CITYSCROLL_DOE_CENSUS_EVIDENCE_DIR",
  "CITYSCROLL_DATA_STATE_DIR",
  "CITYSCROLL_REBUILD_PYTHON_BIN",
  "CITYSCROLL_REBUILD_CONCURRENCY",
  "CITYSCROLL_VERIFY_TEST_CONCURRENCY",
  "CITYSCROLL_REPO",
  "CITYSCROLL_R2_PUBLISH_BUCKET",
  "CITYSCROLL_R2_PUBLISH_CHANNEL",
  "CITYSCROLL_R2_PUBLISH_TIER",
  "CITYSCROLL_R2_TOKEN_FILE",
  "CITYSCROLL_CHECKBOOK_PUBLISHER_SCRIPT",
  "CITYSCROLL_LAND_PUBLISHER_SCRIPT",
  "CITYSCROLL_PROCUREMENT_PUBLISHER_SCRIPT",
  "CITYSCROLL_COHORT_PUBLISHER_SCRIPT",
  "CITYSCROLL_COHORT_PUBLISHER_GROUPS",
  "FIRST_CLASS_REFRESH_STEP_TIMEOUT_MS",
  "FIRST_CLASS_REFRESH_STARTED_AT",
  "WAREHOUSE_REFRESH_PROOF",
];

export function verificationEnv(env = process.env) {
  const clean = { ...env };
  for (const key of VERIFICATION_HOST_ENV_KEYS) delete clean[key];
  return { ...clean, CS10_SKIP_LIVE_CANARY: "true" };
}

// A copy of `paths` outside the checkout, so a tree prepared only for checks
// can be put back exactly: files the preparation rewrote, added or removed.
export function snapshotTree(root, paths) {
  const backup = mkdtempSync(join(tmpdir(), "refresh-ci-tree-"));
  const held = [];
  for (const rel of [...new Set(paths)]) {
    const full = join(root, rel);
    const exists = existsSync(full);
    if (exists) cpSync(full, join(backup, rel), { recursive: true });
    held.push({ path: rel, exists });
  }
  return { backup, held };
}

function filesUnder(base, rel) {
  const full = join(base, rel);
  if (!existsSync(full)) return [];
  if (!statSync(full).isDirectory()) return [rel];
  return readdirSync(full).sort().flatMap((name) => filesUnder(base, `${rel}/${name}`));
}

export function restoreTree(root, snapshot) {
  if (!snapshot) return;
  try {
    for (const { path, exists } of snapshot.held) {
      const kept = new Set(exists ? filesUnder(snapshot.backup, path) : []);
      for (const file of filesUnder(root, path)) {
        if (!kept.has(file)) rmSync(join(root, file), { force: true });
      }
      // Unchanged files are left alone, so the publication checkpoint does not
      // see a rewrite that put the same bytes back.
      for (const file of kept) {
        const target = join(root, file);
        const bytes = readFileSync(join(snapshot.backup, file));
        if (existsSync(target) && statSync(target).isFile() && readFileSync(target).equals(bytes)) continue;
        rmSync(target, { recursive: true, force: true });
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, bytes);
      }
      if (!exists) rmSync(join(root, path), { recursive: true, force: true });
    }
  } finally {
    rmSync(snapshot.backup, { recursive: true, force: true });
  }
}

// The verification preparations a rebuild step declares, in registry order,
// which is the order pull request CI runs them in.
export function stepPreparations(registry, step) {
  const wanted = new Set(step?.prepared_like_pull_request_ci || []);
  if (!wanted.size) return [];
  return (registry.verification_preparation || []).filter((entry) => wanted.has(entry.id));
}

// Pull request CI hydrates the pinned releases, materializes the shared
// procurement read model from the checkout's own pinned inputs (it never
// hydrates a procurement release group), and re-derives some pinned releases
// from Git-tracked inputs before its test families run. A preparation runs the
// same commands, with a hydrated group's input receipt set aside as CI never
// has one, so checks test the tree those pull request checks will test. The
// prepared files exist only for those checks: the snapshot puts them back
// afterwards, so the publication still carries, and pin-checks, the release.
export function prepareLikePullRequestCi(root, entries, env, label = "verification") {
  const snapshot = snapshotTree(root, (entries || []).flatMap((entry) => [...entry.restores, ...(entry.sets_aside || [])]));
  for (const entry of entries || []) {
    for (const rel of entry.sets_aside || []) rmSync(join(root, rel), { recursive: true, force: true });
  }
  const cleanEnv = verificationEnv(env);
  for (const entry of entries || []) {
    const [tool, ...args] = entry.command;
    console.log(`preparing ${label} like pull request CI: ${tool} ${args.join(" ")}`.trimEnd());
    const result = spawnSync(process.execPath, [join(root, tool), ...args], { cwd: root, stdio: "inherit", env: cleanEnv });
    if (result.error || result.status !== 0) {
      const cause = result.error ? result.error.message : `exit code ${result.status}`;
      return { snapshot, failure: `${label} preparation ${tool} failed (${cause})` };
    }
  }
  return { snapshot, failure: null };
}

export function prepareVerificationTree(registry, root, env) {
  return prepareLikePullRequestCi(root, registry.verification_preparation || [], env, "verification");
}

// Run one rebuild step on the tree its declared preparations describe, then
// put that tree back before the publication checkpoint looks at it.
function runPreparedStep(registry, root, env, step, run) {
  const entries = stepPreparations(registry, step);
  if (!entries.length) return run();
  const prepared = prepareLikePullRequestCi(root, entries, env, `rebuild step ${step.id}`);
  try {
    if (prepared.failure) return { error: new Error(prepared.failure), status: null };
    return run();
  } finally {
    restoreTree(root, prepared.snapshot);
  }
}

async function runPreparedStepAsync(registry, root, env, step, run) {
  const entries = stepPreparations(registry, step);
  if (!entries.length) return run();
  const prepared = prepareLikePullRequestCi(root, entries, env, `rebuild step ${step.id}`);
  try {
    if (prepared.failure) return { error: new Error(prepared.failure), status: null };
    return await run();
  } finally {
    restoreTree(root, prepared.snapshot);
  }
}

export function verifyFreshnessTests(registry, root, env) {
  const prepared = prepareVerificationTree(registry, root, env);
  try {
    if (prepared.failure) {
      console.error(prepared.failure);
      return verificationCommands(registry, root).map(({ family }) => ({ family, status: "failed", reason: prepared.failure }));
    }
    return runVerificationFamilies(registry, root, env);
  } finally {
    restoreTree(root, prepared.snapshot);
  }
}

function runCheckGates(family, root, gates, env) {
  console.log(`Verifying ${family} check gates before publication`);
  const cleanEnv = verificationEnv(env);
  const failed = [];
  for (const [tool, ...args] of gates) {
    const result = spawnSync(process.execPath, [join(root, tool), ...args], { cwd: root, stdio: "inherit", env: cleanEnv });
    if (result.error || result.status !== 0) failed.push([tool, ...args].join(" "));
  }
  if (!failed.length) return { family, status: "succeeded" };
  return { family, status: "failed", reason: `check gates failed: ${failed.join("; ")}` };
}

const VERIFICATION_FAILURE_LINE = /^\s*(not ok\b|✖|location:|failureType:|error:|AssertionError|ERR_|FAIL\b)/;

export function summarizeVerificationFailure(stdout = "", stderr = "", maxChars = 1500) {
  const combined = [stdout, stderr].filter(Boolean).join("\n");
  const lines = combined.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (!lines.length) return "";
  const matched = lines.filter((line) => VERIFICATION_FAILURE_LINE.test(line));
  const selected = matched.length ? matched : lines.slice(-25);
  const text = selected.join("\n");
  if (text.length <= maxChars) return text;
  return text.slice(text.length - maxChars);
}

function runVerificationFamilies(registry, root, env) {
  const results = [];
  for (const { family, cwd, args, gates } of verificationCommands(registry, root)) {
    if (gates) {
      results.push(runCheckGates(family, root, gates, env));
      continue;
    }
    if (family === "site-node") {
      // The hosted checkout is blobless. History assertions fail closed until
      // the same prefetch the site-node CI shard runs has fetched those blobs.
      console.log("Prefetching site-node unit-test history before publication");
      prefetchHistory({ root, family: "site-node", shard: 1, shardCount: 1, env });
    }
    console.log(`Verifying ${family} freshness gates before publication`);
    const spawnArgs = verificationSpawnArgs(args, env);
    const result = spawnSync(process.execPath, spawnArgs, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: verificationEnv(env),
    });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.error) {
      results.push({ family, status: "failed", reason: result.error.message });
      continue;
    }
    if (result.status !== 0) {
      const summary = summarizeVerificationFailure(result.stdout, result.stderr);
      if (summary) process.stderr.write(`[${family}] failing test summary:\n${summary}\n`);
      results.push({
        family,
        status: "failed",
        exit_code: result.status,
        ...(summary ? { failure_summary: summary } : {}),
      });
      continue;
    }
    results.push({ family, status: "succeeded" });
  }
  return results;
}

export const ACQUISITION_RECEIPT_PATH = ".artifacts/first-class-refresh-receipt.json";

export function acquisitionDeferredRebuildInputs(root = ROOT) {
  const file = join(root, ACQUISITION_RECEIPT_PATH);
  if (!existsSync(file)) return [];
  const rows = JSON.parse(readFileSync(file, "utf8")).deferred_rebuild_inputs;
  return Array.isArray(rows) ? rows.filter((row) => row?.path).map((row) => ({
    path: row.path,
    feeds: row.feeds || [],
    finding: row.finding || deferredRebuildInputFinding(row.path, row.feeds || []),
  })) : [];
}

function parseConcurrency(argv, env) {
  const flagIndex = argv.indexOf("--concurrency");
  const raw = flagIndex !== -1 ? argv[flagIndex + 1] : env.CITYSCROLL_REBUILD_CONCURRENCY;
  const parsed = Number.parseInt(String(raw ?? "1"), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 1;
}

async function main(argv) {
  const registry = readRegistry(ROOT);
  if (argv.includes("--published-paths")) {
    const excludeR2Retired = argv.includes("--exclude-r2-retired");
    const r2Registry = excludeR2Retired ? readR2DatasetRegistry(ROOT) : null;
    for (const declared of publishedGitPathspecs(registry, { r2Registry, excludeR2Retired })) {
      console.log(declared);
    }
    return;
  }
  if (argv.includes("--list")) {
    for (const step of registry.rebuild_sequence) console.log(`rebuild  ${step.command.join(" ")}`);
    for (const entry of registry.not_rebuilt) console.log(`skip     ${entry.builder} (${entry.disposition})`);
    return;
  }
  const sourceContracts = JSON.parse(readFileSync(join(ROOT, "site/data/source_contracts.json"), "utf8"));
  const retirement = [
    ...describeRetirementViolations(retiredDatasetReaders(readR2DatasetRegistry(ROOT), { root: ROOT })),
    ...describeGatedRetirementViolations(retiredDatasetsGatedOnTrackedCopy(readR2DatasetRegistry(ROOT), sourceContracts)),
  ];
  if (retirement.length) {
    for (const line of retirement) console.error(line);
    console.error("Set git_commit=true in ops/first-class-refresh/r2-data-plane-datasets.json until the dataset has no committed dependents.");
    process.exit(1);
  }
  const drift = describeDrift(registryDrift(ROOT));
  if (drift.length) {
    for (const line of drift) console.error(line);
    console.error("Update ops/first-class-refresh/committed-read-models.json so the refresh and the gates agree.");
    process.exit(1);
  }
  if (argv.includes("--check-registry")) {
    console.log(`committed read-model registry matches the ${registry.gate_family} gates`);
    return;
  }
  // One production day for builders, browser captures and the test readers,
  // including runs that cross midnight. Check-only registry reads never use it.
  const env = { ...process.env, CROL_BUILD_DAY: process.env.CROL_BUILD_DAY || new Date().toISOString().slice(0, 10) };
  const concurrency = parseConcurrency(argv, env);
  const skipCaptures = argv.includes("--skip-captures") || env.CITYSCROLL_SKIP_VISUAL_CAPTURES === "1";
  const keepAt = argv.indexOf("--keep-steps");
  const failedSteps = keepAt < 0 ? [] : String(argv[keepAt + 1] || "").split(",").filter(Boolean);
  for (const id of failedSteps) {
    if (!registry.rebuild_sequence.some((step) => step.id === id)) throw new Error(`--keep-steps names an unknown step: ${id}`);
  }
  const keepSteps = stepsToKeep(registry, failedSteps);
  const refreshReceiptPaths = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--warehouse-refresh-receipt" || argv[index] === "--refresh-receipt") {
      const path = argv[index + 1];
      if (!path) throw new Error(`${argv[index]} requires a receipt path`);
      refreshReceiptPaths.push(path);
      index += 1;
    }
  }
  const isolatePublication = argv.includes("--isolate-publication");
  if (isolatePublication && (concurrency !== 1 || skipCaptures || refreshReceiptPaths.length > 0 ||
      argv.includes("--verify-only") || argv.includes("--rebuild-only") || !env.GITHUB_OUTPUT)) {
    throw new Error("isolated publication requires a serial, complete hosted rebuild");
  }
  if (isolatePublication) {
    // The gate below runs the test families against this tree, and with a
    // hydrated group those tests trust the group's own sealed inputs. Pull
    // request checks rebuild the model from the pinned inputs instead. Stop
    // before rebuilding when the two are different vintages: every read model
    // derived from the group would be committed stale.
    const blockers = await publicationInputBlockers(ROOT);
    if (blockers.length) {
      for (const line of blockers) console.error(line);
      console.error("refreshed data must not be published from this procurement release group");
      if (env.GITHUB_STEP_SUMMARY) {
        appendFileSync(env.GITHUB_STEP_SUMMARY, `\n### Refresh publication blocked\n\n${blockers.map((line) => `- ${line}`).join("\n")}\n`);
      }
      process.exitCode = 1;
      return;
    }
  }
  const releasePins = isolatePublication ? hostedReleasePins(ROOT) : undefined;
  const pinnedByteSnaps = releasePins
    ? snapshotPinnedReleaseBytes(ROOT, [...releasePins.keys()])
    : [];
  const originalPinDigests = releasePins ? new Map(releasePins) : null;
  let deferredPinInputs = [];
  // The acquisition step holds the same inputs for its own run and names what
  // it put back in its receipt; carry those findings to the data pull request.
  const deferredRebuildInputs = isolatePublication ? acquisitionDeferredRebuildInputs(ROOT) : [];
  const rebuildInputSnaps = isolatePublication
    ? snapshotDeclaredInputs(ROOT, deriveRebuildPinnedInputs(ROOT))
    : [];
  if (isolatePublication) {
    // Hydrated release bytes are already on disk. Hold every derived family
    // that emits one of them, and put rebuild-written inputs back after each
    // step so later builders and the verification gates see those bytes.
    env[HOLD_PINNED_OUTPUTS] = "1";
  }
  const noteRestoredInputs = () => {
    const restored = restoreDeferredGatedInputs(ROOT, rebuildInputSnaps);
    for (const row of restored) {
      if (deferredRebuildInputs.some((item) => item.path === row.path)) continue;
      const feeds = row.feeds || [];
      deferredRebuildInputs.push({
        path: row.path,
        feeds,
        finding: deferredRebuildInputFinding(row.path, feeds),
      });
    }
  };
  const rebuild = (inputBlockers) => runSequence(registry, ROOT, env, {
    concurrency,
    skipCaptures,
    inputBlockers: inputsStillMissing(inputBlockers, keepSteps),
    keepSteps,
    isolatePublication,
    releasePins,
    afterStep: isolatePublication ? noteRestoredInputs : undefined,
  });
  let receipt = null;
  if (!argv.includes("--verify-only") && refreshReceiptPaths.length) {
    // The sparse R2 audit imports registry helpers from this file without any
    // of the materialized site data that the refresh tool loads.
    const { withWarehouseRebuildInputs } = await import("../../tools/first_class_refresh.mjs");
    const refreshReceipts = refreshReceiptPaths.map((path) => JSON.parse(readFileSync(resolve(ROOT, path), "utf8")));
    const refreshReceipt = {
      ...refreshReceipts[0],
      commands: refreshReceipts.flatMap((entry) => entry.commands || []),
    };
    deferredPinInputs = refreshReceipts.flatMap((entry) => entry.deferred_pin_inputs || []);
    receipt = await withWarehouseRebuildInputs(ROOT, sourceContracts, refreshReceipt, registry.rebuild_sequence, rebuild);
  } else if (!argv.includes("--verify-only")) {
    receipt = await rebuild(new Map());
  } else if (argv.includes("--steps-from")) {
    // The steps ran in earlier commands, over the tree checked here. Their outcome belongs in the receipt.
    receipt = JSON.parse(readFileSync(resolve(ROOT, argv[argv.indexOf("--steps-from") + 1]), "utf8"));
    if (receipt.schema !== REBUILD_RECEIPT_SCHEMA) throw new Error("--steps-from needs a rebuild receipt");
  }
  let deferredPinnedOutputs = [];
  let advanced = [];
  if (!argv.includes("--rebuild-only")) {
    const { realignHydratedNychaAwardLinks } = await import("../../tools/build_money_award_links.mjs");
    await realignHydratedNychaAwardLinks(ROOT);
  }
  if (isolatePublication && !argv.includes("--verify-only")) {
    noteRestoredInputs();
    // Restore undeclared pin advances before verification. The gates then
    // check the same tree the pull request will publish.
    let resealed = resealAdvancedReleasePins(ROOT, releasePins, hostedAdvanceableOutputs(registry, ROOT, env));
    advanced = advancedReleaseBlockers(registry, resealed);
    if (advanced.length && pinnedByteSnaps.length) {
      deferredPinnedOutputs = restorePinnedReleaseBytes(ROOT, pinnedByteSnaps, advanced);
      for (const path of deferredPinnedOutputs) {
        if (originalPinDigests?.has(path)) releasePins.set(path, originalPinDigests.get(path));
      }
      if (deferredPinnedOutputs.length) {
        console.log(
          `deferred pinned outputs restored for Git-only publication: ${deferredPinnedOutputs.join(", ")}`,
        );
      }
      resealed = resealAdvancedReleasePins(ROOT, releasePins, hostedAdvanceableOutputs(registry, ROOT, env));
      advanced = advancedReleaseBlockers(registry, resealed);
    }
  }
  if (!argv.includes("--rebuild-only")) {
    const verification = verifyFreshnessTests(registry, ROOT, env);
    // Re-write the receipt so a verification-only failure is named beside the
    // per-step accounting. Without this, exit status 1 with failed=0 looks like
    // a mysterious rebuild red while every rebuild step actually succeeded.
    receipt = writeRebuildReceipt(ROOT, receipt?.steps || [], {
      now: receipt?.generated_at,
      stranded: receipt?.stranded || [],
      verification,
      deferred_pin_inputs: deferredPinInputs,
      deferred_rebuild_inputs: deferredRebuildInputs,
      deferred_pinned_outputs: deferredPinnedOutputs,
    });
    const failedFamilies = verification.filter((row) => row.status !== "succeeded").map((row) => row.family);
    if (failedFamilies.length) {
      console.error(`${failedFamilies.join(", ")} gates failed; refreshed data must not be published`);
    }
  }
  if (isolatePublication && verifiedPublication(registry, receipt) && rebuildProcessExitCode(receipt) === 0) {
    if (advanced.length) {
      // A Git-only publication cannot carry advanced release bytes: pull
      // request checks hydrate the pinned releases and re-derive every gated
      // artifact from them, so a tree built from outputs the pins do not name
      // fails its own freshness gates no matter how green the isolated
      // verification was. Withhold publication and name each release that
      // must advance before this tree can be proposed.
      for (const path of advanced) console.error(`pinned release output advanced past its pin: ${path}`);
      console.error("refreshed data must not be published ahead of its pinned releases");
      if (env.GITHUB_STEP_SUMMARY) {
        appendFileSync(env.GITHUB_STEP_SUMMARY, `\n### Refresh publication blocked\n\nThe rebuild advanced pinned release outputs whose new bytes cannot travel with a Git-only publication: pull request checks hydrate the pinned releases and re-derive each gated artifact from them. Advance each named release and its pin, then re-run the refresh.\n\n${advanced.map((path) => `- \`${path}\``).join("\n")}\n`);
      }
      process.exitCode = 1;
      return;
    }
    verifyReleasePins(ROOT, releasePins);
    appendFileSync(env.GITHUB_OUTPUT, "publishable=true\n");
  }
  if (env.WAREHOUSE_REFRESH_PROOF && verifiedPublication(registry, receipt) && rebuildProcessExitCode(receipt) === 0) {
    // determinism-lint: allow write one-shot warehouse publication proof outside check mode
    writeFileSync(env.WAREHOUSE_REFRESH_PROOF, "verified\n");
    // The installed warehouse refresh stores this verified outcome where the
    // data repository's retirement evidence reads it. A tree whose measured
    // digests disagree stores nothing; the publication itself is unaffected.
    const receiptsDirIndex = argv.indexOf("--consumer-receipts-dir");
    try {
      const { storeWarehouseVerificationOutcome } = await import("../../tools/lib/consumer_receipts.mjs");
      const stored = storeWarehouseVerificationOutcome({
        root: ROOT, verified: true, env, explicitDir: receiptsDirIndex >= 0 ? argv[receiptsDirIndex + 1] : null,
      });
      if (stored) console.log(`stored installed warehouse verification outcome ${stored.file} (sha256 ${stored.sha256})`);
    } catch (error) {
      console.error(`warehouse verification outcome not stored: ${error.message}`);
    }
  }
  if (rebuildProcessExitCode(receipt) !== 0) process.exitCode = 1;
}

// Reasons this tree's inputs cannot produce a publication that pull request
// checks will reproduce. Imported on demand: registry-only readers of this
// file run without the materialized procurement inputs.
export async function publicationInputBlockers(root = ROOT, options = {}) {
  const { describeGroupReproducibility, hydratedGroupReproducibility } = await import("../../tools/lib/procurement_release_input.mjs");
  return describeGroupReproducibility(hydratedGroupReproducibility(root, options));
}

// Pinned release outputs the rebuild advanced past the committed pins, minus
// the outputs a rebuild step explicitly declares it keeps. An undeclared
// advance cannot be reproduced by pull request checks, which hydrate the
// pinned releases and re-derive each gated artifact from those bytes, so
// publishing it would open a pull request whose own freshness gates fail.
export function advancedReleaseBlockers(registry, resealedPaths) {
  const declared = new Set();
  for (const step of registry?.rebuild_sequence || []) {
    for (const path of step.keeps_release_outputs || []) declared.add(path);
  }
  return [...new Set(resealedPaths || [])].filter((path) => !declared.has(path)).sort();
}

// Every declared builder must have run and succeeded (apart from declared
// non-blocking skips), and the global checks and population guard must pass on
// the exact combined tree before it can be proposed. A builder that failed or
// was blocked withholds publication instead of opening a red pull request.
export function verifiedPublication(registry, receipt) {
  return receipt?.schema === REBUILD_RECEIPT_SCHEMA && !receipt.stranded?.length
    && receipt.steps?.length === registry.rebuild_sequence.length
    && registry.rebuild_sequence.every(({ id }, index) => receipt.steps[index]?.id === id)
    && receipt.steps.some(step => step.id === "publication-guard" && step.status === "succeeded")
    && registry.verification.length > 0
    && receipt.verification?.families?.length === registry.verification.length
    && registry.verification.every(({ family }) => receipt.verification?.families.some(
      row => row.family === family && row.status === "succeeded"))
    && receipt.steps.every((step) => step.status === "succeeded"
      || (step.status === "skipped" && NON_BLOCKING_SKIP_REASONS.has(step.skip_reason)))
    && rebuildProcessExitCode(receipt) === 0;
}

function isMainEntry(argv1, metaUrl) {
  if (!argv1) return false;
  const selfPath = fileURLToPath(metaUrl);
  try {
    return realpathSync(resolve(argv1)) === realpathSync(selfPath);
  } catch {
    return resolve(argv1) === resolve(selfPath);
  }
}

if (isMainEntry(process.argv[1], import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error?.stack || error);
    process.exitCode = 1;
  });
}
