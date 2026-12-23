import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { councilAcquisitionChildEnv } from "../tools/lib/council_acquisition_child_env.mjs";
import { runRefreshCommands } from "../tools/first_class_refresh.mjs";
import { acquireAndWriteUpcomingCouncilMeetings } from "../tools/acquire_upcoming_council_meetings.mjs";
import { readLegistarToken } from "../tools/build_upcoming_council_meetings_snapshot.mjs";

const TOKEN = "fixture-legistar-token";
const NOW = "2026-09-16T15:00:00.000Z";
const daily = fileURLToPath(new URL("../ops/dagster/warehouse-data-pr.sh", import.meta.url));
const fixtureEvent = JSON.parse(readFileSync(
  new URL("./fixtures/legistar/upcoming_contracts_22691.json", import.meta.url),
  "utf8",
));

function artifact(id, acquisition) {
  return {
    id,
    public_artifact_path: `site/data/${id}.json`,
    source_contract_id: `${id}-source`,
    acquisition_command: ["node", acquisition],
    builder_command: ["node", `tools/build_${id}.mjs`],
    dependent_materializers: [`tools/materialize_${id}.mjs`],
    hosted_refresh_required: false,
  };
}

function writeToken(home, contents, mode) {
  const directory = join(home, ".config", "estate");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "legistar-api.token");
  writeFileSync(path, contents);
  chmodSync(path, mode);
  return path;
}

function publisherCalls(env) {
  const calls = [];
  const registry = {
    first_class_artifacts: [
      artifact("upcoming-council-meetings", "tools/acquire_upcoming_council_meetings.mjs"),
      artifact("agency-procurement-history", "tools/acquire_other.mjs"),
    ],
  };
  runRefreshCommands(registry, {
    root: "/fixture",
    now: NOW,
    all: true,
    deliveryOwners: new Map(),
    env,
    spawn(_executable, args, options) {
      calls.push({ args, env: options.env });
      return { status: 0 };
    },
  });
  return calls;
}

function councilCall(calls) {
  return calls.find((call) => call.args.some((arg) => String(arg).endsWith("tools/acquire_upcoming_council_meetings.mjs")));
}

