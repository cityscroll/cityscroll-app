#!/usr/bin/env node

/**
 * Derive what this repository configures the product to collect, and what it
 * configures the product to publish, then check the owned reference document and
 * the architecture summaries against those facts.
 *
 * Every fact here is read from committed code: the absence of any third-party
 * browser session-analytics loader, the static documents, and the exported
 * constants of the analytics, receipt, account-history and public-projection
 * contracts. Nothing is read from prose, and nothing is inferred about a
 * provider account.
 *
 * Usage:
 *   node tools/collection_boundary_facts.mjs          # print the derived facts
 *   node tools/collection_boundary_facts.mjs --check  # also verify the documents
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ANALYTICS_RETENTION_DAYS } from "../worker/src/lib/analytics.mjs";
import { SEARCH_ACTIVITY_RETENTION_DAYS } from "../capabilities/search_activity.mjs";
import {
  SEARCH_HISTORY_MAX_ENTRIES,
  SEARCH_HISTORY_RETENTION_DAYS,
} from "../capabilities/search_history.mjs";
import { SEARCH_USAGE_WINDOW_DAYS } from "../worker/src/lib/search_usage.mjs";
import {
  PUBLIC_SEARCH_USAGE_METRICS,
  PUBLIC_SEARCH_USAGE_SCHEMA,
} from "../worker/src/lib/public_search_usage.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const CLARITY_LOADER = "site/clarity.js";
export const SITE_DOCUMENT_DIR = "site";
export const SEARCH_DOCUMENT = "site/search/index.html";
export const BOUNDARY_REFERENCE = "docs/collection-and-publication-boundary.md";
export const EVENT_TAXONOMY = "docs/analytics-event-taxonomy.md";

/** Documents that must route their collection summary to the owned reference. */
export const ROUTED_SUMMARIES = ["ARCHITECTURE.md", "docs/architecture.md"];

/**
 * Absolute statements this reconciliation retired because committed code
 * contradicts them. A document that reintroduces one fails the check, so the
 * correction cannot be undone by an edit that never reads the code.
 */
export const RETIRED_CLAIMS = Object.freeze([
  { pattern: /never reads or returns product-use telemetry/i, why: "public /stats publishes two period-bounded search counts" },
  { pattern: /no product-use telemetry is published/i, why: "public /stats publishes two period-bounded search counts" },
]);

/** Every checked document, so a retired claim cannot survive in one of them. */
export const CHECKED_DOCUMENTS = Object.freeze([...ROUTED_SUMMARIES, BOUNDARY_REFERENCE, EVENT_TAXONOMY]);

function readText(rootDir, path) {
  return readFileSync(resolve(rootDir, path), "utf8");
}

function firstCapture(text, pattern, label) {
  const match = text.match(pattern);
  if (!match) throw new Error(`${CLARITY_LOADER} no longer declares ${label}`);
  return match[1];
}

/**
 * Inspect whether the former Microsoft Clarity loader is present.
 * After uninstalling Clarity, site/clarity.js is absent and configured is false.
 */
export function readClarityLoader(rootDir = ROOT) {
  const fullPath = resolve(rootDir, CLARITY_LOADER);
  if (!existsSync(fullPath)) {
    return {
      path: CLARITY_LOADER,
      present: false,
      configured: false,
      tag_origin: null,
      skip_signals: [],
      mask_selector: null,
      mask_attribute: null,
      named_masked_fields: [],
      load_outcome_observed: false,
    };
  }
  const text = readFileSync(fullPath, "utf8");
  const projectId = firstCapture(text, /const CONFIGURED_PROJECT_ID = "([^"]*)";/, "CONFIGURED_PROJECT_ID");
  const tagOrigin = firstCapture(text, /const TAG_ORIGIN = "([^"]+)";/, "TAG_ORIGIN");
  const maskSelector = firstCapture(text, /querySelectorAll\("([^"]+)"\)/, "the masking selector");
  const maskAttribute = firstCapture(text, /setAttribute\("(data-[a-z-]+)", "true"\)/, "the masking attribute");
  const namedFieldMatch = text.match(/for \(const id of \[([^\]]+)\]\)/);
  const namedFields = namedFieldMatch
    ? namedFieldMatch[1].split(",").map((part) => part.trim().replace(/^"|"$/g, "")).filter(Boolean)
    : [];

  const skipSignals = [
    { property: "navigator.doNotTrack", present: /nav\.doNotTrack/.test(text) },
    { property: "navigator.msDoNotTrack", present: /nav\.msDoNotTrack/.test(text) },
    { property: "navigator.globalPrivacyControl", present: /nav\.globalPrivacyControl/.test(text) },
  ].filter((signal) => signal.present).map((signal) => signal.property);

  return {
    path: CLARITY_LOADER,
    present: true,
    configured: projectId.length > 0,
    tag_origin: tagOrigin,
    skip_signals: skipSignals,
    mask_selector: maskSelector,
    mask_attribute: maskAttribute,
    named_masked_fields: namedFields,
    load_outcome_observed: false,
  };
}

/** The top-level site documents, which are the pages a reader lands on directly. */
export function topLevelSiteDocuments(rootDir = ROOT) {
  return readdirSync(resolve(rootDir, SITE_DOCUMENT_DIR))
    .filter((name) => name.endsWith(".html"))
    .map((name) => `${SITE_DOCUMENT_DIR}/${name}`)
    .sort();
}

