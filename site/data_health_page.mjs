// Public Data health page: materialize-first projection of GET /source-health.
// Renders only the committed public artifact. Does not evaluate clocks, query
// internals, or invent healthy/zero values for missing observations.
// The page lists every source CityScroll serves or copies. Observation reason
// codes such as acquisition-status-unknown are builder blindness, not an omit
// test. Disabled unused sources with no dated clocks stay in
// source_contracts.json and the public artifact; they are omitted here.
// A served source is never dropped, even when some clocks are still UNKNOWN.

import {
  PUBLIC_SOURCE_HEALTH_SCHEMA,
  validatePublicSourceHealthProjection,
} from "./source_health_public_projection.mjs";
import {
  detectNodePageCruft,
  renderCivicDocumentAssets,
  renderCivicDocumentMast,
} from "./civic_document_chrome.mjs";
import { renderAskWithAiLink } from "./ai_discovery.mjs";

export const DATA_HEALTH_PATH = "/data-health/";
export const DATA_HEALTH_TITLE = "Data health";
export const BARE_RECORD_SCORECARD_SCHEMA = "cityscroll.bare_record_scorecard.v1";
export const BARE_RECORD_SCORECARD_FAMILIES = Object.freeze([
  ["browse", "Browse"],
  ["parcels", "Parcels"],
  ["vendors", "Vendors"],
  ["community_boards", "Community boards"],
  ["mandate_backlinks", "Agency mandates"],
  ["mandate_worthiness", "Mandate records"],
  ["rules_rulemaking_stitch", "Rules"],
  ["council_land_matters", "Council land matters"],
  ["ontology", "Record types"],
]);
export const BARE_RECORD_SCORECARD_METRICS = Object.freeze([
  ["total_pages", "Pages"],
  ["single_section_rate", "Single-section share"],
  ["zero_cross_domain_rate", "No cross-domain link"],
  ["median_typed_outbound_edges", "Median typed outbound links"],
  ["legacy_hash_link_count", "Legacy hash links"],
  ["browse_dead_pill_count", "Browse links with no destination"],
]);

const FIRST_CLASS_REPORT_SCHEMA = "cityscroll.first_class_freshness_report.v1";
const FIRST_CLASS_STATUS_LABELS = Object.freeze({
  fresh: "Current",
  fresh_empty: "Current · no records published",
  degraded: "Using a recent verified copy",
  stale: "Out of date",
  unavailable: "Not available",
});
// A dataset with no verified copy gets this resident sentence. The registry's
// own sentence for that state tells a page how to behave, so it is not shown.
const FIRST_CLASS_NO_VERIFIED_COPY_NOTE = "CityScroll has no verified copy of this dataset to show right now. Records may still exist at the publisher.";

const CLOCKS = Object.freeze([
  {
    id: "publisher_updated",
    label: "Publisher updated",
    basisLabels: { publisher_record: "from the publisher's record" },
  },
  {
    id: "cityscroll_checked_acquired",
    label: "CityScroll last checked",
    basisLabels: {
      cityscroll_check: "from CityScroll's last check",
      cityscroll_acquisition: "from CityScroll's last successful copy",
      cityscroll_observation: "from CityScroll's last check",
    },
  },
  {
    id: "cityscroll_serving",
    label: "CityScroll serving copy",
    basisLabels: {
      cityscroll_materialization: "from the copy CityScroll is serving",
      cityscroll_observation: "from the copy CityScroll is serving",
    },
  },
]);

const PRODUCT_AREAS = Object.freeze([
  { id: "notices", label: "Notices" },
  { id: "contracts", label: "Contracts" },
  { id: "zoning", label: "Zoning" },
  { id: "property", label: "Property" },
  { id: "rules", label: "Rules" },
  { id: "legal", label: "Legal code" },
  { id: "meetings", label: "Hearings and meetings" },
  { id: "people", label: "People and officials" },
  { id: "staffing", label: "Staffing and exams" },
  { id: "agencies", label: "Agencies" },
  { id: "places", label: "Places" },
  { id: "other", label: "Other public records" },
]);

