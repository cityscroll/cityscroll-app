import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const daily = fileURLToPath(new URL("../ops/dagster/warehouse-data-pr.sh", import.meta.url));
const OPEN = "site/data/money_default_open.json";
const SNAPSHOT = "site/data/money_resident_snapshot.json";
// Written by the same acquisition command, delivered by the hosted refresh.
const HOSTED = [
  "site/data/money_open_solicitations.json",
  "site/data/money_procurement_agencies.json",
  "site/data/passport_sources/rfx_commodity_slice.json",
];
const COMMITTED = '{"generation":"committed"}\n';
const ACQUIRED = '{"generation":"acquired"}\n';
const REFUSAL = "refusing to publish this refresh";

// Runs the real publisher once against a throwaway remote and stub tools.
function publish({ due, rowStatus = "succeeded", pinsCurrent = false }, check) {
  const root = mkdtempSync(join(tmpdir(), "open-contracts-publisher-"));
  try {
    const home = join(root, "home");
    mkdirSync(home);
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    const log = join(root, "invocations.log");
    writeFileSync(log, "");
    const run = (cmd, args, cwd, env = {}) => {
      const childEnv = { ...process.env, HOME: home, GITHUB_ACTIONS: "" };
      delete childEnv.CITYSCROLL_RETIREMENT_DECISION;
      delete childEnv.CITYSCROLL_REBUILD_PYTHON_BIN;
      Object.assign(childEnv, env);
      return spawnSync(cmd, args, { cwd, encoding: "utf8", env: childEnv });
    };
    const git = (args) => {
      const result = run("git", args, work);
      assert.equal(result.status, 0, result.stderr);
    };
    run("git", ["init", "--bare", "-b", "main", remote], root);
    run("git", ["clone", remote, work], root);
    git(["config", "user.email", "publisher-test"]);
    git(["config", "user.name", "Test"]);
    const put = (path, text) => {
      const file = join(work, path);
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, text);
    };
    const record = (tool, extra = "") => `
      import { appendFileSync } from "node:fs";
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({ tool: ${JSON.stringify(tool)}, args: process.argv.slice(2)${extra} }) + "\\n");
    `;

    put("site/data/source_contracts.json", JSON.stringify({
      first_class_artifacts: [
        ["contracts-open", OPEN],
        ["contracts-resident-snapshot", SNAPSHOT],
        ["procurement-codes-naics-2022", "site/data/procurement_codes/naics-2022.json"],
        ["procurement-codes-nyc-commodity-directory", "site/data/procurement_codes/nyc-commodity-status.json"],
        ["city-record-pin-chain", "site/data/city_record_pin_chain_warehouse_lookup.json"],
        ["agency-procurement-history", "site/data/agency_procurement_history.json"],
        ["staffing-exams", "site/data/exam_sources"],
      ].map(([id, public_artifact_path]) => ({ id, public_artifact_path })),
    }));
    for (const path of [OPEN, SNAPSHOT, ...HOSTED]) put(path, COMMITTED);
    for (const name of ["lookup-tail", "org-entity-geo", "meetings"]) {
      put(`ops/first-class-refresh/${name}-release-pin.json`, '{"release":"current"}\n');
    }
    put("tools/hydrate_r2_inputs.mjs", "");
    put("tools/hydrate_org_entity_geo_release.mjs", `
      ${record("hydrate_org_entity_geo")}
    `);
    put("tools/hydrate_lookup_tail_release.mjs", `
      ${record("hydrate_lookup_tail")}
    `);
    put("tools/build_agency_constellation_documents.mjs", `
      ${record("build_agency_constellation")}
    `);
    put("tools/first_class_refresh.mjs", `
      ${record("first_class_refresh")}
      import { writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("--list-due")) {
        console.log(${JSON.stringify(JSON.stringify({ due: due.map((id) => ({ id })), due_count: due.length }))});
      } else {
        let commands = [];
        if (args[args.indexOf("--datasets") + 1] === "contracts-open") {
          for (const path of ${JSON.stringify([OPEN, SNAPSHOT, ...HOSTED])}) writeFileSync(path, ${JSON.stringify(ACQUIRED)});
          commands = [{ artifact_paths: [${JSON.stringify(OPEN)}], status: ${JSON.stringify(rowStatus)} }];
        }
        writeFileSync(args[args.indexOf("--receipt-out") + 1], JSON.stringify({ commands }));
      }
    `);
    put("tools/refresh_retained_pin_generations.mjs", record("refresh_retained_pin_generations"));
    put("tools/release_held_inputs.mjs", `
      ${record("release_held_inputs")}
      process.exit(${pinsCurrent ? 0 : 1});
    `);
    put("ops/first-class-refresh/rebuild-committed-read-models.mjs", `
      ${record("rebuild", `, open: process.env.WAREHOUSE_REFRESH_PROOF ? (await import("node:fs")).readFileSync(${JSON.stringify(OPEN)}, "utf8") : null, hosted: process.env.WAREHOUSE_REFRESH_PROOF ? (await import("node:fs")).readFileSync(${JSON.stringify(HOSTED[0])}, "utf8") : null`)}
      import { writeFileSync } from "node:fs";
      if (process.env.WAREHOUSE_REFRESH_PROOF) writeFileSync(process.env.WAREHOUSE_REFRESH_PROOF, "verified\\n");
    `);
    // The commit and push tail is stubbed too. Without these, a script that
    // got past the refusal would still fail and push nothing.
    put("tools/check_retired_refresh_paths.mjs", "");
    put("tools/first_class_refresh_run_receipt.mjs", `
      import { writeFileSync } from "node:fs";
      writeFileSync("site/data/warehouse_refresh_run_history.json", "{}\\n");
    `);
    put("tools/publish_refresh_data_commit.sh", "");
    put("tools/open_warehouse_refresh_pr.sh", "");
    put("tools/check_unmerged_refresh_pr.mjs", "");
    git(["add", "."]);
    git(["commit", "-m", "Seed publisher fixture"]);
    git(["push", "origin", "main"]);

    const warehouse = join(root, "warehouse");
    mkdirSync(join(warehouse, "duckdb"), { recursive: true });
    writeFileSync(join(warehouse, "duckdb", "cityscroll.duckdb"), "");
    const result = run("bash", [daily, "20261215", join(root, "daily")], work, {
      CITYSCROLL_REPO: work,
      CITYSCROLL_WAREHOUSE_ROOT: warehouse,
      CITYSCROLL_NODE_BIN: process.execPath,
      GH_TOKEN: "fixture-credential",
    });
    const rows = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const refs = run("git", ["--git-dir", remote, "for-each-ref", "--format=%(refname)", "refs/heads"], root);
    assert.equal(refs.status, 0, refs.stderr);
    const pushed = (branch, path) => run("git", ["--git-dir", remote, "show", `${branch}:${path}`], root).stdout;
    check({ result, rows, branches: refs.stdout.trim().split("\n"), pushed });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const acquisitions = (rows) => rows.filter(({ tool, args }) =>
  tool === "first_class_refresh" && !args.includes("--list-due")
  && args[args.indexOf("--datasets") + 1] === "contracts-open");
const releaseChecks = (rows) => rows.filter(({ tool }) => tool === "release_held_inputs");

test("open contracts are acquired by the evening publisher and refused when a release pin does not name the rebuilt bytes", () => {
  publish({ due: ["contracts-open"] }, ({ result, rows, branches }) => {
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes(REFUSAL), result.stderr);
    assert.equal(acquisitions(rows).length, 1);
    const restoreEi = rows.findIndex(({ tool, args }) =>
      tool === "hydrate_org_entity_geo" && args.includes("--dataset")
      && args[args.indexOf("--dataset") + 1] === "entity-intelligence-lookup");
    const restoreGraph = rows.findIndex(({ tool, args }) =>
      tool === "hydrate_lookup_tail" && args.includes("--dataset")
      && args[args.indexOf("--dataset") + 1] === "entity-intelligence-shards-passport-graph");
    const rebuildConstellation = rows.findIndex(({ tool }) => tool === "build_agency_constellation");
    const retained = rows.findIndex(({ tool, args }) => tool === "refresh_retained_pin_generations" && args.includes("--propose"));
    const checked = rows.findIndex(({ tool, args }) => tool === "release_held_inputs" && args.includes("--check"));
    assert.ok(restoreEi >= 0, "entity-intelligence was not restored from its pin");
    assert.ok(restoreGraph >= 0, "passport graph was not restored from its pin");
    assert.ok(rebuildConstellation >= 0, "constellation was not rebuilt from pinned inputs");
    assert.ok(retained >= 0, "the retained pin step did not run");
    assert.ok(restoreEi < rebuildConstellation && restoreGraph < rebuildConstellation,
      "pinned inputs must be restored before the constellation rebuild");
    assert.ok(rebuildConstellation < retained, "constellation rebuild must precede the retained pin step");
    assert.ok(checked > retained, "the held input check did not follow the retained pin step");
    assert.deepEqual(branches, ["refs/heads/main"]);
  });
});

