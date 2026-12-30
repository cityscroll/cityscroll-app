/**
 * Served read path for fenced `production/heads/<group>.json` release heads.
 *
 * Keeps incumbent `channels/<channel>.json` routing (and Pages fallback)
 * untouched until a valid release head exists under
 * `${channel}/heads/<group>.json` (and, for `procurement`, until its stored
 * delivery receipt names that head), and exposes bounded public readback
 * routes under `/data/releases/public/` for independent origin verification
 * without changing the deployed Worker build.
 */

import { readsResidualFamilyFromDataPlane } from "./data_plane_ownership.mjs";

export const PRODUCTION_HEAD_SCHEMA = "cityscroll.release_group_head.v1";
export const RESIDUAL_MEMBER_SCHEMA = "cityscroll.residual_release_member.v1";
export const PROCUREMENT_DELIVERY_RECEIPT_SCHEMA = "cityscroll.procurement_delivery_receipt.v1";
export const productionProofKey = (channel, group) => `${channel}/proofs/${group}.json`;

const SHA256_RE = /^[a-f0-9]{64}$/;
const COMMIT_RE = /^[a-f0-9]{40}$/;
const PROOF_HEAD_GROUPS = new Set(["procurement"]);
/**
 * Groups with no incumbent channel route or static copy. Their paths are always
 * answered from a verified production head; before the first publication, or
 * when the head cannot be verified, they return an explicit unavailable state
 * instead of falling through to the static mirror.
 */
const HEAD_CLAIMED_GROUPS = new Set(["facility_history"]);
/** Groups whose referenced objects are re-hashed before they are served. */
const VERIFIED_OBJECT_GROUPS = new Set(["facility_history"]);
const NO_STORE = {
  "cache-control": "no-store",
  "access-control-allow-origin": "*",
};

/**
 * The site documents each residual release family owns, by file stem under
 * `data/`. A family publishes as the group `residual_<family>` with one member
 * per document; the member id is the stem with every run of other characters
 * folded to a hyphen. The lists match the data plane's residual catalog.
 */
export const RESIDUAL_FAMILY_DOCUMENTS = Object.freeze({
  "attachments-history": Object.freeze([
    "attachment_metadata_lookup",
    "attachment_related_notices",
    "code_history_backfill",
    "connected_history_coverage",
    "connected_history_cycle",
    "connected_history_documents",
    "connected_history_evaluation_cohort",
    "connected_history_relations",
    "connected_history_roles",
    "connected_history_time",
  ]),
  "buildings-dob-parcels": Object.freeze([
    "community_board_land_positions",
    "council_land_matter_links",
    "e_designation_project_digest",
    "land_authority_summary",
    "land_authority_summary_receipt",
    "land_filing_evidence_summary",
    "land_place_membership",
    "land_procedure_profiles",
    "land_project_geometry",
    "land_project_geometry_receipt",
    "land_project_geometry_source_lookup",
    "land_project_map_points",
    "land_project_map_points_receipt",
    "land_review_regimes",
    "later_housing_activity",
    "property_disposition_cohort",
    "property_disposition_timing_model",
    "property_ll48_lookup",
    "zoning_statistics",
  ]),
  "fiscal-subsidies": Object.freeze([
    "dcas_vehicle_auctions",
    "subsidy_project_lookup",
    "tax_lien_sale_summary",
  ]),
  "geography-boundaries": Object.freeze([
    "board_neighborhood_index",
    "community_board_district_projects",
    "community_district_digests",
    "council_district_boundaries",
    "district_boundaries",
    "district_weekly_digests",
    "neighborhood_gazetteer",
    "neighborhood_gazetteer_receipt",
  ]),
  "staffing-payroll-exams": Object.freeze([
    "community_board_payroll_staff_count",
    "title_crosswalk",
  ]),
});

export const residualGroupName = (family) => `residual_${family.replaceAll("-", "_")}`;
export const residualMemberId = (stem) => stem.toLowerCase().replace(/[^a-z0-9]+/g, "-");

