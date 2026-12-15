// Exercise the runner's actual hydration selection against a local release, then
// replace both members in producer order. No publisher or bucket is contacted.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildMoneyAwardLinks } from "../../tools/build_money_award_links.mjs";
import { promoteReleaseGroup, stageReleaseGroup } from "../../tools/lib/data_release_group.mjs";
import { moduleSourceFingerprint } from "../../tools/lib/module_source_fingerprint.mjs";
import { assertProcurementSourceCohort, R2_REGISTRY_PATH } from "../../tools/lib/procurement_release_input.mjs";
import { withTempDir } from "../../tools/lib/with_temp_dir.mjs";
import { createLocalObjectStore } from "../../tools/publish_data_release.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const builder = "tools/build_shared_procurement_read_model.mjs";

async function verifyWarehouseProcurement(args) {
  const plan = JSON.parse(execFileSync(process.execPath, [join(repo, "tools/hydrate_r2_inputs.mjs"), ...args, "--list"]));
  await withTempDir("warehouse-procurement", async (dir) => {
    const rootDir = realpathSync(dir);
    function write(file, value) {
      mkdirSync(dirname(join(rootDir, file)), { recursive: true });
      writeFileSync(join(rootDir, file), JSON.stringify(value));
    }
    for (const file of [...moduleSourceFingerprint(join(repo, builder), repo).files, R2_REGISTRY_PATH, "site/data/source_contracts.json"]) {
      mkdirSync(dirname(join(rootDir, file)), { recursive: true });
      copyFileSync(join(repo, file), join(rootDir, file));
    }
    const storeDir = join(rootDir, "store");
    const store = createLocalObjectStore(storeDir);
    const registry = JSON.parse(readFileSync(join(rootDir, R2_REGISTRY_PATH)));
    const stage = (at) => stageReleaseGroup({
      rootDir, store, registry, groupName: "procurement", producerCommit: "a".repeat(40), now: () => new Date(at),
    });
    const old = "2026-12-10T00:00:00.000Z";
    const fresh = "2026-12-14T00:00:00.000Z";
    const shard = "shared_procurement_read_model/bucket-00.json";
    write("site/data/" + shard, { rows: [] });
    write("site/data/shared_procurement_read_model.json", {
      schema: "cityscroll.shared_procurement_read_model.v1", generated_at: old, shards: [{ path: shard }],
    });
    write("site/data/money_award_links.json", { schema: "cityscroll.money_award_links.v1", generated_at: old });
    const prior = await stage(old);
    await promoteReleaseGroup({
      store, rootDir, groupName: "procurement", groupId: prior.group_id, channel: "production",
      appCommit: "a".repeat(40), writer: "fixture", lockDir: join(rootDir, "locks"), now: () => new Date(old),
    });
    rmSync(join(rootDir, "site/data/shared_procurement_read_model"), { recursive: true });
    rmSync(join(rootDir, "site/data/shared_procurement_read_model.json"));
    rmSync(join(rootDir, "site/data/money_award_links.json"));
    if (plan.some(({ id }) => id === "procurement")) {
      execFileSync(process.execPath, [
        join(repo, "tools/hydrate_procurement_release.mjs"), "--disposable-tree", "--source-dir", rootDir,
        "--store-dir", storeDir, "--now", fresh, ...(args.includes("--allow-stale-procurement") ? ["--allow-stale"] : []),
      ]);
    }

    write("site/data/procurement_spine_sources.json", {
      generated_at: fresh, sources: { checkbook_contracts: { pulled_at: fresh, population_backed: true } },
      rows: { checkbook_contracts: [{ prime_contract_id: "CT1", selection_bucket: "new_unique", pin: "10026P0001001" }] },
    });
    write("site/data/ocp_awards_warehouse_lookup.json", { generated_at: fresh, rows: [] });
    write("site/data/analytics_registered_contracts.json", { shards: [] });
    write("site/data/analytics_payments.json", { shards: [] });
    write("site/data/passport_sources/retained_contract_families.json", {});
    write("site/data/mta_procurement_sources.json", { annual_contracts: [], cd_awards: [] });
    write("warehouse/fixtures/authority-native-procurement/mta-opportunities.v1.json", { fixtures: [] });
    write("site/data/money_award_links.json", await buildMoneyAwardLinks({ fixture: true, now: new Date(fresh) }));
    execFileSync(process.execPath, [join(rootDir, builder)], { cwd: rootDir });
    assertProcurementSourceCohort(rootDir);
    const next = await stage(fresh);
    assert.notEqual(next.group_id, prior.group_id);
    assert.deepEqual(next.members.map((m) => m.observed_at), [fresh, fresh]);
    assert.deepEqual(plan.map(({ id }) => id), ["meetings", "org_entity_geo", "lookup_tail"]);
  });
}

await verifyWarehouseProcurement(process.argv.slice(2));