test("open contracts and the resident snapshot are delivered once their release pins name the rebuilt bytes", () => {
  publish({ due: ["contracts-open"], pinsCurrent: true }, ({ result, rows, branches, pushed }) => {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(releaseChecks(rows).length, 1);
    const dated = "refs/heads/data/warehouse-refresh-20261215";
    assert.deepEqual(branches, [dated, "refs/heads/main"]);
    assert.equal(pushed(dated, OPEN), ACQUIRED);
    assert.equal(pushed(dated, SNAPSHOT), ACQUIRED);
    // The rebuild saw the tree that was committed: the acquired pair, and the
    // hosted rail's three files as they were.
    for (const path of HOSTED) assert.equal(pushed(dated, path), COMMITTED, path);
    const rebuilds = rows.filter(({ tool, open }) => tool === "rebuild" && open !== null);
    assert.equal(rebuilds[0].open, ACQUIRED);
    assert.equal(rebuilds[0].hosted, COMMITTED);
  });
});

test("a failed open contracts acquisition puts both files back and publishes nothing from them", () => {
  publish({ due: ["contracts-open"], rowStatus: "failed" }, ({ result, rows, branches }) => {
    assert.notEqual(result.status, 0, result.stderr);
    assert.equal(acquisitions(rows).length, 1);
    assert.equal(releaseChecks(rows).length, 0);
    assert.deepEqual(branches, ["refs/heads/main"]);
    const rebuilds = rows.filter(({ tool, open }) => tool === "rebuild" && open !== null);
    assert.equal(rebuilds.length, 1);
    assert.equal(rebuilds[0].open, COMMITTED);
  });
});