export const GROUP_REQUIRED_MEMBERS = Object.freeze({
  ...Object.fromEntries(Object.entries(RESIDUAL_FAMILY_DOCUMENTS).map(([family, stems]) => [
    residualGroupName(family),
    Object.freeze(stems.map(residualMemberId)),
  ])),
  checkbook: Object.freeze(["contracts-payments"]),
  agency_lobbying_funding: Object.freeze(["agency-lobbying-funding"]),
  facility_history: Object.freeze(["facility-history-lookup"]),
  land_catalog: Object.freeze(["land-project-catalog", "zap-projects", "land-default"]),
  procurement: Object.freeze([
    "contracts-award-links",
    "contracts-procurement-rows",
    "contracts-procurement-query",
    "open-notice-document-listings",
    "open-procurement-documents",
  ]),
  meetings: Object.freeze([
    "committee-graph",
    "community-board-committees",
    "community-board-meetings",
    "community-board-people",
    "meeting-notices",
    "meeting-outcomes",
    "meetings-domain",
    "oath-trial-calendar",
    "pdc-calendar",
    "public-consultations",
    "shared-meetings",
    "upcoming-council-meetings",
  ]),
  entity_geo: Object.freeze([
    "doing-business",
    "dos-entities",
    "irs-eo-bmf-ny",
    "nyc-sca-prequalified-firms",
    "nys-dol-contractor-registry",
    "sbs-certified-businesses",
  ]),
  land_use: Object.freeze([
    "bsa-calendar",
    "land-upcoming-hearings",
    "parcel-open-data-spines",
    "property-domain",
    "property-resident",
    "zap-bbl",
  ]),
  civic: Object.freeze([
    "address-geography-refresh",
    "agency-constellation",
    "agency-program-sites",
    "community-board-budget-register",
    "community-board-geography",
    "official-cfb-influence",
    "official-roll-call-session",
    "people-organizations",
    "person-hub",
    "rules-domain",
    "rules-semantic-lane",
    "staffing-exams",
    "staffing-hires",
  ]),
  procurement_catalog: Object.freeze([
    "agency-obligations",
    "agency-procurement-history",
    "agency-procurement-history-by-agency",
    "city-record-pin-chain",
    "contracts-agency-filter",
    "contracts-nycha-awarded-contracts",
    "contracts-open",
    "contracts-open-population",
    "contracts-performance-evidence",
    "contracts-registered",
    "contracts-resident-snapshot",
    "ocp-awards",
    "procurement-codes-naics-2022",
    "procurement-codes-nyc-commodity-directory",
    "procurement-evidence-capabilities",
  ]),
});