/** Which committed documents include the loader, read from their own markup. */
export function documentsLoadingClarity(rootDir = ROOT) {
  const candidates = [...topLevelSiteDocuments(rootDir), SEARCH_DOCUMENT];
  return candidates.filter((path) => /clarity\.js|clarity\.ms/i.test(readText(rootDir, path)));
}

export function buildCollectionBoundaryFacts(rootDir = ROOT) {
  const loader = readClarityLoader(rootDir);
  const topLevel = topLevelSiteDocuments(rootDir);
  const loading = documentsLoadingClarity(rootDir);

  return {
    third_party_loader: {
      ...loader,
      top_level_documents: topLevel,
      documents_loading: loading,
      loads_on_every_top_level_document: topLevel.length > 0 && topLevel.every((path) => loading.includes(path)),
    },
    first_party_analytics: {
      dataset_contract: EVENT_TAXONOMY,
      retention_days: ANALYTICS_RETENTION_DAYS,
      owner: "worker/src/lib/analytics.mjs",
    },
    search_execution_receipts: {
      contract: "capabilities/search_activity.mjs",
      retention_days: SEARCH_ACTIVITY_RETENTION_DAYS,
      read_route: "/admin/search-activity",
    },
    account_search_history: {
      contract: "capabilities/search_history.mjs",
      retention_days: SEARCH_HISTORY_RETENTION_DAYS,
      max_entries: SEARCH_HISTORY_MAX_ENTRIES,
      read_route: "/search-history",
    },
    public_search_usage: {
      schema: PUBLIC_SEARCH_USAGE_SCHEMA,
      serializer: "worker/src/lib/public_search_usage.mjs",
      metric_ids: PUBLIC_SEARCH_USAGE_METRICS.map((metric) => metric.metric_id),
      period_ids: SEARCH_USAGE_WINDOW_DAYS.map((days) => `last${days}d`),
      route: "worker/src/stats.mjs",
    },
  };
}

/**
 * Facts a committed file cannot establish. With third-party session analytics
 * removed from the repository, no third-party provider dashboard settings apply.
 */
export const EVIDENCE_BOUNDARIES = Object.freeze([]);

export function verifyCollectionBoundaryDocumentation(rootDir = ROOT) {
  const facts = buildCollectionBoundaryFacts(rootDir);
  const findings = [];
  const reference = readText(rootDir, BOUNDARY_REFERENCE);
  const requires = (condition, message) => { if (!condition) findings.push(message); };

  const loader = facts.third_party_loader;
  requires(!loader.present, `${CLARITY_LOADER} is still present; remove it or restore third-party disclosure`);
  requires(!loader.configured, `${CLARITY_LOADER} is still configured`);
  requires(loader.documents_loading.length === 0, `documents still reference clarity loader: ${loader.documents_loading.join(", ")}`);
  requires(
    /no third-party\s+session-analytics loader/i.test(reference),
    `${BOUNDARY_REFERENCE} must state that no third-party session-analytics loader is shipped`,
  );

  for (const [family, retention] of [
    ["first-party aggregate analytics", facts.first_party_analytics.retention_days],
    ["search-execution receipts", facts.search_execution_receipts.retention_days],
    ["account search history", facts.account_search_history.retention_days],
  ]) {
    requires(reference.includes(`${retention} days`), `${BOUNDARY_REFERENCE} does not state the ${retention}-day retention configured for ${family}`);
  }

  const published = facts.public_search_usage;
  requires(reference.includes(published.schema), `${BOUNDARY_REFERENCE} does not name the published schema ${published.schema}`);
  for (const metricId of published.metric_ids) {
    requires(reference.includes(metricId), `${BOUNDARY_REFERENCE} does not name the published metric ${metricId}`);
  }
  for (const periodId of published.period_ids) {
    requires(reference.includes(periodId), `${BOUNDARY_REFERENCE} does not name the published period ${periodId}`);
  }
  requires(published.metric_ids.length === 2, `worker/src/lib/public_search_usage.mjs publishes ${published.metric_ids.length} metrics; the reference describes exactly two`);

  const referenceLink = BOUNDARY_REFERENCE.split("/").pop();
  for (const path of ROUTED_SUMMARIES) {
    if (!readText(rootDir, path).includes(referenceLink)) {
      findings.push(`${path} does not route its collection and publication summary to ${BOUNDARY_REFERENCE}`);
    }
  }

  for (const path of CHECKED_DOCUMENTS) {
    const text = readText(rootDir, path);
    for (const claim of RETIRED_CLAIMS) {
      if (claim.pattern.test(text)) {
        findings.push(`${path} reasserts a retired claim (${claim.pattern.source}): ${claim.why}`);
      }
    }
  }

  return {
    schema: "cityscroll.collection-boundary-reconciliation.v1",
    status: findings.length ? "FAIL" : "PASS",
    findings,
    facts,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const check = process.argv.includes("--check");
  const report = check
    ? verifyCollectionBoundaryDocumentation()
    : { schema: "cityscroll.collection-boundary-facts.v1", facts: buildCollectionBoundaryFacts() };
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  if (check && report.status !== "PASS") process.exitCode = 1;
}
