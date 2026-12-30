#!/usr/bin/env node
/**
 * Replay the refresh that added retired evidence documents back, from frozen inputs.
 *
 * The scheduled dataset refresh of 2026-12-30 committed eleven files under
 * docs/evidence that had been retired from the repository two days earlier.
 * The refresh stages everything under its declared published paths, `docs`
 * among them, and nine of its rebuild commands still wrote those files. This
 * replay answers one question offline: after the rebuild commands run and the
 * declared paths are staged, is any retired document staged again?
 *
 * Frozen inputs: the recorded incident
 * (test/fixtures/first-class-refresh-retired-evidence/incident.json, each file
 * of the refresh commit by content hash, with its writer) and the tree of each
 * side. A side is a Git revision, or the working tree as it stands.
 *
 * For each side the replay lays the tree out in a scratch folder with its own
 * index and object store, so nothing in this checkout or its repository moves.
 * It then
 *
 *   1. reads the rebuild registry of that tree and finds, for every recorded
 *      document, whether a rebuild command still runs its writer and whether
 *      the writer still names the document;
 *   2. runs each such command that needs tracked files only, exactly as the
 *      registry states it;
 *   3. stages the declared published paths with
 *      tools/stage_declared_refresh_paths.sh, as the refresh does, and lists
 *      the staged files that the tree did not hold.
 *
 * Writers that need the pinned releases restored or a browser are judged by
 * step 1 alone; the replay does not run them.
 *
 *   node test/helpers/refresh_retired_evidence_replay.mjs --base <rev>           replay both sides, print the receipt
 *   node test/helpers/refresh_retired_evidence_replay.mjs --base <rev> --write   replay both sides, rewrite the receipt
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const INCIDENT = "test/fixtures/first-class-refresh-retired-evidence/incident.json";
export const RECEIPT = "test/fixtures/first-class-refresh-retired-evidence/replay-receipt.json";
export const RECEIPT_SCHEMA = "cityscroll.first_class_refresh_retired_evidence_replay.v1";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const REGISTRY = "ops/first-class-refresh/committed-read-models.json";
const REBUILD = "ops/first-class-refresh/rebuild-committed-read-models.mjs";
const STAGE = "tools/stage_declared_refresh_paths.sh";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function run(command, args, options = {}) {
  const ran = spawnSync(command, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...options });
  if (ran.error) throw ran.error;
  return ran;
}

function must(command, args, options) {
  const ran = run(command, args, options);
  if (ran.status !== 0) {
    throw new Error(`${command} ${args.slice(0, 3).join(" ")} failed: ${String(ran.stderr || ran.stdout || "").trim().split("\n").slice(-3).join(" | ")}`);
  }
  return ran.stdout;
}

export function readIncident(root = ROOT) {
  const bytes = readFileSync(path.join(root, INCIDENT));
  return { ...JSON.parse(bytes), sha256: sha256(bytes), bytes: bytes.length };
}

/**
 * Lay one side out in a scratch folder. The scratch folder has its own index
 * and writes its own objects; it reads committed objects from this repository
 * and never writes a ref, an index entry or an object here.
 */
