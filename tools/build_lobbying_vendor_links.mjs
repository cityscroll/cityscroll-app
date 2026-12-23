#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import {
  vendorStem, VENDOR_STEM_METHOD, VENDOR_STEM_VERSION,
} from "../entity_resolution/normalizers/vendor_stem.mjs";
import {
  orgNameKeys, ORG_NAME_KEY_METHOD, ORG_NAME_KEY_VERSION,
} from "../entity_resolution/officials/org_name_key.mjs";
import { consolidateOrgKeys, orgKey } from "../entity_resolution/officials/org_resolve.mjs";
import {
  bindClientVendorLinks, clientOrgKey, INDEX_FILE, LOBBYING_FILINGS_DIR, MANIFEST_FILE,
  MAX_FILE_BYTES, parseClientName, RECEIPT_FILE, writeLobbyingFilings,
} from "./lib/lobbying_filings.mjs";

export const LINKS_FILE = "client_vendor_links.json";
export const LINKS_SCHEMA = "cityscroll.lobbying_client_vendor_links.v1";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ALIASES = "entity_resolution/officials/lobbying_vendor_aliases.json";
const RECEIPT = "site/data/city_clerk_elobbyist_sources/verification_receipts/client_vendor_links_v1.json";
const SAMPLE_SEED = "lobbying-vendor-links-v1";
const SAMPLE_SIZE = 100;
const PRECISION_FLOOR = 0.95;
const REVIEWED_ALIAS = "reviewed_alias";
const FUZZY_MIN = 0.93;
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const pairId = (client, vendor) => JSON.stringify([client, vendor]);
const linkId = (link) => pairId(link.org_key, link.vendor_stem);
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const byLinkId = (a, b) => compare(linkId(a), linkId(b));
const bothDirections = ([a, b]) => [[a, b], [b, a]];

function put(index, key, id, name) {
  if (!key) return;
  if (!index.has(key)) index.set(key, new Map());
  const group = index.get(key);
  if (!group.has(id) || name < group.get(id)) group.set(id, name);
}

function aliasPair([client, vendor]) {
  return pairId(clientOrgKey(client).org_key, vendorStem(vendor));
}

