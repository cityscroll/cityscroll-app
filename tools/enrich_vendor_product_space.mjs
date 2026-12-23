#!/usr/bin/env node
/**
 * Demand, pay-speed and compliance-hurdle enrichment for site/data/vendor_product_space.json.
 *
 *   node tools/enrich_vendor_product_space.mjs [--passport-open file] [--passport-planned file]
 *   node tools/enrich_vendor_product_space.mjs --fetch-passport [--passport-snapshot-dir dir]
 *   node tools/enrich_vendor_product_space.mjs [--documents file | --documents-sha256 digest]
 *   node tools/enrich_vendor_product_space.mjs --check
 *
 * Runs after tools/build_vendor_product_space.mjs. It reads the product-space artifact (either the
 * base build or an earlier enrichment, whose dead-end edges it restores first, so a rerun is
 * idempotent) and joins every seed A -> target B edge to:
 *   - open demand counted by exact L3 code: City Record open notices whose PASSPort main commodity
 *     joined to an L3 (site/data/money_open_solicitations.json), plus open PASSPort Public RFx whose
 *     main commodity label equals an L3 label after NFKC, whitespace and case normalization;
 *   - FY2027 planned demand: PASSPort Public RFx in the planned lane whose EPIN carries fiscal year
 *     27, matched to an L3 the same way. The MOCS FY2027 plan workbooks
 *     (site/data/procurement_plan_index.json) publish no commodity code, so they cannot be joined to
 *     an L3; their Local Law 63 / Local Law 1 split is attached per top buying agency only;
 *   - FY2026 first-payment speed of the target's lead buying agency, read from the canonical agency
 *     rows in site/data/agency_demand_hierarchy.json;
 *   - incremental compliance hurdles: structured notice flags (Pre-Qualified List selection method,
 *     published M/WBE participation state) and bid-packet subject digests
 *     (the procurement_documents.json manifest) for B compared with the same evidence for A.
 * An edge with open_total 0 and fy27_planned_count 0 is a dead end: it leaves `edges` and is kept,
 * unchanged, under the seed's `zero_demand_edges`. An unavailable source is null, never zero, so it
 * never prunes. No title or keyword substring match is used anywhere.
 *
 * The relational joins run in SQLite (node:sqlite). Inputs are local materializations, with two
 * reads of CityScroll's own published data and none of a publisher: the opt-in --fetch-passport
 * acquisition from the PASSPort discovery read model, and the bid-document manifest. The bid
 * documents are not committed to Git, so the manifest is read from the release production serves
 * and the artifact records that release id and the manifest SHA-256 under
 * sources.packet_digests. --documents-sha256 reads those recorded bytes again; --documents reads
 * a named file. A manifest that cannot be read stops the run.
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ARTIFACT_PATH, SCHEMA_VERSION, canonicalJson } from "./build_vendor_product_space.mjs";
import { fetchPassportDiscovery } from "./build_agency_demand_hierarchy.mjs";
import { normalizeCommodityLabel } from "../site/procurement_code_catalog.mjs";
import { agencyComparisonKey } from "../site/agency_identity.mjs";
import { describeProcurementDocuments, readServedProcurementDocuments } from "./lib/served_procurement_documents.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const ENRICHMENT_SCHEMA = "cityscroll.vendor_product_space_demand.v1";
export const ENRICHMENT_RULE_VERSION = "vendor-product-space-demand-v1";
export const FISCAL_YEAR = 2027;
export const FISCAL_YEAR_EPIN_DIGITS = "27";
export const MAX_TOP_AGENCIES = 3;
export const DISCOVERY_URL = "https://api.cityscroll.org/passport-discovery";

export const INPUT_PATHS = Object.freeze({
  artifact: ARTIFACT_PATH,
  taxonomy: "site/data/procurement_codes/nyc-commodity-categories.json",
  open: "site/data/money_open_solicitations.json",
  hierarchy: "site/data/agency_demand_hierarchy.json",
  // The dataset's catalog path. It is served from the data store; there is no checkout copy.
  documents: "site/data/procurement_documents.json",
});

/** Fields this stage adds to every published edge. Base edge fields are never rewritten. */
export const ENRICHED_EDGE_KEYS = Object.freeze([
  "open_cr_count", "open_pp_count", "open_total",
  "fy27_planned_count", "fy27_planned_ll63", "fy27_planned_ll1_mwbe",
  "demand_state",
  "pay_median_days", "pay_state", "pay_n", "pay_agency_id", "pay_basis",
  "top_buying_agencies",
  "hurdles", "added_hurdles", "hurdle_evidence",
]);

export const HURDLE_FLAGS = Object.freeze([
  "pql_required", "bid_bond", "prevailing_wage", "mwbe_subcontracting_goal", "cgl_per_occurrence_step_up",
]);
export const HURDLE_STATES = Object.freeze(["added", "shared", "present_seed_unknown", "not_required", "unknown"]);
export const PAY_STATES = Object.freeze(["measured", "too_few_contracts", "over_6_months", "unknown"]);
export const DEMAND_STATES = Object.freeze(["measured", "partial"]);
export const HURDLE_EVIDENCE_STATES = Object.freeze(["measured", "partial", "unknown"]);

export const HONESTY_INVARIANTS = Object.freeze([
  "Open and planned demand count only items whose L3 is an exact code join or an exact normalized label match; no title or keyword substring match.",
  "A source that is unavailable publishes null for its count, never zero, and a null count never prunes an edge.",
  "An edge is pruned only when open_total is 0 and fy27_planned_count is 0, both measured; pruned edges stay listed under zero_demand_edges.",
  "MOCS FY2027 plans carry no commodity code, so fy27_planned_ll63 and fy27_planned_ll1_mwbe are null at the L3 level; the split appears only per agency.",
  "pay_median_days is the FY2026 median of the lead buying agency and is null unless pay_state is measured; a missing agency or median is unknown, never interpolated.",
  "A hurdle is added only when evidence states it for the target and evidence rules it out for the seed; missing packet evidence is unknown, never absent.",
  "revenue_size_proxy fields are self-reported contract sizes, not profit; this file carries no margin.",
]);

const STRIP_PATHS = ENRICHED_EDGE_KEYS.map((key) => `'$.${key}'`).join(", ");

// ---------------------------------------------------------------------------------------------
// SQL. Every relational step (exact L3 joins, agency alias joins, counts, ranks, hurdle diffs and
// the pruning rule) runs here.

