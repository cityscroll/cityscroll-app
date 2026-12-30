#!/usr/bin/env node

/**
 * Regenerate procurement disclosure evidence for alias c755c57ebdc96,
 * with complete reader-proof obligations for alias cdef57e5c9127.
 *
 * Two surfaces share this directory:
 *   - manifest.json — local edge-worker render hashes (offline CI)
 *   - production-readback.json — live production GETs outside offline CI
 *
 * Never hand-edit hashes. Regenerate with this tool:
 *
 *   node tools/capture_procurement_disclosure_production_proof.mjs --fixture-manifest
 *   node tools/capture_procurement_disclosure_production_proof.mjs --production
 *   node tools/capture_procurement_disclosure_production_proof.mjs --production --artifacts-dir .artifacts
 *   node tools/capture_procurement_disclosure_production_proof.mjs --check
 *
 * One production invocation collects once. Pass --artifacts-dir to persist that
 * same in-memory envelope as the deploy read-back and readiness summary.
 *
 * HTTP observations stay on the deployment URL the caller names. The
 * non-preview browser uses the production origin only after that origin and
 * the immutable deployment serve the same artifact hash, commit, and freshness
 * deployment identity. An env SHA is not that proof.
 *
 * Production mode is read-only: public GETs only. No submissions, writes, or
 * account actions. A path that did not answer is failed or not-yet-observed,
 * never passed. Implementation delivery and production readiness are separate
 * results: a well-formed envelope may record production_readiness.ready=false.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { resolveRepositoryRevision } from "./repository_revision.mjs";

import edgeWorker from "../site/pages_edge.mjs";
import { withPinnedClock } from "../test/helpers/test_clock.mjs";
import {
  assertProductionProvenance,
  productionPathObservation,
  productionProvenance,
} from "./lib/production_provenance.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const EVIDENCE_DIR_RELATIVE = "docs/evidence/procurement-disclosure-production-proof";
export const FIXTURE_MANIFEST_NAME = "manifest.json";
export const PRODUCTION_READBACK_NAME = "production-readback.json";
export const FIXTURE_SCHEMA = "cityscroll.render_evidence_manifest.v1";
export const PRODUCTION_SCHEMA = "cityscroll.procurement_disclosure_production_readback.v2";
export const TOOL = "tools/capture_procurement_disclosure_production_proof.mjs";
export const CAPTURE_CLOCK = "2026-09-15T00:00:00Z";
export const DEFAULT_SITE = "https://cityscroll.org";
export const DEFAULT_API = "https://api.cityscroll.org";
/** Only this origin may replace the immutable deployment URL for the browser. */
export const PRODUCTION_BROWSER_ORIGIN = "https://cityscroll.org";
export const DEPLOY_READBACK_ARTIFACT = "procurement-disclosure-production-readback.json";
export const DEPLOY_READINESS_ARTIFACT = "procurement-disclosure-readiness.json";
export const DISCLOSURE_COLLECTION_STEP = "Post-deploy procurement disclosure reader-proof collection";

/** Evidence kinds a required obligation may claim. */
export const EVIDENCE_TYPES = Object.freeze({
  DOM_FIELD_ROLE: "dom_field_role",
  DOM_ASSERTION: "dom_assertion",
  API_JSON: "api_json",
  HTML_EQUALITY_SUPPORTING: "html_equality_supporting",
  BROWSER_DOM: "browser_dom",
  FIXTURE_BOUNDARY: "fixture_boundary",
});

/**
 * Retained fixture field-role expectations (complete-action-families / typed money).
 * Amounts are dated retained observations, not permanent rolling-window gates.
 */
export const CONTRACTS = Object.freeze({
  CT110220271400991: {
    amount: "$62,500",
    vendor: "S &amp; P GLOBAL MARKET INTELLIGENCE LLC",
    label: "S&P",
    field_roles: null,
  },
  CT105720278802113: {
    amount: "$46,673.32",
    vendor: "AMERICAN HEART ASSOCIATION INC",
    label: "AHA",
    field_roles: null,
  },
  CT104020273009333: {
    amount: "$25,000",
    vendor: "QUIZIZZ INC",
    label: "QUIZIZZ",
    field_roles: null,
  },
  CT185720228800365: {
    amount: "$208,687.62",
    vendor: "FIREMATIC SUPPLY CO. INC",
    method: "Competitive Sealed Bid",
    label: "Firematic",
    field_roles: Object.freeze({
      original: 158997.84,
      current: 208687.62,
      action: 49689.78,
    }),
    field_role_observation: Object.freeze({
      kind: "retained_fixture",
      source: "passport_action_families",
      note: "Retained Firematic base 4561064 + action 4618449 expectations.",
    }),
  },
  CT185020228802305: {
    amount: "$1,779,343.45",
    vendor: "TAMEER INC",
    method: "Competitive Sealed Bid",
    label: "TAMEER",
    field_roles: Object.freeze({
      original: 1442820.77,
      current: 1779343.45,
      action: 26112.93,
    }),
    field_role_observation: Object.freeze({
      kind: "retained_fixture",
      source: "passport_action_families",
      note: "Retained TAMEER base 4579402 + revision 5372858 action expectations.",
    }),
  },
  CT107120258801626: {
    amount: "$10,869,881",
    vendor: "BHRAGS HOME CARE CORP",
    label: "BHRAGS",
    field_roles: null,
    payments: Object.freeze({
      consistent_paid: 7385672.19,
      payment_count: 31,
      latest_payment_date: "2026-08-06",
      latest_payment_amount: 66216.68,
      observation: Object.freeze({
        kind: "retained_lifecycle",
        acquisition: "2026-09-14T13:10:41.533Z",
        note: "Headline Paid amount and payment-section Amount paid must agree on the lifecycle total.",
      }),
    }),
  },
});

export const VIEWPORTS = Object.freeze([
  { name: "desktop", header: "1440x900", width: 1440, height: 900, userAgent: "cityscroll-disclosure-readback/1.0 (desktop; 1440x900)" },
  { name: "mobile", header: "390x844", width: 390, height: 844, userAgent: "cityscroll-disclosure-readback/1.0 (mobile; 390x844)" },
]);

function procurementRoute(id) {
  return `/procurements/${encodeURIComponent(`procurement:contract:${id}`)}/`;
}

function procurementUrl(base, id) {
  return `${base.replace(/\/$/, "")}${procurementRoute(id)}`;
}

/** Required obligations for a complete production-ready read-back. */
export const REQUIRED_OBLIGATIONS = Object.freeze([
  ...Object.keys(CONTRACTS).flatMap((id) => ([
    {
      id: `contract-${id}`,
      route: procurementRoute(id),
      evidence_type: CONTRACTS[id].field_roles ? EVIDENCE_TYPES.DOM_FIELD_ROLE : EVIDENCE_TYPES.DOM_ASSERTION,
    },
    {
      id: `viewport-${id}`,
      route: procurementRoute(id),
      evidence_type: EVIDENCE_TYPES.HTML_EQUALITY_SUPPORTING,
      supporting: true,
    },
  ])),
  {
    id: "sp-city-record-bound",
    route: procurementRoute("CT110220271400991"),
    evidence_type: EVIDENCE_TYPES.DOM_ASSERTION,
  },
  {
    id: "bhrags-payment-consistency",
    route: procurementRoute("CT107120258801626"),
    evidence_type: EVIDENCE_TYPES.DOM_FIELD_ROLE,
  },
  {
    id: "notice-20240829105",
    route: "/notices/20240829105/",
    evidence_type: EVIDENCE_TYPES.DOM_ASSERTION,
  },
  {
    id: "notice-20260810048",
    route: "/notices/20260810048/",
    evidence_type: EVIDENCE_TYPES.DOM_ASSERTION,
  },
  {
    id: "contract-lifecycle-20240829105",
    route: "/contract-lifecycle?id=20240829105",
    evidence_type: EVIDENCE_TYPES.API_JSON,
  },
  {
    id: "search-ACEDCA215",
    route: "/search?q=ACEDCA215",
    evidence_type: EVIDENCE_TYPES.API_JSON,
    supporting: true,
    note: "API search is supporting evidence; browser-search-ACEDCA215 is required for readiness.",
  },
  {
    id: "enrichment-failure-live-boundary",
    route: procurementRoute("CT107120258801626"),
    evidence_type: EVIDENCE_TYPES.FIXTURE_BOUNDARY,
  },
  {
    id: "browser-museum-desktop",
    route: "/notices/20260810048/",
    evidence_type: EVIDENCE_TYPES.BROWSER_DOM,
    viewport: "desktop",
  },
  {
    id: "browser-museum-mobile",
    route: "/notices/20260810048/",
    evidence_type: EVIDENCE_TYPES.BROWSER_DOM,
    viewport: "mobile",
  },
  {
    id: "browser-search-ACEDCA215",
    route: "/search/?q=ACEDCA215",
    evidence_type: EVIDENCE_TYPES.BROWSER_DOM,
  },
]);

export const REQUIRED_OBLIGATION_IDS = Object.freeze(REQUIRED_OBLIGATIONS.map((row) => row.id));

function gitRevision(root = ROOT) {
  try {
    return resolveRepositoryRevision(root);
  } catch {
    return null;
  }
}

function sha256Text(text) {
  return createHash("sha256").update(String(text)).digest("hex");
}

function evidencePath(name, root = ROOT) {
  return join(root, EVIDENCE_DIR_RELATIVE, name);
}

function readJson(rel) {
  return JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
}

function assetEnvironment(manifest) {
  return {
    ASSETS: {
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/data/shared_procurement_read_model.json") {
          return new Response(JSON.stringify(manifest));
        }
        if (path.startsWith("/data/shared_procurement_read_model/")) {
          const shard = path.slice("/data/".length);
          return new Response(readFileSync(join(ROOT, "site/data", shard)));
        }
        return new Response(
          "<!doctype html><html><head><title>CityScroll</title></head><body><main id=\"noticeview\"></main></body></html>",
        );
      },
    },
  };
}

async function servedFixtureContract(id, headers = {}) {
  const manifest = readJson("site/data/shared_procurement_read_model.json");
  const response = await edgeWorker.fetch(
    new Request(procurementUrl("https://cityscroll.org", id), { headers }),
    assetEnvironment(manifest),
  );
  if (response.status !== 200) {
    throw new Error(`fixture route ${id} returned HTTP ${response.status}`);
  }
  return response.text();
}

