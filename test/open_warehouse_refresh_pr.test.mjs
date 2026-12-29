import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptPath = new URL("../tools/open_warehouse_refresh_pr.sh", import.meta.url).pathname;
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
// state a warehouse publisher leaves the checkout in right before it hands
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
    assert.deepEqual(receipt.merged_paths, ["site/data/dataset.json"]);
    assert.deepEqual(receipt.taken_whole_paths, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("publication keeps a main edit to another entry of a receipt the data commit also rewrote", () => {
  // A generated receipt can carry one entry the refresh changed and another a
  // merge to main changed meanwhile. Taking the data commit's bytes whole put
  // main's entry back to what it was before that merge.
  const root = mkdtempSync(join(tmpdir(), "refresh-publish-merge-"));
  try {
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    const upstream = join(root, "upstream");
    const receiptPath = join("artifacts", "receipt.json");
    const receipt = (oversight, organizations) => [
      "{",
      '  "tools": [',
      `    { "name": "get_procurement_oversight", "sha256": "${oversight}" },`,
      '    { "name": "get_meeting", "sha256": "unchanged" },',
      '    { "name": "list_boards", "sha256": "unchanged" },',
      '    { "name": "list_notices", "sha256": "unchanged" },',
      `    { "name": "browse_organizations", "sha256": "${organizations}" }`,
      "  ]",
      "}",
      "",
    ].join("\n");
    run("git", ["init", "--bare", "-b", "main", remote], root);
    run("git", ["clone", remote, work], root);
    git(work, "config", "user.email", "refresh-test");
    git(work, "config", "user.name", "Test");
    mkdirSync(join(work, "artifacts"), { recursive: true });
    writeFileSync(join(work, receiptPath), receipt("oversight-old", "organizations-old"));
    git(work, "add", "-A");
    git(work, "commit", "-m", "Seed");
    git(work, "push", "origin", "main");
    git(work, "checkout", "-b", "data/warehouse-refresh-20260906");
    writeFileSync(join(work, receiptPath), receipt("oversight-old", "organizations-new"));
    git(work, "commit", "-am", "Refresh warehouse-backed resident datasets");
    run("git", ["clone", remote, upstream], root);
    git(upstream, "config", "user.email", "upstream@example.test");
    git(upstream, "config", "user.name", "Upstream");
    writeFileSync(join(upstream, receiptPath), receipt("oversight-new", "organizations-old"));
    git(upstream, "commit", "-am", "Keep the oversight figures in step");
    git(upstream, "push", "origin", "main");

    const result = run("bash", [publishPath, "main"], work, { REFRESH_PUBLISH_MAX_ATTEMPTS: "2" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(git(work, "rev-parse", "HEAD^"), git(upstream, "rev-parse", "HEAD"));
    assert.equal(readFileSync(join(work, receiptPath), "utf8"), receipt("oversight-new", "organizations-new"));
    const published = JSON.parse(readFileSync(join(work, ".artifacts", "refresh-publish-receipt.json"), "utf8"));
    assert.deepEqual(published.merged_paths, [receiptPath]);
    assert.deepEqual(published.taken_whole_paths, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("publication merges a one-line generated JSON file by value and takes a conflicting text file whole", () => {
  // A digest written on one line carries the boundary vintage a merge to main
  // accepted and the rows the refresh rebuilt; a line merge sees one conflict.
  const root = mkdtempSync(join(tmpdir(), "refresh-publish-json-"));
  try {
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    const upstream = join(root, "upstream");
    const digestPath = join("site", "data", "digests.json");
    const notePath = join("site", "data", "note.txt");
    const digest = (vintage, builtAt, rows) => `${JSON.stringify({ boundary_vintage: vintage, built_at: builtAt, rows })}\n`;
    run("git", ["init", "--bare", "-b", "main", remote], root);
    run("git", ["clone", remote, work], root);
    git(work, "config", "user.email", "refresh-test");
    git(work, "config", "user.name", "Test");
    mkdirSync(join(work, "site", "data"), { recursive: true });
    writeFileSync(join(work, digestPath), digest("2026-11-02", "first", [1, 2]));
    writeFileSync(join(work, notePath), "first\n");
    git(work, "add", "-A");
    git(work, "commit", "-m", "Seed");
    git(work, "push", "origin", "main");
    git(work, "checkout", "-b", "data/warehouse-refresh-20260906");
    writeFileSync(join(work, digestPath), digest("2026-11-02", "night", [1, 3]));
    writeFileSync(join(work, notePath), "night\n");
    git(work, "commit", "-am", "Refresh warehouse-backed resident datasets");
    run("git", ["clone", remote, upstream], root);
    git(upstream, "config", "user.email", "upstream@example.test");
    git(upstream, "config", "user.name", "Upstream");
    writeFileSync(join(upstream, digestPath), digest("2026-12-28", "accepted", [1, 2]));
    writeFileSync(join(upstream, notePath), "main\n");
    git(upstream, "commit", "-am", "Accept the new district boundaries");
    git(upstream, "push", "origin", "main");

    const result = run("bash", [publishPath, "main"], work, { REFRESH_PUBLISH_MAX_ATTEMPTS: "2" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(work, digestPath), "utf8"), digest("2026-12-28", "night", [1, 3]));
    assert.equal(readFileSync(join(work, notePath), "utf8"), "night\n");
    const published = JSON.parse(readFileSync(join(work, ".artifacts", "refresh-publish-receipt.json"), "utf8"));
    assert.deepEqual(published.merged_paths, [digestPath]);
    assert.deepEqual(published.taken_whole_paths, [notePath]);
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

