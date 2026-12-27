import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { contentAddressedEntry } from "./build_worker_route_read_models.mjs";
import {
  ROUTE_MANIFEST_KEYS,
  ROUTE_PUBLICATION_STATE_KEY,
  publishRouteReadModels,
} from "./lib/worker_route_publication.mjs";

function fixture(version = "generation-1", nearRows = [{ id: "near-1" }]) {
  const dir = mkdtempSync(join(tmpdir(), "route-publication-fixture-"));
  const near = contentAddressedEntry("near-you", "borough:Queens:meetings", {
    schema_version: 1, kind: "near-you", slice_id: "borough:Queens", lens: "meetings",
    activity: { records: { meetings: Object.fromEntries(nearRows.map((row) => [row.id, row])) } },
  });
  const meeting = contentAddressedEntry("meetings", "2026-10", {
    schema_version: 1, kind: "meetings", month: "2026-10", rows: [{ meeting_id: "meeting:1" }],
  });
  writeFileSync(join(dir, "near-you.bulk.json"), JSON.stringify([near]));
  writeFileSync(join(dir, "meetings.bulk.json"), JSON.stringify([meeting]));
  writeFileSync(join(dir, "near-you.manifest.json"), JSON.stringify({
    schema_version: 1, kind: "near-you", version, slices: { "borough:Queens:meetings": near.key },
  }));
  writeFileSync(join(dir, "meetings.manifest.json"), JSON.stringify({
    schema_version: 1, kind: "meetings", version, slices: { "2026-10": meeting.key },
    id_to_slice: { "meeting:1": meeting.key },
  }));
  writeFileSync(join(dir, "route-read-model-receipt.json"), JSON.stringify({
    version, generated_at: "2026-10-08T00:00:00Z",
  }));
  return dir;
}

function fakeWrangler({ failAtPut = null, failAfterApplyAtPut = null } = {}) {
  const values = new Map();
  const calls = [];
  let puts = 0;
  let failed = false;
  return {
    values,
    calls,
    async invoke(args) {
      calls.push([...args]);
      if (args.slice(0, 4).join(" ") === `kv key get ${ROUTE_PUBLICATION_STATE_KEY}`) {
        return { stdout: values.get(ROUTE_PUBLICATION_STATE_KEY) || "" };
      }
      puts += 1;
      if (!failed && puts === failAtPut) {
        failed = true;
        throw new Error("injected publication failure");
      }
      if (args[1] === "bulk") {
        for (const row of JSON.parse(readFileSync(args[3], "utf8"))) values.set(row.key, row.value);
      } else if (args[1] === "key" && args[2] === "put") {
        const path = args[args.indexOf("--path") + 1];
        values.set(args[3], readFileSync(path, "utf8"));
      }
      if (!failed && puts === failAfterApplyAtPut) {
        failed = true;
        throw new Error("injected publication response loss");
      }
      return { stdout: "" };
    },
  };
}