test("open contracts are left alone on a night they are not due", () => {
  publish({ due: [] }, ({ result, rows, branches }) => {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(acquisitions(rows).length, 0);
    assert.equal(releaseChecks(rows).length, 0);
    assert.deepEqual(branches, ["refs/heads/main"]);
  });
});

test("open contracts hydration runs before staffing-exams refresh so lookup_tail cannot clobber fresh exam sources", () => {
  publish({ due: ["contracts-open", "staffing-exams"], pinsCurrent: true }, ({ result, rows }) => {
    assert.equal(result.status, 0, result.stderr);
    const openIdx = rows.findIndex(({ tool, args }) =>
      tool === "first_class_refresh" && !args.includes("--list-due")
      && args[args.indexOf("--datasets") + 1] === "contracts-open");
    const staffingIdx = rows.findIndex(({ tool, args }) =>
      tool === "first_class_refresh" && !args.includes("--list-due")
      && args[args.indexOf("--datasets") + 1] === "staffing-exams");
    assert.ok(openIdx >= 0, "contracts-open refresh did not run");
    assert.ok(staffingIdx >= 0, "staffing-exams refresh did not run");
    assert.ok(openIdx < staffingIdx, `contracts-open (idx ${openIdx}) must run before staffing-exams (idx ${staffingIdx})`);
  });
});
