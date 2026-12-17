import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ADMISSION_SCHEMA,
  DEFAULT_MANIFEST_PATH,
  ENTRY_POINTS,
  SCHEMA,
  admit,
  loadManifest,
  rollbackMember,
  transferMember,
} from "../tools/refresh_owner_epoch.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const shipped = loadManifest(JSON.parse(readFileSync(DEFAULT_MANIFEST_PATH, "utf8")));

function member(id, extra = {}) {
  return {
    id,
    tier: 1,
    builder: "shared-builder",
    retained_owner: "warehouse",
    owner: "warehouse",
    epoch: 1,
    retained_entries: ["warehouse-job", "legacy-hook"],
    schedule_ids: ["dagster/procurement_6h_schedule"],
    ...extra,
  };
}

function manifest(members, extra = {}) {
  return loadManifest({
    schema: SCHEMA,
    epoch: 1,
    switches: false,
    retained_writers: true,
    retained_defaults: true,
    schedules: shipped.schedules,
    members,
    ...extra,
  });
}

const pair = () => manifest([
  member("alpha"),
  member("beta"),
]);

test("the shipped manifest keeps current writers and refuses a live switch", () => {
  assert.equal(shipped.switches, false);
  assert.equal(shipped.retained_writers, true);
  assert.equal(shipped.retained_defaults, true);
  assert.deepEqual(shipped.schedules.map((row) => row.status), shipped.schedules.map(() => "unchanged"));
  const hosted = admit({ manifest: shipped, entry: "hosted-all-tier", phase: "acquire", scope: "owned" });
  assert.equal(hosted.ok, true);
  assert.equal(hosted.schema, ADMISSION_SCHEMA);
  assert.ok(hosted.admitted.some((row) => row.id === "resident-datasets"));
  assert.ok(hosted.admitted.some((row) => row.id === "contracts-payments"));
  assert.ok(hosted.refused.some((row) => row.id === "shared-procurement-read-model"));
  assert.equal(hosted.ticket.credential, undefined);
  const warehouse = admit({ manifest: shipped, entry: "warehouse-job", phase: "acquire", scope: "owned" });
  assert.equal(warehouse.ok, true);
  assert.ok(warehouse.admitted.some((row) => row.id === "shared-procurement-read-model"));
  assert.equal(admit({ manifest: { ...shipped, switches: true }, entry: "warehouse-job", phase: "acquire" }).status, "refused");
});

