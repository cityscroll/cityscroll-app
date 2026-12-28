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
