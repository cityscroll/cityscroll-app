#!/usr/bin/env node
/**
 * Vendor product space: broker-filtered L3 adjacency for City-certified firms, plus Checkbook
 * procurement-method ladders, written to site/data/vendor_product_space.json.
 *
 *   node tools/build_vendor_product_space.mjs [--site-dir site] [--out site/data/vendor_product_space.json]
 *   node tools/build_vendor_product_space.mjs --check [--site-dir site]
 *
 * Inputs are local materializations only; this tool never calls a publisher:
 *   - SBS Certified Business List (Open Data ci93-uc8s), as the sharded directory the first-class
 *     refresh writes under site/data/sbs_certified_businesses{.json,/}.
 *   - Checkbook NYC registered contracts, as site/data/analytics_registered_contracts{.json,/}.
 *   - The official NYC commodity taxonomy, site/data/procurement_codes/nyc-commodity-categories.json.
 *
 * Every firm's NIGP codes are mapped by exact 5-digit code onto NYC L3 categories. Firms listing
 * more than MAX_L3_PER_FIRM distinct L3 categories are generalist brokers and leave the cohort before
 * co-occurrence is counted. An edge seed -> target survives only with at least MIN_PEERS specialist
 * firms holding both and a lift of at least MIN_LIFT, and only if the reviewed denylist in
 * PRECISION_AUDIT does not name it. The size measure is median(largest_value_of_contract), a
 * self-reported revenue-size proxy. NYC does not publish vendor profit margins and this file makes
 * no margin claim.
 *
 * Output is compact JSON with recursively sorted keys. generated_at is the newest input vintage, so
 * a rebuild over the same inputs is byte-identical.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const SCHEMA_VERSION = "cityscroll.vendor_product_space.v1";
export const ARTIFACT_PATH = "site/data/vendor_product_space.json";
export const SBS_MANIFEST = "data/sbs_certified_businesses.json";
export const CHECKBOOK_MANIFEST = "data/analytics_registered_contracts.json";
export const TAXONOMY_PATH = "data/procurement_codes/nyc-commodity-categories.json";
export const SBS_DATASET_ID = "ci93-uc8s";
export const SBS_CONTRACT_ID = "sbs-certified-business-list";
export const CHECKBOOK_CONTRACT_ID = "checkbook-contracts";

export const METRIC_KIND = "revenue_size_proxy";
export const LADDER_METRIC_KIND = "award_size_ratio";

export const THRESHOLDS = Object.freeze({
  max_l3_per_firm: 8,
  min_peers: 5,
  min_lift: 2.0,
  max_edges_per_seed: 12,
  min_ladder_vendors: 10,
  broker_raw_nigp_reporting_cut: 10,
});

// Award methods whose awards are City Council or Borough President discretionary allocations.
// Those contracts are commonly registered after work starts, so a "step" into or out of them says
// more about funding route than about a vendor's competitive growth.
export const DISCRETIONARY_METHODS = Object.freeze([
  "BORO NEEDS/DISCRETIONARY FUND",
  "SM PURCHASE COUNCIL & BP NEEDS",
]);

/**
 * Reviewed precision audit and denylist (versioned). One entry per audited trade, keyed by its
 * official L3 seed code and exact label. `denied` names surviving edges judged to be false
 * positives, each with its reason; the builder applies exactly these and reports every one.
 * `review_status` is honest about who reviewed: label-semantics review of every surviving edge
 * against the official L3 labels, not yet confirmed by a human trade expert.
 */
