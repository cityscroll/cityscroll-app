import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { checkBoardGeographySource, SOURCE_CHECK_PATH } from "../tools/check_community_board_geography_source.mjs";

const NOW = new Date("2026-12-24T22:00:00.000Z");
const PUBLISHED = { "5crt-au7u": "2026-11-02T19:40:00.000Z", "872g-cjhh": "2026-11-02T19:34:16.000Z" };

const scratch = [];
after(() => scratch.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function checkout({ lookupVintage = "2026-11-02" } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "board-geography-"));
  scratch.push(root);
  mkdirSync(path.join(root, "site/data"), { recursive: true });
  const lookup = `${JSON.stringify({ boundary_vintage: lookupVintage, generated_at: "2026-12-15T04:53:48.612Z" }, null, 2)}\n`;
  writeFileSync(path.join(root, "site/data/community_board_geography_lookup.json"), lookup);
  const source = (dataset_id) => ({ dataset_id, source_updated_at: PUBLISHED[dataset_id] });
  writeFileSync(path.join(root, "site/data/district_boundaries.json"), JSON.stringify({
    boundary_vintage: "2026-11-02",
    sources: { community_district: source("5crt-au7u"), council_district: source("872g-cjhh") },
  }));
  return { root, lookup, out: path.join(root, SOURCE_CHECK_PATH) };
}
const publisher = (over = {}) => async (url) => {
  const id = String(url).match(/views\/([a-z0-9-]+)\.json$/)[1];
  return Response.json({ rowsUpdatedAt: Date.parse({ ...PUBLISHED, ...over }[id]) / 1000 });
};

test("an unchanged publisher leaves a check bound to the exact lookup", async () => {
  const { root, lookup, out } = checkout();
  await checkBoardGeographySource({ root, fetchImpl: publisher(), now: () => NOW });
  const check = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(check.schema, "cityscroll.source_check.v1");
  assert.equal(check.dataset_id, "community-board-geography");
  assert.equal(check.status, "unchanged");
  assert.equal(check.checked_at, NOW.toISOString());
  assert.equal(check.document_sha256, createHash("sha256").update(lookup).digest("hex"));
  assert.deepEqual(check.sources.map((row) => row.published_at), Object.values(PUBLISHED));
});

test("a newer publisher release is recorded as changed", async () => {
  const { root, out } = checkout();
  await checkBoardGeographySource({ root, fetchImpl: publisher({ "872g-cjhh": "2026-12-20T00:00:00.000Z" }), now: () => NOW });
  assert.equal(JSON.parse(readFileSync(out, "utf8")).status, "changed");
});

test("a lookup built from other boundaries, or a publisher that does not answer, leaves no new check", async () => {
  const old = checkout({ lookupVintage: "2026-05-26" });
  await assert.rejects(checkBoardGeographySource({ root: old.root, fetchImpl: publisher(), now: () => NOW }), /boundary vintage/);
  assert.equal(existsSync(old.out), false);
  const down = checkout();
  await assert.rejects(checkBoardGeographySource({ root: down.root, fetchImpl: async () => new Response("", { status: 503 }), now: () => NOW }), /503/);
  await assert.rejects(checkBoardGeographySource({ root: down.root, fetchImpl: async () => Response.json({}), now: () => NOW }), /no update time/);
  assert.equal(existsSync(down.out), false);
});
