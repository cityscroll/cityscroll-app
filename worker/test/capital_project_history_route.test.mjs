import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { capitalProjectSlug } from "../../capabilities/capital_projects.mjs";
import { handleDataPlaneRequest } from "../src/lib/data_plane_origin.mjs";

const COMMIT = "c".repeat(40);
const sha = (value) => createHash("sha256").update(value).digest("hex");
const RED_366 = [
  ["202305", 27895366], ["202309", 24395366], ["202401", 24395366], ["202405", 24395366], ["202409", 51067366], ["202501", 44570366],
  ["202505", 44570366], ["202509", 44570094], ["202601", 44570094], ["202605", 44570094], ["202609", 38400822],
].map(([period, total_budget_usd]) => ({ period, managing_agency: "DDC", total_budget_usd }));

function published(projects = [{ fms_id: "RED-366", slug: "RED-366", budgets: RED_366 }, { fms_id: "GOUV/MJR", slug: "GOUV-MJR", budgets: [] }]) {
  const files = { "index.json": { schema: "cityscroll.capital_project_history_index.v1" } };
  for (const project of projects) {
    const name = `shards/${sha(project.slug).slice(0, 2)}.json`;
    files[name] ??= { schema: "cityscroll.capital_project_history_shard.v1", build_commit: COMMIT, read_at: "2026-12-29T07:00:00.000Z", projects: {} };
    files[name].projects[project.slug] = project;
  }
  const objects = new Map();
  const routes = {};
  for (const [name, document] of Object.entries(files)) {
    const text = `${JSON.stringify(document)}\n`;
    objects.set(`objects/${sha(text)}`, text);
    routes[`data/capital-project-history/${name}`] = {
      dataset_id: "capital-project-history", release_id: "capital-project-history-1", object_key: `objects/${sha(text)}`, sha256: sha(text),
      bytes: Buffer.byteLength(text), content_type: "application/json",
    };
  }
  const reads = [];
  return {
    reads,
    manifest: { schema: "cityscroll.data_channel.v1", routes },
    env: {
      DATA_PLANE_ENABLED: "true",
      DATA_PLANE: { get: async (key) => { reads.push(key); return objects.has(key) ? { body: objects.get(key), json: async () => JSON.parse(objects.get(key)) } : null; } },
    },
  };
}

const ask = ({ env, manifest }, path, init) => handleDataPlaneRequest(new Request(`https://api.cityscroll.org${path}`, init), env, { loadChannel: async () => manifest });

test("one capital project's reports are served at its own address from one file", async () => {
  const release = published();
  const response = await ask(release, "/data/capital-project-history/RED-366.json");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /json/);
  const text = await response.text();
  assert.equal(response.headers.get("etag"), `"${sha(text)}"`);
  const document = JSON.parse(text);
  assert.equal(document.build_commit, COMMIT);
  assert.equal(document.schema, "cityscroll.capital_project_history.v1");
  assert.deepEqual(document.budgets, RED_366);
  assert.equal(document.projects, undefined);
  assert.equal(release.reads.length, 1);
  assert.match(response.headers.get("x-cityscroll-data-release"), /^capital-project-history@/);

  const again = await ask(release, "/data/capital-project-history/RED-366.json", { headers: { "if-none-match": response.headers.get("etag") } });
  assert.equal(again.status, 304);
  const head = await ask(release, "/data/capital-project-history/RED-366.json", { method: "HEAD" });
  assert.deepEqual([head.status, await head.text()], [200, ""]);
});

test("the address is the same in lower case and for an id with a slash", async () => {
  const release = published();
  const text = async (name) => (await ask(release, `/data/capital-project-history/${name}.json`)).text();
  assert.equal(await text("red-366"), await text("RED-366"));
  assert.equal(JSON.parse(await text("GOUV-MJR")).fms_id, "GOUV/MJR");
  assert.equal(capitalProjectSlug("GOUV/MJR"), "GOUV-MJR");
});

test("a number with no project is not found, and the release's own files keep their addresses", async () => {
  const release = published();
  const missing = await ask(release, "/data/capital-project-history/NO-SUCH-PROJECT.json");
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, "project_not_found");
  assert.equal((await (await ask(release, "/data/capital-project-history/index.json")).json()).schema, "cityscroll.capital_project_history_index.v1");
  assert.equal(await ask({ ...release, manifest: { ...release.manifest, routes: {} } }, "/data/capital-project-history/RED-366.json"), null);
  assert.equal(await ask(release, "/data/other/RED-366.json"), null);
});