export const PRECISION_AUDIT = Object.freeze({
  audit_version: "2026-12-19.v1",
  review_status: "label_semantics_reviewed_pending_human_confirmation",
  review_basis:
    "Each surviving edge for the audited seed was read against the official L3 labels and kept only when a "
    + "specialist firm in the seed trade could plausibly deliver the target work with its own crew, equipment "
    + "or supply chain. Edges explained by bundled resale, generic office supply or broker-style catalog "
    + "listing were denied with a reason. Peer counts cited in reasons were measured on the SBS list as updated "
    + "2026-12-08 against the 2026-11-11 taxonomy snapshot; a later rebuild reports its own counts.",
  pilot_trades: ["063", "087", "037", "351", "338", "110"],
  trades: [
    {
      trade: "Fresh food supply", seed_l3: "063", seed_label: "Perishable Foods",
      denied: [
        { target_l3: "091", target_label: "Office Equipment", reason: "All 18 peers reach Office Equipment through 961 miscellaneous-service codes; reselling office equipment is catalog listing, not a food supply-chain step." },
        { target_l3: "094", target_label: "Sale and Surplus Items", reason: "Surplus-goods resale listing; it names no capability a fresh-food supplier delivers with its own cold chain." },
      ],
    },
    {
      trade: "Trucking, shipping and logistics", seed_l3: "087", seed_label: "Shipping and Logistics Services",
      denied: [
        { target_l3: "086", target_label: "Printing Services", reason: "Known false positive from the pilot: logistics firms co-list print-and-mail fulfilment, but printing needs presses and prepress staff a trucking or logistics specialist does not run." },
        { target_l3: "092", target_label: "Office Supplies", reason: "Five peers through scattered supply codes; office-supply resale is catalog listing, not a logistics capability." },
        { target_l3: "353", target_label: "Miscellaneous Professional Services", reason: "Catch-all L3 built from 961-963 miscellaneous codes; it names no specific trade a first-time bidder could step into." },
      ],
    },
    { trade: "Janitorial and cleaning", seed_l3: "037", seed_label: "Cleaning and Laundry Services", denied: [] },
    {
      trade: "IT and systems consulting", seed_l3: "351", seed_label: "IT Consulting",
      denied: [
        { target_l3: "352", target_label: "Medical and Human Service Consulting", reason: "191 of 192 peers reach this L3 through broad 918 consulting codes; a generic consulting listing, not a clinical or human-service capability." },
        { target_l3: "341", target_label: "Construction Consulting", reason: "All 40 peers reach this L3 through broad 918 consulting codes; IT consultancies do not deliver construction advisory work from that listing." },
        { target_l3: "350", target_label: "Insurance Consulting", reason: "All peers reach this L3 through broad 918 consulting codes; insurance advisory is a separate licensed practice." },
        { target_l3: "313", target_label: "Public Relations Services", reason: "69 of 71 peers reach this L3 through broad 918 and 961 codes; marketing and press work is not an IT delivery step." },
      ],
    },
    {
      trade: "Graphic design, printing and signage", seed_l3: "338", seed_label: "Graphic Design and Visual Art Services",
      denied: [
        { target_l3: "091", target_label: "Office Equipment", reason: "17 of 21 peers reach this L3 through office-machine sale and rental codes; equipment resale is not a design-service step." },
        { target_l3: "011", target_label: "Art Supplies and Equipment", reason: "Art-supply resale is a catalog line; selling supplies is not a design-service upgrade." },
        { target_l3: "314", target_label: "Building and Structural Architecture", reason: "Building architecture needs a licensed architect of record; a graphic design studio cannot step into it from shared design codes." },
      ],
    },
    { trade: "General construction", seed_l3: "110", seed_label: "General Contractor/Construction Services", denied: [] },
    {
      trade: "Business consulting", seed_l3: "346", seed_label: "Business Consulting",
      denied: [
        { target_l3: "040", target_label: "Facilities Management Services", reason: "142 of 156 peers reach this L3 through 958 management-services codes the taxonomy files under facilities; a generic management listing, not building operation." },
      ],
    },
    {
      trade: "Building maintenance and repair", seed_l3: "101", seed_label: "Building Maintenance and Repair Services",
      denied: [
        { target_l3: "084", target_label: "Miscellaneous Administrative Services", reason: "Catch-all administrative L3; it names no building trade a maintenance contractor would step into." },
      ],
    },
    { trade: "Advertising and media buying", seed_l3: "312", seed_label: "Advertising Services", denied: [] },
    {
      trade: "Architecture", seed_l3: "323", seed_label: "General Architecture Services and Consulting",
      denied: [
        { target_l3: "299", target_label: "Other Telecommunication Services", reason: "Seven peers through scattered 907, 208 and 209 codes; telecommunications service is not an architectural practice step." },
      ],
    },
    {
      trade: "Education and training providers", seed_l3: "370", seed_label: "Education and Training Services",
      denied: [
        { target_l3: "381", target_label: "Medical Laboratory Equipment and Supplies", reason: "29 of 31 peers reach this L3 through 924 codes the taxonomy files under laboratory supplies; an education provider is not a medical laboratory supplier." },
      ],
    },
    {
      trade: "Events and entertainment", seed_l3: "014", seed_label: "Event and Entertainment Services",
      denied: [
        { target_l3: "296", target_label: "Internet Services", reason: "All seven peers reach this L3 through 915 communications and media codes; event production is not internet service provision." },
        { target_l3: "091", target_label: "Office Equipment", reason: "15 of 18 peers reach this L3 through 961 miscellaneous codes; office-equipment resale is not an event-production step." },
        { target_l3: "085", target_label: "Office Equipment Services", reason: "13 of 14 peers reach this L3 through 985, 977 and 981 codes; servicing office machines is not an event-production step." },
        { target_l3: "084", target_label: "Miscellaneous Administrative Services", reason: "Catch-all administrative L3; it names no specific trade an events firm would step into." },
      ],
    },
    { trade: "Painting and plastering", seed_l3: "115", seed_label: "Painting/Plastering/Finishing Services", denied: [] },
    { trade: "Engineering", seed_l3: "324", seed_label: "General Engineering Services and Consulting", denied: [] },
    { trade: "Flooring", seed_l3: "109", seed_label: "Flooring Services", denied: [] },
    { trade: "Masonry", seed_l3: "114", seed_label: "Masonry Services", denied: [] },
    { trade: "Carpentry", seed_l3: "102", seed_label: "Carpentry Services", denied: [] },
    {
      trade: "Facilities management", seed_l3: "040", seed_label: "Facilities Management Services",
      denied: [
        { target_l3: "236", target_label: "IT Managed Services", reason: "All eight peers reach this L3 through the same 958 management-services codes; facility operation is not managed IT service." },
        { target_l3: "381", target_label: "Medical Laboratory Equipment and Supplies", reason: "All five peers reach this L3 through 924 codes the taxonomy files under laboratory supplies; not a facilities capability." },
      ],
    },
    {
      trade: "Construction management and estimating", seed_l3: "343", seed_label: "General Construction Management, Scheduling and Cost Estimation Services",
      denied: [
        { target_l3: "083", target_label: "Insurance Services", reason: "All seven peers reach this L3 through 961 and 953 miscellaneous codes; insurance brokerage is a separate licensed practice." },
        { target_l3: "084", target_label: "Miscellaneous Administrative Services", reason: "Catch-all administrative L3; it names no specific trade a construction manager would step into." },
      ],
    },
    { trade: "Electrical", seed_l3: "105", seed_label: "Electrical Services", denied: [] },
    {
      trade: "Security guard services", seed_l3: "383", seed_label: "Law Enforcement and Guard Services",
      denied: [
        { target_l3: "340", target_label: "Video and Photography Services", reason: "All 14 peers reach this L3 through 915 communications and media codes; this L3 is media production under art and design, not guard work." },
        { target_l3: "307", target_label: "Video Services", reason: "All six peers reach this L3 through 915 communications and media codes; video service is not a guard-service capability." },
        { target_l3: "122", target_label: "Hazardous Materials (Asbestos/Lead/Mold) Services", reason: "All eight peers reach this L3 through 990 codes; asbestos, lead and mold abatement is a separately licensed construction trade." },
      ],
    },
    { trade: "HVAC", seed_l3: "111", seed_label: "HVAC Services", denied: [] },
    { trade: "Roofing and siding", seed_l3: "117", seed_label: "Roofing/Siding Services", denied: [] },
    {
      trade: "Web development", seed_l3: "228", seed_label: "Comprehensive Web Development and Management Services",
      denied: [
        { target_l3: "011", target_label: "Art Supplies and Equipment", reason: "Art-supply resale is a catalog line; selling supplies is not a web-development upgrade." },
        { target_l3: "334", target_label: "Specialized Architecture", reason: "Architecture needs a licensed architect of record; a web studio cannot step into it from shared design codes." },
      ],
    },
    { trade: "Accounting and audit", seed_l3: "360", seed_label: "Accounting, Auditing and Budgeting", denied: [] },
    { trade: "Plumbing", seed_l3: "116", seed_label: "Plumbing Services", denied: [] },
  ],
});