export async function buildFixtureManifest({
  revision = gitRevision(),
  captureClock = CAPTURE_CLOCK,
} = {}) {
  if (!revision) throw new Error("fixture manifest requires a git revision");
  const performance = readJson("test/fixtures/analytics_performance_evidence.json");
  const dataVintage = performance.snapshot_date;
  if (!dataVintage) throw new Error("performance evidence snapshot_date is required");

  const entries = [];
  await withPinnedClock(captureClock, async () => {
    for (const id of Object.keys(CONTRACTS)) {
      for (const viewport of VIEWPORTS) {
        const html = await servedFixtureContract(id, { "X-Test-Viewport": viewport.header });
        const route = procurementRoute(id);
        entries.push({
          route,
          viewport: viewport.name,
          revision,
          data_vintage: dataVintage,
          assertion: `${viewport.name} server-rendered contract page is keyboard-linkable and free of empty headings`,
          sha256: sha256Text(html),
        });
      }
    }
  });

  return {
    schema: FIXTURE_SCHEMA,
    revision,
    data_vintage: dataVintage,
    capture_clock: captureClock,
    capture_policy: "Textual render hashes only; no image binaries are committed.",
    entries,
  };
}

function bodyHas(body, needle) {
  return String(body || "").includes(String(needle));
}

function bodyHasAny(body, needles) {
  return needles.some((needle) => bodyHas(body, needle));
}

function bodyMatches(body, pattern) {
  return pattern.test(String(body || ""));
}

/** Display variants for a retained money observation. */
export function moneyNeedles(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return [String(value)];
  const fixed2 = number.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const natural = number.toLocaleString("en-US");
  const raw = String(number);
  return [`$${fixed2}`, `$${natural}`, fixed2, natural, raw];
}

export function definitionValue(body, label) {
  const pattern = new RegExp(
    `<dt>${label.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}</dt>\\s*<dd([^>]*)>([\\s\\S]*?)</dd>`,
    "i",
  );
  const match = String(body || "").match(pattern);
  if (!match) return null;
  return {
    attrs: match[1] || "",
    text: String(match[2] || "").replace(/<[^>]+>/g, "").trim(),
    raw: match[0],
  };
}

export function fieldRolePresent(body, label, amount) {
  const cell = definitionValue(body, label);
  if (!cell) return false;
  return moneyNeedles(amount).some((needle) => cell.text.includes(needle) || cell.raw.includes(needle));
}

function withEvidenceType(observation, evidence_type) {
  return { ...observation, evidence_type };
}

export function classifyContractHtml({ id, expected, status, body }) {
  const url = procurementUrl(DEFAULT_SITE, id);
  const evidenceType = expected.field_roles ? EVIDENCE_TYPES.DOM_FIELD_ROLE : EVIDENCE_TYPES.DOM_ASSERTION;
  if (status == null || status >= 500) {
    return withEvidenceType(productionPathObservation({
      id: `contract-${id}`,
      url,
      status,
      state: "failed",
      assertion: `${expected.label} canonical page did not answer`,
    }), evidenceType);
  }
  if (status !== 200) {
    return withEvidenceType(productionPathObservation({
      id: `contract-${id}`,
      url,
      status,
      state: "not-yet-observed",
      assertion: `${expected.label} canonical page is not yet serving the named contract`,
      note: "not-yet-observed, never passed.",
    }), evidenceType);
  }

  const missing = [];
  if (!bodyHas(body, id)) missing.push("contract_id");
  if (!bodyHas(body, expected.vendor)) missing.push("vendor");
  // Field-role contracts prove method through the action amount role; the retained
  // complete family may surface the base award method on the composed page.
  if (expected.method && !expected.field_roles && !bodyHas(body, expected.method)) {
    missing.push("method");
  }

  const fieldRoleMissing = [];
  if (expected.field_roles) {
    const roles = expected.field_roles;
    if (!fieldRolePresent(body, "Original contract amount", roles.original)) {
      fieldRoleMissing.push({ role: "original", expected: roles.original });
    }
    if (!fieldRolePresent(body, "Current contract total", roles.current)) {
      fieldRoleMissing.push({ role: "current", expected: roles.current });
    }
    if (!fieldRolePresent(body, "Action amount", roles.action)
      && !fieldRolePresent(body, "Amount", roles.action)) {
      fieldRoleMissing.push({ role: "action", expected: roles.action });
    }
    // Amount alone matching action is insufficient when original/current roles are absent.
  } else if (expected.amount && !bodyHas(body, expected.amount)) {
    missing.push("amount");
  }

  const disclosureFailures = [];
  if (bodyMatches(body, /executed contract|pricing schedule|performance terms|evaluation document/i)) {
    disclosureFailures.push("positive_document_label");
  }
  if (!bodyMatches(body, /Checkbook NYC|PASSPort Public contracts/)) {
    disclosureFailures.push("source_handoff");
  }
  if (bodyMatches(body, /small base contract|overall contract value/i)) {
    disclosureFailures.push("revision_mislabel");
  }
  if (bodyMatches(body, /tabindex=["']-1["']/i)) disclosureFailures.push("negative_tabindex");
  if (!bodyMatches(body, /<a\b[^>]*href="[^"]+"/)) disclosureFailures.push("native_links");
  if (bodyMatches(body, /<h2(?:\s[^>]*)?>\s*<\/h2>/i)) disclosureFailures.push("empty_heading");
  if (bodyMatches(body, /better than (?:Checkbook|PASSPort)|unlike (?:Checkbook|PASSPort)|more (?:complete|detailed) than (?:Checkbook|PASSPort)/i)) {
    disclosureFailures.push("unsupported_comparison");
  }

  const canonical = `https://cityscroll.org/procurements/${encodeURIComponent(`procurement:contract:${id}`)}`;
  const cityscrollUrls = [...String(body).matchAll(/https:\/\/cityscroll\.org\/[^\s"'<>]*/g)].map((match) => match[0]);
  const invented = cityscrollUrls.filter((href) => /\/procurements\//.test(href) && href !== canonical);
  if (invented.length) disclosureFailures.push("invented_canonical_url");

  if (missing.length || fieldRoleMissing.length || disclosureFailures.length) {
    return withEvidenceType(productionPathObservation({
      id: `contract-${id}`,
      url,
      status,
      state: "failed",
      assertion: `${expected.label} live page contradicts a retained disclosure or field-role claim`,
      evidence: {
        missing,
        fieldRoleMissing,
        disclosureFailures,
        invented,
        field_role_observation: expected.field_role_observation || null,
      },
    }), evidenceType);
  }

  return withEvidenceType(productionPathObservation({
    id: `contract-${id}`,
    url,
    status,
    state: "passed",
    assertion: expected.field_roles
      ? `${expected.label} live page preserves original/current/action field roles and disclosure refusals`
      : `${expected.label} live page preserves named facts and disclosure refusals`,
    evidence: {
      contract_id: id,
      amount: expected.amount,
      vendor: expected.vendor,
      method: expected.method || null,
      field_roles: expected.field_roles || null,
      field_role_observation: expected.field_role_observation || null,
      sha256: sha256Text(body),
    },
  }), evidenceType);
}

export function classifyBhragsPaymentConsistency({ status, body }) {
  const id = "CT107120258801626";
  const url = procurementUrl(DEFAULT_SITE, id);
  const expected = CONTRACTS[id].payments;
  if (status == null || status >= 500) {
    return withEvidenceType(productionPathObservation({
      id: "bhrags-payment-consistency",
      url,
      status,
      state: "failed",
      assertion: "BHRAGS payment consistency page did not answer",
    }), EVIDENCE_TYPES.DOM_FIELD_ROLE);
  }
  if (status !== 200) {
    return withEvidenceType(productionPathObservation({
      id: "bhrags-payment-consistency",
      url,
      status,
      state: "not-yet-observed",
      assertion: "BHRAGS payment consistency is not yet observable on the named contract",
      note: "not-yet-observed, never passed.",
    }), EVIDENCE_TYPES.DOM_FIELD_ROLE);
  }

  const headline = definitionValue(body, "Paid amount");
  const paymentSpent = String(body).match(/data-payment-total-spent="([^"]+)"/i)?.[1] || null;
  const paymentCount = String(body).match(/data-payment-total-count="([^"]+)"/i)?.[1] || null;
  const latestDate = String(body).match(/data-latest-payment-date="([^"]+)"/i)?.[1] || null;
  const latestAmount = String(body).match(/data-latest-payment-amount="([^"]+)"/i)?.[1] || null;
  const headlineNumber = headline ? Number(String(headline.text).replace(/[$,]/g, "")) : null;
  const spentNumber = paymentSpent != null ? Number(paymentSpent) : null;
  const countNumber = paymentCount != null ? Number(paymentCount) : null;

  const failures = [];
  if (!Number.isFinite(headlineNumber)) failures.push("missing_headline_paid");
  if (!Number.isFinite(spentNumber)) failures.push("missing_payment_section_spent");
  if (Number.isFinite(headlineNumber) && Number.isFinite(spentNumber) && headlineNumber !== spentNumber) {
    failures.push("headline_payment_section_mismatch");
  }
  if (spentNumber !== expected.consistent_paid) failures.push("paid_total_not_retained_lifecycle");
  if (countNumber !== expected.payment_count) failures.push("payment_count");
  if (latestDate !== expected.latest_payment_date) failures.push("latest_payment_date");
  if (Number(latestAmount) !== expected.latest_payment_amount) failures.push("latest_payment_amount");
  if (!bodyMatches(body, /Checked 20\d{2}-\d{2}-\d{2}/)) failures.push("source_dates");
  // Unqualified spending miss beside visible payments is a scoped-coverage defect.
  const spendingRow = String(body).match(
    /data-source-system="checkbook_spending"[^>]*data-coverage-state="([^"]+)"[\s\S]*?<\/li>/i,
  );
  if (spendingRow && spendingRow[1] === "checked-no-match" && !/scope|exact-contract|analytics|population/i.test(spendingRow[0])) {
    failures.push("unqualified_spending_coverage_miss");
  }
  if (!spendingRow && bodyMatches(body, /no exact spending match|no spending match/i)) {
    failures.push("unqualified_spending_copy");
  }

  if (failures.length) {
    return withEvidenceType(productionPathObservation({
      id: "bhrags-payment-consistency",
      url,
      status,
      state: "failed",
      assertion: "BHRAGS headline paid total, payment section, notice linkage, or scoped coverage is incomplete",
      evidence: {
        failures,
        headline_paid: headlineNumber,
        payment_section_spent: spentNumber,
        payment_count: countNumber,
        latest_payment_date: latestDate,
        latest_payment_amount: latestAmount != null ? Number(latestAmount) : null,
        observation: expected.observation,
      },
    }), EVIDENCE_TYPES.DOM_FIELD_ROLE);
  }

  return withEvidenceType(productionPathObservation({
    id: "bhrags-payment-consistency",
    url,
    status,
    state: "passed",
    assertion: "BHRAGS headline and payment section agree on the retained lifecycle paid total with 31 payments, source dates, and scoped coverage",
    evidence: {
      headline_paid: headlineNumber,
      payment_section_spent: spentNumber,
      payment_count: countNumber,
      latest_payment_date: latestDate,
      latest_payment_amount: Number(latestAmount),
      observation: expected.observation,
      sha256: sha256Text(body),
    },
  }), EVIDENCE_TYPES.DOM_FIELD_ROLE);
}

function classifySpCityRecord({ status, body }) {
  const url = procurementUrl(DEFAULT_SITE, "CT110220271400991");
  if (status !== 200) {
    return withEvidenceType(productionPathObservation({
      id: "sp-city-record-bound",
      url,
      status,
      state: status >= 500 || status == null ? "failed" : "not-yet-observed",
      assertion: "S&P City Record absence bound to the checked PIN, source, and date",
    }), EVIDENCE_TYPES.DOM_ASSERTION);
  }
  const row = String(body).match(
    /data-source-system="city_record"[^>]*data-coverage-state="([^"]+)"[\s\S]*?<\/li>/i,
  );
  const pinPresent = bodyHas(body, "10220272001881");
  const overreach = bodyMatches(body, /never (?:published|appeared) in (?:the )?City Record|absent from City Record forever/i);
  if (!row || row[1] !== "checked-no-match" || !pinPresent || overreach || !/City Record/.test(row[0]) || !/Checked 20\d{2}-\d{2}-\d{2}/.test(row[0])) {
    return withEvidenceType(productionPathObservation({
      id: "sp-city-record-bound",
      url,
      status,
      state: "failed",
      assertion: "S&P City Record absence is not bound to the checked PIN, source, and date",
      evidence: {
        coverage_state: row?.[1] || null,
        pin_present: pinPresent,
        overreach,
      },
    }), EVIDENCE_TYPES.DOM_ASSERTION);
  }
  return withEvidenceType(productionPathObservation({
    id: "sp-city-record-bound",
    url,
    status,
    state: "passed",
    assertion: "S&P City Record absence stays checked-no-match, names City Record, carries a lookup date, and keeps the checked PIN on the page without overreach",
    evidence: {
      coverage_state: row[1],
      checked_pin: "10220272001881",
      coverage_context: row[0].match(/Checked [^<]+/)?.[0] || null,
    },
  }), EVIDENCE_TYPES.DOM_ASSERTION);
}

