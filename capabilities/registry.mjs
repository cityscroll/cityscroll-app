// Frozen build-time topology registry. Runtime adapters import their operation
// contracts and explicit providers directly; this file never resolves or invokes one.

import { NOTICE_SEARCH_CAPABILITY } from "./notice_search.mjs";
import { NOTICE_GET_CAPABILITY } from "./notice_get.mjs";
import { ENTITY_DOSSIER_CAPABILITY } from "./entity_dossier.mjs";
import { ENTITY_RELATIONSHIPS_CAPABILITY } from "./entity_relationships.mjs";
import { FEDERATED_SEARCH_CAPABILITY } from "./federated_search.mjs";
import { CONTRACT_GET_CAPABILITY, CONTRACTS_BROWSE_CAPABILITY } from "./contracts.mjs";
import { CONTRACTS_ANALYSIS_CAPABILITY } from "./contracts_analysis.mjs";
import { PEOPLE_GET_CAPABILITY, ORGANIZATIONS_BROWSE_CAPABILITY } from "./people_organizations.mjs";
import { MEETING_GET_CAPABILITY, MEETINGS_BROWSE_CAPABILITY } from "./meetings.mjs";
import { LAND_PROJECT_GET_CAPABILITY, LAND_PROJECTS_BROWSE_CAPABILITY } from "./land_projects.mjs";
import { LAND_DECISION_PATH_GET_CAPABILITY } from "./land_decision_path.mjs";
import { RULES_BROWSE_CAPABILITY } from "./rules.mjs";
import { EXAMS_BROWSE_CAPABILITY } from "./exams.mjs";
import { PROCUREMENT_OVERSIGHT_CAPABILITY } from "./procurement_oversight.mjs";
import { VENDOR_PAYMENTS_CAPABILITY } from "./vendor_payments.mjs";
import { VENDOR_CONTRACT_RECORD_CAPABILITY } from "./vendor_contract_record.mjs";
import { BID_OPENINGS_BROWSE_CAPABILITY } from "./bid_openings.mjs";
import { CAPITAL_PROJECT_CAPABILITY } from "./capital_projects.mjs";
import { MTA_CONTRACTS_CAPABILITY } from "./mta_contracts.mjs";
import { CONTRACTS_ENDING_BROWSE_CAPABILITY } from "./contracts_ending.mjs";
import { LEAD_CASES_CAPABILITY, LEAD_GET_CAPABILITY, LEADS_LIST_CAPABILITY } from "./leads.mjs";

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

export function validateCapabilityRegistry(registry) {
  if (!Array.isArray(registry) || !registry.length) throw new TypeError("capability registry must not be empty");
  const ids = new Set();
  const references = new Set();
  const providers = new Set();
  const adapters = new Set();
  for (const capability of registry) {
    if (!capability?.id || ids.has(capability.id)) throw new TypeError(`duplicate or missing capability id: ${capability?.id}`);
    if (!SEMVER.test(capability.version || "")) throw new TypeError(`invalid capability version: ${capability?.version}`);
    const major = capability.version.split(".")[0];
    if (capability.reference !== `${capability.id}@${major}` || references.has(capability.reference)) {
      throw new TypeError(`invalid or duplicate capability reference: ${capability.reference}`);
    }
    if (typeof capability.owner !== "string" || !capability.owner.trim()) {
      throw new TypeError(`capability owner is required: ${capability.reference}`);
    }
    if (!capability.provider?.id || providers.has(capability.provider.id)) {
      throw new TypeError(`duplicate or missing provider: ${capability.provider?.id}`);
    }
    if (!Array.isArray(capability.adapters) || !capability.adapters.length) {
      throw new TypeError(`capability requires a real adapter: ${capability.reference}`);
    }
    let adapterRepresentations = 0;
    for (const adapter of capability.adapters) {
      if (!adapter?.id || adapters.has(adapter.id)) throw new TypeError(`duplicate or missing adapter: ${adapter?.id}`);
      const representations = Array.isArray(adapter.representations)
        ? adapter.representations.length
        : 1;
      adapterRepresentations += Math.max(1, representations);
      adapters.add(adapter.id);
    }
    if (adapterRepresentations < 2) {
      throw new TypeError(`capability requires two real adapter surfaces: ${capability.reference}`);
    }
    ids.add(capability.id);
    references.add(capability.reference);
    providers.add(capability.provider.id);
  }
  return registry;
}

export const CAPABILITY_REGISTRY = deepFreeze([
  NOTICE_SEARCH_CAPABILITY,
  NOTICE_GET_CAPABILITY,
  ENTITY_DOSSIER_CAPABILITY,
  ENTITY_RELATIONSHIPS_CAPABILITY,
  FEDERATED_SEARCH_CAPABILITY,
  CONTRACT_GET_CAPABILITY,
  CONTRACTS_BROWSE_CAPABILITY,
  CONTRACTS_ANALYSIS_CAPABILITY,
  PEOPLE_GET_CAPABILITY,
  ORGANIZATIONS_BROWSE_CAPABILITY,
  MEETING_GET_CAPABILITY,
  LAND_PROJECT_GET_CAPABILITY,
  LAND_PROJECTS_BROWSE_CAPABILITY,
  LAND_DECISION_PATH_GET_CAPABILITY,
  MEETINGS_BROWSE_CAPABILITY,
  RULES_BROWSE_CAPABILITY,
  EXAMS_BROWSE_CAPABILITY,
  PROCUREMENT_OVERSIGHT_CAPABILITY,
  VENDOR_PAYMENTS_CAPABILITY,
  VENDOR_CONTRACT_RECORD_CAPABILITY,
  BID_OPENINGS_BROWSE_CAPABILITY,
  CAPITAL_PROJECT_CAPABILITY,
  MTA_CONTRACTS_CAPABILITY,
  CONTRACTS_ENDING_BROWSE_CAPABILITY,
  LEADS_LIST_CAPABILITY,
  LEAD_GET_CAPABILITY,
  LEAD_CASES_CAPABILITY,
]);

validateCapabilityRegistry(CAPABILITY_REGISTRY);