const PRODUCT_AREA_BY_SOURCE = Object.freeze({
  "ibo-fiscal-history": "agencies",
  "city-record": "notices",
  "public-consultations": "notices",
  "abo-local-authorities": "contracts",
  "abo-local-development-corporations": "contracts",
  "abo-state-authorities": "contracts",
  "bid-tabulations-historical": "contracts",
  "capital-projects": "contracts",
  "capital-projects-dashboard": "contracts",
  "checkbook-contracts": "contracts",
  "checkbook-nycha-contracts": "contracts",
  "checkbook-spending": "contracts",
  "doing-business-entities": "contracts",
  "dos-active-entities": "contracts",
  "irs-eo-bmf-ny": "contracts",
  "nys-dol-contractor-registry": "contracts",
  "nyc-sca-prequalified-firms": "contracts",
  "mocs-ll1-plans": "contracts",
  "mocs-ll63-plans": "contracts",
  "nycida-build-nyc-projects": "contracts",
  "ocp-current-solicitations": "contracts",
  "ocp-recent-contract-awards": "contracts",
  "passport-public-contracts": "contracts",
  "passport-public-rfx": "contracts",
  "procurement-codes-naics-2022": "contracts",
  "procurement-codes-nyc-commodity-directory": "contracts",
  "nys-contract-reporter": "contracts",
  "mta-current-opportunities": "contracts",
  "mta-bid-results": "contracts",
  "city-council-district-boundaries": "zoning",
  "community-district-boundaries": "zoning",
  "mandatory-inclusionary-housing": "zoning",
  "mappluto": "zoning",
  "ulurp-recommendation-pdfs": "zoning",
  "ulurp-recommendations": "zoning",
  "zap-api-outcomes": "zoning",
  "zap-bbl": "zoning",
  "zap-projects": "zoning",
  "dcas-vehicle-auction-list": "property",
  "dob-certificate-of-occupancy": "property",
  "dob-now-job-filings": "property",
  "dof-tax-lien-sale-lists": "property",
  "legacy-dob-job-filings": "property",
  "nyc-property-address-directory": "property",
  "suitability-city-owned-leased-property-ll48": "property",
  "nyc-rules-rss": "rules",
  "nyc-administrative-code": "legal",
  "city-council-meetings-open-data": "meetings",
  "non-council-board-minutes": "meetings",
  "nyc-council-legistar": "meetings",
  "pdc-calendar": "meetings",
  "oath-trial-calendar": "meetings",
  "cfb-campaign-contributions": "people",
  "city-clerk-elobbyist": "people",
  "city-council-committee-membership": "people",
  "nyc-council-members": "people",
  "active-civil-service-list": "staffing",
  "annual-examination-schedule": "staffing",
  "citywide-payroll": "staffing",
  "civil-service-list-certification": "staffing",
  "civil-service-titles": "staffing",
  "dcas-annual-exam-outcomes": "staffing",
  "dcas-eligible-list-utilization": "staffing",
  "dcas-exam-notices": "staffing",
  "nyc-jobs-postings": "staffing",
  "dycd-program-sites": "agencies",
  "expense-budget": "agencies",
  "omb-community-board-budget-requests": "agencies",
  "nyc-agencies": "agencies",
  "dcp-nta2020-boundaries": "places",
  "nyc-geosearch": "places",
});

const HEALTH_LABELS = Object.freeze({
  Healthy: "Healthy",
  Delayed: "Delayed",
  Degraded: "Degraded",
  "Source-unavailable": "Not currently served",
  "Limited-coverage": "Limited coverage",
  Historical: "Historical",
  "Manual-refresh": "Manual refresh",
  UNKNOWN: "UNKNOWN",
});

const COVERAGE_LABELS = Object.freeze({
  complete_for_declared_scope: "Complete for this source's declared scope",
  limited_coverage: "Limited coverage",
  held_or_failed_join: "Held or failed relationship match",
  UNKNOWN: "UNKNOWN",
});

