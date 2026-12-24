#!/usr/bin/env node
/**
 * Publish which City commodity categories certified firms use for each everyday word.
 *
 *   node tools/build_city_wording_index.mjs [--site-dir site] [--rfx <rfxData.js>]
 *   node tools/build_city_wording_index.mjs --check [--site-dir site]
 *
 * Reads the certified-business directory, the commodity directory, the vendor
 * product-space demand table, and a PASSPort public request dump. Writes
 * site/data/city_wording/ and the city-wording entry in site/data/data_sources.json.
 * generated_at is the newest input date, so the same inputs rewrite the same bytes.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRfxDump } from "../worker/src/lib/passport_parse.mjs";
import {
  BYTE_LIMIT,
  SCHEMA,
  SHARD_SCHEMA,
  buildCityWordingIndex,
  integrityFindings,
} from "./lib/city_wording_index.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key]);
    return out;
  }
  return value;
}

function canonical(value) {
  return `${JSON.stringify(sortKeys(value))}\n`;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function loadFirms(site) {
  const manifestPath = join(site, "data/sbs_certified_businesses.json");
  const manifest = readJson(manifestPath);
  const firms = [];
  const dir = join(site, "data/sbs_certified_businesses");
  for (const name of readdirSync(dir).filter((file) => /^rows-\d+\.json$/.test(file)).sort()) {
    const shard = readJson(join(dir, name));
    for (const row of shard.rows || []) firms.push(row);
  }
  return { firms, updatedAt: manifest.rows_updated_at || manifest.collected_at || null, rowCount: firms.length };
}

function shardId(term, hexChars) {
  return createHash("sha256").update(term).digest("hex").slice(0, hexChars);
}

function packShards(terms, generatedAt, hexChars) {
  const buckets = new Map();
  for (const [term, row] of Object.entries(terms)) {
    const id = shardId(term, hexChars);
    if (!buckets.has(id)) buckets.set(id, {});
    buckets.get(id)[term] = row;
  }
  const files = new Map();
  let widest = 0;
  for (const [id, bucket] of [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const body = canonical({ schema: SHARD_SCHEMA, generated_at: generatedAt, terms: bucket });
    widest = Math.max(widest, Buffer.byteLength(body));
    files.set(id, body);
  }
  return { files, widest };
}

export function buildPublication({ site, rfxText }) {
  const firmsLoaded = loadFirms(site);
  const taxonomy = readJson(join(site, "data/procurement_codes/nyc-commodity-categories.json"));
  const productSpace = readJson(join(site, "data/vendor_product_space.json"));
  const requests = parseRfxDump(rfxText);
  const firmDay = String(firmsLoaded.updatedAt || "").slice(0, 10);
  const built = buildCityWordingIndex({
    firms: firmsLoaded.firms,
    taxonomy,
    demandByL3: productSpace.demand_by_l3 || {},
    requests,
    asOfCap: /^\d{4}-\d{2}-\d{2}$/.test(firmDay) ? firmDay : null,
  });
  const sourceDates = {
    firms: firmsLoaded.updatedAt,
    categories: taxonomy.checked_at || taxonomy.version || null,
    requests: built.demand_as_of,
    product_space: productSpace.generated_at || null,
  };
  const generatedAt = Object.values(sourceDates).filter(Boolean).sort().at(-1) || null;
  let hexChars = 3;
  let packed = packShards(built.terms, generatedAt, hexChars);
  if (packed.widest > BYTE_LIMIT) {
    hexChars = 4;
    packed = packShards(built.terms, generatedAt, hexChars);
  }
  if (packed.widest > BYTE_LIMIT) throw new Error(`shard is ${packed.widest} bytes`);
  const dataSource = {
    id: "city-wording-index",
    path: "/data/city_wording/index.json",
    schema: SCHEMA,
    generated_at: generatedAt,
    used_for: "Which City commodity categories certified firms use for an everyday word, and how many PASSPort requests those categories have had.",
  };
  const index = {
    schema: SCHEMA,
    generated_at: generatedAt,
    source_dates: sourceDates,
    demand_window_start: built.demand_window_start,
    firms: firmsLoaded.rowCount,
    specialist_firms: built.specialist_firms,
    broker_firms: built.broker_firms,
    terms: Object.keys(built.terms).length,
    shard_hex_chars: hexChars,
    shard_byte_limit: BYTE_LIMIT,
    widest_shard_bytes: packed.widest,
    data_sources: [dataSource],
  };
  const findings = integrityFindings(index, new Map(Object.entries(built.terms)));
  if (findings.length) throw new Error(findings.slice(0, 8).join("; "));
  return { index, shards: packed.files, dataSource };
}

function writePublication(site, publication) {
  const dir = join(site, "data/city_wording");
  const shardDir = join(dir, "shards");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(shardDir, { recursive: true });
  writeFileSync(join(dir, "index.json"), canonical(publication.index));
  for (const [id, body] of publication.shards) writeFileSync(join(shardDir, `${id}.json`), body);
  const sourcesPath = join(site, "data/data_sources.json");
  const existing = existsSync(sourcesPath) ? readJson(sourcesPath) : { schema: "cityscroll.data_sources.v1", sources: [] };
  const sources = (existing.sources || []).filter((row) => row.id !== publication.dataSource.id);
  sources.push(publication.dataSource);
  sources.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  writeFileSync(sourcesPath, canonical({ schema: existing.schema || "cityscroll.data_sources.v1", sources }));
}

function checkPublication(site) {
  const dir = join(site, "data/city_wording");
  const index = readJson(join(dir, "index.json"));
  const terms = new Map();
  for (const name of readdirSync(join(dir, "shards"))) {
    const text = readFileSync(join(dir, "shards", name));
    if (text.length > BYTE_LIMIT) throw new Error(`${name} is ${text.length} bytes`);
    const shard = JSON.parse(text.toString("utf8"));
    if (shard.schema !== SHARD_SCHEMA) throw new Error(`${name} schema`);
    for (const [term, row] of Object.entries(shard.terms || {})) {
      if (shardId(term, index.shard_hex_chars) !== name.replace(/\.json$/, "")) throw new Error(`${term} shard`);
      terms.set(term, row);
    }
  }
  const findings = integrityFindings(index, terms);
  if (findings.length) throw new Error(findings.slice(0, 8).join("; "));
  if (terms.size !== index.terms) throw new Error(`term count ${terms.size} != ${index.terms}`);
  const sources = readJson(join(site, "data/data_sources.json"));
  if (!sources.sources?.some((row) => row.id === "city-wording-index")) throw new Error("data_sources entry missing");
  return { terms: terms.size, widest: index.widest_shard_bytes };
}

function parseArgs(argv) {
  const out = { check: false, siteDir: join(ROOT, "site"), rfx: null };
  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--check") out.check = true;
    else if (token === "--site-dir") out.siteDir = resolve(argv[++i] || "");
    else if (token === "--rfx") out.rfx = resolve(argv[++i] || "");
    else throw new Error(`unknown argument ${token}`);
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv);
  if (args.check) {
    const result = checkPublication(args.siteDir);
    console.log(`city wording index ok (${result.terms} words, widest shard ${result.widest} bytes)`);
    return;
  }
  if (!args.rfx) throw new Error("--rfx is required to build");
  const publication = buildPublication({ site: args.siteDir, rfxText: readFileSync(args.rfx, "utf8") });
  writePublication(args.siteDir, publication);
  console.log(`wrote ${publication.index.terms} words across ${publication.shards.size} shards (${publication.index.widest_shard_bytes} bytes widest)`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
