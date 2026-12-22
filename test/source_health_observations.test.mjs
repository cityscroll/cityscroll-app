import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { loadSourceContracts } from "../tools/source_contracts.mjs";
import {
  buildSourceHealthObservations,
  loadWatchdogSourceHealthInputs,
} from "../tools/source_health_observations.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

const SOURCE_ID = "nycha-awarded-contracts";
const FETCHED_AT = "2026-12-22T05:24:37.041Z";
const WATCHDOG_AT = "2026-12-22T10:30:00.000Z";
const RELEASE = "contracts-nycha-awarded-contracts@20261222T000000Z-d0ff2994b683";
const YEAR_SHA = "d0ff2994b683".padEnd(64, "0");

test("a group-head NYCHA release from 2026-12-22 is CURRENT at the 10:30Z watchdog", async () => {
  const payload = {
    schema: "cityscroll.nycha_awarded_contracts_snapshot.v1",
    count: 1,
    rows: [{}],
    feed: {
      state: "live",
      fetched_at: FETCHED_AT,
      years: [{ year: 2026, bytes: 12, sha256: YEAR_SHA }],
    },
  };
  const body = Buffer.from(JSON.stringify(payload));
  const digest = createHash("sha256").update(body).digest("hex");
  const canonical = loadSourceContracts();
  const registry = {
    contracts: canonical.contracts.filter(({ id }) => id === SOURCE_ID),
    first_class_artifacts: canonical.first_class_artifacts.filter(({ source_contract_id }) => source_contract_id === SOURCE_ID),
  };
  await withTempDir("nycha-group-head-", async (root) => {
    const fetchImpl = async () => new Response(body, {
      status: 200,
      headers: {
        "x-cityscroll-data-plane": "r2-group-head",
        "x-cityscroll-data-release": RELEASE,
        etag: `"${digest}"`,
      },
    });
    const inputs = await loadWatchdogSourceHealthInputs(root, registry, {
      fetchImpl,
      sourceId: SOURCE_ID,
    });
    const observed = buildSourceHealthObservations(registry, {
      ...inputs,
      asOf: WATCHDOG_AT,
      schedulerHeartbeats: [{
        observed_at: WATCHDOG_AT,
        status: "succeeded",
        run_id: "source-freshness-watchdog:2026-12-22T10:30:00.000Z",
      }],
    }).observations.find((row) => row.source_id === SOURCE_ID);
    assert.equal(observed.freshness_watchdog.status, "CURRENT");
    assert.deepEqual(observed.freshness_watchdog.reason_codes, []);
    assert.equal(observed.freshness_watchdog.acquisition.observed_at, FETCHED_AT);
  });
});
