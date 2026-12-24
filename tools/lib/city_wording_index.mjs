/**
 * Everyday words in certified-firm work descriptions, and the City commodity
 * categories those firms register under.
 *
 * Counting runs in SQLite. A firm that registers more than the product-space
 * broker cut does not create a word on its own. A category is listed when at
 * least three specialist firms that use the word hold it, and it is at least
 * twice as common among those specialists as among all specialist firms.
 * Words used by two, three or four firms are kept and marked low_support.
 */
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { THRESHOLDS } from "../build_vendor_product_space.mjs";
import { normalizeCommodityLabel } from "../../site/procurement_code_catalog.mjs";

export const SCHEMA = "cityscroll.city_wording_index.v1";
export const SHARD_SCHEMA = "cityscroll.city_wording_shard.v1";
export const BYTE_LIMIT = 20 * 1024;
export const MAX_CATEGORIES = 6;
export const MIN_CATEGORY_FIRMS = 3;
export const MIN_LIFT = 2;
export const LOW_SUPPORT_MAX = 4;

const STOP = new Set(
  "a an the and or of for to in on with by from as at our we their its also such per via into over under than then this that these those be is are was were been being not no nor but if so it you your they them can may will shall new york nyc city inc llc corp co ltd services service provider providers provide providing provides firm firms business businesses based located offering offer offers offered work works working all any both each more most some very using use used uses including other across within without about onto company companies".split(/\s+/),
);

const UNPUBLISHED_TERM_SHA256 = "e5af78f00ddc515a3685c1b0f392c4241b2cb36415a87bdaed229b598ecd74cb";

export function catchAllCategory(label) {
  const text = String(label || "").toLowerCase();
  if (text.startsWith("other ") || text === "other") return true;
  if (text.includes("miscellaneous")) return true;
  if (text.includes("sale and surplus")) return true;
  return false;
}

export function stemWord(word) {
  return foldEnding(word);
}

function foldEnding(word) {
  let w = word;
  if (w.length > 4 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 5 && w.endsWith("ed")) w = w.slice(0, -2);
  else if (w.length > 5 && (w.endsWith("or") || w.endsWith("er"))) w = w.slice(0, -2);
  else if (w.length > 6 && w.endsWith("ion")) w = w.slice(0, -3);
  else if (w.length > 5 && w.endsWith("e")) w = w.slice(0, -1);
  return w || word;
}

function isLetter(code) {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
}

function contentWords(text) {
  const norm = String(text || "").normalize("NFKC").toLowerCase();
  const words = [];
  let current = "";
  let pendingDot = false;
  for (let i = 0; i < norm.length; i += 1) {
    const code = norm.charCodeAt(i);
    if (isLetter(code)) {
      if (pendingDot && current.length !== 1) {
        if (current) words.push(current);
        current = "";
      }
      current += norm[i];
      pendingDot = false;
      continue;
    }
    if (norm[i] === "." && current.length > 0) {
      pendingDot = true;
      continue;
    }
    pendingDot = false;
    if (current) words.push(current);
    current = "";
  }
  if (current) words.push(current);
  const kept = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (word.length < 2 || STOP.has(word) || allDigits(word)) continue;
    kept.push(word);
  }
  return kept;
}