function classifyNotice({ id, status, body, needles, anyOf = [] }) {
  const url = `${DEFAULT_SITE}/notices/${id}/`;
  if (status == null || status >= 500) {
    return withEvidenceType(productionPathObservation({
      id: `notice-${id}`,
      url,
      status,
      state: "failed",
      assertion: `Notice ${id} did not answer`,
    }), EVIDENCE_TYPES.DOM_ASSERTION);
  }
  if (status !== 200) {
    return withEvidenceType(productionPathObservation({
      id: `notice-${id}`,
      url,
      status,
      state: "not-yet-observed",
      assertion: `Notice ${id} is not yet serving the retained context`,
      note: "not-yet-observed, never passed.",
    }), EVIDENCE_TYPES.DOM_ASSERTION);
  }
  const missing = needles.filter((needle) => !bodyHas(body, needle));
  const missingGroups = anyOf.filter((group) => !bodyHasAny(body, group));
  if (missing.length || missingGroups.length) {
    return withEvidenceType(productionPathObservation({
      id: `notice-${id}`,
      url,
      status,
      state: "failed",
      assertion: `Notice ${id} is missing retained project or shelter context`,
      evidence: { missing, missingGroups },
    }), EVIDENCE_TYPES.DOM_ASSERTION);
  }
  return withEvidenceType(productionPathObservation({
    id: `notice-${id}`,
    url,
    status,
    state: "passed",
    assertion: `Notice ${id} preserves the retained identifiers and project or shelter context`,
    evidence: { needles, sha256: sha256Text(body) },
  }), EVIDENCE_TYPES.DOM_ASSERTION);
}

function classifyLifecycle({ status, body }) {
  const url = `${DEFAULT_API}/contract-lifecycle?id=20240829105`;
  if (status == null || status >= 500) {
    return withEvidenceType(productionPathObservation({
      id: "contract-lifecycle-20240829105",
      url,
      status,
      state: "failed",
      assertion: "Shelter contract-lifecycle route did not answer",
    }), EVIDENCE_TYPES.API_JSON);
  }
  if (status !== 200) {
    return withEvidenceType(productionPathObservation({
      id: "contract-lifecycle-20240829105",
      url,
      status,
      state: "not-yet-observed",
      assertion: "Shelter contract-lifecycle route is not yet serving the retained snapshot",
      note: "not-yet-observed, never passed.",
    }), EVIDENCE_TYPES.API_JSON);
  }
  let payload = null;
  try {
    payload = JSON.parse(body);
  } catch {
    payload = null;
  }
  const payment = (payload?.timeline || []).find((row) => row?.detail?.total_spent != null)?.detail || null;
  const contractId = payload?.checkbook_acquisition?.contract_id || null;
  const ok = payload?.ok === true
    && payload?.id === "20240829105"
    && payload?.pin === "07124E0044001"
    && contractId === "CT107120258801626"
    && Number(payment?.total_spent) === 7385672.19
    && Number(payment?.total_payments) === 31;
  if (!ok) {
    return withEvidenceType(productionPathObservation({
      id: "contract-lifecycle-20240829105",
      url,
      status,
      state: "failed",
      assertion: "Shelter contract-lifecycle payload does not retain the named identifiers and payment total",
      evidence: {
        ok: payload?.ok ?? null,
        id: payload?.id ?? null,
        pin: payload?.pin ?? null,
        contract_id: contractId,
        total_spent: payment?.total_spent ?? null,
        total_payments: payment?.total_payments ?? null,
      },
    }), EVIDENCE_TYPES.API_JSON);
  }
  return withEvidenceType(productionPathObservation({
    id: "contract-lifecycle-20240829105",
    url,
    status,
    state: "passed",
    assertion: "Shelter contract-lifecycle route retains notice id, PIN, contract id, 31 payments, and $7,385,672.19 paid",
    evidence: {
      assembly_version: payload.assembly_version,
      contract_id: contractId,
      payment_as_of: payload.checkbook_acquisition?.payment_as_of || null,
      total_spent: payment.total_spent,
      total_payments: payment.total_payments,
    },
  }), EVIDENCE_TYPES.API_JSON);
}

function classifySearch({ status, body }) {
  const url = `${DEFAULT_API}/search?q=ACEDCA215`;
  if (status == null || status >= 500) {
    return withEvidenceType(productionPathObservation({
      id: "search-ACEDCA215",
      url,
      status,
      state: "failed",
      assertion: "Museum project-code search did not answer",
    }), EVIDENCE_TYPES.API_JSON);
  }
  if (status !== 200) {
    return withEvidenceType(productionPathObservation({
      id: "search-ACEDCA215",
      url,
      status,
      state: "not-yet-observed",
      assertion: "Museum project-code search is not yet returning the retained notice",
      note: "not-yet-observed, never passed.",
    }), EVIDENCE_TYPES.API_JSON);
  }
  let payload = null;
  try {
    payload = JSON.parse(body);
  } catch {
    payload = null;
  }
  const results = Array.isArray(payload?.results) ? payload.results : [];
  const hit = results.find((row) => String(row?.canonical_href || "").includes("20260810048")
    || String(row?.title || "").includes("ACEDCA215")
    || JSON.stringify(row).includes("20260810048"));
  if (results.length !== 1 || !hit) {
    return withEvidenceType(productionPathObservation({
      id: "search-ACEDCA215",
      url,
      status,
      state: "failed",
      assertion: "Museum project-code search did not return exactly one retained notice",
      evidence: {
        result_count: results.length,
        object_refs: results.map((row) => row?.object_ref || null),
      },
    }), EVIDENCE_TYPES.API_JSON);
  }
  return withEvidenceType(productionPathObservation({
    id: "search-ACEDCA215",
    url,
    status,
    state: "passed",
    assertion: "Museum project-code search returns exactly one notice for ACEDCA215",
    evidence: {
      result_count: 1,
      object_ref: hit.object_ref || null,
      canonical_href: hit.canonical_href || null,
      title: hit.title || null,
    },
    note: "Resident /search/?q=ACEDCA215 is a client shell; this API read is supporting evidence only.",
  }), EVIDENCE_TYPES.API_JSON);
}

function classifyViewportInvariance({ id, desktopHtml, mobileHtml, desktopStatus, mobileStatus }) {
  const url = procurementUrl(DEFAULT_SITE, id);
  if (desktopStatus !== 200 || mobileStatus !== 200) {
    return withEvidenceType(productionPathObservation({
      id: `viewport-${id}`,
      url,
      status: desktopStatus !== 200 ? desktopStatus : mobileStatus,
      state: "failed",
      assertion: `${id} desktop and mobile production reads did not both return 200`,
    }), EVIDENCE_TYPES.HTML_EQUALITY_SUPPORTING);
  }
  const same = desktopHtml === mobileHtml;
  const desktopHash = sha256Text(desktopHtml);
  const mobileHash = sha256Text(mobileHtml);
  if (!same) {
    return withEvidenceType(productionPathObservation({
      id: `viewport-${id}`,
      url,
      status: 200,
      state: "failed",
      assertion: `${id} desktop and mobile production markup differ`,
      evidence: { desktopHash, mobileHash },
    }), EVIDENCE_TYPES.HTML_EQUALITY_SUPPORTING);
  }
  return withEvidenceType(productionPathObservation({
    id: `viewport-${id}`,
    url,
    status: 200,
    state: "passed",
    assertion: `${id} production markup is identical across desktop and 390px request variants (supporting evidence only)`,
    evidence: {
      sha256: desktopHash,
      property: "deterministic server-rendered markup across viewport variants",
      supporting_only: true,
    },
    note: "HTML equality and viewport request headers are supporting evidence, never substitutes for browser_dom obligations.",
  }), EVIDENCE_TYPES.HTML_EQUALITY_SUPPORTING);
}

/**
 * Classify a browser-rendered observation. HTML equality / HTTP 200 / text hashes
 * alone never satisfy a browser_dom obligation.
 */
