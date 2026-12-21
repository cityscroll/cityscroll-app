import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import { handleDataPlaneRequest } from "../src/lib/data_plane_origin.mjs";
import {
  ACQUIRER_SOURCE_CRONS,
  ACQUIRER_SOURCES,
  MORNING_ACQUISITION_CRON,
  PASSPORT_ACQUISITION_CRON,
  RESIDUAL_RELEASE_FAMILIES,
  dataPlaneAcquirers,
  dataPlaneResidualFamilies,
  describeAcquisitionOwnership,
  readsResidualFamilyFromDataPlane,
  workerAcquires,
  workerAcquisitionPlan,
} from "../src/lib/data_plane_ownership.mjs";
import {
  MEETING_OUTCOMES_KV_KEY,
  meetingOutcomesPublishedSincePrimary,
  refreshMeetingOutcomes,
} from "../src/lib/meeting_outcomes.mjs";
import {
  PRODUCTION_HEAD_SCHEMA,
  RESIDUAL_FAMILY_DOCUMENTS,
  RESIDUAL_MEMBER_SCHEMA,
  SERVED_PATH_TARGETS,
  residualGroupName,
  residualMemberId,
  residualPayloadBytes,
} from "../src/lib/data_plane_production_head.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

function tomlVar(toml, name) {
  const match = new RegExp(`^${name} = "([^"]*)"$`, "m").exec(toml);
  return match ? match[1] : undefined;
}

function tomlCrons(toml) {
  const block = /\[triggers\]\ncrons = \[([^\]]*)\]/.exec(toml);
  return [...block[1].matchAll(/"([^"]+)"/g)].map((row) => row[1]);
}

test("with no switch set the Worker acquires every source and reads no residual family", () => {
  for (const env of [undefined, {}, { DATA_PLANE_ACQUIRERS: "", DATA_PLANE_RESIDUAL_FAMILIES: "" }]) {
    assert.deepEqual(dataPlaneAcquirers(env), { owned: [], unknown: [] });
    assert.deepEqual(dataPlaneResidualFamilies(env), { owned: [], unknown: [] });
    for (const source of ACQUIRER_SOURCES) assert.equal(workerAcquires(env, source), true, source);
    for (const family of RESIDUAL_RELEASE_FAMILIES) assert.equal(readsResidualFamilyFromDataPlane(env, family), false, family);
  }
  assert.deepEqual(workerAcquisitionPlan({}, MORNING_ACQUISITION_CRON), [
    "council-calendar", "land-upcoming-hearings", "staffing-exams", "zap-lookup",
  ]);
  assert.deepEqual(workerAcquisitionPlan({}, PASSPORT_ACQUISITION_CRON), ["passport-public"]);
});

test("every source has exactly one acquirer for every combination of switches", () => {
  for (let mask = 0; mask < 2 ** ACQUIRER_SOURCES.length; mask += 1) {
    const owned = ACQUIRER_SOURCES.filter((_, index) => mask & (1 << index));
    const env = { DATA_PLANE_ACQUIRERS: owned.join(",") };
    const worker = [MORNING_ACQUISITION_CRON, PASSPORT_ACQUISITION_CRON].flatMap((cron) => workerAcquisitionPlan(env, cron));
    assert.deepEqual([...worker, ...dataPlaneAcquirers(env).owned].sort(), [...ACQUIRER_SOURCES], `mask ${mask}`);
    assert.equal(worker.some((source) => owned.includes(source)), false, `mask ${mask}`);
    for (const source of ACQUIRER_SOURCES) assert.equal(workerAcquires(env, source), !owned.includes(source), `${mask}:${source}`);
  }
});

test("an unknown or misspelled name leaves the incumbent running and is reported", () => {
  const env = { DATA_PLANE_ACQUIRERS: " Passport-Public , passport_public,all\nzap-lookup ", DATA_PLANE_RESIDUAL_FAMILIES: "fiscal-subsidies, fiscal" };
  assert.deepEqual(dataPlaneAcquirers(env), { owned: ["passport-public", "zap-lookup"], unknown: ["passport_public", "all"] });
  assert.deepEqual(dataPlaneResidualFamilies(env), { owned: ["fiscal-subsidies"], unknown: ["fiscal"] });
  assert.equal(workerAcquires(env, "council-calendar"), true);
  assert.equal(workerAcquires(env, "not-a-source"), true);
  assert.deepEqual(describeAcquisitionOwnership(env, MORNING_ACQUISITION_CRON), {
    cron: MORNING_ACQUISITION_CRON,
    worker: ["council-calendar", "land-upcoming-hearings", "staffing-exams"],
    data_plane: ["zap-lookup"],
    unknown: ["passport_public", "all"],
  });
});