export const SERVED_PATH_TARGETS = Object.freeze({
  ...Object.fromEntries(Object.entries(RESIDUAL_FAMILY_DOCUMENTS).flatMap(([family, stems]) => stems.map((stem) => [
    `data/${stem}.json`,
    Object.freeze({ group: residualGroupName(family), datasetId: residualMemberId(stem), residualFamily: family }),
  ]))),
  "data/analytics_payments.json": Object.freeze({
    group: "checkbook",
    datasetId: "contracts-payments",
  }),
  "data/agency_lobbying_funding_by_agency.json": Object.freeze({
    group: "agency_lobbying_funding",
    datasetId: "agency-lobbying-funding",
  }),
  "data/facility_history_lookup.json": Object.freeze({
    group: "facility_history",
    datasetId: "facility-history-lookup",
  }),
  "data/land_project_catalog.json": Object.freeze({
    group: "land_catalog",
    datasetId: "land-project-catalog",
  }),
  "data/zap_projects_warehouse_lookup.json": Object.freeze({
    group: "land_catalog",
    datasetId: "zap-projects",
  }),
  "data/land_default_ulurp.json": Object.freeze({
    group: "land_catalog",
    datasetId: "land-default",
  }),
  "data/money_award_links.json": Object.freeze({
    group: "procurement",
    datasetId: "contracts-award-links",
  }),
  "data/shared_procurement_read_model.json": Object.freeze({
    group: "procurement",
    datasetId: "contracts-procurement-rows",
  }),
  "data/procurement_browse_query.json": Object.freeze({
    group: "procurement",
    datasetId: "contracts-procurement-query",
  }),
  "data/open_notice_document_listings.json": Object.freeze({
    group: "procurement",
    datasetId: "open-notice-document-listings",
  }),
  "data/procurement_documents.json": Object.freeze({
    group: "procurement",
    datasetId: "open-procurement-documents",
  }),
  "data/committee_graph_lookup.json": Object.freeze({
    group: "meetings",
    datasetId: "committee-graph",
  }),
  "data/non_council_outcome_sources/community_board_committees.json": Object.freeze({
    group: "meetings",
    datasetId: "community-board-committees",
  }),
  "data/community_board_meeting_index.json": Object.freeze({
    group: "meetings",
    datasetId: "community-board-meetings",
  }),
  "data/community_board_people.json": Object.freeze({
    group: "meetings",
    datasetId: "community-board-people",
  }),
  "data/meeting_notice_materialization.json": Object.freeze({
    group: "meetings",
    datasetId: "meeting-notices",
  }),
  "data/meeting_outcomes_snapshot.json": Object.freeze({
    group: "meetings",
    datasetId: "meeting-outcomes",
  }),
  "data/meetings_domain_observations.json": Object.freeze({
    group: "meetings",
    datasetId: "meetings-domain",
  }),
  "data/oath_trial_calendar.json": Object.freeze({
    group: "meetings",
    datasetId: "oath-trial-calendar",
  }),
  "data/pdc_calendar.json": Object.freeze({
    group: "meetings",
    datasetId: "pdc-calendar",
  }),
  "data/consultations.json": Object.freeze({
    group: "meetings",
    datasetId: "public-consultations",
  }),
  "data/shared_meeting_read_model.json": Object.freeze({
    group: "meetings",
    datasetId: "shared-meetings",
  }),
  "data/upcoming_council_meetings.json": Object.freeze({
    group: "meetings",
    datasetId: "upcoming-council-meetings",
  }),
  "data/doing_business_warehouse_lookup.json": Object.freeze({
    group: "entity_geo",
    datasetId: "doing-business",
  }),
  "data/dos_entities_vendor_lookup.json": Object.freeze({
    group: "entity_geo",
    datasetId: "dos-entities",
  }),
  "data/irs_eo_bmf_ny/manifest.json": Object.freeze({
    group: "entity_geo",
    datasetId: "irs-eo-bmf-ny",
  }),
  "data/nyc_sca_prequalified_firms/manifest.json": Object.freeze({
    group: "entity_geo",
    datasetId: "nyc-sca-prequalified-firms",
  }),
  "data/nys_dol_contractor_registry/manifest.json": Object.freeze({
    group: "entity_geo",
    datasetId: "nys-dol-contractor-registry",
  }),
  "data/sbs_certified_businesses.json": Object.freeze({
    group: "entity_geo",
    datasetId: "sbs-certified-businesses",
  }),
  "data/bsa_calendar.json": Object.freeze({
    group: "land_use",
    datasetId: "bsa-calendar",
  }),
  "data/land_upcoming_hearings.json": Object.freeze({
    group: "land_use",
    datasetId: "land-upcoming-hearings",
  }),
  "data/parcel-spines/manifest.json": Object.freeze({
    group: "land_use",
    datasetId: "parcel-open-data-spines",
  }),
  "data/property_domain_observations.json": Object.freeze({
    group: "land_use",
    datasetId: "property-domain",
  }),
  "data/property_resident_snapshot.json": Object.freeze({
    group: "land_use",
    datasetId: "property-resident",
  }),
  "data/zap_bbl_warehouse_lookup.json": Object.freeze({
    group: "land_use",
    datasetId: "zap-bbl",
  }),
  "data/meeting-geography-backfill/manifest.json": Object.freeze({
    group: "civic",
    datasetId: "address-geography-refresh",
  }),
  "data/agency_constellation_lookup.json": Object.freeze({
    group: "civic",
    datasetId: "agency-constellation",
  }),
  "data/agency_program_sites.json": Object.freeze({
    group: "civic",
    datasetId: "agency-program-sites",
  }),
  "data/community_board_budget_register.json": Object.freeze({
    group: "civic",
    datasetId: "community-board-budget-register",
  }),
  "data/community_board_geography_lookup.json": Object.freeze({
    group: "civic",
    datasetId: "community-board-geography",
  }),
  "data/official_cfb_influence_lookup.json": Object.freeze({
    group: "civic",
    datasetId: "official-cfb-influence",
  }),
  "data/person_votes_lookup.json": Object.freeze({
    group: "civic",
    datasetId: "official-roll-call-session",
  }),
  "data/people_organizations_read_model.json": Object.freeze({
    group: "civic",
    datasetId: "people-organizations",
  }),
  "data/person_hub_lookup.json": Object.freeze({
    group: "civic",
    datasetId: "person-hub",
  }),
  "data/rules_domain_observations.json": Object.freeze({
    group: "civic",
    datasetId: "rules-domain",
  }),
  "data/rules_semantic_lane.json": Object.freeze({
    group: "civic",
    datasetId: "rules-semantic-lane",
  }),
  "data/staffing_exams.json": Object.freeze({
    group: "civic",
    datasetId: "staffing-exams",
  }),
  "data/staffing_default_hires.json": Object.freeze({
    group: "civic",
    datasetId: "staffing-hires",
  }),
  "data/agency_obligations_lookup.json": Object.freeze({
    group: "procurement_catalog",
    datasetId: "agency-obligations",
  }),
  "data/agency_procurement_history.json": Object.freeze({
    group: "procurement_catalog",
    datasetId: "agency-procurement-history",
  }),
  "data/agency_procurement_history_by_agency.json": Object.freeze({
    group: "procurement_catalog",
    datasetId: "agency-procurement-history-by-agency",
  }),
  "data/city_record_pin_chain_warehouse_lookup.json": Object.freeze({
    group: "procurement_catalog",
    datasetId: "city-record-pin-chain",
  }),
  "data/money_procurement_agencies.json": Object.freeze({
    group: "procurement_catalog",
    datasetId: "contracts-agency-filter",
  }),
  "data/nycha_awarded_contracts_snapshot.json": Object.freeze({
    group: "procurement_catalog",
    datasetId: "contracts-nycha-awarded-contracts",
  }),
  "data/money_default_open.json": Object.freeze({
    group: "procurement_catalog",
    datasetId: "contracts-open",
  }),
  "data/money_open_solicitations.json": Object.freeze({
    group: "procurement_catalog",
    datasetId: "contracts-open-population",
  }),
  "data/analytics_performance_evidence.json": Object.freeze({
    group: "procurement_catalog",
    datasetId: "contracts-performance-evidence",
  }),
  "data/analytics_registered_contracts.json": Object.freeze({
    group: "procurement_catalog",
    datasetId: "contracts-registered",
  }),
  "data/money_resident_snapshot.json": Object.freeze({
    group: "procurement_catalog",
    datasetId: "contracts-resident-snapshot",
  }),
  "data/ocp_awards_warehouse_lookup.json": Object.freeze({
    group: "procurement_catalog",
    datasetId: "ocp-awards",
  }),
  "data/procurement_codes/naics-2022.json": Object.freeze({
    group: "procurement_catalog",
    datasetId: "procurement-codes-naics-2022",
  }),
  "data/procurement_codes/nyc-commodity-status.json": Object.freeze({
    group: "procurement_catalog",
    datasetId: "procurement-codes-nyc-commodity-directory",
  }),
  "data/procurement_evidence_capabilities.json": Object.freeze({
    group: "procurement_catalog",
    datasetId: "procurement-evidence-capabilities",
  }),
});

