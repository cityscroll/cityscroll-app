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
import { DatabaseSync } from "node:sqlite";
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

function newestDate(dates) {
  let best = "";
  for (let i = 0; i < dates.length; i += 1) {
    if (dates[i] && String(dates[i]) > best) best = String(dates[i]);
  }
  return best || null;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function shardId(term, hexChars) {
  return createHash("sha256").update(term).digest("hex").slice(0, hexChars);
}

function loadFirms(site) {
  const manifest = readJson(join(site, "data/sbs_certified_businesses.json"));
  const firms = [];
  const names = readdirSync(join(site, "data/sbs_certified_businesses"));
  for (let i = 0; i < names.length; i += 1) appendShardRows(firms, site, names[i]);
  return { firms, updatedAt: manifest.rows_updated_at || manifest.collected_at || null, rowCount: firms.length };
}

function appendShardRows(firms, site, name) {
  if (!name.startsWith("rows-") || !name.endsWith(".json")) return;
  const shard = readJson(join(site, "data/sbs_certified_businesses", name));
  const rows = shard.rows || [];
  for (let i = 0; i < rows.length; i += 1) firms.push(rows[i]);
}

function packShards(terms, generatedAt) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE term (id TEXT, body TEXT)");
  const insert = db.prepare("INSERT INTO term (id, body) VALUES (?, ?)");
  const spellings = Object.keys(terms);
  let hexChars = 3;
  for (let round = 0; round < 2; round += 1) {
    db.exec("DELETE FROM term");
    for (let i = 0; i < spellings.length; i += 1) {
      const term = spellings[i];
      insert.run(shardId(term, hexChars), JSON.stringify({ [term]: terms[term] }));
    }
    const widest = db.prepare(`
      SELECT MAX(LENGTH(payload)) AS n FROM (
        SELECT id, '{"schema":' || json_quote(?) || ',"generated_at":' || json_quote(?) || ',"terms":' ||
          '{' || group_concat(substr(body, 2, length(body) - 2), ',') || '}}' AS payload
        FROM term GROUP BY id
      )
    `).get(SHARD_SCHEMA, generatedAt).n;
    if (widest <= BYTE_LIMIT || hexChars === 4) {
      return { db, hexChars, widest: widest || 0 };
    }
    hexChars = 4;
  }
  return { db, hexChars, widest: 0 };
}

function writeShards(dir, packed, generatedAt) {
  const rows = packed.db.prepare(`
    SELECT id,
      '{"schema":' || json_quote(?) || ',"generated_at":' || json_quote(?) || ',"terms":{' ||
      group_concat(substr(body, 2, length(body) - 2), ',') || '}}\n' AS payload
    FROM term GROUP BY id ORDER BY id
  `).all(SHARD_SCHEMA, generatedAt);
  const shardDir = join(dir, "shards");
  mkdirSync(shardDir, { recursive: true });
  for (let i = 0; i < rows.length; i += 1) {
    writeFileSync(join(shardDir, `${rows[i].id}.json`), rows[i].payload);
  }
  packed.db.close();
}

