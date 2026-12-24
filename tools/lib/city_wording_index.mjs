/**
 * Everyday words in certified-firm work descriptions, and the City commodity
 * categories those firms register under.
 *
 * A firm that registers more than the product-space broker cut of distinct
 * third-level categories does not create a word or a category on its own.
 * A category is listed when at least three specialist firms that use the word
 * hold it, and it is at least twice as common among those specialists as among
 * all specialist firms. Published firm counts still include every firm that
 * uses the word, so a generalist that uses an ordinary word is counted.
 * Words used by two, three or four firms are kept and marked low_support.
 */
import { createHash } from "node:crypto";
import { THRESHOLDS } from "../build_vendor_product_space.mjs";
import { normalizeCommodityLabel } from "../../site/procurement_code_catalog.mjs";

// Spellings withheld from the public index. The check is the hash, so the
// spelling itself is not stored here.
const UNPUBLISHED_TERM_SHA256 = new Set([
  "e5af78f00ddc515a3685c1b0f392c4241b2cb36415a87bdaed229b598ecd74cb",
]);

export const SCHEMA = "cityscroll.city_wording_index.v1";
export const SHARD_SCHEMA = "cityscroll.city_wording_shard.v1";
export const BYTE_LIMIT = 20 * 1024;
export const MAX_CATEGORIES = 6;
export const MIN_CATEGORY_FIRMS = 3;
export const MIN_LIFT = 2;
export const LOW_SUPPORT_MAX = 4;

const STOP = new Set(
  "a an the and or of for to in on with by from as at our we their its also such per via into over under than then this that these those be is are was were been being not no nor but if so it you your they them can may will shall new york nyc city inc llc corp co ltd services service provider providers provide providing provides firm firms business businesses based located offering offer offers offered work works working all any both each more most some very using use used uses including other across within without about into onto per via company companies".split(/\s+/),
);

export function catchAllCategory(label) {
  return /miscellaneous|sale and surplus|^other\b/i.test(String(label || ""));
}

export function stemWord(word) {
  let w = word;
  if (w.length > 4 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 5 && w.endsWith("ed")) w = w.slice(0, -2);
  else if (w.length > 5 && /(?:or|er)$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 6 && w.endsWith("ion")) w = w.slice(0, -3);
  else if (w.length > 5 && w.endsWith("e")) w = w.slice(0, -1);
  return w || word;
}

function contentWords(text) {
  const norm = String(text || "").normalize("NFKC").toLowerCase().replace(/([a-z])\.(?=[a-z])/g, "$1");
  return norm.split(/[^a-z0-9]+/).filter((word) => word.length >= 2 && !STOP.has(word) && !/^\d+$/.test(word));
}