const VINTAGE_STATUS_LABELS = Object.freeze({
  current: "Reaches the newest official period CityScroll has verified",
  "ingestion-stale": "CityScroll has not retrieved a current copy",
  "source-vintage-stale": "source-vintage-stale",
  unknown: "UNKNOWN",
});

const HEALTH_REASON_COPY = Object.freeze({
  "acquisition-clock-stale": "The latest CityScroll check is older than this source's expected cadence.",
  "acquisition-failed": "The latest automated check did not succeed.",
  "acquisition-held": "The latest check is on hold.",
  "acquisition-partial": "The latest check only partly succeeded.",
  "publisher-clock-stale": "The publisher's last update is older than this source's expected cadence.",
  "serving-clock-stale": "The copy CityScroll is serving is older than this source's expected cadence.",
  "serving-fallback-unavailable": "No previously verified copy remains available.",
  "serving-unavailable": "CityScroll is not serving this source right now.",
  "serving-valid-fallback": "A previously verified copy is still being served.",
  "source-disabled": "This source is not currently in use.",
  "manual-refresh-due": "A manual refresh is due.",
  "manual-refresh-condition-unknown": "Whether a manual refresh is due is UNKNOWN.",
  "historical-source": "This source no longer receives new updates for its declared period.",
});

const COVERAGE_REASON_COPY = Object.freeze({
  "relationship-join-failed": "The published relationship did not complete.",
  "relationship-join-held": "The published relationship is held.",
});

const DEBUG_LEAK = /join_coverage|snapshot_sha|contract_fingerprint|row_count|auth_token|runbook|raw_error|max_stale|denominator|numerator|reason_codes|source_id|cityscroll_checked_acquired|publisher_updated|cityscroll_serving|generated_at|all operational|all systems operational/i;

function esc(value) {
  return String(value ?? "").replace(/[<>&"']/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

function clean(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function publicCadence(value) {
  const text = clean(value).replace(/\s*\([^)]*_[^)]*\)/g, "").trim();
  return text.replace(/\b[a-z]+(?:_[a-z0-9]+)+\b/g, "").replace(/\s{2,}/g, " ").trim();
}

export function productAreaForSource(sourceId) {
  return PRODUCT_AREA_BY_SOURCE[clean(sourceId)] || "other";
}

export function mappedProductAreaIds() {
  return { ...PRODUCT_AREA_BY_SOURCE };
}

function publicInstant(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(value)) return null;
  const epoch = Date.parse(value);
  if (!Number.isFinite(epoch)) return null;
  const date = new Date(epoch);
  return date.getUTCFullYear() > 1970 ? date : null;
}

function formatPublicDate(value) {
  const date = publicInstant(value);
  if (!date) return null;
  return new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  }).format(date);
}

function healthLabel(status) {
  return HEALTH_LABELS[status] || "UNKNOWN";
}

function coverageLabel(status) {
  return COVERAGE_LABELS[status] || "UNKNOWN";
}

function uniqueSentences(codes, dictionary) {
  return [...new Set((Array.isArray(codes) ? codes : [])
    .map((code) => dictionary[code])
    .filter(Boolean))];
}

function compositeHealthLabel(row) {
  const status = HEALTH_LABELS[row?.health?.status] ? row.health.status : "UNKNOWN";
  const mode = row?.mode;
  if (status === "Historical") return "Historical";
  if (status === "Manual-refresh" || (mode === "manual-conditional" && status === "Healthy")) {
    return status === "Delayed" ? "Manual refresh · overdue" : "Manual refresh · on schedule";
  }
  if (mode === "manual-conditional" && status === "Delayed") return "Manual refresh · overdue";
  return healthLabel(status);
}