const SCHEMA_SQL = `
CREATE TEMP TABLE l3 AS
SELECT json_extract(c.value, '$.code') AS code,
       json_extract(c.value, '$.label') AS label,
       label_key(json_extract(c.value, '$.label')) AS key
  FROM json_each(:taxonomy, '$.categories') c
 WHERE json_extract(c.value, '$.level') = 3;
CREATE INDEX l3_key ON l3(key);

CREATE TEMP TABLE base_edge AS
SELECT s.key AS seed_l3,
       json_extract(e.value, '$.target_l3') AS target_l3,
       json_extract(e.value, '$.lift') AS lift,
       json_extract(e.value, '$.peers') AS peers,
       json_remove(e.value, ${STRIP_PATHS}) AS edge
  FROM json_each(:doc, '$.edges_by_l3') s, json_each(s.value, '$.edges') e
UNION ALL
SELECT s.key, json_extract(e.value, '$.target_l3'), json_extract(e.value, '$.lift'), json_extract(e.value, '$.peers'),
       json_remove(e.value, ${STRIP_PATHS})
  FROM json_each(:doc, '$.edges_by_l3') s, json_each(s.value, '$.zero_demand_edges') e;

CREATE TEMP TABLE agency AS
SELECT json_extract(a.value, '$.agency_id') AS agency_id,
       json_extract(a.value, '$.name') AS name,
       json_extract(a.value, '$.pay_median_days') AS pay_median_days,
       json_extract(a.value, '$.pay_state') AS pay_state_raw,
       json_extract(a.value, '$.pay_n') AS pay_n,
       json_extract(a.value, '$.planned_fy27.total') AS planned_total,
       json_extract(a.value, '$.planned_fy27.ll63') AS planned_ll63,
       json_extract(a.value, '$.planned_fy27.ll1_mwbe') AS planned_ll1
  FROM json_each(:hierarchy, '$.agencies') a;

CREATE TEMP TABLE agency_alias AS
SELECT key, CASE WHEN COUNT(DISTINCT agency_id) = 1 THEN MIN(agency_id) END AS agency_id
  FROM (
    SELECT agency_key(al.value) AS key, json_extract(a.value, '$.agency_id') AS agency_id
      FROM json_each(:hierarchy, '$.agencies') a, json_each(a.value, '$.aliases') al
    UNION ALL
    SELECT agency_key(json_extract(a.value, '$.name')), json_extract(a.value, '$.agency_id')
      FROM json_each(:hierarchy, '$.agencies') a
  )
 WHERE key IS NOT NULL
 GROUP BY key;

CREATE TEMP TABLE item AS
SELECT 'cr' AS source,
       json_extract(n.value, '$.request_id') AS item_id,
       CASE WHEN json_extract(n.value, '$.main_commodity_category.status') = 'matched'
             AND json_extract(n.value, '$.main_commodity_category.level') = 3
            THEN (SELECT code FROM l3 WHERE code = json_extract(n.value, '$.main_commodity_category.code')) END AS l3,
       NULL AS raw_label,
       json_extract(n.value, '$.agency_name') AS agency_label,
       json_extract(n.value, '$.selection_method_description') AS method,
       json_extract(n.value, '$.participation.state') AS participation_state,
       NULL AS fy
  FROM json_each(:open, '$.notices') n
UNION ALL
SELECT 'pp_open', json_extract(r.value, '$.id'),
       (SELECT code FROM l3 WHERE key = label_key(json_extract(r.value, '$.category'))),
       json_extract(r.value, '$.category'), json_extract(r.value, '$.agency'), json_extract(r.value, '$.method'),
       NULL, NULL
  FROM json_each(:ppOpen, '$.requests') r
UNION ALL
SELECT 'pp_planned', json_extract(r.value, '$.id'),
       (SELECT code FROM l3 WHERE key = label_key(json_extract(r.value, '$.category'))),
       json_extract(r.value, '$.category'), json_extract(r.value, '$.agency'), json_extract(r.value, '$.method'),
       NULL,
       CASE WHEN json_extract(r.value, '$.epin') GLOB '[0-9][0-9][0-9][0-9][0-9]*'
            THEN substr(json_extract(r.value, '$.epin'), 4, 2) END
  FROM json_each(:ppPlanned, '$.requests') r;

CREATE TEMP TABLE demand_item AS
SELECT i.*, aa.agency_id
  FROM item i
  LEFT JOIN agency_alias aa ON aa.key = agency_key(i.agency_label)
 WHERE i.l3 IS NOT NULL
   AND (i.source <> 'pp_planned' OR i.fy = :fyDigits);

CREATE TEMP TABLE l3_demand AS
SELECT l3,
       SUM(source = 'cr') AS open_cr,
       SUM(source = 'pp_open') AS open_pp,
       SUM(source = 'pp_planned') AS fy27
  FROM demand_item
 GROUP BY l3;

CREATE TEMP TABLE digest AS
SELECT d.key AS subject, d.value AS digest FROM json_each(:documents, '$.subject_digests') d;

CREATE TEMP TABLE item_hurdle AS
SELECT i.l3,
       g.subject IS NOT NULL AS has_digest,
       trim(coalesce(i.method, '')) <> '' AS pql_ev,
       (lower(coalesce(i.method, '')) LIKE '%pre-qualified%' OR lower(coalesce(i.method, '')) LIKE '%prequalified%'
         OR coalesce(i.method, '') GLOB '*PQL*') AS pql_present,
       coalesce(json_extract(g.digest, '$.bid_bond') IN ('required', 'not_applicable'), 0) AS bond_ev,
       coalesce(json_extract(g.digest, '$.bid_bond') = 'required', 0) AS bond_present,
       coalesce(json_type(g.digest, '$.prevailing_wage') IN ('true', 'false'), 0) AS wage_ev,
       coalesce(json_type(g.digest, '$.prevailing_wage') = 'true', 0) AS wage_present,
       (coalesce(json_type(g.digest, '$.mwbe_goal_pct') IN ('integer', 'real'), 0)
         OR coalesce(json_type(g.digest, '$.mwbe_schedule_b') = 'true', 0)
         OR coalesce(i.participation_state = 'goal_published', 0)) AS mwbe_present,
       coalesce(i.participation_state = 'requirement_not_applicable', 0) AS mwbe_ruled_out,
       CASE WHEN json_type(g.digest, '$.cgl_per_occurrence') = 'text'
             AND replace(replace(json_extract(g.digest, '$.cgl_per_occurrence'), '$', ''), ',', '') GLOB '[0-9]*'
            THEN CAST(replace(replace(json_extract(g.digest, '$.cgl_per_occurrence'), '$', ''), ',', '') AS REAL) END AS cgl_amount
  FROM demand_item i
  LEFT JOIN digest g ON i.source = 'cr' AND g.subject = 'notice:' || i.item_id;

CREATE TEMP TABLE profile AS
SELECT l3,
       SUM(has_digest) AS digests,
       SUM(pql_ev) AS pql_ev, SUM(pql_ev AND pql_present) AS pql_n,
       SUM(bond_ev) AS bond_ev, SUM(bond_present) AS bond_n,
       SUM(wage_ev) AS wage_ev, SUM(wage_present) AS wage_n,
       SUM(mwbe_present OR mwbe_ruled_out) AS mwbe_ev, SUM(mwbe_present) AS mwbe_n,
       COUNT(cgl_amount) AS cgl_n, MAX(cgl_amount) AS cgl_max
  FROM item_hurdle
 GROUP BY l3;

CREATE TEMP VIEW profile_state AS
SELECT l3.code AS l3,
       coalesce(p.digests, 0) AS digests,
       coalesce(p.pql_ev, 0) AS pql_ev, coalesce(p.pql_n, 0) AS pql_n,
       CASE WHEN p.pql_n > 0 THEN 'present' WHEN p.pql_ev > 0 THEN 'absent' ELSE 'unknown' END AS pql,
       coalesce(p.bond_ev, 0) AS bond_ev, coalesce(p.bond_n, 0) AS bond_n,
       CASE WHEN p.bond_n > 0 THEN 'present' WHEN p.bond_ev > 0 THEN 'absent' ELSE 'unknown' END AS bond,
       coalesce(p.wage_ev, 0) AS wage_ev, coalesce(p.wage_n, 0) AS wage_n,
       CASE WHEN p.wage_n > 0 THEN 'present' WHEN p.wage_ev > 0 THEN 'absent' ELSE 'unknown' END AS wage,
       coalesce(p.mwbe_ev, 0) AS mwbe_ev, coalesce(p.mwbe_n, 0) AS mwbe_n,
       CASE WHEN p.mwbe_n > 0 THEN 'present' WHEN p.mwbe_ev > 0 THEN 'absent' ELSE 'unknown' END AS mwbe,
       coalesce(p.cgl_n, 0) AS cgl_n, p.cgl_max AS cgl_max
  FROM l3 LEFT JOIN profile p ON p.l3 = l3.code;

CREATE TEMP TABLE top_agency AS
SELECT ranked.*, a.name, a.planned_total, a.planned_ll63, a.planned_ll1,
       CASE WHEN a.pay_state_raw IN ('measured', 'too_few_contracts', 'over_6_months') THEN a.pay_state_raw ELSE 'unknown' END AS pay_state,
       CASE WHEN a.pay_state_raw = 'measured' THEN a.pay_median_days END AS pay_median_days,
       CASE WHEN a.pay_state_raw IN ('measured', 'too_few_contracts', 'over_6_months') THEN a.pay_n END AS pay_n
  FROM (
    SELECT l3, agency_id, COUNT(*) AS n,
           SUM(source = 'cr') AS open_cr, SUM(source = 'pp_open') AS open_pp, SUM(source = 'pp_planned') AS fy27,
           ROW_NUMBER() OVER (PARTITION BY l3 ORDER BY COUNT(*) DESC, agency_id) AS rk
      FROM demand_item
     WHERE agency_id IS NOT NULL
     GROUP BY l3, agency_id
  ) ranked
  JOIN agency a ON a.agency_id = ranked.agency_id
 WHERE ranked.rk <= ${MAX_TOP_AGENCIES};

CREATE TEMP TABLE edge_calc AS
SELECT b.seed_l3, b.target_l3, b.lift, b.peers, b.edge,
       coalesce(d.open_cr, 0) AS open_cr_count,
       CASE WHEN :ppOpenAvailable THEN coalesce(d.open_pp, 0) END AS open_pp_count,
       CASE WHEN :ppOpenAvailable THEN coalesce(d.open_cr, 0) + coalesce(d.open_pp, 0) END AS open_total,
       CASE WHEN :ppPlannedAvailable THEN coalesce(d.fy27, 0) END AS fy27_planned_count,
       t.pql AS t_pql, s.pql AS s_pql, t.bond AS t_bond, s.bond AS s_bond,
       t.wage AS t_wage, s.wage AS s_wage, t.mwbe AS t_mwbe, s.mwbe AS s_mwbe,
       t.cgl_max AS t_cgl, s.cgl_max AS s_cgl
  FROM base_edge b
  LEFT JOIN l3_demand d ON d.l3 = b.target_l3
  LEFT JOIN profile_state t ON t.l3 = b.target_l3
  LEFT JOIN profile_state s ON s.l3 = b.seed_l3;

CREATE TEMP TABLE edge_hurdle AS
SELECT c.*,
       CASE WHEN coalesce(t_pql, 'unknown') = 'unknown' THEN 'unknown' WHEN t_pql = 'absent' THEN 'not_required'
            WHEN s_pql = 'absent' THEN 'added' WHEN s_pql = 'present' THEN 'shared' ELSE 'present_seed_unknown' END AS h_pql,
       CASE WHEN coalesce(t_bond, 'unknown') = 'unknown' THEN 'unknown' WHEN t_bond = 'absent' THEN 'not_required'
            WHEN s_bond = 'absent' THEN 'added' WHEN s_bond = 'present' THEN 'shared' ELSE 'present_seed_unknown' END AS h_bond,
       CASE WHEN coalesce(t_wage, 'unknown') = 'unknown' THEN 'unknown' WHEN t_wage = 'absent' THEN 'not_required'
            WHEN s_wage = 'absent' THEN 'added' WHEN s_wage = 'present' THEN 'shared' ELSE 'present_seed_unknown' END AS h_wage,
       CASE WHEN coalesce(t_mwbe, 'unknown') = 'unknown' THEN 'unknown' WHEN t_mwbe = 'absent' THEN 'not_required'
            WHEN s_mwbe = 'absent' THEN 'added' WHEN s_mwbe = 'present' THEN 'shared' ELSE 'present_seed_unknown' END AS h_mwbe,
       CASE WHEN t_cgl IS NULL THEN 'unknown' WHEN s_cgl IS NULL THEN 'present_seed_unknown'
            WHEN t_cgl > s_cgl THEN 'added' ELSE 'shared' END AS h_cgl,
       coalesce(open_total = 0 AND fy27_planned_count = 0, 0) AS pruned
  FROM edge_calc c;

CREATE TEMP TABLE enriched AS
SELECT h.seed_l3, h.target_l3, h.lift, h.peers, h.pruned, h.edge AS base_edge,
       json_set(h.edge,
         '$.open_cr_count', h.open_cr_count,
         '$.open_pp_count', h.open_pp_count,
         '$.open_total', h.open_total,
         '$.fy27_planned_count', h.fy27_planned_count,
         '$.fy27_planned_ll63', NULL,
         '$.fy27_planned_ll1_mwbe', NULL,
         '$.demand_state', CASE WHEN :ppOpenAvailable AND :ppPlannedAvailable THEN 'measured' ELSE 'partial' END,
         '$.pay_median_days', lead.pay_median_days,
         '$.pay_state', coalesce(lead.pay_state, 'unknown'),
         '$.pay_n', lead.pay_n,
         '$.pay_agency_id', lead.agency_id,
         '$.pay_basis', CASE WHEN lead.agency_id IS NOT NULL THEN 'lead_buying_agency' END,
         '$.top_buying_agencies', json((SELECT json_group_array(json_object('agency_id', ta.agency_id, 'name', ta.name) ORDER BY ta.rk)
                                          FROM top_agency ta WHERE ta.l3 = h.target_l3)),
         '$.hurdles', json_object('pql_required', h.h_pql, 'bid_bond', h.h_bond, 'prevailing_wage', h.h_wage,
                                  'mwbe_subcontracting_goal', h.h_mwbe, 'cgl_per_occurrence_step_up', h.h_cgl),
         '$.added_hurdles', json((SELECT json_group_array(flag ORDER BY flag) FROM (
              SELECT 'pql_required' AS flag WHERE h.h_pql = 'added'
              UNION ALL SELECT 'bid_bond' WHERE h.h_bond = 'added'
              UNION ALL SELECT 'prevailing_wage' WHERE h.h_wage = 'added'
              UNION ALL SELECT 'mwbe_subcontracting_goal' WHERE h.h_mwbe = 'added'
              UNION ALL SELECT 'cgl_per_occurrence_step_up' WHERE h.h_cgl = 'added'))),
         '$.hurdle_evidence',
           CASE WHEN h.h_pql IN ('unknown') AND h.h_bond IN ('unknown') AND h.h_wage IN ('unknown')
                     AND h.h_mwbe IN ('unknown') AND h.h_cgl IN ('unknown') THEN 'unknown'
                WHEN h.h_pql IN ('unknown', 'present_seed_unknown') OR h.h_bond IN ('unknown', 'present_seed_unknown')
                     OR h.h_wage IN ('unknown', 'present_seed_unknown') OR h.h_mwbe IN ('unknown', 'present_seed_unknown')
                     OR h.h_cgl IN ('unknown', 'present_seed_unknown') THEN 'partial'
                ELSE 'measured' END
       ) AS edge
  FROM edge_hurdle h
  LEFT JOIN top_agency lead ON lead.l3 = h.target_l3 AND lead.rk = 1;
`;

