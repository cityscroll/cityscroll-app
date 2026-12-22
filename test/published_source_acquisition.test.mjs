import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { SERVED_PATH_TARGETS } from "../worker/src/lib/data_plane_production_head.mjs";
import {
  PUBLISHED_ACQUISITION_SOURCES,
  readActivatedDataFile,
} from "../tools/lib/published_source_acquisition.mjs";

const PATH = "site/data/nycha_awarded_contracts_snapshot.json";
const DATASET_ID = "nycha-awarded-contracts-snapshot";
const GROUP_ID = "contracts-nycha-awarded-contracts";
const RELEASE = `${GROUP_ID}@20261222T000000Z-d0ff2994b683`;
const BODY = Buffer.from('{"ok":true}\n');
const DIGEST = createHash("sha256").update(BODY).digest("hex");

function respond({
  plane = "r2-group-head",
  release = RELEASE,
  etag = `"${DIGEST}"`,
  status = 200,
  body = BODY,
} = {}) {
  return async () => new Response(body, {
    status,
    headers: {
      "x-cityscroll-data-plane": plane,
      "x-cityscroll-data-release": release,
      etag,
    },
  });
}

test("NYCHA group member id is the served path target", () => {
  assert.equal(
    SERVED_PATH_TARGETS["data/nycha_awarded_contracts_snapshot.json"].datasetId,
    GROUP_ID,
  );
  assert.equal(PUBLISHED_ACQUISITION_SOURCES["nycha-awarded-contracts"].groupDatasetId, GROUP_ID);
  assert.equal(PUBLISHED_ACQUISITION_SOURCES["oath-trial-calendar"].groupDatasetId, "oath-trial-calendar");
  assert.equal(PUBLISHED_ACQUISITION_SOURCES["sbs-certified-business-list"].groupDatasetId, "sbs-certified-businesses");
});

test("r2 and r2-group-head both read when the release prefix is the registry id or the group member", async () => {
  const registryRelease = `${DATASET_ID}@20260824T120000Z-aaaaaaaaaaaa`;
  for (const plane of ["r2", "r2-group-head"]) {
    const registry = await readActivatedDataFile(PATH, DATASET_ID, {
      fetchImpl: respond({ plane, release: registryRelease }),
    });
    assert.equal(registry?.release, registryRelease, plane);
    const group = await readActivatedDataFile(PATH, DATASET_ID, {
      fetchImpl: respond({ plane, release: RELEASE }),
    });
    assert.equal(group?.release, RELEASE, plane);
    assert.equal(group.digest, DIGEST);
  }
});

test("an unknown plane or release prefix returns null", async () => {
  const plane = await readActivatedDataFile(PATH, DATASET_ID, {
    fetchImpl: respond({ plane: "pages" }),
  });
  assert.equal(plane, null);
  const prefix = await readActivatedDataFile(PATH, DATASET_ID, {
    fetchImpl: respond({ release: "other-dataset@20261222T000000Z-d0ff2994b683" }),
  });
  assert.equal(prefix, null);
  const bare = await readActivatedDataFile(PATH, DATASET_ID, {
    fetchImpl: respond({ release: `${GROUP_ID}@` }),
  });
  assert.equal(bare, null);
});

test("an ETag that is not the decoded sha256 returns null", async () => {
  const weak = await readActivatedDataFile(PATH, DATASET_ID, {
    fetchImpl: respond({ etag: `W/"${DIGEST}"` }),
  });
  assert.equal(weak?.digest, DIGEST);
  const mismatch = await readActivatedDataFile(PATH, DATASET_ID, {
    fetchImpl: respond({ etag: `"${"ab".repeat(32)}"` }),
  });
  assert.equal(mismatch, null);
});