function healthNote(row) {
  const status = HEALTH_LABELS[row?.health?.status] ? row.health.status : "UNKNOWN";
  const reasons = uniqueSentences(row?.health?.reason_codes, HEALTH_REASON_COPY);
  if (status === "Historical") {
    return reasons.find((line) => line.includes("no longer receives"))
      || HEALTH_REASON_COPY["historical-source"];
  }
  if (status === "Degraded") {
    const failure = reasons.filter((line) => line !== HEALTH_REASON_COPY["serving-valid-fallback"]);
    const fallback = reasons.includes(HEALTH_REASON_COPY["serving-valid-fallback"])
      ? HEALTH_REASON_COPY["serving-valid-fallback"]
      : "";
    const parts = [...failure];
    if (fallback) parts.push(fallback);
    if (!parts.length) {
      return "This source is degraded. A previously verified copy is still being served.";
    }
    return parts.join(" ");
  }
  if (status === "UNKNOWN") return "";
  return reasons.join(" ");
}

function clockView(clockName, clock, meta) {
  const known = clock?.state === "KNOWN" && publicInstant(clock.at);
  return {
    id: clockName,
    label: meta.label,
    state: known ? "KNOWN" : "UNKNOWN",
    display: known ? formatPublicDate(clock.at) : "UNKNOWN",
    basis_label: known ? (meta.basisLabels[clock?.basis] || "") : "",
  };
}

function rowHasAcquisitionOrServeEvidence(row) {
  const clocks = row?.health?.clocks || {};
  return CLOCKS.some((meta) => {
    const clock = clocks[meta.id];
    return clock?.state === "KNOWN" && publicInstant(clock.at);
  });
}

export function dataHealthRowIsNeverAcquired(row, options = {}) {
  if (rowHasAcquisitionOrServeEvidence(row)) return false;
  const evidence = options.evidenceSourceIds;
  if (evidence && typeof evidence.has === "function" && evidence.has(row?.source_id)) {
    return false;
  }
  const reasons = Array.isArray(row?.health?.reason_codes) ? row.health.reason_codes : [];
  // Only unused disabled sources drop. Runtime-served or copied sources stay,
  // including those whose clocks the builder has not yet wired.
  return reasons.includes("source-disabled");
}

function fiscalLabel(year) {
  return Number.isInteger(year) ? `FY${year}` : null;
}

function coveragePeriodLabel(coverage) {
  return fiscalLabel(coverage?.max_fiscal_year) || formatPublicDate(coverage?.max_date);
}

function lagLabel(lag) {
  if (!Number.isFinite(Number(lag?.value)) || !lag?.unit) return "UNKNOWN";
  if (lag.unit === "fiscal_years") {
    return Number(lag.value) === 1 ? "1 fiscal year" : `${lag.value} fiscal years`;
  }
  if (lag.unit === "days") {
    return Number(lag.value) === 1 ? "1 day" : `${lag.value} days`;
  }
  return "UNKNOWN";
}

function vintageView(vintage) {
  const status = VINTAGE_STATUS_LABELS[vintage?.status] ? vintage.status : "unknown";
  const observed = coveragePeriodLabel(vintage?.observed_coverage);
  const expectedDays = Number.isFinite(Number(vintage?.expected_lag_tolerance_days))
    ? Number(vintage.expected_lag_tolerance_days)
    : null;
  const newer = vintage?.newer_source;
  const newerPeriod = coveragePeriodLabel(newer?.observed_coverage) || newer?.publisher_vintage;
  return {
    status,
    status_label: VINTAGE_STATUS_LABELS[status],
    observed_label: observed ? `Observed through ${observed}` : "UNKNOWN",
    publisher_vintage: clean(vintage?.publisher_vintage) || "UNKNOWN",
    retrieved_label: formatPublicDate(vintage?.retrieved_at) || "UNKNOWN",
    expected_lag_label: expectedDays === null
      ? "UNKNOWN"
      : (expectedDays === 1 ? "1 day" : `${expectedDays} days`),
    current_lag_label: lagLabel(vintage?.current_lag),
    newer_source: newer?.url
      ? {
        publisher: clean(newer.publisher) || "Newer official source",
        url: newer.url,
        artifact_url: newer.artifact_url || null,
        period_label: newerPeriod || "UNKNOWN",
        relation: newer.relation,
      }
      : null,
  };
}