test("a stale ticket is refused even when a credential is still present", () => {
  const current = pair();
  const ticket = admit({ manifest: current, entry: "warehouse-job", phase: "acquire", groups: ["alpha"] }).ticket;
  const stale = admit({
    manifest: current,
    entry: "warehouse-job",
    phase: "publish",
    ticket: { ...ticket, epoch: ticket.epoch - 1 },
    credentialsPresent: true,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.status, "refused");
  assert.equal(stale.refused[0].code, "stale_ticket");
  assert.equal(stale.credentials_independent, true);
  const bound = admit({
    manifest: current,
    entry: "warehouse-job",
    phase: "publish",
    ticket: { ...ticket, credential: "still-valid" },
  });
  assert.equal(bound.refused[0].code, "credentials_bound");
});

test("an unreadable manifest is an outage and admits nobody", () => {
  const outage = admit({ manifest: null, entry: "legacy-hook", phase: "acquire" });
  assert.equal(outage.status, "outage");
  assert.equal(outage.ok, false);
  assert.deepEqual(outage.admitted, []);
  assert.equal(outage.ticket, null);
});

test("a scoped retry admits only the refused member and leaves the shared builder's other member", () => {
  const transferred = transferMember(pair(), {
    explicit: true,
    member: "alpha",
    to: "data",
    entries: ["warehouse-job"],
  });
  assert.equal(transferred.ok, true);
  const sibling = transferred.manifest.members.find((row) => row.id === "beta");
  assert.equal(sibling.owner, "warehouse");
  assert.equal(sibling.epoch, 1);
  const refused = admit({ manifest: transferred.manifest, entry: "legacy-hook", phase: "acquire", groups: ["alpha", "beta"] });
  assert.equal(refused.admitted.map((row) => row.id).join(), "beta");
  assert.equal(refused.refused.map((row) => row.id).join(), "alpha");
  const retry = admit({
    manifest: transferred.manifest,
    entry: "warehouse-job",
    phase: "acquire",
    groups: ["alpha"],
    attempt: 2,
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.status, "retried");
  assert.deepEqual(retry.admitted.map((row) => row.id), ["alpha"]);
  assert.equal(retry.schedules, "unchanged");
  const unrelated = admit({
    manifest: transferred.manifest,
    entry: "warehouse-job",
    phase: "acquire",
    groups: ["alpha"],
    attempt: 2,
    scheduleEdits: [{ id: "hosted-all-tier", cron: "0 0 * * *" }],
  });
  assert.equal(unrelated.ok, false);
  assert.equal(unrelated.refused[0].code, "unrelated_schedule");
});

test("owners stay put until an explicit transfer, and rollback restores them at a new epoch", () => {
  const quiet = transferMember(pair(), { explicit: false, member: "alpha", to: "data", entries: ["warehouse-job"] });
  assert.equal(quiet.ok, false);
  assert.equal(quiet.manifest.members.find((row) => row.id === "alpha").owner, "warehouse");
  const moved = transferMember(pair(), { explicit: true, member: "alpha", to: "data", entries: ["warehouse-job"] });
  const running = admit({ manifest: pair(), entry: "legacy-hook", phase: "acquire", groups: ["alpha"] }).ticket;
  const publish = admit({ manifest: moved.manifest, entry: "legacy-hook", phase: "publish", ticket: running });
  assert.equal(publish.ok, false);
  assert.equal(publish.refused[0].code, "stale_ticket");
  const restored = rollbackMember(moved.manifest, { explicit: true, member: "alpha" });
  assert.equal(restored.ok, true);
  assert.equal(restored.manifest.members.find((row) => row.id === "alpha").owner, "warehouse");
  assert.ok(restored.manifest.members.find((row) => row.id === "alpha").epoch > 1);
  const again = admit({ manifest: restored.manifest, entry: "legacy-hook", phase: "acquire", groups: ["alpha"] });
  assert.equal(again.ok, true);
  assert.equal(again.status, "admitted");
  const old = admit({ manifest: restored.manifest, entry: "legacy-hook", phase: "publish", ticket: running });
  assert.equal(old.ok, false);
});

test("the four entry points call the gate before acquisition and before publication", () => {
  const workflow = readFileSync(path.join(REPO, ".github/workflows/first-class-refresh.yml"), "utf8");
  assert.match(workflow, /--entry "\$entry"\s*\\\n\s+--phase acquire/);
  assert.match(workflow, /--phase publish\s*\\\n\s+--ticket-file \.artifacts\/refresh-owner-epoch-ticket\.json/);
  assert.match(workflow, /entry=hosted-all-tier/);
  assert.match(workflow, /entry=action-dispatch/);
  const legacy = readFileSync(path.join(REPO, "ops/first-class-refresh/run-warehouse-refresh.sh"), "utf8");
  const acquireAt = legacy.indexOf("node tools/refresh_owner_epoch.mjs --entry legacy-hook --phase acquire");
  const fetchAt = legacy.indexOf("node tools/priority_source_warehouse_acquire.mjs --bounded");
  assert.ok(acquireAt > 0 && acquireAt < fetchAt);
  assert.ok(legacy.indexOf("node tools/refresh_owner_epoch.mjs --entry legacy-hook --phase publish", fetchAt) > fetchAt);
  const daily = readFileSync(path.join(REPO, "ops/dagster/warehouse-data-pr.sh"), "utf8");
  assert.match(daily, /--entry warehouse-job --phase acquire/);
  assert.match(daily, /--entry warehouse-job --phase publish/);
  const assets = readFileSync(path.join(REPO, "ops/dagster/cityscroll_dagster/assets.py"), "utf8");
  assert.match(assets, /_require_owner_epoch\(workspace, env, "acquire"\)/);
  assert.match(assets, /_require_owner_epoch\(workspace, env, "publish"\)/);
  for (const entry of ENTRY_POINTS) assert.match(`${workflow}\n${legacy}\n${daily}\n${assets}`, new RegExp(entry));
});

test("the shipped schedules match the hosted cron, the legacy hook and the warehouse jobs", () => {
  const workflow = readFileSync(path.join(REPO, ".github/workflows/first-class-refresh.yml"), "utf8");
  const plist = readFileSync(path.join(REPO, "ops/first-class-refresh/com.cityscroll.first-class-refresh.plist"), "utf8");
  const definitions = readFileSync(path.join(REPO, "ops/dagster/cityscroll_dagster/definitions.py"), "utf8");
  const cron = (id) => shipped.schedules.find((row) => row.id === id);
  const quoted = (value) => new RegExp(String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  assert.match(workflow, quoted(`cron: "${cron("hosted-all-tier").cron}"`));
  assert.match(plist, new RegExp(`<key>Hour</key>\\s*<integer>${cron("legacy-hook").hour}</integer>`));
  assert.match(plist, new RegExp(`<key>Minute</key>\\s*<integer>${cron("legacy-hook").minute}</integer>`));
  assert.match(definitions, quoted(`cron_schedule="${cron("dagster/procurement_6h_schedule").cron}"`));
  assert.match(definitions, quoted(`cron_schedule="${cron("dagster/full_civic_12h_schedule").cron}"`));
});

test("the command refuses an outage and writes a ticket only when acquisition is admitted", () => {
  const root = mkdtempSync(path.join(tmpdir(), "owner-epoch-"));
  try {
    const manifestPath = path.join(root, "missing.json");
    const missing = spawnSync(process.execPath, [
      path.join(REPO, "tools/refresh_owner_epoch.mjs"),
      "--entry", "hosted-all-tier",
      "--phase", "acquire",
      "--manifest", manifestPath,
    ], { encoding: "utf8" });
    assert.equal(missing.status, 4);
    writeFileSync(manifestPath, JSON.stringify(shipped));
    const ticket = path.join(root, "ticket.json");
    const admitted = spawnSync(process.execPath, [
      path.join(REPO, "tools/refresh_owner_epoch.mjs"),
      "--entry", "hosted-all-tier",
      "--phase", "acquire",
      "--scope", "owned",
      "--manifest", manifestPath,
      "--write-ticket", ticket,
    ], { encoding: "utf8" });
    assert.equal(admitted.status, 0, admitted.stderr);
    const published = spawnSync(process.execPath, [
      path.join(REPO, "tools/refresh_owner_epoch.mjs"),
      "--entry", "hosted-all-tier",
      "--phase", "publish",
      "--manifest", manifestPath,
      "--ticket-file", ticket,
    ], { encoding: "utf8" });
    assert.equal(published.status, 0, published.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("contracts-payments can transfer and roll back without affecting sibling members", () => {
  const transferred = transferMember(shipped, {
    explicit: true,
    member: "contracts-payments",
    to: "warehouse",
    entries: ["warehouse-job"],
  });
  assert.equal(transferred.ok, true);
  assert.equal(transferred.manifest.members.find((row) => row.id === "contracts-payments").owner, "warehouse");
  assert.equal(transferred.manifest.members.find((row) => row.id === "contracts-payments").epoch, 2);
  assert.equal(transferred.manifest.members.find((row) => row.id === "resident-datasets").owner, "legacy");
  assert.equal(transferred.manifest.members.find((row) => row.id === "resident-datasets").epoch, 1);

  const deniedHosted = admit({
    manifest: transferred.manifest,
    entry: "hosted-all-tier",
    phase: "acquire",
    groups: ["contracts-payments"],
  });
  assert.equal(deniedHosted.ok, false);
  assert.equal(deniedHosted.refused[0].code, "not_owner");

  const restored = rollbackMember(transferred.manifest, {
    explicit: true,
    member: "contracts-payments",
  });
  assert.equal(restored.ok, true);
  assert.equal(restored.manifest.members.find((row) => row.id === "contracts-payments").owner, "legacy");
  assert.equal(restored.manifest.members.find((row) => row.id === "contracts-payments").epoch, 3);
});