const EDGES_BY_L3_SQL = `
SELECT json_group_object(seed_l3, json(entry)) AS value FROM (
  SELECT s.key AS seed_l3,
         json_set(json_remove(s.value, '$.edges', '$.zero_demand_edges', '$.edges_pruned_zero_demand'),
           '$.edges', json((SELECT json_group_array(json(e.edge) ORDER BY e.lift DESC, e.peers DESC, e.target_l3)
                              FROM enriched e WHERE e.seed_l3 = s.key AND NOT e.pruned)),
           '$.zero_demand_edges', json((SELECT json_group_array(json(e.base_edge) ORDER BY e.lift DESC, e.peers DESC, e.target_l3)
                                        FROM enriched e WHERE e.seed_l3 = s.key AND e.pruned)),
           '$.edges_pruned_zero_demand', (SELECT COUNT(*) FROM enriched e WHERE e.seed_l3 = s.key AND e.pruned)
         ) AS entry
    FROM json_each(:doc, '$.edges_by_l3') s
   ORDER BY s.key
)`;

const DEMAND_BY_L3_SQL = `
SELECT json_group_object(code, json(detail)) AS value FROM (
  SELECT l3.code,
         json_object(
           'label', l3.label,
           'open_cr_count', coalesce(d.open_cr, 0),
           'open_pp_count', CASE WHEN :ppOpenAvailable THEN coalesce(d.open_pp, 0) END,
           'open_total', CASE WHEN :ppOpenAvailable THEN coalesce(d.open_cr, 0) + coalesce(d.open_pp, 0) END,
           'fy27_planned_count', CASE WHEN :ppPlannedAvailable THEN coalesce(d.fy27, 0) END,
           'packet_digests', ps.digests,
           'top_buying_agencies', json((SELECT json_group_array(json_object(
                'agency_id', ta.agency_id, 'name', ta.name, 'demand_items', ta.n,
                'open_cr', ta.open_cr, 'open_pp', ta.open_pp, 'fy27_planned', ta.fy27,
                'pay_median_days', ta.pay_median_days, 'pay_state', ta.pay_state, 'pay_n', ta.pay_n,
                'agency_planned_fy27', json_object('total', ta.planned_total, 'll63', ta.planned_ll63, 'll1_mwbe', ta.planned_ll1)
              ) ORDER BY ta.rk) FROM top_agency ta WHERE ta.l3 = l3.code)),
           'hurdle_profile', json_object(
             'pql_required', json_object('state', ps.pql, 'evidence_n', ps.pql_ev, 'present_n', ps.pql_n),
             'bid_bond', json_object('state', ps.bond, 'evidence_n', ps.bond_ev, 'present_n', ps.bond_n),
             'prevailing_wage', json_object('state', ps.wage, 'evidence_n', ps.wage_ev, 'present_n', ps.wage_n),
             'mwbe_subcontracting_goal', json_object('state', ps.mwbe, 'evidence_n', ps.mwbe_ev, 'present_n', ps.mwbe_n),
             'cgl_per_occurrence', json_object('state', CASE WHEN ps.cgl_n > 0 THEN 'present' ELSE 'unknown' END,
                                               'stated_n', ps.cgl_n, 'max_amount', ps.cgl_max)
           )
         ) AS detail
    FROM l3
    JOIN profile_state ps ON ps.l3 = l3.code
    LEFT JOIN l3_demand d ON d.l3 = l3.code
   WHERE l3.code IN (SELECT target_l3 FROM enriched WHERE NOT pruned UNION SELECT seed_l3 FROM enriched WHERE NOT pruned)
   ORDER BY l3.code
)`;