export function buildPublication({ site, rfxText }) {
  const firmsLoaded = loadFirms(site);
  const taxonomy = readJson(join(site, "data/procurement_codes/nyc-commodity-categories.json"));
  const productSpacePath = join(site, "data/vendor_product_space.json");
  const productSpace = existsSync(productSpacePath) ? readJson(productSpacePath) : {};
  const requests = parseRfxDump(rfxText);
  const firmDay = String(firmsLoaded.updatedAt || "").slice(0, 10);
  const built = buildCityWordingIndex({
    firms: firmsLoaded.firms,
    taxonomy,
    demandByL3: productSpace.demand_by_l3 || {},
    requests,
    asOfCap: firmDay.length === 10 && firmDay[4] === "-" ? firmDay : null,
  });
  const sourceDates = {
    categories: taxonomy.checked_at || taxonomy.version || null,
    firms: firmsLoaded.updatedAt,
    product_space: productSpace.generated_at || null,
    requests: built.demand_as_of,
  };
  const generatedAt = newestDate([
    sourceDates.categories,
    sourceDates.firms,
    sourceDates.product_space,
    sourceDates.requests,
  ]);
  const packed = packShards(built.terms, generatedAt);
  if (packed.widest > BYTE_LIMIT) throw new Error(`shard is ${packed.widest} bytes`);
  const dataSource = {
    generated_at: generatedAt,
    id: "city-wording-index",
    path: "/data/city_wording/index.json",
    schema: SCHEMA,
    used_for: "Which City commodity categories certified firms use for an everyday word, and how many PASSPort requests those categories have had.",
  };
  const index = {
    broker_firms: built.broker_firms,
    data_sources: [dataSource],
    demand_window_start: built.demand_window_start,
    firms: firmsLoaded.rowCount,
    generated_at: generatedAt,
    schema: SCHEMA,
    shard_byte_limit: BYTE_LIMIT,
    shard_hex_chars: packed.hexChars,
    source_dates: sourceDates,
    specialist_firms: built.specialist_firms,
    terms: Object.keys(built.terms).length,
    widest_shard_bytes: packed.widest,
  };
  const findings = integrityFindings(index, new Map(Object.entries(built.terms)));
  if (findings.length) throw new Error(findings.slice(0, 8).join("; "));
  return { index, packed, dataSource, generatedAt };
}

function writePublication(site, publication) {
  const dir = join(site, "data/city_wording");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.json"), `${JSON.stringify(publication.index)}\n`);
  writeShards(dir, publication.packed, publication.generatedAt);
  const sourcesPath = join(site, "data/data_sources.json");
  const existing = existsSync(sourcesPath) ? readJson(sourcesPath) : { schema: "cityscroll.data_sources.v1", sources: [] };
  const sources = [];
  const prior = existing.sources || [];
  for (let i = 0; i < prior.length; i += 1) {
    if (prior[i].id !== publication.dataSource.id) sources.push(prior[i]);
  }
  sources.push(publication.dataSource);
  writeFileSync(sourcesPath, `${JSON.stringify({ schema: existing.schema || "cityscroll.data_sources.v1", sources })}\n`);
}

function checkOneShard(name, index, dir) {
  const text = readFileSync(join(dir, "shards", name));
  if (text.length > BYTE_LIMIT) throw new Error(`${name} is ${text.length} bytes`);
  const shard = JSON.parse(text.toString("utf8"));
  if (shard.schema !== SHARD_SCHEMA) throw new Error(`${name} schema`);
  const findings = [];
  const spellings = Object.keys(shard.terms || {});
  for (let i = 0; i < spellings.length; i += 1) {
    const term = spellings[i];
    if (shardId(term, index.shard_hex_chars) !== name.slice(0, -5)) throw new Error(`${term} shard`);
    findings.push(...integrityFindings({
      schema: index.schema,
      generated_at: index.generated_at,
      source_dates: index.source_dates,
      data_sources: index.data_sources,
    }, new Map([[term, shard.terms[term]]])));
  }
  return { count: spellings.length, findings };
}

function checkPublication(site) {
  const dir = join(site, "data/city_wording");
  const index = readJson(join(dir, "index.json"));
  const names = readdirSync(join(dir, "shards"));
  let terms = 0;
  for (let i = 0; i < names.length; i += 1) {
    const result = checkOneShard(names[i], index, dir);
    if (result.findings.length) throw new Error(result.findings.slice(0, 8).join("; "));
    terms += result.count;
  }
  if (terms !== index.terms) throw new Error(`term count ${terms} != ${index.terms}`);
  const sources = readJson(join(site, "data/data_sources.json"));
  const listed = sources.sources || [];
  let found = false;
  for (let i = 0; i < listed.length; i += 1) if (listed[i].id === "city-wording-index") found = true;
  if (!found) throw new Error("data_sources entry missing");
  return { terms, widest: index.widest_shard_bytes };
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
  console.log(`wrote ${publication.index.terms} words, widest shard ${publication.index.widest_shard_bytes} bytes`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