/**
 * Directories whose files are extra parts of one group member. A member
 * manifest binds each part as `{ path, sha256, bytes }`, with `path` relative
 * to `data/`.
 */
export const SERVED_PART_TARGETS = Object.freeze([
  Object.freeze({
    prefix: "data/shared_procurement_read_model/",
    group: "procurement",
    datasetId: "contracts-procurement-rows",
  }),
  Object.freeze({
    prefix: "data/procurement_browse_rows/",
    group: "procurement",
    datasetId: "contracts-procurement-query",
  }),
  Object.freeze({
    prefix: "data/procurement_documents/",
    group: "procurement",
    datasetId: "open-procurement-documents",
  }),
  Object.freeze({
    prefix: "data/community_board_meeting_index/",
    group: "meetings",
    datasetId: "community-board-meetings",
  }),
  Object.freeze({
    prefix: "data/shared_meeting_read_model/",
    group: "meetings",
    datasetId: "shared-meetings",
  }),
  Object.freeze({
    prefix: "data/irs_eo_bmf_ny/",
    group: "entity_geo",
    datasetId: "irs-eo-bmf-ny",
  }),
  Object.freeze({
    prefix: "data/nyc_sca_prequalified_firms/",
    group: "entity_geo",
    datasetId: "nyc-sca-prequalified-firms",
  }),
  Object.freeze({
    prefix: "data/nys_dol_contractor_registry/",
    group: "entity_geo",
    datasetId: "nys-dol-contractor-registry",
  }),
  Object.freeze({
    prefix: "data/sbs_certified_businesses/",
    group: "entity_geo",
    datasetId: "sbs-certified-businesses",
  }),
  Object.freeze({
    prefix: "data/parcel-spines/",
    group: "land_use",
    datasetId: "parcel-open-data-spines",
  }),
  Object.freeze({
    prefix: "data/meeting-geography-backfill/",
    group: "civic",
    datasetId: "address-geography-refresh",
  }),
  Object.freeze({
    prefix: "data/community_board_budget_register/",
    group: "civic",
    datasetId: "community-board-budget-register",
  }),
  Object.freeze({
    prefix: "data/analytics_registered_contracts/",
    group: "procurement_catalog",
    datasetId: "contracts-registered",
  }),
]);

