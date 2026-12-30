import { asOfSection } from "./agency_constellation_sections/as_of.mjs";
import { contractsSection } from "./agency_constellation_sections/contracts.mjs";
import { fiscalContextSection } from "./agency_constellation_sections/fiscal_context.mjs";
import { agencyLifecycleConformanceSection } from "./agency_constellation_sections/agency_lifecycle_conformance.mjs";
import { budgetRequestsSection } from "./agency_constellation_sections/budget_requests.mjs";
import { meetingsSection } from "./agency_constellation_sections/meetings.mjs";
import { mandateContractsSection } from "./agency_constellation_sections/mandate_contracts.mjs";
import { mandatePredictionsSection } from "./agency_constellation_sections/mandate_predictions.mjs";
import { mandateReportsSection } from "./agency_constellation_sections/mandate_reports.mjs";
import { mandateRulesSection } from "./agency_constellation_sections/mandate_rules.mjs";
import { mandateMeetingsSection } from "./agency_constellation_sections/mandate_meetings.mjs";
import { mandateLandUseSection } from "./agency_constellation_sections/mandate_land_use.mjs";
import { processConformanceSection } from "./agency_constellation_sections/process_conformance.mjs";
import { provenanceSection } from "./agency_constellation_sections/provenance.mjs";
import { rulesSection } from "./agency_constellation_sections/rules.mjs";
import { staffingSection } from "./agency_constellation_sections/staffing.mjs";
import { vendorsSection } from "./agency_constellation_sections/vendors.mjs";
import { lobbyingFundingSection } from "./agency_constellation_sections/lobbying_funding.mjs";
import { contractingFindingsSection } from "./agency_constellation_sections/contracting_findings.mjs";
import { identitySection } from "./agency_constellation_sections/identity.mjs";
import { institutionNavigationSection } from "./agency_constellation_sections/institution_navigation.mjs";
import { leadershipSection } from "./agency_constellation_sections/leadership.mjs";
import { recordCapacitySection } from "./agency_constellation_sections/record_capacity.mjs";

const registeredSections = [
  asOfSection,
  leadershipSection,
  institutionNavigationSection,
  identitySection,
  recordCapacitySection,
  mandatePredictionsSection,
  mandateReportsSection,
  mandateRulesSection,
  mandateMeetingsSection,
  mandateContractsSection,
  mandateLandUseSection,
  fiscalContextSection,
  contractsSection,
  vendorsSection,
  lobbyingFundingSection,
  contractingFindingsSection,
  agencyLifecycleConformanceSection,
  budgetRequestsSection,
  meetingsSection,
  rulesSection,
  processConformanceSection,
  staffingSection,
  provenanceSection,
];

function validateRegistry(sections) {
  const ids = new Set();
  const orders = new Set();
  for (const section of sections) {
    if (!section?.id || !Number.isFinite(section.order) || typeof section.render !== "function") {
      throw new TypeError("Agency constellation sections require { id, order, render(view) }");
    }
    if (ids.has(section.id)) throw new Error(`Duplicate agency constellation section id: ${section.id}`);
    if (orders.has(section.order)) throw new Error(`Duplicate agency constellation section order: ${section.order}`);
    ids.add(section.id);
    orders.add(section.order);
  }
}

validateRegistry(registeredSections);

export const AGENCY_CONSTELLATION_SECTIONS = Object.freeze(
  [...registeredSections].sort((left, right) => left.order - right.order),
);

/**
 * Sections the agency document renders itself, ahead of the reader.
 *
 * Most of an agency profile's relationship sections arrive in a deferred
 * fragment the page fetches after load. A section marked static opts out of
 * that: it is written into the document, so it is there with scripting off and
 * it stays out of the committed relationship artifacts.
 */
export const AGENCY_CONSTELLATION_STATIC_SECTION_IDS = Object.freeze(
  AGENCY_CONSTELLATION_SECTIONS.filter((section) => section.static === true).map((section) => section.id),
);

/**
 * Sections that stay open. Everything else on an agency page is a long list
 * that starts closed and opens in place, so the page reads as a summary first.
 * The as-of control and the leadership card are short; the connection-evidence
 * panel is opened by the page itself when a reader asks for a claim.
 */
export const AGENCY_CONSTELLATION_OPEN_SECTION_IDS = Object.freeze(["as-of", "leadership", "provenance"]);

const SECTION_ROOT = /^(<section\b[^>]*>)\s*(<h2\b[^>]*>[\s\S]*?<\/h2>)([\s\S]*)<\/section>$/;

/**
 * Put a section's own heading in a closed disclosure's summary and its body
 * inside. The section element, its id and its heading id stay where they were,
 * so every link into the section still lands on it. Markup that does not start
 * with its heading is returned unchanged rather than guessed at.
 */
export function foldAgencySection(id, html) {
  const text = String(html ?? "").trim();
  if (!text || AGENCY_CONSTELLATION_OPEN_SECTION_IDS.includes(id)) return text;
  const match = text.match(SECTION_ROOT);
  if (!match) return text;
  const [, open, heading, body] = match;
  return `${open}<details class="agency-fold" data-agency-fold="${id}"><summary class="agency-fold-summary">${heading}</summary>${body}</details></section>`;
}

export function renderAgencyConstellationStaticSections(view) {
  return AGENCY_CONSTELLATION_SECTIONS
    .filter((section) => section.static === true)
    .map((section) => foldAgencySection(section.id, section.render(view)))
    .filter(Boolean)
    .join("");
}

export function renderAgencyConstellationSections(view, { exclude = [] } = {}) {
  const excluded = new Set(exclude);
  const rendered = AGENCY_CONSTELLATION_SECTIONS.filter((section) => !excluded.has(section.id)).map((section) => ({
    html: foldAgencySection(section.id, section.render(view)),
    region: section.region || "main",
  }));
  const region = (name) => rendered
    .filter((section) => section.region === name)
    .map((section) => section.html)
    .filter(Boolean)
    .join("");
  return `${region("before")}\n    ${region("main")}\n    ${region("after")}`;
}

export function agencyConstellationSectionStyles() {
  return AGENCY_CONSTELLATION_SECTIONS
    .filter((section) => section.style)
    .sort((left, right) => left.styleOrder - right.styleOrder)
    .map((section) => section.style)
    .join("");
}

export function agencyConstellationSectionScripts(view) {
  return AGENCY_CONSTELLATION_SECTIONS.map((section) => section.script?.(view) || "").join("");
}
