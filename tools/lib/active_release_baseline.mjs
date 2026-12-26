// The release an evening publishing step expects to replace.
//
// The channel document is the record of what is active. A step asks
// tools/read_active_releases.mjs for it once, just before its first upload,
// and each upload must then find that release still active. A pin's id is not
// that record: it names the release the repository last proposed, and another
// installed publisher, or an earlier run whose pull request did not merge, may
// have replaced that release since. An upload that expects the pinned release
// is then refused every night.
//
// When the channel cannot be read an upload keeps expecting the release its
// pin names. That can refuse an upload; it never lets one through unchecked.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

export const BASELINE_RECEIPT = ".artifacts/active-release-baseline.json";
const EXPECTED = "--expected-previous-release";

function runReader(executable, args, options) {
  return spawnSync(executable, args, { cwd: options.cwd, env: options.env, encoding: "utf8", timeout: 120_000 });
}

export function readBaseline({ worktree, env, r2, datasetIds, spawn = runReader }) {
  if (!r2?.length || !datasetIds.length) return null;
  const out = join(worktree, BASELINE_RECEIPT);
  mkdirSync(dirname(out), { recursive: true });
  rmSync(out, { force: true });
  const result = spawn(process.execPath, [
    join(worktree, "tools/read_active_releases.mjs"),
    ...r2,
    "--datasets", datasetIds.join(","),
    "--out", out,
  ], { cwd: worktree, env });
  if ((result?.status ?? 1) !== 0) return null;
  try {
    const { datasets } = JSON.parse(readFileSync(out, "utf8"));
    return datasets && typeof datasets === "object" ? datasets : null;
  } catch {
    return null;
  }
}

// `null` means the dataset has no active release, so nothing is expected.
export function expectedPrevious(baseline, datasetId, pinnedReleaseId) {
  if (!baseline || !Object.hasOwn(baseline, datasetId)) return pinnedReleaseId || null;
  return baseline[datasetId];
}

function flagValue(args, flag) {
  const at = args.indexOf(flag);
  return at === -1 ? null : args[at + 1];
}

// The dataset a publisher call uploads; none for a rollback or any other call.
function uploadedDataset(args) {
  return args.includes("--rollback") ? null : flagValue(args, "--dataset");
}

function expecting(args, releaseId) {
  const at = args.indexOf(EXPECTED);
  const rest = at === -1 ? args : [...args.slice(0, at), ...args.slice(at + 2)];
  return releaseId ? [...rest, EXPECTED, releaseId] : rest;
}

// Wrap the publisher call of a step. The step still names the release its pin
// records; each upload goes out expecting the channel's release instead. The
// store arguments are the ones the step gave the publisher.
export function replacingTheActiveRelease({ spawn, datasetIds, readActive = readBaseline }) {
  let baseline;
  return (executable, args, options) => {
    const datasetId = uploadedDataset(args);
    if (!datasetId) return spawn(executable, args, options);
    if (baseline === undefined) {
      baseline = readActive({
        worktree: options.cwd,
        env: options.env,
        r2: args.slice(1, args.indexOf("--dataset")),
        datasetIds,
      });
    }
    const replaces = expectedPrevious(baseline, datasetId, flagValue(args, EXPECTED));
    return spawn(executable, expecting(args, replaces), options);
  };
}