const COUNTS_SQL = `
SELECT json_object(
  'edges_evaluated', (SELECT COUNT(*) FROM enriched),
  'edges_kept', (SELECT COUNT(*) FROM enriched WHERE NOT pruned),
  'dropped_zero_demand_count', (SELECT COUNT(*) FROM enriched WHERE pruned),
  'edges_unprunable_unknown_demand', (SELECT COUNT(*) FROM edge_calc WHERE open_total IS NULL OR fy27_planned_count IS NULL),
  'seeds_with_edges', (SELECT COUNT(DISTINCT seed_l3) FROM enriched WHERE NOT pruned),
  'seeds_emptied_by_prune', (SELECT COUNT(*) FROM (SELECT seed_l3 FROM enriched GROUP BY seed_l3 HAVING SUM(NOT pruned) = 0)),
  'edges_with_added_hurdle', (SELECT COUNT(*) FROM enriched WHERE NOT pruned AND json_array_length(edge, '$.added_hurdles') > 0),
  'edges_hurdle_evidence', json((SELECT json_group_object(state, n) FROM (SELECT json_extract(edge, '$.hurdle_evidence') AS state, COUNT(*) AS n
                              FROM enriched WHERE NOT pruned GROUP BY state ORDER BY state))),
  'edges_pay_state', json((SELECT json_group_object(state, n) FROM (SELECT json_extract(edge, '$.pay_state') AS state, COUNT(*) AS n
                        FROM enriched WHERE NOT pruned GROUP BY state ORDER BY state)))
) AS value`;