function sourceCard(row) {
  const healthStatus = HEALTH_LABELS[row?.health?.status] ? row.health.status : "UNKNOWN";
  return {
    source_id: clean(row?.source_id),
    name: clean(row?.name) || "Unnamed source",
    publisher: clean(row?.publisher),
    official_url: clean(row?.official_url) || null,
    expected_cadence: publicCadence(row?.expected_cadence),
    mode: clean(row?.mode) || "UNKNOWN",
    area_id: productAreaForSource(row?.source_id),
    health_status: healthStatus,
    health_label: compositeHealthLabel(row),
    health_note: healthNote(row),
    clocks: CLOCKS.map((meta) => clockView(meta.id, row?.health?.clocks?.[meta.id], meta)),
    coverage_status: COVERAGE_LABELS[row?.relationship_coverage?.status]
      ? row.relationship_coverage.status
      : "UNKNOWN",
    coverage_label: coverageLabel(row?.relationship_coverage?.status),
    coverage_note: uniqueSentences(row?.relationship_coverage?.reason_codes, COVERAGE_REASON_COPY).join(" "),
    coverage_measured: formatPublicDate(row?.relationship_coverage?.measured_at),
    vintage: vintageView(row?.source_vintage),
  };
}

function firstClassView(report) {
  if (report?.schema !== FIRST_CLASS_REPORT_SCHEMA || !Array.isArray(report?.surfaces)) {
    return { available: false, surfaces: [], generated_at: null };
  }
  return {
    available: true,
    generated_at: formatPublicDate(report.generated_at),
    surfaces: report.surfaces.map((surface) => ({
      id: clean(surface.id),
      label: clean(surface.id)
        .split("-")
        .filter(Boolean)
        .map((word, index) => index === 0 ? `${word.charAt(0).toUpperCase()}${word.slice(1)}` : word)
        .join(" "),
      route: clean(surface.primary_routes?.[0]) || null,
      state: Object.hasOwn(FIRST_CLASS_STATUS_LABELS, surface.freshness_state)
        ? surface.freshness_state : "unavailable",
      status_label: FIRST_CLASS_STATUS_LABELS[surface.freshness_state] || FIRST_CLASS_STATUS_LABELS.unavailable,
      vintage_label: formatPublicDate(surface.source_vintage) || null,
      disclosure: surface.freshness_state === "unavailable" || !Object.hasOwn(FIRST_CLASS_STATUS_LABELS, surface.freshness_state)
        ? FIRST_CLASS_NO_VERIFIED_COPY_NOTE
        : clean(surface.disclosure),
    })),
  };
}

export function buildDataHealthView(projection, options = {}) {
  const unavailable = !projection
    || projection.available !== true
    || projection.schema !== PUBLIC_SOURCE_HEALTH_SCHEMA
    || !Array.isArray(projection.sources)
    || (projection.available === true && validatePublicSourceHealthProjection(projection).length);
  if (unavailable) {
    return {
      available: false,
      generated_at: formatPublicDate(projection?.generated_at),
      groups: [],
      source_count: null,
      first_class: firstClassView(options.firstClassReport),
      bare_record_scorecard: null,
    };
  }
  const cards = projection.sources
    .filter((row) => !dataHealthRowIsNeverAcquired(row, options))
    .map(sourceCard);
  const grouped = new Map(PRODUCT_AREAS.map((area) => [area.id, []]));
  for (const card of cards) {
    const areaId = grouped.has(card.area_id) ? card.area_id : "other";
    grouped.get(areaId).push(card);
  }
  return {
    available: true,
    generated_at: formatPublicDate(projection.generated_at),
    source_count: cards.length,
    groups: PRODUCT_AREAS
      .map((area) => ({ ...area, sources: grouped.get(area.id) || [] }))
      .filter((area) => area.sources.length),
    first_class: firstClassView(options.firstClassReport),
    bare_record_scorecard: bareRecordScorecardView(options.bareRecordScorecard),
  };
}

