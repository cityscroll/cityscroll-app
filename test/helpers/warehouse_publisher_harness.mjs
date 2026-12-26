// Runs the real evening publisher once against a throwaway remote, with stub
// tools in place of acquisition, rebuild and publication. The script under
// test is the only real part: which acquisitions it asks for, what it stages,
// what it puts back, what it checks before the commit and what it pushes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const daily = join(repo, "ops/dagster/warehouse-data-pr.sh");

export const COMMITTED = '{"generation":"committed"}\n';
export const ACQUIRED = '{"generation":"acquired"}\n';
export const REFUSAL = "refusing to publish this refresh";
export const DATED_BRANCH = "refs/heads/data/warehouse-refresh-20261215";

export const OPEN = "site/data/money_default_open.json";
export const SNAPSHOT = "site/data/money_resident_snapshot.json";
export const MEETINGS = "site/data/meetings_domain_observations.json";
export const RULES = "site/data/rules_domain_observations.json";
export const HIRES = "site/data/staffing_default_hires.json";
export const BOARD_PEOPLE = "site/data/community_board_people.json";
export const BOARD_COMMITTEES = "site/data/non_council_outcome_sources/community_board_committees.json";
// Tracked, written by the rebuild's entity intelligence step, never acquired.
export const PASSPORT_GRAPH = "worker/src/data/passport_ei_graph.json";
// Acquired by this rail and not a held input: no pinned release is built from it.
export const BSA = "site/data/bsa_calendar.json";
// Written by the open contracts command, delivered by the hosted refresh.
export const HOSTED = [
  "site/data/money_open_solicitations.json",
  "site/data/money_procurement_agencies.json",
  "site/data/passport_sources/rfx_commodity_slice.json",
];

// One row per acquisition the publisher asks for: the selection it passes, the
// artifact whose receipt row decides the outcome, and every file the command
// writes. The meetings command writes the rules snapshot too.
export const ACQUISITIONS = [
  { datasets: "contracts-open,contracts-resident-snapshot", artifact: OPEN, writes: [OPEN, SNAPSHOT, ...HOSTED] },
  { datasets: "meetings-domain", artifact: MEETINGS, writes: [MEETINGS, RULES] },
  { datasets: "rules-domain", artifact: RULES, writes: [RULES] },
  { datasets: "staffing-hires", artifact: HIRES, writes: [HIRES] },
  { datasets: "community-board-people", artifact: BOARD_PEOPLE, writes: [BOARD_PEOPLE] },
  { datasets: "community-board-committees", artifact: BOARD_COMMITTEES, writes: [BOARD_COMMITTEES] },
];
const OTHER_ACQUISITIONS = [
  { datasets: "bsa-calendar", artifact: BSA, writes: [BSA] },
];
// The name of the test the rebuild stub reports when its checks fail.
export const FAILING_CHECK = "a hearing is expected in the meetings window";

const ARTIFACTS = [
  ["contracts-open", OPEN],
  ["contracts-resident-snapshot", SNAPSHOT],
  ["meetings-domain", MEETINGS],
  ["rules-domain", RULES],
  ["staffing-hires", HIRES],
  ["community-board-people", BOARD_PEOPLE],
  ["community-board-committees", BOARD_COMMITTEES],
  ["procurement-codes-naics-2022", "site/data/procurement_codes/naics-2022.json"],
  ["procurement-codes-nyc-commodity-directory", "site/data/procurement_codes/nyc-commodity-status.json"],
  ["city-record-pin-chain", "site/data/city_record_pin_chain_warehouse_lookup.json"],
  ["agency-procurement-history", "site/data/agency_procurement_history.json"],
  ["staffing-exams", "site/data/exam_sources"],
  ["bsa-calendar", BSA],
];
const TRACKED = [OPEN, SNAPSHOT, MEETINGS, RULES, HIRES, BOARD_PEOPLE, BOARD_COMMITTEES, PASSPORT_GRAPH, BSA, ...HOSTED];

/**
 * `due` lists the dataset ids that are due. `failing` lists the selections
 * whose acquisition reports a failed command. `rebuilt` lists the tracked
 * files the rebuild rewrites. `releasesPublished` is what the held-release
 * step answers, `heldReleasesCurrent` what the check straight after it
 * answers, and `pinsCurrent` what the commit check answers. `breaks` lists
 * the files whose acquired bytes make the rebuild's checks fail, `checksFail`
 * makes them fail whatever the tree holds, and `activityPutBack` is what the
 * put-back of district activity answers, and `stoppedInSecondPass` stops the
 * script once, in the rebuild that follows the put-back. `stages` runs the script once per
 * stage named, in order, instead of once for the whole night; `result` is
 * then the last run and `results` holds every run.
 */
