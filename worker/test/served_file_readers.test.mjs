// A Worker that fetches its own site's address is answered by the site build, not by the published copy a
// resident gets there. On December 31, 2026 the rules tool answered from a file four days newer than the one served.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

import { rowsForCompiledQuery } from "../src/lib/compile.mjs";
import { readServedJson } from "../src/lib/data_plane_json.mjs";
import { CHANNEL_SCHEMA } from "../src/lib/data_plane_manifest.mjs";

const SOURCES = new URL("../src/", import.meta.url);
/** The one reader that asks the site's address, after the data store has said it does not hold the file. */
const READER = "lib/data_plane_json.mjs";
/** The row dates compare the site build's copy with the published one, so they ask for it on purpose. */
const COMPARES_BOTH = "record_dates.mjs";

const files = readdirSync(SOURCES, { recursive: true }).filter((name) => name.endsWith(".mjs") && !name.startsWith("data/"));

/** Every fetch in a file whose address is the site's own, by the text of its first argument and the constants it names. */
export function siteFetches(source) {
  const constants = new Map([...source.matchAll(/const (\w+) = (["`])(.*?)\2;/g)].map(([, name, , value]) => [name, value]));
  const locals = new Map([...source.matchAll(/const (\w+) = (?:new URL\()?`(.*?)`/g)].map(([, name, value]) => [name, value]));
  const resolved = (text, depth = 0) => (depth > 4 ? text : text.replace(/\$\{(\w+)\}/g, (whole, name) => (
    constants.has(name) || locals.has(name) ? resolved(constants.get(name) ?? locals.get(name), depth + 1) : whole)));
  return [...source.matchAll(/(?<![\w.])(?:fetch|fetchImpl)\(\s*(`[^`]*`|"[^"]*"|\w+)/g)].map(([, argument]) => (
    /^[`"]/.test(argument) ? resolved(argument.slice(1, -1)) : resolved(constants.get(argument) ?? locals.get(argument) ?? "")
  )).filter((address) => /^https:\/\/cityscroll\.org(?:\/|$|\$)/.test(address));
}

/** Calls that are given one of the site's data addresses by name and are not the two readers of the store. */
export function handedToOthers(source) {
  const names = [...source.matchAll(/const (\w+) = "https:\/\/cityscroll\.org\/data\/[^"]+"/g)].map(([, name]) => name);
  return names.flatMap((name) => [...source.matchAll(new RegExp(`(\\w+)\\(\\s*(?:env,\\s*)?${name}\\b`, "g"))])
    .filter(([, callee]) => !["readServedJson", "readDataPlaneJson"].includes(callee)).map(([whole]) => whole);
}

test("a data address is handed only to a reader that asks the data store", () => {
  const found = files.flatMap((name) => handedToOthers(readFileSync(new URL(name, SOURCES), "utf8")).map((call) => `${name}: ${call}`));
  assert.deepEqual(found, []);
  assert.equal(handedToOthers('const MODEL = "https://cityscroll.org/data/a.json";\nconst read = (url) => fetch(url);\nawait read(MODEL);').length, 1);
});

test("no reader fetches the site's own address directly", () => {
  const found = files.filter((name) => name !== READER && name !== COMPARES_BOTH)
    .flatMap((name) => siteFetches(readFileSync(new URL(name, SOURCES), "utf8")).map((address) => `${name}: ${address}`));
  assert.deepEqual(found, [], "read a served file with readServedJson");
});

test("the check finds a direct read however its address is put together", () => {
  assert.equal(siteFetches('const A = "https://cityscroll.org/data/a.json";\nawait fetch(A, {});').length, 1);
  assert.equal(siteFetches('const O = "https://cityscroll.org";\nawait fetchImpl(`${O}${path}`);').length, 1);
  assert.equal(siteFetches('const url = `https://cityscroll.org${path}`;\nawait fetch(url);').length, 1);
  assert.equal(siteFetches('const url = `https://data.cityofnewyork.us/${id}`;\nawait fetch(url);').length, 0);
});

const PATH = "data/award_registration_dwell_lookup.json";
let channel = 0;
function storeWith(routes, objects = {}) {
  const name = `served-readers-${channel += 1}`;
  return { DATA_PLANE_ENABLED: "true", DATA_PLANE_CHANNEL: name, DATA_PLANE: { get: async (key) => (
    key === `channels/${name}.json` ? { json: async () => ({ schema: CHANNEL_SCHEMA, channel: name, routes }) } : objects[key] ? { body: objects[key] } : null
  ) } };
}
const route = (body) => ({ dataset_id: "d", release_id: "r", object_key: "objects/x", sha256: "a".repeat(64), bytes: body.length, content_type: "application/json" });

test("a served file comes from the data store, and from the site only when the store does not hold it", async () => {
  const asked = [];
  const fetchImpl = async (url) => { asked.push(url); return Response.json({ copy: "site build" }); };
  const body = '{"copy":"published"}';
  assert.deepEqual(await readServedJson(storeWith({ [PATH]: route(body) }, { "objects/x": body }), `/${PATH}`, { fetchImpl }), { copy: "published" });
  assert.deepEqual(asked, []);
  assert.deepEqual(await readServedJson(storeWith({}), "/data/code_provision_watch_events.json", { fetchImpl }), { copy: "site build" });
  assert.deepEqual(asked, ["https://cityscroll.org/data/code_provision_watch_events.json"]);
});

test("a store that fails, or says nothing of a published file, is not covered by the site's copy", async () => {
  const fetchImpl = async () => { throw new Error("the site was asked"); };
  await assert.rejects(readServedJson(storeWith({ [PATH]: route("{}") }), `/${PATH}`, { fetchImpl }), /served file 503/);
  const silent = { DATA_PLANE_ENABLED: "true", DATA_PLANE: { get: async () => null } };
  await assert.rejects(readServedJson(silent, "/data/rules_domain_observations.json", { fetchImpl }), (error) => !/site was asked/.test(error.message));
});

test("a saved watch over one of the site's own files reads the published copy", async () => {
  const body = '[{"alert_id":"published"}]';
  const env = storeWith({ "data/district_weekly_digests.json": route(body) }, { "objects/x": body });
  const rows = await rowsForCompiledQuery({ url: "https://cityscroll.org/data/district_weekly_digests.json", idField: "alert_id", params: {} }, env,
    async () => { throw new Error("the site was asked"); });
  assert.deepEqual(rows, [{ alert_id: "published" }]);
});
