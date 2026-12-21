import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  MANIFEST_SCHEMA,
  RECEIPT_SCHEMA,
  SERVED_REGISTERS,
  hydrateServedRegister,
  hydrateServedRegisters,
} from "../tools/hydrate_served_register_release.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

const REPO = new URL("..", import.meta.url).pathname;
const ORIGIN = "https://data.example.test";
const RELEASE = "irs-eo-bmf-ny@20261210T234710Z-44c383b7aaad";
const COLLECTED_AT = "2026-12-10T23:16:39.966Z";

function digestOf(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function servedRelease({ collectedAt = COLLECTED_AT, release = RELEASE, register = "irs_eo_bmf_ny" } = {}) {
  const shards = {};
  const listed = [];
  for (const name of ["ein-00.json", "stem-00.json"]) {
    const body = Buffer.from(JSON.stringify({ name, collectedAt }));
    shards[name] = body;
    listed.push({ path: name, kind: name.split("-")[0], bucket: "00", rows: 1, bytes: body.length, sha256: digestOf(body) });
  }
  const manifest = Buffer.from(JSON.stringify({
    schema: MANIFEST_SCHEMA,
    register,
    collected_at: collectedAt,
    row_count: 2,
    bucket_count: 1,
    shards: listed,
  }));
  return { manifest, shards, release };
}

function fakeFetch(served, { objectRoute = true, shardRelease = null, corrupt = null, plane = "r2" } = {}) {
  const calls = [];
  const byDigest = new Map(Object.values(served.shards).map((body) => [digestOf(body), body]));
  const headers = (release) => new Headers({ "x-cityscroll-data-plane": plane, ...(release ? { "x-cityscroll-data-release": release } : {}) });
  const fetchImpl = async (url) => {
    calls.push(url);
    const path = new URL(url).pathname;
    if (path === "/data/irs_eo_bmf_ny/manifest.json") {
      return new Response(served.manifest, { status: 200, headers: headers(served.release) });
    }
    if (path.startsWith("/data/objects/")) {
      const body = byDigest.get(path.slice("/data/objects/".length));
      if (!objectRoute || !body) return new Response("", { status: 404 });
      return new Response(body, { status: 200, headers: headers(null) });
    }
    const name = path.slice("/data/irs_eo_bmf_ny/".length);
    const body = served.shards[name];
    if (!body) return new Response("", { status: 404 });
    const bytes = corrupt === name ? Buffer.from("tampered") : body;
    return new Response(bytes, { status: 200, headers: headers(shardRelease ?? served.release) });
  };
  return { fetchImpl, calls };
}

function registerDir(root) {
  return join(root, SERVED_REGISTERS.irs_eo_bmf_ny.dir);
}

function assertTreeEquals(root, served) {
  const dir = registerDir(root);
  assert.deepEqual(readdirSync(dir).sort(), ["manifest.json", ...Object.keys(served.shards)].sort());
  assert.deepEqual(readFileSync(join(dir, "manifest.json")), served.manifest);
  for (const [name, body] of Object.entries(served.shards)) assert.deepEqual(readFileSync(join(dir, name)), body);
}

test("the served registers are the entity_geo register members the data plane routes", () => {
  const head = readFileSync(join(REPO, "worker/src/lib/data_plane_production_head.mjs"), "utf8");
  for (const [name, register] of Object.entries(SERVED_REGISTERS)) {
    assert.equal(register.dir, `site/data/${name}`);
    assert.match(head, new RegExp(`"data/${name}/manifest\\.json": Object\\.freeze\\(\\{\\s*group: "entity_geo",\\s*datasetId: "${register.datasetId}"`));
  }
});

test("r2-group-head plane is accepted while non-data-plane responses remain refused", async () => {
  await withTempDir("served-register-plane", async (root) => {
    const served = servedRelease();
    const ok = fakeFetch(served, { plane: "r2-group-head" });
    const row = await hydrateServedRegister({ root, register: "irs_eo_bmf_ny", origin: ORIGIN, fetchImpl: ok.fetchImpl });
    assert.equal(row.action, "hydrated");
    assert.equal(row.register, "irs_eo_bmf_ny");
    assertTreeEquals(root, served);

    const bad = fakeFetch(served, { plane: "pages" });
    await assert.rejects(
      () => hydrateServedRegister({ root, register: "irs_eo_bmf_ny", origin: ORIGIN, fetchImpl: bad.fetchImpl }),
      /not served by the data plane/,
    );
  });
});

test("an absent register is restored to exactly the served release", async () => {
  await withTempDir("served-register", async (root) => {
    const served = servedRelease();
    const { fetchImpl } = fakeFetch(served);
    const row = await hydrateServedRegister({ root, register: "irs_eo_bmf_ny", origin: ORIGIN, fetchImpl });
    assert.equal(row.action, "hydrated");
    assert.equal(row.release, RELEASE);
    assert.equal(row.collected_at, COLLECTED_AT);
    assert.deepEqual(row.sources, { local: 0, object: 2, path: 0 });
    assertTreeEquals(root, served);
  });
});

test("the channel path is accepted only when it names the manifest release", async () => {
  await withTempDir("served-register", async (root) => {
    const served = servedRelease();
    const ok = fakeFetch(served, { objectRoute: false });
    const row = await hydrateServedRegister({ root, register: "irs_eo_bmf_ny", origin: ORIGIN, fetchImpl: ok.fetchImpl });
    assert.deepEqual(row.sources, { local: 0, object: 0, path: 2 });
    assertTreeEquals(root, served);
  });
  await withTempDir("served-register", async (root) => {
    const served = servedRelease();
    const moved = fakeFetch(served, { objectRoute: false, shardRelease: "irs-eo-bmf-ny@20261219T000000Z-ffffffffffff" });
    await assert.rejects(
      hydrateServedRegister({ root, register: "irs_eo_bmf_ny", origin: ORIGIN, fetchImpl: moved.fetchImpl }),
      (error) => error.code === "data_condition" && /is not the manifest release/.test(error.message),
    );
    assert.equal(existsSync(registerDir(root)), false);
  });
});

test("a shard whose bytes miss the manifest digest leaves the previous tree untouched", async () => {
  await withTempDir("served-register", async (root) => {
    const old = servedRelease({ collectedAt: "2026-09-01T00:00:00.000Z", release: "irs-eo-bmf-ny@20260901T000000Z-aaaaaaaaaaaa" });
    await hydrateServedRegister({ root, register: "irs_eo_bmf_ny", origin: ORIGIN, fetchImpl: fakeFetch(old).fetchImpl });
    const next = servedRelease();
    const { fetchImpl } = fakeFetch(next, { objectRoute: false, corrupt: "stem-00.json" });
    await assert.rejects(
      hydrateServedRegister({ root, register: "irs_eo_bmf_ny", origin: ORIGIN, fetchImpl }),
      (error) => error.code === "data_condition" && /do not match the served manifest/.test(error.message),
    );
    assertTreeEquals(root, old);
    assert.deepEqual(readdirSync(join(root, "site/data")), ["irs_eo_bmf_ny"]);
  });
});

test("a manifest from another dataset or schema is refused", async () => {
  await withTempDir("served-register", async (root) => {
    const wrongRelease = servedRelease({ release: "nys-dol-contractor-registry@20261215T125235Z-ecdf105e64d4" });
    await assert.rejects(
      hydrateServedRegister({ root, register: "irs_eo_bmf_ny", origin: ORIGIN, fetchImpl: fakeFetch(wrongRelease).fetchImpl }),
      /is not a irs-eo-bmf-ny release/,
    );
    const wrongRegister = servedRelease({ register: "nys_dol_contractor_registry" });
    await assert.rejects(
      hydrateServedRegister({ root, register: "irs_eo_bmf_ny", origin: ORIGIN, fetchImpl: fakeFetch(wrongRegister).fetchImpl }),
      /names register nys_dol_contractor_registry/,
    );
    assert.equal(existsSync(registerDir(root)), false);
  });
});

test("a current tree is left alone, and stale or extra files are replaced", async () => {
  await withTempDir("served-register", async (root) => {
    const served = servedRelease();
    await hydrateServedRegister({ root, register: "irs_eo_bmf_ny", origin: ORIGIN, fetchImpl: fakeFetch(served).fetchImpl });
    const again = fakeFetch(served);
    const current = await hydrateServedRegister({ root, register: "irs_eo_bmf_ny", origin: ORIGIN, fetchImpl: again.fetchImpl });
    assert.equal(current.action, "current");
    assert.equal(again.calls.length, 1, "only the manifest is read when the tree already matches");

    writeFileSync(join(registerDir(root), "ein-ff.json"), "{}");
    writeFileSync(join(registerDir(root), "stem-00.json"), "stale");
    const repaired = await hydrateServedRegister({ root, register: "irs_eo_bmf_ny", origin: ORIGIN, fetchImpl: fakeFetch(served).fetchImpl });
    assert.equal(repaired.action, "hydrated");
    assert.deepEqual(repaired.sources, { local: 1, object: 1, path: 0 });
    assertTreeEquals(root, served);
  });
});

test("a complete local tree collected after the served release is kept", async () => {
  await withTempDir("served-register", async (root) => {
    const local = servedRelease({ collectedAt: "2026-12-18T00:00:00.000Z" });
    await hydrateServedRegister({ root, register: "irs_eo_bmf_ny", origin: ORIGIN, fetchImpl: fakeFetch(local).fetchImpl });
    const row = await hydrateServedRegister({ root, register: "irs_eo_bmf_ny", origin: ORIGIN, fetchImpl: fakeFetch(servedRelease()).fetchImpl });
    assert.equal(row.action, "kept_newer_local");
    assertTreeEquals(root, local);
  });
});

test("only-missing skips a present register without reading the data plane", async () => {
  await withTempDir("served-register", async (root) => {
    mkdirSync(registerDir(root), { recursive: true });
    writeFileSync(join(registerDir(root), "manifest.json"), "{}");
    const { fetchImpl, calls } = fakeFetch(servedRelease());
    const receipt = await hydrateServedRegisters({
      root,
      registers: ["irs_eo_bmf_ny"],
      origin: ORIGIN,
      onlyMissing: true,
      disposableTree: true,
      fetchImpl,
    });
    assert.equal(receipt.schema, RECEIPT_SCHEMA);
    assert.equal(receipt.registers[0].action, "skipped_present");
    assert.equal(calls.length, 0);
    assert.equal(JSON.parse(readFileSync(join(root, ".artifacts/served-register-hydration-receipt.json"), "utf8")).only_missing, true);
  });
});

test("the CLI refuses without --disposable-tree or with an unknown register", () => {
  const script = join(REPO, "tools/hydrate_served_register_release.mjs");
  const bare = spawnSync(process.execPath, [script, "--register", "irs_eo_bmf_ny"], { encoding: "utf8" });
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /--disposable-tree/);
  const unknown = spawnSync(process.execPath, [script, "--disposable-tree", "--register", "nope"], { encoding: "utf8" });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown register 'nope'/);
});