export function publish({
  due,
  failing = [],
  rebuilt = [],
  pinsCurrent = false,
  releasesPublished = true,
  heldReleasesCurrent = true,
  breaks = [],
  checksFail = false,
  activityPutBack = true,
  stoppedInSecondPass = false,
  stages = null,
}, check) {
  const root = mkdtempSync(join(tmpdir(), "held-input-publisher-"));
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
      first_class_artifacts: ARTIFACTS.map(([id, public_artifact_path]) => ({ id, public_artifact_path })),
    }));
    for (const path of TRACKED) put(path, COMMITTED);
    for (const name of ["lookup-tail", "org-entity-geo", "meetings"]) {
      put(`ops/first-class-refresh/${name}-release-pin.json`, '{"release":"current"}\n');
    }
    put("tools/hydrate_r2_inputs.mjs", "");
    put("tools/hydrate_org_entity_geo_release.mjs", record("hydrate_org_entity_geo"));
    put("tools/hydrate_lookup_tail_release.mjs", record("hydrate_lookup_tail"));
    put("tools/build_agency_constellation_documents.mjs", record("build_agency_constellation"));
    put("tools/build_district_activity.mjs", record("build_district_activity"));
    // Like the real runner, an acquisition runs only when one of its datasets
    // is due, and a snapshot the meetings command has just written is current.
    put("tools/first_class_refresh.mjs", `
      ${record("first_class_refresh")}
      import { readFileSync, writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      const due = ${JSON.stringify(due)};
      if (args.includes("--list-due")) {
        console.log(JSON.stringify({ due: due.map((id) => ({ id })), due_count: due.length }));
      } else {
        const selected = args[args.indexOf("--datasets") + 1];
        const row = ${JSON.stringify([...ACQUISITIONS, ...OTHER_ACQUISITIONS])}.find((entry) => entry.datasets === selected);
        let commands = [];
        const current = row && readFileSync(row.artifact, "utf8") === ${JSON.stringify(ACQUIRED)};
        if (row && !current && selected.split(",").some((id) => due.includes(id))) {
          for (const path of row.writes) writeFileSync(path, ${JSON.stringify(ACQUIRED)});
          commands = [{ artifact_paths: [row.artifact], status: ${JSON.stringify(failing)}.includes(selected) ? "failed" : "succeeded" }];
        }
        writeFileSync(args[args.indexOf("--receipt-out") + 1], JSON.stringify({ commands }));
      }
    `);
    put("tools/refresh_retained_pin_generations.mjs", record("refresh_retained_pin_generations"));
    put("tools/release_held_inputs.mjs", `
      ${record("release_held_inputs")}
      const propose = process.argv.includes("--propose");
      const early = process.argv.includes("--held-releases");
      if (process.argv.includes("--put-back")) process.exit(${activityPutBack ? 0 : 1});
      process.exit(propose ? ${releasesPublished ? 0 : 1} : early ? ${heldReleasesCurrent ? 0 : 1} : ${pinsCurrent ? 0 : 1});
    `);
    // The rebuild records the tree it was given, which is the tree that is
    // committed when the refresh is published, and rewrites the files a case
    // names. Asked for its published paths, it names the Worker's data, which
    // the real staging script then stages. Its checks fail while a file the
    // case names holds acquired bytes: it then leaves the receipt the real
    // rebuild leaves, naming the test that failed, and no proof.
    put("ops/first-class-refresh/rebuild-committed-read-models.mjs", `
      import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
      const proof = process.env.WAREHOUSE_REFRESH_PROOF;
      const tree = proof ? Object.fromEntries(${JSON.stringify(TRACKED)}.map((path) => [path, readFileSync(path, "utf8")])) : null;
      ${record("rebuild", ", tree")}
      if (process.argv.includes("--published-paths")) console.log("worker/src/data");
      if (proof) {
        const broken = ${JSON.stringify(checksFail)} || ${JSON.stringify(breaks)}.some((path) => tree[path] === ${JSON.stringify(ACQUIRED)});
        const stopped = ${JSON.stringify(join(root, "stopped"))};
        if (!broken && ${JSON.stringify(stoppedInSecondPass)} && !existsSync(stopped)) {
          // The step is stopped at its limit while the second pass runs.
          writeFileSync(stopped, "");
          process.kill(process.ppid, "SIGKILL");
          process.exit(1);
        }
        if (broken) {
          mkdirSync(".artifacts", { recursive: true });
          writeFileSync(".artifacts/first-class-rebuild-receipt.json", JSON.stringify({
            steps: [],
            verification: { families: [{ family: "site", status: "failed", failure_summary: ${JSON.stringify(`✖ ${FAILING_CHECK} (1.5ms)`)} }] },
          }));
          process.exit(1);
        }
        for (const path of ${JSON.stringify(rebuilt)}) writeFileSync(path, ${JSON.stringify(ACQUIRED)});
        writeFileSync(proof, "verified\\n");
      }
    `);
    // The real summary of a rebuild that did not verify, which names the checks.
    put("tools/lib/rebuild_failure_summary.mjs", readFileSync(join(repo, "tools/lib/rebuild_failure_summary.mjs"), "utf8"));
    put("tools/stage_declared_refresh_paths.sh", readFileSync(join(repo, "tools/stage_declared_refresh_paths.sh"), "utf8"));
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
    const results = (stages || [null]).map((stage) => run("bash", [daily, "20261215", join(root, "daily")], work, {
      CITYSCROLL_REPO: work,
      CITYSCROLL_WAREHOUSE_ROOT: warehouse,
      CITYSCROLL_NODE_BIN: process.execPath,
      GH_TOKEN: "fixture-credential",
      WAREHOUSE_DATA_PR_STAGE: stage || "all",
    }));
    const result = results.at(-1);
    const rows = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const refs = run("git", ["--git-dir", remote, "for-each-ref", "--format=%(refname)", "refs/heads"], root);
    assert.equal(refs.status, 0, refs.stderr);
    const pushed = (path, branch = DATED_BRANCH) => run("git", ["--git-dir", remote, "show", `${branch}:${path}`], root).stdout;
    // The night's worktree as the script left it: the files staged in it, and one file's bytes.
    const night = join(root, "daily");
    const staged = () => run("git", ["diff", "--cached", "--name-only"], night).stdout.trim().split("\n").filter(Boolean);
    const left = (path) => readFileSync(join(night, path), "utf8");
    check({ result, results, rows, branches: refs.stdout.trim().split("\n"), pushed, staged, left });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The acquisitions the publisher actually ran for one selection. */
