import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const scriptPath = new URL("../tools/stage_declared_refresh_paths.sh", import.meta.url).pathname;

function initRepo() {
  const root = mkdtempSync(join(tmpdir(), "stage-refresh-paths-"));
  const git = (...args) => {
    const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout;
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@invalid");
  git("config", "user.name", "Test");
  return {
    root,
    git,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function stage(root, specs, env = {}) {
  return spawnSync("bash", [scriptPath, ...specs], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function stagedEntries(root) {
  const result = spawnSync(
    "git",
    ["-C", root, "-c", "core.quotePath=false", "diff", "--cached", "--name-status"],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const entries = {};
  for (const line of result.stdout.split("\n").filter(Boolean)) {
    const tab = line.indexOf("\t");
    assert.ok(tab > 0, line);
    entries[line.slice(tab + 1)] = line.slice(0, tab);
  }
  return entries;
}

test("declared refresh staging keeps ignored and excluded paths out and stages the rest literally", () => {
  const repo = initRepo();
  try {
    mkdirSync(join(repo.root, "site/data/my dir"), { recursive: true });
    mkdirSync(join(repo.root, "site/data/retired_dir"), { recursive: true });
    writeFileSync(join(repo.root, "site/data/keep.json"), "1\n");
    writeFileSync(join(repo.root, "site/data/remove.json"), "1\n");
    writeFileSync(join(repo.root, "site/data/my dir/remove me.json"), "1\n");
    writeFileSync(join(repo.root, "site/data/retired.json"), "1\n");
    writeFileSync(join(repo.root, "site/data/retired_dir/shard.json"), "1\n");
    writeFileSync(join(repo.root, "site/data/ignored_tracked.json"), "1\n");
    writeFileSync(join(repo.root, "notes-seed.txt"), "1\n");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "seed");

    writeFileSync(
      join(repo.root, ".gitignore"),
      "site/data/retired_ignored.json\nsite/data/scratch_dir/\nsite/data/ignored_tracked.json\n",
    );
    writeFileSync(join(repo.root, "site/data/keep.json"), "2\n");
    rmSync(join(repo.root, "site/data/remove.json"));
    rmSync(join(repo.root, "site/data/my dir/remove me.json"));
    writeFileSync(join(repo.root, "site/data/retired.json"), "2\n");
    writeFileSync(join(repo.root, "site/data/retired_dir/shard.json"), "2\n");
    writeFileSync(join(repo.root, "site/data/retired_ignored.json"), "ignored\n");
    mkdirSync(join(repo.root, "site/data/scratch_dir"), { recursive: true });
    writeFileSync(join(repo.root, "site/data/scratch_dir/noise.json"), "noise\n");
    writeFileSync(join(repo.root, "site/data/new file.json"), "new\n");
    writeFileSync(join(repo.root, "site/data/a[1].json"), "bracket\n");
    writeFileSync(join(repo.root, "site/data/ignored_tracked.json"), "2\n");
    writeFileSync(join(repo.root, "notes-seed.txt"), "2\n");
    writeFileSync(join(repo.root, "extra.txt"), "outside\n");

    const result = stage(repo.root, [
      "site",
      ":(exclude)site/data/retired.json",
      ":(exclude)site/data/retired_dir",
      ":(exclude)site/data/retired_ignored.json",
    ]);
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    assert.deepEqual(stagedEntries(repo.root), {
      "site/data/a[1].json": "A",
      "site/data/ignored_tracked.json": "M",
      "site/data/keep.json": "M",
      "site/data/my dir/remove me.json": "D",
      "site/data/new file.json": "A",
      "site/data/remove.json": "D",
    });
  } finally {
    repo.cleanup();
  }
});

test("a refresh updates an evidence file main keeps and never adds one back", () => {
  const repo = initRepo();
  try {
    mkdirSync(join(repo.root, "docs/evidence/coverage"), { recursive: true });
    mkdirSync(join(repo.root, "site/data"), { recursive: true });
    writeFileSync(join(repo.root, "docs/evidence/coverage/census.json"), "1\n");
    writeFileSync(join(repo.root, "docs/evidence/density.json"), "1\n");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "seed");
    repo.git("rm", "-q", "docs/evidence/density.json");
    repo.git("commit", "-q", "-m", "retire");

    // The rebuild writes both files again, and one new served file.
    writeFileSync(join(repo.root, "docs/evidence/coverage/census.json"), "2\n");
    writeFileSync(join(repo.root, "docs/evidence/density.json"), "2\n");
    writeFileSync(join(repo.root, "site/data/new.json"), "1\n");
    const result = stage(repo.root, ["site", "docs"]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(stagedEntries(repo.root), { "docs/evidence/coverage/census.json": "M", "site/data/new.json": "A" });
  } finally {
    repo.cleanup();
  }
});

test("a file pathspec does not stage a sibling, and an empty enumeration is a no-op", () => {
  const repo = initRepo();
  try {
    mkdirSync(join(repo.root, "site/data"), { recursive: true });
    writeFileSync(join(repo.root, "site/data/keep.json"), "1\n");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "seed");
    writeFileSync(join(repo.root, "site/data/keep.json"), "2\n");
    writeFileSync(join(repo.root, "site/data/sibling.json"), "no\n");

    const narrowed = stage(repo.root, ["site/data/keep.json"]);
    assert.equal(narrowed.status, 0, narrowed.stderr);
    assert.deepEqual(stagedEntries(repo.root), { "site/data/keep.json": "M" });

    repo.git("reset", "-q");
    rmSync(join(repo.root, "site/data/sibling.json"));
    writeFileSync(join(repo.root, "site/data/keep.json"), "1\n");
    writeFileSync(join(repo.root, ".gitignore"), "site/data/retired.json\n");
    writeFileSync(join(repo.root, "site/data/retired.json"), "ignored\n");
    const noop = stage(repo.root, ["site", ":(exclude)site/data/retired.json"]);
    assert.equal(noop.status, 0, noop.stderr);
    assert.equal(noop.stderr, "");
    assert.deepEqual(stagedEntries(repo.root), {});
  } finally {
    repo.cleanup();
  }
});

test("refresh path staging fails closed without a positive spec and stages nothing", () => {
  const repo = initRepo();
  try {
    mkdirSync(join(repo.root, "site/data"), { recursive: true });
    writeFileSync(join(repo.root, "site/data/keep.json"), "1\n");
    const empty = stage(repo.root, []);
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /declared pathspecs/);
    assert.deepEqual(stagedEntries(repo.root), {});

    const excludedOnly = stage(repo.root, [":(exclude)site/data/retired.json"]);
    assert.equal(excludedOnly.status, 1);
    assert.match(excludedOnly.stderr, /positive declared path/);
    assert.deepEqual(stagedEntries(repo.root), {});
  } finally {
    repo.cleanup();
  }
});

test("enumeration and add failures are returned without staging eligible files", () => {
  const repo = initRepo();
  const binDir = mkdtempSync(join(tmpdir(), "stage-refresh-git-"));
  try {
    mkdirSync(join(repo.root, "site/data"), { recursive: true });
    writeFileSync(join(repo.root, "site/data/keep.json"), "1\n");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "seed");
    writeFileSync(join(repo.root, "site/data/keep.json"), "2\n");
    const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    const callLog = join(repo.root, "git-calls.log");
    writeFileSync(
      join(binDir, "git"),
      [
        "#!/usr/bin/env bash",
        'if [ "$1" = "ls-files" ]; then',
        '  if [ "${FAIL_LS_FILES:-}" = "1" ]; then echo "ls-files refused" >&2; exit 9; fi',
        "fi",
        'if [ "$1" = "--literal-pathspecs" ] || [ "$1" = "add" ]; then',
        '  printf "%s\\n" "add" >> "$GIT_CALL_LOG"',
        '  if [ "${FAIL_ADD:-}" = "1" ]; then echo "add refused" >&2; exit 7; fi',
        "fi",
        'exec "$REAL_GIT" "$@"',
      ].join("\n") + "\n",
    );
    chmodSync(join(binDir, "git"), 0o755);
    const env = {
      PATH: `${binDir}:${process.env.PATH}`,
      REAL_GIT: realGit,
      GIT_CALL_LOG: callLog,
    };

    const enumerated = stage(repo.root, ["site"], { ...env, FAIL_LS_FILES: "1" });
    assert.equal(enumerated.status, 1);
    assert.match(enumerated.stderr, /enumeration failed; nothing was staged/);
    assert.deepEqual(stagedEntries(repo.root), {});
    assert.equal(spawnSync("test", ["!", "-e", callLog]).status, 0);

    const added = stage(repo.root, ["site"], { ...env, FAIL_ADD: "1" });
    assert.equal(added.status, 7, added.stderr);
    assert.match(added.stderr, /add refused/);
    assert.deepEqual(stagedEntries(repo.root), {});
  } finally {
    repo.cleanup();
    rmSync(binDir, { recursive: true, force: true });
  }
});