const PART_ROOT = "data/";

function resolveServedTarget(servedPath) {
  const document = SERVED_PATH_TARGETS[servedPath];
  if (document) return { residualFamily: null, ...document, partPath: null };
  if (typeof servedPath !== "string") return null;
  const part = SERVED_PART_TARGETS.find((row) => servedPath.startsWith(row.prefix));
  return part
    ? { group: part.group, datasetId: part.datasetId, residualFamily: null, partPath: servedPath.slice(PART_ROOT.length) }
    : null;
}

async function readR2Bytes(obj) {
  try {
    if (typeof obj?.arrayBuffer === "function") return new Uint8Array(await obj.arrayBuffer());
    if (typeof obj?.text === "function") return new TextEncoder().encode(await obj.text());
    if (obj?.body instanceof Uint8Array) return obj.body;
    if (typeof obj?.body === "string") return new TextEncoder().encode(obj.body);
  } catch {
    return null;
  }
  return null;
}

function isBoundFile(file) {
  return Boolean(file) && SHA256_RE.test(file.sha256 || "") && Number.isInteger(file.bytes) && file.bytes >= 0;
}

async function readR2Json(obj) {
  if (!obj) return null;
  try {
    if (typeof obj.arrayBuffer === "function") {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await obj.arrayBuffer());
      return JSON.parse(text);
    }
    if (typeof obj.text === "function") {
      return JSON.parse(await obj.text());
    }
    if (typeof obj.json === "function") {
      return await obj.json();
    }
    if (typeof obj.body === "string") {
      return JSON.parse(obj.body);
    }
    if (obj.body instanceof Uint8Array) {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(obj.body));
    }
  } catch {
    return null;
  }
  return null;
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Read one content-addressed object and verify its own digest before parsing.
 * Returns `{ json }`, `{ missing: true }` or `{ corrupt: true }`.
 */
async function readVerifiedR2Json(bucket, key, expectedSha256) {
  const obj = await bucket.get(key);
  if (!obj) return { missing: true };
  const bytes = await readR2Bytes(obj);
  if (!bytes || await sha256Hex(bytes) !== expectedSha256) return { corrupt: true };
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { json: JSON.parse(text) };
  } catch {
    return { corrupt: true };
  }
}

const RESIDUAL_ENVELOPE_RE =
  /^\{"schema":"cityscroll\.residual_release_member\.v1","release_family":"([a-z0-9-]+)","path":"([A-Za-z0-9_./-]+)","observed_at":"([0-9TZ:.-]+)","payload":/;
const RESIDUAL_ENVELOPE_SCAN_BYTES = 1024;
const CLOSING_BRACE = 0x7d;

/**
 * A residual member is its site document inside a small envelope:
 * `{schema, release_family, path, observed_at, payload}`, in that order. The
 * reader checks the envelope names this family and this document, then returns
 * the payload's own bytes without parsing them, so a large document costs one
 * copy and the served bytes are exactly what the producer serialized. Any
 * other shape returns `null`.
 */
export function residualPayloadBytes(bytes, { family, servedPath }) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 2 || bytes[bytes.length - 1] !== CLOSING_BRACE) return null;
  const scanned = bytes.subarray(0, Math.min(bytes.length, RESIDUAL_ENVELOPE_SCAN_BYTES));
  // Latin-1 maps one byte to one character, so the match length is a byte offset.
  const match = RESIDUAL_ENVELOPE_RE.exec(new TextDecoder("latin1").decode(scanned));
  if (!match || match[1] !== family || match[2] !== `site/${servedPath}`) return null;
  const payload = bytes.subarray(match[0].length, bytes.length - 1);
  return payload.length > 0 ? payload : null;
}