export function acquisitions(rows, datasets) {
  return rows.filter(({ tool, args }) =>
    tool === "first_class_refresh" && !args.includes("--list-due")
    && args[args.indexOf("--datasets") + 1] === datasets);
}

const isCheck = ({ tool, args }) => tool === "release_held_inputs" && args.includes("--check");
/** The commit check, which reads every release. */
export const releaseChecks = (rows) => rows.filter((row) => isCheck(row) && !row.args.includes("--held-releases"));
/** The check straight after the held release step, which reads only that step's releases. */
export const heldReleaseChecks = (rows) => rows.filter((row) => isCheck(row) && row.args.includes("--held-releases"));
/**
 * Where each step after the rebuild ran, by position in the log: the held
 * release step and its check, the restore of the entity intelligence inputs
 * from their pins, the constellation rebuilt from them, the retained pin step
 * and the commit check. -1 when a step did not run.
 */
export function releaseOrder(rows) {
  const at = (match) => rows.findIndex(match);
  const dataset = (args) => args[args.indexOf("--dataset") + 1];
  return {
    rebuilt: at(({ tool, tree }) => tool === "rebuild" && tree),
    proposed: at(({ tool, args }) => tool === "release_held_inputs" && args.includes("--propose")),
    heldChecked: at((row) => isCheck(row) && row.args.includes("--held-releases")),
    restoredLookup: at(({ tool, args }) => tool === "hydrate_org_entity_geo" && args.includes("--dataset") && dataset(args) === "entity-intelligence-lookup"),
    restoredGraph: at(({ tool, args }) => tool === "hydrate_lookup_tail" && args.includes("--dataset") && dataset(args) === "entity-intelligence-shards-passport-graph"),
    constellation: at(({ tool }) => tool === "build_agency_constellation"),
    retained: rows.findLastIndex(({ tool, args }) => tool === "refresh_retained_pin_generations" && !args.includes("--only")),
    checked: at((row) => isCheck(row) && !row.args.includes("--held-releases")),
  };
}
export const releaseProposals = (rows) => rows.filter(({ tool, args }) => tool === "release_held_inputs" && args.includes("--propose"));
/** The tree the rebuild read. Absent when the rebuild did not run. */
export const rebuiltTree = (rows) => rows.find(({ tool, tree }) => tool === "rebuild" && tree)?.tree || null;
/** The tree each rebuild read, in order: one per run of the checks. */
export const rebuiltTrees = (rows) => rows.filter(({ tool, tree }) => tool === "rebuild" && tree).map(({ tree }) => tree);
/**
 * Where the put-back of district activity ran, with the rebuilds either side
 * of it, by position in the log. -1 when a step did not run.
 */
export function putBackOrder(rows) {
  const rebuilds = rows.flatMap((row, index) => row.tool === "rebuild" && row.tree ? [index] : []);
  return {
    firstRebuild: rebuilds[0] ?? -1,
    putBack: rows.findIndex(({ tool, args }) => tool === "release_held_inputs" && args.includes("--put-back")),
    secondRebuild: rebuilds[1] ?? -1,
    activityPublished: rows.findIndex(({ tool, args }) => tool === "refresh_retained_pin_generations" && args[args.indexOf("--only") + 1] === "district-activity"),
  };
}