// ---------------------------------------------------------------------------------------------
// Pure helpers

export function canonicalJson(value) {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = sortKeys(value[key]);
    }
    return out;
  }
  return value;
}

export function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function round(value, places) {
  if (value === null || !Number.isFinite(value)) return null;
  const f = 10 ** places;
  return Math.round(value * f) / f;
}

function parseAmount(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).replace(/[$,\s]/g, ""));
  return Number.isFinite(n) ? n : null;
}

function nigpList(value) {
  if (Array.isArray(value)) return value.map((c) => String(c).trim()).filter(Boolean);
  if (typeof value !== "string") return [];
  return value.split("|").map((c) => c.trim()).filter(Boolean);
}

/** Index the official taxonomy: 5-digit code -> L3 code, and L3 code -> label. */
export function indexTaxonomy(taxonomy) {
  const codeToL3 = new Map();
  for (const entry of taxonomy.codes || []) {
    if (entry?.code && entry?.l3) codeToL3.set(String(entry.code), String(entry.l3));
  }
  const l3Labels = new Map();
  for (const category of taxonomy.categories || []) {
    if (category?.level === 3) l3Labels.set(String(category.code), category.label);
  }
  return { codeToL3, l3Labels };
}

/**
 * Validate the reviewed audit against the taxonomy. Returns findings; an empty list means usable.
 */
