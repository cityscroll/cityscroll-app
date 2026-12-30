import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createChannelManifestLoader,
  handleDataPlaneRequest,
} from "../worker/src/lib/data_plane_origin.mjs";
import {
  createLocalObjectStore,
  publishDatasetRelease,
} from "../tools/publish_data_release.mjs";

const COMMIT = "c".repeat(40);
const REGISTRY = JSON.parse(readFileSync(new URL("../ops/first-class-refresh/r2-data-plane-datasets.json", import.meta.url), "utf8"));

function asR2Bucket(localStore) {
  return {
    async get(key) {
      const bytes = await localStore.getBytes(key);
      if (!bytes) return null;
      return {
        body: bytes,
        async json() {
          return JSON.parse(bytes.toString("utf8"));
        },
      };
    },
  };
}

test("the bid openings dataset is registered as one R2-only path owned by the refresh", () => {
  const entry = REGISTRY.datasets.find((dataset) => dataset.dataset_id === "bid-openings");
  assert.deepEqual(entry, {
    dataset_id: "bid-openings",
    tier: "wave3",
    git_commit: false,
    paths: ["site/data/bid-openings"],
    // Its publisher is the scheduled refresh, which is not in this repository.
    owner_files: [],
    // The API's /bid-openings route shares this dataset's name, so the publication
    // check asks for its files here. They read the bid-ledger records.
    served_reader_files: ["capabilities/bid_openings.mjs", "worker/src/bid_openings.mjs", "worker/src/worker.mjs"],
  });
});

test("publishes the captured bid openings through the channel manifest and serves HTTP 200", async (t) => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "cityscroll-bid-openings-r2-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  mkdirSync(path.join(rootDir, "site/data/bid-openings"), { recursive: true });
  const payload = {
    schema: "cityscroll.bid_openings_published.v1",
    channel: "dcas-capture",
    source_read_on: "2026-12-25",
    build_commit: COMMIT,
    counts: { openings: 1, clean: 1, partial: 0, listed: 1, pending: 0, no_longer_listed: 0 },
    openings: [{ schema: "cityscroll.bid_opening.v1", agency: "DCAS", pin: "85726B0012", partial: false }],
    pending: [],
  };
  writeFileSync(path.join(rootDir, "site/data/bid-openings/dcas.json"), `${JSON.stringify(payload)}\n`);

  const store = createLocalObjectStore(path.join(rootDir, "store"));
  const channel = "production";
  const receipt = await publishDatasetRelease({
    rootDir,
    datasetId: "bid-openings",
    paths: ["site/data/bid-openings"],
    store,
    channel,
  });
  assert.equal(receipt.dataset_id, "bid-openings");
  assert.ok(receipt.release_id);

  const env = {
    DATA_PLANE_R2_ENABLED: "true",
    DATA_PLANE_CHANNEL: channel,
    DATA_PLANE: asR2Bucket(store),
  };
  const loadChannel = createChannelManifestLoader({ ttlMs: 0 });
  const response = await handleDataPlaneRequest(
    new Request("https://api.cityscroll.org/data/bid-openings/dcas.json"),
    env,
    { loadChannel },
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-cityscroll-data-plane"), "r2");
  assert.deepEqual(await response.json(), payload);

  const missing = await handleDataPlaneRequest(
    new Request("https://api.cityscroll.org/data/bid-openings/ddc.json"),
    env,
    { loadChannel },
  );
  assert.notEqual(missing?.status, 200);
});