function measuredBareRecordMetric(familyId, family, metricId) {
  if (!family || family.available !== true) return { state: "unavailable", value: null };
  if (familyId === "browse" && metricId === "browse_dead_pill_count" && Number.isInteger(family.dead_pill_count)) {
    return { state: "measured", value: family.dead_pill_count };
  }
  if (familyId === "parcels" && metricId === "single_section_rate" && Number.isFinite(family.single_section_rate)) {
    return { state: "measured", value: family.single_section_rate };
  }
  return { state: "not-yet-joined", value: null };
}

export function bareRecordScorecardView(scorecard) {
  if (!scorecard) return null;
  const accepted = scorecard.schema === BARE_RECORD_SCORECARD_SCHEMA && scorecard.families && typeof scorecard.families === "object";
  const families = accepted ? scorecard.families : {};
  return {
    available: accepted,
    families: BARE_RECORD_SCORECARD_FAMILIES.map(([id, label]) => {
      const family = accepted ? families[id] : null;
      const familyState = family?.available === true ? "measured" : "unavailable";
      return {
        id,
        label,
        state: familyState,
        metrics: BARE_RECORD_SCORECARD_METRICS.map(([metricId, metricLabel]) => {
          const metric = accepted ? measuredBareRecordMetric(id, family, metricId) : { state: "unavailable", value: null };
          return { id: metricId, label: metricLabel, ...metric };
        }),
      };
    }),
  };
}

function renderBareRecordMetric(metric) {
  const shown = metric.state === "measured"
    ? String(metric.value)
    : metric.state === "unavailable"
      ? "Unavailable"
      : "Not joined";
  const valueAttr = metric.state === "measured" ? ` data-metric-value="${esc(metric.value)}"` : "";
  return `<div data-metric="${esc(metric.id)}" data-metric-state="${esc(metric.state)}"${valueAttr}><dt>${esc(metric.label)}</dt><dd>${esc(shown)}</dd></div>`;
}

function renderBareRecordSection(scorecard) {
  if (!scorecard) return "";
  const note = scorecard.available
    ? "Each public record family lists only measures this scorecard actually computed. A measure that is not joined is not zero."
    : "The record-link scorecard could not be read. No family is treated as empty.";
  const cards = scorecard.families.map((family) => `<article class="data-health-card" data-scorecard-family="${esc(family.id)}" data-scorecard-state="${esc(family.state)}">
    <header class="data-health-card-head"><h3>${esc(family.label)}</h3></header>
    <dl class="data-health-clocks">${family.metrics.map(renderBareRecordMetric).join("")}</dl>
  </article>`).join("");
  return `<section class="data-health-group" data-bare-record-scorecard aria-labelledby="data-health-bare-records">
    <h2 id="data-health-bare-records">Record links</h2>
    <p class="data-health-note">${note}</p>
    <div class="data-health-cards">${cards}</div>
  </section>`;
}

function renderClock(clock) {
  const basis = clock.basis_label
    ? `<span class="data-health-clock-basis">${esc(clock.basis_label)}</span>`
    : "";
  return `<div class="data-health-clock" data-clock-state="${esc(clock.state)}">
    <dt>${esc(clock.label)}</dt>
    <dd><span class="data-health-clock-value">${esc(clock.display)}</span>${basis}</dd>
  </div>`;
}