export function auditFindings(audit, l3Labels) {
  const findings = [];
  if (!audit?.audit_version) findings.push("audit_version missing");
  const trades = audit?.trades || [];
  const seeds = new Set();
  for (const trade of trades) {
    const at = `audit trade ${trade?.seed_l3}`;
    if (!trade?.trade) findings.push(`${at}: trade name missing`);
    if (seeds.has(trade.seed_l3)) findings.push(`${at}: duplicate seed`);
    seeds.add(trade.seed_l3);
    if (l3Labels && l3Labels.get(trade.seed_l3) !== trade.seed_label) {
      findings.push(`${at}: seed_label ${JSON.stringify(trade.seed_label)} does not match taxonomy`);
    }
    for (const denied of trade.denied || []) {
      if (l3Labels && l3Labels.get(denied.target_l3) !== denied.target_label) {
        findings.push(`${at}: denied target ${denied.target_l3} label does not match taxonomy`);
      }
      if (typeof denied.reason !== "string" || denied.reason.trim().length < 20) {
        findings.push(`${at}: denied target ${denied.target_l3} needs a cited reason`);
      }
    }
  }
  for (const seed of audit?.pilot_trades || []) {
    if (!seeds.has(seed)) findings.push(`pilot trade ${seed} missing from audit`);
  }
  return findings;
}

/**
 * Map SBS rows (normalized directory rows or raw publisher rows) onto L3 sets.
 * Returns the cohort and its measured counts; no firm identifier leaves this function.
 */
export function buildFirmCohort(rows, codeToL3, thresholds = THRESHOLDS) {
  const counts = {
    total_firms: rows.length,
    firms_with_nigp: 0,
    firms_with_mapped_l3: 0,
    firms_without_mapped_l3: 0,
    raw_nigp_gt_reporting_cut: 0,
    l3_gt_10: 0,
    brokers_dropped_l3_gt_max: 0,
    specialist_cohort: 0,
    nigp_codes_listed: 0,
    nigp_codes_unmapped: 0,
  };
  const all = [];
  for (const row of rows) {
    const codes = [...new Set(nigpList(row.nigp_codes))];
    if (codes.length) counts.firms_with_nigp += 1;
    if (codes.length > thresholds.broker_raw_nigp_reporting_cut) counts.raw_nigp_gt_reporting_cut += 1;
    const l3 = new Set();
    for (const code of codes) {
      counts.nigp_codes_listed += 1;
      const mapped = codeToL3.get(code);
      if (mapped) l3.add(mapped);
      else counts.nigp_codes_unmapped += 1;
    }
    if (!l3.size) { counts.firms_without_mapped_l3 += 1; continue; }
    counts.firms_with_mapped_l3 += 1;
    if (l3.size > 10) counts.l3_gt_10 += 1;
    const largest = parseAmount(row.largest_value_of_contract);
    all.push({ l3: [...l3].sort(), largest: largest !== null && largest > 0 ? largest : null });
  }
  const specialists = all.filter((firm) => firm.l3.length <= thresholds.max_l3_per_firm);
  counts.brokers_dropped_l3_gt_max = all.length - specialists.length;
  counts.specialist_cohort = specialists.length;
  return { all, specialists, counts };
}

function membership(firms) {
  const byL3 = new Map();
  firms.forEach((firm, index) => {
    for (const code of firm.l3) {
      if (!byL3.has(code)) byL3.set(code, []);
      byL3.get(code).push(index);
    }
  });
  return byL3;
}

function largestMedian(firms, indexes) {
  const values = [];
  for (const i of indexes) if (firms[i].largest !== null) values.push(firms[i].largest);
  return { median: median(values), n: values.length };
}

function denyKey(seed, target) {
  return `${seed}->${target}`;
}

/**
 * Specialist co-occurrence edges for every seed L3. Returns edges_by_l3 plus pruning counts.
 */