test("the deployed configuration keeps all four cron triggers and every unit with the incumbent", () => {
  const toml = read("../wrangler.toml");
  assert.deepEqual(tomlCrons(toml), ["0 8 * * *", "0 10 * * *", "0 12 * * *", "0 13 * * *"]);
  assert.equal(tomlVar(toml, "DATA_PLANE_ACQUIRERS"), "council-calendar,land-upcoming-hearings,passport-public");
  assert.equal(tomlVar(toml, "DATA_PLANE_RESIDUAL_FAMILIES"), "attachments-history,buildings-dob-parcels,fiscal-subsidies,geography-boundaries,staffing-payroll-exams");
  for (const cron of new Set(Object.values(ACQUIRER_SOURCE_CRONS))) assert.ok(tomlCrons(toml).includes(cron), cron);
  // Shadow source-record capture stays on while the Worker is the acquirer.
  for (const flag of [
    "CITY_RECORD_SOURCE_RECORD_DUAL_WRITE", "PASSPORT_SOURCE_RECORD_DUAL_WRITE", "CHECKBOOK_SOURCE_RECORD_DUAL_WRITE",
    "LEGISTAR_SOURCE_RECORD_DUAL_WRITE", "PERSON_HUB_SOURCE_RECORD_DUAL_WRITE",
    "ULURP_RECOMMENDATION_PDF_SOURCE_RECORD_DUAL_WRITE", "ULURP_RECOMMENDATION_SOURCE_RECORD_DUAL_WRITE",
    "ZAP_PROJECT_SOURCE_RECORD_DUAL_WRITE", "ENTITY_LINK_DUAL_WRITE",
  ]) assert.equal(tomlVar(toml, flag), "true", flag);
});