/** Build direct links only. Fuzzy comparison runs solely when requesting a review file. */
export function buildLobbyingVendorLinks({ clients, sources, aliases, review = false }) {
  const exact = new Map();
  const strong = new Map();
  const clientNames = new Map();
  const clientReviewKeys = new Map();
  for (const client of clients) {
    for (const printed of client.printed_names) {
      const { org_key: key, beneficiary_name, printed_name } = clientOrgKey(printed);
      if (!key || key !== client.org_key) throw new Error("lobbying client index has a mismatched organization key");
      const name = beneficiary_name || printed_name;
      if (!orgKey(name)) continue;
      put(clientNames, key, key, printed);
      put(exact, vendorStem(name), key, printed);
      for (const strongKey of orgNameKeys(name)) put(strong, strongKey, key, printed);
      if (review) put(clientReviewKeys, orgKey(name), key, printed);
    }
  }

  const refusalPairs = aliases.refused.flatMap(bothDirections);
  const refused = new Set(refusalPairs.map(aliasPair));
  const refusedSpellings = new Set(refusalPairs.map(([a, b]) => [orgKey(a), orgKey(b)])
    .filter(([a, b]) => a && b && a !== b).map(([a, b]) => pairId(a, b)));
  const isRefused = (id, client, vendor) => {
    if (refused.has(id)) return true;
    const parsed = parseClientName(client);
    return refusedSpellings.has(pairId(orgKey(parsed.beneficiary_name || parsed.printed_name), orgKey(vendor)));
  };
  const links = new Map();
  const vendorNames = new Map();
  const vendorReviewKeys = new Map();
  const uniqueVendorNames = [...new Set(Object.values(sources).flat())].sort(compare);
  function add(key, stem, clientName, vendorName, method, version) {
    const id = pairId(key, stem);
    if (links.has(id) || isRefused(id, clientName, vendorName)) return;
    links.set(id, {
      org_key: key, vendor_stem: stem, method, matcher_version: version,
      lobbying_client_name: clientName, vendor_name: vendorName,
    });
  }

  // Prefer exact stem evidence across all spellings before making any stronger-key links.
  for (const vendor of uniqueVendorNames) {
    if (!orgKey(vendor)) continue;
    const stem = vendorStem(vendor);
    if (!stem) continue;
    put(vendorNames, stem, stem, vendor);
    for (const [key, client] of exact.get(stem) || []) {
      add(key, stem, client, vendor, VENDOR_STEM_METHOD, VENDOR_STEM_VERSION);
    }
    if (review) put(vendorReviewKeys, orgKey(vendor), stem, vendor);
  }
  for (const vendor of uniqueVendorNames) {
    const stem = vendorStem(vendor);
    if (!vendorNames.has(stem)) continue;
    for (const strongKey of orgNameKeys(vendor)) {
      for (const [key, client] of strong.get(strongKey) || []) {
        add(key, stem, client, vendor, ORG_NAME_KEY_METHOD, ORG_NAME_KEY_VERSION);
      }
    }
  }
  for (const [client, vendor] of aliases.approved.flatMap(bothDirections)) {
    const key = clientOrgKey(client).org_key;
    const stem = vendorStem(vendor);
    if (clientNames.has(key) && vendorNames.has(stem)) {
      add(key, stem, clientNames.get(key).get(key), vendorNames.get(stem).get(stem), REVIEWED_ALIAS, aliases.version);
    }
  }

  const candidates = new Map();
  if (review) {
    const collect = (clientKey, vendorKey) => {
      for (const [key, client] of clientReviewKeys.get(clientKey) || []) {
        for (const [stem, vendor] of vendorReviewKeys.get(vendorKey) || []) {
          const id = pairId(key, stem);
          if (links.has(id) || candidates.has(id) || isRefused(id, client, vendor)) continue;
          candidates.set(id, { org_key: key, vendor_stem: stem, lobbying_client_name: client, vendor_name: vendor });
        }
      }
    };
    consolidateOrgKeys([...clientReviewKeys.keys(), ...vendorReviewKeys.keys()].sort(compare), {
      aliasSeed: [],
      fuzzyMin: FUZZY_MIN,
      onFuzzyPair(a, b) {
        collect(a, b);
        collect(b, a);
      },
    });
  }
  return { links: [...links.values()].sort(byLinkId), candidates: [...candidates.values()].sort(byLinkId) };
}

export function measureLobbyingVendorLinks(sources, links) {
  const stems = new Set(links.map((link) => link.vendor_stem));
  return Object.fromEntries(Object.entries(sources).map(([id, names]) => {
    const total = names.length;
    const joined = names.filter((name) => stems.has(vendorStem(name))).length;
    return [id, { joined, total, rate: total ? Number((joined / total).toFixed(4)) : null }];
  }));
}

function sampleRank(link) {
  return sha256(`${SAMPLE_SEED}: ${linkId(link)}`);
}

export function sampleAutomaticLinks(links) {
  const population = links.filter((link) => link.method !== REVIEWED_ALIAS).sort(byLinkId);
  return {
    seed: SAMPLE_SEED,
    automatic_link_count: population.length,
    population_sha256: sha256(JSON.stringify(population)),
    sample: population.map((link) => [sampleRank(link), link])
      .sort(([a], [b]) => compare(a, b)).slice(0, SAMPLE_SIZE).map(([, link]) => link),
  };
}

