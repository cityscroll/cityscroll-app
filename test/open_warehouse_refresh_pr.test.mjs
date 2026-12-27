import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptPath = new URL("../tools/open_warehouse_refresh_pr.sh", import.meta.url).pathname;
const runnerPath = new URL("../ops/first-class-refresh/run-warehouse-refresh.sh", import.meta.url).pathname;
const preflightPath = new URL("../ops/first-class-refresh/preflight.sh", import.meta.url).pathname;
const mergeabilityPath = new URL("../tools/check_refresh_mergeability.sh", import.meta.url).pathname;
const publishPath = new URL("../tools/publish_refresh_data_commit.sh", import.meta.url).pathname;
const stagePathsPath = new URL("../tools/stage_declared_refresh_paths.sh", import.meta.url).pathname;

const readFixtureReceipt = 'if [ "$1" = "-p" ]; then exec "$REAL_NODE" "$@"; fi';
const writeFixtureReceipt = [
  '  [ "$3" = "--receipt-out" ] && [ -n "$4" ] || exit 1',
  '  mkdir -p "$(dirname "$4")" || exit 1',
  "  printf '{\"status\":\"succeeded\"}\\n' > \"$4\" || exit 1",
];

const run = (cmd, args, cwd, env = {}) => {
  const result = spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...process.env, ...env } });
  return result;
};