export function buildEdges(cohort, l3Labels, audit = PRECISION_AUDIT, thresholds = THRESHOLDS) {
  const firms = cohort.specialists;
  const total = firms.length;
  const byL3 = membership(firms);
  const unfilteredByL3 = membership(cohort.all);
  const denied = new Map();
  const audited = new Set((audit.trades || []).map((trade) => trade.seed_l3));
  for (const trade of audit.trades || []) {
    for (const d of trade.denied || []) denied.set(denyKey(trade.seed_l3, d.target_l3), { ...d, seed_l3: trade.seed_l3, seed_label: trade.seed_label });
  }
  const counts = {
    seeds_evaluated: 0,
    seeds_with_edges: 0,
    candidate_pairs: 0,
    dropped_min_peers: 0,
    dropped_min_lift: 0,
    dropped_denylist: 0,
    truncated_beyond_max_edges: 0,
    edges_published: 0,
  };
  const denylistApplied = [];
  const edgesByL3 = {};
  const seeds = [...byL3.keys()].sort();
  for (const seed of seeds) {
    counts.seeds_evaluated += 1;
    const members = byL3.get(seed);
    const co = new Map();
    for (const i of members) {
      for (const code of firms[i].l3) {
        if (code === seed) continue;
        if (!co.has(code)) co.set(code, []);
        co.get(code).push(i);
      }
    }
    const seedSize = largestMedian(firms, members);
    const surviving = [];
    for (const target of [...co.keys()].sort()) {
      counts.candidate_pairs += 1;
      const peers = co.get(target);
      if (peers.length < thresholds.min_peers) { counts.dropped_min_peers += 1; continue; }
      const targetFirms = byL3.get(target).length;
      const pGiven = peers.length / members.length;
      const lift = pGiven / (targetFirms / total);
      if (lift < thresholds.min_lift) { counts.dropped_min_lift += 1; continue; }
      const peerSize = largestMedian(firms, peers);
      const ratio = seedSize.median && peerSize.median !== null ? peerSize.median / seedSize.median : null;
      const edge = {
        target_l3: target,
        target_label: l3Labels.get(target) ?? null,
        peers: peers.length,
        target_firms: targetFirms,
        p_target_given_seed: round(pGiven, 4),
        lift: round(lift, 2),
        metric_kind: METRIC_KIND,
        peer_median_largest_contract: peerSize.median === null ? null : Math.round(peerSize.median),
        peer_firms_with_contract_value: peerSize.n,
        uplift_ratio: round(ratio, 2),
        uplift_pct: ratio === null ? null : Math.round((ratio - 1) * 100),
      };
      const deny = denied.get(denyKey(seed, target));
      if (deny) {
        counts.dropped_denylist += 1;
        denylistApplied.push({
          seed_l3: seed, seed_label: l3Labels.get(seed) ?? null, target_l3: target, target_label: edge.target_label,
          peers: edge.peers, lift: edge.lift, reason: deny.reason, audit_version: audit.audit_version,
        });
        continue;
      }
      surviving.push(edge);
    }
    if (!surviving.length) continue;
    surviving.sort((a, b) => b.lift - a.lift || b.peers - a.peers || a.target_l3.localeCompare(b.target_l3));
    const kept = surviving.slice(0, thresholds.max_edges_per_seed);
    counts.truncated_beyond_max_edges += surviving.length - kept.length;
    counts.edges_published += kept.length;
    counts.seeds_with_edges += 1;
    edgesByL3[seed] = {
      seed_label: l3Labels.get(seed) ?? null,
      seed_firms: members.length,
      seed_firms_unfiltered: unfilteredByL3.get(seed)?.length ?? 0,
      seed_median_largest_contract: seedSize.median === null ? null : Math.round(seedSize.median),
      seed_firms_with_contract_value: seedSize.n,
      metric_kind: METRIC_KIND,
      precision_audited: audited.has(seed),
      edges_surviving_filters: surviving.length,
      edges: kept,
    };
  }
  denylistApplied.sort((a, b) => a.seed_l3.localeCompare(b.seed_l3) || a.target_l3.localeCompare(b.target_l3));
  return { edgesByL3, counts, denylistApplied };
}

/**
 * Checkbook method ladders: per exact published vendor name, contracts ordered by start date
 * (registration date when absent, then contract id) collapse to the sequence of distinct award
 * methods in first-use order. Each consecutive pair is one vendor step. The ratio compares the
 * original registered amount of the vendor's first contract under next_method with that of its first
 * contract under first_method.
 */
export function buildMethodLadders(rows, thresholds = THRESHOLDS) {
  const byVendor = new Map();
  let usable = 0;
  for (const row of rows) {
    const amount = parseAmount(row.original_registered_amount);
    if (!row.prime_vendor || !row.award_method || amount === null) continue;
    usable += 1;
    if (!byVendor.has(row.prime_vendor)) byVendor.set(row.prime_vendor, []);
    byVendor.get(row.prime_vendor).push({ ...row, amount });
  }
  const steps = new Map();
  let multiMethodVendors = 0;
  let multiContractVendors = 0;
  for (const contracts of byVendor.values()) {
    if (contracts.length > 1) multiContractVendors += 1;
    contracts.sort((a, b) => String(a.start_date || a.registration_date || "").localeCompare(String(b.start_date || b.registration_date || ""))
      || String(a.prime_contract_id).localeCompare(String(b.prime_contract_id)));
    const firstByMethod = new Map();
    const order = [];
    for (const contract of contracts) {
      if (!firstByMethod.has(contract.award_method)) {
        firstByMethod.set(contract.award_method, contract);
        order.push(contract.award_method);
      }
    }
    if (order.length > 1) multiMethodVendors += 1;
    for (let i = 0; i + 1 < order.length; i += 1) {
      const from = firstByMethod.get(order[i]);
      const to = firstByMethod.get(order[i + 1]);
      if (!(from.amount > 0)) continue;
      const key = `${order[i]}\u0000${order[i + 1]}`;
      if (!steps.has(key)) steps.set(key, { first_method: order[i], next_method: order[i + 1], ratios: [], retro: 0 });
      const step = steps.get(key);
      step.ratios.push(to.amount / from.amount);
      step.retro += (from.registration_timing === "retroactive" ? 1 : 0) + (to.registration_timing === "retroactive" ? 1 : 0);
    }
  }
  const ladders = [];
  let below = 0;
  for (const step of steps.values()) {
    if (step.ratios.length < thresholds.min_ladder_vendors) { below += 1; continue; }
    const retroShare = step.retro / (2 * step.ratios.length);
    const caveats = [];
    if (DISCRETIONARY_METHODS.includes(step.first_method) || DISCRETIONARY_METHODS.includes(step.next_method)) {
      caveats.push("discretionary_fund_method");
    }
    if (retroShare > 0.5) caveats.push("majority_retroactive_registration");
    ladders.push({
      first_method: step.first_method,
      next_method: step.next_method,
      vendor_count: step.ratios.length,
      median_award_ratio: round(median(step.ratios), 2),
      metric_kind: LADDER_METRIC_KIND,
      retroactive_registration_share: round(retroShare, 3),
      caveats,
    });
  }
  ladders.sort((a, b) => b.vendor_count - a.vendor_count || a.first_method.localeCompare(b.first_method) || a.next_method.localeCompare(b.next_method));
  return {
    ladders,
    counts: {
      contracts_read: rows.length,
      contracts_with_vendor_method_amount: usable,
      vendors: byVendor.size,
      multi_contract_vendors: multiContractVendors,
      multi_method_vendors: multiMethodVendors,
      method_pairs_observed: steps.size,
      method_pairs_below_min_vendors: below,
      ladders_published: ladders.length,
    },
  };
}