test("an identical code-only release performs no route or manifest puts", async () => {
  const dir = fixture();
  const remote = fakeWrangler();
  try {
    const first = await publishRouteReadModels({ routeDir: dir, invoke: remote.invoke });
    assert.deepEqual(first.attempted, { kv_reads: 1, route_key_puts: 2, manifest_puts: 2, state_puts: 1 });
    assert.deepEqual(first.confirmed, { route_key_puts: 2, manifest_puts: 2, state_puts: 1 });
    assert.equal(first.confirmed.route_key_puts, 2);
    assert.equal(first.confirmed.manifest_puts, 2);
    const callsAfterFirst = remote.calls.length;

    // Incidental receipt time is not part of the deterministic content version.
    writeFileSync(join(dir, "route-read-model-receipt.json"), JSON.stringify({
      version: "generation-1", generated_at: "2026-10-08T23:59:59Z",
    }));
    const second = await publishRouteReadModels({ routeDir: dir, invoke: remote.invoke });
    assert.equal(second.decision, "unchanged-content");
    assert.deepEqual(second.attempted, { kv_reads: 1, route_key_puts: 0, manifest_puts: 0, state_puts: 0 });
    assert.deepEqual(second.confirmed, { route_key_puts: 0, manifest_puts: 0, state_puts: 0 });
    assert.equal(remote.calls.length, callsAfterFirst + 1, "second publication performs only the state read");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every provider operation uses the configured ALERT_STATE binding", async () => {
  const dir = fixture();
  const remote = fakeWrangler();
  try {
    await publishRouteReadModels({ routeDir: dir, invoke: remote.invoke, configPath: "worker/custom.toml" });
    for (const args of remote.calls) {
      const binding = args.indexOf("--binding");
      assert.deepEqual(args.slice(binding, binding + 5), ["--binding", "ALERT_STATE", "--remote", "--config", "worker/custom.toml"]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const [label, response] of [
  ["plain 404", "404 Not Found"],
  ["colored provider 404", "\u001b[31mERROR\u001b[0m Failed to fetch /values/route-read-model%3Apublication-state%3Av1 - 404: Not Found\u001b[0m"],
]) {
  test(`Wrangler's ${label} for the new state key is first-publication absence`, async () => {
    const dir = fixture();
    let first = true;
    const remote = fakeWrangler();
    const invoke = async (args) => {
      if (first && args.slice(0, 4).join(" ") === `kv key get ${ROUTE_PUBLICATION_STATE_KEY}`) {
        first = false;
        const error = new Error(`wrangler exited 1: ${response}`);
        error.status = 1;
        error.stdout = "";
        error.stderr = response;
        throw error;
      }
      return remote.invoke(args);
    };
    try {
      const result = await publishRouteReadModels({ routeDir: dir, invoke });
      assert.equal(result.decision, "state-missing-republish");
      assert.equal(result.confirmed.state_puts, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("Wrangler's exact missing-value outputs start the first publication", async () => {
  for (const missing of [
    { stdout: "Value not found\n" },
    { error: "A request to the Cloudflare API failed [code: 10009]" },
  ]) {
    const dir = fixture();
    const remote = fakeWrangler();
    let first = true;
    try {
      const result = await publishRouteReadModels({
        routeDir: dir,
        invoke: async (args) => {
          if (first && args.slice(0, 4).join(" ") === `kv key get ${ROUTE_PUBLICATION_STATE_KEY}`) {
            first = false;
            if (missing.stdout) return { stdout: missing.stdout };
            const error = new Error(`wrangler exited 1: ${missing.error}`);
            error.status = 1;
            error.stderr = missing.error;
            throw error;
          }
          return remote.invoke(args);
        },
      });
      assert.equal(result.decision, "state-missing-republish");
      assert.equal(result.confirmed.state_puts, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("state reads preserve authentication and non-404 provider failures", async () => {
  const dir = fixture();
  try {
    for (const [status, message] of [[1, "401 Unauthorized"], [1, "403 Forbidden"], [2, "network timeout"], [2, "404: Not Found"]]) {
      await assert.rejects(
        () => publishRouteReadModels({
          routeDir: dir,
          invoke: async () => {
            const error = new Error(`wrangler exited ${status}: ${message}`);
            error.status = status;
            error.stderr = message;
            throw error;
          },
        }),
        (error) => {
          assert.match(error.message, new RegExp(message.split(" ")[0]));
          assert.deepEqual(error.publication_receipt.attempted, {
            kv_reads: 1, route_key_puts: 0, manifest_puts: 0, state_puts: 0,
          });
          assert.deepEqual(error.publication_receipt.confirmed, {
            route_key_puts: 0, manifest_puts: 0, state_puts: 0,
          });
          return true;
        },
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing-state detection rejects nearby provider failures", async () => {
  const dir = fixture();
  try {
    for (const message of ["namespace not found [code: 10009x]", "API request failed: 404 Unauthorized", "API request failed: 404: Unauthorized"]) {
      await assert.rejects(() => publishRouteReadModels({
        routeDir: dir,
        invoke: async () => {
          const error = new Error(`wrangler exited 1: ${message}`);
          error.status = 1;
          error.stderr = message;
          throw error;
        },
      }), /wrangler exited 1/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed write never advances state and an exact retry completes safely", async () => {
  const baseline = fixture();
  const changed = fixture("generation-2", [{ id: "near-2" }]);
  const remote = fakeWrangler();
  try {
    await publishRouteReadModels({ routeDir: baseline, invoke: remote.invoke });
    const prior = remote.values.get(ROUTE_PUBLICATION_STATE_KEY);
    const failing = fakeWrangler({ failAtPut: 2 });
    failing.values.set(ROUTE_PUBLICATION_STATE_KEY, prior);
    failing.values.set(ROUTE_MANIFEST_KEYS.nearYou, remote.values.get(ROUTE_MANIFEST_KEYS.nearYou));
    failing.values.set(ROUTE_MANIFEST_KEYS.meetings, remote.values.get(ROUTE_MANIFEST_KEYS.meetings));
    await assert.rejects(
      () => publishRouteReadModels({ routeDir: changed, invoke: failing.invoke }),
      (error) => {
        assert.deepEqual(error.publication_receipt.planned, {
          kv_reads: 1, route_key_puts: 1, manifest_puts: 2, state_puts: 1,
        });
        assert.deepEqual(error.publication_receipt.attempted, {
          kv_reads: 1, route_key_puts: 1, manifest_puts: 1, state_puts: 0,
        });
        assert.deepEqual(error.publication_receipt.confirmed, {
          route_key_puts: 1, manifest_puts: 0, state_puts: 0,
        });
        assert.equal(error.publication_receipt.state_advanced, false);
        return true;
      },
    );
    assert.equal(failing.values.get(ROUTE_PUBLICATION_STATE_KEY), prior);
    assert.equal(failing.values.get(ROUTE_MANIFEST_KEYS.nearYou), remote.values.get(ROUTE_MANIFEST_KEYS.nearYou));
    assert.equal(failing.values.get(ROUTE_MANIFEST_KEYS.meetings), remote.values.get(ROUTE_MANIFEST_KEYS.meetings));
    const retried = await publishRouteReadModels({ routeDir: changed, invoke: failing.invoke });
    assert.deepEqual(retried.attempted, { kv_reads: 1, route_key_puts: 1, manifest_puts: 2, state_puts: 1 });
    assert.deepEqual(retried.confirmed, { route_key_puts: 1, manifest_puts: 2, state_puts: 1 });
    assert.equal(retried.confirmed.state_puts, 1);
    assert.notEqual(failing.values.get(ROUTE_PUBLICATION_STATE_KEY), prior);
    assert.equal(failing.values.get(ROUTE_MANIFEST_KEYS.nearYou), readFileSync(join(changed, "near-you.manifest.json"), "utf8"));
    assert.equal(failing.values.get(ROUTE_MANIFEST_KEYS.meetings), readFileSync(join(changed, "meetings.manifest.json"), "utf8"));
  } finally {
    rmSync(baseline, { recursive: true, force: true });
    rmSync(changed, { recursive: true, force: true });
  }
});

const FAILURE_BOUNDARIES = [
  {
    name: "bulk before apply",
    put: 1,
    afterApply: false,
    attempted: { kv_reads: 1, route_key_puts: 1, manifest_puts: 0, state_puts: 0 },
    confirmed: { route_key_puts: 0, manifest_puts: 0, state_puts: 0 },
    stateAdvanced: false,
  },
  {
    name: "bulk after apply",
    put: 1,
    afterApply: true,
    attempted: { kv_reads: 1, route_key_puts: 1, manifest_puts: 0, state_puts: 0 },
    confirmed: { route_key_puts: 0, manifest_puts: 0, state_puts: 0 },
    stateAdvanced: false,
  },
  {
    name: "first manifest before apply",
    put: 2,
    afterApply: false,
    attempted: { kv_reads: 1, route_key_puts: 1, manifest_puts: 1, state_puts: 0 },
    confirmed: { route_key_puts: 1, manifest_puts: 0, state_puts: 0 },
    stateAdvanced: false,
  },
  {
    name: "first manifest after apply",
    put: 2,
    afterApply: true,
    attempted: { kv_reads: 1, route_key_puts: 1, manifest_puts: 1, state_puts: 0 },
    confirmed: { route_key_puts: 1, manifest_puts: 0, state_puts: 0 },
    stateAdvanced: false,
  },
  {
    name: "second manifest after apply",
    put: 3,
    afterApply: true,
    attempted: { kv_reads: 1, route_key_puts: 1, manifest_puts: 2, state_puts: 0 },
    confirmed: { route_key_puts: 1, manifest_puts: 1, state_puts: 0 },
    stateAdvanced: false,
  },
  {
    name: "state before apply",
    put: 4,
    afterApply: false,
    attempted: { kv_reads: 1, route_key_puts: 1, manifest_puts: 2, state_puts: 1 },
    confirmed: { route_key_puts: 1, manifest_puts: 2, state_puts: 0 },
    stateAdvanced: null,
  },
  {
    name: "state after apply with response loss",
    put: 4,
    afterApply: true,
    attempted: { kv_reads: 1, route_key_puts: 1, manifest_puts: 2, state_puts: 1 },
    confirmed: { route_key_puts: 1, manifest_puts: 2, state_puts: 0 },
    stateAdvanced: null,
    retryUnchanged: true,
  },
];

for (const boundary of FAILURE_BOUNDARIES) {
  test(`failure receipt and retry are truthful at the ${boundary.name} boundary`, async () => {
    const baseline = fixture();
    const changed = fixture("generation-2", [{ id: "near-2" }]);
    const seeded = fakeWrangler();
    try {
      await publishRouteReadModels({ routeDir: baseline, invoke: seeded.invoke });
      const prior = seeded.values.get(ROUTE_PUBLICATION_STATE_KEY);
      const failing = fakeWrangler(boundary.afterApply
        ? { failAfterApplyAtPut: boundary.put }
        : { failAtPut: boundary.put });
      // The retry provider is a new store. Seed the complete baseline, not
      // only its state and manifests, before checking retained payloads.
      for (const [key, value] of seeded.values) failing.values.set(key, value);

      await assert.rejects(
        () => publishRouteReadModels({ routeDir: changed, invoke: failing.invoke }),
        (error) => {
          assert.deepEqual(error.publication_receipt.planned, {
            kv_reads: 1, route_key_puts: 1, manifest_puts: 2, state_puts: 1,
          });
          assert.deepEqual(error.publication_receipt.attempted, boundary.attempted);
          assert.deepEqual(error.publication_receipt.confirmed, boundary.confirmed);
          assert.equal(error.publication_receipt.state_advanced, boundary.stateAdvanced);
          return true;
        },
      );

      if (boundary.retryUnchanged) {
        assert.notEqual(failing.values.get(ROUTE_PUBLICATION_STATE_KEY), prior);
      } else {
        assert.equal(failing.values.get(ROUTE_PUBLICATION_STATE_KEY), prior);
      }

      const retried = await publishRouteReadModels({ routeDir: changed, invoke: failing.invoke });
      if (boundary.retryUnchanged) {
        assert.equal(retried.decision, "unchanged-content");
        assert.deepEqual(retried.attempted, { kv_reads: 1, route_key_puts: 0, manifest_puts: 0, state_puts: 0 });
        assert.deepEqual(retried.confirmed, { route_key_puts: 0, manifest_puts: 0, state_puts: 0 });
      } else {
        assert.equal(retried.decision, "changed-content");
        assert.deepEqual(retried.attempted, { kv_reads: 1, route_key_puts: 1, manifest_puts: 2, state_puts: 1 });
        assert.deepEqual(retried.confirmed, { route_key_puts: 1, manifest_puts: 2, state_puts: 1 });
        assert.equal(retried.state.content_version, JSON.parse(failing.values.get(ROUTE_PUBLICATION_STATE_KEY)).content_version);
      }
      assert.match(JSON.parse(failing.values.get(ROUTE_PUBLICATION_STATE_KEY)).content_version, /^sha256:[a-f0-9]{64}$/);
      assert.equal(failing.values.get(ROUTE_MANIFEST_KEYS.nearYou), readFileSync(join(changed, "near-you.manifest.json"), "utf8"));
      assert.equal(failing.values.get(ROUTE_MANIFEST_KEYS.meetings), readFileSync(join(changed, "meetings.manifest.json"), "utf8"));
    } finally {
      rmSync(baseline, { recursive: true, force: true });
      rmSync(changed, { recursive: true, force: true });
    }
  });
}

test("a supplied prior state avoids an unissued KV read", async () => {
  const dir = fixture();
  const remote = fakeWrangler();
  try {
    const first = await publishRouteReadModels({ routeDir: dir, invoke: remote.invoke });
    const before = remote.calls.length;
    const result = await publishRouteReadModels({ routeDir: dir, invoke: remote.invoke, previousState: first.state });
    assert.equal(result.decision, "unchanged-content");
    assert.deepEqual(result.attempted, { kv_reads: 0, route_key_puts: 0, manifest_puts: 0, state_puts: 0 });
    assert.equal(remote.calls.length, before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("retention counts protect shared slices and rollback without pruning keys", async () => {
  const remote = fakeWrangler();
  for (const id of [1, 2, 3]) {
    const dir = fixture("version-" + id, [{ id: "near-" + id }]);
    try {
      const result = await publishRouteReadModels({ routeDir: dir, invoke: remote.invoke });
      assert.deepEqual(result.retention, {
        active_keys: 2, rollback_only_keys: id === 1 ? 0 : 1, newly_unreferenced_keys: id === 3 ? 1 : 0,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  assert.equal(remote.calls.some(args => args.includes("delete") || args.includes("list")), false);
});