function isValidGroupHead(head, channel, group) {
  const required = GROUP_REQUIRED_MEMBERS[group];
  return Boolean(
    required &&
    head &&
    typeof head === "object" &&
    !Array.isArray(head) &&
    head.schema === PRODUCTION_HEAD_SCHEMA &&
    head.namespace === channel &&
    head.group_name === group &&
    typeof head.group_id === "string" &&
    head.group_id.length > 0 &&
    SHA256_RE.test(head.descriptor_sha256 || "") &&
    Number.isInteger(head.generation) &&
    head.generation >= 1 &&
    Number.isInteger(head.epoch) &&
    head.epoch >= 1 &&
    head.members &&
    typeof head.members === "object" &&
    required.every((memberId) => typeof head.members[memberId] === "string" && head.members[memberId].length > 0),
  );
}

/**
 * True when an installed delivery receipt names exactly the served head, the
 * same rule Data's reader applies before selecting a Data-published group.
 * A missing, malformed, fixture, merge, or different-head receipt keeps the
 * reader on the incumbent route.
 */
export function receiptNamesProductionHead(receipt, head, group) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return false;
  if (receipt.schema !== PROCUREMENT_DELIVERY_RECEIPT_SCHEMA) return false;
  if (receipt.source !== "installed" || receipt.installed !== true) return false;
  if (receipt.group !== group) return false;
  if (receipt.fixture === true || receipt.merge === true || receipt.skipped === true) return false;
  if (!COMMIT_RE.test(receipt.producer || "") || !COMMIT_RE.test(receipt.app || "")) return false;
  if (receipt.producer === receipt.app) return false;
  if (receipt.group_id !== undefined && receipt.group_id !== head.group_id) return false;
  if (receipt.generation !== head.group_id) return false;
  if (receipt.producer !== head.producer_commit) return false;
  if (receipt.descriptor !== head.descriptor_sha256) return false;
  if (receipt.publication !== undefined && receipt.publication !== head.descriptor_sha256) return false;
  const required = GROUP_REQUIRED_MEMBERS[group] || [];
  if (!Array.isArray(receipt.members) || !required.every((memberId) => receipt.members.includes(memberId))) return false;
  if (!Number.isInteger(receipt.epoch) || receipt.epoch < 2) return false;
  return Number.isInteger(head.epoch) && head.epoch >= receipt.epoch;
}

async function productionHeadProofAccepted(env, channel, group, head) {
  if (!PROOF_HEAD_GROUPS.has(group)) return true;
  const proofObj = await env.DATA_PLANE.get(productionProofKey(channel, group));
  if (!proofObj) return false;
  const receipt = await readR2Json(proofObj);
  return receiptNamesProductionHead(receipt, head, group);
}

function ifNoneMatchMatches(request, etag) {
  const header = request.headers.get("if-none-match");
  return Boolean(header && header.split(",").map((tag) => tag.trim()).includes(etag));
}

function missingObjectResponse(details) {
  return Response.json(
    { error: "data_plane_object_missing", ...details },
    { status: 503, headers: NO_STORE },
  );
}

function releaseUnavailableResponse(servedPath, group) {
  return Response.json(
    { error: "data_plane_release_unavailable", state: "unavailable", group, served_path: servedPath },
    { status: 503, headers: NO_STORE },
  );
}

function notFoundResponse(error, extra = {}) {
  return Response.json({ error, ...extra }, { status: 404, headers: NO_STORE });
}

/**
 * Serve fenced release-group datasets and their bound companion part files from
 * `${channel}/heads/<group>.json` when a valid promoted head exists; otherwise
 * return `null` so the caller falls back cleanly to the channel manifest or
 * static Pages. A head is used only when it names every required member of its
 * group, so a group's files move together.
 *
 * A part is a file bound in its member manifest's `parts` list, so a member
 * and its parts are one generation: with a verified head, a part path is
 * answered from that head or not at all, and never from the channel route an
 * earlier generation left behind.
 *
 * A `procurement` head is used only while its stored installed delivery
 * receipt at `${channel}/proofs/procurement.json` names it. Without that
 * receipt every procurement path, parts included, keeps the incumbent route,
 * so App readers do not move before the delivery proof selects the group.
 *
 * Groups with no incumbent route (`facility_history`) always answer on their
 * served path: a missing or invalid head is an explicit unavailable state,
 * never a fall-through to the static mirror, and their referenced objects are
 * re-verified against the recorded digests before serving.
 */