function renderVintage(vintage) {
  const newer = vintage?.newer_source;
  const newerLink = newer
    ? `<p class="data-health-note"><a class="data-health-official" href="${esc(newer.url)}" target="_blank" rel="noopener noreferrer">${esc(newer.publisher)} ${esc(newer.period_label)} ↗</a></p>`
    : "";
  const artifact = newer?.artifact_url
    ? `<p class="data-health-note"><a class="data-health-official" href="${esc(newer.artifact_url)}" target="_blank" rel="noopener noreferrer">${esc(newer.period_label)} report ↗</a></p>`
    : "";
  return `<div class="data-health-vintage" data-vintage-status="${esc(vintage.status)}">
      <p class="data-health-coverage-heading">Official coverage period</p>
      <p class="data-health-vintage-status">${esc(vintage.status_label)}</p>
      <dl class="data-health-clocks">
        <div class="data-health-clock" data-clock-state="${vintage.observed_label === "UNKNOWN" ? "UNKNOWN" : "KNOWN"}">
          <dt>Observed coverage</dt>
          <dd><span class="data-health-clock-value">${esc(vintage.observed_label)}</span></dd>
        </div>
        <div class="data-health-clock" data-clock-state="${vintage.publisher_vintage === "UNKNOWN" ? "UNKNOWN" : "KNOWN"}">
          <dt>Publisher vintage</dt>
          <dd><span class="data-health-clock-value">${esc(vintage.publisher_vintage)}</span></dd>
        </div>
        <div class="data-health-clock" data-clock-state="${vintage.retrieved_label === "UNKNOWN" ? "UNKNOWN" : "KNOWN"}">
          <dt>CityScroll retrieved</dt>
          <dd><span class="data-health-clock-value">${esc(vintage.retrieved_label)}</span></dd>
        </div>
        <div class="data-health-clock" data-clock-state="${vintage.expected_lag_label === "UNKNOWN" ? "UNKNOWN" : "KNOWN"}">
          <dt>Expected lag</dt>
          <dd><span class="data-health-clock-value">${esc(vintage.expected_lag_label)}</span></dd>
        </div>
        <div class="data-health-clock" data-clock-state="${vintage.current_lag_label === "UNKNOWN" ? "UNKNOWN" : "KNOWN"}">
          <dt>Current lag</dt>
          <dd><span class="data-health-clock-value">${esc(vintage.current_lag_label)}</span></dd>
        </div>
      </dl>
      ${newerLink}
      ${artifact}
    </div>`;
}

function renderSourceCard(card) {
  const official = card.official_url
    ? `<a class="data-health-official" href="${esc(card.official_url)}" target="_blank" rel="noopener noreferrer">Official page ↗</a>`
    : "";
  const cadence = card.expected_cadence
    ? `<p class="data-health-meta">${esc([card.publisher, card.expected_cadence].filter(Boolean).join(" · "))}</p>`
    : card.publisher
      ? `<p class="data-health-meta">${esc(card.publisher)}</p>`
      : "";
  const note = card.health_note ? `<p class="data-health-note">${esc(card.health_note)}</p>` : "";
  const coverageNote = card.coverage_note
    ? `<p class="data-health-note">${esc(card.coverage_note)}</p>`
    : "";
  const coverageWhen = card.coverage_measured
    ? `<p class="data-health-coverage-when">Measured ${esc(card.coverage_measured)}</p>`
    : "";
  return `<article class="data-health-card" data-health-status="${esc(card.health_status)}" data-vintage-status="${esc(card.vintage.status)}" data-mode="${esc(card.mode)}">
    <header class="data-health-card-head">
      <h3>${esc(card.name)}</h3>
      ${cadence}
      ${official}
    </header>
    <div class="data-health-condition">
      <p class="data-health-status">${esc(card.health_label)}</p>
      ${note}
      <dl class="data-health-clocks">${card.clocks.map(renderClock).join("")}</dl>
    </div>
    ${renderVintage(card.vintage)}
    <div class="data-health-coverage">
      <p class="data-health-coverage-heading">Coverage</p>
      <p class="data-health-coverage-status">${esc(card.coverage_label)}</p>
      ${coverageNote}
      ${coverageWhen}
    </div>
  </article>`;
}

function renderGroup(group) {
  return `<section class="data-health-group" aria-labelledby="data-health-${esc(group.id)}">
    <h2 id="data-health-${esc(group.id)}">${esc(group.label)}</h2>
    <div class="data-health-cards">${group.sources.map(renderSourceCard).join("")}</div>
  </section>`;
}

function renderFirstClassSurface(surface) {
  const route = surface.route
    ? `<a href="${esc(surface.route)}">${esc(surface.route)}</a> · `
    : "";
  const note = surface.disclosure ? `<p class="data-health-note">${esc(surface.disclosure)}</p>` : "";
  const copyDate = surface.vintage_label ? `Source copy dated ${esc(surface.vintage_label)}` : "No verified copy to show";
  return `<article class="data-health-card" data-first-class-status="${esc(surface.state)}">
    <header class="data-health-card-head"><h3>${esc(surface.label || "Resident dataset")}</h3></header>
    <div class="data-health-condition">
      <p class="data-health-status">${esc(surface.status_label)}</p>
      <p class="data-health-meta">${route}${copyDate}</p>
      ${note}
    </div>
  </article>`;
}