export function verifyReviewReceipt(receipt) {
  const { seed, sample, automatic_link_count: count, population_sha256: digest } = receipt;
  if (receipt.schema !== "cityscroll.lobbying_vendor_link_review.v1" || seed !== SAMPLE_SEED || !Number.isInteger(count) || count < SAMPLE_SIZE
    || !/^[a-f0-9]{64}$/.test(digest) || !Array.isArray(sample) || sample.length !== SAMPLE_SIZE
    || new Set(sample.map(linkId)).size !== SAMPLE_SIZE
    || sample.some((row, i) => !["same", "different"].includes(row.verdict)
      || ![VENDOR_STEM_METHOD, ORG_NAME_KEY_METHOD].includes(row.method)
      || !row.lobbying_client_name || !row.vendor_name
      || (i > 0 && sampleRank(sample[i - 1]) >= sampleRank(row)))) {
    throw new Error("invalid automatic lobbying vendor link review receipt");
  }
  const same = sample.filter((row) => row.verdict === "same").length;
  if (same / SAMPLE_SIZE < PRECISION_FLOOR) {
    throw new Error(`automatic lobbying vendor link review has ${same} of ${SAMPLE_SIZE} same-organization links; 95 required`);
  }
}

const CITY_RECORD = "https://data.cityofnewyork.us/resource/dg92-zbpx.json";
const AWARD_WHERE = "type_of_notice_description='Award' AND start_date >= '2021-01-01T00:00:00' AND vendor_name IS NOT NULL";

async function readCityRecordAwards(fetchImpl) {
  const query = async (params) => {
    const url = new URL(CITY_RECORD);
    url.search = new URLSearchParams({ $where: AWARD_WHERE, ...params });
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`City Record award read returned HTTP ${response.status}`);
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error("City Record awards did not return a row array");
    return rows;
  };
  const count = Number((await query({ $select: "count(*) AS count" }))[0]?.count);
  if (!Number.isSafeInteger(count) || count < 1) throw new Error("City Record award count is unavailable");
  const seen = new Set();
  const names = [];
  const pageSize = 5000;
  for (let offset = 0; offset < count; offset += pageSize) {
    const rows = await query({
      $select: ":id,vendor_name", $order: ":id", $limit: String(pageSize), $offset: String(offset),
    });
    if (rows.length !== Math.min(pageSize, count - offset)) throw new Error("City Record award count changed during the read");
    for (const row of rows) {
      if (!row[":id"] || seen.has(row[":id"]) || typeof row.vendor_name !== "string") {
        throw new Error("City Record returned a duplicate or malformed award row");
      }
      seen.add(row[":id"]);
      names.push(row.vendor_name);
    }
  }
  if (Number((await query({ $select: "count(*) AS count" }))[0]?.count) !== count) {
    throw new Error("City Record award count changed during the read");
  }
  return names;
}

export function readContractAwardNames(root) {
  const data = join(root, "site/data");
  const spine = readJson(join(data, "procurement_spine_sources.json"));
  const index = readJson(join(data, "analytics_registered_contracts.json"));
  const registered = index.shards.flatMap((shard) => {
    const part = readJson(join(data, shard.path));
    if (part.rows.length !== shard.row_count) throw new Error("registered contract shard row count mismatch");
    return part.rows;
  });
  if (registered.length !== index.row_count) throw new Error("registered contract population mismatch");
  const sources = {
    registered_contracts: registered.map((row) => row.prime_vendor),
    passport_contracts: spine.rows.passport_contracts.map((row) => row.vendor),
    checkbook_contracts: spine.rows.checkbook_contracts.map((row) => row.prime_vendor),
  };
  if (spine.rows.checkbook_nycha_contracts?.length) {
    sources.checkbook_nycha_contracts = spine.rows.checkbook_nycha_contracts.map((row) => row.vendor);
  }
  return sources;
}