/** Group key plus the spelling to show. One entry per word or two-word phrase. */
export function termMentions(text) {
  const words = contentWords(text);
  const mentions = new Map();
  const add = (key, surface) => {
    if (!key || STOP.has(surface)) return;
    const prev = mentions.get(key);
    if (!prev || surface.length < prev.length) mentions.set(key, surface);
  };
  const stems = words.map(stemWord);
  for (let i = 0; i < words.length; i += 1) add(stems[i], words[i]);
  for (let i = 0; i < words.length - 1; i += 1) {
    if (stems[i] === stems[i + 1]) continue;
    add(`${stems[i]} ${stems[i + 1]}`, `${words[i]} ${words[i + 1]}`);
  }
  if (/\bartificial intelligence\b/i.test(String(text || ""))) add("ai", "ai");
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

function round2(value) {
  return Math.round(value * 100) / 100;
}

export function parseRequestDay(value) {
  const text = String(value || "").trim();
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const us = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!us) return null;
  return `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
}

export function shiftMonths(isoDay, delta) {
  const [year, month, day] = isoDay.split("-").map(Number);
  const total = year * 12 + (month - 1) + delta;
  const nextYear = Math.floor(total / 12);
  const nextMonth = total % 12;
  const dim = new Date(Date.UTC(nextYear, nextMonth + 1, 0)).getUTCDate();
  const nextDay = Math.min(day, dim);
  return `${nextYear}-${String(nextMonth + 1).padStart(2, "0")}-${String(nextDay).padStart(2, "0")}`;
}

/**
 * Demand for each third-level category. Open counts and agency names are reused
 * from demand_by_l3 when that file already has them. Released counts always come
 * from the request rows.
 */
export function demandByCategory(requests, demandByL3, labelToCode, asOfCap = null) {
  const dated = [];
  for (const row of requests || []) {
    const day = parseRequestDay(row.release_date);
    const label = normalizeCommodityLabel(row.main_commodity);
    const code = labelToCode.get(label);
    if (!day || !code) continue;
    dated.push({
      day,
      code,
      agency: typeof row.agency === "string" ? row.agency.trim() : "",
      open: row.rfx_status === "Released",
    });
  }
  // A few request rows carry a release date past every other source date. Those
  // typos must not push the 24-month window into the future.
  const capped = asOfCap ? dated.filter((row) => row.day <= asOfCap) : dated;
  const asOf = capped.reduce((max, row) => (row.day > max ? row.day : max), "");
  const start = asOf ? shiftMonths(asOf, -24) : null;
  const released = new Map();
  const open = new Map();
  const agencies = new Map();
  for (const row of dated) {
    if (start && row.day >= start && row.day <= asOf) {
      released.set(row.code, (released.get(row.code) || 0) + 1);
      if (row.agency) {
        if (!agencies.has(row.code)) agencies.set(row.code, new Map());
        const bag = agencies.get(row.code);
        bag.set(row.agency, (bag.get(row.agency) || 0) + 1);
      }
    }
    if (row.open) open.set(row.code, (open.get(row.code) || 0) + 1);
  }
  const out = new Map();
  const codes = new Set([...released.keys(), ...open.keys(), ...Object.keys(demandByL3 || {})]);
  for (const code of codes) {
    const prior = demandByL3?.[code];
    const reusedOpen = prior && typeof prior.open_total === "number" ? prior.open_total : null;
    const reusedAgencies = Array.isArray(prior?.top_buying_agencies) && prior.top_buying_agencies.length
      ? prior.top_buying_agencies.slice(0, 3).map((agency) => agency.name).filter(Boolean)
      : null;
    const counted = [...(agencies.get(code)?.entries() || [])]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 3)
      .map(([name]) => name);
    out.set(code, {
      released_24_months: released.get(code) || 0,
      open_now: reusedOpen === null ? (open.get(code) || 0) : reusedOpen,
      agencies: reusedAgencies || counted,
    });
  }
  return { asOf, start, byCode: out };
}

function emptyDemand() {
  return { released_24_months: 0, open_now: 0, agencies: [] };
}

/**
 * @param {{ firms: object[], taxonomy: object, demandByL3?: object, requests?: object[] }} input
 * @returns {{ terms: Record<string, object>, demand_as_of: string|null, demand_window_start: string|null, specialist_firms: number, broker_firms: number }}
 */
export function buildCityWordingIndex({ firms, taxonomy, demandByL3 = {}, requests = [], asOfCap = null }) {
  const codeToL3 = new Map();
  for (const entry of taxonomy.codes || []) {
    if (entry?.code && entry?.l3) codeToL3.set(String(entry.code), String(entry.l3));
  }
  const labels = new Map();
  const labelToCode = new Map();
  for (const category of taxonomy.categories || []) {
    if (category?.level !== 3 || !category.code || !category.label) continue;
    labels.set(String(category.code), category.label);
    labelToCode.set(normalizeCommodityLabel(category.label), String(category.code));
  }
  const demand = demandByCategory(requests, demandByL3, labelToCode, asOfCap);

  const prepared = [];
  let brokerFirms = 0;
  for (const row of firms) {
    const text = firmText(row);
    if (!text) continue;
    const l3 = new Set();
    for (const code of new Set(nigpCodes(row.nigp_codes))) {
      const mapped = codeToL3.get(code);
      if (mapped && labels.has(mapped)) l3.add(mapped);
    }
    const specialist = l3.size > 0 && l3.size <= THRESHOLDS.max_l3_per_firm;
    if (l3.size > THRESHOLDS.max_l3_per_firm) brokerFirms += 1;
    prepared.push({ text, l3, specialist });
  }
  const specialists = prepared.filter((firm) => firm.specialist);
  const base = new Map();
  for (const firm of specialists) {
    for (const code of firm.l3) base.set(code, (base.get(code) || 0) + 1);
  }

  const users = new Map();
  const specialistUsers = new Map();
  const specialistHolders = new Map();
  const allHolders = new Map();
  const surfaces = new Map();
  const bump = (map, key, inner) => {
    if (!map.has(key)) map.set(key, new Map());
    const bag = map.get(key);
    bag.set(inner, (bag.get(inner) || 0) + 1);
  };
  prepared.forEach((firm, index) => {
    for (const [key, surface] of termMentions(firm.text)) {
      if (!users.has(key)) users.set(key, new Set());
      users.get(key).add(index);
      bump(surfaces, key, surface);
      if (firm.specialist) {
        if (!specialistUsers.has(key)) specialistUsers.set(key, new Set());
        specialistUsers.get(key).add(index);
        for (const code of firm.l3) bump(specialistHolders, key, code);
      }
      for (const code of firm.l3) bump(allHolders, key, code);
    }
  });

  const terms = {};
  for (const [key, specialistSet] of specialistUsers) {
    if (specialistSet.size < 2) continue;
    const publishedUsers = users.get(key).size;
    const lowSupport = publishedUsers >= 2 && publishedUsers <= LOW_SUPPORT_MAX;
    const holderBag = specialistHolders.get(key) || new Map();
    const allBag = allHolders.get(key) || new Map();
    const categories = [];
    for (const [code, specialistCount] of holderBag) {
      const label = labels.get(code);
      if (!label || catchAllCategory(label)) continue;
      if (specialistCount < MIN_CATEGORY_FIRMS) continue;
      const background = base.get(code) / specialists.length;
      const lift = (specialistCount / specialistSet.size) / background;
      if (!(lift >= MIN_LIFT)) continue;
      categories.push({
        code,
        label,
        firms: allBag.get(code) || specialistCount,
        lift: round2(lift),
        demand: demand.byCode.get(code) || emptyDemand(),
      });
    }
    categories.sort((a, b) => b.firms - a.firms || b.lift - a.lift || a.code.localeCompare(b.code));
    const kept = categories.slice(0, MAX_CATEGORIES);
    if (!kept.length && !lowSupport) continue;
    const spelling = [...(surfaces.get(key)?.entries() || [])].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
    const spellingHash = createHash("sha256").update(spelling).digest("hex");
    if (UNPUBLISHED_TERM_SHA256.has(spellingHash)) continue;
    terms[spelling] = {
      firms: publishedUsers,
      low_support: lowSupport,
      categories: kept,
    };
  }

  return {
    terms,
    demand_as_of: demand.asOf || null,
    demand_window_start: demand.start,
    specialist_firms: specialists.length,
    broker_firms: brokerFirms,
  };
}

export function integrityFindings(index, terms) {
  const findings = [];
  if (index?.schema !== SCHEMA) findings.push("schema");
  if (!index?.generated_at) findings.push("generated_at");
  for (const field of ["firms", "categories", "requests"]) {
    if (!index?.source_dates?.[field]) findings.push(`source_dates.${field}`);
  }
  if (!Array.isArray(index?.data_sources) || index.data_sources.length < 1) findings.push("data_sources");
  for (const [term, row] of terms) {
    if (typeof row.firms !== "number" || row.firms < 2) findings.push(`${term} firms`);
    if (Boolean(row.low_support) !== (row.firms <= LOW_SUPPORT_MAX)) findings.push(`${term} low_support`);
    if (!Array.isArray(row.categories) || row.categories.length > MAX_CATEGORIES) findings.push(`${term} categories`);
    for (const category of row.categories || []) {
      if (category.firms < MIN_CATEGORY_FIRMS) findings.push(`${term} ${category.code} firms`);
      if (!(category.lift >= MIN_LIFT)) findings.push(`${term} ${category.code} lift`);
      if (catchAllCategory(category.label)) findings.push(`${term} catch-all ${category.label}`);
      const demand = category.demand;
      if (!demand || typeof demand.released_24_months !== "number" || typeof demand.open_now !== "number") {
        findings.push(`${term} ${category.code} demand`);
      }
      if (!Array.isArray(demand?.agencies) || demand.agencies.length > 3) findings.push(`${term} ${category.code} agencies`);
    }
  }
  return findings;
}
