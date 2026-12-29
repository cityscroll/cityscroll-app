import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import test from "node:test";
import { SERVED_PATH_TARGETS } from "../worker/src/lib/data_plane_production_head.mjs";
import { EMBEDDED_JSON_MODULES } from "../tools/stamp_static_assets.mjs";

// JSON modules the boot graph still reads from a release-group head. Each
// needs its own change (the meetings lens reads a daily release), so each is
// named here and must still be reached; an entry that is no longer reached
// fails until it is removed.
const PENDING_HEAD_READS = Object.freeze({
  "data/meeting_outcomes_snapshot.json": "meetings lens: a daily release, not a build-time registry",
});

const site = path => new URL(`../site/${path}`, import.meta.url);

// Every module the application awaits before it reports itself ready: the
// literal dynamic imports of site/app/main.mjs and their static imports.
// A JSON module on this graph is fetched before any route can render, so a
// stalled read leaves the whole application blank.
function bootJsonModules() {
  const main = readFileSync(site("app/main.mjs"), "utf8");
  const queue = [...main.matchAll(/\bimport\s*\(\s*(["'])([^"']+)\1/g)].map(m => posix.normalize(posix.join("app", m[2])));
  const seen = new Set();
  const json = new Map();
  while (queue.length) {
    const path = queue.shift();
    if (seen.has(path) || !existsSync(site(path))) continue;
    seen.add(path);
    const source = readFileSync(site(path), "utf8");
    for (const [, , spec] of source.matchAll(/(?:\bfrom\s*|^\s*import\s+)(["'])([^"']+)\1/gm)) {
      if (!spec.startsWith(".") && !spec.startsWith("/")) continue;
      const target = posix.normalize(spec.startsWith("/") ? spec.slice(1) : posix.join(posix.dirname(path), spec));
      if (target.endsWith(".json")) json.set(target, path);
      else if (/\.m?js$/.test(target)) queue.push(target);
    }
  }
  return { modules: seen, json };
}

test("application boot reads no JSON module from a release-group head", () => {
  const { modules, json } = bootJsonModules();
  assert.ok(modules.has("app/land.mjs") && modules.size > 100, "the boot graph was not walked");
  const headReads = [...json.keys()].filter(path => SERVED_PATH_TARGETS[path]);
  const unexpected = headReads.filter(path => !EMBEDDED_JSON_MODULES.includes(path) && !PENDING_HEAD_READS[path]);
  assert.deepEqual(unexpected.map(path => `${path} <- ${json.get(path)}`), []);
  for (const path of Object.keys(PENDING_HEAD_READS)) {
    assert.ok(json.has(path) && SERVED_PATH_TARGETS[path], `${path} is no longer a boot head read; drop it from the pending list`);
  }
});

test("the Land procedure registry is embedded in the code it boots with", () => {
  const { json } = bootJsonModules();
  assert.equal(json.get("data/land_procedure_profiles.json"), "land_procedure_profiles.mjs");
  assert.ok(SERVED_PATH_TARGETS["data/land_procedure_profiles.json"], "the registry is no longer a head-served document");
  assert.ok(EMBEDDED_JSON_MODULES.includes("data/land_procedure_profiles.json"));
});