/** Read immutable inputs into a temporary tree owned by the scheduled acquisition. */
async function readPinnedContractAwardNames(fetchImpl) {
  const { DEFAULT_PIN, hydrateContractsAwardsRelease } = await import("./hydrate_contracts_awards_release.mjs");
  const root = mkdtempSync(join(tmpdir(), "lobbying-vendor-awards-"));
  try {
    for (const datasetId of ["analytics-registered-contracts", "procurement-spine-sources"]) {
      await hydrateContractsAwardsRelease({
        root, pinPath: join(ROOT, DEFAULT_PIN), datasetId, disposableTree: true,
        fetchImpl, receiptOut: `${datasetId}.json`,
      });
    }
    return readContractAwardNames(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export async function acquireVendorAwardNames(fetchImpl = globalThis.fetch) {
  const [city_record, contracts] = await Promise.all([
    readCityRecordAwards(fetchImpl),
    readPinnedContractAwardNames(fetchImpl),
  ]);
  return { city_record, ...contracts };
}

export function buildVerifiedLinkArtifact({ clients, sources, review = false, maxFileBytes = MAX_FILE_BYTES }) {
  verifyReviewReceipt(readJson(join(ROOT, RECEIPT)));
  const { links, candidates } = buildLobbyingVendorLinks({ clients, sources, aliases: readJson(join(ROOT, ALIASES)), review });
  const rates = measureLobbyingVendorLinks(sources, links);
  const bytes = Buffer.from(`${JSON.stringify({ schema: LINKS_SCHEMA, rates, links }, null, 2)}\n`);
  if (bytes.length > maxFileBytes) throw new Error(`${LINKS_FILE} exceeds the file size limit`);
  return { links, candidates, bytes, rates, descriptor: { path: LINKS_FILE, sha256: sha256(bytes), bytes: bytes.length, links: links.length } };
}

function writeLinkedFilings(dir, indexDigest, artifact) {
  const manifest = readJson(join(dir, MANIFEST_FILE));
  if (manifest.index.sha256 !== indexDigest) throw new Error("lobbying filing index changed while building links");
  const files = new Map();
  for (const entry of [manifest.index, ...manifest.shards]) {
    const bytes = readFileSync(join(dir, entry.path));
    if (bytes.length !== entry.bytes || sha256(bytes) !== entry.sha256) {
      throw new Error(`${entry.path} does not match the filings manifest`);
    }
    files.set(entry.path, bytes);
  }
  if (existsSync(join(dir, RECEIPT_FILE))) files.set(RECEIPT_FILE, readFileSync(join(dir, RECEIPT_FILE)));
  bindClientVendorLinks({ manifest, files }, artifact);
  writeLobbyingFilings(dir, files);
}

async function main() {
  const { values: args } = parseArgs({ options: {
    "filings-dir": { type: "string" }, "awards-root": { type: "string" },
    "city-record": { type: "string" }, out: { type: "string" },
    "review-out": { type: "string" }, "sample-out": { type: "string" },
  } });
  const dir = resolve(args["filings-dir"] || join(ROOT, LOBBYING_FILINGS_DIR));
  const indexBytes = readFileSync(join(dir, INDEX_FILE));
  const { clients } = JSON.parse(indexBytes);
  if (Boolean(args["awards-root"]) !== Boolean(args["city-record"])) {
    throw new Error("provide both --awards-root and --city-record to build offline");
  }
  const sources = args["awards-root"] ? {
    city_record: readJson(args["city-record"]).map((row) => row.vendor_name),
    ...readContractAwardNames(args["awards-root"]),
  } : await acquireVendorAwardNames();
  const artifact = buildVerifiedLinkArtifact({ clients, sources, review: Boolean(args["review-out"]) });
  const { links, candidates, bytes, rates } = artifact;
  if (args.out) writeFileSync(args.out, bytes);
  else writeLinkedFilings(dir, sha256(indexBytes), artifact);
  if (args["review-out"]) {
    writeFileSync(args["review-out"], `${JSON.stringify({ fuzzy_min: FUZZY_MIN, candidates }, null, 2)}\n`);
  }
  if (args["sample-out"]) writeFileSync(args["sample-out"], `${JSON.stringify(sampleAutomaticLinks(links), null, 2)}\n`);
  console.log(JSON.stringify({ links: links.length, rates }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
