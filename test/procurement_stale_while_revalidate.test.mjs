import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DataConditionError,
  createStoreTransport,
  hydrateProcurementRelease,
} from "../tools/hydrate_procurement_release.mjs";
import {
  PINNED_R2_COHORTS,
  buildHydrationPlan,
} from "../tools/hydrate_r2_inputs.mjs";
import {
  stageReleaseGroup,
  promoteReleaseGroup,
} from "../tools/lib/data_release_group.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeMemoryStore() {
  const map = new Map();
  const root = mkdtempSync(path.join(os.tmpdir(), "cityscroll-swr-store-"));
  return {
    root,
    identity: "test-swr-store",
    async put(key, bytes) {
      const target = path.join(root, key);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, bytes);
      map.set(key, Buffer.from(bytes));
    },
    async getBytes(key) {
      return map.has(key) ? Buffer.from(map.get(key)) : null;
    },
    async has(key) {
      return map.has(key);
    },
    async list(prefix) {
      return [...map.keys()].filter((k) => k.startsWith(prefix)).sort();
    },
  };
}

function makeFixtureRepo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cityscroll-swr-repo-"));
  mkdirSync(path.join(dir, "ops/first-class-refresh"), { recursive: true });
  mkdirSync(path.join(dir, "site/data/shared_procurement_read_model"), { recursive: true });
  const registry = readFileSync(path.join(REPO, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8");
  writeFileSync(path.join(dir, "ops/first-class-refresh/r2-data-plane-datasets.json"), registry);
  const contracts = readFileSync(path.join(REPO, "site/data/source_contracts.json"), "utf8");
  writeFileSync(path.join(dir, "site/data/source_contracts.json"), contracts);

  const observedAt = "2026-12-10T00:00:00.000Z";
  const shardPath = "shared_procurement_read_model/bucket-00.json";
  const shardBody = `${JSON.stringify({
    schema: "cityscroll.shared_procurement_read_model_shard.v1",
    generated_at: observedAt,
    rows: [{ procurement_id: "PIN-1", title: "Sample" }],
  }, null, 2)}\n`;
  const shardBytes = Buffer.byteLength(shardBody, "utf8");
  writeFileSync(path.join(dir, "site/data", shardPath), shardBody);
  writeFileSync(
    path.join(dir, "site/data/shared_procurement_read_model.json"),
    `${JSON.stringify({
      schema: "cityscroll.shared_procurement_read_model.v1",
      generated_at: observedAt,
      shards: [{ path: shardPath, bytes: shardBytes, rows: 1 }],
    }, null, 2)}\n`,
  );
  writeFileSync(
    path.join(dir, "site/data/money_award_links.json"),
    `${JSON.stringify({
      schema: "cityscroll.money_award_links.v1",
      generated_at: observedAt,
      links: {},
    }, null, 2)}\n`,
  );
  return { dir, observedAt };
}

test("hydrateProcurementRelease fails closed on >36h expiry by default and succeeds with stale_warnings when allowStale=true", async () => {
  const store = makeMemoryStore();
  const { dir, observedAt } = makeFixtureRepo();
  const lockDir = mkdtempSync(path.join(os.tmpdir(), "cityscroll-swr-lock-"));
  try {
    const stageAt = new Date(Date.parse(observedAt) + 3_600_000);
    const registry = JSON.parse(readFileSync(path.join(dir, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
    const testCommit = "a".repeat(40);
    const staged = await stageReleaseGroup({
      store,
      rootDir: dir,
      registry,
      groupName: "procurement",
      producerCommit: testCommit,
      runId: "test-run",
      now: () => stageAt,
    });
    await promoteReleaseGroup({
      store,
      rootDir: dir,
      groupName: "procurement",
      groupId: staged.group_id,
      channel: "production",
      appCommit: testCommit,
      writer: "test-writer",
      lockDir,
      now: () => stageAt,
    });

    // 72 hours after observedAt (> 36h hard_maximum_age_hours for money-award-links)
    const staleNow = () => Date.parse(observedAt) + 72 * 3_600_000;
    const transport = createStoreTransport(store.root, { channel: "production" });

    // Default strict mode still rejects stale groups as `expired`
    await assert.rejects(
      hydrateProcurementRelease({
        sourceDir: dir,
        groupId: staged.group_id,
        transport,
        now: staleNow,
      }),
      (err) => err instanceof DataConditionError && err.condition === "expired",
    );

    // Stale-while-revalidate mode (`allowStale: true`) succeeds with verified bytes + stale_warnings
    const receipt = await hydrateProcurementRelease({
      sourceDir: dir,
      groupId: staged.group_id,
      transport,
      now: staleNow,
      allowStale: true,
    });
    assert.equal(receipt.status, "hydrated");
    assert.equal(receipt.stale, true);
    assert.ok(Array.isArray(receipt.stale_warnings) && receipt.stale_warnings.length >= 1);
    assert.equal(receipt.stale_warnings[0].dataset_id, "money-award-links");
    assert.equal(receipt.group_id, staged.group_id);
  } finally {
    rmSync(store.root, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
    rmSync(lockDir, { recursive: true, force: true });
  }
});

test("unified R2 hydrator covers all 4 pinned cohorts and is wired into run-warehouse-refresh.sh and build_cloudflare_pages.mjs uses --allow-stale for code deploys", () => {
  const plan = buildHydrationPlan({
    sourceDir: REPO,
    includeProcurement: true,
    allowStaleProcurement: true,
  });
  assert.deepEqual(
    plan.map((s) => s.id),
    [...PINNED_R2_COHORTS.map((c) => c.id), "procurement"],
  );
  assert.ok(plan.at(-1).args.includes("--allow-stale"));

  const warehouseScript = readFileSync(path.join(REPO, "ops/first-class-refresh/run-warehouse-refresh.sh"), "utf8");
  assert.match(warehouseScript, /tools\/hydrate_r2_inputs\.mjs/);
  assert.doesNotMatch(warehouseScript, /--(?:include|allow-stale)-procurement/);

  const pagesBuild = readFileSync(path.join(REPO, "tools/build_cloudflare_pages.mjs"), "utf8");
  assert.match(pagesBuild, /if \(!refreshResidentSnapshots\) hydrateArgs\.push\("--allow-stale"\)/);
});
