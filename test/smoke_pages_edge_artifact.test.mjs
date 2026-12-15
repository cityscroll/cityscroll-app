import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createArtifactAssetsStub,
  discoverArtifactRoutes,
  smokePagesEdgeArtifact,
} from "../tools/smoke_pages_edge_artifact.mjs";

function makeFixtureSite(workerSource) {
  const dir = mkdtempSync(join(tmpdir(), "crol-edge-smoke-"));
  mkdirSync(join(dir, "data", "shared_meeting_read_model"), { recursive: true });
  mkdirSync(join(dir, "meetings"), { recursive: true });
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Home</title><body>Home</body>");
  writeFileSync(join(dir, "meetings", "index.html"), "<!doctype html><title>Meetings</title><body>Meetings</body>");
  writeFileSync(
    join(dir, "data", "shared_meeting_read_model.json"),
    JSON.stringify({
      schema: "cityscroll.shared_meeting_read_model.v1",
      shards: [{ path: "shared_meeting_read_model/shard-000.json" }],
    }),
  );
  writeFileSync(
    join(dir, "data", "shared_meeting_read_model", "shard-000.json"),
    JSON.stringify({
      schema: "cityscroll.shared_meeting_read_model_shard.v1",
      rows: [{ meeting_id: "meeting:city_record:20261104028", title: "Sample Hearing" }],
    }),
  );
  writeFileSync(join(dir, "_worker.js"), workerSource);
  return dir;
}

test("createArtifactAssetsStub serves built files and falls back to index.html for absent paths", async () => {
  const dir = makeFixtureSite("export default { async fetch(req, env) { return env.ASSETS.fetch(req); } };");
  try {
    const assets = createArtifactAssetsStub(dir);
    const home = await assets.fetch(new Request("https://cityscroll.org/"));
    assert.equal(home.status, 200);
    assert.match(home.headers.get("content-type") || "", /text\/html/);

    const shard = await assets.fetch(new Request("https://cityscroll.org/data/shared_meeting_read_model.json"));
    assert.equal(shard.status, 200);
    assert.match(shard.headers.get("content-type") || "", /application\/json/);

    // Absent retired JSON returns SPA HTML shell (200 text/html), matching Cloudflare Pages
    const absent = await assets.fetch(new Request("https://cityscroll.org/data/legislative_matter_lookup.json"));
    assert.equal(absent.status, 200);
    assert.match(absent.headers.get("content-type") || "", /text\/html/);
    assert.match(await absent.text(), /<title>Home<\/title>/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("discoverArtifactRoutes finds sample meeting id from sharded read model", () => {
  const dir = makeFixtureSite("export default { async fetch(req, env) { return env.ASSETS.fetch(req); } };");
  try {
    const routes = discoverArtifactRoutes(dir);
    const sample = routes.find((r) => r.label === "meeting-detail-sample");
    assert.ok(sample, "expected sample meeting route to be discovered from shard");
    assert.equal(sample.path, "/meetings/meeting%3Acity_record%3A20261104028/");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("smokePagesEdgeArtifact catches dynamic import of a retired JSON absent from _site (error 1101 class)", async () => {
  const brokenWorker = `
export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/meetings/meeting%3A")) {
      // Simulates the exact retired-lookup dynamic import bug when the file is excluded from _site
      await import("./data/legislative_matter_lookup.json", { with: { type: "json" } });
      return new Response("ok", { status: 200 });
    }
    return env.ASSETS.fetch(request);
  },
};
`;
  const dir = makeFixtureSite(brokenWorker);
  try {
    const report = await smokePagesEdgeArtifact({ siteDir: dir });
    assert.equal(report.ok, false);
    const hit = report.results.find((r) => r.label === "meeting-detail-sample");
    assert.ok(hit && !hit.ok);
    assert.equal(hit.status, 500);
    assert.match(hit.error, /ERR_MODULE_NOT_FOUND|Cannot find module/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("smokePagesEdgeArtifact passes when worker gracefully degrades with offline DATA_PLANE_FETCH", async () => {
  const healthyWorker = `
export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/meetings/meeting%3Acity_record%3A00000000000/") {
      return new Response("<!doctype html><title>Not Found</title>", { status: 404 });
    }
    if (pathname === "/meetings/meeting%3Acity_record%3A20261104028/") {
      // Attempts asset fetch, sees HTML shell, tries DATA_PLANE_FETCH (503), degrades cleanly to 200
      const asset = await env.ASSETS.fetch(new Request("https://cityscroll.org/data/legislative_matter_lookup.json"));
      const ct = asset.headers.get("content-type") || "";
      if (!ct.includes("application/json")) {
        await env.DATA_PLANE_FETCH("https://data.cityscroll.org/data/legislative_matter_lookup.json");
      }
      return new Response("<!doctype html><title>Sample Hearing</title>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
    return env.ASSETS.fetch(request);
  },
};
`;
  const dir = makeFixtureSite(healthyWorker);
  try {
    const report = await smokePagesEdgeArtifact({ siteDir: dir });
    assert.equal(report.ok, true, report.error);
    assert.equal(report.failedCount, 0);
    assert.ok(report.checkedCount >= 12);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