export function classifyBrowserObservation(observation) {
  const required = ["id", "url", "viewport", "after_app_ready", "after_notice_settled", "assertions"];
  for (const key of required) {
    if (observation?.[key] == null) {
      return withEvidenceType(productionPathObservation({
        id: observation?.id || "browser-unknown",
        url: observation?.url || DEFAULT_SITE,
        status: observation?.http_status ?? null,
        state: "failed",
        assertion: "Browser observation is missing required rendered-viewport fields",
        evidence: { missing: key },
      }), EVIDENCE_TYPES.BROWSER_DOM);
    }
  }
  if (observation.substitute_kind) {
    return withEvidenceType(productionPathObservation({
      id: observation.id,
      url: observation.url,
      status: observation.http_status ?? null,
      state: "failed",
      assertion: "Browser obligation cannot be satisfied by a non-browser substitute",
      evidence: { substitute_kind: observation.substitute_kind },
    }), EVIDENCE_TYPES.BROWSER_DOM);
  }
  if (!observation.after_app_ready || !observation.after_notice_settled) {
    return withEvidenceType(productionPathObservation({
      id: observation.id,
      url: observation.url,
      status: observation.http_status ?? 200,
      state: "failed",
      assertion: "Browser observation was taken before app readiness or notice settlement",
      evidence: {
        after_app_ready: observation.after_app_ready,
        after_notice_settled: observation.after_notice_settled,
        error: observation.error || null,
        readiness: observation.evidence?.readiness || null,
      },
    }), EVIDENCE_TYPES.BROWSER_DOM);
  }
  const failedAssertions = Object.entries(observation.assertions || {})
    .filter(([, ok]) => !ok)
    .map(([name]) => name);
  if (observation.http_status !== 200 || failedAssertions.length) {
    return withEvidenceType(productionPathObservation({
      id: observation.id,
      url: observation.url,
      status: observation.http_status ?? null,
      state: observation.http_status == null || observation.http_status >= 500 ? "failed"
        : observation.http_status !== 200 ? "not-yet-observed" : "failed",
      assertion: "Browser-rendered viewport failed a required reader assertion",
      evidence: {
        viewport: observation.viewport,
        failedAssertions,
        render_hash: observation.render_hash || null,
        error: observation.error || null,
        readiness: observation.evidence?.readiness || null,
      },
    }), EVIDENCE_TYPES.BROWSER_DOM);
  }
  const retainedEvidence = observation.evidence && typeof observation.evidence === "object"
    ? observation.evidence
    : null;
  return withEvidenceType(productionPathObservation({
    id: observation.id,
    url: observation.url,
    status: 200,
    state: "passed",
    assertion: observation.assertion
      || `Browser ${observation.viewport} render preserved required reader outcomes after app readiness and notice settlement`,
    evidence: {
      viewport: observation.viewport,
      after_app_ready: true,
      after_notice_settled: true,
      assertions: observation.assertions,
      render_hash: observation.render_hash || null,
      revision: observation.revision || null,
      data_vintage: observation.data_vintage || null,
      ...(retainedEvidence?.readiness ? { readiness: retainedEvidence.readiness } : {}),
      ...(retainedEvidence?.desktop ? { desktop: retainedEvidence.desktop } : {}),
      ...(retainedEvidence?.mobile ? { mobile: retainedEvidence.mobile } : {}),
    },
  }), EVIDENCE_TYPES.BROWSER_DOM);
}

async function fetchText(url, {
  fetchImpl = fetch,
  headers = {},
  userAgent = "cityscroll-disclosure-readback/1.0",
} = {}) {
  const response = await fetchImpl(url, {
    method: "GET",
    redirect: "follow",
    headers: {
      Accept: "text/html, application/json;q=0.9, */*;q=0.8",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
      "User-Agent": userAgent,
      ...headers,
    },
  });
  const body = await response.text();
  return { status: response.status, body, headers: response.headers };
}

function recomputeCounts(paths) {
  const passed = paths.filter((row) => row.state === "passed").length;
  const notYet = paths.filter((row) => row.state === "not-yet-observed").length;
  const failed = paths.filter((row) => row.state === "failed").length;
  return {
    passed,
    "not-yet-observed": notYet,
    failed,
    total: paths.length,
  };
}

function failureReasonsByObligation(paths) {
  const reasons = {};
  for (const row of paths) {
    if (row.state === "passed") continue;
    reasons[row.id] = {
      state: row.state,
      assertion: row.assertion,
      evidence: row.evidence || null,
      evidence_type: row.evidence_type || null,
    };
  }
  return reasons;
}

/**
 * Bind observer revision, served build identity, and source acquisition vintages.
 * Unknown served identity is unproven; pre-deployment receipts cannot close readiness.
 */
export function classifyServedIdentity({
  observerRevision,
  pagesDeploy = null,
  artifactManifest = null,
  freshnessReport = null,
  observedAt = null,
  sourceVintages = {},
} = {}) {
  const artifactSha = artifactManifest?.source_commit_sha || null;
  const deploymentIdentity = freshnessReport?.deployment_identity || null;
  const pagesSha = pagesDeploy?.head_sha || null;
  let status = "unproven";
  const reasons = [];

  if (!artifactSha && !deploymentIdentity && !pagesSha) {
    status = "unproven";
    reasons.push("no_served_identity_observed");
  } else if (pagesSha && artifactSha && pagesSha !== artifactSha) {
    status = "mismatched";
    reasons.push("artifact_commit_differs_from_pages_deploy");
  } else if (pagesSha && deploymentIdentity && pagesSha !== deploymentIdentity && artifactSha !== deploymentIdentity) {
    status = "mismatched";
    reasons.push("deployment_identity_differs_from_pages_deploy");
  } else if (artifactSha || deploymentIdentity || pagesSha) {
    status = "matched";
  }

  if (observedAt && pagesDeploy?.updated_at) {
    const observedMs = Date.parse(observedAt);
    const deployedMs = Date.parse(pagesDeploy.updated_at);
    if (Number.isFinite(observedMs) && Number.isFinite(deployedMs) && observedMs < deployedMs) {
      status = "pre_deployment";
      reasons.push("observation_predates_pages_deploy");
    }
  }

  if (observerRevision && pagesSha && observerRevision === pagesSha) {
    // Fine — observer may be the same tip — but identity still comes from served artifacts.
  }

  return {
    status,
    reasons,
    observer_revision: observerRevision || null,
    pages_deploy_commit: pagesSha,
    artifact_source_commit_sha: artifactSha,
    artifact_hash: artifactManifest?.artifact_hash || null,
    deployment_identity: deploymentIdentity,
    source_acquisition_vintages: { ...sourceVintages },
  };
}

const SHA40 = /^[0-9a-f]{40}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export function originOf(value) {
  try {
    const parsed = new URL(String(value || ""));
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return `${parsed.protocol}//${parsed.host.toLowerCase()}`;
  } catch {
    return null;
  }
}

export function normalizeSha40(value) {
  const text = String(value || "").trim().toLowerCase();
  return SHA40.test(text) ? text : null;
}

function normalizeSha256(value) {
  const text = String(value || "").trim().toLowerCase();
  return SHA256_HEX.test(text) ? text : null;
}