function allDigits(word) {
  for (let c = 0; c < word.length; c += 1) {
    const code = word.charCodeAt(c);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

export function termMentions(text) {
  const words = contentWords(text);
  const mentions = [];
  const add = (key, surface) => {
    if (!key || STOP.has(surface)) return;
    mentions.push([key, surface]);
  };
  const folded = [];
  for (let i = 0; i < words.length; i += 1) folded.push(foldEnding(words[i]));
  for (let i = 0; i < words.length; i += 1) {
    add(folded[i], words[i]);
    if (i + 1 < words.length && folded[i] !== folded[i + 1]) {
      add(`${folded[i]} ${folded[i + 1]}`, `${words[i]} ${words[i + 1]}`);
    }
  }
  if (String(text || "").toLowerCase().includes("artificial intelligence")) add("ai", "ai");
  return mentions;
}

function firmText(row) {
  return [
    row.business_description,
    row.description_of_work_job_exp_1,
    row.description_of_work_job_exp_2,
    row.description_of_work_job_exp_3,
  ].filter((part) => typeof part === "string" && part.trim()).join("\n");
}

function nigpCodes(value) {
  if (Array.isArray(value)) return value.map((code) => String(code).trim()).filter(Boolean);
  if (typeof value !== "string") return [];
  return value.split("|").map((code) => code.trim()).filter(Boolean);
}

export function parseRequestDay(value) {
  const text = String(value || "").trim();
  if (text.length >= 10 && text[4] === "-" && text[7] === "-") return text.slice(0, 10);
  const slash = text.split(/[ T]/)[0];
  const parts = slash.split("/");
  if (parts.length !== 3) return null;
  const month = parts[0].padStart(2, "0");
  const day = parts[1].padStart(2, "0");
  const year = parts[2];
  if (year.length !== 4) return null;
  return `${year}-${month}-${day}`;
}

export function shiftMonths(isoDay, delta) {
  const [year, month, day] = isoDay.split("-").map(Number);
  const total = year * 12 + (month - 1) + delta;
  const nextYear = Math.floor(total / 12);
  let nextMonth = total % 12;
  if (nextMonth < 0) nextMonth += 12;
  const dim = new Date(Date.UTC(nextYear, nextMonth + 1, 0)).getUTCDate();
  const nextDay = Math.min(day, dim);
  return `${nextYear}-${String(nextMonth + 1).padStart(2, "0")}-${String(nextDay).padStart(2, "0")}`;
}

function openDatabase() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE l3 (code TEXT PRIMARY KEY, label TEXT, catchall INTEGER);
    CREATE TABLE nigp (code TEXT PRIMARY KEY, l3 TEXT);
    CREATE TABLE firm (id INTEGER PRIMARY KEY, specialist INTEGER);
    CREATE TABLE firm_l3 (firm INTEGER, l3 TEXT);
    CREATE TABLE mention (firm INTEGER, gkey TEXT, surface TEXT, specialist INTEGER, PRIMARY KEY (firm, gkey));
    CREATE TABLE req (day TEXT, l3 TEXT, agency TEXT, open INTEGER);
    CREATE TABLE prior (l3 TEXT PRIMARY KEY, open_now INTEGER, agencies TEXT);
  `);
  return db;
}

function insertTaxonomy(db, taxonomy) {
  const labelInsert = db.prepare("INSERT INTO l3 (code, label, catchall) VALUES (?, ?, ?)");
  const codeInsert = db.prepare("INSERT OR IGNORE INTO nigp (code, l3) VALUES (?, ?)");
  for (const category of taxonomy.categories || []) {
    if (category?.level !== 3 || !category.code || !category.label) continue;
    labelInsert.run(String(category.code), category.label, catchAllCategory(category.label) ? 1 : 0);
  }
  for (const entry of taxonomy.codes || []) {
    if (entry?.code && entry?.l3) codeInsert.run(String(entry.code), String(entry.l3));
  }
}

function insertFirm(db, firmInsert, linkInsert, mentionInsert, lookup, row, id) {
  const text = firmText(row);
  if (!text) return null;
  const codes = nigpCodes(row.nigp_codes);
  const l3s = [];
  for (let i = 0; i < codes.length; i += 1) {
    const mapped = lookup.get(codes[i]);
    if (mapped && !l3s.includes(mapped.l3)) l3s.push(mapped.l3);
  }
  const specialist = l3s.length > 0 && l3s.length <= THRESHOLDS.max_l3_per_firm ? 1 : 0;
  const broker = l3s.length > THRESHOLDS.max_l3_per_firm ? 1 : 0;
  firmInsert.run(id, specialist);
  for (let i = 0; i < l3s.length; i += 1) linkInsert.run(id, l3s[i]);
  const mentions = termMentions(text);
  for (let i = 0; i < mentions.length; i += 1) mentionInsert.run(id, mentions[i][0], mentions[i][1], specialist);
  return broker;
}

function insertRequests(db, requests, labelToCode) {
  const insert = db.prepare("INSERT INTO req (day, l3, agency, open) VALUES (?, ?, ?, ?)");
  for (let i = 0; i < (requests || []).length; i += 1) {
    const row = requests[i];
    const day = parseRequestDay(row.release_date);
    const code = labelToCode.get(normalizeCommodityLabel(row.main_commodity));
    if (!day || !code) continue;
    const agency = typeof row.agency === "string" ? row.agency.trim() : "";
    insert.run(day, code, agency, row.rfx_status === "Released" ? 1 : 0);
  }
}

function insertPriorDemand(db, demandByL3) {
  const insert = db.prepare("INSERT OR REPLACE INTO prior (l3, open_now, agencies) VALUES (?, ?, ?)");
  const entries = Object.entries(demandByL3 || {});
  for (let i = 0; i < entries.length; i += 1) {
    const [code, row] = entries[i];
    if (!row || typeof row.open_total !== "number") continue;
    insert.run(code, row.open_total, agencyNamesFromPrior(row));
  }
}

export function demandByCategory(requests, demandByL3, labelToCode, asOfCap = null) {
  const db = openDatabase();
  try {
    for (const [label, code] of labelToCode || []) {
      db.prepare("INSERT OR IGNORE INTO l3 (code, label, catchall) VALUES (?, ?, 0)").run(code, label);
    }
    insertRequests(db, requests, labelToCode || new Map());
    insertPriorDemand(db, demandByL3);
    const asOf = demandAsOf(db, asOfCap);
    const start = asOf ? shiftMonths(asOf, -24) : null;
    const packed = db.prepare(`
      SELECT json_group_object(l3.code, json_object(
        'released_24_months', COALESCE((SELECT COUNT(*) FROM req WHERE req.l3 = l3.code AND req.day >= ? AND req.day <= ?), 0),
        'open_now', COALESCE(prior.open_now, (SELECT COUNT(*) FROM req WHERE req.l3 = l3.code AND req.open = 1), 0),
        'agencies', json(CASE
          WHEN prior.agencies IS NOT NULL AND prior.agencies != '[]' THEN prior.agencies
          ELSE COALESCE((
            SELECT json_group_array(agency) FROM (
              SELECT agency FROM req
              WHERE req.l3 = l3.code AND agency != '' AND day >= ? AND day <= ?
              GROUP BY agency
              ORDER BY COUNT(*) DESC, agency ASC
              LIMIT 3
            )
          ), '[]')
        END)
      )) AS payload
      FROM l3
      LEFT JOIN prior ON prior.l3 = l3.code
    `).get(start || "", asOf || "", start || "", asOf || "");
    const byCode = new Map(Object.entries(packed?.payload ? JSON.parse(packed.payload) : {}));
    return { asOf: asOf || null, start, byCode };
  } finally {
    db.close();
  }
}

function demandAsOf(db, asOfCap) {
  const row = asOfCap
    ? db.prepare("SELECT MAX(day) AS day FROM req WHERE day <= ?").get(asOfCap)
    : db.prepare("SELECT MAX(day) AS day FROM req").get();
  return row?.day || "";
}

function agencyNames(db, row, start, asOf) {
  if (row.prior_agencies) {
    const parsed = JSON.parse(row.prior_agencies);
    if (Array.isArray(parsed) && parsed.length) return parsed.slice(0, 3);
  }
  const ranked = db.prepare(`
    SELECT agency FROM req
    WHERE l3 = ? AND agency != '' AND day >= ? AND day <= ?
    GROUP BY agency
    ORDER BY COUNT(*) DESC, agency ASC
    LIMIT 3
  `).all(row.code, start || "", asOf || "");
  const names = [];
  for (let i = 0; i < ranked.length; i += 1) names.push(ranked[i].agency);
  return names;
}

function rememberLabel(map, category) {
  if (category?.level === 3 && category.label && category.code) {
    map.set(normalizeCommodityLabel(category.label), String(category.code));
  }
}

function agencyNamesFromPrior(row) {
  const names = [];
  const list = Array.isArray(row.top_buying_agencies) ? row.top_buying_agencies : [];
  const limit = list.length < 3 ? list.length : 3;
  for (let i = 0; i < limit; i += 1) {
    if (list[i] && list[i].name) names.push(list[i].name);
  }
  return JSON.stringify(names);
}

function labelMap(taxonomy) {
  const map = new Map();
  const categories = taxonomy.categories || [];
  for (let i = 0; i < categories.length; i += 1) rememberLabel(map, categories[i]);
  return map;
}

/**
 * @param {{ firms: object[], taxonomy: object, demandByL3?: object, requests?: object[], asOfCap?: string|null }} input
 */
export function buildCityWordingIndex({ firms, taxonomy, demandByL3 = {}, requests = [], asOfCap = null }) {
  const db = openDatabase();
  try {
    insertTaxonomy(db, taxonomy);
    db.function("term_hash", (value) => createHash("sha256").update(String(value)).digest("hex"));
    const firmInsert = db.prepare("INSERT INTO firm (id, specialist) VALUES (?, ?)");
    const linkInsert = db.prepare("INSERT INTO firm_l3 (firm, l3) VALUES (?, ?)");
    const mentionInsert = db.prepare("INSERT OR IGNORE INTO mention (firm, gkey, surface, specialist) VALUES (?, ?, ?, ?)");
    const lookup = db.prepare("SELECT l3 FROM nigp WHERE code = ? AND l3 IN (SELECT code FROM l3)");
    let brokers = 0;
    let nextId = 0;
    for (let i = 0; i < firms.length; i += 1) {
      const broker = insertFirm(db, firmInsert, linkInsert, mentionInsert, lookup, firms[i], nextId);
      if (broker === null) continue;
      if (broker) brokers += 1;
      nextId += 1;
    }
    insertRequests(db, requests, labelMap(taxonomy));
    insertPriorDemand(db, demandByL3);
    const asOf = demandAsOf(db, asOfCap);
    const start = asOf ? shiftMonths(asOf, -24) : null;
    const specialistFirms = db.prepare("SELECT COUNT(*) AS n FROM firm WHERE specialist = 1").get().n;
    const packed = db.prepare(`
      WITH spec AS (SELECT COUNT(*) AS n FROM firm WHERE specialist = 1),
      base AS (
        SELECT l3, COUNT(*) AS n FROM firm_l3
        WHERE firm IN (SELECT id FROM firm WHERE specialist = 1)
        GROUP BY l3
      ),
      spec_users AS (
        SELECT gkey, COUNT(DISTINCT firm) AS n
        FROM mention WHERE specialist = 1
        GROUP BY gkey
        HAVING n >= 2
      ),
      all_users AS (
        SELECT gkey, COUNT(DISTINCT firm) AS n FROM mention GROUP BY gkey
      ),
      spec_holders AS (
        SELECT mention.gkey AS gkey, firm_l3.l3 AS l3, COUNT(DISTINCT mention.firm) AS n
        FROM mention
        JOIN firm_l3 ON firm_l3.firm = mention.firm
        WHERE mention.specialist = 1
        GROUP BY mention.gkey, firm_l3.l3
      ),
      all_holders AS (
        SELECT mention.gkey AS gkey, firm_l3.l3 AS l3, COUNT(DISTINCT mention.firm) AS n
        FROM mention
        JOIN firm_l3 ON firm_l3.firm = mention.firm
        GROUP BY mention.gkey, firm_l3.l3
      ),
      ranked AS (
        SELECT spec_holders.gkey AS gkey,
          spec_holders.l3 AS l3,
          l3.label AS label,
          all_holders.n AS firms,
          ROUND((spec_holders.n * 1.0 / spec_users.n) / (base.n * 1.0 / spec.n), 2) AS lift,
          ROW_NUMBER() OVER (
            PARTITION BY spec_holders.gkey
            ORDER BY all_holders.n DESC,
              (spec_holders.n * 1.0 / spec_users.n) / (base.n * 1.0 / spec.n) DESC,
              spec_holders.l3 ASC
          ) AS rk
        FROM spec_holders
        JOIN spec_users ON spec_users.gkey = spec_holders.gkey
        JOIN all_holders ON all_holders.gkey = spec_holders.gkey AND all_holders.l3 = spec_holders.l3
        JOIN base ON base.l3 = spec_holders.l3
        JOIN l3 ON l3.code = spec_holders.l3
        JOIN spec
        WHERE spec_holders.n >= ${MIN_CATEGORY_FIRMS}
          AND l3.catchall = 0
          AND (spec_holders.n * 1.0 / spec_users.n) / (base.n * 1.0 / spec.n) >= ${MIN_LIFT}
      ),
      spelling AS (
        SELECT gkey, surface FROM (
          SELECT gkey, surface, COUNT(*) AS n,
            ROW_NUMBER() OVER (PARTITION BY gkey ORDER BY COUNT(*) DESC, surface ASC) AS rk
          FROM mention
          GROUP BY gkey, surface
        ) WHERE rk = 1
      )
      SELECT json_group_object(
        spelling.surface,
        json_object(
          'firms', all_users.n,
          'low_support', CASE WHEN all_users.n <= ${LOW_SUPPORT_MAX} THEN json('true') ELSE json('false') END,
          'categories', json(COALESCE((
            SELECT json_group_array(json(item)) FROM (
              SELECT json_object(
                'code', ranked.l3,
                'label', ranked.label,
                'firms', ranked.firms,
                'lift', ranked.lift,
                'demand', json_object(
                  'released_24_months', COALESCE((SELECT COUNT(*) FROM req WHERE req.l3 = ranked.l3 AND req.day >= ? AND req.day <= ?), 0),
                  'open_now', COALESCE(prior.open_now, (SELECT COUNT(*) FROM req WHERE req.l3 = ranked.l3 AND req.open = 1), 0),
                  'agencies', json(CASE
                    WHEN prior.agencies IS NOT NULL AND prior.agencies != '[]' THEN prior.agencies
                    ELSE COALESCE((
                      SELECT json_group_array(agency) FROM (
                        SELECT agency FROM req
                        WHERE req.l3 = ranked.l3 AND agency != '' AND day >= ? AND day <= ?
                        GROUP BY agency
                        ORDER BY COUNT(*) DESC, agency ASC
                        LIMIT 3
                      )
                    ), '[]')
                  END)
                )
              ) AS item
              FROM ranked
              LEFT JOIN prior ON prior.l3 = ranked.l3
              WHERE ranked.gkey = spelling.gkey AND ranked.rk <= ${MAX_CATEGORIES}
              ORDER BY ranked.rk ASC
            )
          ), '[]'))
        )
      ) AS terms_json
      FROM spelling
      JOIN spec_users ON spec_users.gkey = spelling.gkey
      JOIN all_users ON all_users.gkey = spelling.gkey
      WHERE term_hash(spelling.surface) != ?
        AND (
          all_users.n <= ${LOW_SUPPORT_MAX}
          OR EXISTS (SELECT 1 FROM ranked WHERE ranked.gkey = spelling.gkey)
        )
    `).get(start || "", asOf || "", start || "", asOf || "", UNPUBLISHED_TERM_SHA256);
    const terms = packed?.terms_json ? JSON.parse(packed.terms_json) : {};
    return {
      terms,
      demand_as_of: asOf || null,
      demand_window_start: start,
      specialist_firms: specialistFirms,
      broker_firms: brokers,
    };
  } finally {
    db.close();
  }
}

function checkCategory(term, category, findings) {
  if (category.firms < MIN_CATEGORY_FIRMS) findings.push(`${term} ${category.code} firms`);
  if (!(category.lift >= MIN_LIFT)) findings.push(`${term} ${category.code} lift`);
  if (catchAllCategory(category.label)) findings.push(`${term} catch-all ${category.label}`);
  const demand = category.demand;
  if (!demand || typeof demand.released_24_months !== "number" || typeof demand.open_now !== "number") {
    findings.push(`${term} ${category.code} demand`);
  }
  if (!Array.isArray(demand?.agencies) || demand.agencies.length > 3) findings.push(`${term} ${category.code} agencies`);
}

function checkTerm(term, row, findings) {
  if (typeof row.firms !== "number" || row.firms < 2) findings.push(`${term} firms`);
  if (Boolean(row.low_support) !== (row.firms <= LOW_SUPPORT_MAX)) findings.push(`${term} low_support`);
  if (!Array.isArray(row.categories) || row.categories.length > MAX_CATEGORIES) findings.push(`${term} categories`);
  const categories = row.categories || [];
  for (let i = 0; i < categories.length; i += 1) checkCategory(term, categories[i], findings);
}

export function integrityFindings(index, terms) {
  const findings = [];
  if (index?.schema !== SCHEMA) findings.push("schema");
  if (!index?.generated_at) findings.push("generated_at");
  if (!index?.source_dates?.firms) findings.push("source_dates.firms");
  if (!index?.source_dates?.categories) findings.push("source_dates.categories");
  if (!index?.source_dates?.requests) findings.push("source_dates.requests");
  if (!Array.isArray(index?.data_sources) || index.data_sources.length < 1) findings.push("data_sources");
  for (const [term, row] of terms) checkTerm(term, row, findings);
  return findings;
}