function renderFirstClassSection(firstClass) {
  if (!firstClass?.available) return "";
  const asOf = firstClass.generated_at ? ` · checked ${esc(firstClass.generated_at)}` : "";
  return `<section class="data-health-group" aria-labelledby="data-health-resident-surfaces">
    <h2 id="data-health-resident-surfaces">Dataset freshness</h2>
    <p class="data-health-note">Last update date and status for each public dataset shown on CityScroll${asOf}.</p>
    <div class="data-health-cards">${firstClass.surfaces.map(renderFirstClassSurface).join("")}</div>
  </section>`;
}

export function renderDataHealthBody(view) {
  if (!view?.available) {
    return `<main id="main" class="data-health-page" data-data-health="unavailable" tabindex="-1">
      <header class="data-health-hero">
        <h1>${DATA_HEALTH_TITLE}</h1>
        <p class="data-health-lede">Source freshness is unavailable right now.</p>
        <p class="data-health-crosslink">For how many records CityScroll holds, see <a href="/stats.html">Stats</a>.</p>
      </header>
    </main>`;
  }
  const asOf = view.generated_at
    ? `<p class="data-health-asof">Source list as of ${esc(view.generated_at)}.</p>`
    : "";
  return `<main id="main" class="data-health-page" data-data-health="ready" tabindex="-1">
    <header class="data-health-hero">
      <h1>${DATA_HEALTH_TITLE}</h1>
      <p class="data-health-lede">Where CityScroll's public records come from, when each source last changed, whether the served copy reaches the newest official period, and where coverage is limited.</p>
      <p class="data-health-crosslink">For how many records CityScroll holds, see <a href="/stats.html">Stats</a>.</p>
      ${asOf}
    </header>
    ${renderFirstClassSection(view.first_class)}${renderBareRecordSection(view.bare_record_scorecard)}${view.groups.map(renderGroup).join("")}
  </main>`;
}

export function renderDataHealthDocument(view, options = {}) {
  const assetPrefix = options.assetPrefix || "/";
  const siteBase = String(options.siteBase || "").replace(/\/$/, "");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${DATA_HEALTH_TITLE} · CityScroll</title>
<meta name="description" content="Freshness, coverage, and the three labeled clocks for CityScroll's public data sources.">
<link rel="canonical" href="https://cityscroll.org${DATA_HEALTH_PATH}">
<link rel="icon" href="${esc(assetPrefix.endsWith("/") ? assetPrefix : `${assetPrefix}/`)}assets/brand/favicon.svg" type="image/svg+xml">
${renderCivicDocumentAssets(assetPrefix)}</head>
<body class="data-health-body"><a class="skip" href="#main">Skip to content</a>
${renderCivicDocumentMast({ siteBase, surfaceClass: "data-health-mast" })}
${renderDataHealthBody(view)}
<footer class="data-health-footer">Check each source at its official page. <a href="/stats.html">Stats</a> · <a href="/guide/">Guide</a> · ${renderAskWithAiLink()} · <a href="/about.html">About</a>.</footer>
<script type="module" src="${esc((assetPrefix.endsWith("/") ? assetPrefix : `${assetPrefix}/`))}analytics.js?v=1.4.0"></script>
</body></html>`.replace(/[ \t]+$/gm, "");
  const cruft = detectNodePageCruft(html);
  if (cruft.length) throw new Error(`Data health page contains reader-facing cruft: ${cruft.join(", ")}`);
  if (DEBUG_LEAK.test(html)) throw new Error("Data health page leaked debug internals or roll-up copy");
  return html;
}

export function renderDataHealthPage(projection, options = {}) {
  return renderDataHealthDocument(buildDataHealthView(projection, options), options);
}
