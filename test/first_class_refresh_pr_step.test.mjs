import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const scriptPath = new URL("../tools/open_first_class_refresh_pr.sh", import.meta.url).pathname;
const workflow = readFileSync(new URL("../.github/workflows/first-class-refresh.yml", import.meta.url), "utf8");

const run = (cmd, args, cwd, env = {}) => {
  const result = spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...process.env, ...env } });
  return result;
};

const git = (cwd, ...args) => {
  const result = run("git", args, cwd);
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

// A working clone with one committed dataset file and one uncommitted change to
// it, plus a bare remote standing in for the repository.
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "first-class-refresh-pr-"));
  try {
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    const binDir = join(root, "bin");
    const ghLog = join(root, "gh-calls.log");
    const ghCreated = join(root, "gh-created");

    run("git", ["init", "--bare", "-b", "main", remote], root);
    run("git", ["clone", remote, work], root);
    git(work, "config", "user.email", "refresh-test");
    git(work, "config", "user.name", "Test");
    mkdirSync(join(work, "site", "data"), { recursive: true });
    mkdirSync(join(work, "worker"), { recursive: true });
    writeFileSync(join(work, "site", "data", "dataset.json"), '{"vintage":"first"}\n');
    writeFileSync(join(work, "worker", "index.js"), "export default {};\n");
    git(work, "add", "-A");
    git(work, "commit", "-m", "Seed dataset");
    git(work, "push", "origin", "main");

    // The refresh regenerated the dataset.
    writeFileSync(join(work, "site", "data", "dataset.json"), '{"vintage":"second"}\n');

    mkdirSync(binDir);
    const gh = join(binDir, "gh");
    writeFileSync(
      gh,
      [
        "#!/usr/bin/env bash",
        `printf '%s\\n' "$*" >> "${ghLog}"`,
        'if [ "$1" = "pr" ] && [ "$2" = "list" ] && [[ " $* " == *" --head "* ]]; then',
        `  if [ -n "\${GH_OPEN_PR:-}" ]; then printf "%s" "$GH_OPEN_PR"; elif [ -f "${ghCreated}" ]; then printf "%s" "\${GH_CREATED_PR:-4321}"; rm -f "${ghCreated}"; fi`,
        'elif [ "$1" = "pr" ] && [ "$2" = "list" ]; then',
        '  printf "%s" "${GH_OLDER_PRS:-}"',
        'elif [ "$1" = "pr" ] && [ "$2" = "create" ]; then',
        `  touch "${ghCreated}"`,
        'elif [ "$1" = "pr" ] && [ "$2" = "view" ]; then',
        '  printf "%s\\tOPEN\\n" "$(git rev-parse HEAD)"',
        'elif [ "$1" = "pr" ] && [ "$2" = "checks" ]; then',
        '  printf "%s" "${GH_CHECK_BUCKETS:-pass}"',
        '  exit "${GH_CHECK_EXIT:-0}"',
        'elif [ "$1" = "pr" ] && [ "$2" = "merge" ]; then',
        '  exit "${GH_MERGE_EXIT:-0}"',
        'fi',
        "exit 0",
      ].join("\n") + "\n",
    );
    chmodSync(gh, 0o755);

    return { root, remote, work, binDir, ghLog };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

const invoke = (f, env = {}) =>
  run("bash", [scriptPath], f.work, {
    PATH: `${f.binDir}:${process.env.PATH}`,
    PUSH_REMOTE: f.remote,
    BRANCH_DATE: "20260906",
    GH_TOKEN: "unused-in-test",
    REPOSITORY: "owner/name",
    ...env,
  });

const ghCalls = (f) => {
  try {
    return readFileSync(f.ghLog, "utf8");
  } catch {
    return "";
  }
};

function advanceMain(f, file) {
  const upstream = join(f.root, "upstream");
  git(f.root, "clone", f.remote, upstream);
  git(upstream, "config", "user.name", "Upstream");
  git(upstream, "config", "user.email", "upstream@example.test");
  writeFileSync(join(upstream, file), '{"vintage":"upstream"}\n');
  git(upstream, "add", file);
  git(upstream, "commit", "-m", "Advance main while the refresh builds");
  git(upstream, "push", "origin", "main");
}

function prepareMainAdvance(f, file) {
  const upstream = join(f.root, "upstream-race");
  git(f.root, "clone", f.remote, upstream);
  git(upstream, "config", "user.name", "Upstream");
  git(upstream, "config", "user.email", "upstream@example.test");
  writeFileSync(join(upstream, file), '{"vintage":"upstream"}\n');
  git(upstream, "add", file);
  git(upstream, "commit", "-m", "Advance main at the publication boundary");

  const realGit = run("sh", ["-c", "command -v git"], f.root).stdout.trim();
  const marker = join(f.root, "base-fetch-seen");
  const wrapper = join(f.binDir, "git");
  writeFileSync(
    wrapper,
    [
      "#!/usr/bin/env bash",
      '"$REAL_GIT" "$@"',
      "status=$?",
      'if [ "$status" -eq 0 ] && [ "$1" = "fetch" ] && [ "${*: -1}" = "refs/heads/main" ] && [ ! -e "$ADVANCE_MARKER" ]; then',
      '  : > "$ADVANCE_MARKER"',
      '  "$REAL_GIT" -C "$ADVANCE_MAIN_FROM" push origin main >&2 || exit 1',
      "fi",
      "exit \"$status\"",
    ].join("\n") + "\n",
  );
  chmodSync(wrapper, 0o755);
  return { REAL_GIT: realGit, ADVANCE_MARKER: marker, ADVANCE_MAIN_FROM: upstream };
}

test("an overlapping main update replays the generated dataset onto the new base", () => {
  const f = fixture();
  try {
    const branch = "refs/heads/data/first-class-refresh-20260906";
    git(f.work, "push", "origin", `HEAD:${branch}`);
    const previousHead = git(f.work, "ls-remote", f.remote, branch);
    advanceMain(f, "site/data/dataset.json");

    const result = invoke(f, { GH_OPEN_PR: "1234" });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Refresh publication regenerated the data commit onto main/);
    assert.match(result.stdout, /Updated existing pull request #1234/);
    assert.notEqual(git(f.work, "ls-remote", f.remote, branch), previousHead);
    assert.match(git(f.work, "show", "HEAD:site/data/dataset.json"), /"vintage":"second"/);
    assert.match(ghCalls(f), /pr merge 1234 --auto/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a main update after the first base fetch replays the generated dataset onto the new base", () => {
  const f = fixture();
  try {
    const branch = "refs/heads/data/first-class-refresh-20260906";
    git(f.work, "push", "origin", `HEAD:${branch}`);
    const previousHead = git(f.work, "ls-remote", f.remote, branch);
    const raceEnv = prepareMainAdvance(f, "site/data/dataset.json");

    const result = invoke(f, { GH_OPEN_PR: "1234", ...raceEnv });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Refresh publication regenerated the data commit onto main/);
    assert.notEqual(git(f.work, "ls-remote", f.remote, branch), previousHead);
    assert.match(git(f.work, "show", "HEAD:site/data/dataset.json"), /"vintage":"second"/);
    assert.match(ghCalls(f), /pr merge 1234 --auto/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a disjoint app update does not block a refresh", () => {
  const f = fixture();
  try {
    advanceMain(f, "worker/index.js");
    const result = invoke(f);
    assert.equal(result.status, 0, result.stderr);
    assert.match(ghCalls(f), /pr merge 4321 --auto/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("first run of the day pushes a new branch and opens a pull request", () => {
  const f = fixture();
  try {
    const result = invoke(f);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /does not exist on the remote yet/);
    const pushed = git(f.work, "ls-remote", f.remote, "refs/heads/data/first-class-refresh-20260906");
    assert.ok(pushed.length > 0, "branch should exist on the remote");
    assert.match(ghCalls(f), /pr create/);
    // The folio review check reads this line prefix from the description.
    assert.match(ghCalls(f), /\nFolio review: \S/);
    assert.match(ghCalls(f), /pr merge 4321 --auto --match-head-commit [0-9a-f]{40}/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a re-run on the same day replaces an existing branch instead of failing the lease", () => {
  const f = fixture();
  try {
    // An earlier run left the dated branch on the remote; its pull request was
    // closed, so nothing is open on that head.
    const first = invoke(f);
    assert.equal(first.status, 0, first.stderr);
    const firstSha = git(f.work, "ls-remote", f.remote, "refs/heads/data/first-class-refresh-20260906").split("\t")[0];

    // A second run starts from a fresh clone, which has no remote-tracking ref
    // for the dated branch — the condition that produced "stale info".
    const work2 = join(f.root, "work2");
    run("git", ["clone", f.remote, work2], f.root);
    git(work2, "config", "user.email", "refresh-test");
    git(work2, "config", "user.name", "Test");
    writeFileSync(join(work2, "site", "data", "dataset.json"), '{"vintage":"third"}\n');
    const second = run("bash", [scriptPath], work2, {
      PATH: `${f.binDir}:${process.env.PATH}`,
      PUSH_REMOTE: f.remote,
      BRANCH_DATE: "20260906",
      GH_TOKEN: "unused-in-test",
      REPOSITORY: "owner/name",
    });

    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /already exists on the remote/);
    const secondSha = git(work2, "ls-remote", f.remote, "refs/heads/data/first-class-refresh-20260906").split("\t")[0];
    assert.notEqual(secondSha, firstSha, "the branch should now hold the newer refresh");
    // A closed pull request on the branch does not block a new one.
    assert.match(ghCalls(f), /pr create[\s\S]*pr create/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("an open pull request on the branch is updated rather than duplicated", () => {
  const f = fixture();
  try {
    const result = invoke(f, { GH_OPEN_PR: "1234" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Updated existing pull request #1234/);
    assert.doesNotMatch(ghCalls(f), /pr create/);
    assert.match(ghCalls(f), /pr merge 1234 --auto --match-head-commit [0-9a-f]{40}/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a queued refresh closes every older open refresh as superseded", () => {
  const f = fixture();
  try {
    const result = invoke(f, { GH_OLDER_PRS: "111\n222\n4321\n" });
    assert.equal(result.status, 0, result.stderr);
    const calls = ghCalls(f);
    const queuedAt = calls.indexOf("pr merge 4321 --auto");
    const firstCloseAt = calls.indexOf("pr close 111");
    assert.ok(queuedAt >= 0, "the current refresh should be queued");
    assert.ok(firstCloseAt > queuedAt, "predecessors close only after the current head is queued");
    assert.match(calls, /pr close 111 --comment Superseded by #4321/);
    assert.match(calls, /pr close 222 --comment Superseded by #4321/);
    assert.doesNotMatch(calls, /pr close 4321/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a queue failure leaves predecessors open for the next bounded retry", () => {
  const f = fixture();
  try {
    const result = invoke(f, { GH_OLDER_PRS: "111\n", GH_MERGE_EXIT: "1" });
    assert.equal(result.status, 1);
    assert.match(ghCalls(f), /pr merge 4321 --auto/);
    assert.doesNotMatch(ghCalls(f), /pr close 111/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a rebuild-problem pull request leaves predecessors open without queueing", () => {
  const f = fixture();
  try {
    const result = invoke(f, {
      FIRST_CLASS_SKIP_QUEUE_WAIT: "1",
      GH_OLDER_PRS: "111\n",
    });

    assert.equal(result.status, 0, result.stderr);
    const calls = ghCalls(f);
    assert.match(calls, /pr create/);
    assert.doesNotMatch(calls, /pr checks|pr merge|pr close/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a red existing refresh is not re-armed and leaves predecessors open", () => {
  const f = fixture();
  try {
    const result = invoke(f, {
      GH_OPEN_PR: "1234",
      GH_OLDER_PRS: "111\n",
      GH_CHECK_BUCKETS: "fail",
      GH_CHECK_EXIT: "1",
    });
    assert.equal(result.status, 1);
    const calls = ghCalls(f);
    assert.match(calls, /pr checks 1234 --required/);
    assert.doesNotMatch(calls, /pr merge 1234/);
    assert.doesNotMatch(calls, /pr close 111/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a run that regenerated nothing exits without touching the remote", () => {
  const f = fixture();
  try {
    git(f.work, "checkout", "--", "site/data/dataset.json");
    const result = invoke(f);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /No dataset changes to publish/);
    assert.equal(git(f.work, "ls-remote", f.remote, "refs/heads/data/*"), "");
    assert.equal(ghCalls(f), "");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("the pull request is opened with the automation token, not the job's own token", () => {
  // GitHub does not start workflows for events created by a job's own
  // GITHUB_TOKEN, so a pull request opened that way carries no checks and the
  // merge queue cannot admit it. The publishing step must use the same
  // automation token the other scheduled refreshes use.
  const step = workflow.slice(workflow.indexOf("Open a pull request with the refreshed datasets"));
  assert.match(step, /GH_TOKEN: \$\{\{ secrets\.REFRESH_PR_TOKEN \}\}/);
  assert.doesNotMatch(step, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.doesNotMatch(step, /GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
});

test("an empty token stops the run before it pushes anything", () => {
  const f = fixture();
  try {
    // PUSH_REMOTE is the test's own override, so it is cleared here to exercise
    // the path a real run takes when the automation token is missing.
    const result = run("bash", [scriptPath], f.work, {
      PATH: `${f.binDir}:${process.env.PATH}`,
      PUSH_REMOTE: "",
      BRANCH_DATE: "20260906",
      GH_TOKEN: "",
      REPOSITORY: "owner/name",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /GH_TOKEN is empty/);
    assert.equal(git(f.work, "ls-remote", f.remote, "refs/heads/data/*"), "");
    assert.equal(ghCalls(f), "");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("the refresh workflow publishes through the tested script and keeps its lease", () => {
  assert.match(workflow, /run: bash tools\/open_first_class_refresh_pr\.sh/);
  const script = readFileSync(scriptPath, "utf8");
  assert.match(script, /--force-with-lease=/);
  assert.doesNotMatch(script, /git push[^\n]*--force(\s|"|$)/);
  assert.match(
    script,
    /FIRST_CLASS_SKIP_QUEUE_WAIT/,
    "open-PR script must honor skip-queue-wait when rebuild already failed",
  );
  // The schedule and the set of datasets the job refreshes are unchanged.
  assert.match(workflow, /cron: "40 6 \* \* \*"/);
  assert.match(workflow, /node tools\/first_class_refresh\.mjs "\$mode"/);
});

test("the refresh workflow commits an append-only run history and carries unmerged tips", () => {
  assert.match(workflow, /site\/data\/first_class_refresh_run_history\.json/);
  assert.match(workflow, /Capture any unmerged refresh run history/);
  assert.match(workflow, /--pending-receipt/);
  assert.match(workflow, /data\/first-class-refresh-\*/);
  assert.match(workflow, /FIRST_CLASS_REFRESH_STARTED_AT/);
  const script = readFileSync(scriptPath, "utf8");
  assert.match(script, /first_class_refresh_run_history\.json/);
});

test("open_first_class_refresh_pr preserves :(exclude) pathspecs and never commits R2-retired datasets", () => {
  const f = fixture();
  try {
    // Reconstruct an R2-retired dataset in the working tree alongside a normal
    // Git-committed dataset change. The :(exclude) pathspec emitted by
    // --exclude-r2-retired must survive the script's path filter so the
    // retired dataset is neither staged nor committed back into Git.
    writeFileSync(join(f.work, "site", "data", "shared_procurement_read_model.json"), '{"retired":"r2"}\n');
    const result = invoke(f);
    assert.equal(result.status, 0, result.stderr);
    const committedFiles = git(f.work, "show", "--name-only", "--pretty=format:", "HEAD").split("\n").filter(Boolean);
    assert.ok(committedFiles.includes("site/data/dataset.json"), "non-retired dataset change is committed");
    assert.ok(
      !committedFiles.includes("site/data/shared_procurement_read_model.json"),
      "R2-retired dataset must stay excluded from the Git refresh commit",
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("open_first_class_refresh_pr commits eligible files when an excluded path is also ignored", () => {
  const f = fixture();
  try {
    // The retired dataset above is excluded but not ignored. A rebuild also
    // leaves that path on disk under .gitignore. git add then exits 1 after
    // the eligible sibling is already in the index, and the publish stops.
    writeFileSync(
      join(f.work, ".gitignore"),
      [
        "site/data/shared_procurement_read_model.json",
        "site/data/shared_procurement_read_model/",
        "site/data/scratch_dir/",
        "",
      ].join("\n"),
    );
    writeFileSync(join(f.work, "site", "data", "shared_procurement_read_model.json"), '{"retired":"ignored"}\n');
    mkdirSync(join(f.work, "site", "data", "shared_procurement_read_model"), { recursive: true });
    writeFileSync(join(f.work, "site", "data", "shared_procurement_read_model", "shard.json"), '{"retired":"dir"}\n');
    mkdirSync(join(f.work, "site", "data", "scratch_dir"), { recursive: true });
    writeFileSync(join(f.work, "site", "data", "scratch_dir", "noise.json"), '{"no":1}\n');
    writeFileSync(join(f.work, "site", "data", "current.json"), '{"vintage":"new"}\n');
    writeFileSync(join(f.work, "site", "data", "my file.json"), '{"space":1}\n');
    writeFileSync(join(f.work, "notes.txt"), "unrelated\n");
    const result = invoke(f);
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    const committed = git(f.work, "-c", "core.quotePath=false", "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD")
      .split("\n")
      .filter(Boolean);
    assert.ok(committed.includes("site/data/dataset.json"), "tracked dataset modification is committed");
    assert.ok(committed.includes("site/data/current.json"), "new sibling is committed");
    assert.ok(committed.includes("site/data/my file.json"), "new path with a space is committed");
    for (const absent of [
      "site/data/shared_procurement_read_model.json",
      "site/data/shared_procurement_read_model/shard.json",
      "site/data/scratch_dir/noise.json",
      "notes.txt",
      ".gitignore",
    ]) {
      assert.ok(!committed.includes(absent), `${absent} must stay unstaged`);
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