/** Per-trade precision summary over the audited seeds, measured on this build. */
export function buildAuditSummary(audit, edgesByL3, denylistApplied) {
  const deniedBySeed = new Map();
  for (const d of denylistApplied) deniedBySeed.set(d.seed_l3, (deniedBySeed.get(d.seed_l3) || 0) + 1);
  const triggered = new Set(denylistApplied.map((d) => denyKey(d.seed_l3, d.target_l3)));
  const trades = (audit.trades || []).map((trade) => {
    const kept = edgesByL3[trade.seed_l3]?.edges_surviving_filters ?? 0;
    const deniedCount = deniedBySeed.get(trade.seed_l3) || 0;
    const reviewed = kept + deniedCount;
    return {
      trade: trade.trade,
      seed_l3: trade.seed_l3,
      seed_label: trade.seed_label,
      edges_reviewed: reviewed,
      edges_denied: deniedCount,
      edges_kept: kept,
      precision: reviewed ? round(kept / reviewed, 3) : null,
    };
  }).sort((a, b) => a.seed_l3.localeCompare(b.seed_l3));
  const reviewed = trades.reduce((s, t) => s + t.edges_reviewed, 0);
  const deniedTotal = trades.reduce((s, t) => s + t.edges_denied, 0);
  const untriggered = [];
  for (const trade of audit.trades || []) {
    for (const d of trade.denied || []) {
      if (!triggered.has(denyKey(trade.seed_l3, d.target_l3))) untriggered.push({ seed_l3: trade.seed_l3, target_l3: d.target_l3 });
    }
  }
  return {
    audit_version: audit.audit_version,
    review_status: audit.review_status,
    review_basis: audit.review_basis,
    trades_audited: trades.length,
    pilot_trades: [...(audit.pilot_trades || [])].sort(),
    edges_reviewed: reviewed,
    edges_denied: deniedTotal,
    edges_kept: reviewed - deniedTotal,
    precision: reviewed ? round((reviewed - deniedTotal) / reviewed, 3) : null,
    denylist_entries: (audit.trades || []).reduce((s, t) => s + (t.denied || []).length, 0),
    denylist_entries_not_triggered: untriggered.sort((a, b) => a.seed_l3.localeCompare(b.seed_l3) || a.target_l3.localeCompare(b.target_l3)),
    trades,
  };
}

