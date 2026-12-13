import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const ROOT = new URL("..", import.meta.url).pathname;
const SCRIPT = new URL("../tools/queue_automation_pr_after_checks.sh", import.meta.url).pathname;
const HEAD = "a".repeat(40);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "automation-pr-queue-gate-"));
  const ghLog = join(root, "gh.log");
  const checkCount = join(root, "check-count");
  const gh = join(root, "gh");
  const viewCount = join(root, "view-count");
  writeFileSync(gh, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${ghLog}"
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  count=0
  [ ! -f "${viewCount}" ] || count="$(cat "${viewCount}")"
  count=$((count + 1))
  printf '%s' "$count" > "${viewCount}"
  sequence="\${GH_HEAD_SEQUENCE:-}"
  if [ -n "\$sequence" ]; then
    IFS=',' read -r -a heads <<< "\$sequence"
    index=$((count - 1))
    [ "\$index" -lt "\${#heads[@]}" ] || index=$((\${#heads[@]} - 1))
    head="\${heads[\$index]}"
  else
    head="\${GH_HEAD:-${HEAD}}"
  fi
  printf '%s\\t%s\\n' "\$head" "\${GH_STATE:-OPEN}"
elif [ "$1" = "pr" ] && [ "$2" = "checks" ]; then
  count=0
  [ ! -f "${checkCount}" ] || count="$(cat "${checkCount}")"
  count=$((count + 1))
  printf '%s' "$count" > "${checkCount}"
  sequence="\${GH_CHECK_SEQUENCE:-pass}"
  IFS=',' read -r -a states <<< "$sequence"
  index=$((count - 1))
  [ "$index" -lt "\${#states[@]}" ] || index=$((\${#states[@]} - 1))
  bucket="\${states[$index]}"
  [ "$bucket" != "none" ] && printf '%s' "$bucket"
  case "$bucket" in
    pass|skipping) exit 0 ;;
    pending|none) exit 8 ;;
    *) exit 1 ;;
  esac
fi
exit 0
`);
  chmodSync(gh, 0o755);
  return { root, ghLog };
}

function runGate(fixture, env = {}) {
  return spawnSync("bash", [SCRIPT, "4321", HEAD], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${fixture.root}:${process.env.PATH}`,
      AUTOMATION_CHECK_MAX_ATTEMPTS: "3",
      AUTOMATION_CHECK_POLL_SECONDS: "0",
      AUTOMATION_HEAD_SETTLE_ATTEMPTS: "2",
      AUTOMATION_HEAD_SETTLE_POLL_SECONDS: "0",
      ...env,
    },
  });
}

function calls(fixture) {
  return readFileSync(fixture.ghLog, "utf8");
}