export async function handleProductionHeadDataRequest(request, env, servedPath) {
  const target = resolveServedTarget(servedPath);
  if (!target) return null;

  const { group, datasetId, partPath, residualFamily } = target;
  // A residual family is read from its head only while its switch names it.
  if (residualFamily && !readsResidualFamilyFromDataPlane(env, residualFamily)) return null;
  const claimed = HEAD_CLAIMED_GROUPS.has(group);
  const verified = VERIFIED_OBJECT_GROUPS.has(group);
  const channel = env.DATA_PLANE_CHANNEL || "production";
  const headObj = await env.DATA_PLANE.get(`${channel}/heads/${group}.json`);
  if (!headObj) return claimed ? releaseUnavailableResponse(servedPath, group) : null;

  const head = await readR2Json(headObj);
  if (!isValidGroupHead(head, channel, group)) {
    return claimed ? releaseUnavailableResponse(servedPath, group) : null;
  }
  if (!await productionHeadProofAccepted(env, channel, group, head)) {
    return claimed ? releaseUnavailableResponse(servedPath, group) : null;
  }

  const releaseId = head.members[datasetId];
  let descriptor;
  if (verified) {
    const loaded = await readVerifiedR2Json(env.DATA_PLANE, `${channel}/objects/${head.descriptor_sha256}`, head.descriptor_sha256);
    if (!loaded.json) {
      return missingObjectResponse({
        served_path: servedPath,
        group,
        generation: head.generation,
        ...(loaded.corrupt ? { problem: "digest_mismatch" } : {}),
      });
    }
    descriptor = loaded.json;
  } else {
    descriptor = await readR2Json(await env.DATA_PLANE.get(`${channel}/objects/${head.descriptor_sha256}`));
  }
  const named = Array.isArray(descriptor?.members)
    ? descriptor.members.find((row) => row?.dataset_id === datasetId && row?.release_id === releaseId)
    : null;
  const member = named && SHA256_RE.test(named.manifest_sha256 || "") ? named : null;
  if (!descriptor || descriptor.group_name !== group || descriptor.group_id !== head.group_id || !member) {
    return missingObjectResponse({ served_path: servedPath, group, generation: head.generation });
  }

  let manifest;
  if (verified) {
    const loaded = await readVerifiedR2Json(env.DATA_PLANE, `${channel}/objects/${member.manifest_sha256}`, member.manifest_sha256);
    if (!loaded.json) {
      return missingObjectResponse({
        served_path: servedPath,
        group,
        generation: head.generation,
        ...(loaded.corrupt ? { problem: "digest_mismatch" } : {}),
      });
    }
    manifest = loaded.json;
  } else {
    manifest = await readR2Json(await env.DATA_PLANE.get(`${channel}/objects/${member.manifest_sha256}`));
  }
  if (!manifest || manifest.dataset_id !== datasetId || !isBoundFile(manifest.file)) {
    return missingObjectResponse({ served_path: servedPath, group, generation: head.generation });
  }
  if (residualFamily && manifest.schema !== RESIDUAL_MEMBER_SCHEMA) {
    return missingObjectResponse({ served_path: servedPath, group, generation: head.generation });
  }

  let file = manifest.file;
  if (partPath !== null) {
    // A manifest without `parts` binds none; any other non-list is unreadable.
    if (manifest.parts !== undefined && !Array.isArray(manifest.parts)) {
      return missingObjectResponse({ served_path: servedPath, group, generation: head.generation });
    }
    const named = (manifest.parts || []).filter((part) => part?.path === partPath);
    if (named.length === 0) {
      return notFoundResponse("data_plane_part_not_in_head", {
        served_path: servedPath,
        group,
        generation: head.generation,
      });
    }
    if (named.length !== 1 || !isBoundFile(named[0])) {
      return missingObjectResponse({ served_path: servedPath, group, generation: head.generation });
    }
    file = named[0];
  }

  // The envelope's digest identifies the payload too; the suffix keeps the two
  // byte sequences from sharing a validator.
  const etag = residualFamily ? `"${file.sha256}-payload"` : `"${file.sha256}"`;
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    etag,
    // The payload length is known only after the envelope is read.
    ...(residualFamily ? {} : { "content-length": String(file.bytes) }),
    "cache-control": "public, max-age=60, stale-while-revalidate=300",
    "access-control-allow-origin": "*",
    "x-cityscroll-data-plane": "r2-group-head",
    "x-cityscroll-data-release": `${datasetId}@${member.release_id}`,
    "x-cityscroll-group-generation": String(head.generation),
    "x-cityscroll-group-epoch": String(head.epoch),
  });

  if (ifNoneMatchMatches(request, etag)) {
    return new Response(null, { status: 304, headers });
  }
  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }

  const blob = await env.DATA_PLANE.get(`${channel}/objects/${file.sha256}`);
  if (!blob) {
    return missingObjectResponse({ served_path: servedPath, group, generation: head.generation });
  }
  if (residualFamily) {
    const stored = await readR2Bytes(blob);
    // The length bound in the manifest rules out a cut-off object, which could
    // otherwise still end in a closing brace.
    const payload = stored?.length === file.bytes
      ? residualPayloadBytes(stored, { family: residualFamily, servedPath })
      : null;
    if (!payload) {
      return missingObjectResponse({ served_path: servedPath, group, generation: head.generation });
    }
    headers.set("content-length", String(payload.length));
    return new Response(payload, { status: 200, headers });
  }
  if (verified) {
    const stored = await readR2Bytes(blob);
    if (!stored || stored.length !== file.bytes || await sha256Hex(stored) !== file.sha256) {
      return missingObjectResponse({
        served_path: servedPath,
        group,
        generation: head.generation,
        problem: "digest_mismatch",
      });
    }
    return new Response(stored, { status: 200, headers });
  }
  return new Response(blob.body, { status: 200, headers });
}

