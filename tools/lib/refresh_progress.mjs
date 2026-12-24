/**
 * What a refresh run has done so far, kept outside the checkout it runs in.
 *
 * The receipt is written once, when the run ends. A run that is killed never
 * writes it. This directory answers for that run, and lets the next one
 * continue:
 *
 *   run.json              every command, when it started and ended, its exit
 *                         code, and the end of its output if it failed. It is
 *                         rewritten before and after each command.
 *   logs/<n>-<tool>.log   everything that command printed.
 *   finished/<artifact>/  the files a finished artifact wrote, by hash.
 *
 * A later run puts a finished artifact's files back and does not fetch it
 * again, but only while they still answer the same question: same commands,
 * same registry entry, same Git copy underneath, and no older than
 * `maxAgeHours`. Otherwise the artifact is refreshed from its publisher.
 */
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

export const REFRESH_PROGRESS_SCHEMA = "cityscroll.refresh_progress.v1";
export const FINISHED_ARTIFACT_SCHEMA = "cityscroll.refresh_finished_artifact.v1";
/** Under half the shortest daily cadence, so kept work is never yesterday's. */
export const DEFAULT_RESUME_HOURS = 12;
/** Where refresh commands write. The retained warehouse keeps its own state. */
const OUTPUT_ROOTS = ["site/data", "worker/src/data", "warehouse/receipts", "artifacts", ".artifacts"];
const OUTPUT_TAIL_BYTES = 4000;

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function writeAtomic(path, value) {
  // determinism-lint: allow write the progress directory is the caller's own run state, never a generated artifact
  mkdirSync(dirname(path), { recursive: true });
  // determinism-lint: allow write the progress directory is the caller's own run state, never a generated artifact
  writeFileSync(`${path}.next`, value);
  // determinism-lint: allow write the progress directory is the caller's own run state, never a generated artifact
  renameSync(`${path}.next`, path);
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** The last bytes of a log. A log can be far larger than memory allows. */
function tailOf(path, bytes = OUTPUT_TAIL_BYTES) {
  let fd;
  try {
    const { size } = statSync(path);
    const buffer = Buffer.alloc(Math.min(size, bytes));
    fd = openSync(path, "r");
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function snapshotOutputs(root) {
  const files = new Map();
  function walk(directory) {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        const { mtimeMs, size, ino } = lstatSync(path);
        files.set(relative(root, path), `${mtimeMs}:${size}:${ino}`);
      }
    }
  }
  for (const name of OUTPUT_ROOTS) walk(join(root, name));
  return files;
}

/** Git's copy of each path at HEAD, or null in a tree that is not a checkout. */
function trackedCopies(root, paths) {
  if (!existsSync(join(root, ".git")) || !paths.length) return null;
  const listed = spawnSync("git", ["ls-tree", "-z", "HEAD", "--", ...paths], {
    cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  if (listed.status !== 0) return null;
  return Object.fromEntries(listed.stdout.split("\0").filter(Boolean).map((row) => {
    const [meta, path] = row.split("\t");
    return [path, meta.split(" ")[2]];
  }));
}

/** The commit of a checkout. A copied tree has none, so its caller names one. */
function checkoutRevision(root) {
  if (!existsSync(join(root, ".git"))) return null;
  const found = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  return found.status === 0 ? found.stdout.trim() : null;
}

function contractDigest(root, artifact, revision) {
  const tools = [artifact.acquisition_command, artifact.builder_command].map((command) => {
    const path = join(root, command?.[1] || "");
    return existsSync(path) && statSync(path).isFile() ? sha256(readFileSync(path)) : null;
  });
  return sha256(JSON.stringify([artifact, tools, revision]));
}

function insideRoot(root, path) {
  const target = resolve(root, path);
  if (!target.startsWith(resolve(root) + sep)) throw new Error(`refresh progress names a path outside the checkout: ${path}`);
  return target;
}

export function openRefreshProgress(directory, {
  root, now, revision = null, maxAgeHours = DEFAULT_RESUME_HOURS,
  // determinism-lint: allow clock a run journal records when each command really started and ended
  clock = () => new Date(),
}) {
  const dir = resolve(directory);
  // Any new commit may change a module a command imports, so it starts over.
  const code = revision || checkoutRevision(root);
  const logs = join(dir, "logs");
  const runPath = join(dir, "run.json");
  // Only the previous run's own logs. Finished work stays.
  // determinism-lint: allow write the progress directory is the caller's own run state, never a generated artifact
  rmSync(logs, { recursive: true, force: true });
  // determinism-lint: allow write the progress directory is the caller's own run state, never a generated artifact
  mkdirSync(logs, { recursive: true });
  const run = { schema: REFRESH_PROGRESS_SCHEMA, status: "running", started_at: clock().toISOString(), commands: [] };
  const save = () => writeAtomic(runPath, `${JSON.stringify(run, null, 2)}\n`);
  save();
  const changes = new Map();
  const finishedDir = (id) => join(dir, "finished", encodeURIComponent(id));

  return {
    directory: dir,

    /** Record a command before it starts, so a killed run still names it. */
    begin(key, command) {
      const number = String(run.commands.length + 1).padStart(2, "0");
      const log = join(logs, `${number}-${basename(command[1] || command[0])}.log`);
      const fd = openSync(log, "w");
      const started = clock();
      const row = { command, status: "running", started_at: started.toISOString(), log };
      run.commands.push(row);
      save();
      const before = snapshotOutputs(root);
      return {
        stdio: ["ignore", fd, fd],
        finish(result) {
          closeSync(fd);
          const failed = Boolean(result?.error) || result?.status !== 0;
          const ended = clock();
          const timing = {
            started_at: row.started_at,
            finished_at: ended.toISOString(),
            duration_ms: ended.getTime() - started.getTime(),
          };
          const tail = tailOf(log);
          Object.assign(row, timing, {
            status: failed ? "failed" : "succeeded",
            exit_code: result?.status ?? null,
            ...(result?.signal ? { signal: result.signal } : {}),
            ...(result?.reason || result?.error ? { reason: result.reason || result.error.message } : {}),
            ...(failed ? { output_tail: tail } : {}),
          });
          const after = snapshotOutputs(root);
          changes.set(key, {
            written: [...after].filter(([path, stamp]) => before.get(path) !== stamp).map(([path]) => path),
            removed: [...before.keys()].filter((path) => !after.has(path)),
          });
          save();
          return { ...timing, ...(failed ? { output_tail: tail } : {}), tail };
        },
      };
    },

    /** Keep what a finished artifact wrote, so a later run need not repeat it. */
    keep(artifact, keys) {
      const own = [...new Set(keys)].map((key) => changes.get(key)).filter(Boolean);
      const removed = new Set(own.flatMap((change) => change.removed));
      const written = [...new Set(own.flatMap((change) => change.written))].filter((path) => existsSync(join(root, path)));
      // Nothing to put back means nothing to resume from.
      if (!written.includes(artifact.public_artifact_path)) return false;
      const target = finishedDir(artifact.id);
      // determinism-lint: allow write the progress directory is the caller's own run state, never a generated artifact
      rmSync(target, { recursive: true, force: true });
      const files = written.sort().map((path) => {
        const bytes = readFileSync(join(root, path));
        writeAtomic(join(target, "files", path), bytes);
        return { path, sha256: sha256(bytes) };
      });
      const touched = [...written, ...removed].sort();
      // Written last: a record only ever describes files that are all there.
      writeAtomic(join(target, "record.json"), `${JSON.stringify({
        schema: FINISHED_ARTIFACT_SCHEMA,
        id: artifact.id,
        finished_at: clock().toISOString(),
        contract: contractDigest(root, artifact, code),
        files,
        removed: [...removed].filter((path) => !written.includes(path)).sort(),
        tracked: trackedCopies(root, touched),
      }, null, 2)}\n`);
      return true;
    },

    /** A finished copy that can stand in for a run, or why there is none. */
    finished(artifact) {
      const source = finishedDir(artifact.id);
      const record = readJson(join(source, "record.json"));
      if (record?.schema !== FINISHED_ARTIFACT_SCHEMA || record.id !== artifact.id) return { reason: "no finished copy" };
      const age = Date.parse(now) - Date.parse(record.finished_at);
      if (!(age <= maxAgeHours * 3_600_000)) return { reason: `finished copy is older than ${maxAgeHours} hours` };
      if (record.contract !== contractDigest(root, artifact, code)) return { reason: "its commands changed since" };
      const touched = [...record.files.map(({ path }) => path), ...record.removed].sort();
      if (JSON.stringify(record.tracked) !== JSON.stringify(trackedCopies(root, touched))) {
        return { reason: "the committed copy changed since" };
      }
      const contents = [];
      for (const { path, sha256: expected } of record.files) {
        let bytes;
        try {
          bytes = readFileSync(join(source, "files", path));
        } catch {
          return { reason: `its copy of ${path} is missing` };
        }
        if (sha256(bytes) !== expected) return { reason: `its copy of ${path} is damaged` };
        contents.push([insideRoot(root, path), bytes]);
      }
      return {
        record,
        putBack() {
          // determinism-lint: allow write an earlier attempt's own command removed this output
          for (const path of record.removed) rmSync(insideRoot(root, path), { force: true });
          for (const [path, bytes] of contents) writeAtomic(path, bytes);
        },
      };
    },

    end(status) {
      Object.assign(run, { status, finished_at: clock().toISOString() });
      save();
    },
  };
}