test("a previously disarmed red automation pull request is never re-armed", () => {
  const f = fixture();
  try {
    const result = runGate(f, { GH_CHECK_SEQUENCE: "fail" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /automatic merge remains disabled/);
    assert.match(calls(f), /pr checks 4321 --required/);
    assert.doesNotMatch(calls(f), /pr merge/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("pending required checks are bounded and the exact green head is queued", () => {
  const f = fixture();
  try {
    const result = runGate(f, { GH_CHECK_SEQUENCE: "none,pending,pass" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(calls(f), new RegExp(`pr merge 4321 --auto --match-head-commit ${HEAD}`));
    assert.equal((calls(f).match(/pr checks/g) || []).length, 3);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a changed automation head cannot inherit a green result", () => {
  const f = fixture();
  try {
    const result = runGate(f, { GH_HEAD: "b".repeat(40), GH_CHECK_SEQUENCE: "pass" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /moved from/);
    assert.doesNotMatch(calls(f), /pr checks|pr merge/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a stale PR head that settles to the generated commit still queues", () => {
  const f = fixture();
  const stale = "b".repeat(40);
  try {
    const result = runGate(f, {
      GH_HEAD_SEQUENCE: `${stale},${HEAD}`,
      GH_CHECK_SEQUENCE: "pass",
      AUTOMATION_HEAD_SETTLE_ATTEMPTS: "3",
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /head settled to/);
    assert.match(calls(f), new RegExp(`pr merge 4321 --auto --match-head-commit ${HEAD}`));
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("all fixed-branch refresh producers use the green-check queue gate", () => {
  for (const path of [
    ".github/workflows/connected-history-cycle.yml",
    ".github/workflows/doing-business-warehouse-lookup.yml",
    ".github/workflows/geocoder-address-index.yml",
  ]) {
    const workflow = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    assert.match(workflow, /bash tools\/queue_automation_pr_after_checks\.sh/);
    assert.doesNotMatch(workflow, /run: gh pr merge/);
  }
});

// Wave C7A (#3482) retired organization-index from Git to the Cloudflare R2
// data plane (.gitignore'd, git_commit: false). The Doing Business Git refresh
// must only stage the committed WH-05 lookup files and never re-add retired
// organization_index artifacts back into Git.
test("the Doing Business refresh does not commit R2-retired organization_index artifacts", () => {
  const workflow = readFileSync(new URL("../.github/workflows/doing-business-warehouse-lookup.yml", import.meta.url), "utf8");
  assert.match(workflow, /node tools\/build_doing_business_warehouse_lookup\.mjs --from-soda/);
  assert.match(workflow, /node tools\/build_doing_business_warehouse_lookup\.mjs --check/);
  for (const retiredPath of ["site/data/organization_index.json", "site/data/organization_index/"]) {
    assert.ok(!workflow.includes(retiredPath), `${retiredPath} is R2-retired and must not be staged by the Git PR workflow`);
  }
  assert.match(workflow, /git ls-files --modified --deleted --others --exclude-standard/,
    "the change guard sees modified and untracked files while honoring .gitignore");
});

// The gate waits for the dispatched CI run by polling. A job timeout shorter
// than that wait cancels the run while CI is still going, so the refresh pull
// request is never queued (the Doing Business lookup was cancelled at its
// 20-minute cap on Nov 23, Nov 30 and Dec 10). Every job that calls the gate
// must leave room for the full wait plus the steps that produce the pull request.
const GATE_SCRIPT = readFileSync(new URL("../tools/queue_automation_pr_after_checks.sh", import.meta.url), "utf8");
const PRODUCER_ALLOWANCE_MINUTES = 15;
const RUNNER_DEFAULT_TIMEOUT_MINUTES = 360;

function gateWaitMinutes() {
  const attempts = Number(GATE_SCRIPT.match(/AUTOMATION_CHECK_MAX_ATTEMPTS:-(\d+)/)?.[1]);
  const pollSeconds = Number(GATE_SCRIPT.match(/AUTOMATION_CHECK_POLL_SECONDS:-(\d+)/)?.[1]);
  assert.ok(attempts > 0 && pollSeconds > 0, "the gate's default polling budget is readable");
  return Math.ceil((attempts * pollSeconds) / 60);
}

function jobTimeoutForGateCall(lines, callIndex) {
  // Walk back from the gate call to its job header (two-space indented key
  // under `jobs:`), taking the job-level timeout if one is declared on the way.
  let timeout = null;
  for (let index = callIndex; index >= 0; index -= 1) {
    const jobTimeout = lines[index].match(/^ {4}timeout-minutes:\s*(\d+)\s*$/);
    if (jobTimeout) timeout = Number(jobTimeout[1]);
    if (/^ {2}[\w-]+:\s*$/.test(lines[index])) return timeout ?? RUNNER_DEFAULT_TIMEOUT_MINUTES;
  }
  assert.fail("the gate call sits inside a job");
}

test("the connected-history cycle chooses CI before queueing and does not merge or cancel", () => {
  const workflow = readFileSync(new URL("../.github/workflows/connected-history-cycle.yml", import.meta.url), "utf8");
  const script = readFileSync(new URL("../tools/ensure_connected_history_ci.sh", import.meta.url), "utf8");
  const ensureAt = workflow.indexOf("tools/ensure_connected_history_ci.sh");
  const queueAt = workflow.indexOf("tools/queue_automation_pr_after_checks.sh");
  assert.ok(ensureAt > 0 && queueAt > ensureAt);
  assert.doesNotMatch(workflow, /gh pr merge|gh run cancel/);
  assert.doesNotMatch(script, /gh pr merge|gh run cancel/);
  assert.match(script, /it is not missing/);
  assert.match(workflow, /bash tools\/queue_automation_pr_after_checks\.sh/);
});

test("every job that calls the queue gate outlasts the gate's CI wait", () => {
  const required = gateWaitMinutes() + PRODUCER_ALLOWANCE_MINUTES;
  const workflowsDir = new URL("../.github/workflows/", import.meta.url);
  const callers = [];
  for (const name of readdirSync(workflowsDir).filter((file) => /\.ya?ml$/.test(file)).sort()) {
    const lines = readFileSync(new URL(name, workflowsDir), "utf8").split("\n");
    lines.forEach((line, index) => {
      if (line.includes("tools/queue_automation_pr_after_checks.sh")) {
        callers.push({ name, timeout: jobTimeoutForGateCall(lines, index) });
      }
    });
  }
  assert.ok(callers.length >= 3, "the known refresh producers are found");
  for (const { name, timeout } of callers) {
    assert.ok(timeout >= required, `${name}: job timeout ${timeout}m is shorter than the gate wait plus producer steps (${required}m)`);
  }
});