const git = (cwd, ...args) => {
  const result = run("git", args, cwd);
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

// A pushed branch with a committed warehouse refresh, standing in for the
// state run-warehouse-refresh.sh leaves the checkout in right before it hands
// off to this script: HEAD on the dated branch, already pushed to the remote.
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "warehouse-refresh-pr-"));
  try {
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    const binDir = join(root, "bin");
    const ghLog = join(root, "gh-calls.log");
    const ghCreated = join(root, "gh-created");

    run("git", ["init", "--bare", "-b", "main", remote], root);
    run("git", ["clone", remote, work], root);
    git(work, "config", "user.email", "warehouse-refresh-test");
    git(work, "config", "user.name", "Test");
    mkdirSync(join(work, "site", "data"), { recursive: true });
    writeFileSync(join(work, "site", "data", "dataset.json"), '{"vintage":"first"}\n');
    git(work, "add", "-A");
    git(work, "commit", "-m", "Seed dataset");
    git(work, "push", "origin", "main");

    git(work, "checkout", "-b", "data/warehouse-refresh-20260906");
    writeFileSync(join(work, "site", "data", "dataset.json"), '{"vintage":"second"}\n');
    git(work, "add", "-A");
    git(work, "commit", "-m", "Refresh warehouse-backed resident datasets");
    git(work, "push", "origin", "HEAD");

    mkdirSync(binDir);
    const gh = join(binDir, "gh");
    writeFileSync(
      gh,
      [
        "#!/usr/bin/env bash",
        `printf '%s\\n' "$*" >> "${ghLog}"`,
        'if [ "$1" = "pr" ] && [ "$2" = "list" ] && [[ " $* " == *" --head "* ]]; then',
        `  if [ -n "\${GH_OPEN_PR:-}" ]; then printf "%s" "$GH_OPEN_PR"; elif [ -f "${ghCreated}" ]; then printf "%s" "\${GH_CREATED_PR:-4321}"; rm -f "${ghCreated}"; fi`,
        'elif [ "$1" = "pr" ] && [ "$2" = "create" ]; then',
        `  touch "${ghCreated}"`,
        'elif [ "$1" = "pr" ] && [ "$2" = "view" ] && [[ " $* " == *"headRefOid"* ]]; then',
        '  printf "%s\\tOPEN\\n" "$(git rev-parse HEAD)"',
        'elif [ "$1" = "pr" ] && [ "$2" = "view" ] && [[ " $* " == *"comments,reviews,commits"* ]]; then',
        '  pr="$3"',
        '  var="GH_TOUCHES_${pr}"',
        '  printf "%s" "${!var:-0}"',
        'elif [ "$1" = "pr" ] && [ "$2" = "checks" ]; then',
        '  if [ -n "${GH_ADVANCE_MAIN_FROM:-}" ]; then git -C "$GH_ADVANCE_MAIN_FROM" push origin main >&2 || exit 1; fi',
        '  printf "%s" "${GH_CHECK_BUCKETS:-pass}"',
        '  exit "${GH_CHECK_EXIT:-0}"',
        'elif [ "$1" = "pr" ] && [ "$2" = "merge" ]; then',
        '  exit "${GH_MERGE_EXIT:-0}"',
        'elif [ "$1" = "pr" ] && [ "$2" = "list" ] && [[ " $* " == *" --base "* ]]; then',
        '  if [[ " $* " == *" --arg "* ]]; then exit 2; fi',
        '  printf "feature/keep-open\\t99\\n"',
        '  while IFS= read -r pr; do [ -z "$pr" ] || printf "data/warehouse-refresh-20260905\\t%s\\n" "$pr"; done <<< "${GH_OLDER_PRS:-}"',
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
  run("bash", [scriptPath, "data/warehouse-refresh-20260906", "main", "data/warehouse-refresh-"], f.work, {
    PATH: `${f.binDir}:${process.env.PATH}`,
    ...env,
  });

const ghCalls = (f) => {
  try {
    return readFileSync(f.ghLog, "utf8");
  } catch {
    return "";
  }
};

test("a branch with no open pull request gets one opened and queued", () => {
  const f = fixture();
  try {
    const result = invoke(f);
    assert.equal(result.status, 0, result.stderr);
    assert.match(ghCalls(f), /pr create --head data\/warehouse-refresh-20260906 --base main/);
    // The folio review check reads the description for this exact line prefix, so
    // an empty `--fill` body would fail every refresh that touches a cited file.
    assert.match(ghCalls(f), /--title Refresh warehouse-backed resident datasets /);
    assert.match(ghCalls(f), /--body [\s\S]*\nFolio review: \S/);
    assert.match(ghCalls(f), /pr merge 4321 --auto --match-head-commit [0-9a-f]{40}/);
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

test("a queued refresh closes every untouched older open refresh as superseded", () => {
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
    assert.doesNotMatch(calls, /pr close 99/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a predecessor with a human comment or extra commit is left open", () => {
  const f = fixture();
  try {
    const result = invoke(f, { GH_OLDER_PRS: "111\n222\n4321\n", GH_TOUCHES_111: "2" });
    assert.equal(result.status, 0, result.stderr);
    const calls = ghCalls(f);
    assert.match(result.stdout, /Leaving pull request #111 open/);
    assert.doesNotMatch(calls, /pr close 111/);
    assert.match(calls, /pr close 222 --comment Superseded by #4321/);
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

test("a data conflict introduced during checks is regenerated and the new head is queued", () => {
  const f = fixture();
  try {
    const upstream = join(f.root, "upstream");
    git(f.root, "clone", f.remote, upstream);
    git(upstream, "config", "user.name", "Upstream");
    git(upstream, "config", "user.email", "upstream@example.test");
    writeFileSync(join(upstream, "site", "data", "dataset.json"), '{"vintage":"upstream"}\n');
    git(upstream, "add", "site/data/dataset.json");
    git(upstream, "commit", "-m", "Advance main during the refresh checks");

    const result = invoke(f, { GH_OLDER_PRS: "111\n", GH_ADVANCE_MAIN_FROM: upstream });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /regenerating onto the current base/);
    assert.match(result.stdout, /required checks must pass on that head before automatic merge/);
    assert.equal(git(f.work, "rev-parse", "HEAD^"), git(upstream, "rev-parse", "HEAD"));
    assert.match(git(f.work, "show", "HEAD:site/data/dataset.json"), /"vintage":"second"/);
    const calls = ghCalls(f);
    assert.match(calls, /pr checks 4321 --required/);
    assert.match(calls, /pr merge 4321 --auto --match-head-commit [0-9a-f]{40}/);
    const mergeAt = calls.indexOf("pr merge 4321 --auto");
    const realignAt = result.stdout.indexOf("regenerating onto the current base");
    assert.ok(realignAt >= 0 && mergeAt > 0, "automatic merge follows the regenerated head");
    assert.match(calls, /pr close 111/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("an open pull request is updated after the data commit is regenerated onto main", () => {
  const f = fixture();
  try {
    const upstream = join(f.root, "upstream");
    git(f.root, "clone", f.remote, upstream);
    git(upstream, "config", "user.name", "Upstream");
    git(upstream, "config", "user.email", "upstream@example.test");
    writeFileSync(join(upstream, "site", "data", "dataset.json"), '{"vintage":"upstream"}\n');
    git(upstream, "add", "site/data/dataset.json");
    git(upstream, "commit", "-m", "Advance main during the refresh checks");

    const result = invoke(f, { GH_OPEN_PR: "1234", GH_ADVANCE_MAIN_FROM: upstream });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Updated existing pull request #1234/);
    assert.doesNotMatch(ghCalls(f), /pr create/);
    assert.match(ghCalls(f), /pr merge 1234 --auto --match-head-commit [0-9a-f]{40}/);
    assert.match(git(f.work, "show", "HEAD:site/data/dataset.json"), /"vintage":"second"/);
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

test("the warehouse runner replays its data commit when main moves after the first base fetch", () => {
  const root = mkdtempSync(join(tmpdir(), "warehouse-refresh-runner-"));
  try {
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    const upstream = join(root, "upstream");
    const binDir = join(root, "bin");
    const warehouse = join(root, "warehouse");
    const marker = join(root, "base-fetch-seen");
    const openerCalled = join(root, "opener-called");
    const day = "20260906";
    const branch = `refs/heads/data/warehouse-refresh-${day}`;

    run("git", ["init", "--bare", "-b", "main", remote], root);
    run("git", ["clone", remote, work], root);
    git(work, "config", "user.email", "warehouse-refresh-test");
    git(work, "config", "user.name", "Test");
    mkdirSync(join(work, "ops", "first-class-refresh"), { recursive: true });
    mkdirSync(join(work, "tools"), { recursive: true });
    mkdirSync(join(work, "site", "data"), { recursive: true });
    writeFileSync(join(work, "site", "data", "dataset.json"), '{"vintage":"first"}\n');
    writeFileSync(join(work, "ops", "first-class-refresh", "run-warehouse-refresh.sh"), readFileSync(runnerPath));
    writeFileSync(join(work, "ops", "first-class-refresh", "preflight.sh"), readFileSync(preflightPath));
    writeFileSync(join(work, "tools", "check_refresh_mergeability.sh"), readFileSync(mergeabilityPath));
    writeFileSync(join(work, "tools", "publish_refresh_data_commit.sh"), readFileSync(publishPath));
    writeFileSync(join(work, "tools", "stage_declared_refresh_paths.sh"), readFileSync(stagePathsPath));
    writeFileSync(join(work, "tools", "install_worker_dependencies.sh"), "#!/usr/bin/env bash\nexit 0\n");
    writeFileSync(join(work, "tools", "with_local_a11y_python.sh"), '#!/usr/bin/env bash\n"$@"\n');
    writeFileSync(join(work, "tools", "open_warehouse_refresh_pr.sh"), `#!/usr/bin/env bash\n: > "${openerCalled}"\n`);
    for (const path of [
      join(work, "ops", "first-class-refresh", "run-warehouse-refresh.sh"),
      join(work, "tools", "check_refresh_mergeability.sh"),
      join(work, "tools", "publish_refresh_data_commit.sh"),
      join(work, "tools", "stage_declared_refresh_paths.sh"),
      join(work, "tools", "install_worker_dependencies.sh"),
      join(work, "tools", "with_local_a11y_python.sh"),
      join(work, "tools", "open_warehouse_refresh_pr.sh"),
    ]) chmodSync(path, 0o755);
    git(work, "add", "-A");
    git(work, "commit", "-m", "Seed refresh runner");
    git(work, "push", "origin", "main");

    git(work, "checkout", "-b", `data/warehouse-refresh-${day}`);
    writeFileSync(join(work, "site", "data", "dataset.json"), '{"vintage":"previous"}\n');
    git(work, "add", "site/data/dataset.json");
    git(work, "commit", "-m", "Previous warehouse refresh");
    git(work, "push", "origin", "HEAD");
    const previousHead = git(work, "ls-remote", remote, branch);
    git(work, "checkout", "main");

    git(root, "clone", remote, upstream);
    git(upstream, "config", "user.name", "Upstream");
    git(upstream, "config", "user.email", "upstream@example.test");
    writeFileSync(join(upstream, "site", "data", "dataset.json"), '{"vintage":"upstream"}\n');
    git(upstream, "add", "site/data/dataset.json");
    git(upstream, "commit", "-m", "Advance main at the warehouse publication boundary");

    mkdirSync(binDir);
    const realGit = run("sh", ["-c", "command -v git"], root).stdout.trim();
    writeFileSync(join(binDir, "date"), "#!/usr/bin/env bash\nprintf '20260906\\n'\n");
    writeFileSync(
      join(binDir, "git"),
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
    writeFileSync(
      join(binDir, "node"),
      [
        "#!/usr/bin/env bash",
        readFixtureReceipt,
        'if [ "$2" = "--warehouse-refresh-receipt" ]; then',
        '  if [ "$REJECT_TREE" = 1 ]; then exit 1; fi',
        '  if [ -n "$WAREHOUSE_REFRESH_PROOF" ]; then echo verified > "$WAREHOUSE_REFRESH_PROOF"; fi',
        '  exit 0',
        'fi',
        'if [[ " $* " == *" --published-paths "* ]]; then printf "site/data/dataset.json\\n"; exit 0; fi',
        'if [ "$2" = "--run-due" ]; then',
        ...writeFixtureReceipt,
        "  printf '{\"vintage\":\"second\"}\\n' > site/data/dataset.json",
        "fi",
        "exit 0",
      ].join("\n") + "\n",
    );
    chmodSync(join(binDir, "date"), 0o755);
    chmodSync(join(binDir, "git"), 0o755);
    chmodSync(join(binDir, "node"), 0o755);
    mkdirSync(join(warehouse, "duckdb"), { recursive: true });
    writeFileSync(join(warehouse, "duckdb", "cityscroll.duckdb"), "fixture");

    const result = run("bash", [join(work, "ops", "first-class-refresh", "run-warehouse-refresh.sh"), "--in-worktree"], work, {
      PATH: `${binDir}:${process.env.PATH}`,
      REAL_GIT: realGit,
      REAL_NODE: process.execPath,
      ADVANCE_MARKER: marker,
      ADVANCE_MAIN_FROM: upstream,
      CITYSCROLL_REPO: work,
      CITYSCROLL_WAREHOUSE_ROOT: warehouse,
    });

    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stdout, /Refresh publication regenerated the data commit onto main/);
    const remoteHead = git(work, "ls-remote", remote, branch).split("\t")[0];
    assert.notEqual(remoteHead, previousHead.split("\t")[0]);
    assert.equal(git(work, "rev-parse", "HEAD^"), git(upstream, "rev-parse", "HEAD"));
    assert.match(readFileSync(join(work, "site", "data", "dataset.json"), "utf8"), /"vintage":"second"/);
    assert.equal(git(work, "ls-remote", remote, "refs/heads/main").split("\t")[0], git(upstream, "rev-parse", "HEAD"));
    assert.equal(run("test", ["-e", openerCalled], root).status, 0);
    const receipt = JSON.parse(readFileSync(join(work, ".artifacts", "refresh-publish-receipt.json"), "utf8"));
    assert.equal(receipt.outcome, "regenerated_onto_base");
    assert.equal(receipt.schema, "cityscroll.refresh_publish_receipt.v1");
    assert.ok(receipt.attempts >= 1 && receipt.attempts <= receipt.max_attempts);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("publication keeps regenerated data bytes and a main-only edit", () => {
  const root = mkdtempSync(join(tmpdir(), "refresh-publish-"));
  try {
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    const upstream = join(root, "upstream");
    run("git", ["init", "--bare", "-b", "main", remote], root);
    run("git", ["clone", remote, work], root);
    git(work, "config", "user.email", "refresh-test");
    git(work, "config", "user.name", "Test");
    mkdirSync(join(work, "site", "data"), { recursive: true });
    writeFileSync(join(work, "site", "data", "dataset.json"), '{"vintage":"first"}\n');
    writeFileSync(join(work, "notes.txt"), "keep\n");
    git(work, "add", "-A");
    git(work, "commit", "-m", "Seed");
    git(work, "push", "origin", "main");
    git(work, "checkout", "-b", "data/warehouse-refresh-20260906");
    writeFileSync(join(work, "site", "data", "dataset.json"), '{"vintage":"second"}\n');
    git(work, "commit", "-am", "Refresh warehouse-backed resident datasets");
    run("git", ["clone", remote, upstream], root);
    git(upstream, "config", "user.email", "upstream@example.test");
    git(upstream, "config", "user.name", "Upstream");
    writeFileSync(join(upstream, "site", "data", "dataset.json"), '{"vintage":"upstream"}\n');
    writeFileSync(join(upstream, "notes.txt"), "from-main\n");
    git(upstream, "commit", "-am", "Advance main");
    git(upstream, "push", "origin", "main");

    const result = run("bash", [publishPath, "main"], work, { REFRESH_PUBLISH_MAX_ATTEMPTS: "2" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /regenerated the data commit onto main/);
    assert.equal(git(work, "rev-parse", "HEAD^"), git(upstream, "rev-parse", "HEAD"));
    assert.match(readFileSync(join(work, "site", "data", "dataset.json"), "utf8"), /"vintage":"second"/);
    assert.equal(readFileSync(join(work, "notes.txt"), "utf8"), "from-main\n");
    const receipt = JSON.parse(readFileSync(join(work, ".artifacts", "refresh-publish-receipt.json"), "utf8"));
    assert.equal(receipt.outcome, "regenerated_onto_base");
    assert.deepEqual(receipt.overlay_paths, ["site/data/dataset.json"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("publication refuses when the base keeps moving past the attempt bound", () => {
  const root = mkdtempSync(join(tmpdir(), "refresh-publish-refuse-"));
  try {
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    const upstream = join(root, "upstream");
    const binDir = join(root, "bin");
    run("git", ["init", "--bare", "-b", "main", remote], root);
    run("git", ["clone", remote, work], root);
    git(work, "config", "user.email", "refresh-test");
    git(work, "config", "user.name", "Test");
    mkdirSync(join(work, "site", "data"), { recursive: true });
    writeFileSync(join(work, "site", "data", "dataset.json"), '{"vintage":"first"}\n');
    git(work, "add", "-A");
    git(work, "commit", "-m", "Seed");
    git(work, "push", "origin", "main");
    git(work, "checkout", "-b", "data/warehouse-refresh-20260906");
    writeFileSync(join(work, "site", "data", "dataset.json"), '{"vintage":"second"}\n');
    git(work, "commit", "-am", "Refresh warehouse-backed resident datasets");
    run("git", ["clone", remote, upstream], root);
    git(upstream, "config", "user.email", "upstream@example.test");
    git(upstream, "config", "user.name", "Upstream");
    writeFileSync(join(upstream, "site", "data", "dataset.json"), '{"vintage":"upstream-0"}\n');
    git(upstream, "commit", "-am", "Advance main");
    git(upstream, "push", "origin", "main");

    mkdirSync(binDir);
    const realGit = run("sh", ["-c", "command -v git"], root).stdout.trim();
    writeFileSync(join(binDir, "git"), `#!/usr/bin/env bash
"$REAL_GIT" "$@"
status=$?
if [ "$status" -eq 0 ] && [ "$1" = "fetch" ] && [ "\${*: -1}" = "refs/heads/main" ]; then
  n=$(cat "$MOVE_COUNT" 2>/dev/null || echo 0)
  n=$((n + 1))
  echo "$n" > "$MOVE_COUNT"
  "$REAL_GIT" -C "$ADVANCE_MAIN_FROM" commit --allow-empty -m "move $n" >/dev/null
  "$REAL_GIT" -C "$ADVANCE_MAIN_FROM" push origin main >&2 || exit 1
fi
exit "$status"
`);
    chmodSync(join(binDir, "git"), 0o755);
    const result = run("bash", [publishPath, "main"], work, {
      PATH: `${binDir}:${process.env.PATH}`,
      REAL_GIT: realGit,
      ADVANCE_MAIN_FROM: upstream,
      MOVE_COUNT: join(root, "moves"),
      REFRESH_PUBLISH_MAX_ATTEMPTS: "2",
    });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /could not land on main/);
    const receipt = JSON.parse(readFileSync(join(work, ".artifacts", "refresh-publish-receipt.json"), "utf8"));
    assert.equal(receipt.outcome, "refused");
    assert.equal(receipt.attempts, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("warehouse inputs permit a sealed procurement rebuild and only eligible files are committed", () => {
  runWarehouseCensusFailure({});
});

test("the warehouse reports a census failure separately from a failed promotion", () => {
  runWarehouseCensusFailure({ promotionExit: 7 });
});

test("the warehouse reports staging only when procurement activation is off", () => {
  runWarehouseCensusFailure({ activation: 0 });
});

test("a catalog error prevents a census-only failure claim", () => {
  runWarehouseCensusFailure({ catalogExit: 8 });
});

test("a later data branch failure prevents a census-only failure claim", () => {
  runWarehouseCensusFailure({ openerExit: 9 });
});

test("failed warehouse verification cannot publish to either destination", () => {
  runWarehouseCensusFailure({ rejectTree: true });
});

function runWarehouseCensusFailure({ rejectTree = false, activation = 1, promotionExit = 0, catalogExit = 0, openerExit = 0 }) {
  const root = mkdtempSync(join(tmpdir(), "warehouse-refresh-ignored-"));
  try {
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    const binDir = join(root, "bin");
    const warehouse = join(root, "warehouse");
    const openerCalled = join(root, "opener-called");
    const day = "20260906";

    run("git", ["init", "--bare", "-b", "main", remote], root);
    run("git", ["clone", remote, work], root);
    git(work, "config", "user.email", "warehouse-refresh-test");
    git(work, "config", "user.name", "Test");
    mkdirSync(join(work, "ops", "first-class-refresh"), { recursive: true });
    mkdirSync(join(work, "tools"), { recursive: true });
    mkdirSync(join(work, "site", "data"), { recursive: true });
    writeFileSync(
      join(work, ".gitignore"),
      "site/data/retired.json\nsite/data/retired_dir/\nsite/data/scratch_dir/\n",
    );
    writeFileSync(join(work, "site", "data", "dataset.json"), '{"vintage":"first"}\n');
    writeFileSync(join(work, "site", "data", "old.json"), '{"vintage":"gone"}\n');
    writeFileSync(join(work, "ops", "first-class-refresh", "run-warehouse-refresh.sh"), readFileSync(runnerPath));
    writeFileSync(join(work, "ops", "first-class-refresh", "preflight.sh"), readFileSync(preflightPath));
    writeFileSync(join(work, "tools", "publish_refresh_data_commit.sh"), readFileSync(publishPath));
    writeFileSync(join(work, "tools", "stage_declared_refresh_paths.sh"), readFileSync(stagePathsPath));
    writeFileSync(join(work, "tools", "hydrate_r2_inputs.mjs"), "// captured by the fixture node below");
    writeFileSync(join(work, "tools", "install_worker_dependencies.sh"), "#!/usr/bin/env bash\nexit 0\n");
    writeFileSync(join(work, "tools", "with_local_a11y_python.sh"), "#!/usr/bin/env bash\n\"$@\"\n");
    writeFileSync(join(work, "tools", "open_warehouse_refresh_pr.sh"), `#!/usr/bin/env bash\n: > "${openerCalled}"\nexit "$OPENER_EXIT"\n`);
    for (const path of [
      join(work, "tools", "install_worker_dependencies.sh"),
      join(work, "tools", "with_local_a11y_python.sh"),
      join(work, "tools", "open_warehouse_refresh_pr.sh"),
    ]) chmodSync(path, 0o755);
    git(work, "add", "-A");
    git(work, "commit", "-m", "Seed refresh runner");
    git(work, "push", "origin", "main");
    git(work, "push", "origin", `HEAD:data/warehouse-refresh-${day}`);

    mkdirSync(binDir);
    writeFileSync(join(binDir, "date"), "#!/usr/bin/env bash\nprintf '20260906\\n'\n");
    writeFileSync(
      join(binDir, "node"),
      [
        "#!/usr/bin/env bash",
        readFixtureReceipt,
        'if [ "$2" = "--warehouse-refresh-receipt" ]; then',
        '  if [ "$REJECT_TREE" = 1 ]; then exit 1; fi',
        '  if [ -n "$WAREHOUSE_REFRESH_PROOF" ]; then echo verified > "$WAREHOUSE_REFRESH_PROOF"; fi',
        '  exit 0',
        'fi',
        'if [ "$1" = "-e" ]; then exec "$REAL_NODE" "$@"; fi',
        'if [ "$1" = "tools/release_group_switches.mjs" ]; then printf "stage=1 activate=%s\\n" "$ACTIVATE"; exit 0; fi',
        'if [ "$1" = "tools/publish_data_release.mjs" ]; then',
        '  case " $* " in',
        '    *" --stage-group "*)',
        '      printf "stage\\n" >> "$PUBLISH_STEPS"',
        '      printf "%s\\n" "$STAGE_RECEIPT_JSON" > "${*: -1}"',
        '      ;;',
        '    *" --promote-group "*)',
        '      [[ " $* " == *" --group-id 20260906T000000Z-aaaaaaaaaaaa "* ]] || exit 2',
        '      printf "promote\\n" >> "$PUBLISH_STEPS"',
        '      exit "$PROMOTION_EXIT" ;;',
        '    *)',
        '      if [ "$ACTIVATE" = 1 ] && [ "$PROMOTION_EXIT" = 0 ]; then',
        '        [[ " $* " == *" --skip-group-members "* ]] || exit 2',
        '      else',
        '        [[ " $* " != *" --skip-group-members "* ]] || exit 2',
        '      fi',
        '      printf "publish\\n" >> "$PUBLISH_STEPS"',
        '      exit "$CATALOG_EXIT" ;;',
        '  esac',
        '  exit 0',
        'fi',
        'if [[ "$1" == */rebuild-institution-census.mjs ]]; then',
        '  [ "$2" = "--stage-receipt" ] && [ -s "$3" ] || exit 2',
        '  printf "census\\n" >> "$PUBLISH_STEPS"',
        '  printf "DOE census acceptance step pending review. Reason: unexplained fixture contract\\n" >&2',
        '  exit 1',
        'fi',
        'if [ "$1" = "tools/hydrate_r2_inputs.mjs" ]; then',
        '  shift',
        '  printf "%s\\n" "$@" > "$HYDRATION_ARGS"',
        '  mkdir -p .artifacts',
        '  touch .artifacts/procurement-release-input-receipt.json',
        '  exit 0',
        'fi',
        'if [[ " $* " == *" --published-paths "* ]]; then',
        "  printf 'site\\n:(exclude)site/data/retired.json\\n:(exclude)site/data/retired_dir\\n'",
        "  exit 0",
        "fi",
        'if [ "$2" = "--run-due" ]; then',
        '  [ -s "$HYDRATION_ARGS" ] || exit 1',
        '  [ ! -e .artifacts/procurement-release-input-receipt.json ] || exit 1',
        ...writeFixtureReceipt,
        "  printf '{\"vintage\":\"second\"}\\n' > site/data/dataset.json",
        "  printf '{\"new\":1}\\n' > \"site/data/new file.json\"",
        "  printf '{\"retired\":1}\\n' > site/data/retired.json",
        "  mkdir -p site/data/retired_dir site/data/scratch_dir",
        "  printf '{\"shard\":1}\\n' > site/data/retired_dir/shard.json",
        "  printf '{\"noise\":1}\\n' > site/data/scratch_dir/noise.json",
        "  rm -f site/data/old.json",
        "  printf 'unrelated\\n' > notes.txt",
        "fi",
        "exit 0",
      ].join("\n") + "\n",
    );
    chmodSync(join(binDir, "date"), 0o755);
    chmodSync(join(binDir, "node"), 0o755);
    mkdirSync(join(warehouse, "duckdb"), { recursive: true });
    writeFileSync(join(warehouse, "duckdb", "cityscroll.duckdb"), "fixture");

    const groupId = "20260906T000000Z-aaaaaaaaaaaa";
    const result = run("bash", [join(work, "ops", "first-class-refresh", "run-warehouse-refresh.sh"), "--in-worktree"], work, {
      PATH: `${binDir}:${process.env.PATH}`,
      REAL_NODE: process.execPath,
      HYDRATION_ARGS: join(root, "hydration-args"),
      PUBLISH_STEPS: join(root, "publish-steps"),
      STAGE_RECEIPT_JSON: JSON.stringify({ group_id: groupId }),
      REJECT_TREE: rejectTree ? "1" : "0",
      ACTIVATE: String(activation),
      PROMOTION_EXIT: String(promotionExit),
      CATALOG_EXIT: String(catalogExit),
      OPENER_EXIT: String(openerExit),
      CITYSCROLL_R2_PUBLISH_BUCKET: "fixture-bucket",
      CITYSCROLL_R2_PUBLISH_CHANNEL: "production",
      CITYSCROLL_SKIP_R2_HYDRATE: "0",
      CITYSCROLL_REPO: work,
      CITYSCROLL_WAREHOUSE_ROOT: warehouse,
    });
    assert.equal(result.status, openerExit || promotionExit || catalogExit || 1, `${result.stderr}\n${result.stdout}`);
    if (rejectTree) {
      assert.equal(existsSync(join(root, "publish-steps")), false, "no staging or activation");
      assert.equal(existsSync(openerCalled), false, "no data PR");
      assert.equal(git(work, "rev-parse", "origin/main"), git(work, "rev-parse", "origin/data/warehouse-refresh-" + day));
      assert.match(result.stderr, /No verified warehouse tree/);
      return;
    }
    assert.match(result.stderr, /unexplained fixture contract/);
    const summaries = result.stderr.split("\n").filter((text) => text.startsWith("DOE census acceptance step failed"));
    assert.equal(summaries.length, 1, result.stderr);
    const [line] = summaries;
    assert.ok(line.includes(`release group ${groupId}`), result.stderr);
    if (promotionExit || catalogExit || openerExit) {
      assert.doesNotMatch(result.stderr, /\bpublished\b|census review only/i);
      if (promotionExit) assert.match(line, /activation failed \(exit 7\)/);
      if (catalogExit) assert.match(result.stderr, /R2 data-plane publication exited 8/);
      if (openerExit) assert.match(line, /data branch also failed/);
    } else {
      assert.match(line, /non-zero exit reflects census review only/i);
      if (activation) assert.match(line, /Procurement data was staged, activated and published/);
      else {
        assert.match(line, /Procurement data was staged, not activated/);
        assert.doesNotMatch(result.stderr, /\bpublished\b/i);
      }
    }
    assert.equal(readFileSync(join(root, "publish-steps"), "utf8"),
      activation ? "stage\npromote\npublish\ncensus\n" : "stage\npublish\ncensus\n");
    if (!activation || promotionExit || catalogExit || openerExit) return;
    const args = readFileSync(join(root, "hydration-args"), "utf8").trim().split("\n");
    assert.ok(args.includes("--disposable-tree"));
    const producers = run(process.execPath, [fileURLToPath(new URL("./helpers/warehouse_procurement.mjs", import.meta.url)), ...args], work);
    assert.equal(producers.status, 0, producers.stderr);
    const committed = git(work, "-c", "core.quotePath=false", "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD")
      .split("\n")
      .filter(Boolean);
    assert.ok(committed.includes("site/data/dataset.json"));
    assert.ok(committed.includes("site/data/new file.json"));
    assert.ok(committed.includes("site/data/old.json"), "tracked removal is committed");
    for (const absent of [
      "site/data/retired.json",
      "site/data/retired_dir/shard.json",
      "site/data/scratch_dir/noise.json",
      "notes.txt",
    ]) {
      assert.ok(!committed.includes(absent), `${absent} must stay unstaged`);
    }
    assert.equal(run("test", ["-e", openerCalled], root).status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("the daily tail commits only scoped complete outputs and retains the replaced dated run", () => {
  const f = fixture();
  try {
    git(f.work, "checkout", "main");
    const daily = fileURLToPath(new URL("../ops/dagster/warehouse-data-pr.sh", import.meta.url));
    const put = (path, text) => {
      const parts = path.split("/");
      const file = join(f.work, ...parts);
      mkdirSync(join(f.work, ...parts.slice(0, -1)), { recursive: true });
      writeFileSync(file, text);
    };
    const history = "site/data/warehouse_refresh_run_history.json";
    const hostedHistory = "site/data/first_class_refresh_run_history.json";
    const artifacts = [
      ["upcoming-council-meetings", "site/data/upcoming_council_meetings.json"],
      ["official-roll-call-session", "site/data/person_votes_lookup.json"],
      ["procurement-codes-naics-2022", "site/data/procurement_codes/naics-2022.json"],
      ["procurement-codes-nyc-commodity-directory", "site/data/procurement_codes/nyc-commodity-status.json"],
      ["city-record-pin-chain", "site/data/city_record_pin_chain_warehouse_lookup.json"],
      ["agency-procurement-history", "site/data/agency_procurement_history.json"],
      ["staffing-exams", "site/data/staffing_exams.json"],
      ["rules-domain", "site/data/rules_domain_observations.json"],
      ["bsa-calendar", "site/data/bsa_calendar.json"],
      ["contracts-open", "site/data/money_default_open.json"],
      ["contracts-resident-snapshot", "site/data/money_resident_snapshot.json"],
      ["meetings-domain", "site/data/meetings_domain_observations.json"],
      ["staffing-hires", "site/data/staffing_default_hires.json"],
      ["community-board-people", "site/data/community_board_people.json"],
      ["community-board-committees", "site/data/non_council_outcome_sources/community_board_committees.json"],
    ];
    const pinWorker = "worker/src/data/city_record_pin_chain_warehouse_lookup.json";
    put("site/data/source_contracts.json", JSON.stringify({
      first_class_artifacts: artifacts.map(([id, public_artifact_path]) => ({ id, public_artifact_path })),
    }));
    for (const path of [...artifacts.map(([, path]) => path), pinWorker, hostedHistory]) put(path, '{"vintage":"same"}');
    for (const [name, path] of Object.entries({
      "open_warehouse_refresh_pr.sh": scriptPath,
      "publish_refresh_data_commit.sh": publishPath,
      "queue_automation_pr_after_checks.sh": new URL("../tools/queue_automation_pr_after_checks.sh", import.meta.url),
      "first_class_refresh_run_receipt.mjs": new URL("../tools/first_class_refresh_run_receipt.mjs", import.meta.url),
    })) put(`tools/${name}`, readFileSync(path, "utf8"));
    put("ops/first-class-refresh/rebuild-committed-read-models.mjs", `
      import { readFileSync, writeFileSync } from "node:fs";
      export function readRegistry() { return { rebuild_sequence: [] }; }
      if (process.env.WAREHOUSE_REFRESH_PROOF) {
        writeFileSync(process.env.FIXTURE_REBUILD_PATH, process.env.PATH);
        writeFileSync(process.env.FIXTURE_REBUILD_AGENCY, readFileSync("site/data/agency_procurement_history.json", "utf8"));
        writeFileSync(process.env.WAREHOUSE_REFRESH_PROOF, "verified\\n");
      }
    `);
    put("tools/check_refresh_mergeability.sh", "exit 0\n");
    put("tools/check_unmerged_refresh_pr.mjs", "");
    put("tools/check_retired_refresh_paths.mjs", "");
    for (const file of ["warehouse/receipts/proof/checkbook_contracts_population_latest.json",
      "site/data/procurement_evidence_capabilities.json", "site/data/source_health_observations.json"]) put(file, "{}");
    put("tools/hydrate_r2_inputs.mjs", `
      if (!process.argv.includes("--disposable-tree")) process.exit(1);
      console.log("hydrated for Git verification");
    `);
    const sbsPin = "ops/first-class-refresh/org-entity-geo-release-pin.json";
    put(sbsPin, '{"release":"previous"}');
    put("tools/hydrate_org_entity_geo_release.mjs", `
      import { writeFileSync } from "node:fs";
      if (!process.argv.includes("--advance-served-sbs-pin") || !process.argv.includes("--disposable-tree")) process.exit(2);
      if (process.env.FIXTURE_VINTAGE === "second") {
        writeFileSync(${JSON.stringify(sbsPin)}, '{"release":"current"}');
      }
    `);
    put("warehouse/scripts/checkbook_contracts.mjs", `
      if (process.argv.includes("--check")) console.error("graph mismatch on pinned input");
      process.exit(1);
    `);
    put("tools/build_procurement_evidence.mjs", "");
    put("package-lock.json", '{"lockfileVersion":3,"vintage":"one"}');
    const npmLog = join(f.root, "npm-calls.log");
    writeFileSync(join(f.binDir, "npm"), [
      "#!/usr/bin/env bash",
      'printf "%s %s\\n" "$PWD" "$*" >> "$FIXTURE_NPM_LOG"',
      '[ -z "${FIXTURE_NPM_FAIL:-}" ] || exit 1',
      "mkdir -p node_modules",
    ].join("\n") + "\n");
    chmodSync(join(f.binDir, "npm"), 0o755);
    const installs = (tree) => (existsSync(npmLog) ? readFileSync(npmLog, "utf8") : "")
      .split("\n").filter((line) => line.endsWith(`/${tree} ci --ignore-scripts --no-audit --no-fund`)).length;
    put("tools/first_class_refresh.mjs", `
      import { readFileSync, writeFileSync } from "node:fs";
      const { first_class_artifacts } = JSON.parse(readFileSync("site/data/source_contracts.json"));
      const args = process.argv.slice(2);
      const selected = args[args.indexOf("--datasets") + 1].split(",");
      const due = process.env.FIXTURE_VINTAGE
        ? first_class_artifacts.filter(({ id }) => ["city-record-pin-chain", "agency-procurement-history"].includes(id))
        : [];
      if (args.includes("--list-due")) {
        if (selected.length !== 15 || first_class_artifacts.some(({ id }) => !selected.includes(id))) process.exit(2);
        console.log(JSON.stringify({ due, due_count: due.length }));
      } else {
        if (selected.includes("staffing-exams")
          ? selected.length !== 1
          : selected.includes("agency-procurement-history") ? selected.length !== 1 : selected.length !== 3) process.exit(2);
        const commands = due.filter(({ id }) => selected.includes(id)).map(({ id, public_artifact_path }) => {
          writeFileSync(public_artifact_path, JSON.stringify({ vintage: process.env.FIXTURE_VINTAGE }));
          return {
            kind: "owning-builder", status: id === "city-record-pin-chain" || process.env.FIXTURE_VINTAGE === "second" ? "succeeded" : "failed",
            artifact_paths: [public_artifact_path],
          };
        });
        if (selected.includes("city-record-pin-chain")) {
          writeFileSync(${JSON.stringify(pinWorker)}, JSON.stringify({ vintage: process.env.FIXTURE_VINTAGE }));
        }
        writeFileSync(${JSON.stringify(hostedHistory)}, "incidental write");
        writeFileSync(process.env.FIXTURE_ACQUISITION_PATH, process.env.PATH);
        writeFileSync(args[args.indexOf("--receipt-out") + 1], JSON.stringify({ status: "partial", commands }));
      }
    `);
    git(f.work, "add", ".");
    git(f.work, "commit", "-m", "Seed scoped refresh fixtures");
    git(f.work, "push", "origin", "main");

    const branch = "data/warehouse-refresh-20260907";
    const warehouse = join(f.root, "retained-warehouse");
    mkdirSync(join(warehouse, "duckdb"), { recursive: true });
    writeFileSync(join(warehouse, "duckdb", "cityscroll.duckdb"), "");
    // The orchestrator names a checked directory whose python3 can open the
    // capture browser. Only the rebuild and its verification start from it.
    const hostPath = `${f.binDir}:${process.env.PATH}`;
    const browserPython = join(f.root, "browser-python", "bin");
    const rebuildPath = join(f.root, "rebuild-path.txt");
    const acquisitionPath = join(f.root, "acquisition-path.txt");
    const rebuildAgency = join(f.root, "rebuild-agency.json");
    const invokeDaily = (vintage, env = {}, tree = "daily") => delivery(f, [daily, "20260907", join(f.root, tree)], {
      PATH: hostPath,
      CITYSCROLL_REPO: f.work,
      CITYSCROLL_WAREHOUSE_ROOT: warehouse,
      CITYSCROLL_NODE_BIN: process.execPath,
      CITYSCROLL_REBUILD_PYTHON_BIN: browserPython,
      FIXTURE_REBUILD_PATH: rebuildPath,
      FIXTURE_ACQUISITION_PATH: acquisitionPath,
      FIXTURE_REBUILD_AGENCY: rebuildAgency,
      FIXTURE_NPM_LOG: npmLog,
      GH_TOKEN: "fixture-credential",
      GH_OLDER_PRS: "14",
      FIXTURE_VINTAGE: vintage,
      ...env,
    });

    const noChange = invokeDaily("");
    assert.equal(noChange.status, 0, noChange.stderr);
    // The delivery tree installs the root lockfile's packages for itself.
    assert.equal(installs("daily"), 1);
    assert.equal(git(f.work, "ls-remote", "origin", branch), "");
    assert.equal(ghCalls(f), "");
    const unchanged = invokeDaily("same");
    assert.equal(unchanged.status, 1, unchanged.stderr);
    assert.match(unchanged.stdout, /No warehouse-backed dataset changes/);
    assert.equal(git(f.work, "ls-remote", "origin", branch), "");
    assert.equal(ghCalls(f), "");

    const first = invokeDaily("first");
    assert.equal(first.status, 1, first.stderr);
    assert.match(first.stderr, /incomplete for agency-procurement-history/);
    // The step that runs this tail reports its last error line: say that a
    // pull request was opened, so a partial night is not read as a missed one.
    assert.match(first.stderr.trim().split("\n").at(-1), /pull request was opened with at least one dataset left on its prior generation/);
    assert.equal(readFileSync(rebuildPath, "utf8"), `${browserPython}:${hostPath}`);
    assert.equal(readFileSync(acquisitionPath, "utf8"), hostPath);
    const dataCommit = `origin/${branch}`;
    assert.deepEqual(git(f.work, "diff", "--name-only", "origin/main", dataCommit).split("\n"), [
      artifacts[4][1], history, pinWorker,
    ]);
    const firstReceipt = JSON.parse(git(f.work, "show", `${dataCommit}:${history}`));
    assert.equal(firstReceipt.run.trigger, "schedule");
    assert.equal(firstReceipt.total, 15);
    assert.equal(firstReceipt.published_count, 1);
    assert.match(ghCalls(f), /pr create --head data\/warehouse-refresh-20260907 --base main/);
    assert.doesNotMatch(ghCalls(f), /pr close|Co-authored-by|Generated with/i);

    const second = invokeDaily("second");
    assert.equal(second.status, 1, second.stderr);
    assert.match(second.stdout, /hydrated for Git verification/);
    assert.match(second.stderr, /graph mismatch on pinned input/);
    assert.equal(git(f.work, "show", `${dataCommit}:${artifacts[5][1]}`), '{"vintage":"same"}');
    const secondReceipt = JSON.parse(git(f.work, "show", `${dataCommit}:${history}`));
    assert.equal(secondReceipt.published_count, 1);
    assert.deepEqual(secondReceipt.prior_runs.map(({ run_id }) => run_id), [firstReceipt.run.run_id]);
    assert.equal(JSON.parse(git(f.work, "show", `${dataCommit}:${pinWorker}`)).vintage, "second");
    assert.equal(JSON.parse(git(f.work, "show", `${dataCommit}:${sbsPin}`)).release, "current");
    // A refused agency generation is put back before the rebuild's test
    // families read the tree, and an unchanged lockfile is not reinstalled.
    assert.equal(readFileSync(rebuildAgency, "utf8"), '{"vintage":"same"}');
    assert.equal(installs("daily"), 1);

    // The delivery has its own repository. One made beside a checkout with a
    // truncated history is complete, because the publication gate asks whether
    // retained commits are on the base, and the checkout is left as it was.
    const truncated = join(f.root, "truncated");
    assert.equal(run("git", ["clone", "--quiet", "--depth", "1", pathToFileURL(f.remote).href, truncated], f.root).status, 0);
    assert.equal(git(truncated, "rev-parse", "--is-shallow-repository"), "true");
    const completed = invokeDaily("", { CITYSCROLL_REPO: truncated }, "daily-truncated");
    assert.equal(completed.status, 0, completed.stderr);
    assert.equal(git(join(f.root, "daily-truncated"), "rev-parse", "--is-shallow-repository"), "false");
    assert.equal(git(truncated, "rev-parse", "--is-shallow-repository"), "true");

    // A moved lockfile is installed again, and a failed install stops the
    // refresh before any acquisition starts.
    put("package-lock.json", '{"lockfileVersion":3,"vintage":"two"}');
    git(f.work, "add", "package-lock.json");
    git(f.work, "commit", "-m", "Move the root lockfile");
    git(f.work, "push", "origin", "main");
    rmSync(acquisitionPath, { force: true });
    const uninstalled = invokeDaily("second", { FIXTURE_NPM_FAIL: "1" });
    assert.equal(uninstalled.status, 1, uninstalled.stderr);
    assert.match(uninstalled.stderr, /root packages could not be installed from the lockfile/);
    assert.equal(installs("daily"), 2);
    assert.equal(existsSync(acquisitionPath), false);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a partial warehouse refresh stages generated source-health dependents and refuses a failed generator", () => {
  const f = fixture();
  try {
    git(f.work, "checkout", "main");
    const daily = fileURLToPath(new URL("../ops/dagster/warehouse-data-pr.sh", import.meta.url));
    const put = (path, text) => {
      const parts = path.split("/");
      const file = join(f.work, ...parts);
      mkdirSync(join(f.work, ...parts.slice(0, -1)), { recursive: true });
      writeFileSync(file, text);
    };
    const observations = "site/data/source_health_observations.json";
    const vintage = "site/data/source_vintage_observations.json";
    const projection = "site/data/source_health_public.json";
    const page = "site/data-health/index.html";
    const history = "site/data/warehouse_refresh_run_history.json";
    const pin = "site/data/city_record_pin_chain_warehouse_lookup.json";
    const agency = "site/data/agency_procurement_history.json";
    const artifacts = [
      ["upcoming-council-meetings", "site/data/upcoming_council_meetings.json"],
      ["official-roll-call-session", "site/data/person_votes_lookup.json"],
      ["procurement-codes-naics-2022", "site/data/procurement_codes/naics-2022.json"],
      ["procurement-codes-nyc-commodity-directory", "site/data/procurement_codes/nyc-commodity-status.json"],
      ["city-record-pin-chain", pin],
      ["agency-procurement-history", agency],
      ["staffing-exams", "site/data/staffing_exams.json"],
      ["rules-domain", "site/data/rules_domain_observations.json"],
      ["bsa-calendar", "site/data/bsa_calendar.json"],
      ["contracts-open", "site/data/money_default_open.json"],
      ["contracts-resident-snapshot", "site/data/money_resident_snapshot.json"],
      ["meetings-domain", "site/data/meetings_domain_observations.json"],
      ["staffing-hires", "site/data/staffing_default_hires.json"],
      ["community-board-people", "site/data/community_board_people.json"],
      ["community-board-committees", "site/data/non_council_outcome_sources/community_board_committees.json"],
    ];
    put("site/data/source_contracts.json", JSON.stringify({
      first_class_artifacts: artifacts.map(([id, public_artifact_path]) => ({ id, public_artifact_path })),
    }));
    for (const path of [
      observations, vintage, projection, page,
      "warehouse/receipts/proof/checkbook_contracts_population_latest.json",
      "site/data/procurement_evidence_capabilities.json",
      ...artifacts.map(([, path]) => path),
      "site/data/staffing_exams.json",
    ]) {
      put(path, "stale-dependent\n");
    }
    put("tools/hydrate_r2_inputs.mjs", "");
    put("ops/first-class-refresh/org-entity-geo-release-pin.json", '{"release":"current"}');
    put("tools/hydrate_org_entity_geo_release.mjs", `
      if (!process.argv.includes("--advance-served-sbs-pin") || !process.argv.includes("--disposable-tree")) process.exit(2);
    `);
    put("tools/build_shared_procurement_read_model.mjs", "");
    // The agency cohort is accepted only after the pinned-release checks. This
    // fixture's partial gap is in source health, so those checks stay healthy.
    put("warehouse/scripts/checkbook_contracts.mjs", "process.exit(0);\n");
    put("tools/build_procurement_evidence.mjs", "process.exit(0);\n");
    const generator = (output, kind) => `
      import { readFileSync, writeFileSync } from "node:fs";
      if (process.env.FIXTURE_GENERATOR_FAIL === ${JSON.stringify(kind)} && !process.argv.includes("--check")) process.exit(1);
      const observations = readFileSync(${JSON.stringify(observations)}, "utf8");
      const body = JSON.stringify({ generated_from: "observations", kind: ${JSON.stringify(kind)}, partial: observations.includes("partial-gap") }) + "\\n";
      if (process.argv.includes("--check")) process.exit(readFileSync(${JSON.stringify(output)}, "utf8") === body ? 0 : 1);
      writeFileSync(${JSON.stringify(output)}, body);
    `;
    put("tools/build_source_vintage_observations.mjs", generator(vintage, "vintage"));
    put("tools/build_source_health_public_projection.mjs", generator(projection, "public"));
    put("tools/build_data_health_page.mjs", generator(page, "page"));
    for (const [name, path] of Object.entries({
      "open_warehouse_refresh_pr.sh": scriptPath,
      "publish_refresh_data_commit.sh": publishPath,
      "queue_automation_pr_after_checks.sh": new URL("../tools/queue_automation_pr_after_checks.sh", import.meta.url),
      "first_class_refresh_run_receipt.mjs": new URL("../tools/first_class_refresh_run_receipt.mjs", import.meta.url),
    })) put(`tools/${name}`, readFileSync(path, "utf8"));
    put("ops/first-class-refresh/rebuild-committed-read-models.mjs", `
      import { writeFileSync } from "node:fs";
      export function readRegistry() { return { rebuild_sequence: [] }; }
      if (process.env.WAREHOUSE_REFRESH_PROOF) writeFileSync(process.env.WAREHOUSE_REFRESH_PROOF, "verified\\n");
    `);
    put("tools/check_refresh_mergeability.sh", "exit 0\n");
    put("tools/check_unmerged_refresh_pr.mjs", "");
    put("tools/check_retired_refresh_paths.mjs", "");
    put("tools/first_class_refresh.mjs", `
      import { readFileSync, writeFileSync } from "node:fs";
      const { first_class_artifacts } = JSON.parse(readFileSync("site/data/source_contracts.json"));
      const args = process.argv.slice(2);
      const selected = args[args.indexOf("--datasets") + 1].split(",");
      const due = first_class_artifacts.filter(({ id }) => ["upcoming-council-meetings", "city-record-pin-chain", "agency-procurement-history"].includes(id));
      if (args.includes("--list-due")) {
        console.log(JSON.stringify({ due, due_count: due.length }));
      } else {
        const commands = due.filter(({ id }) => selected.includes(id)).map(({ id, public_artifact_path }) => {
          if (id === "agency-procurement-history") {
            writeFileSync(${JSON.stringify(observations)}, JSON.stringify({ marker: "partial-gap" }));
            writeFileSync(public_artifact_path, JSON.stringify({ vintage: "refreshed" }));
          }
          return {
            kind: "owning-builder",
            status: id === "agency-procurement-history" ? "succeeded" : "failed",
            artifact_paths: [public_artifact_path],
          };
        });
        writeFileSync(args[args.indexOf("--receipt-out") + 1], JSON.stringify({ status: "partial", commands }));
      }
    `);
    git(f.work, "add", ".");
    git(f.work, "commit", "-m", "Seed partial health fixtures");
    git(f.work, "push", "origin", "main");
    const warehouse = join(f.root, "retained-warehouse");
    mkdirSync(join(warehouse, "duckdb"), { recursive: true });
    writeFileSync(join(warehouse, "duckdb", "cityscroll.duckdb"), "");
    const branch = "data/warehouse-refresh-20261215";
    const invoke = (env) => delivery(f, [daily, "20261215", join(f.root, "daily")], {
      PATH: `${f.binDir}:${process.env.PATH}`,
      CITYSCROLL_REPO: f.work,
      CITYSCROLL_WAREHOUSE_ROOT: warehouse,
      CITYSCROLL_NODE_BIN: process.execPath,
      GH_TOKEN: "fixture-credential",
      ...env,
    });

    const refused = invoke({ FIXTURE_GENERATOR_FAIL: "vintage" });
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /Source health dependents failed validation/);
    assert.match(refused.stderr, /incomplete for city-record-pin-chain/);
    assert.match(refused.stderr, /incomplete for upcoming-council-meetings/);
    assert.equal(git(f.work, "ls-remote", "origin", branch), "");
    assert.equal(ghCalls(f), "");

    const published = invoke({});
    assert.equal(published.status, 1, published.stderr);
    assert.match(published.stderr, /incomplete for city-record-pin-chain/);
    const committed = git(f.work, "diff", "--name-only", "origin/main", `origin/${branch}`).split("\n");
    for (const path of [observations, vintage, projection, page, agency, history]) {
      assert.ok(committed.includes(path), path);
    }
    assert.ok(!committed.includes(pin));
    assert.ok(!committed.includes("site/data/upcoming_council_meetings.json"));
    const generated = JSON.parse(git(f.work, "show", `origin/${branch}:${projection}`));
    assert.equal(generated.generated_from, "observations");
    assert.equal(generated.partial, true);
    assert.equal(`${published.stdout}\n${published.stderr}`.includes("fixture-legistar-token"), false);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

// Run the nightly delivery, then bring what it pushed into the checkout the
// assertions read. The delivery pushes from a repository of its own.
function delivery(f, args, env) {
  const result = run("bash", args, f.work, env);
  run("git", ["fetch", "--quiet", "origin"], f.work);
  return result;
}

// The nightly delivery in stages. One dataset is due and its acquisition
// writes the vintage the run names. The checks stand in for the pull
// request's test families: they pass only when a file on the base branch
// expects the vintage the night acquired, so a night can fail them and be
// continued after the base is fixed.
function stagedNight(expected) {
  const f = fixture();
  try {
    git(f.work, "checkout", "main");
    const put = (path, text) => {
      const parts = path.split("/");
      mkdirSync(join(f.work, ...parts.slice(0, -1)), { recursive: true });
      writeFileSync(join(f.work, ...parts), text);
    };
    const pin = "site/data/city_record_pin_chain_warehouse_lookup.json";
    const pinWorker = "worker/src/data/city_record_pin_chain_warehouse_lookup.json";
    const sbsPin = "ops/first-class-refresh/org-entity-geo-release-pin.json";
    const expectation = "checks/expected_vintage.txt";
    // Another rail's input, and the read model both rails rebuild from it and
    // from the night's lookup. Its generator is stated here, not in the script.
    const hosted = "site/data/hosted_input.json";
    const derived = "site/data/derived_from_both.json";
    const artifacts = [
      ["upcoming-council-meetings", "site/data/upcoming_council_meetings.json"],
      ["official-roll-call-session", "site/data/person_votes_lookup.json"],
      ["procurement-codes-naics-2022", "site/data/procurement_codes/naics-2022.json"],
      ["procurement-codes-nyc-commodity-directory", "site/data/procurement_codes/nyc-commodity-status.json"],
      ["city-record-pin-chain", pin],
      ["agency-procurement-history", "site/data/agency_procurement_history.json"],
      ["staffing-exams", "site/data/staffing_exams.json"],
      ["rules-domain", "site/data/rules_domain_observations.json"],
      ["bsa-calendar", "site/data/bsa_calendar.json"],
      ["contracts-open", "site/data/money_default_open.json"],
      ["contracts-resident-snapshot", "site/data/money_resident_snapshot.json"],
      ["meetings-domain", "site/data/meetings_domain_observations.json"],
      ["staffing-hires", "site/data/staffing_default_hires.json"],
      ["community-board-people", "site/data/community_board_people.json"],
      ["community-board-committees", "site/data/non_council_outcome_sources/community_board_committees.json"],
    ];
    put("site/data/source_contracts.json", JSON.stringify({
      first_class_artifacts: artifacts.map(([id, public_artifact_path]) => ({ id, public_artifact_path })),
    }));
    for (const path of [...artifacts.map(([, path]) => path), pinWorker]) put(path, '{"vintage":"stale"}');
    put(sbsPin, '{"release":"current"}');
    put(hosted, '{"hosted":"first"}');
    put(derived, "stale and first\n");
    put(".gitignore", readFileSync(new URL("../.gitignore", import.meta.url), "utf8"));
    put("worker/node_modules/toolchain/package.json", "{}");
    put(expectation, `${expected}\n`);
    for (const [name, path] of Object.entries({
      "open_warehouse_refresh_pr.sh": scriptPath,
      "publish_refresh_data_commit.sh": publishPath,
      "queue_automation_pr_after_checks.sh": new URL("../tools/queue_automation_pr_after_checks.sh", import.meta.url),
      "first_class_refresh_run_receipt.mjs": new URL("../tools/first_class_refresh_run_receipt.mjs", import.meta.url),
      "stage_declared_refresh_paths.sh": stagePathsPath,
    })) put(`tools/${name}`, readFileSync(path, "utf8"));
    put("ops/first-class-refresh/rebuild-committed-read-models.mjs", `
      import { execFileSync, spawnSync } from "node:child_process";
      import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
      export function readRegistry() { return { rebuild_sequence: [] }; }
      if (process.argv.includes("--published-paths")) console.log("site\\nworker");
      if (process.env.WAREHOUSE_REFRESH_PROOF) {
        appendFileSync(process.env.FIXTURE_CALLS, "checks\\n");
        // The real checks run this repository's tests, and some of those start
        // the nightly script themselves, expecting a whole night.
        if (process.env.WAREHOUSE_DATA_PR_STAGE !== undefined) {
          console.error("the checks were started with the stage " + process.env.WAREHOUSE_DATA_PR_STAGE);
          process.exit(1);
        }
        // Another tool on the host at work in the prepared checkout, and the
        // gate that asks whether a retained commit is on the base branch.
        if (process.env.FIXTURE_DURING_CHECKS) {
          execFileSync("bash", ["-c", process.env.FIXTURE_DURING_CHECKS], { cwd: process.env.CITYSCROLL_REPO });
        }
        const retained = process.env.FIXTURE_RETAINED_COMMIT;
        if (retained && spawnSync("git", ["merge-base", "--is-ancestor", retained, "HEAD"]).status !== 0) {
          console.error("unreachable retained revision " + retained);
          process.exit(1);
        }
        const expected = readFileSync(${JSON.stringify(expectation)}, "utf8").trim();
        const { vintage } = JSON.parse(readFileSync(${JSON.stringify(pin)}, "utf8"));
        if (vintage !== expected) {
          console.error("the checks expect " + expected + " and the night acquired " + vintage);
          process.exit(1);
        }
        const { hosted } = JSON.parse(readFileSync(${JSON.stringify(hosted)}, "utf8"));
        writeFileSync(${JSON.stringify(derived)}, vintage + " and " + hosted + "\\n");
        writeFileSync(process.env.WAREHOUSE_REFRESH_PROOF, "verified\\n");
      }
    `);
    put("tools/first_class_refresh.mjs", `
      import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
      const { first_class_artifacts } = JSON.parse(readFileSync("site/data/source_contracts.json"));
      const args = process.argv.slice(2);
      const selected = args[args.indexOf("--datasets") + 1].split(",");
      const due = first_class_artifacts.filter(({ id }) => id === "city-record-pin-chain");
      if (args.includes("--list-due")) {
        console.log(JSON.stringify({ due, due_count: due.length }));
      } else {
        appendFileSync(process.env.FIXTURE_CALLS, "acquire " + selected.join(",") + "\\n");
        const commands = due.filter(({ id }) => selected.includes(id)).map(({ public_artifact_path }) => {
          writeFileSync(public_artifact_path, JSON.stringify({ vintage: process.env.FIXTURE_VINTAGE }));
          writeFileSync(${JSON.stringify(pinWorker)}, JSON.stringify({ vintage: process.env.FIXTURE_VINTAGE }));
          // Rewritten by the acquisition too, and left for the rebuild to stage.
          writeFileSync(${JSON.stringify(derived)}, process.env.FIXTURE_VINTAGE + " before the rebuild\\n");
          return { kind: "owning-builder", status: "succeeded", artifact_paths: [public_artifact_path] };
        });
        writeFileSync(args[args.indexOf("--receipt-out") + 1], JSON.stringify({ status: "succeeded", commands }));
      }
    `);
    put("tools/check_refresh_mergeability.sh", "exit 0\n");
    for (const tool of ["check_unmerged_refresh_pr.mjs", "check_retired_refresh_paths.mjs", "hydrate_r2_inputs.mjs",
      "hydrate_org_entity_geo_release.mjs", "build_procurement_evidence.mjs"]) put(`tools/${tool}`, "");
    put("warehouse/scripts/checkbook_contracts.mjs", "");
    git(f.work, "add", ".");
    git(f.work, "commit", "-m", "Seed a staged night");
    git(f.work, "push", "origin", "main");

    const warehouse = join(f.root, "retained-warehouse");
    mkdirSync(join(warehouse, "duckdb"), { recursive: true });
    writeFileSync(join(warehouse, "duckdb", "cityscroll.duckdb"), "");
    const calls = join(f.root, "stage-calls.log");
    const daily = fileURLToPath(new URL("../ops/dagster/warehouse-data-pr.sh", import.meta.url));
    const start = (stage, { date = "20260907", tree = "night", vintage = "fresh", env = {} } = {}) =>
      delivery(f, [daily, date, join(f.root, tree)], {
        PATH: `${f.binDir}:${process.env.PATH}`,
        CITYSCROLL_REPO: f.work,
        CITYSCROLL_WAREHOUSE_ROOT: warehouse,
        CITYSCROLL_NODE_BIN: process.execPath,
        GH_TOKEN: "fixture-credential",
        FIXTURE_VINTAGE: vintage,
        FIXTURE_CALLS: calls,
        WAREHOUSE_DATA_PR_STAGE: stage,
        ...env,
      });
    const called = (kind) => (existsSync(calls) ? readFileSync(calls, "utf8") : "")
      .split("\n").filter((line) => line.split(" ")[0] === kind).length;
    const landOnBase = (files, message) => {
      for (const [path, text] of Object.entries(files)) {
        put(path, text);
        git(f.work, "add", path);
      }
      git(f.work, "commit", "-m", message);
      git(f.work, "push", "origin", "main");
      return git(f.work, "rev-parse", "HEAD");
    };
    return { f, start, called, landOnBase, pin, pinWorker, sbsPin, hosted, derived, expectation, tree: join(f.root, "night") };
  } catch (error) {
    rmSync(f.root, { recursive: true, force: true });
    throw error;
  }
}

const stagedBranch = "data/warehouse-refresh-20260907";
const stagedHistory = "site/data/warehouse_refresh_run_history.json";

test("a night that fails its checks is continued from its acquisition once the base is fixed", () => {
  const night = stagedNight("stale");
  const { f, start, called } = night;
  try {
    const acquired = start("acquire");
    assert.equal(acquired.status, 0, acquired.stderr);
    assert.match(acquired.stdout, /night of 20260907 is acquired/);
    const acquisitions = called("acquire");
    assert.ok(acquisitions > 0);
    assert.equal(called("checks"), 0);

    // Nothing is delivered before the checks have passed, or after they fail.
    const early = start("deliver");
    assert.equal(early.status, 1);
    assert.match(early.stderr, /has not been verified/);
    const refused = start("verify");
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /the checks expect stale and the night acquired fresh/);
    assert.match(refused.stderr, /did not verify; refusing to publish this refresh/);
    assert.match(start("deliver").stderr, /has not been verified/);
    assert.equal(git(f.work, "ls-remote", "origin", stagedBranch), "");
    assert.equal(ghCalls(f), "");

    // The fix lands on the base. The night is carried onto it and checked
    // there, and its publishers are not asked a second time.
    const fixed = night.landOnBase({ [night.expectation]: "fresh\n" }, "Expect the refreshed vintage");
    const verified = start("verify");
    assert.equal(verified.status, 0, verified.stderr);
    assert.match(verified.stdout, /Continuing the night acquired on [0-9a-f]{9} on main at [0-9a-f]{9}/);
    assert.equal(git(night.tree, "rev-parse", "HEAD"), fixed);
    assert.equal(called("checks"), 2);

    const delivered = start("deliver");
    assert.equal(delivered.status, 0, delivered.stderr);
    assert.equal(called("acquire"), acquisitions);
    assert.equal(called("checks"), 2);
    const dataCommit = `origin/${stagedBranch}`;
    assert.equal(git(f.work, "rev-parse", `${dataCommit}^`), fixed);
    // The linked toolchain in the night's tree is not part of the night.
    assert.ok(existsSync(join(night.tree, "worker", "node_modules", "toolchain")));
    assert.deepEqual(git(f.work, "diff", "--name-only", fixed, dataCommit).split("\n"), [
      night.pin, night.derived, stagedHistory, night.pinWorker,
    ]);
    assert.equal(JSON.parse(git(f.work, "show", `${dataCommit}:${night.pin}`)).vintage, "fresh");
    assert.match(ghCalls(f), /pr create --head data\/warehouse-refresh-20260907 --base main/);

    // The three stages deliver what the single process delivers.
    const single = start("all", { date: "20260908", tree: "single" });
    assert.equal(single.status, 0, single.stderr);
    const singleCommit = "origin/data/warehouse-refresh-20260908";
    assert.deepEqual(
      git(f.work, "diff", "--name-only", fixed, singleCommit).split("\n"),
      git(f.work, "diff", "--name-only", fixed, dataCommit).split("\n"),
    );
    for (const path of [night.pin, night.pinWorker]) {
      assert.equal(git(f.work, "rev-parse", `${singleCommit}:${path}`), git(f.work, "rev-parse", `${dataCommit}:${path}`), path);
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a push that is refused is repeated from the night's commit", () => {
  const night = stagedNight("fresh");
  const { f, start, called } = night;
  try {
    assert.equal(start("acquire").status, 0);
    assert.equal(start("verify").status, 0);

    // Delivery is of the tree the checks passed on, and of nothing else.
    writeFileSync(join(night.tree, night.sbsPin), '{"release":"unverified"}');
    git(night.tree, "add", night.sbsPin);
    const changed = start("deliver");
    assert.equal(changed.status, 1);
    assert.match(changed.stderr, /worktree changed after the night of 20260907 was verified/);
    git(night.tree, "reset", "-q", "HEAD", "--", night.sbsPin);
    git(night.tree, "checkout", "--", night.sbsPin);

    // The push is refused, as the privacy scan or the forge can refuse it.
    const block = join(f.root, "push-refused");
    const hook = join(f.work, ".git", "hooks", "pre-push");
    mkdirSync(join(f.work, ".git", "hooks"), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\nif [ -f "${block}" ]; then echo "push refused by the scan" >&2; exit 1; fi\n`);
    chmodSync(hook, 0o755);
    writeFileSync(block, "");
    const refused = start("deliver");
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /push refused by the scan/);
    assert.equal(git(f.work, "ls-remote", "origin", stagedBranch), "");
    assert.equal(ghCalls(f), "");
    const committed = git(night.tree, "rev-parse", "HEAD");
    assert.equal(git(night.tree, "rev-parse", "HEAD^"), git(f.work, "rev-parse", "origin/main"));

    // Checks that passed are not asked again, and a committed night is not
    // rebuilt under the commit that is waiting to be pushed.
    const again = start("verify");
    assert.equal(again.status, 1);
    assert.match(again.stderr, /already committed/);

    rmSync(block);
    const delivered = start("deliver");
    assert.equal(delivered.status, 0, delivered.stderr);
    // The same commit: the run history was written once.
    assert.equal(git(f.work, "rev-parse", `origin/${stagedBranch}`), committed);
    assert.deepEqual(JSON.parse(git(f.work, "show", `${committed}:${stagedHistory}`)).prior_runs, []);
    assert.equal(ghCalls(f).split("\n").filter((line) => line.startsWith("pr create ")).length, 1);
    assert.equal(called("checks"), 1);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("another tool truncating the prepared checkout's history does not reach a night in progress", () => {
  const night = stagedNight("fresh");
  const { f, start } = night;
  try {
    const retained = git(f.work, "rev-list", "--max-parents=0", "origin/main");
    // A worktree made from the prepared checkout, as earlier versions made it.
    git(f.work, "worktree", "add", "--quiet", "--detach", night.tree, "origin/main");
    const acquired = start("acquire");
    assert.equal(acquired.status, 0, acquired.stderr);

    const verified = start("verify", { env: {
      FIXTURE_RETAINED_COMMIT: retained,
      FIXTURE_DURING_CHECKS: `git fetch --quiet --depth=1 '${pathToFileURL(f.remote).href}' main`,
    } });
    assert.equal(git(f.work, "rev-parse", "--is-shallow-repository"), "true");
    assert.equal(verified.status, 0, verified.stderr);
    assert.equal(git(night.tree, "rev-parse", "--is-shallow-repository"), "false");
    assert.equal(git(f.work, "worktree", "list", "--porcelain").match(/^worktree /gm).length, 1);

    // The run history keeps the configured author.
    assert.equal(start("deliver").status, 0);
    assert.equal(git(night.tree, "log", "-1", "--format=%an <%ae>"), "Test <warehouse-refresh-test>");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a stage started alone refuses a night it cannot continue", () => {
  const night = stagedNight("fresh");
  const { f, start } = night;
  try {
    assert.equal(start("rebuild").status, 2);
    const nothing = start("verify");
    assert.equal(nothing.status, 1);
    assert.match(nothing.stderr, /No acquisition is recorded/);

    assert.equal(start("acquire").status, 0);
    const other = start("verify", { date: "20260908" });
    assert.equal(other.status, 1);
    assert.match(other.stderr, /holds the night of 20260907, not 20260908/);

    // Kept work is never yesterday's.
    const record = join(night.tree, ".artifacts", "warehouse-data-pr-night", "started_at");
    // test-clock: allow-real-clock the script under test compares this record with the machine's own clock
    writeFileSync(record, `${new Date(Date.now() - 13 * 3600 * 1000).toISOString()}\n`);
    const old = start("verify");
    assert.equal(old.status, 1);
    assert.match(old.stderr, /more than 12 hours ago/);
    assert.equal(git(f.work, "ls-remote", "origin", stagedBranch), "");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

// The base branch moves during most acquisitions, which take over an hour.
test("a night whose base moved a release pin is checked where it was acquired and delivered onto the base", () => {
  const night = stagedNight("fresh");
  const { f, start, called } = night;
  try {
    assert.equal(start("acquire").status, 0);
    const acquiredOn = git(night.tree, "rev-parse", "HEAD");
    const base = night.landOnBase({ [night.sbsPin]: '{"release":"next"}' }, "Advance a release pin");

    const verified = start("verify");
    assert.equal(verified.status, 0, verified.stderr);
    assert.match(verified.stdout, /moved a release pin after this night was acquired\. Checking the night on [0-9a-f]{9}/);
    assert.equal(git(night.tree, "rev-parse", "HEAD"), acquiredOn);

    const delivered = start("deliver");
    assert.equal(delivered.status, 0, delivered.stderr);
    const dataCommit = `origin/${stagedBranch}`;
    assert.equal(git(f.work, "rev-parse", `${dataCommit}^`), base);
    // The night's own files are the night's; everything else is the base's.
    for (const path of [night.pin, night.pinWorker]) {
      assert.equal(JSON.parse(git(f.work, "show", `${dataCommit}:${path}`)).vintage, "fresh", path);
    }
    assert.equal(git(f.work, "show", `${dataCommit}:${night.sbsPin}`), git(f.work, "show", `${base}:${night.sbsPin}`));
    assert.equal(called("checks"), 1);
    assert.match(ghCalls(f), /pr create --head data\/warehouse-refresh-20260907 --base main/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

// Another refresh that merges meanwhile changes its own inputs and the read
// models both rebuild. Delivering the night's copy of those would undo the
// other refresh's half of them, and fail the pull request's freshness checks.
test("a night whose base changed the same files is rebuilt on the base from both", () => {
  const night = stagedNight("fresh");
  const { f, start, called } = night;
  try {
    assert.equal(start("acquire").status, 0);
    const base = night.landOnBase({
      [night.pin]: '{"vintage":"hosted"}',
      [night.hosted]: '{"hosted":"second"}',
      [night.derived]: "hosted and second\n",
    }, "Refresh the same read models on another rail");

    const verified = start("verify");
    assert.equal(verified.status, 0, verified.stderr);
    assert.match(verified.stdout, /on main at [0-9a-f]{9}, which also changed 2 of its files/);
    assert.equal(git(night.tree, "rev-parse", "HEAD"), base);
    assert.equal(called("checks"), 1);

    const delivered = start("deliver");
    assert.equal(delivered.status, 0, delivered.stderr);
    const dataCommit = `origin/${stagedBranch}`;
    assert.equal(git(f.work, "rev-parse", `${dataCommit}^`), base);
    for (const path of [night.pin, night.pinWorker]) {
      assert.equal(JSON.parse(git(f.work, "show", `${dataCommit}:${path}`)).vintage, "fresh", path);
    }
    assert.equal(JSON.parse(git(f.work, "show", `${dataCommit}:${night.hosted}`)).hosted, "second");
    assert.equal(git(f.work, "show", `${dataCommit}:${night.derived}`), "fresh and second");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("the stage that delivers a night names what an earlier stage left behind", () => {
  const night = stagedNight("fresh");
  const { f, start } = night;
  try {
    // The served release cannot be verified while the night is acquired.
    night.landOnBase({ "tools/hydrate_org_entity_geo_release.mjs": "process.exit(1);\n" }, "Refuse the served release");
    const named = "The served SBS release could not be verified. Retaining the prior pin.";
    const acquired = start("acquire");
    assert.equal(acquired.status, 0, acquired.stderr);
    assert.equal(start("verify").status, 0);

    const delivered = start("deliver");
    assert.equal(delivered.status, 1);
    const said = delivered.stderr.trimEnd().split("\n");
    assert.match(said.at(-1), /left on its prior generation; the lines above name it/);
    assert.equal(said.at(-2), named);
    assert.match(ghCalls(f), /pr create --head data\/warehouse-refresh-20260907 --base main/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