const COVERAGE_SQL = `
SELECT json_object(
  'open_city_record', json_object(
     'notices', (SELECT COUNT(*) FROM item WHERE source = 'cr'),
     'notices_with_exact_l3', (SELECT COUNT(*) FROM item WHERE source = 'cr' AND l3 IS NOT NULL),
     'notices_without_l3', (SELECT COUNT(*) FROM item WHERE source = 'cr' AND l3 IS NULL)),
  'open_passport', json_object(
     'requests', (SELECT COUNT(*) FROM item WHERE source = 'pp_open'),
     'requests_with_exact_l3', (SELECT COUNT(*) FROM item WHERE source = 'pp_open' AND l3 IS NOT NULL),
     'unmatched_labels', json((SELECT json_group_array(label ORDER BY label) FROM
        (SELECT DISTINCT coalesce(raw_label, '') AS label FROM item WHERE source = 'pp_open' AND l3 IS NULL)))),
  'planned_passport', json_object(
     'requests', (SELECT COUNT(*) FROM item WHERE source = 'pp_planned'),
     'requests_fy27', (SELECT COUNT(*) FROM item WHERE source = 'pp_planned' AND fy = :fyDigits),
     'requests_other_or_unparsed_fy', (SELECT COUNT(*) FROM item WHERE source = 'pp_planned' AND fy IS NOT :fyDigits),
     'requests_fy27_with_exact_l3', (SELECT COUNT(*) FROM item WHERE source = 'pp_planned' AND fy = :fyDigits AND l3 IS NOT NULL),
     'unmatched_labels', json((SELECT json_group_array(label ORDER BY label) FROM
        (SELECT DISTINCT coalesce(raw_label, '') AS label FROM item WHERE source = 'pp_planned' AND fy = :fyDigits AND l3 IS NULL)))),
  'agency_normalization', json_object(
     'demand_items', (SELECT COUNT(*) FROM demand_item),
     'demand_items_resolved', (SELECT COUNT(*) FROM demand_item WHERE agency_id IS NOT NULL),
     'unresolved_labels', json((SELECT json_group_array(label ORDER BY label) FROM
        (SELECT DISTINCT coalesce(agency_label, '') AS label FROM demand_item WHERE agency_id IS NULL)))),
  'packet_digests', json_object(
     'digests', (SELECT COUNT(*) FROM digest),
     'digests_on_open_notices_with_l3', (SELECT SUM(has_digest) FROM item_hurdle),
     'digests_without_l3', (SELECT COUNT(*) FROM digest WHERE subject NOT IN
        (SELECT 'notice:' || item_id FROM demand_item WHERE source = 'cr')))
) AS value`;

