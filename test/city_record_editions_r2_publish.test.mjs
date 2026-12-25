import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
const DYCD = "youth-and-community-development";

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

test("publishes agency-year-in-review and vendor-paths through the channel manifest and serves HTTP 200", async (t) => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "cityscroll-editions-r2-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));

  const ayDir = path.join(rootDir, "site/data/agency-year-in-review/2025");
  const vpDir = path.join(rootDir, "site/data/vendor-paths");
  mkdirSync(ayDir, { recursive: true });
  mkdirSync(vpDir, { recursive: true });

  const indexPayload = {
    schema: "cityscroll.agency_year_index.v1",
    build_commit: COMMIT,
    year: 2025,
    status: "open",
    agencies: [{ agency_id: DYCD, year: 2025 }],
  };
  const agencyPayload = {
    schema: "cityscroll.agency_year_object.v1",
    build_commit: COMMIT,
    agency_id: DYCD,
    year: 2025,
  };
  const summaryPayload = {
    schema: "cityscroll.vendor_paths_summary.v1",
    build_commit: COMMIT,
    source_read_on: "2026-12-24",
    lines_of_work: [{ id: "all" }],
  };

  writeFileSync(path.join(rootDir, "site/data/agency-year-in-review/2025.json"), JSON.stringify(indexPayload));
  writeFileSync(path.join(ayDir, `${DYCD}.json`), JSON.stringify(agencyPayload));
  writeFileSync(path.join(vpDir, "summary.json"), JSON.stringify(summaryPayload));

  const store = createLocalObjectStore(path.join(rootDir, "store"));
  const channel = "production";
  await publishDatasetRelease({
    rootDir,
    datasetId: "agency-year-in-review",
    paths: ["site/data/agency-year-in-review"],
    store,
    channel,
  });
  await publishDatasetRelease({
    rootDir,
    datasetId: "vendor-paths",
    paths: ["site/data/vendor-paths"],
    store,
    channel,
  });

  const env = {
    DATA_PLANE_R2_ENABLED: "true",
    DATA_PLANE_CHANNEL: channel,
    DATA_PLANE: asR2Bucket(store),
  };
  const loadChannel = createChannelManifestLoader({ ttlMs: 0 });

  const indexRes = await handleDataPlaneRequest(
    new Request("https://api.cityscroll.org/data/agency-year-in-review/2025.json"),
    env,
    { loadChannel },
  );
  assert.equal(indexRes.status, 200);
  assert.equal(indexRes.headers.get("x-cityscroll-data-plane"), "r2");
  const indexBody = await indexRes.json();
  assert.equal(indexBody.build_commit, COMMIT);
  assert.equal(indexBody.year, 2025);
  assert.equal(indexBody.agencies[0].agency_id, DYCD);

  const agencyRes = await handleDataPlaneRequest(
    new Request(`https://api.cityscroll.org/data/agency-year-in-review/2025/${DYCD}.json`),
    env,
    { loadChannel },
  );
  assert.equal(agencyRes.status, 200);
  assert.equal(agencyRes.headers.get("x-cityscroll-data-plane"), "r2");
  assert.equal((await agencyRes.json()).agency_id, DYCD);

  const vpRes = await handleDataPlaneRequest(
    new Request("https://api.cityscroll.org/data/vendor-paths/summary.json"),
    env,
    { loadChannel },
  );
  assert.equal(vpRes.status, 200);
  assert.equal(vpRes.headers.get("x-cityscroll-data-plane"), "r2");
  assert.equal((await vpRes.json()).build_commit, COMMIT);
});
