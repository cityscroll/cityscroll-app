// Contract: CI runs the scheduler suite in ops/dagster/tests on the runtime the
// scheduler host uses, and a failure reaches the required Unit context on pull
// requests and on merge-group builds.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const JOB = "scheduler-tests";
const REQUIREMENTS = "ops/dagster/tests/requirements.txt";

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function jobBlock(source, jobId) {
  const start = source.search(new RegExp(`^  ${jobId}:\\s*$`, "m"));
  assert.ok(start >= 0, `missing job ${jobId}`);
  const fromJob = source.slice(start);
  const next = fromJob.slice(1).search(/^  [A-Za-z0-9_-]+:\s*$/m);
  return next === -1 ? fromJob : fromJob.slice(0, next + 1);
}

function schedulerFilter(ci) {
  const block = ci.match(/\n            scheduler:\n((?:              - '[^'\n]+'\n)+)/);
  assert.ok(block, "expected the scheduler path filter");
  return block[1].trim().split("\n").map((line) => line.trim().replace(/^- '(.*)'$/, "$1"));
}

test("the scheduler suite runs on the pinned host runtime", () => {
  const job = jobBlock(read(".github/workflows/ci.yml"), JOB);
  assert.match(job, /name: Scheduler tests \(ops\/dagster\)/);
  assert.match(job, /uses: actions\/setup-python@v5\n\s+with:\n\s+python-version: "3\.12"/);
  assert.match(job, /node-version-file: \.node-version/);
  assert.match(job, new RegExp(`pip install --requirement ${REQUIREMENTS.replaceAll(".", "\\.")}`));
  assert.match(job, /working-directory: ops\/dagster/);
  assert.match(job, /python -m unittest "\$\{modules\[@\]\}"/);

  const pins = read(REQUIREMENTS).split("\n").filter((line) => line && !line.startsWith("#"));
  assert.equal(pins.length, 1);
  assert.match(pins[0], /^dagster==\d+\.\d+\.\d+$/);
});

test("the scheduler job names every test module and refuses skipped tests", () => {
  const job = jobBlock(read(".github/workflows/ci.yml"), JOB);
  // tests/ is not a package, so unittest discovery cannot start there.
  assert.equal(fs.existsSync(path.join(ROOT, "ops/dagster/tests/__init__.py")), false);
  assert.match(job, /find tests -maxdepth 1 -name 'test_\*\.py'/);
  assert.match(job, /No scheduler test modules found/);
  assert.match(job, /if \[ "\$verdict" != "OK" \]; then/);
  const modules = fs.readdirSync(path.join(ROOT, "ops/dagster/tests")).filter((name) => /^test_.*\.py$/.test(name));
  assert.ok(modules.length >= 14, `expected the scheduler test modules, found ${modules.length}`);
});

test("the scheduler job is path-gated and still runs on merge-group builds", () => {
  const ci = read(".github/workflows/ci.yml");
  const job = jobBlock(ci, JOB);
  assert.match(ci, /scheduler: \$\{\{ steps\.filter\.outputs\.scheduler \}\}/);
  assert.match(job, /\n    needs: changes\n/);
  assert.match(
    job,
    /\n    if: needs\.changes\.outputs\.scheduler == 'true' \|\| github\.event_name == 'schedule'\n/,
  );
  assert.doesNotMatch(job, /merge_group/);

  const filter = schedulerFilter(ci);
  for (const required of [
    "ops/dagster/**",
    "ops/first-class-refresh/**",
    "tools/first_class_refresh.mjs",
    "tools/lib/**",
    "test/helpers/procurement_producer_fixture.mjs",
    "site/data/source_contracts.json",
    ".github/workflows/ci.yml",
    ".node-version",
  ]) {
    assert.ok(filter.includes(required), `scheduler path filter must include ${required}`);
  }
  for (const entry of filter) {
    const literal = entry.replace(/\/\*\*$/, "");
    assert.ok(fs.existsSync(path.join(ROOT, literal)), `scheduler path filter names a missing path: ${entry}`);
  }
});

test("a scheduler failure fails the required Unit context", () => {
  const ci = read(".github/workflows/ci.yml");
  const unit = jobBlock(ci, "unit");
  assert.match(unit, /name: Unit tests \(site \+ worker\)/);
  assert.match(unit, /needs:\s*\[[^\]]*\bscheduler-tests\b[^\]]*\]/);
  assert.match(unit, /\n    if: always\(\)\n/);
  const step = unit.match(/- name: Fail when the scheduler tests are not green\n\s+if: ([^\n]+)\n\s+run: \|\n([\s\S]*?)\n      - name:/);
  assert.ok(step, "expected the scheduler aggregate step");
  assert.equal(
    step[1],
    "always() && needs.scheduler-tests.result != 'success' && (needs.scheduler-tests.result != 'skipped' || needs.changes.outputs.scheduler == 'true' || github.event_name == 'schedule')",
  );
  assert.match(step[2], /exit 1/);

  const policy = JSON.parse(read("tools/merge_queue_policy.json"));
  assert.ok(policy.required_status_checks.includes("Unit tests (site + worker)"));
  assert.match(read("docs/ci.md"), /Scheduler tests \(ops\/dagster\)/);
});