const VALIDATE_SQL = `
WITH seed AS (SELECT s.key AS seed_l3, s.value AS entry FROM json_each(:doc, '$.edges_by_l3') s),
kept AS (SELECT seed.seed_l3, e.value AS edge FROM seed, json_each(seed.entry, '$.edges') e),
pruned AS (SELECT seed.seed_l3, e.value AS edge FROM seed, json_each(seed.entry, '$.zero_demand_edges') e)
SELECT finding FROM (
  SELECT seed_l3 || '->' || json_extract(edge, '$.target_l3') || ': missing ' || k.value AS finding
    FROM kept, json_each(:edgeKeys) k WHERE json_type(edge, '$.' || k.value) IS NULL
  UNION ALL
  SELECT seed_l3 || '->' || json_extract(edge, '$.target_l3') || ': zero-demand edge published'
    FROM kept WHERE json_extract(edge, '$.open_total') = 0 AND json_extract(edge, '$.fy27_planned_count') = 0
  UNION ALL
  SELECT seed_l3 || '->' || json_extract(edge, '$.target_l3') || ': open_total is not open_cr_count + open_pp_count'
    FROM kept WHERE json_type(edge, '$.open_total') = 'integer'
     AND json_extract(edge, '$.open_total') IS NOT json_extract(edge, '$.open_cr_count') + json_extract(edge, '$.open_pp_count')
  UNION ALL
  SELECT seed_l3 || '->' || json_extract(edge, '$.target_l3') || ': open_total present while open_pp_count is unknown'
    FROM kept WHERE json_type(edge, '$.open_pp_count') = 'null' AND json_type(edge, '$.open_total') <> 'null'
  UNION ALL
  SELECT seed_l3 || '->' || json_extract(edge, '$.target_l3') || ': demand_state measured with an unknown count'
    FROM kept WHERE json_extract(edge, '$.demand_state') = 'measured'
     AND (json_type(edge, '$.open_total') = 'null' OR json_type(edge, '$.fy27_planned_count') = 'null')
  UNION ALL
  SELECT seed_l3 || '->' || json_extract(edge, '$.target_l3') || ': invalid demand_state'
    FROM kept WHERE json_extract(edge, '$.demand_state') NOT IN (SELECT value FROM json_each(:demandStates))
  UNION ALL
  SELECT seed_l3 || '->' || json_extract(edge, '$.target_l3') || ': L3 plan split must be null'
    FROM kept WHERE json_type(edge, '$.fy27_planned_ll63') <> 'null' OR json_type(edge, '$.fy27_planned_ll1_mwbe') <> 'null'
  UNION ALL
  SELECT seed_l3 || '->' || json_extract(edge, '$.target_l3') || ': invalid pay_state'
    FROM kept WHERE json_extract(edge, '$.pay_state') NOT IN (SELECT value FROM json_each(:payStates))
  UNION ALL
  SELECT seed_l3 || '->' || json_extract(edge, '$.target_l3') || ': pay_median_days without a measured pay_state'
    FROM kept WHERE json_type(edge, '$.pay_median_days') <> 'null' AND json_extract(edge, '$.pay_state') <> 'measured'
  UNION ALL
  SELECT seed_l3 || '->' || json_extract(edge, '$.target_l3') || ': measured pay_state without a median'
    FROM kept WHERE json_extract(edge, '$.pay_state') = 'measured' AND json_type(edge, '$.pay_median_days') = 'null'
  UNION ALL
  SELECT seed_l3 || '->' || json_extract(edge, '$.target_l3') || ': pay known without a lead agency'
    FROM kept WHERE json_extract(edge, '$.pay_state') <> 'unknown' AND json_type(edge, '$.pay_agency_id') = 'null'
  UNION ALL
  SELECT seed_l3 || '->' || json_extract(edge, '$.target_l3') || ': more than ${MAX_TOP_AGENCIES} top buying agencies'
    FROM kept WHERE json_array_length(edge, '$.top_buying_agencies') > ${MAX_TOP_AGENCIES}
  UNION ALL
  SELECT seed_l3 || '->' || json_extract(edge, '$.target_l3') || ': hurdle ' || f.value || ' has an invalid state'
    FROM kept, json_each(:hurdleFlags) f
   WHERE coalesce(json_extract(edge, '$.hurdles.' || f.value), '') NOT IN (SELECT value FROM json_each(:hurdleStates))
  UNION ALL
  SELECT seed_l3 || '->' || json_extract(edge, '$.target_l3') || ': added_hurdles disagrees with hurdles'
    FROM kept WHERE json_array_length(edge, '$.added_hurdles') IS NOT
      (SELECT COUNT(*) FROM json_each(edge, '$.hurdles') h WHERE h.value = 'added')
  UNION ALL
  SELECT seed_l3 || '->' || json_extract(edge, '$.target_l3') || ': invalid hurdle_evidence'
    FROM kept WHERE json_extract(edge, '$.hurdle_evidence') NOT IN (SELECT value FROM json_each(:hurdleEvidenceStates))
  UNION ALL
  SELECT seed_l3 || '->' || json_extract(edge, '$.target_l3') || ': pruned edge carries enrichment field ' || k.value
    FROM pruned, json_each(:edgeKeys) k WHERE json_type(edge, '$.' || k.value) IS NOT NULL
  UNION ALL
  SELECT 'audit_summary.dropped_zero_demand_count does not match zero_demand_edges'
   WHERE json_extract(:doc, '$.audit_summary.dropped_zero_demand_count') IS NOT (SELECT COUNT(*) FROM pruned)
  UNION ALL
  SELECT 'edge_counts.edges_published does not match published edges'
   WHERE json_extract(:doc, '$.edge_counts.edges_published') IS NOT (SELECT COUNT(*) FROM kept)
  UNION ALL
  SELECT 'demand_enrichment.schema mismatch'
   WHERE json_extract(:doc, '$.demand_enrichment.schema') IS NOT :schema
)`;

// ---------------------------------------------------------------------------------------------

function openDatabase() {
  const db = new DatabaseSync(":memory:");
  db.function("label_key", { deterministic: true }, (value) => (value == null ? null : normalizeCommodityLabel(value)));
  db.function("agency_key", { deterministic: true }, (value) => (value == null ? null : agencyComparisonKey(String(value)) || null));
  return db;
}

function jsonText(value) {
  return value == null ? null : JSON.stringify(value);
}