test("the scheduled handler gates each moved source on its own switch and gates council-calendar on every window that would acquire it", () => {
  const source = read("../src/worker.mjs");
  const morning = source.slice(source.indexOf('if (event.cron === "0 8 * * *") {\n      logAcquisitionOwnership'), source.indexOf("// 06:00 ET rehearsal"));
  const passport = source.slice(source.indexOf('if (event.cron === "0 12 * * *") {'), source.indexOf("const deferSearchUsageRefresh"));
  const reattempt = source.slice(source.indexOf("async function reattemptMissedMeetingOutcomes"), source.indexOf("function logAcquisitionOwnership"));
  const afternoon = source.slice(source.indexOf("// Council Events acquisition precedes"), source.indexOf("// Hearings use a small read-optimized"));
  assert.ok(morning.length > 0 && passport.length > 0 && reattempt.length > 0 && afternoon.length > 0);
  assert.match(passport, /if \(!workerAcquires\(env, "passport-public"\)\) return;\s+const passportIngest/);
  assert.match(morning, /if \(workerAcquires\(env, "council-calendar"\)\) await runAcquisitionStep\(\{\s+env, sourceContractId: "nyc-council-legistar"/);
  assert.match(morning, /!workerAcquires\(env, "zap-lookup"\) \? null : async \(lookupOptions\)/);
  assert.match(morning, /if \(workerAcquires\(env, "land-upcoming-hearings"\)\) await runAcquisitionStep\(\{[^}]*label: "land upcoming hearings"/);
  assert.match(morning, /if \(workerAcquires\(env, "staffing-exams"\)\) await runAcquisitionStep\(\{[^}]*label: "staffing exams"/);
  assert.match(reattempt, /if \(!workerAcquires\(env, "council-calendar"\)\) \{\s+console\.log\("meeting outcomes re-attempt belongs to the data plane"\);/);
  assert.match(afternoon, /if \(workerAcquires\(env, "council-calendar"\)\) \{\s+await runAcquisitionStep\(\{[^}]*label: "meeting outcomes"/);
  assert.match(afternoon, /acquisition handed to data plane:/);
  for (const name of ACQUIRER_SOURCES) {
    const uses = source.split(`workerAcquires(env, "${name}")`).length - 1;
    assert.equal(uses, name === "council-calendar" ? 3 : 1, `${name} gate count`);
  }
  const rest = source.replace(morning, "").replace(passport, "").replace(reattempt, "").replace(afternoon, "");
  assert.equal(rest.includes("workerAcquires("), false, "no ungated acquisition window remains");
});

const COUNCIL_DAY = Date.UTC(2026, 11, 21);
const PRIOR_MEETING_VIEW = JSON.stringify({
  generated_at: "2026-12-20T08:00:07.000Z",
  records: [{ event_id: "1" }],
});

function meetingOutcomesKv() {
  const values = new Map([[MEETING_OUTCOMES_KV_KEY, PRIOR_MEETING_VIEW]]);
  const puts = [];
  return {
    puts,
    async get(key) { return values.has(key) ? values.get(key) : null; },
    async put(key, value) {
      puts.push(key);
      values.set(key, value);
    },
    async delete(key) { values.delete(key); },
  };
}

function councilScheduledWorker() {
  const source = read("../src/worker.mjs");
  const fetches = [];
  const logs = [];
  const context = {
    Date,
    AbortController,
    AbortSignal,
    Response,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input?.url || String(input);
      fetches.push(url);
      if (url.includes("legistar.com")) {
        return new Response(JSON.stringify({ Message: "forbidden" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    },
    console: {
      log: (...args) => logs.push(args.join(" ")),
      error: (...args) => logs.push(args.join(" ")),
    },
  };
  for (const match of source.matchAll(/import\s+\{([^}]+)\}\s+from\s+"[^"]+";/g)) {
    for (const entry of match[1].split(",").map((name) => name.trim()).filter(Boolean)) {
      const name = entry.split(/\s+as\s+/).at(-1);
      context[name] = async (...args) => {
        if (name === "withWorkerAcquisitionReceipt") return args[3](args[4]?.signal);
        return {};
      };
    }
  }
  context.workerAcquires = workerAcquires;
  context.describeAcquisitionOwnership = describeAcquisitionOwnership;
  context.refreshMeetingOutcomes = refreshMeetingOutcomes;
  context.meetingOutcomesPublishedSincePrimary = meetingOutcomesPublishedSincePrimary;
  vm.runInNewContext(
    source.replace(/^import[\s\S]*?;\s*/gm, "").replace("export default", "globalThis.worker ="),
    context,
  );
  return {
    fetches,
    logs,
    run(cron, env) {
      return context.worker.runScheduled(
        { cron, scheduledTime: COUNCIL_DAY + (cron === "0 13 * * *" ? 13 : cron === "0 10 * * *" ? 10 : 8) * 60 * 60 * 1000 },
        env,
        { waitUntil() {} },
      );
    },
  };
}

test("with council-calendar handed over, the 08:00, 10:00, and 13:00 runs do not fetch Legistar or write the meeting-outcomes key", async () => {
  const worker = councilScheduledWorker();
  const store = meetingOutcomesKv();
  const env = { DATA_PLANE_ACQUIRERS: "council-calendar", LEGISTAR_API_TOKEN: "fixture-token", ALERT_STATE: store };
  for (const cron of ["0 8 * * *", "0 10 * * *", "0 13 * * *"]) {
    await worker.run(cron, env);
  }
  assert.equal(worker.fetches.filter((url) => url.includes("legistar.com")).length, 0);
  assert.equal(store.puts.filter((key) => key === MEETING_OUTCOMES_KV_KEY).length, 0);
  assert.equal(await store.get(MEETING_OUTCOMES_KV_KEY), PRIOR_MEETING_VIEW);
  assert.ok(worker.logs.some((line) => line.startsWith("meeting outcomes re-attempt belongs to the data plane")));
  assert.ok(worker.logs.some((line) => line.startsWith("acquisition handed to data plane:") && line.includes("council-calendar") && line.includes("0 13 * * *")));
  assert.equal(worker.logs.some((line) => /^meeting outcomes:/.test(line) || line.startsWith("meeting outcomes refresh failed")), false);
});

test("with the switch empty, the 08:00 refresh, 10:00 re-attempt, and 13:00 refresh still call Legistar", async () => {
  const worker = councilScheduledWorker();
  const env = { DATA_PLANE_ACQUIRERS: "", LEGISTAR_API_TOKEN: "fixture-token", ALERT_STATE: meetingOutcomesKv() };
  for (const cron of ["0 8 * * *", "0 10 * * *", "0 13 * * *"]) {
    const before = worker.fetches.filter((url) => url.includes("legistar.com")).length;
    await worker.run(cron, env);
    assert.ok(worker.fetches.filter((url) => url.includes("legistar.com")).length > before, cron);
  }
  assert.equal(worker.logs.some((line) => line.includes("belongs to the data plane")), false);
});

test("a 12:00 run touches nothing once the data plane owns PASSPort Public", async () => {
  const { default: worker } = await import("../src/worker.mjs");
  const touched = [];
  const env = new Proxy({ DATA_PLANE_ACQUIRERS: "passport-public" }, {
    get(target, key) {
      if (typeof key === "string" && key !== "DATA_PLANE_ACQUIRERS") touched.push(key);
      return target[key];
    },
  });
  const logs = [];
  const original = console.log;
  console.log = (...args) => logs.push(args.join(" "));
  try {
    await worker.runScheduled({ cron: "0 12 * * *", scheduledTime: Date.UTC(2026, 11, 18, 12) }, env, { waitUntil() {} });
  } finally {
    console.log = original;
  }
  assert.deepEqual(touched, []);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^acquisition handed to data plane: .*"data_plane":\["passport-public"\]/);
});

function residualFixture({ family = "fiscal-subsidies", stem = "tax_lien_sale_summary", payload = { rows: [{ borough: "Bronx", liens: 3 }], note: "naïve" } } = {}) {
  const group = residualGroupName(family);
  const observed = "2026-12-18T07:41:00.000Z";
  const members = RESIDUAL_FAMILY_DOCUMENTS[family].map((name) => {
    const id = residualMemberId(name);
    // The producer's own serialization: one envelope per site document.
    const file = Buffer.from(JSON.stringify({
      schema: RESIDUAL_MEMBER_SCHEMA,
      release_family: family,
      path: `site/data/${name}.json`,
      observed_at: observed,
      payload: name === stem ? payload : { stem: name },
    }));
    const manifest = Buffer.from(JSON.stringify({
      dataset_id: id, schema: RESIDUAL_MEMBER_SCHEMA, observed_at: observed, inputs: [],
      file: { sha256: sha256(file), bytes: file.length },
    }));
    return { id, name, file, manifest, releaseId: `20261218T074100Z-${sha256(manifest).slice(0, 12)}` };
  });
  const descriptor = Buffer.from(JSON.stringify({
    group_name: group,
    group_id: `${group}-gen1`,
    members: members.map((row) => ({ dataset_id: row.id, release_id: row.releaseId, manifest_sha256: sha256(row.manifest) })),
  }));
  const head = Buffer.from(JSON.stringify({
    schema: PRODUCTION_HEAD_SCHEMA, namespace: "production", group_name: group, group_id: `${group}-gen1`,
    generation: 1, epoch: 1, descriptor_sha256: sha256(descriptor),
    members: Object.fromEntries(members.map((row) => [row.id, row.releaseId])),
    objects: [descriptor, ...members.flatMap((row) => [row.manifest, row.file])].map((bytes) => ({ sha256: sha256(bytes), bytes: bytes.length })),
  }));
  const entries = { [`production/heads/${group}.json`]: head, [`production/objects/${sha256(descriptor)}`]: descriptor };
  for (const row of members) {
    entries[`production/objects/${sha256(row.manifest)}`] = row.manifest;
    entries[`production/objects/${sha256(row.file)}`] = row.file;
  }
  return { family, group, stem, payload, entries, member: members.find((row) => row.name === stem), descriptor };
}

function bucket(entries) {
  const reads = [];
  return {
    reads,
    async get(key) {
      reads.push(key);
      const bytes = entries[key];
      if (!bytes) return null;
      return {
        body: bytes,
        async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
      };
    },
  };
}

const residualRequest = (stem, init) => new Request(`https://cityscroll.org/data/${stem}.json`, init);

test("the residual catalog maps 42 documents in five families onto distinct served paths and member ids", () => {
  assert.deepEqual(Object.keys(RESIDUAL_FAMILY_DOCUMENTS).sort(), [...RESIDUAL_RELEASE_FAMILIES]);
  const stems = Object.values(RESIDUAL_FAMILY_DOCUMENTS).flat();
  assert.equal(stems.length, 42);
  assert.equal(new Set(stems).size, stems.length);
  assert.equal(new Set(stems.map(residualMemberId)).size, stems.length);
  const residual = Object.entries(SERVED_PATH_TARGETS).filter(([, target]) => target.residualFamily);
  assert.equal(residual.length, stems.length, "no residual path replaced or was replaced by a cohort path");
  assert.equal(Object.keys(SERVED_PATH_TARGETS).length, residual.length + Object.values(SERVED_PATH_TARGETS).filter((target) => !target.residualFamily).length);
  assert.deepEqual(SERVED_PATH_TARGETS["data/land_project_map_points_receipt.json"], {
    group: "residual_buildings_dob_parcels", datasetId: "land-project-map-points-receipt", residualFamily: "buildings-dob-parcels",
  });
});

test("a published residual head is ignored until the family's switch names it", async () => {
  const fx = residualFixture();
  for (const families of [undefined, "", "geography-boundaries", "fiscal"]) {
    const store = bucket(fx.entries);
    const env = { DATA_PLANE_ENABLED: "true", DATA_PLANE: store, DATA_PLANE_RESIDUAL_FAMILIES: families };
    assert.equal(await handleDataPlaneRequest(residualRequest(fx.stem), env), null, String(families));
    assert.equal(store.reads.some((key) => key.includes("/heads/")), false, "the head is not read while the switch is off");
  }
});

test("with the switch on a residual document is served as the payload's own bytes", async () => {
  const fx = residualFixture();
  const env = { DATA_PLANE_ENABLED: "true", DATA_PLANE: bucket(fx.entries), DATA_PLANE_RESIDUAL_FAMILIES: "fiscal-subsidies" };
  const res = await handleDataPlaneRequest(residualRequest(fx.stem), env);
  const expected = Buffer.from(JSON.stringify(fx.payload));
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), expected);
  assert.equal(res.headers.get("content-length"), String(expected.length));
  assert.equal(res.headers.get("etag"), `"${sha256(fx.member.file)}-payload"`);
  assert.equal(res.headers.get("x-cityscroll-data-plane"), "r2-group-head");
  assert.equal(res.headers.get("x-cityscroll-data-release"), `tax-lien-sale-summary@${fx.member.releaseId}`);

  const head = await handleDataPlaneRequest(residualRequest(fx.stem, { method: "HEAD" }), env);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), null);
  const cached = await handleDataPlaneRequest(residualRequest(fx.stem, { headers: { "if-none-match": res.headers.get("etag") } }), env);
  assert.equal(cached.status, 304);

  // Another family's document keeps the incumbent route under the same switch value.
  assert.equal(await handleDataPlaneRequest(residualRequest("district_boundaries"), env), null);
});

test("with the switch on and no verified head the incumbent route still answers", async () => {
  const fx = residualFixture();
  const headKey = `production/heads/${fx.group}.json`;
  const partial = JSON.parse(fx.entries[headKey].toString("utf8"));
  delete partial.members["dcas-vehicle-auctions"];
  for (const entries of [{}, { ...fx.entries, [headKey]: Buffer.from(JSON.stringify(partial)) }]) {
    const env = { DATA_PLANE_ENABLED: "true", DATA_PLANE: bucket(entries), DATA_PLANE_RESIDUAL_FAMILIES: "fiscal-subsidies" };
    assert.equal(await handleDataPlaneRequest(residualRequest(fx.stem), env), null);
  }
});

test("a verified residual head never serves an envelope it cannot read as this document", async () => {
  const fx = residualFixture();
  const fileKey = `production/objects/${sha256(fx.member.file)}`;
  const envelope = JSON.parse(fx.member.file.toString("utf8"));
  const wrong = {
    "another family": { ...envelope, release_family: "geography-boundaries" },
    "another document": { ...envelope, path: "site/data/dcas_vehicle_auctions.json" },
    "reordered keys": { payload: envelope.payload, schema: envelope.schema, release_family: envelope.release_family, path: envelope.path, observed_at: envelope.observed_at },
    "bare document": envelope.payload,
  };
  for (const [label, body] of Object.entries(wrong)) {
    const env = {
      DATA_PLANE_ENABLED: "true",
      DATA_PLANE: bucket({ ...fx.entries, [fileKey]: Buffer.from(JSON.stringify(body)) }),
      DATA_PLANE_RESIDUAL_FAMILIES: "fiscal-subsidies",
    };
    const res = await handleDataPlaneRequest(residualRequest(fx.stem), env);
    assert.equal(res.status, 503, label);
    assert.equal(res.headers.get("cache-control"), "no-store", label);
    assert.equal((await res.json()).error, "data_plane_object_missing", label);
  }
  // A stored object shorter than its manifest binding is not served, even when
  // what is left still ends like an envelope.
  const short = await handleDataPlaneRequest(residualRequest(fx.stem), {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE: bucket({ ...fx.entries, [fileKey]: fx.member.file.subarray(0, fx.member.file.length - 1) }),
    DATA_PLANE_RESIDUAL_FAMILIES: "fiscal-subsidies",
  });
  assert.equal(short.status, 503);
  const missing = { ...fx.entries };
  delete missing[fileKey];
  const res = await handleDataPlaneRequest(residualRequest(fx.stem), {
    DATA_PLANE_ENABLED: "true", DATA_PLANE: bucket(missing), DATA_PLANE_RESIDUAL_FAMILIES: "fiscal-subsidies",
  });
  assert.equal(res.status, 503);
});

test("residualPayloadBytes returns exact payload bytes and rejects every other shape", () => {
  const family = "geography-boundaries";
  const servedPath = "data/district_boundaries.json";
  const wrap = (payload, extra = {}) => Buffer.from(JSON.stringify({
    schema: RESIDUAL_MEMBER_SCHEMA, release_family: family, path: `site/${servedPath}`, observed_at: "2026-12-18T09:47:00.000Z", payload, ...extra,
  }));
  for (const payload of [{ a: 1 }, [], "text with } and \"payload\":", 0, null, { nested: { payload: "}" }, long: "x".repeat(5000) }]) {
    const out = residualPayloadBytes(wrap(payload), { family, servedPath });
    assert.deepEqual(JSON.parse(Buffer.from(out).toString("utf8")), payload);
    assert.equal(Buffer.from(out).toString("utf8"), JSON.stringify(payload));
  }
  assert.equal(residualPayloadBytes(wrap({ a: 1 }), { family: "fiscal-subsidies", servedPath }), null);
  assert.equal(residualPayloadBytes(wrap({ a: 1 }), { family, servedPath: "data/other.json" }), null);
  assert.equal(residualPayloadBytes(Buffer.from("{}"), { family, servedPath }), null);
  assert.equal(residualPayloadBytes(Buffer.from(wrap("cut").toString("utf8").slice(0, -1)), { family, servedPath }), null);
  assert.equal(residualPayloadBytes("not bytes", { family, servedPath }), null);
});

test("a residual group's head and objects are readable for origin verification whatever the switch says", async () => {
  const fx = residualFixture();
  const env = { DATA_PLANE_ENABLED: "true", DATA_PLANE: bucket(fx.entries) };
  const head = await handleDataPlaneRequest(new Request(`https://cityscroll.org/data/releases/public/${fx.group}/head.json`), env);
  assert.equal(head.status, 200);
  assert.equal((await head.json()).group_name, fx.group);
  const object = await handleDataPlaneRequest(
    new Request(`https://cityscroll.org/data/releases/public/${fx.group}/objects/${sha256(fx.member.file)}`), env);
  assert.equal(object.status, 200);
  assert.deepEqual(Buffer.from(await object.arrayBuffer()), fx.member.file);
});