function layOut(root, rev) {
  const scratch = mkdtempSync(path.join(tmpdir(), "refresh-retired-evidence-"));
  const tree = path.join(scratch, "tree");
  mkdirSync(tree);
  mkdirSync(path.join(scratch, "objects"));
  const gitDir = must("git", ["-C", root, "rev-parse", "--absolute-git-dir"]).trim();
  const objects = path.resolve(root, must("git", ["-C", root, "rev-parse", "--git-path", "objects"]).trim());
  const env = {
    ...process.env,
    GIT_DIR: gitDir,
    GIT_WORK_TREE: tree,
    GIT_INDEX_FILE: path.join(scratch, "index"),
    GIT_OBJECT_DIRECTORY: path.join(scratch, "objects"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
  };
  const git = (args) => must("git", args, { cwd: tree, env });
  git(["read-tree", rev ?? "HEAD"]);
  git(["checkout-index", "-a", "-f"]);
  if (!rev) {
    // The working tree as it stands: tracked edits, deletions and new files.
    const status = must("git", ["-C", root, "status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    const entries = status.split("\0");
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (!entry) continue;
      const rel = entry.slice(3);
      if (entry[0] === "R" || entry[0] === "C") {
        index += 1;
        if (entry[0] === "R") rmSync(path.join(tree, entries[index]), { force: true });
      }
      if (existsSync(path.join(root, rel))) {
        cpSync(path.join(root, rel), path.join(tree, rel), { recursive: true });
      } else {
        rmSync(path.join(tree, rel), { force: true, recursive: true });
      }
    }
    git(["add", "-A"]);
  }
  const held = git(["write-tree"]).trim();
  return { scratch, tree, env, git, held };
}

/** One side: what the registry still runs, what running it leaves, what staging takes. */
export function replaySide(root = ROOT, { rev = null, incident = readIncident(root) } = {}) {
  const side = layOut(root, rev);
  try {
    const registryBytes = readFileSync(path.join(side.tree, REGISTRY));
    const registry = JSON.parse(registryBytes);
    // A writer runs as a step's own command, or inside a step that covers it.
    const stepsByTool = new Map();
    for (const step of registry.rebuild_sequence) {
      for (const tool of [step.command[0], ...(step.covers ?? [])]) {
        if (!stepsByTool.has(tool) || step.command[0] === tool) stepsByTool.set(tool, step);
      }
    }
    const writers = {};
    const documents = incident.documents.map((row) => {
      const step = stepsByTool.get(row.writer) ?? null;
      const sourcePath = path.join(side.tree, row.writer);
      const source = existsSync(sourcePath) ? readFileSync(sourcePath) : null;
      if (source) writers[row.writer] = { sha256: sha256(source), bytes: source.length };
      const named = Boolean(source && source.toString("utf8").includes(row.writer_names_it_as));
      return { path: row.path, writer: row.writer, needs: row.needs, step: step?.id ?? null, writer_names_it: named, still_written: Boolean(step && named) };
    });

    const ranSteps = [];
    for (const row of documents) {
      const step = stepsByTool.get(row.writer);
      if (!row.still_written || row.needs !== "tracked" || step.command[0] !== row.writer || ranSteps.some((ran) => ran.step === step.id)) continue;
      const [tool, ...args] = step.command;
      const ran = run(process.execPath, [path.join(side.tree, tool), ...args], { cwd: side.tree });
      ranSteps.push({ step: step.id, command: step.command.join(" "), exit: ran.status });
      if (ran.status !== 0) throw new Error(`${step.id} failed in the replay: ${String(ran.stderr).trim().split("\n")[0]}`);
    }

    const declared = must(process.execPath, [path.join(side.tree, REBUILD), "--published-paths", "--exclude-r2-retired"], { cwd: side.tree })
      .split("\n").filter(Boolean)
      .filter((spec) => spec.startsWith(":(exclude)") || existsSync(path.join(side.tree, spec)));
    must("bash", [path.join(side.tree, STAGE), ...declared], { cwd: side.tree, env: side.env });
    const added = side.git(["diff", "--cached", "--name-only", "--diff-filter=A", "-z", side.held])
      .split("\0").filter(Boolean).sort();
    const retired = new Set(incident.documents.map((row) => row.path));

    return {
      revision: rev ? must("git", ["-C", root, "rev-parse", rev]).trim() : "working tree",
      tree: side.held,
      registry: { path: REGISTRY, sha256: sha256(registryBytes), bytes: registryBytes.length },
      writers,
      declared_published_paths: declared.filter((spec) => !spec.startsWith(":(exclude)")),
      commands_run: ranSteps,
      documents,
      still_written: documents.filter((row) => row.still_written).map((row) => row.path),
      staged_additions: added,
      staged_retired_documents: added.filter((file) => retired.has(file)),
    };
  } finally {
    rmSync(side.scratch, { recursive: true, force: true });
  }
}

export function buildReceipt(root, { base }) {
  const startedAt = performance.now();
  const incident = readIncident(root);
  const before = replaySide(root, { rev: base, incident });
  const after = replaySide(root, { incident });
  const seconds = Math.round((performance.now() - startedAt) / 100) / 10;
  const clean = after.still_written.length === 0 && after.staged_retired_documents.length === 0;
  return {
    schema: RECEIPT_SCHEMA,
    command: `node test/helpers/refresh_retired_evidence_replay.mjs --base ${base}`,
    inputs: {
      incident: { path: INCIDENT, sha256: incident.sha256, bytes: incident.bytes, refresh_commit: incident.refresh_commit, retirement_commit: incident.retirement_commit },
      documents: incident.documents.map(({ path: file, sha256: hash, bytes, git_blob: blob }) => ({ path: file, sha256: hash, bytes, git_blob: blob })),
      before: { revision: before.revision, tree: before.tree, registry: before.registry, writers: before.writers },
      after: { revision: after.revision, tree: after.tree, registry: after.registry, writers: after.writers },
    },
    compared: { documents: incident.documents.length, writers: new Set(incident.documents.map((row) => row.writer)).size },
    before: {
      commands_run: before.commands_run,
      still_written: before.still_written,
      staged_retired_documents: before.staged_retired_documents,
    },
    after: {
      commands_run: after.commands_run,
      still_written: after.still_written,
      staged_retired_documents: after.staged_retired_documents,
      staged_additions: after.staged_additions,
    },
    differences: {
      no_longer_written: before.still_written.filter((file) => !after.still_written.includes(file)),
      no_longer_staged: before.staged_retired_documents.filter((file) => !after.staged_retired_documents.includes(file)),
      examples: after.documents
        .filter((row) => before.still_written.includes(row.path))
        .map((row) => ({
          path: row.path,
          writer: row.writer,
          before: `rebuild step ${before.documents.find((prior) => prior.path === row.path).step} ran the writer`,
          after: row.step ? `rebuild step ${row.step} still runs the writer, which no longer names the document` : "no rebuild step runs the writer",
        })),
    },
    run_time_seconds: seconds,
    verdict: clean ? "pass" : "fail",
    does_not_establish: [
      "The full rebuild was not run. Only the commands that need tracked files alone were run; writers that need the pinned releases restored or a browser were judged from the rebuild registry and the writer's source.",
      "It covers the eleven documents the refresh of 2026-12-30 added back. A retired document some other rebuild command writes, and that this refresh happened not to produce, would not be seen.",
      "It does not show what a scheduled run publishes on a later day; it shows that these writers no longer leave these files under a published path.",
    ],
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const base = argv[argv.indexOf("--base") + 1];
  if (!argv.includes("--base") || !base) {
    console.error("pass --base <rev>: the revision the working tree is compared with");
    process.exit(2);
  }
  const receipt = buildReceipt(ROOT, { base });
  const text = `${JSON.stringify(receipt, null, 2)}\n`;
  if (argv.includes("--write")) writeFileSync(path.join(ROOT, RECEIPT), text);
  process.stdout.write(text);
  if (receipt.verdict !== "pass") process.exit(1);
}