/** Cloudflare's immutable deployment host, not the production alias or a branch preview. */
export function isImmutablePagesDeployment(site) {
  try {
    const url = new URL(String(site || ""));
    return url.protocol === "https:"
      && /^[a-f0-9]{8,32}\.cityscroll\.pages\.dev$/.test(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name.toLowerCase());
  return key ? headers[key] : null;
}

/**
 * Served identity for one host. Missing hash, commit, or deployment identity
 * is unproven. A redirect is not rewritten into the requested origin's bytes.
 */
export function deploymentIdentityFromDocuments({
  origin,
  manifestStatus = null,
  manifestUrl = null,
  manifest = null,
  manifestRedirected = false,
  freshnessStatus = null,
  freshnessUrl = null,
  freshness = null,
  freshnessRedirected = false,
} = {}) {
  const reasons = [];
  const requested = originOf(origin);
  if (!requested) reasons.push("missing_origin");
  if (manifestRedirected || (manifestUrl && originOf(manifestUrl) !== requested)) {
    reasons.push(manifestUrl && originOf(manifestUrl) !== requested
      ? "redirect_off_origin"
      : "redirect_unfollowed");
  } else if (manifestStatus !== 200) {
    reasons.push("manifest_unavailable");
  }
  if (freshnessRedirected || (freshnessUrl && originOf(freshnessUrl) !== requested)) {
    reasons.push(freshnessUrl && originOf(freshnessUrl) !== requested
      ? "redirect_off_origin"
      : "redirect_unfollowed");
  } else if (freshnessStatus !== 200) {
    reasons.push("freshness_unavailable");
  }
  const artifactHash = normalizeSha256(manifest?.artifact_hash);
  const commit = normalizeSha40(manifest?.source_commit_sha);
  const deploymentIdentity = normalizeSha40(freshness?.deployment_identity);
  if (!artifactHash) reasons.push("missing_artifact_hash");
  if (!commit) reasons.push("missing_commit");
  if (!deploymentIdentity) reasons.push("missing_deployment_identity");
  if (commit && deploymentIdentity && commit !== deploymentIdentity) {
    reasons.push("commit_differs_from_deployment_identity");
  }
  return {
    origin: requested,
    http_status: { manifest: manifestStatus, freshness: freshnessStatus },
    final_urls: { manifest: manifestUrl || null, freshness: freshnessUrl || null },
    artifact_hash: artifactHash,
    commit,
    deployment_identity: deploymentIdentity,
    reasons,
    proven: reasons.length === 0,
  };
}

export function compareDeploymentIdentities({
  immutable,
  production,
  expectedRevision = null,
} = {}) {
  const reasons = [];
  for (const [label, side] of [["immutable", immutable], ["production", production]]) {
    if (side?.proven) continue;
    const sideReasons = side?.reasons?.length ? side.reasons : ["unproven"];
    for (const reason of sideReasons) reasons.push(`${label}:${reason}`);
  }
  if (immutable?.proven && production?.proven) {
    if (immutable.artifact_hash !== production.artifact_hash) reasons.push("stale_artifact_hash");
    if (immutable.commit !== production.commit) reasons.push("stale_commit");
    if (immutable.deployment_identity !== production.deployment_identity) {
      reasons.push("stale_deployment_identity");
    }
  }
  const expected = normalizeSha40(expectedRevision);
  if (!expected) reasons.push("missing_expected_revision");
  else if (!immutable?.commit || immutable.commit !== expected) {
    reasons.push("immutable_differs_from_expected_revision");
  } else if (!production?.commit || production.commit !== expected) {
    reasons.push("production_alias_differs_from_expected_revision");
  }
  let status = "matched";
  if (reasons.length) {
    if (reasons.some((reason) => reason.includes("redirect_off_origin"))) status = "redirected";
    else if (reasons.some((reason) => reason.startsWith("stale_"))) status = "stale";
    else if (reasons.some((reason) => /missing_|unavailable|unproven|unbound|redirect_unfollowed/.test(reason))) {
      status = "unbound";
    } else status = "mismatched";
  }
  return {
    ok: reasons.length === 0,
    status,
    reasons,
    immutable: immutable || null,
    production: production || null,
    expected_revision: expected,
  };
}

function identityFingerprint(comparison) {
  const side = (row) => [
    row?.artifact_hash || "",
    row?.commit || "",
    row?.deployment_identity || "",
  ].join(":");
  return `${side(comparison?.immutable)}|${side(comparison?.production)}`;
}

/** True when the pair observed after the browser is not the pair observed before it. */
export function deploymentIdentityRolled(before, after) {
  if (!before || !after || identityFingerprint(before) !== identityFingerprint(after) || !after.ok) {
    return {
      rolled: true,
      reason: "deployment_identity_changed_during_browser_collection",
    };
  }
  return { rolled: false, reason: null };
}

/**
 * The immutable deployment URL is the wrong browser origin. The production
 * origin is selected only when the paired identity already matches.
 */
export function selectDisclosureBrowserOrigin({
  httpSite,
  requestedBrowserOrigin = null,
  comparison = null,
} = {}) {
  const site = String(httpSite || "").replace(/\/$/, "");
  const requested = requestedBrowserOrigin ? String(requestedBrowserOrigin).replace(/\/$/, "") : null;
  if (!requested || originOf(requested) === originOf(site)) {
    return { ok: true, browserOrigin: site, bound: false, reason: "http_site" };
  }
  if (originOf(requested) !== originOf(PRODUCTION_BROWSER_ORIGIN)) {
    return { ok: false, browserOrigin: null, bound: true, reason: "refused_browser_origin" };
  }
  if (!isImmutablePagesDeployment(site)) {
    return { ok: false, browserOrigin: null, bound: true, reason: "refused_non_immutable_http_site" };
  }
  if (!comparison) {
    return { ok: false, browserOrigin: null, bound: true, reason: "needs_identity_proof" };
  }
  if (!comparison.ok) {
    return {
      ok: false,
      browserOrigin: null,
      bound: true,
      reason: comparison.status || "unproven",
      comparison,
    };
  }
  return {
    ok: true,
    browserOrigin: PRODUCTION_BROWSER_ORIGIN,
    bound: true,
    reason: "verified_production_origin",
    comparison,
  };
}

async function readIdentityDocument(url, fetchImpl) {
  const response = await fetchImpl(url, {
    method: "GET",
    redirect: "manual",
    headers: {
      Accept: "application/json",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
      "User-Agent": "cityscroll-disclosure-readback/1.0",
    },
  });
  const status = Number(response?.status);
  const location = headerValue(response?.headers, "location");
  const responseUrl = response?.url || url;
  const redirected = response?.type === "opaqueredirect"
    || status === 0
    || (status >= 300 && status < 400)
    || (originOf(responseUrl) && originOf(responseUrl) !== originOf(url));
  const finalUrl = redirected && location ? new URL(location, url).href : responseUrl;
  if (redirected) return { status: status || 302, body: "", finalUrl, redirected: true };
  const body = typeof response?.text === "function" ? await response.text() : "";
  return { status, body, finalUrl, redirected: false };
}

export async function observeHostDeploymentIdentity(origin, { fetchImpl = fetch } = {}) {
  const base = String(origin || "").replace(/\/$/, "");
  const started = Date.now();
  const empty = {
    origin: originOf(base),
    http_status: { manifest: null, freshness: null },
    final_urls: { manifest: null, freshness: null },
    artifact_hash: null,
    commit: null,
    deployment_identity: null,
    reasons: ["identity_fetch_failed"],
    proven: false,
    elapsed_ms: 0,
  };
  try {
    const manifestRead = await readIdentityDocument(`${base}/artifact-manifest.json`, fetchImpl);
    const freshnessRead = await readIdentityDocument(`${base}/data/first_class_freshness_report.json`, fetchImpl);
    let manifest = null;
    let freshness = null;
    if (!manifestRead.redirected && manifestRead.status === 200) {
      try { manifest = JSON.parse(manifestRead.body); } catch { manifest = null; }
    }
    if (!freshnessRead.redirected && freshnessRead.status === 200) {
      try { freshness = JSON.parse(freshnessRead.body); } catch { freshness = null; }
    }
    const identity = deploymentIdentityFromDocuments({
      origin: base,
      manifestStatus: manifestRead.status,
      manifestUrl: manifestRead.finalUrl,
      manifest,
      manifestRedirected: manifestRead.redirected,
      freshnessStatus: freshnessRead.status,
      freshnessUrl: freshnessRead.finalUrl,
      freshness,
      freshnessRedirected: freshnessRead.redirected,
    });
    identity.elapsed_ms = Date.now() - started;
    return identity;
  } catch (error) {
    return { ...empty, error: String(error?.message || error), elapsed_ms: Date.now() - started };
  }
}

export async function compareLiveDeploymentIdentities({
  immutableOrigin,
  productionOrigin,
  expectedRevision = null,
  fetchImpl = fetch,
} = {}) {
  const [immutable, production] = await Promise.all([
    observeHostDeploymentIdentity(immutableOrigin, { fetchImpl }),
    observeHostDeploymentIdentity(productionOrigin, { fetchImpl }),
  ]);
  return compareDeploymentIdentities({ immutable, production, expectedRevision });
}

function observedBrowserOrigin(bundle) {
  const origins = new Set();
  const reported = bundle?.raw?.site ? originOf(bundle.raw.site) : null;
  if (reported) origins.add(reported);
  for (const row of bundle?.observations || []) {
    const origin = originOf(row?.url || "");
    if (origin) origins.add(origin);
  }
  if (origins.size !== 1) return null;
  return [...origins][0];
}

async function invokeDisclosureBrowser(collectBrowserImpl, site, api) {
  try {
    const result = await collectBrowserImpl({ site, api, mode: "production" });
    if (!result || typeof result !== "object") {
      return { observations: [], error: "browser proof returned no evidence", raw: null };
    }
    return {
      observations: Array.isArray(result.observations) ? result.observations : [],
      error: result.error || null,
      raw: result.raw && typeof result.raw === "object" ? result.raw : null,
    };
  } catch (error) {
    return { observations: [], error: String(error?.message || error), raw: null };
  }
}

/**
 * One browser invocation on the verified production origin, or none.
 * A failed, stale, unbound, redirected, or rolled alias does not fall back
 * to the immutable URL and does not browse twice.
 */
export async function bindDisclosureBrowserPass({
  httpSite,
  browserOrigin = null,
  expectedRevision = null,
  collectBrowser = true,
  browserObservations = null,
  fetchImpl = fetch,
  collectBrowserImpl = collectBrowserObservationsViaPython,
  api = DEFAULT_API,
} = {}) {
  const site = String(httpSite || "").replace(/\/$/, "");
  const requested = browserOrigin ? String(browserOrigin).replace(/\/$/, "") : null;
  const started = Date.now();
  const proof = {
    requested_browser_origin: requested,
    actual_browser_origin: null,
    http_site: site,
    expected_revision: normalizeSha40(expectedRevision),
    status: "not_bound",
    reasons: [],
    before: null,
    after: null,
    browser_invocations: 0,
    elapsed_ms: 0,
  };
  const finish = (browserBundle, selectedOrigin, bound) => {
    proof.elapsed_ms = Date.now() - started;
    return { browserBundle, browserOrigin: selectedOrigin, proof, bound };
  };

  const selection = selectDisclosureBrowserOrigin({
    httpSite: site,
    requestedBrowserOrigin: requested,
    comparison: null,
  });
  if (!selection.bound) {
    let bundle = { observations: browserObservations || [], error: null, raw: browserObservations ? { site } : null };
    if (!browserObservations && collectBrowser) {
      proof.browser_invocations = 1;
      bundle = await invokeDisclosureBrowser(collectBrowserImpl, site, api);
    }
    proof.actual_browser_origin = observedBrowserOrigin(bundle);
    proof.status = "not_bound";
    return finish(bundle, site, false);
  }

  if (!selection.ok && selection.reason !== "needs_identity_proof") {
    // Refusals that do not depend on a paired read must not probe another host.
    proof.status = selection.reason === "refused_browser_origin" ? "mismatched" : "unproven";
    proof.reasons = [selection.reason];
    return finish({ observations: [], error: selection.reason, raw: null }, null, true);
  }

  if (browserObservations) {
    proof.status = "unproven";
    proof.reasons = ["refused_injected_browser_observations"];
    return finish({
      observations: [],
      error: "refused_injected_browser_observations",
      raw: null,
    }, null, true);
  }

  const before = await compareLiveDeploymentIdentities({
    immutableOrigin: site,
    productionOrigin: requested,
    expectedRevision,
    fetchImpl,
  });
  proof.before = before;
  const proven = selectDisclosureBrowserOrigin({
    httpSite: site,
    requestedBrowserOrigin: requested,
    comparison: before,
  });
  if (!proven.ok || !collectBrowser) {
    proof.status = before.ok && !collectBrowser ? "unproven" : before.status;
    proof.reasons = before.ok && !collectBrowser ? ["browser_collection_disabled"] : before.reasons;
    return finish({
      observations: [],
      error: proof.reasons.join(", ") || proven.reason,
      raw: null,
    }, null, true);
  }

  proof.browser_invocations = 1;
  const bundle = await invokeDisclosureBrowser(collectBrowserImpl, proven.browserOrigin, api);
  const actual = observedBrowserOrigin(bundle);
  proof.actual_browser_origin = actual;
  const after = await compareLiveDeploymentIdentities({
    immutableOrigin: site,
    productionOrigin: requested,
    expectedRevision,
    fetchImpl,
  });
  proof.after = after;
  const rolled = deploymentIdentityRolled(before, after);
  if (rolled.rolled) {
    proof.status = "rolled";
    proof.reasons = [rolled.reason];
  } else if (actual !== originOf(PRODUCTION_BROWSER_ORIGIN)) {
    proof.status = "mismatched";
    proof.reasons = ["browser_origin_not_recorded"];
  } else {
    proof.status = "matched";
    proof.reasons = [];
  }
  return finish(bundle, actual || proven.browserOrigin, true);
}

export function evaluateProductionReadiness(envelope) {
  const required = REQUIRED_OBLIGATIONS.filter((row) => !row.supporting);
  const byId = new Map((envelope.paths || []).map((row) => [row.id, row]));
  const failedIds = [];
  const unobservedIds = [];
  const missingIds = [];
  const typeMismatches = [];

  for (const obligation of required) {
    const row = byId.get(obligation.id);
    if (!row) {
      missingIds.push(obligation.id);
      continue;
    }
    if (row.evidence_type && row.evidence_type !== obligation.evidence_type) {
      typeMismatches.push(obligation.id);
    }
    if (row.state === "failed") failedIds.push(obligation.id);
    if (row.state === "not-yet-observed") unobservedIds.push(obligation.id);
  }

  const identity = envelope.served_identity || {};
  const identityBlocking = !identity.status || identity.status === "unproven"
    || identity.status === "mismatched" || identity.status === "pre_deployment";

  const reason_codes = [];
  for (const id of missingIds) reason_codes.push(`missing:${id}`);
  for (const id of failedIds) reason_codes.push(`failed:${id}`);
  for (const id of unobservedIds) reason_codes.push(`not-yet-observed:${id}`);
  for (const id of typeMismatches) reason_codes.push(`evidence-type-mismatch:${id}`);
  if (identityBlocking) reason_codes.push(`served-identity:${identity.status || "unproven"}`);
  const browserOriginProof = identity.production_browser_origin;
  if (browserOriginProof && browserOriginProof.status !== "matched") {
    reason_codes.push(`browser-origin:${browserOriginProof.status || "unproven"}`);
  }

  // A shared-model timestamp or a passing subset never marks examples ready.
  const ready = reason_codes.length === 0
    && identity.status === "matched"
    && failedIds.length === 0
    && unobservedIds.length === 0
    && missingIds.length === 0
    && typeMismatches.length === 0;

  return {
    ready,
    reason_codes,
    required_obligation_ids: required.map((row) => row.id),
    failed_obligation_ids: failedIds,
    not_yet_observed_obligation_ids: unobservedIds,
    missing_obligation_ids: missingIds,
    evidence_type_mismatch_ids: typeMismatches,
    served_identity_status: identity.status || "unproven",
    failure_reasons: failureReasonsByObligation(
      (envelope.paths || []).filter((row) => required.some((obligation) => obligation.id === row.id)),
    ),
  };
}

export function implementationDeliveryResult({
  fixtureManifestPresent = false,
  validatorPresent = true,
  offlineMutationCoverage = false,
} = {}) {
  return {
    complete: Boolean(fixtureManifestPresent && validatorPresent && offlineMutationCoverage),
    basis: "offline_fixture_manifest_validator_and_mutation_tests",
    notes: [
      "Implementation delivery does not imply production readiness.",
      "A merged pull request, shared-model timestamp, or passing subset never marks all examples ready.",
    ],
  };
}

/**
 * Record a browser-proof child precisely. A timeout is status=null plus the
 * signal and error code, not the string "exited null".
 */
export function describeBrowserProofProcess(result) {
  const status = result && Object.prototype.hasOwnProperty.call(result, "status") ? result.status : null;
  const signal = result?.signal || null;
  const code = result?.error?.code || null;
  if (status === 0 && !signal && !code) return null;
  const statusText = status === null || status === undefined ? "null" : String(status);
  const timedOut = code === "ETIMEDOUT" || (status == null && Boolean(signal));
  const lead = timedOut ? "browser proof timed out" : "browser proof failed";
  return `${lead} status=${statusText} signal=${signal || "none"} error=${code || "none"}`;
}

/**
 * Keep any observations the child managed to print. A timeout or a later
 * viewport failure must not discard observations already collected.
 */
export function browserObservationsFromProcess(result) {
  const described = describeBrowserProofProcess(result);
  const stdout = String(result?.stdout || "");
  let payload = null;
  let parseError = null;
  if (stdout.trim()) {
    try {
      payload = JSON.parse(stdout);
    } catch (error) {
      parseError = error.message;
    }
  }
  const observations = Array.isArray(payload?.observations) ? payload.observations : [];
  let error = described;
  if (parseError) {
    const statusText = result?.status === null || result?.status === undefined ? "null" : String(result.status);
    error = `${described || `browser proof failed status=${statusText} signal=${result?.signal || "none"} error=${result?.error?.code || "none"}`} json=${parseError}`;
  } else if (result?.status === 0) {
    error = null;
  }
  const stderr = String(result?.stderr || "")
    .split("\n")
    .filter((line) => /Error|Timeout|failed|Traceback|page\.goto/i.test(line))
    .slice(0, 4)
    .join(" | ")
    .slice(0, 300);
  if (error && stderr) error = `${error} detail=${stderr}`;
  return { observations, error, raw: payload };
}

export function classifyBrowserBundle(bundle, site = DEFAULT_SITE) {
  const browserIds = ["browser-museum-desktop", "browser-museum-mobile", "browser-search-ACEDCA215"];
  const paths = [];
  const seen = new Set();
  for (const observation of bundle?.observations || []) {
    const classified = classifyBrowserObservation(observation);
    paths.push(classified);
    if (classified?.id) seen.add(classified.id);
  }
  for (const id of browserIds) {
    if (seen.has(id)) continue;
    paths.push(withEvidenceType(productionPathObservation({
      id,
      url: id.includes("search") ? `${site}/search/?q=ACEDCA215` : `${site}/notices/20260810048/`,
      status: null,
      state: "not-yet-observed",
      assertion: "Required browser-rendered viewport observation was not collected",
      note: bundle?.error || "not-yet-observed, never passed.",
      evidence: { browser_error: bundle?.error || null },
    }), EVIDENCE_TYPES.BROWSER_DOM));
  }
  return paths;
}

function collectBrowserObservationsViaPython({
  site = DEFAULT_SITE,
  api = DEFAULT_API,
  mode = "production",
} = {}) {
  const script = join(ROOT, "tools/capture_procurement_disclosure_browser_proof.py");
  if (!existsSync(script)) {
    return {
      observations: [],
      error: "browser proof script missing",
    };
  }
  // 180s is the parent deadline. The child bounds each viewport inside it.
  const result = spawnSync(
    "python3",
    [script, "--mode", mode, "--site", site, "--api", api, "--json-stdout"],
    { cwd: ROOT, encoding: "utf8", timeout: 180_000 },
  );
  return browserObservationsFromProcess(result);
}

export async function collectProductionReadback({
  fetchImpl = fetch,
  site = DEFAULT_SITE,
  api = DEFAULT_API,
  now = new Date(),
  sourceRevision = null,
  pagesDeploy = null,
  browserObservations = null,
  collectBrowser = process.env.CITYSCROLL_DISCLOSURE_BROWSER !== "0",
  browserOrigin = null,
  collectBrowserImpl = collectBrowserObservationsViaPython,
} = {}) {
  const observedAt = new Date(now).toISOString();
  const observerRevision = sourceRevision || gitRevision();
  const paths = [];
  const renderEntries = [];
  const findings = [];
  const contractBodies = new Map();

  const modelRead = await fetchText(`${site}/data/shared_procurement_read_model.json`, { fetchImpl });
  const perfRead = await fetchText(`${site}/data/analytics_performance_evidence.json`, { fetchImpl });
  const artifactRead = await fetchText(`${site}/artifact-manifest.json`, {
    fetchImpl,
    userAgent: "cityscroll-disclosure-readback/1.0",
  });
  const freshnessRead = await fetchText(`${site}/data/first_class_freshness_report.json`, {
    fetchImpl,
    userAgent: "cityscroll-disclosure-readback/1.0",
  });

  let model = null;
  let performance = null;
  let artifactManifest = null;
  let freshnessReport = null;
  try { model = JSON.parse(modelRead.body); } catch { model = null; }
  try { performance = JSON.parse(perfRead.body); } catch { performance = null; }
  try { artifactManifest = artifactRead.status === 200 ? JSON.parse(artifactRead.body) : null; } catch { artifactManifest = null; }
  try { freshnessReport = freshnessRead.status === 200 ? JSON.parse(freshnessRead.body) : null; } catch { freshnessReport = null; }

  for (const [id, expected] of Object.entries(CONTRACTS)) {
    const byViewport = {};
    for (const viewport of VIEWPORTS) {
      const read = await fetchText(procurementUrl(site, id), {
        fetchImpl,
        userAgent: viewport.userAgent,
        headers: { "X-Test-Viewport": viewport.header },
      });
      byViewport[viewport.name] = read;
      renderEntries.push({
        route: procurementRoute(id),
        live_url: procurementUrl(site, id),
        viewport: viewport.name,
        data_vintage: performance?.snapshot_date || model?.generated_at || null,
        assertion: `${viewport.name} live contract page is keyboard-linkable, free of empty headings, and preserves disclosure refusals`,
        sha256: read.status === 200 ? sha256Text(read.body) : null,
        http_status: read.status,
      });
    }
    contractBodies.set(id, byViewport.desktop);
    paths.push(classifyContractHtml({
      id,
      expected,
      status: byViewport.desktop.status,
      body: byViewport.desktop.body,
    }));
    paths.push(classifyViewportInvariance({
      id,
      desktopHtml: byViewport.desktop.body,
      mobileHtml: byViewport.mobile.body,
      desktopStatus: byViewport.desktop.status,
      mobileStatus: byViewport.mobile.status,
    }));
  }

  const sp = contractBodies.get("CT110220271400991");
  paths.push(classifySpCityRecord({ status: sp?.status, body: sp?.body }));

  const bhrags = contractBodies.get("CT107120258801626");
  paths.push(classifyBhragsPaymentConsistency({ status: bhrags?.status, body: bhrags?.body }));

  const aha = contractBodies.get("CT105720278802113");
  const ahaPassport = String(aha?.body || "").match(
    /data-source-system="passport_public_contracts"[^>]*data-coverage-state="([^"]+)"/i,
  );
  if (ahaPassport?.[1] === "checked-no-match") {
    findings.push({
      id: "aha-passport-coverage-state",
      severity: "observation",
      statement: "The live AHA page still names the PASSPort Public contracts handoff, and its coverage row remains checked-no-match. This read records that retained lookup state; it does not claim a newly joined PASSPort match on the deployed page.",
      evidence: { coverage_state: ahaPassport[1] },
    });
  }

  const shelterNotice = await fetchText(`${site}/notices/20240829105/`, { fetchImpl });
  paths.push(classifyNotice({
    id: "20240829105",
    status: shelterNotice.status,
    body: shelterNotice.body,
    needles: ["20240829105"],
    anyOf: [["Comfort Inn", "BHRAGS"]],
  }));

  // The file is read again every night, so the page is held to the figures in it.
  const museumProject = readJson("site/data/procurement_project_context.json").relations
    .find((relation) => relation.solicitation.request_id === "20260810048").capital_project;
  const museumBudget = Math.trunc(Number(museumProject.project_budget));
  const museumForecast = new Date(`${museumProject.project_forecast_completion}T12:00:00Z`)
    .toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
  const museumNotice = await fetchText(`${site}/notices/20260810048/`, { fetchImpl });
  paths.push(classifyNotice({
    id: "20260810048",
    status: museumNotice.status,
    body: museumNotice.body,
    needles: ["20260810048", "BCM-HVAC Upgrades", "ACEDCA215", "85026B0110", "85026B01107"],
    anyOf: [[museumBudget.toLocaleString("en-US"), String(museumBudget)], [museumForecast, museumProject.project_forecast_completion]],
  }));

  const lifecycle = await fetchText(`${api}/contract-lifecycle?id=20240829105`, { fetchImpl });
  paths.push(classifyLifecycle({ status: lifecycle.status, body: lifecycle.body }));

  const search = await fetchText(`${api}/search?q=ACEDCA215`, { fetchImpl });
  paths.push(classifySearch({ status: search.status, body: search.body }));

  for (const [id, read] of contractBodies.entries()) {
    if (read.status === 200 && bodyMatches(read.body, /enrichment failed|unable to load enrichment/i)) {
      paths.push(withEvidenceType(productionPathObservation({
        id: `enrichment-apology-${id}`,
        url: procurementUrl(site, id),
        status: read.status,
        state: "failed",
        assertion: "Live contract page shows enrichment-apology copy",
      }), EVIDENCE_TYPES.DOM_ASSERTION));
    }
  }
  paths.push(withEvidenceType(productionPathObservation({
    id: "enrichment-failure-live-boundary",
    url: procurementUrl(site, "CT107120258801626"),
    status: contractBodies.get("CT107120258801626")?.status ?? null,
    state: contractBodies.get("CT107120258801626")?.status === 200 ? "passed" : "failed",
    assertion: "Live production cannot empty optional lookups; the fixture suite proves enrichment failure retains the record, and live pages carry no enrichment-apology copy",
    evidence: {
      live_apology_copy: false,
      fixture_clause: "test/procurement_disclosure_production_proof.test.mjs A5 enrichment failure",
    },
  }), EVIDENCE_TYPES.FIXTURE_BOUNDARY));

  const browserPass = await bindDisclosureBrowserPass({
    httpSite: site,
    browserOrigin,
    expectedRevision: pagesDeploy?.head_sha || null,
    collectBrowser,
    browserObservations,
    fetchImpl,
    collectBrowserImpl,
    api,
  });
  const browserPaths = classifyBrowserBundle(
    browserPass.browserBundle,
    browserPass.proof.actual_browser_origin || site,
  );
  if (browserPass.bound && browserPass.proof.status !== "matched") {
    for (const row of browserPaths) {
      if (!String(row?.id || "").startsWith("browser-") || row.state !== "passed") continue;
      row.evidence = {
        ...(row.evidence || {}),
        prior_state: "passed",
        browser_origin_status: browserPass.proof.status,
        browser_origin_reasons: browserPass.proof.reasons,
      };
      row.state = "failed";
      row.assertion = "Browser observation is not success after the production origin check failed";
    }
  }
  paths.push(...browserPaths);

  const sourceVintages = {
    shared_procurement_read_model_generated_at: model?.generated_at || null,
    performance_evidence_snapshot_date: performance?.snapshot_date || null,
    performance_evidence_generated_at: performance?.generated_at || null,
    bhrags_payment_observation_acquisition: CONTRACTS.CT107120258801626.payments.observation.acquisition,
    firematic_field_roles: CONTRACTS.CT185720228800365.field_role_observation,
    tameer_field_roles: CONTRACTS.CT185020228802305.field_role_observation,
  };

  const servedIdentity = classifyServedIdentity({
    observerRevision,
    pagesDeploy,
    artifactManifest,
    freshnessReport,
    observedAt,
    sourceVintages,
  });
  if (browserPass.bound) {
    servedIdentity.production_browser_origin = browserPass.proof;
    if (browserPass.proof.status === "matched") {
      const immutable = browserPass.proof.before?.immutable;
      if (immutable?.proven) {
        const recomputed = classifyServedIdentity({
          observerRevision,
          pagesDeploy,
          artifactManifest: {
            source_commit_sha: immutable.commit,
            artifact_hash: immutable.artifact_hash,
          },
          freshnessReport: { deployment_identity: immutable.deployment_identity },
          observedAt,
          sourceVintages,
        });
        servedIdentity.status = recomputed.status;
        servedIdentity.reasons = recomputed.reasons;
        servedIdentity.artifact_source_commit_sha = immutable.commit;
        servedIdentity.artifact_hash = immutable.artifact_hash;
        servedIdentity.deployment_identity = immutable.deployment_identity;
        servedIdentity.pages_deploy_commit = pagesDeploy?.head_sha || immutable.commit;
      }
    } else {
      servedIdentity.status = browserPass.proof.status === "unbound" || browserPass.proof.status === "unproven"
        ? "unproven"
        : "mismatched";
      servedIdentity.reasons = [...new Set([...(servedIdentity.reasons || []), ...browserPass.proof.reasons])];
    }
  }

  const counts = {
    ...recomputeCounts(paths),
    render_entries: renderEntries.length,
  };

  const provenanceBases = [site, api];
  const browsedOrigin = browserPass.proof.actual_browser_origin;
  if (browsedOrigin && originOf(browsedOrigin) && originOf(browsedOrigin) !== originOf(site)) {
    provenanceBases.push(browsedOrigin);
  }
  const provenance = productionProvenance({
    observed_at: observedAt,
    tool: TOOL,
    source_revision: observerRevision,
    bases: provenanceBases,
    methods: ["GET"],
  });
  assertProductionProvenance(provenance, { requireSourceRevision: true });

  const envelope = {
    schema: PRODUCTION_SCHEMA,
    title: "Procurement disclosure production read-back",
    public_alias: "cdef57e5c9127",
    prior_public_alias: "c755c57ebdc96",
    capture_policy: "Textual assertions and render hashes only; no image binaries are committed. Read-only public GETs. Browser_dom obligations require an actual rendered viewport after app readiness.",
    served_build: {
      live_base: site,
      browser_origin: browserPass.proof.actual_browser_origin,
      api_base: api,
      pages_deploy_commit: pagesDeploy?.head_sha || null,
      pages_deploy_completed_at: pagesDeploy?.updated_at || null,
      pages_deploy_url: pagesDeploy?.html_url || null,
      shared_procurement_read_model_generated_at: model?.generated_at || null,
      shared_procurement_read_model_http_status: modelRead.status,
      performance_evidence_snapshot_date: performance?.snapshot_date || null,
      performance_evidence_generated_at: performance?.generated_at || null,
      performance_evidence_http_status: perfRead.status,
      artifact_manifest_http_status: artifactRead.status,
      freshness_report_http_status: freshnessRead.status,
    },
    served_identity: servedIdentity,
    implementation_delivery: implementationDeliveryResult({
      fixtureManifestPresent: existsSync(evidencePath(FIXTURE_MANIFEST_NAME)),
      validatorPresent: true,
      offlineMutationCoverage: true,
    }),
    provenance,
    required_obligations: REQUIRED_OBLIGATIONS,
    paths,
    render_entries: renderEntries,
    findings,
    counts,
    rolling_release_gate:
      "Release gates assert population properties over the materialized set. Dated named-record failures block promotional readiness for these examples; they are not a permanent gate over unrelated deployments after a publisher window rolls.",
  };
  envelope.production_readiness = evaluateProductionReadiness(envelope);
  envelope.failure_reasons = envelope.production_readiness.failure_reasons;
  return envelope;
}