export const METHODOLOGY_NOTES = Object.freeze([
  "Firm trades come from the SBS Certified Business List (ci93-uc8s) nigp_codes field. Each 5-digit code is mapped by exact match onto the official NYC commodity taxonomy L3 category; unmatched codes are counted, never guessed.",
  "Generalist brokers are firms listing more than max_l3_per_firm distinct L3 categories. They leave the cohort before co-occurrence is counted, so catalog-style listings cannot create edges.",
  "peers is the number of specialist firms certified in both the seed and the target L3. lift is P(target | seed) divided by P(target) across the specialist cohort. An edge needs peers >= min_peers and lift >= min_lift.",
  "seed_median_largest_contract and peer_median_largest_contract are median(largest_value_of_contract) as self-reported to SBS, over firms reporting a positive value. This is a revenue_size_proxy. NYC does not publish vendor profit margins; no field in this file is a margin.",
  "uplift_ratio is the peer median divided by the seed median; uplift_pct is (uplift_ratio - 1) x 100. Either is null when a median is unavailable, never zero.",
  "Each seed lists at most max_edges_per_seed edges by descending lift; edges_surviving_filters reports how many passed before that cut.",
  "Edges named in the reviewed precision audit are removed and listed in denylist_applied with their reasons. Only seeds with precision_audited true have been reviewed; other seeds carry filtered but unreviewed edges.",
  "method_ladders read Checkbook NYC registered expense contracts. Vendors are exact published names with no entity resolution. Each vendor's contracts are ordered by start date and collapsed to distinct award methods in first-use order; consecutive methods form one step.",
  "median_award_ratio compares original registered amounts of the vendor's first contract under each method. It is an award-size ratio, not profit. Steps touching a discretionary-fund method, or whose contracts were mostly registered retroactively, carry caveats.",
  "generated_at is the newest input vintage, so the same inputs rebuild byte-identically.",
]);

/** Assemble the artifact from already-loaded inputs. Pure. */
export function buildProductSpace({ sbsRows, sbsMeta, checkbookRows, checkbookMeta, taxonomy, audit = PRECISION_AUDIT, thresholds = THRESHOLDS }) {
  const { codeToL3, l3Labels } = indexTaxonomy(taxonomy);
  const findings = auditFindings(audit, l3Labels);
  if (findings.length) throw new Error(`precision audit invalid: ${findings.join("; ")}`);
  if (!sbsMeta?.rows_updated_at) throw new Error("SBS input needs rows_updated_at (publisher vintage)");
  if (!checkbookMeta?.generated_at) throw new Error("Checkbook input needs generated_at");
  const cohort = buildFirmCohort(sbsRows, codeToL3, thresholds);
  const edges = buildEdges(cohort, l3Labels, audit, thresholds);
  const ladders = buildMethodLadders(checkbookRows, thresholds);
  const vintages = [sbsMeta.rows_updated_at, checkbookMeta.generated_at].map((v) => new Date(v).toISOString()).sort();
  return {
    schema_version: SCHEMA_VERSION,
    generated_at: vintages[vintages.length - 1],
    sources: [
      {
        source_contract_id: SBS_CONTRACT_ID,
        dataset_id: SBS_DATASET_ID,
        landing_page: "https://data.cityofnewyork.us/d/ci93-uc8s",
        rows_updated_at: sbsMeta.rows_updated_at,
        row_count: sbsRows.length,
        input_content_sha256: sbsMeta.content_sha256 ?? null,
        fields_used: ["nigp_codes", "largest_value_of_contract"],
      },
      {
        source_contract_id: CHECKBOOK_CONTRACT_ID,
        materialized_artifact: "site/data/analytics_registered_contracts.json",
        snapshot_date: checkbookMeta.snapshot_date ?? null,
        generated_at: checkbookMeta.generated_at,
        row_count: checkbookRows.length,
        shard_count: checkbookMeta.shard_count ?? null,
        fields_used: ["prime_vendor", "award_method", "start_date", "registration_date", "original_registered_amount", "registration_timing"],
      },
      {
        taxonomy: "nyc-commodity-categories",
        path: `site/${TAXONOMY_PATH}`,
        version: taxonomy.version ?? null,
        source_sha256: taxonomy.source_sha256 ?? null,
        l3_categories: l3Labels.size,
      },
    ],
    thresholds: { ...thresholds },
    methodology_notes: [...METHODOLOGY_NOTES],
    cohort: cohort.counts,
    edge_counts: edges.counts,
    edges_by_l3: edges.edgesByL3,
    method_ladder_counts: ladders.counts,
    method_ladders: ladders.ladders,
    audit_summary: buildAuditSummary(audit, edges.edgesByL3, edges.denylistApplied),
    denylist_applied: edges.denylistApplied,
  };
}