export const handleCheckbookProductionHeadDataRequest = handleProductionHeadDataRequest;

/**
 * Serve `/data/releases/public/<group>/head.json` and referenced immutable
 * `/data/releases/public/<group>/objects/<sha256>` blobs for independent
 * origin readback. Always returns a Response for matching paths so reads stay
 * inside the reserved release namespace and never fall through to Pages.
 */
export async function handlePublicGroupReleaseRead(request, env, servedPath) {
  if (!servedPath?.startsWith("data/releases/public/")) return null;

  const channel = env.DATA_PLANE_CHANNEL || "production";
  const headMatch = /^data\/releases\/public\/([a-z][a-z0-9_-]*)\/head\.json$/.exec(servedPath);
  if (headMatch && Object.hasOwn(GROUP_REQUIRED_MEMBERS, headMatch[1])) {
    const group = headMatch[1];
    const headObj = await env.DATA_PLANE.get(`${channel}/heads/${group}.json`);
    if (!headObj) return notFoundResponse("no_active_group", { group });
    const headers = new Headers({
      "content-type": "application/json; charset=utf-8",
      ...NO_STORE,
    });
    if (request.method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }
    return new Response(headObj.body, { status: 200, headers });
  }

  const objectPrefix = /^data\/releases\/public\/([a-z][a-z0-9_-]*)\/objects\/([^/]+)$/.exec(servedPath);
  if (!objectPrefix || !Object.hasOwn(GROUP_REQUIRED_MEMBERS, objectPrefix[1])) return null;
  const [, group, sha256] = objectPrefix;
  if (!SHA256_RE.test(sha256)) {
    return new Response("Invalid object digest", { status: 400 });
  }

  const headObj = await env.DATA_PLANE.get(`${channel}/heads/${group}.json`);
  const head = await readR2Json(headObj);
  if (!head || head.group_name !== group) {
    return notFoundResponse("no_active_group", { group });
  }
  const referenced =
    sha256 === head.descriptor_sha256 ||
    (Array.isArray(head.objects) && head.objects.some((item) => item?.sha256 === sha256));
  if (!referenced) {
    return notFoundResponse("object_not_in_head", { group, sha256 });
  }

  const blob = await env.DATA_PLANE.get(`${channel}/objects/${sha256}`);
  if (!blob) {
    return missingObjectResponse({ group, sha256 });
  }
  const etag = `"${sha256}"`;
  const headers = new Headers({
    "content-type": "application/octet-stream",
    etag,
    "cache-control": "public, max-age=31536000, immutable",
    "access-control-allow-origin": "*",
  });
  if (ifNoneMatchMatches(request, etag)) {
    return new Response(null, { status: 304, headers });
  }
  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  return new Response(blob.body, { status: 200, headers });
}