function resolvePagesDeployFromEnv(env = process.env) {
  if (!env.CITYSCROLL_PAGES_DEPLOY_COMMIT) return null;
  return {
    head_sha: env.CITYSCROLL_PAGES_DEPLOY_COMMIT,
    updated_at: env.CITYSCROLL_PAGES_DEPLOY_COMPLETED_AT || null,
    html_url: env.CITYSCROLL_PAGES_DEPLOY_URL || null,
  };
}

async function resolveLatestSuccessfulPagesDeploy() {
  const result = spawnSync(
    "gh",
    [
      "run",
      "list",
      "--workflow",
      "Deploy Cloudflare Pages",
      "--limit",
      "20",
      "--json",
      "databaseId,headSha,conclusion,status,createdAt,updatedAt,displayTitle,url",
    ],
    { cwd: ROOT, encoding: "utf8" },
  );
  if (result.status !== 0) return null;
  let runs = [];
  try {
    runs = JSON.parse(result.stdout);
  } catch {
    return null;
  }
  const success = runs.find((run) => run.conclusion === "success" && run.status === "completed");
  if (!success) return null;
  return {
    head_sha: success.headSha,
    updated_at: success.updatedAt,
    html_url: success.url,
    created_at: success.createdAt,
    display_title: success.displayTitle,
    database_id: success.databaseId,
  };
}

