#!/usr/bin/env node
/**
 * Materialize official profile records:
 *   - eLobbyist (fmf3-knd8) reports that name an official, with Council funding
 *   - CFB contributions (rjkp-yttg) Donor → Official recipient
 *
 * Flywheel gates: usefulness ≥ 30% and reviewed precision ≥ 95%.
 *
 *   node tools/build_official_influence.mjs
 *   node tools/build_official_influence.mjs --fixture
 *   node tools/build_official_influence.mjs --check
 *   node tools/build_official_influence.mjs --lobby-only [--lobby-dir DIR --funding-dir DIR --out-dir DIR --hub FILE]
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { spawnSync } from "node:child_process";
import {
  buildLobbyInfluenceLookup,
  LOBBY_ORGANIZATION_LIMIT,
  LOBBY_SCHEMA_VERSION,
  measureCfbRecipientJoin,
  parseTypedLobbyTargets,
} from "../site/official_influence.mjs";

import { collectCfbBusinessRows, materialize as materializeCfb } from "./acquire_official_cfb_influence.mjs";
import { LINKS_SCHEMA } from "./build_lobbying_vendor_links.mjs";
import { FUNDING_DIR } from "./lib/council_expense_funding.mjs";
import {
  INDEX_FILE, LOBBYING_FILINGS_DIR, MANIFEST_FILE, MAX_FILE_BYTES, SHARD_SCHEMA,
} from "./lib/lobbying_filings.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HUB = path.join(ROOT, "site/data/person_hub_lookup.json");
const LOBBY_FILE = "official_lobby_influence_lookup.json";
const CFB_FILE = "official_cfb_influence_lookup.json";
const RECEIPT_DIR = path.join(ROOT, "site/data/person_hub_sources/verification_receipts");
const FIXTURE_DIR = path.join(ROOT, "test/fixtures/person_hub");
const UA = "CityScroll/1.0 (+https://cityscroll.org; official-influence measure)";

const CFB_SODA = "https://data.cityofnewyork.us/resource/rjkp-yttg.json";

// Kill-sample sizes: large enough for rate stability, small enough for CI/fixture.
const CFB_KILL_LIMIT = 5000;
const CFB_MATERIALIZE_LIMIT = 12000;
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

function* filingGroups(clients, shard, entry) {
  let count = 0;
  for (const [org_key, filings] of Object.entries(shard.organizations)) {
    const client = clients.get(org_key);
    if (!client || client.shard !== entry.path || client.filing_count !== filings.length) {
      throw new Error(`lobbying filing index differs from shard: ${entry.path}`);
    }
    clients.delete(org_key);
    count += filings.length;
    yield { org_key, display_name: client.display_name, filings };
  }
  if (count !== entry.filings) throw new Error(`lobbying filing count differs from shard: ${entry.path}`);
}

function* retainedLobbyGroups(directory, manifest) {
  const index = readJson(path.join(directory, INDEX_FILE));
  const clients = new Map(index.clients.map((client) => [client.org_key, client]));
  for (const entry of manifest.shards) {
    const shard = readJson(path.join(directory, entry.path));
    if (shard.schema !== SHARD_SCHEMA || shard.as_of !== manifest.as_of) {
      throw new Error(`invalid lobbying filing shard: ${entry.path}`);
    }
    yield* filingGroups(clients, shard, entry);
  }
  if (clients.size) throw new Error("lobbying filings are incomplete");
}

function checkRetainedInput(script, directory) {
  const result = spawnSync(process.execPath, [path.join(ROOT, "tools", script), "--check", "--out", directory], {
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || `input check failed: ${script}`);
}

function buildLobbyLookup(args, personHubLookup) {
  if (args.fixture) {
    const rows = readJson(path.join(FIXTURE_DIR, "elobbyist_sample.json")).map((row, index) => ({
      ...row,
      org_key: row.client_name, display_name: row.client_name, periodic_id: String(index + 1),
      periodic_typed_targets: parseTypedLobbyTargets(row.lobbyist_targets), periodic_subjects: [],
    }));
    return buildLobbyInfluenceLookup({ lobbyRows: rows, personHubLookup, retrievedAt: "2026-08-11T00:00:00.000Z" });
  }

  const lobbyDir = args["lobby-dir"];
  const fundingDir = args["funding-dir"];
  checkRetainedInput("build_lobbying_filings.mjs", lobbyDir);
  checkRetainedInput("build_council_expense_funding.mjs", fundingDir);
  const manifest = readJson(path.join(lobbyDir, MANIFEST_FILE));
  const funding = readJson(path.join(fundingDir, "manifest.json"));
  const linked = manifest.client_vendor_links;
  const links = linked ? readJson(path.join(lobbyDir, linked.path)) : null;
  if (linked && (links?.schema !== LINKS_SCHEMA || !Array.isArray(links.links))) {
    throw new Error("invalid lobbying client-to-vendor links");
  }
  const lookup = buildLobbyInfluenceLookup({
    lobbyGroups: retainedLobbyGroups(lobbyDir, manifest),
    personHubLookup,
    fundingRows: funding.shards.flatMap(({ path: file }) => readJson(path.join(fundingDir, file))),
    fundingByMember: readJson(path.join(fundingDir, funding.by_member.path)),
    vendorLinks: links?.links,
    retrievedAt: manifest.as_of,
  });
  // The funding list is read on its own schedule, so its day is kept beside the reports'.
  return { ...lookup, council_funding_read_at: funding.observed_at };
}

async function sodaPage(base, { where, select, order, limit, offset }) {
  const params = new URLSearchParams();
  if (where) params.set("$where", where);
  if (select) params.set("$select", select);
  if (order) params.set("$order", order);
  params.set("$limit", String(limit));
  if (offset) params.set("$offset", String(offset));
  const url = `${base}?${params}`;
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`SODA HTTP ${res.status} for ${base}`);
  return res.json();
}

async function sodaCollect(base, opts, maxRows) {
  const rows = [];
  let offset = 0;
  const page = Math.min(1000, maxRows);
  while (rows.length < maxRows) {
    const batch = await sodaPage(base, {
      ...opts,
      limit: page,
      offset,
    });
    if (!Array.isArray(batch) || batch.length === 0) break;
    rows.push(...batch);
    if (batch.length < page) break;
    offset += page;
  }
  return rows.slice(0, maxRows);
}

function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function writeLobbyLookup(file, bytes) {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const staged = mkdtempSync(path.join(dir, ".official-lobby-"));
  try {
    const candidate = path.join(staged, LOBBY_FILE);
    writeFileSync(candidate, bytes);
    renameSync(candidate, file);
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}

function receiptDate() {
  return new Date().toISOString().slice(0, 10);
}

function invalidLobbyProfile({ organizations, organization_count, report_count }) {
  return organizations.length !== Math.min(organization_count, LOBBY_ORGANIZATION_LIMIT)
    || report_count < organizations.reduce((sum, row) => sum + row.report_count, 0);
}

function mainCheck(lobbyOut, cfbOut, hub) {
  if (!hub.gate?.promoted) throw new Error("person hub must be promoted before influence checks");
  const lobby = readJson(lobbyOut);
  if (lobby.schema_version !== LOBBY_SCHEMA_VERSION || !lobby.gate || !lobby.measurement
    || Object.values(lobby.by_person_id).some(invalidLobbyProfile)) {
    throw new Error("invalid official lobbying lookup");
  }
  console.log(`official lobbying ok kept_organizations=${lobby.edge_count} retained_filings=${lobby.measurement.retained_filings}`);
  if (!cfbOut) return;
  const cfb = readJson(cfbOut);
  if (!cfb.gate || cfb.measurement?.usefulness == null) {
    console.error("cfb influence missing measurement");
    process.exit(1);
  }
  // When promoted, expect demo Marte to have at least one edge path available in corpus,
  // but do not require every official to appear in the kill sample.
  console.log(
    `official_influence ok lobby_promoted=${lobby.gate.promoted} `
    + `lobby_use=${lobby.measurement.usefulness} lobby_prec=${lobby.measurement.precision} `
    + `cfb_promoted=${cfb.gate.promoted} cfb_use=${cfb.measurement.usefulness} `
    + `lobby_edges=${lobby.edge_count} cfb_edges=${cfb.edge_count}`,
  );
}

async function main() {
  const { values: args } = parseArgs({ options: {
    check: { type: "boolean" },
    fixture: { type: "boolean" },
    "lobby-only": { type: "boolean" },
    "lobby-dir": { type: "string", default: path.join(ROOT, LOBBYING_FILINGS_DIR) },
    "funding-dir": { type: "string", default: path.join(ROOT, FUNDING_DIR) },
    "out-dir": { type: "string", default: path.join(ROOT, "site/data") },
    hub: { type: "string", default: existsSync(HUB) ? HUB : path.join(ROOT, "worker/src/data/person_hub_lookup.json") },
  } });
  const hub = readJson(args.hub);
  const lobbyOut = path.join(args["out-dir"], LOBBY_FILE);
  const cfbOut = args["lobby-only"] ? null : path.join(args["out-dir"], CFB_FILE);
  if (args.check) return mainCheck(lobbyOut, cfbOut, hub);

  const lobbyLookup = buildLobbyLookup(args, hub);
  const lobbyBytes = `${JSON.stringify(lobbyLookup)}\n`;
  if (Buffer.byteLength(lobbyBytes) > MAX_FILE_BYTES) throw new Error("official lobbying lookup exceeds the file size limit");
  if (!cfbOut) {
    writeLobbyLookup(lobbyOut, lobbyBytes);
    return;
  }
  const observedOn = receiptDate();
  const retrievedAt = new Date().toISOString();

  let cfbRows;
  let cfbBusinessRows;
  if (args.fixture) {
    cfbRows = JSON.parse(readFileSync(path.join(FIXTURE_DIR, "cfb_sample.json"), "utf8"));
    cfbBusinessRows = cfbRows;
  } else {
    cfbRows = await sodaCollect(
      CFB_SODA,
      {
        where: "election>='2021' AND officecd='5'",
        select: "name,recipid,recipname,candfirst,amnt,election,date,officecd",
        order: "date DESC, :id",
      },
      CFB_MATERIALIZE_LIMIT,
    );
    cfbBusinessRows = await collectCfbBusinessRows();
  }

  const cfbKill = cfbRows.slice(0, CFB_KILL_LIMIT);

  const lobbyMeasure = lobbyLookup.measurement;
  const cfbMeasure = measureCfbRecipientJoin(cfbKill, hub);

  const cfbLookup = materializeCfb(cfbRows, {
    hub, retrievedAt, checkedAt: retrievedAt, publisherUpdated: null, businessRows: cfbBusinessRows,
  });

  writeJson(cfbOut, cfbLookup);
  writeLobbyLookup(lobbyOut, lobbyBytes);

  const receipt = {
    schema: "cityscroll.person_hub_influence_receipt.v1",
    observed_on: observedOn,
    observed_at_utc: retrievedAt,
    sources: {
      person_hub: "uvw5-9znb",
      elobbyist: "fmf3-knd8",
      campaign_contributions: "rjkp-yttg",
    },
    person_hub: {
      person_count: hub.person_count,
      vote_corpus_join_rate: hub.join?.vote_corpus_join_rate,
      demo_pass: hub.gate?.demo_person_id_pass,
      promoted: hub.gate?.promoted,
    },
    lobby: {
      retained_filings: lobbyMeasure.retained_filings,
      person_shaped_mentions: lobbyMeasure.person_shaped_mentions,
      joined_mentions: lobbyMeasure.joined_mentions,
      usefulness: lobbyMeasure.usefulness,
      precision: lobbyMeasure.precision,
      reviewed_sample_size: lobbyMeasure.reviewed_sample_size,
      gate: lobbyLookup.gate,
      edge_count: lobbyLookup.edge_count,
      person_count: lobbyLookup.person_count || 0,
    },
    cfb: {
      kill_sample_rows: cfbKill.length,
      distinct_recipients: cfbMeasure.distinct_recipients,
      joined_recipients: cfbMeasure.joined_recipients,
      usefulness: cfbMeasure.usefulness,
      precision: cfbMeasure.precision,
      reviewed_sample_size: cfbMeasure.reviewed_sample_size,
      gate: cfbMeasure.gate,
      edge_count: cfbLookup.edge_count,
      person_count: cfbLookup.person_count || 0,
      reviewed: cfbMeasure.reviewed.slice(0, 40),
    },
    verdict: {
      person_hub: hub.gate?.promoted ? "SHIP person identity family" : "STOP person hub",
      lobby: lobbyLookup.gate.promoted
        ? "SHIP lobby edges (usefulness and precision cleared)"
        : "STOP lobby edges — below usefulness or precision gate",
      cfb: cfbMeasure.gate.promoted
        ? "SHIP CFB recipient edges (usefulness and precision cleared)"
        : "STOP CFB edges — below usefulness or precision gate",
      official_constellation:
        "Vote retention event gate (≥30 distinct roll-call events) is independent; person hub does not force constellation promotion.",
    },
  };
  writeJson(
    path.join(RECEIPT_DIR, `person_hub_influence_${observedOn}.json`),
    receipt,
  );

  console.log(JSON.stringify({
    lobby_usefulness: lobbyMeasure.usefulness,
    lobby_precision: lobbyMeasure.precision,
    lobby_promoted: lobbyLookup.gate.promoted,
    lobby_edges: lobbyLookup.edge_count,
    cfb_usefulness: cfbMeasure.usefulness,
    cfb_precision: cfbMeasure.precision,
    cfb_promoted: cfbMeasure.gate.promoted,
    cfb_edges: cfbLookup.edge_count,
  }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