function isoOrNull(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function discoveryRequestsAvailable(doc) {
  return Boolean(doc && doc.schema === "cityscroll.passport_discovery.v1" && Array.isArray(doc.requests));
}

function discoveryMeta(doc, lane) {
  if (!discoveryRequestsAvailable(doc)) {
    return { state: "unavailable", lane, reason: "no local PASSPort discovery snapshot was supplied", ingested_at: null, coverage_status: null };
  }
  return {
    state: "available",
    lane,
    route: lane === "planned" ? "/passport-discovery?status=planned" : "/passport-discovery",
    ingested_at: isoOrNull(doc.source?.ingested_at),
    source_timestamp: doc.source?.source_timestamp ?? null,
    coverage_status: doc.coverage?.status ?? null,
  };
}

/**
 * Enrich a product-space artifact. Pure apart from an in-memory SQLite database. A doc that was
 * already enriched is restored to its base edges first, so enrich(enrich(x)) equals enrich(x).
 */
export function enrichProductSpace({
  doc, taxonomy, openSolicitations, passportOpen = null, passportPlanned = null, hierarchy, procurementDocuments,
  procurementDocumentsRelease = null,
}) {
  if (doc?.schema_version !== SCHEMA_VERSION) throw new Error(`product space must be ${SCHEMA_VERSION}`);
  if (!Array.isArray(openSolicitations?.notices)) throw new Error("open solicitations need notices");
  if (!Array.isArray(hierarchy?.agencies)) throw new Error("agency demand hierarchy needs agencies");
  if (!procurementDocuments || typeof procurementDocuments.subject_digests !== "object") {
    throw new Error("procurement documents need subject_digests");
  }
  const ppOpenAvailable = discoveryRequestsAvailable(passportOpen) ? 1 : 0;
  const ppPlannedAvailable = discoveryRequestsAvailable(passportPlanned) ? 1 : 0;
  const docText = JSON.stringify(doc);
  const params = {
    doc: docText,
    taxonomy: JSON.stringify(taxonomy),
    open: JSON.stringify(openSolicitations),
    ppOpen: ppOpenAvailable ? jsonText(passportOpen) : null,
    ppPlanned: ppPlannedAvailable ? jsonText(passportPlanned) : null,
    hierarchy: JSON.stringify(hierarchy),
    documents: JSON.stringify(procurementDocuments),
    fyDigits: FISCAL_YEAR_EPIN_DIGITS,
    ppOpenAvailable,
    ppPlannedAvailable,
  };
  const db = openDatabase();
  try {
    const used = (sql) => Object.fromEntries(Object.entries(params).filter(([key]) => new RegExp(`:${key}\\b`).test(sql)));
    for (const statement of SCHEMA_SQL.split(/;\s*\n/).map((part) => part.trim()).filter(Boolean)) {
      db.prepare(statement).run(used(statement));
    }
    const scalar = (sql) => JSON.parse(db.prepare(sql).get(used(sql)).value);
    const edgesByL3 = scalar(EDGES_BY_L3_SQL);
    const demandByL3 = scalar(DEMAND_BY_L3_SQL);
    const counts = scalar(COUNTS_SQL);
    const coverage = scalar(COVERAGE_SQL);
    const baseEdges = db.prepare("SELECT COUNT(*) AS n FROM base_edge").get().n;

    const vintages = [
      openSolicitations.generated_at,
      ppOpenAvailable ? passportOpen.source?.ingested_at : null,
      ppPlannedAvailable ? passportPlanned.source?.ingested_at : null,
      hierarchy.generated_at,
      procurementDocuments.generated_at,
    ].map(isoOrNull).filter(Boolean).sort();
    const paySpeed = hierarchy.sources?.pay_speed || {};
    const plannedTotals = hierarchy.totals?.planned_fy27 || null;

    const enrichment = {
      schema: ENRICHMENT_SCHEMA,
      rule_version: ENRICHMENT_RULE_VERSION,
      generated_at: vintages[vintages.length - 1] ?? null,
      fiscal_year: FISCAL_YEAR,
      edge_fields: [...ENRICHED_EDGE_KEYS],
      hurdle_flags: [...HURDLE_FLAGS],
      hurdle_states: [...HURDLE_STATES],
      honesty_invariants: [...HONESTY_INVARIANTS],
      rules: {
        open_demand: "open_cr_count counts City Record open notices whose main_commodity_category is a matched L3; open_pp_count counts open PASSPort Public RFx whose main commodity label equals an L3 label after NFKC, whitespace and case normalization. The two lanes are disjoint because PASSPort discovery excludes RFx matched to a City Record notice.",
        planned_demand: "fy27_planned_count counts planned-lane PASSPort Public RFx whose EPIN fiscal-year digits are 27 and whose main commodity label is an exact L3 match.",
        pruning: "An edge with open_total 0 and fy27_planned_count 0 moves to zero_demand_edges. A null count never prunes. Pruning runs after the max_edges_per_seed cut.",
        top_buying_agencies: `Up to ${MAX_TOP_AGENCIES} agencies with the most open and FY2027 planned items in the target L3, ties by agency_id, resolved through the aliases published in agency_demand_hierarchy.json.`,
        pay_speed: "pay_* fields are the FY2026 first-payment speed of the lead buying agency as published in agency_demand_hierarchy.json; null and unknown when there is no lead agency or the agency has no measurement.",
        hurdles: "Per L3, a flag is present when any evidence item states it, absent when evidence exists and none states it, unknown without evidence. pql_required reads the selection method; bid_bond, prevailing_wage and cgl_per_occurrence read bid-packet subject digests; mwbe_subcontracting_goal reads packet goals or Schedule B, a published notice goal, or a register ruling that no requirement applies. Edge states: added (target present, seed absent), shared (both present, or the seed's stated CGL limit already meets the target's), present_seed_unknown, not_required (target absent), unknown (no target evidence).",
      },
      sources: {
        open_city_record: {
          path: INPUT_PATHS.open,
          schema: openSolicitations.schema ?? null,
          generated_at: isoOrNull(openSolicitations.generated_at),
          open_as_of: openSolicitations.open_as_of ?? null,
          ...coverage.open_city_record,
        },
        open_passport: { ...discoveryMeta(passportOpen, "open"), ...(ppOpenAvailable ? coverage.open_passport : {}) },
        planned_passport: { ...discoveryMeta(passportPlanned, "planned"), ...(ppPlannedAvailable ? coverage.planned_passport : {}) },
        mocs_fy27_plans: {
          path: "site/data/procurement_plan_index.json",
          state: "not_joinable_by_l3",
          reason: "MOCS FY2027 Local Law 63 and Local Law 1 plan rows publish agency, industry and free text but no commodity code, so no exact L3 join exists. Their split is attached per top buying agency as agency_planned_fy27.",
          agency_totals_via: INPUT_PATHS.hierarchy,
          totals: plannedTotals,
        },
        pay_speed: {
          path: INPUT_PATHS.hierarchy,
          upstream_path: paySpeed.path ?? null,
          schema: paySpeed.schema ?? null,
          state: paySpeed.state ?? "unavailable",
          payment_years: paySpeed.payment_years ?? null,
          generated_at: isoOrNull(paySpeed.generated_at),
        },
        agency_normalization: {
          path: INPUT_PATHS.hierarchy,
          rule_version: hierarchy.rule_version ?? null,
          generated_at: isoOrNull(hierarchy.generated_at),
          ...coverage.agency_normalization,
        },
        packet_digests: {
          path: INPUT_PATHS.documents,
          schema: procurementDocuments.schema ?? null,
          generated_at: isoOrNull(procurementDocuments.generated_at),
          release_id: procurementDocumentsRelease?.release_id ?? null,
          manifest_sha256: procurementDocumentsRelease?.manifest_sha256 ?? null,
          ...coverage.packet_digests,
        },
      },
      counts,
    };

    const out = {
      ...doc,
      edges_by_l3: edgesByL3,
      demand_by_l3: demandByL3,
      demand_enrichment: enrichment,
      edge_counts: {
        ...doc.edge_counts,
        edges_before_demand_prune: baseEdges,
        dropped_zero_demand: counts.dropped_zero_demand_count,
        edges_published: counts.edges_kept,
        seeds_with_edges: counts.seeds_with_edges,
      },
      audit_summary: { ...doc.audit_summary, dropped_zero_demand_count: counts.dropped_zero_demand_count },
    };
    return out;
  } finally {
    db.close();
  }
}

/** Structural and honesty validation of an enriched artifact. Returns findings. */
export function validateDemandEnrichment(doc) {
  const db = openDatabase();
  try {
    const rows = db.prepare(VALIDATE_SQL).all({
      doc: JSON.stringify(doc),
      edgeKeys: JSON.stringify(ENRICHED_EDGE_KEYS),
      hurdleFlags: JSON.stringify(HURDLE_FLAGS),
      hurdleStates: JSON.stringify(HURDLE_STATES),
      payStates: JSON.stringify(PAY_STATES),
      demandStates: JSON.stringify(DEMAND_STATES),
      hurdleEvidenceStates: JSON.stringify(HURDLE_EVIDENCE_STATES),
      schema: ENRICHMENT_SCHEMA,
    });
    const findings = rows.map((row) => row.finding);
    if (/margin"\s*:/i.test(JSON.stringify(doc))) findings.push("artifact carries a margin field");
    return findings;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------
// CLI

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function readOptionalJson(path) {
  return path && existsSync(path) ? readJson(path) : null;
}

export function loadEnrichmentInputs(root = ROOT, { artifactPath = null, passportOpenPath = null, passportPlannedPath = null } = {}) {
  return {
    doc: readJson(artifactPath || join(root, INPUT_PATHS.artifact)),
    taxonomy: readJson(join(root, INPUT_PATHS.taxonomy)),
    openSolicitations: readJson(join(root, INPUT_PATHS.open)),
    hierarchy: readJson(join(root, INPUT_PATHS.hierarchy)),
    passportOpen: readOptionalJson(passportOpenPath),
    passportPlanned: readOptionalJson(passportPlannedPath),
  };
}

/**
 * The bid-document manifest for one run: a named file, the recorded bytes of an earlier run, or
 * the release production serves. Throws when it cannot be read, because a hurdle that is unknown
 * for lack of evidence must not be confused with a read that failed.
 */
export async function resolveProcurementDocuments({ documentsPath = null, documentsSha256 = null, fetchImpl = fetch } = {}) {
  const read = documentsPath
    ? describeProcurementDocuments(readFileSync(documentsPath))
    : await readServedProcurementDocuments({ fetchImpl, sha256: documentsSha256 });
  if (read.unavailableReason) throw new Error(`procurement documents unavailable: ${read.unavailableReason}`);
  return { procurementDocuments: read.manifest, procurementDocumentsRelease: read.release };
}

function parseArgs(argv) {
  const out = {
    check: false, out: null, passportOpen: null, passportPlanned: null, fetchPassport: false, snapshotDir: null,
    documents: null, documentsSha256: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--check") out.check = true;
    else if (token === "--out") out.out = resolve(argv[++i]);
    else if (token === "--passport-open") out.passportOpen = resolve(argv[++i]);
    else if (token === "--passport-planned") out.passportPlanned = resolve(argv[++i]);
    else if (token === "--fetch-passport") out.fetchPassport = true;
    else if (token === "--passport-snapshot-dir") out.snapshotDir = resolve(argv[++i]);
    else if (token === "--documents") out.documents = resolve(argv[++i]);
    else if (token === "--documents-sha256") out.documentsSha256 = argv[++i];
    else throw new Error(`unknown argument ${token}`);
  }
  return out;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const outPath = args.out || join(ROOT, ARTIFACT_PATH);
  if (args.check) {
    const text = readFileSync(outPath, "utf8");
    const doc = JSON.parse(text);
    const findings = validateDemandEnrichment(doc);
    if (text !== `${canonicalJson(doc)}\n`) findings.push("artifact is not compact canonical JSON");
    if (findings.length) {
      console.error(`${findings.length} finding(s):\n${findings.slice(0, 40).join("\n")}`);
      return 1;
    }
    const c = doc.demand_enrichment.counts;
    console.log(`ok vendor product space demand (${c.edges_kept} edges kept, ${c.dropped_zero_demand_count} zero-demand edges dropped)`);
    return 0;
  }
  const inputs = loadEnrichmentInputs(ROOT, {
    artifactPath: outPath,
    passportOpenPath: args.passportOpen,
    passportPlannedPath: args.passportPlanned,
  });
  Object.assign(inputs, await resolveProcurementDocuments({
    documentsPath: args.documents,
    documentsSha256: args.documentsSha256,
  }));
  if (args.fetchPassport) {
    inputs.passportOpen = await fetchPassportDiscovery({ baseUrl: DISCOVERY_URL });
    inputs.passportPlanned = await fetchPassportDiscovery({ baseUrl: `${DISCOVERY_URL}?status=planned` });
    if (args.snapshotDir) {
      mkdirSync(args.snapshotDir, { recursive: true });
      writeFileSync(join(args.snapshotDir, "passport_open_rfx.json"), `${JSON.stringify(inputs.passportOpen)}\n`);
      writeFileSync(join(args.snapshotDir, "passport_planned_rfx.json"), `${JSON.stringify(inputs.passportPlanned)}\n`);
    }
  }
  const doc = enrichProductSpace(inputs);
  const findings = validateDemandEnrichment(doc);
  if (findings.length) throw new Error(findings.join("; "));
  const text = `${canonicalJson(doc)}\n`;
  const tmp = `${outPath}.tmp`;
  // determinism-lint: allow write non-check materialization output
  writeFileSync(tmp, text);
  // determinism-lint: allow write non-check materialization output
  renameSync(tmp, outPath);
  const c = doc.demand_enrichment.counts;
  console.log(`wrote ${outPath}: ${c.edges_kept} of ${c.edges_evaluated} edges kept; ${c.dropped_zero_demand_count} zero-demand dropped; `
    + `${c.edges_unprunable_unknown_demand} with unknown demand; ${Buffer.byteLength(text)} bytes`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