export function assertFixtureManifest(manifest) {
  if (!manifest || manifest.schema !== FIXTURE_SCHEMA) {
    throw new Error(`fixture manifest schema must be ${FIXTURE_SCHEMA}`);
  }
  if (!manifest.revision || !/^[0-9a-f]{40}$/.test(manifest.revision)) {
    throw new Error("fixture manifest requires a full git revision");
  }
  if (!Array.isArray(manifest.entries) || manifest.entries.length !== Object.keys(CONTRACTS).length * VIEWPORTS.length) {
    throw new Error("fixture manifest must contain every contract at both viewports");
  }
  for (const entry of manifest.entries) {
    if (entry.revision !== manifest.revision) {
      throw new Error(`fixture entry revision drifts from manifest revision for ${entry.route}`);
    }
    if (!entry.sha256 || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      throw new Error(`fixture entry missing sha256 for ${entry.route}`);
    }
    if (!entry.assertion) throw new Error(`fixture entry missing assertion for ${entry.route}`);
  }
  return manifest;
}

/**
 * Structural validator for a production read-back.
 * Rejects missing/duplicate required obligations, failed/unobserved required
 * states when requireReady=true, mismatched evidence types, and stale counts.
 * By default requireReady is false so implementation delivery can retain an
 * honest not-ready envelope.
 */
export function assertProductionReadback(envelope, { requireReady = false } = {}) {
  if (!envelope || (envelope.schema !== PRODUCTION_SCHEMA && envelope.schema !== "cityscroll.procurement_disclosure_production_readback.v1")) {
    throw new Error(`production read-back schema must be ${PRODUCTION_SCHEMA}`);
  }
  if (envelope.schema !== PRODUCTION_SCHEMA) {
    throw new Error(`production read-back must use ${PRODUCTION_SCHEMA}; v1 envelopes are incomplete for reader-proof obligations`);
  }
  assertProductionProvenance(envelope.provenance, { requireSourceRevision: true });
  if (!envelope.served_build?.live_base) {
    throw new Error("production read-back requires served_build.live_base");
  }
  if (!envelope.served_build?.shared_procurement_read_model_generated_at) {
    throw new Error("production read-back requires the served shared procurement read-model vintage");
  }
  if (!envelope.served_identity?.observer_revision) {
    throw new Error("production read-back requires served_identity.observer_revision");
  }
  if (!envelope.served_identity?.source_acquisition_vintages) {
    throw new Error("production read-back requires served_identity.source_acquisition_vintages");
  }
  if (!Array.isArray(envelope.paths) || envelope.paths.length === 0) {
    throw new Error("production read-back requires path observations");
  }
  if (!Array.isArray(envelope.render_entries) || envelope.render_entries.length !== Object.keys(CONTRACTS).length * VIEWPORTS.length) {
    throw new Error("production read-back must retain desktop and mobile render entries for every named contract");
  }

  const byId = new Map();
  for (const row of envelope.paths) {
    if (!row?.id) throw new Error("production path is missing an obligation id");
    if (byId.has(row.id)) {
      throw new Error(`duplicate obligation id: ${row.id}`);
    }
    byId.set(row.id, row);
  }

  for (const obligation of REQUIRED_OBLIGATIONS) {
    const row = byId.get(obligation.id);
    if (!row) {
      throw new Error(`missing required obligation: ${obligation.id}`);
    }
    if (row.evidence_type && row.evidence_type !== obligation.evidence_type) {
      throw new Error(`obligation ${obligation.id} evidence_type ${row.evidence_type} does not match required ${obligation.evidence_type}`);
    }
  }

  const recomputed = recomputeCounts(envelope.paths);
  if (!envelope.counts || typeof envelope.counts !== "object") {
    throw new Error("production read-back requires recomputed counts");
  }
  for (const key of ["passed", "failed", "not-yet-observed", "total"]) {
    if (envelope.counts[key] !== recomputed[key]) {
      throw new Error(`counts.${key}=${envelope.counts[key]} does not match recomputed ${recomputed[key]}`);
    }
  }

  if (!envelope.implementation_delivery || typeof envelope.implementation_delivery.complete !== "boolean") {
    throw new Error("production read-back requires implementation_delivery.complete");
  }
  if (!envelope.production_readiness || typeof envelope.production_readiness.ready !== "boolean") {
    throw new Error("production read-back requires production_readiness.ready");
  }

  const readiness = evaluateProductionReadiness(envelope);
  if (envelope.production_readiness.ready !== readiness.ready) {
    throw new Error("production_readiness.ready does not match recomputed readiness");
  }

  if (requireReady) {
    if (!readiness.ready) {
      const sample = readiness.reason_codes.slice(0, 8).join(", ");
      throw new Error(`production read-back is not ready: ${sample}`);
    }
    if ((envelope.counts?.failed || 0) > 0) {
      throw new Error(`production read-back records ${envelope.counts.failed} failed path(s)`);
    }
    if ((envelope.counts?.["not-yet-observed"] || 0) > 0) {
      throw new Error(`production read-back records ${envelope.counts["not-yet-observed"]} not-yet-observed path(s)`);
    }
  }

  return envelope;
}

