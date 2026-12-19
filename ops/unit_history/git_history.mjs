import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const REPOSITORY_REDIRECTING_GIT_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
  "GIT_COMMON_DIR",
];

export class MissingHistoricalObjectError extends Error {
  constructor(revision, path, detail) {
    super(
      `missing historical git object for commit ${revision}, path ${path}`
        + (detail ? ` (${detail})` : ""),
    );
    this.name = "MissingHistoricalObjectError";
    this.code = "HISTORY_OBJECT_MISSING";
    this.revision = revision;
    this.path = path;
  }
}

export function isMissingHistoricalObjectError(error) {
  return error?.code === "HISTORY_OBJECT_MISSING";
}

export function isolatedHistoryGitEnv(base = process.env) {
  const env = { ...base };
  for (const key of REPOSITORY_REDIRECTING_GIT_VARS) delete env[key];
  return env;
}

function stderrText(error) {
  const value = error?.stderr ?? "";
  const text = Buffer.isBuffer(value) ? value.toString("utf8") : String(value ?? "");
  return text.trim().slice(0, 300);
}

function historyGit(root, args, { env, encoding = "utf8", input, maxBuffer = 256 * 1024 * 1024 } = {}) {
  return execFileSync("git", ["-C", root, ...args], {
    encoding,
    input,
    maxBuffer,
    env: env ?? isolatedHistoryGitEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function historicalPathEntry(root, revision, path, options = {}) {
  let listing;
  try {
    listing = historyGit(root, ["ls-tree", "-z", revision, "--", path], {
      ...options,
      encoding: "utf8",
    });
  } catch (error) {
    throw new MissingHistoricalObjectError(
      revision,
      path,
      `cannot inspect revision: ${stderrText(error) || error.message}`,
    );
  }
  const entry = listing.split("\0").filter(Boolean).find((line) => line.slice(line.indexOf("\t") + 1) === path);
  if (!entry) return null;
  const [mode, type, oid] = entry.slice(0, entry.indexOf("\t")).split(/\s+/);
  return { mode, type, oid };
}

export function readHistoricalBlob({
  root,
  revision,
  path,
  encoding = "utf8",
  allowAbsent = false,
  env = undefined,
  maxBuffer = 256 * 1024 * 1024,
} = {}) {
  try {
    return historyGit(root, ["show", `${revision}:${path}`], {
      encoding,
      env,
      maxBuffer,
    });
  } catch (error) {
    const entry = historicalPathEntry(root, revision, path, { env });
    if (!entry) {
      if (allowAbsent) return null;
      throw new MissingHistoricalObjectError(revision, path, "path does not exist at this commit");
    }
    throw new MissingHistoricalObjectError(
      revision,
      path,
      `blob ${entry.oid} unavailable: ${stderrText(error) || error.message}`,
    );
  }
}

export function readHistoricalBlobByOid({
  root,
  oid,
  revision,
  path,
  env = undefined,
  maxBuffer = 256 * 1024 * 1024,
} = {}) {
  try {
    return historyGit(root, ["cat-file", "blob", oid], {
      encoding: null,
      env,
      maxBuffer,
    });
  } catch (error) {
    throw new MissingHistoricalObjectError(
      revision,
      path,
      `blob ${oid} unavailable: ${stderrText(error) || error.message}`,
    );
  }
}

export function historicalTreeBlobs(root, revision, { pathspecs = [], env = undefined } = {}) {
  const args = ["ls-tree", "-r", "-z", revision];
  if (pathspecs.length) args.push("--", ...pathspecs);
  let listing;
  try {
    listing = historyGit(root, args, { encoding: "utf8", env });
  } catch (error) {
    throw new MissingHistoricalObjectError(
      revision,
      pathspecs.length ? pathspecs.join(" ") : ".",
      `cannot inspect tree: ${stderrText(error) || error.message}`,
    );
  }
  const entries = [];
  for (const record of listing.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, oid] = record.slice(0, tab).split(/\s+/);
    if (type !== "blob") continue;
    entries.push({ mode, oid, path: record.slice(tab + 1) });
  }
  return entries;
}

export function gitHistory(root, args, options = {}) {
  return historyGit(root, args, options);
}

export function localObjectIds(root = ROOT) {
  const listing = historyGit(root, [
    "cat-file",
    "--batch-all-objects",
    "--batch-check=%(objectname)",
  ], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
  return new Set(listing.split("\n").map((line) => line.trim()).filter(Boolean));
}