test("the publisher delivers the estate file only to the Council acquisition child", async () => {
  const root = mkdtempSync(join(tmpdir(), "council-credential-"));
  try {
    const home = join(root, "home");
    const tokenFile = writeToken(home, `${TOKEN}\n`, 0o600);
    const calls = publisherCalls({
      HOME: home,
      PATH: process.env.PATH,
      CITYSCROLL_USE_ESTATE_LEGISTAR_TOKEN: "1",
    });
    const council = councilCall(calls);
    const other = calls.filter((call) => call !== council);
    assert.equal(council.env.LEGISTAR_API_TOKEN_FILE, tokenFile);
    assert.equal(council.env.LEGISTAR_API_TOKEN, undefined);
    assert.equal(council.env.CITYSCROLL_USE_ESTATE_LEGISTAR_TOKEN, undefined);
    assert.ok(other.length > 0);
    assert.ok(other.every((call) => call.env === undefined));
    assert.ok(!council.args.some((arg) => String(arg).includes(TOKEN)));
    assert.equal(JSON.stringify(calls).includes(TOKEN), false);

    const stage = join(root, "stage.json");
    const receipt = join(root, "kept.json");
    const seen = [];
    const fetchImpl = async (url) => {
      const parsed = new URL(url);
      seen.push(parsed.searchParams.get("token"));
      parsed.searchParams.delete("token");
      const href = parsed.toString();
      if (/Events\/\d+\/EventItems/.test(href)) {
        return new Response(JSON.stringify(fixtureEvent.event_items), { status: 200 });
      }
      return new Response(JSON.stringify([fixtureEvent.event]), { status: 200 });
    };
    const acquired = await acquireAndWriteUpcomingCouncilMeetings({
      token: readLegistarToken(council.env),
      fetchImpl,
      now: new Date(NOW),
      stagePath: stage,
      receiptPath: receipt,
    });
    assert.equal(acquired.ok, true);
    assert.deepEqual(seen, [TOKEN, TOKEN]);
    const written = `${readFileSync(stage, "utf8")}\n${readFileSync(receipt, "utf8")}\n${JSON.stringify(acquired.receipt)}`;
    assert.equal(written.includes(TOKEN), false);
    assert.equal(acquired.receipt.source_url.includes("token"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("explicit credentials, hosted runs, and unusable estate files do not replace last-known-good", async () => {
  const root = mkdtempSync(join(tmpdir(), "council-credential-negative-"));
  const home = join(root, "home");
  try {
    const tokenFile = writeToken(home, `${TOKEN}\n`, 0o600);
    const base = { HOME: home, PATH: "fixture-path", CITYSCROLL_USE_ESTATE_LEGISTAR_TOKEN: "1" };

    const explicitFile = publisherCalls({ ...base, LEGISTAR_API_TOKEN_FILE: join(root, "explicit") });
    assert.equal(councilCall(explicitFile).env, undefined);
    const explicitInline = publisherCalls({ ...base, LEGISTAR_API_TOKEN: "inline-fixture-token" });
    assert.equal(councilCall(explicitInline).env, undefined);
    assert.equal(JSON.stringify(explicitInline).includes("inline-fixture-token"), false);

    const hosted = publisherCalls({ ...base, GITHUB_ACTIONS: "true" });
    assert.equal(councilCall(hosted).env, undefined);

    writeToken(home, "   \n", 0o600);
    assert.equal(councilCall(publisherCalls({ ...base })).env, undefined);
    writeToken(home, `${TOKEN}\n`, 0o644);
    assert.equal(councilCall(publisherCalls({ ...base })).env, undefined);
    rmSync(tokenFile);
    assert.equal(councilCall(publisherCalls({ ...base })).env, undefined);

    const receipt = join(root, "retained.json");
    const retained = '{"retained":"last-known-good"}\n';
    writeFileSync(receipt, retained);
    const absent = await acquireAndWriteUpcomingCouncilMeetings({
      token: readLegistarToken({}),
      fetchImpl: () => { throw new Error("network must not run"); },
      now: new Date(NOW),
      stagePath: join(root, "stage.json"),
      receiptPath: receipt,
    });
    assert.equal(absent.ok, false);
    assert.equal(absent.reason, "token-absent");
    assert.equal(readFileSync(receipt, "utf8"), retained);

    const command = ["node", "tools/acquire_upcoming_council_meetings.mjs"];
    const reads = [];
    assert.equal(councilAcquisitionChildEnv(command, { ...base, GITHUB_ACTIONS: "true" }, true, {
      readTextFile: () => { reads.push("read"); return TOKEN; },
      statFile: () => { reads.push("stat"); return { isFile: () => true, mode: 0o100600 }; },
    }), undefined);
    assert.deepEqual(reads, []);
    assert.equal(councilAcquisitionChildEnv(
      ["node", "tools/acquire_other.mjs"],
      base,
      true,
    ), undefined);
    const sessionReads = [];
    const sessionEnv = councilAcquisitionChildEnv(
      ["node", "tools/build_official_roll_call_tranche.mjs", "--session"],
      base,
      true,
      {
        readTextFile: () => { sessionReads.push("read"); return TOKEN; },
        statFile: () => { sessionReads.push("stat"); return { isFile: () => true, mode: 0o100600 }; },
      },
    );
    assert.equal(sessionEnv.LEGISTAR_API_TOKEN_FILE.endsWith("/.config/estate/legistar-api.token"), true);
    assert.equal(sessionEnv.LEGISTAR_API_TOKEN, undefined);
    assert.equal(sessionEnv.CITYSCROLL_USE_ESTATE_LEGISTAR_TOKEN, undefined);
    assert.equal(JSON.stringify(sessionEnv).includes(TOKEN), false);
    assert.deepEqual(sessionReads, ["stat", "read"]);
    assert.equal(councilAcquisitionChildEnv(
      ["node", "tools/build_official_roll_call_tranche.mjs"],
      base,
      true,
      {
        readTextFile: () => { throw new Error("a tranche without --session must not read the estate file"); },
        statFile: () => { throw new Error("a tranche without --session must not stat the estate file"); },
      },
    ), undefined);
    assert.equal(councilAcquisitionChildEnv(
      ["node", "tools/build_official_roll_call_tranche.mjs", "--session"],
      { ...base, GITHUB_ACTIONS: "true" },
      true,
      {
        readTextFile: () => { throw new Error("hosted CI must not read the estate file"); },
        statFile: () => { throw new Error("hosted CI must not stat the estate file"); },
      },
    ), undefined);
  } finally {
    chmodSync(join(home, ".config", "estate"), 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

test("the scheduled publisher enables the estate file for the Council refresh only", () => {
  const root = mkdtempSync(join(tmpdir(), "council-publisher-"));
  const home = join(root, "home");
  try {
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    const run = (cmd, args, cwd, env = {}) => {
      const childEnv = { ...process.env, HOME: home, GITHUB_ACTIONS: "" };
      delete childEnv.LEGISTAR_API_TOKEN;
      delete childEnv.LEGISTAR_API_TOKEN_FILE;
      delete childEnv.CITYSCROLL_USE_ESTATE_LEGISTAR_TOKEN;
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
    put("site/data/source_contracts.json", JSON.stringify({
      first_class_artifacts: [
        ["upcoming-council-meetings", "site/data/upcoming_council_meetings.json"],
        ["procurement-codes-naics-2022", "site/data/procurement_codes/naics-2022.json"],
        ["procurement-codes-nyc-commodity-directory", "site/data/procurement_codes/nyc-commodity-status.json"],
        ["city-record-pin-chain", "site/data/city_record_pin_chain_warehouse_lookup.json"],
        ["agency-procurement-history", "site/data/agency_procurement_history.json"],
      ].map(([id, public_artifact_path]) => ({ id, public_artifact_path })),
    }));
    put("tools/hydrate_r2_inputs.mjs", "");
    // The delivery tail advances the served SBS pin before the rebuild; this
    // checkout carries the tool and a pin it leaves unchanged.
    put("tools/hydrate_org_entity_geo_release.mjs", `
      if (!process.argv.includes("--advance-served-sbs-pin") || !process.argv.includes("--disposable-tree")) process.exit(2);
    `);
    put("ops/first-class-refresh/org-entity-geo-release-pin.json", '{"release":"current"}\n');
    put("tools/build_shared_procurement_read_model.mjs", "");
    put("ops/first-class-refresh/rebuild-committed-read-models.mjs", `
      import { writeFileSync } from "node:fs";
      export function readRegistry() { return { rebuild_sequence: [] }; }
      if (process.env.WAREHOUSE_REFRESH_PROOF) writeFileSync(process.env.WAREHOUSE_REFRESH_PROOF, "verified\\n");
    `);
    const log = join(root, "invocations.log");
    put("tools/first_class_refresh.mjs", `
      import { appendFileSync, writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({
        datasets: args[args.indexOf("--datasets") + 1] || "",
        estate: process.env.CITYSCROLL_USE_ESTATE_LEGISTAR_TOKEN || "",
        file: process.env.LEGISTAR_API_TOKEN_FILE ? "set" : "",
        inline: process.env.LEGISTAR_API_TOKEN ? "set" : "",
      }) + "\\n");
      if (args.includes("--list-due")) {
        console.log(JSON.stringify({ due: [{ id: "upcoming-council-meetings" }], due_count: 1 }));
      } else {
        writeFileSync(args[args.indexOf("--receipt-out") + 1], JSON.stringify({ commands: [] }));
      }
    `);
    git(["add", "."]);
    git(["commit", "-m", "Seed publisher fixture"]);
    git(["push", "origin", "main"]);
    const warehouse = join(root, "warehouse");
    mkdirSync(join(warehouse, "duckdb"), { recursive: true });
    writeFileSync(join(warehouse, "duckdb", "cityscroll.duckdb"), "");
    const invoke = (env) => run("bash", [daily, "20261215", join(root, "daily")], work, {
      CITYSCROLL_REPO: work,
      CITYSCROLL_WAREHOUSE_ROOT: warehouse,
      CITYSCROLL_NODE_BIN: process.execPath,
      GH_TOKEN: "fixture-credential",
      ...env,
    });
    const readLog = () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));

    const enabled = invoke({});
    assert.equal(enabled.status, 0, enabled.stderr);
    const rows = readLog();
    assert.equal(rows.find((row) => row.datasets === "upcoming-council-meetings").estate, "1");
    assert.equal(rows.find((row) => row.datasets === "official-roll-call-session").estate, "1");
    assert.ok(rows.filter((row) => row.datasets !== "upcoming-council-meetings" && row.datasets !== "official-roll-call-session").every((row) => row.estate === ""));
    assert.ok(rows.every((row) => row.file === "" && row.inline === ""));
    assert.equal(`${enabled.stdout}\n${enabled.stderr}`.includes(TOKEN), false);

    writeFileSync(log, "");
    const overridden = invoke({ LEGISTAR_API_TOKEN_FILE: join(root, "explicit-file") });
    assert.equal(overridden.status, 0, overridden.stderr);
    const overrideRows = readLog();
    assert.ok(overrideRows.every((row) => row.estate === ""));
    assert.equal(overrideRows.find((row) => row.datasets === "upcoming-council-meetings").file, "set");
    assert.equal(`${overridden.stdout}\n${overridden.stderr}`.includes("explicit-file"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