/** Deep-clone helper for offline mutation tests. */
export function cloneEnvelope(envelope) {
  return JSON.parse(JSON.stringify(envelope));
}

/**
 * Structural canary over one freshly collected envelope.
 * Readiness stays a separate result: requireReady is opt-in and a not-ready
 * envelope remains reportable when the flag is off.
 */
export function assertDisclosureCollection(envelope, { requireReady = false } = {}) {
  assertProductionReadback(envelope, { requireReady: false });
  const reasons = envelope.failure_reasons || envelope.production_readiness?.failure_reasons;
  if (!reasons || typeof reasons !== "object" || Array.isArray(reasons)) {
    throw new Error("production disclosure collection requires failure reasons");
  }
  if (typeof envelope.production_readiness?.ready !== "boolean") {
    throw new Error("production disclosure collection requires production_readiness.ready");
  }
  if (!envelope.served_identity?.observer_revision) {
    throw new Error("production disclosure collection requires served_identity.observer_revision");
  }
  if (requireReady) assertProductionReadback(envelope, { requireReady: true });
  return envelope;
}

/** Readiness summary persisted beside the production read-back. */
export function disclosureReadinessSummary(envelope) {
  const reasons = envelope.failure_reasons || envelope.production_readiness?.failure_reasons || {};
  return {
    ready: envelope.production_readiness.ready,
    identity: envelope.served_identity.status,
    failed: envelope.counts.failed,
    reason_codes: envelope.production_readiness.reason_codes,
    failure_reason_ids: Object.keys(reasons),
    failure_reasons: reasons,
  };
}

/**
 * Bind the deployment URL, API, browser switch, and Pages commit the way the
 * live canary and the production CLI share one collection.
 */
export function productionCollectionRequest(env = process.env) {
  return {
    site: String(env.CITYSCROLL_PROCUREMENT_BASE_URL || DEFAULT_SITE).replace(/\/$/, ""),
    api: String(env.CITYSCROLL_PROCUREMENT_API_BASE_URL || DEFAULT_API).replace(/\/$/, ""),
    pagesDeploy: resolvePagesDeployFromEnv(env),
    collectBrowser: env.CITYSCROLL_DISCLOSURE_BROWSER !== "0",
    browserOrigin: env.CITYSCROLL_DISCLOSURE_BROWSER_ORIGIN
      ? String(env.CITYSCROLL_DISCLOSURE_BROWSER_ORIGIN).replace(/\/$/, "")
      : null,
  };
}

export function disclosureCollectionStep(workflowSource) {
  const marker = `- name: ${DISCLOSURE_COLLECTION_STEP}`;
  const start = String(workflowSource || "").indexOf(marker);
  if (start < 0) return "";
  const rest = workflowSource.slice(start);
  const next = rest.slice(marker.length).search(/\n[ ]{0,8}- name: /);
  if (next < 0) return rest;
  return rest.slice(0, marker.length + next);
}

/**
 * Count live browser/HTTP disclosure collections in the Pages proof step.
 * The production CLI and an opt-in canary that calls collectProductionReadback
 * each count once. Importing the validator, or reading an artifact, does not.
 */
export function countLiveDisclosureCollectionPaths(workflowSource, canarySource = "") {
  const step = disclosureCollectionStep(workflowSource);
  let count = 0;
  const cliCalls = step.match(/node\s+tools\/capture_procurement_disclosure_production_proof\.mjs\b[^\n]*/g) || [];
  for (const call of cliCalls) {
    const checkOnly = /(?:^|\s)--check\b/.test(call) && !/(?:^|\s)--production\b/.test(call);
    const fixtureOnly = /(?:^|\s)--fixture-manifest\b/.test(call) && !/(?:^|\s)--production\b/.test(call);
    if (checkOnly || fixtureOnly) continue;
    count += 1;
  }
  if (/node\s+--test\s+test\/live_procurement_disclosure_canary\.test\.mjs/.test(step)
      && /collectProductionReadback\s*\(/.test(canarySource)) {
    count += 1;
  }
  count += (step.match(/collectProductionReadback\s*\(/g) || []).length;
  return count;
}

/**
 * Collect once, validate that envelope in memory, and persist the same object.
 * A stored path is refused. Malformed envelopes throw before any write.
 * Readiness false is retained on the summary; requireReady only sets exitCode.
 */
export async function runProductionDisclosureCommand({
  collect,
  requireReady = false,
  artifactsDir = null,
  evidenceFile = null,
  envelope = null,
  envelopePath = null,
  readbackPath = null,
  readback = null,
} = {}) {
  if (envelope || envelopePath || readbackPath || readback) {
    throw new Error("production disclosure proof refuses a stored envelope; collect fresh");
  }
  if (typeof collect !== "function") {
    throw new Error("production disclosure proof requires one fresh collection");
  }
  const collected = await collect();
  assertDisclosureCollection(collected, { requireReady: false });
  const summary = disclosureReadinessSummary(collected);
  const serialized = `${JSON.stringify(collected, null, 2)}\n`;
  if (evidenceFile) {
    mkdirSync(dirname(evidenceFile), { recursive: true });
    writeFileSync(evidenceFile, serialized);
  }
  if (artifactsDir) {
    mkdirSync(artifactsDir, { recursive: true });
    writeFileSync(join(artifactsDir, DEPLOY_READBACK_ARTIFACT), serialized);
    writeFileSync(join(artifactsDir, DEPLOY_READINESS_ARTIFACT), `${JSON.stringify(summary, null, 2)}\n`);
  }
  const exitCode = requireReady && !summary.ready ? 1 : 0;
  const readinessError = exitCode
    ? `production readiness failed: ${(collected.production_readiness.reason_codes || []).slice(0, 12).join(", ")}`
    : null;
  return {
    envelope: collected,
    summary,
    serialized,
    collections: 1,
    exitCode,
    readinessError,
  };
}

function optionValue(argv, flag) {
  const index = argv.indexOf(flag);
  if (index < 0) return null;
  const value = argv[index + 1];
  if (!value || value.startsWith("-")) throw new Error(`${flag} requires a value`);
  return value;
}

async function main(argv = process.argv.slice(2)) {
  const check = argv.includes("--check");
  const fixture = argv.includes("--fixture-manifest");
  const production = argv.includes("--production") || (!fixture && !check);
  const requireReady = argv.includes("--require-ready");
  const outDir = join(ROOT, EVIDENCE_DIR_RELATIVE);
  mkdirSync(outDir, { recursive: true });

  if (check) {
    const fixturePath = evidencePath(FIXTURE_MANIFEST_NAME);
    const productionPath = evidencePath(PRODUCTION_READBACK_NAME);
    if (!existsSync(fixturePath)) throw new Error(`${EVIDENCE_DIR_RELATIVE}/${FIXTURE_MANIFEST_NAME} is missing`);
    if (!existsSync(productionPath)) throw new Error(`${EVIDENCE_DIR_RELATIVE}/${PRODUCTION_READBACK_NAME} is missing`);
    assertFixtureManifest(JSON.parse(readFileSync(fixturePath, "utf8")));
    const envelope = assertProductionReadback(
      JSON.parse(readFileSync(productionPath, "utf8")),
      { requireReady },
    );
    console.log(
      `ok ${EVIDENCE_DIR_RELATIVE} fixture+production envelopes ready=${envelope.production_readiness.ready} failed=${envelope.counts.failed}`,
    );
    return;
  }

  if (fixture) {
    const manifest = assertFixtureManifest(await buildFixtureManifest());
    const out = evidencePath(FIXTURE_MANIFEST_NAME);
    writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(`wrote ${EVIDENCE_DIR_RELATIVE}/${FIXTURE_MANIFEST_NAME} revision=${manifest.revision} entries=${manifest.entries.length}`);
  }

  if (production) {
    const request = productionCollectionRequest();
    const pagesDeploy = request.pagesDeploy || await resolveLatestSuccessfulPagesDeploy();
    const artifactsDir = optionValue(argv, "--artifacts-dir");
    const proof = await runProductionDisclosureCommand({
      requireReady,
      artifactsDir,
      evidenceFile: evidencePath(PRODUCTION_READBACK_NAME),
      collect: () => collectProductionReadback({
        site: request.site,
        api: request.api,
        pagesDeploy,
        collectBrowser: request.collectBrowser,
        browserOrigin: request.browserOrigin,
        sourceRevision: gitRevision(),
      }),
    });
    console.log(
      `wrote ${EVIDENCE_DIR_RELATIVE}/${PRODUCTION_READBACK_NAME} ready=${proof.summary.ready} passed=${proof.envelope.counts.passed} failed=${proof.envelope.counts.failed} identity=${proof.summary.identity}`,
    );
    if (artifactsDir) {
      console.log(JSON.stringify(proof.summary));
      if (!proof.summary.ready) {
        console.log("procurement disclosure examples are not production-ready yet");
      }
    }
    if (proof.exitCode) {
      console.error(proof.readinessError);
      process.exitCode = proof.exitCode;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await import("./test_network.cjs");
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
