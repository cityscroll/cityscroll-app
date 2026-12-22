import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadSourceContracts } from "../tools/source_contracts.mjs";
import {
  acquisitionPreparationFailure,
  preparePublishedSourceAcquisitions,
} from "../tools/refresh_published_source_acquisitions.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SOURCE_ID = "nycha-awarded-contracts";
const FETCHED_AT = "2026-12-22T05:24:37.041Z";
const NOW = "2026-12-22T10:30:00.000Z";
const RELEASE = "contracts-nycha-awarded-contracts@20261222T000000Z-d0ff2994b683";
const YEAR_SHA = "d0ff2994b683".padEnd(64, "0");

test("a group-head-served active release is read", async () => {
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
  const ids = new Set(["nycha-awarded-contracts", "oath-trial-calendar", "sbs-certified-business-list"]);
  const registry = {
    contracts: canonical.contracts.filter(({ id }) => ids.has(id)),
    first_class_artifacts: canonical.first_class_artifacts.filter(({ source_contract_id }) => ids.has(source_contract_id)),
  };
  const r2Registry = JSON.parse(readFileSync(join(ROOT, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
  await withTempDir("group-head-refresh-", async (root) => {
    const fetchImpl = async (url) => {
      const href = String(url);
      if (!href.endsWith("/data/nycha_awarded_contracts_snapshot.json")) {
        return new Response("missing", { status: 404 });
      }
      return new Response(body, {
        status: 200,
        headers: {
          "x-cityscroll-data-plane": "r2-group-head",
          "x-cityscroll-data-release": RELEASE,
          etag: `"${digest}"`,
        },
      });
    };
    const rows = await preparePublishedSourceAcquisitions({
      root,
      now: NOW,
      registry,
      r2Registry,
      fetchImpl,
      run: () => ({ status: "succeeded", commands: [] }),
    });
    const nycha = rows.find((row) => row.source_contract_id === SOURCE_ID);
    assert.equal(nycha.status, "not_due");
    assert.equal(nycha.active_release, RELEASE);
    assert.notEqual(nycha.status, "active_release_unreadable");
    assert.equal(acquisitionPreparationFailure([nycha]), null);
  });
});

test("active_release_unreadable fails the preparation step", async () => {
  const canonical = loadSourceContracts();
  const ids = new Set(["nycha-awarded-contracts", "oath-trial-calendar", "sbs-certified-business-list"]);
  const registry = {
    contracts: canonical.contracts.filter(({ id }) => ids.has(id)),
    first_class_artifacts: canonical.first_class_artifacts.filter(({ source_contract_id }) => ids.has(source_contract_id)),
  };
  const r2Registry = JSON.parse(readFileSync(join(ROOT, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
  await withTempDir("unreadable-release-", async (root) => {
    const rows = await preparePublishedSourceAcquisitions({
      root,
      now: NOW,
      registry,
      r2Registry,
      fetchImpl: async () => new Response("missing", {
        status: 404,
        headers: { "x-cityscroll-data-plane": "r2-group-head" },
      }),
      run: () => { throw new Error("an unreadable release must not refresh"); },
    });
    assert.deepEqual(rows.map(({ status }) => status), [
      "active_release_unreadable",
      "active_release_unreadable",
      "active_release_unreadable",
    ]);
    const failure = acquisitionPreparationFailure(rows);
    assert.equal(failure.status, "active_release_unreadable");
  });
});
