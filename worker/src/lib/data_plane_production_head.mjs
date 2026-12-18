/**
 * Served read path for fenced `production/heads/<group>.json` release heads.
 *
 * Keeps incumbent `channels/<channel>.json` routing (and Pages fallback)
 * untouched until a valid release head exists under
 * `${channel}/heads/<group>.json`, and exposes bounded public readback routes
 * under `/data/releases/public/` for independent origin verification without
 * changing the deployed Worker build.
 */

export const PRODUCTION_HEAD_SCHEMA = "cityscroll.release_group_head.v1";

const SHA256_RE = /^[a-f0-9]{64}$/;
const NO_STORE = {
  "cache-control": "no-store",
  "access-control-allow-origin": "*",
};

const GROUP_REQUIRED_MEMBERS = Object.freeze({
  checkbook: Object.freeze(["contracts-payments"]),
  land_catalog: Object.freeze(["land-project-catalog", "zap-projects", "land-default"]),
  procurement: Object.freeze(["contracts-award-links", "contracts-procurement-rows"]),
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
  "data/analytics_payments.json": Object.freeze({
    group: "checkbook",
    datasetId: "contracts-payments",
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
  if (document) return { ...document, partPath: null };
  if (typeof servedPath !== "string") return null;
  const part = SERVED_PART_TARGETS.find((row) => servedPath.startsWith(row.prefix));
  return part
    ? { group: part.group, datasetId: part.datasetId, partPath: servedPath.slice(PART_ROOT.length) }
    : null;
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
 */
export async function handleProductionHeadDataRequest(request, env, servedPath) {
  const target = resolveServedTarget(servedPath);
  if (!target) return null;

  const { group, datasetId, partPath } = target;
  const channel = env.DATA_PLANE_CHANNEL || "production";
  const headObj = await env.DATA_PLANE.get(`${channel}/heads/${group}.json`);
  if (!headObj) return null;

  const head = await readR2Json(headObj);
  if (!isValidGroupHead(head, channel, group)) return null;

  const releaseId = head.members[datasetId];
  const descriptorObj = await env.DATA_PLANE.get(`${channel}/objects/${head.descriptor_sha256}`);
  const descriptor = await readR2Json(descriptorObj);
  const member = Array.isArray(descriptor?.members)
    ? descriptor.members.find((row) =>
      row?.dataset_id === datasetId &&
      row?.release_id === releaseId &&
      SHA256_RE.test(row?.manifest_sha256 || ""))
    : null;
  if (!descriptor || descriptor.group_name !== group || descriptor.group_id !== head.group_id || !member) {
    return missingObjectResponse({ served_path: servedPath, group, generation: head.generation });
  }

  const manifestObj = await env.DATA_PLANE.get(`${channel}/objects/${member.manifest_sha256}`);
  const manifest = await readR2Json(manifestObj);
  if (!manifest || manifest.dataset_id !== datasetId || !isBoundFile(manifest.file)) {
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

  const etag = `"${file.sha256}"`;
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    etag,
    "content-length": String(file.bytes),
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