/** Structural validation of a built artifact. Returns findings. */
export function validateProductSpace(doc, thresholds = THRESHOLDS) {
  const findings = [];
  if (doc?.schema_version !== SCHEMA_VERSION) findings.push("schema_version mismatch");
  for (const key of ["generated_at", "sources", "methodology_notes", "edges_by_l3", "method_ladders", "audit_summary", "denylist_applied"]) {
    if (doc?.[key] === undefined) findings.push(`missing ${key}`);
  }
  if (findings.length) return findings;
  const ids = doc.sources.map((s) => s.source_contract_id).filter(Boolean).sort();
  if (ids.join(",") !== [CHECKBOOK_CONTRACT_ID, SBS_CONTRACT_ID].sort().join(",")) findings.push("sources must name the SBS and Checkbook contracts");
  const denied = new Set(doc.denylist_applied.map((d) => denyKey(d.seed_l3, d.target_l3)));
  for (const [seed, entry] of Object.entries(doc.edges_by_l3)) {
    if (entry.metric_kind !== METRIC_KIND) findings.push(`${seed}: metric_kind must be ${METRIC_KIND}`);
    if (entry.edges.length > thresholds.max_edges_per_seed) findings.push(`${seed}: too many edges`);
    for (const edge of entry.edges) {
      const at = `${seed}->${edge.target_l3}`;
      if (edge.metric_kind !== METRIC_KIND) findings.push(`${at}: metric_kind must be ${METRIC_KIND}`);
      if (!(edge.peers >= thresholds.min_peers)) findings.push(`${at}: peers below ${thresholds.min_peers}`);
      if (!(edge.lift >= thresholds.min_lift)) findings.push(`${at}: lift below ${thresholds.min_lift}`);
      if (denied.has(at)) findings.push(`${at}: denied edge published`);
    }
  }
  if (/margin"\s*:/i.test(JSON.stringify(doc))) findings.push("artifact carries a margin field");
  return findings;
}

// ---------------------------------------------------------------------------------------------
// Local materialization readers (no network)

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function readShardedRows(siteDir, manifestRel) {
  const manifestPath = join(siteDir, manifestRel);
  if (!existsSync(manifestPath)) throw new Error(`missing materialized input ${manifestRel} under ${siteDir}`);
  const manifest = readJson(manifestPath);
  const rows = [];
  for (const shard of manifest.shards || []) {
    const rel = String(shard.path).startsWith("data/") ? shard.path : `data/${shard.path}`;
    const doc = readJson(join(siteDir, rel));
    rows.push(...(doc.rows || []));
  }
  const declared = manifest.row_count;
  if (Number.isFinite(declared) && declared !== rows.length) {
    throw new Error(`${manifestRel}: manifest row_count ${declared} but shards hold ${rows.length}`);
  }
  return { manifest, rows };
}

export function loadInputs(siteDir) {
  const sbs = readShardedRows(siteDir, SBS_MANIFEST);
  const checkbook = readShardedRows(siteDir, CHECKBOOK_MANIFEST);
  const taxonomy = readJson(join(siteDir, TAXONOMY_PATH));
  return {
    sbsRows: sbs.rows,
    sbsMeta: { rows_updated_at: sbs.manifest.rows_updated_at, content_sha256: sbs.manifest.content_sha256 },
    checkbookRows: checkbook.rows,
    checkbookMeta: {
      generated_at: checkbook.manifest.generated_at,
      snapshot_date: checkbook.manifest.snapshot_date,
      shard_count: (checkbook.manifest.shards || []).length,
    },
    taxonomy,
  };
}

function parseArgs(argv) {
  const out = { check: false, siteDir: null, out: null };
  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--check") out.check = true;
    else if (token === "--site-dir") out.siteDir = argv[++i] || null;
    else if (token === "--out") out.out = argv[++i] || null;
    else throw new Error(`unknown argument ${token}`);
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv);
  const siteDir = resolve(args.siteDir || join(ROOT, "site"));
  const outPath = resolve(args.out || join(ROOT, ARTIFACT_PATH));
  if (args.check) {
    const doc = readJson(outPath);
    const text = readFileSync(outPath, "utf8");
    const findings = validateProductSpace(doc);
    const { l3Labels } = indexTaxonomy(readJson(join(siteDir, TAXONOMY_PATH)));
    findings.push(...auditFindings(PRECISION_AUDIT, l3Labels));
    if (text !== `${canonicalJson(doc)}\n`) findings.push("artifact is not compact canonical JSON");
    if (doc.audit_summary?.audit_version !== PRECISION_AUDIT.audit_version) findings.push("artifact built from a different audit_version");
    if (findings.length) {
      console.error(findings.join("\n"));
      process.exit(1);
    }
    console.log(`ok vendor product space (${Object.keys(doc.edges_by_l3).length} seeds, ${doc.method_ladders.length} ladders)`);
    return;
  }
  const doc = buildProductSpace(loadInputs(siteDir));
  const findings = validateProductSpace(doc);
  if (findings.length) throw new Error(findings.join("; "));
  const text = `${canonicalJson(doc)}\n`;
  // determinism-lint: allow write non-check materialization output
  mkdirSync(dirname(outPath), { recursive: true });
  const tmp = `${outPath}.tmp`;
  // determinism-lint: allow write non-check materialization output
  writeFileSync(tmp, text);
  // determinism-lint: allow write non-check materialization output
  renameSync(tmp, outPath);
  const c = doc.edge_counts;
  console.log(`wrote ${outPath}: ${c.edges_published} edges over ${c.seeds_with_edges} seeds; `
    + `brokers dropped ${doc.cohort.brokers_dropped_l3_gt_max}; denylist dropped ${c.dropped_denylist}; `
    + `${doc.method_ladders.length} method ladders; ${Buffer.byteLength(text)} bytes`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
