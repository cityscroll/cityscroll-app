/**
 * Pure builders for district_activity precompute (cs-geo-04).
 *
 * Rolls located civic events into per-area per-lens counts using the
 * committed boundary layer (point-in-polygon) and per-lens location extractors.
 * No live GIS at render time — the artifact is the source of truth for the map.
 *
 * Lenses:
 *   land     — admitted catalog rows: publisher community_district (+ optional
 *              council) retained separately; public NTA slots come only from the
 *              shared land_place_membership index (published_project_lot)
 *   property — geometry / addresses → point-in-polygon
 *   meetings — affectedAreaFromRow (title + body) + stamped affected_area
 *   rules    — ruleLocationFromRow + stamped rule_location / affected_area
 *   money    — publisher district fields, coords → PIP, optional place stamp
 */

import {
  emptyLensCounts,
  DISTRICT_ACTIVITY_SCHEMA,
  boroughFromCommunityId,
} from "../../site/map_exploration.mjs";
import {
  normalizeCommunityDistrictId,
  normalizeCouncilDistrictId,
  resolveCommunityDistrict,
  resolveCouncilDistrict,
} from "../../site/council_district_lookup.mjs";
import {
  affectedAreaFromRow,
  meetingPlaceFromRow,
} from "../../worker/src/lib/hearings.mjs";
import { ruleLocationFromRow } from "../../site/rule_location.mjs";
import { meetingEntryKind } from "../../site/meeting_object_contract.mjs";
import {
  boroughsIn,
  communityBoardSignals,
  plainText,
  withoutMailingAddressPlaces,
} from "../../site/location_extract.mjs";
import {
  placeFromDerivations,
  compactDerivationStamp,
  isVirtualOnlyText,
} from "../../site/location_derivation.mjs";
import {
  meetingSourceUrl,
  normalizeMeetingOrigin,
} from "../../site/meeting_origin.mjs";
import {
  geocodeFromPlaceOrRow,
} from "../../site/civic_address_geocode.mjs";
import {
  GEOGRAPHY_BOROUGH_IDS,
  GEOGRAPHY_COMMUNITY_DISTRICT_IDS,
  GEOGRAPHY_COUNCIL_DISTRICT_IDS,
  formatSubjectRef,
  geographySubjectRef,
  makeSubjectLink,
} from "../../worker/src/lib/subject_registry.mjs";
import { buildNearYouExplanationCandidates } from "../../site/near_you_explanation_path.mjs";
import {
  buildCommunityDistrictCouncilIntersectsIndex,
  communityBoardIdForMeeting,
  communityDistrictIdFromBoardOntology,
  councilDistrictsIntersectingCommunity,
} from "../../site/community_board_geography.mjs";
import { resolveCivicGeographies } from "../../site/civic_geography.mjs";
import {
  classifyLocationEvidence,
  locationEvidenceTierForExactPlace,
  summarizeLocationEvidenceTiers,
} from "../../site/location_evidence_tier.mjs";
import {
  CIVIC_GEOGRAPHY_LAYERS,
  civicGeographyKey,
  civicGeographyLayer,
} from "../../site/civic_geography_registry.mjs";
import {
  LAND_PLACE_ASSOCIATION_KIND,
  LAND_PLACE_MEMBERSHIP_SCHEMA,
  landPlaceLayerCoverage,
} from "../../site/land_place_membership.mjs";

export { DISTRICT_ACTIVITY_SCHEMA };

/** Placement method for NTA slots materialized from land_place_membership. */
export const LAND_PLACE_MEMBERSHIP_METHOD = LAND_PLACE_ASSOCIATION_KIND;

/** Council supplement from definitional CD∩council intersects (not centroid PIP). */
export const CD_INTERSECTS_COUNCIL_METHOD = "cd_intersects_council";

export const GEOGRAPHY_SUBJECT_GRAPH_SCHEMA = "cityscroll.geography_subjects.v1";
export const GEOGRAPHY_LOCATION_METHOD = "district_activity_placement_v1";
export const GEOGRAPHY_LOCATION_METHOD_VERSION = "1.0.0";

const LENSES = ["land", "property", "rules", "meetings", "money"];
export const NEAR_YOU_PUBLIC_GEOGRAPHY_TYPES = Object.freeze(CIVIC_GEOGRAPHY_LAYERS
  .filter((definition) => definition.declared_uses.includes("near_you_scope"))
  .map((definition) => definition.type));

const BOROUGH_GEOGRAPHY_IDS = Object.freeze({
  Manhattan: "1",
  Bronx: "2",
  Brooklyn: "3",
  Queens: "4",
  "Staten Island": "5",
});

function locationRoleForRecord(lens, basis) {
  if (lens === "land") return "project_geometry";
  if (lens === "property") return "property_affected";
  if (lens === "money") return "place_of_performance";
  if (lens === "meetings" && basis === "Venue / logistics") return "venue";
  // Subject-property resident copy ("About 461 Coney Island Avenue") keeps the
  // matter role; do not collapse it into board jurisdiction.
  if (lens === "meetings" && (basis === "Matter place" || /^About\s/i.test(String(basis || "")))) {
    return "matter";
  }
  return "subject_affected_area";
}

/** Resident appearance label for an admitted subject-property address. */
export function aboutSubjectPropertyLabel(address) {
  const text = compactText(address, 160);
  return text ? `About ${text}` : null;
}

function localityForSlot(lens, slot) {
  const place = compactRecordBasis(lens, [slot]);
  const locationRole = slot.location_role || locationRoleForRecord(lens, place.basis);
  const associationKind = slot.association_kind ? String(slot.association_kind) : null;
  return {
    location_role: locationRole,
    basis: place.basis,
    method: place.method || slot.geography_method || slot.method || "structured_bag",
    confidence: place.confidence,
    association_kind: associationKind,
    provenance: {
      placement_method: slot.geography_method || slot.method || "structured_bag",
      source_method: slot.source_method || null,
      confidence_tier: slot.confidence_tier || place.confidence,
      ...(associationKind ? { association_kind: associationKind } : {}),
    },
  };
}

function featureForMatch(layer, id) {
  return layer?.features?.find((feature) => String(feature?.id) === String(id)) || null;
}

function genericMatchFromSlot(type, id, slot, layerByType, place) {
  const key = civicGeographyKey(type, id);
  if (!key) return null;
  const layer = layerByType.get(type);
  const feature = featureForMatch(layer, id);
  const definition = civicGeographyLayer(type);
  return {
    key,
    type,
    id: String(id),
    label: String(feature?.label || id),
    class: definition?.class || null,
    relation: "located_in",
    method: place.method || slot.geography_method || slot.method || "structured_bag",
    source_id: layer?.source?.contract_id || definition?.source?.contract_id || null,
    boundary_vintage: layer?.vintage?.id || null,
    location_role: place.location_role,
    basis: place.basis,
    confidence: place.confidence,
    ...(place.association_kind ? { association_kind: place.association_kind } : {}),
    provenance: place.provenance,
  };
}

/** Project one domain placement into registry-declared geography identities. */
function geographiesForSlots(lens, slots, geographyLayers) {
  const placeBasis = compactRecordBasis(lens, slots);
  const preferredSlot = (slots || []).find((slot) => slot?.location_role === "venue")
    || (slots || []).find((slot) => slot?.location_role === "matter")
    || (slots || [])[0]
    || {};
  const place = {
    ...localityForSlot(lens, slots[0] || {}),
    ...placeBasis,
    method: placeBasis.method || localityForSlot(lens, slots[0] || {}).method,
  };
  // Keep the admitting role from the preferred slot; basis text alone must not
  // rewrite a subject-property edge into venue or board jurisdiction.
  place.location_role = preferredSlot.location_role
    || locationRoleForRecord(lens, place.basis);
  const layerByType = new Map((geographyLayers || []).map((layer) => [layer?.type, layer]));
  const matches = new Map();
  for (const slot of slots || []) {
    if (isCitywidePlacement(slot) || isVirtualPlacement(slot)) continue;
    const route = geographyPlacementDecision(slot);
    const locality = localityForSlot(lens, slot);
    const add = (match) => {
      if (!match?.key || matches.has(match.key)) return;
      matches.set(match.key, { ...match, visibility: route.decision });
    };
    const point = slot.point;
    if (Number.isFinite(Number(point?.lat)) && Number.isFinite(Number(point?.lon))) {
      const resolved = resolveCivicGeographies(point.lat, point.lon, {
        types: NEAR_YOU_PUBLIC_GEOGRAPHY_TYPES,
        layerData: geographyLayers,
      });
      for (const match of resolved.matches) {
        add({
          ...match,
          relation: "located_in",
          location_role: locality.location_role,
          basis: locality.basis,
          method: locality.method,
          confidence: locality.confidence,
          provenance: locality.provenance,
        });
      }
    }
    const boroughId = BOROUGH_GEOGRAPHY_IDS[slot.borough];
    add(genericMatchFromSlot("borough", boroughId, slot, layerByType, locality));
    add(genericMatchFromSlot("community_district", slot.community, slot, layerByType, locality));
    add(genericMatchFromSlot("council_district", slot.council, slot, layerByType, locality));
    if (slot.nta2020) {
      add(genericMatchFromSlot("nta2020", slot.nta2020, slot, layerByType, locality));
    }
    if (slot.police_precinct) {
      add(genericMatchFromSlot("police_precinct", slot.police_precinct, slot, layerByType, locality));
    }
  }
  return {
    ...place,
    geographies: [...matches.values()].sort((left, right) => left.key.localeCompare(right.key)),
  };
}

function emptyItemLensSets() {
  return Object.fromEntries(LENSES.map((lens) => [lens, new Set()]));
}

function sortedItemIds(values) {
  return [...(values || [])].map(String).sort();
}

function compactText(value, max = 240) {
  return plainText(value == null ? "" : String(value)).replace(/\s+/g, " ").trim().slice(0, max);
}

function compactRecordBasis(lens, slots) {
  if (!Array.isArray(slots) || !slots.length) {
    return { basis: "No place signal", confidence: "unknown", method: null };
  }
  // Prefer an admitted venue / matter slot for the compact record basis when dual
  // board-jurisdiction + venue placements coexist; board coverage stays on its own edge.
  const preferred = slots.find((slot) => slot.location_role === "venue")
    || slots.find((slot) => slot.location_role === "matter")
    || slots[0]
    || {};
  const method = preferred.method || null;
  // Single canonical classification (PS-04): the same threshold/method rules every other
  // location-evidence caller uses, not a copy local to this map-assembly step.
  const confidence = classifyLocationEvidence({
    method,
    confidence: preferred.confidence,
    confidence_tier: preferred.confidence_tier,
  });
  if (slots.some((slot) => isVirtualPlacement(slot))) {
    return { basis: "Virtual", confidence, method: method || "virtual_only" };
  }
  if (slots.some((slot) => isCitywidePlacement(slot))) {
    return { basis: "Citywide", confidence, method: method || "citywide" };
  }
  // Subject-property memberships share the parcel_membership method with venues;
  // role decides the resident basis so a matter edge never reads as venue logistics.
  if (preferred.location_role === "matter" && lens === "meetings") {
    return {
      basis: aboutSubjectPropertyLabel(preferred.original_address) || "Matter place",
      confidence,
      method,
    };
  }
  if (preferred.location_role === "venue"
    || (preferred.location_role !== "matter"
      && ["venue_line", "venue_column", "civic_address_pip", "parcel_membership", "accepted_exact_parcel_membership"].includes(method))) {
    if (lens === "meetings") {
      return { basis: "Venue / logistics", confidence, method };
    }
  }
  if (method === "community_board_ontology") {
    return { basis: "Community board district", confidence, method };
  }
  // A method too low-specificity to back an exact place claim (agency HQ pin, vendor mailing
  // address, district centroid) is always "Weak fallback" regardless of its raw tier.
  if (locationEvidenceTierForExactPlace({ method, confidence_tier: confidence }) === "weak") {
    return { basis: "Weak fallback", confidence: "weak", method };
  }
  if (["venue_line", "venue_column", "civic_address_pip"].includes(method) && lens === "meetings") {
    return { basis: "Venue / logistics", confidence, method };
  }
  if (lens === "meetings" && /^matter_/.test(method || "")) {
    return {
      basis: aboutSubjectPropertyLabel(preferred.original_address) || "Matter place",
      confidence,
      method,
    };
  }
  return { basis: "Affected area", confidence, method };
}

function isCitywidePlacement(slot) {
  return slot?.bucket === "citywide"
    || slot?.borough === "Citywide"
    || ["citywide", "citywide_phrase", "rule_default_citywide"].includes(slot?.method);
}

function isVirtualPlacement(slot) {
  return slot?.bucket === "virtual"
    || slot?.borough === "Virtual"
    || slot?.method === "virtual_only";
}

const WEAK_GEOGRAPHY_METHODS = new Set(["agency_hq", "vendor_address", "vendor_place"]);
export const PUBLIC_GEOGRAPHY_PLACEMENT_METHODS = Object.freeze([
  "accepted_exact_parcel_membership",
  "agency_borough",
  "agency_community_board",
  "agency_service_area",
  "cd_intersects_council",
  "civic_address_pip",
  "classic_affected_area",
  "community_board",
  "community_board_ontology",
  "coordinates_pip",
  "hearing_matter",
  "host_jurisdiction_relation",
  "matter_address",
  "matter_body_borough",
  "matter_body_place",
  "matter_site_line",
  "matter_title_place",
  "neighborhood_place",
  "parcel_membership",
  "published_project_lot",
  "publisher_council",
  "publisher_district",
  "rule-scope",
  "service_borough",
  "stamped",
  "structured_bag",
  "title_borough",
  "venue_column",
  "venue_line",
]);
const PUBLIC_GEOGRAPHY_METHOD_SET = new Set(PUBLIC_GEOGRAPHY_PLACEMENT_METHODS);

// The subject graph covers the 59 regular community districts. The boundary
// layer also carries special/joint-interest areas; retain those typed matches
// in records, but map their activity membership to registered borough/council
// subjects instead of emitting an unregistered community-district edge.
function regularCommunityDistrictId(value) {
  const normalized = normalizeCommunityDistrictId(value);
  return normalized && geographySubjectRef("community-district", normalized)
    ? normalized
    : null;
}

/** Route a district-activity placement without confusing geometric precision with semantic strength. */
export function geographyPlacementDecision(slot = {}) {
  const method = String(slot.method || "").trim();
  const sourceMethod = String(slot.source_method || "").trim();
  if (method === "agency_hq" || sourceMethod === "agency_hq") {
    return { decision: "evidence_only", reason: "weak_agency_hq_fallback" };
  }
  if ([method, sourceMethod].some((value) => value.startsWith("vendor_") || WEAK_GEOGRAPHY_METHODS.has(value))) {
    return { decision: "evidence_only", reason: "weak_vendor_fallback" };
  }
  const confidenceTier = classifyLocationEvidence({
    method,
    confidence: slot.confidence,
    confidence_tier: slot.confidence_tier,
  });
  if (confidenceTier === "weak") {
    return { decision: "evidence_only", reason: "weak_placement_confidence" };
  }
  const effectiveMethod = method || "structured_bag";
  if (!PUBLIC_GEOGRAPHY_METHOD_SET.has(effectiveMethod)) {
    return { decision: "evidence_only", reason: "unsupported_placement_method" };
  }
  return { decision: "public", reason: "deterministic_or_structured_placement" };
}

function geographySubjectNodes() {
  const boroughNames = {
    bronx: "Bronx",
    brooklyn: "Brooklyn",
    manhattan: "Manhattan",
    queens: "Queens",
    "staten-island": "Staten Island",
  };
  return [
    ...GEOGRAPHY_BOROUGH_IDS.map((id) => ({
      subject_ref: geographySubjectRef("borough", id),
      kind: "borough",
      id,
      label: boroughNames[id],
    })),
    ...GEOGRAPHY_COMMUNITY_DISTRICT_IDS.map((id) => ({
      subject_ref: geographySubjectRef("community-district", id),
      kind: "community-district",
      id,
      label: `Community District ${id}`,
    })),
    ...GEOGRAPHY_COUNCIL_DISTRICT_IDS.map((id) => ({
      subject_ref: geographySubjectRef("council-district", id),
      kind: "council-district",
      id,
      label: `Council District ${id}`,
    })),
  ];
}

/** Compact public facts embedded beside the exact membership index for static rendering. */
export function compactDistrictRecord(lens, row = {}, slots = []) {
  const meetingId = compactText(row.meeting_id, 1000);
  const id = compactText(row.request_id || row.project_id || row.id || meetingId, 1000);
  if (!id) return null;
  const type = lens === "meetings" && row.source_system === "community_board"
    ? "Community board meeting"
    : compactText(
      row.type_of_notice_description || row.public_status || row.project_status || "Record",
      100,
    );
  const fallbackTitle = lens === "money" && row.pin
    ? `${type || "Contract"} ${compactText(row.pin, 80)}`
    : `${type || lens} ${id}`;
  const title = compactText(row.short_title || row.title || row.project_name || fallbackTitle, 240);
  const agency = compactText(
    row.agency_name || row.agency || row.primary_applicant || "",
    160,
  ) || null;
  const date = compactText(
    row.event_date || row.current_milestone_date || row.start_date || row.noticed_date || "",
    40,
  ) || null;
  const status = compactText(row.current_milestone || row.project_status || row.disposition_stage || "", 120) || null;
  const place = compactRecordBasis(lens, slots);
  const record = {
    id,
    title,
    agency,
    type: type || null,
    date,
    status,
    basis: place.basis,
    confidence: place.confidence,
    basis_method: place.method,
    route: lens === "land"
      ? `/#land/${encodeURIComponent(id)}`
      : lens === "meetings" && meetingId && !row.request_id
        ? `/meetings/${encodeURIComponent(meetingId)}`
        : `/#notice/${encodeURIComponent(id)}`,
  };
  if (lens === "land") {
    record.actions = compactText(row.actions, 160) || null;
    record.regulatory_effect = compactText(row.regulatory_effect, 40) || "unknown";
    record.regulatory_effect_confidence = compactText(row.regulatory_effect_confidence, 20) || "unknown";
    if (row.regulatory_effect_basis && typeof row.regulatory_effect_basis === "object") {
      record.regulatory_effect_basis = row.regulatory_effect_basis;
    }
  }
  if (lens === "meetings") {
    record.meeting_origin = normalizeMeetingOrigin(row);
    record.source_url = meetingSourceUrl(row, record.meeting_origin);
    record.placement_methods = [...new Set([
      ...(Array.isArray(row.affected_area?.derivation?.methods)
        ? row.affected_area.derivation.methods : []),
      ...slots.flatMap((slot) => [slot.source_method, slot.method]),
    ].filter(Boolean))];
    // Lean venue identity for local list cards; point method/vintage stay optional.
    const venueAddress = compactText(
      row.venue?.address
        || row.location_memberships?.find?.((m) => m?.role === "venue")?.provenance?.source_path?.original_address
        || "",
      240,
    );
    const venueName = compactText(row.venue?.name || "", 160);
    if (venueAddress) record.venue_address = venueAddress;
    if (venueName) record.venue_name = venueName;
    // Subject-property address is separate from the venue: same cache/membership
    // pipeline, distinct display basis and search text.
    const subjectAddress = compactText(
      row.location_memberships?.find?.((m) => m?.role === "subject_property")?.provenance?.source_path?.original_address
        || row.location_assertions?.find?.((a) => a?.role === "subject_property")?.original_address
        || row.agenda_subject_places?.[0]?.original_address
        || "",
      240,
    );
    if (subjectAddress) record.subject_address = subjectAddress;
  }
  return record;
}

/**
 * Synthetic warehouse fixture rows (WH-01 sample / ER offline seed) must not
 * pollute map density. Product demos use real City Record request_ids; FIX* ids
 * are offline-only and have no place signal by construction.
 *
 * @param {object} row
 * @returns {boolean}
 */
export function isSyntheticWarehouseFixtureRow(row = {}) {
  const id = String(row?.request_id || row?.id || "").trim();
  if (/^FIX\d+/i.test(id)) return true;
  const vendor = String(row?.vendor_name || "").trim();
  if (/^FIXTURE\s+VENDOR\b/i.test(vendor)) return true;
  const pin = String(row?.pin || "").trim();
  if (/^PIN-FIXTURE-/i.test(pin)) return true;
  return false;
}

/**
 * Agency Rules public hearings that land in the meetings domain without a local
 * pin follow the same citywide default as the rules lens — the rule applies
 * city-scale unless the notice states a local geography.
 *
 * @param {object} row
 * @returns {boolean}
 */
export function isAgencyRulesMeetingRow(row = {}) {
  const section = String(row?.section_name || "").trim().toLowerCase();
  if (section === "agency rules") return true;
  // Some densified rows only carry type without section.
  const type = String(row?.type_of_notice_description || "").trim().toLowerCase();
  const title = String(row?.short_title || row?.title || "");
  if (section.includes("agency rules")) return true;
  if (type === "public hearings" && /\b(?:rules?|noh|noa|rcny)\b/i.test(title) && section !== "public hearings and meetings") {
    return false; // ambiguous — require section
  }
  return false;
}

const BOROUGH_CANON = Object.freeze({
  manhattan: "Manhattan",
  bronx: "Bronx",
  brooklyn: "Brooklyn",
  queens: "Queens",
  "staten island": "Staten Island",
});

function bump(bag, key, lens, n = 1) {
  if (!key) return;
  if (!bag[key]) bag[key] = emptyLensCounts();
  if (!LENSES.includes(lens)) return;
  bag[key][lens] = (bag[key][lens] || 0) + n;
}

function canonBorough(value) {
  if (value == null || value === "") return null;
  const raw = plainText(value);
  if (!raw) return null;
  if (raw === "Citywide" || /^city[\s-]?wide$/i.test(raw)) return "Citywide";
  const key = raw.toLowerCase().replace(/\s+/g, " ").trim();
  if (BOROUGH_CANON[key]) return BOROUGH_CANON[key];
  // Accept "the Bronx" etc. via location_extract patterns.
  const found = boroughsIn(raw);
  return found[0] || null;
}

function coordsFromPropertyRow(row) {
  const loc = row?.property_location || row?._location || row?.location || null;
  if (loc && typeof loc === "object") {
    const g = loc.geometry;
    if (g && Number.isFinite(Number(g.latitude)) && Number.isFinite(Number(g.longitude))) {
      return { lat: Number(g.latitude), lon: Number(g.longitude) };
    }
    const addrs = Array.isArray(loc.addresses) ? loc.addresses : [];
    for (const a of addrs) {
      if (a && Number.isFinite(Number(a.latitude)) && Number.isFinite(Number(a.longitude))) {
        return { lat: Number(a.latitude), lon: Number(a.longitude) };
      }
    }
  }
  if (Number.isFinite(Number(row?.latitude)) && Number.isFinite(Number(row?.longitude))) {
    return { lat: Number(row.latitude), lon: Number(row.longitude) };
  }
  if (Number.isFinite(Number(row?.lat)) && Number.isFinite(Number(row?.lon))) {
    return { lat: Number(row.lat), lon: Number(row.lon) };
  }
  return null;
}

/** Property placement shared by map density and the district weekly preset. */
export function propertyPlacementsFromRow(row, boundaries) {
  const coords = coordsFromPropertyRow(row);
  let community = null;
  let council = null;
  let borough = boroughsFromPropertyRow(row)[0] || null;
  if (coords) {
    community = resolveCommunityDistrict(coords.lat, coords.lon, boundaries);
    council = resolveCouncilDistrict(coords.lat, coords.lon, boundaries);
    if (!borough && community) borough = boroughFromCommunityId(community);
  }
  return borough || community || council
    ? [{
        borough,
        community,
        council,
        method: coords ? "coordinates_pip" : null,
        ...(coords ? { point: coords } : {}),
      }]
    : [];
}

function boroughsFromPropertyRow(row) {
  const loc = row?.property_location || row?._location || row?.location || null;
  const list = Array.isArray(loc?.boroughs) ? loc.boroughs : [];
  return list.map(canonBorough).filter(Boolean);
}

/**
 * Parse community-board style agency names: "Brooklyn Community Board 1".
 */
export function communityDistrictFromAgencyName(name) {
  if (!name) return null;
  const m = String(name).match(
    /\b(Manhattan|Bronx|Brooklyn|Queens|Staten\s+Island)\s+Community\s+Board\s+(\d{1,2})\b/i,
  );
  if (!m) return null;
  const prefix = {
    manhattan: "M",
    bronx: "X",
    brooklyn: "K",
    queens: "Q",
    "staten island": "R",
  }[m[1].toLowerCase().replace(/\s+/g, " ")];
  if (!prefix) return null;
  const n = Number(m[2]);
  if (!Number.isFinite(n) || n < 1) return null;
  return prefix + String(n).padStart(2, "0");
}

/**
 * "Community Board 1, Brooklyn" → K01 (product form).
 */
export function communityDistrictFromBoardLabel(label) {
  if (!label) return null;
  const s = plainText(label);
  // "Community Board 1, Brooklyn"
  let m = s.match(
    /\bCommunity\s+Board\s+(\d{1,2})\s*,\s*(Manhattan|Bronx|Brooklyn|Queens|Staten\s+Island)\b/i,
  );
  if (m) {
    const prefix = {
      manhattan: "M",
      bronx: "X",
      brooklyn: "K",
      queens: "Q",
      "staten island": "R",
    }[m[2].toLowerCase().replace(/\s+/g, " ")];
    if (!prefix) return null;
    return prefix + String(Number(m[1])).padStart(2, "0");
  }
  // Agency form already handled by communityDistrictFromAgencyName
  return communityDistrictFromAgencyName(s);
}

/**
 * Borough President - Brooklyn / "Borough President of Queens" → borough name.
 */
export function boroughFromAgencyName(name) {
  if (!name) return null;
  const s = plainText(name);
  let m = s.match(
    /\bBorough\s+President\s*[-–:]\s*(Manhattan|Bronx|Brooklyn|Queens|Staten\s+Island)\b/i,
  );
  if (m) return canonBorough(m[1]);
  m = s.match(
    /\b(Manhattan|Bronx|Brooklyn|Queens|Staten\s+Island)\s+Borough\s+President\b/i,
  );
  if (m) return canonBorough(m[1]);
  return null;
}

/**
 * ZAP community_district cells can list multiple ids ("Q01, Q02" or "Q01/Q02").
 */
export function parseZapCommunityDistricts(value) {
  if (value == null || value === "") return [];
  const raw = String(value);
  const found = [];
  for (const m of raw.matchAll(/\b([MXKQR])\s*0?(\d{1,2})\b/gi)) {
    const id = normalizeCommunityDistrictId(m[1].toUpperCase() + String(Number(m[2])).padStart(2, "0"));
    if (id) found.push(id);
  }
  // Also accept bare product form already normalized
  const single = normalizeCommunityDistrictId(raw.trim());
  if (single) found.push(single);
  return [...new Set(found)];
}

/**
 * Build placement slots from an affected-area / rule-location shaped object.
 * Returns one or more { borough, community, council, method? } slots
 * (multi-place honest). Optional address geocode upgrades borough-only venue
 * stamps to CD + council via the committed boundary layer.
 *
 * @param {object|null} area
 * @param {object} boundaries
 * @param {{ coords?: {lat:number, lon:number}|null, row?: object|null }} [opts]
 */
export function placementsFromLocatedArea(area, boundaries, opts = {}) {
  if (!area || typeof area !== "object") return [];
  const slots = [];
  const seen = new Set();
  const sourceMethod = area.derivation?.methods?.[0]
    || (area.derivation?.role === "vendor" ? "vendor_place" : null)
    || (area.derivation?.role === "agency" ? "agency_hq" : null);
  const push = (slot) => {
    const community = slot.community ? normalizeCommunityDistrictId(slot.community) : null;
    const council = slot.council ? normalizeCouncilDistrictId(slot.council) : null;
    const councilMethod = slot.council_method || null;
    const borough = canonBorough(slot.borough)
      || (community ? boroughFromCommunityId(community) : null);
    // CD-only slots stay council-null here. buildDistrictActivity fans them out
    // through definitional CD∩council intersects — never a centroid guess.
    if (!community && !council && !borough) return;
    const key = `${borough || ""}|${community || ""}|${council || ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    slots.push({
      borough,
      community,
      council,
      ...(slot.point ? { point: slot.point } : {}),
      ...(slot.method ? { method: slot.method } : {}),
      ...(councilMethod ? { council_method: councilMethod } : {}),
      ...(slot.source_method || sourceMethod
        ? { source_method: slot.source_method || sourceMethod }
        : {}),
    });
  };

  // Coordinates → shared boundary layer PIP (both district kinds).
  let coords = opts.coords
    || (area.geometry
      && Number.isFinite(Number(area.geometry.latitude))
      && Number.isFinite(Number(area.geometry.longitude))
      ? { lat: Number(area.geometry.latitude), lon: Number(area.geometry.longitude) }
      : null);

  // Offline civic gazetteer: venue (and explicit address lists) → point → PIP.
  // Do not geocode free-form matter evidence alone — a street in a title may not
  // be the matter's borough, and fabricating a pin is worse than borough-only.
  // Provenance-labeled only; unknown streets stay unresolved.
  let geocodeHit = null;
  if (!coords && boundaries) {
    const role = area.derivation?.role || null;
    const methods = area.derivation?.methods || [];
    // Venue columns, vendor/facility addresses, and explicit address lists may geocode.
    // Matter-role free-text evidence alone does not (avoids false street pins).
    const geocodeable = role === "venue"
      || role === "vendor"
      || methods.some((m) => /^(?:venue|vendor_address|civic_address)/.test(String(m)))
      || (Array.isArray(area.addresses) && area.addresses.length > 0)
      || opts.forceGeocode
      || opts.row?.street_address_1
      || opts.row?.vendor_address;
    if (geocodeable) {
      geocodeHit = geocodeFromPlaceOrRow(area, opts.row || null);
      if (geocodeHit) {
        coords = { lat: geocodeHit.lat, lon: geocodeHit.lon };
      }
    }
  }

  if (coords && boundaries) {
    const community = resolveCommunityDistrict(coords.lat, coords.lon, boundaries);
    const council = resolveCouncilDistrict(coords.lat, coords.lon, boundaries);
    const borough = community
      ? boroughFromCommunityId(community)
      : (geocodeHit?.borough
        || (Array.isArray(area.boroughs) ? canonBorough(area.boroughs[0]) : null));
    push({
      borough,
      community,
      council,
      method: geocodeHit ? "civic_address_pip" : "coordinates_pip",
      point: coords,
    });
  }

  // Community board labels → product CD ids.
  const boards = [
    ...(Array.isArray(area.community_boards) ? area.community_boards : []),
    ...(Array.isArray(area.communityBoards) ? area.communityBoards : []),
  ];
  for (const board of boards) {
    const cd = communityDistrictFromBoardLabel(board);
    if (cd) push({ community: cd, borough: boroughFromCommunityId(cd) });
  }

  // Numeric community district lists need a borough to form product ids.
  const boroughs = (Array.isArray(area.boroughs) ? area.boroughs : [])
    .map(canonBorough)
    .filter(Boolean);
  const primaryBoro = boroughs[0] || null;
  const prefix = primaryBoro
    ? { Manhattan: "M", Bronx: "X", Brooklyn: "K", Queens: "Q", "Staten Island": "R" }[primaryBoro]
    : null;
  const cdNums = Array.isArray(area.community_districts) ? area.community_districts : [];
  for (const raw of cdNums) {
    const asProduct = normalizeCommunityDistrictId(raw);
    if (asProduct) {
      push({ community: asProduct, borough: boroughFromCommunityId(asProduct) });
      continue;
    }
    if (prefix && /^\d{1,2}$/.test(String(raw).trim())) {
      const id = prefix + String(Number(raw)).padStart(2, "0");
      push({ community: id, borough: primaryBoro });
    }
  }

  // Named districts / product CD strings in free-form district lists.
  for (const d of Array.isArray(area.districts) ? area.districts : []) {
    const cd = normalizeCommunityDistrictId(d) || communityDistrictFromBoardLabel(d);
    if (cd) push({ community: cd, borough: boroughFromCommunityId(cd) });
  }

  // Explicit publisher council field.
  if (area.council_district || area.council) {
    const council = normalizeCouncilDistrictId(area.council_district || area.council);
    if (council) {
      push({
        borough: primaryBoro || boroughs[0] || null,
        community: null,
        council,
      });
    }
  }

  // Borough-only slots when no CD/council was resolved (still map-visible).
  if (!slots.length) {
    for (const b of boroughs) push({ borough: b, community: null, council: null });
  }

  // Citywide scope with no local pins → Citywide first-class bucket (not invented districts).
  if (!slots.length && area.scope === "citywide") {
    push({ borough: "Citywide", community: null, council: null, method: "citywide" });
  }

  return slots;
}

const GEOGRAPHY_BOROUGH_NAMES = Object.freeze({
  1: "Manhattan",
  2: "Bronx",
  3: "Brooklyn",
  4: "Queens",
  5: "Staten Island",
});

/**
 * Collapse record-location projection edges (one geography layer per edge) into
 * compact role memberships the placement pass can consume.
 */
export function membershipsFromLocationProjectionEdges(edges = [], recordId = null) {
  const list = Array.isArray(edges) ? edges : [];
  const filtered = recordId
    ? list.filter((edge) => !edge?.record_id || edge.record_id === recordId)
    : list;
  const byRole = new Map();
  for (const edge of filtered) {
    if (!edge || typeof edge !== "object") continue;
    const role = String(edge.role || "").trim() || "venue";
    const assertionId = edge.assertion_id || `${edge.record_id || ""}#${role}`;
    const key = `${edge.record_id || ""}|${assertionId}|${role}`;
    if (!byRole.has(key)) {
      byRole.set(key, {
        record_id: edge.record_id || recordId || null,
        assertion_id: assertionId,
        role,
        bbl: edge.bbl || null,
        memberships: {},
        point: edge.point || null,
        confidence: edge.confidence ?? 1,
        confidence_tier: edge.confidence_tier || "strong",
        provenance: {
          source_method: edge.provenance?.method || edge.method || "admitted_record_location_membership",
          ...(edge.source_path ? { source_path: edge.source_path } : {}),
          ...(edge.bbl ? { parcel_bbl: edge.bbl } : {}),
        },
      });
    }
    const membership = byRole.get(key);
    const type = String(edge.geography_type || "").trim();
    const geographyId = edge.geography_id != null ? String(edge.geography_id) : null;
    if (type && geographyId) {
      membership.memberships[type] = geographyId;
    }
    if (!membership.point && edge.point) membership.point = edge.point;
    if (!membership.bbl && edge.bbl) membership.bbl = edge.bbl;
  }
  return [...byRole.values()];
}

/**
 * Admitted record-location memberships (venue / subject / host) keyed for one
 * meeting row. Produced by the record-location join projection; consumed here
 * before geographic list projection so board jurisdiction never suppresses them.
 */
export function locationMembershipsForMeetingRow(row, opts = {}) {
  const id = row?.meeting_id || row?.request_id || row?.id || null;
  if (typeof opts.locationMembershipsForRow === "function") {
    return [...(opts.locationMembershipsForRow(row) || [])];
  }
  if (Array.isArray(row?.location_memberships) && row.location_memberships.length) {
    return [...row.location_memberships];
  }

  const projection = opts.recordLocationProjection || null;
  if (projection && Array.isArray(projection.edges)) {
    return membershipsFromLocationProjectionEdges(projection.edges, id);
  }

  const all = opts.recordLocationMemberships;
  if (!all) return [];
  if (Array.isArray(all)) {
    // Accept either compact memberships or raw projection edges.
    if (all.some((entry) => entry && entry.geography_key && entry.geography_type)) {
      return membershipsFromLocationProjectionEdges(all, id);
    }
    return all.filter((entry) => !entry?.record_id || entry.record_id === id);
  }
  if (all instanceof Map) {
    const hit = all.get(id);
    return Array.isArray(hit) ? [...hit] : (hit ? [hit] : []);
  }
  if (typeof all === "object") {
    if (Array.isArray(all.edges)) {
      return membershipsFromLocationProjectionEdges(all.edges, id);
    }
    if (id && all[id]) {
      const hit = all[id];
      return Array.isArray(hit) ? [...hit] : [hit];
    }
  }
  return [];
}

/** Remote / virtual attendance must not promote a board office into a physical venue. */
export function meetingRejectsPhysicalVenue(row = {}) {
  const mode = String(row?.venue?.mode || row?.attendance_mode || "").trim().toLowerCase();
  if (["remote", "virtual", "online", "zoom", "video"].includes(mode)) return true;
  const assertions = Array.isArray(row?.location_assertions) ? row.location_assertions : [];
  if (assertions.some((assertion) => assertion?.role === "venue"
    && assertion?.validity === "admitted_physical_venue")) {
    return false;
  }
  if (assertions.some((assertion) => assertion?.role === "venue"
    && (assertion?.attendance_meaning === "remote"
      || assertion?.validity === "unlocated"
      || assertion?.validity === "unresolved_attendance_conflict"))) {
    return true;
  }
  const body = [
    row?.additional_description_1,
    row?.description,
    row?.short_title,
    row?.title,
  ].filter(Boolean).join(" ");
  if (body && isVirtualOnlyText(body, row?.venue?.address || null)) return true;
  return false;
}

/** Map assertion_id → original address from meeting assertions / agenda subjects. */
function originalAddressLookupForMeetingRow(row = {}) {
  const byId = new Map();
  for (const assertion of Array.isArray(row.location_assertions) ? row.location_assertions : []) {
    const id = assertion?.assertion_id != null ? String(assertion.assertion_id) : "";
    const address = compactText(assertion?.original_address || "", 240);
    if (id && address) byId.set(id, address);
  }
  for (const place of Array.isArray(row.agenda_subject_places) ? row.agenda_subject_places : []) {
    const id = place?.assertion_id != null ? String(place.assertion_id) : "";
    const address = compactText(place?.original_address || "", 240);
    if (id && address && !byId.has(id)) byId.set(id, address);
  }
  return byId;
}

function placementSlotFromLocationMembership(membership, addressByAssertionId = null) {
  if (!membership || typeof membership !== "object") return null;
  const layers = membership.memberships || {};
  const community = normalizeCommunityDistrictId(layers.community_district);
  const council = normalizeCouncilDistrictId(layers.council_district);
  const boroughCode = layers.borough != null ? String(layers.borough).trim() : null;
  const borough = GEOGRAPHY_BOROUGH_NAMES[boroughCode]
    || (community ? boroughFromCommunityId(community) : null);
  if (!community && !council && !borough && !membership.point) return null;

  const roleRaw = String(membership.role || "").trim();
  let locationRole = "subject_affected_area";
  let sourceMethod = membership.provenance?.source_method || "admitted_record_location_membership";
  if (roleRaw === "venue") {
    locationRole = "venue";
    sourceMethod = membership.provenance?.source_method || "admitted_venue_membership";
  } else if (roleRaw === "subject_property" || roleRaw === "matter") {
    locationRole = "matter";
    sourceMethod = membership.provenance?.source_method || "admitted_subject_membership";
  } else if (roleRaw === "host_jurisdiction") {
    locationRole = "subject_affected_area";
    sourceMethod = membership.provenance?.source_method || "board_covers_district";
  }

  const point = membership.point
    && Number.isFinite(Number(membership.point.lat))
    && Number.isFinite(Number(membership.point.lon))
    ? { lat: Number(membership.point.lat), lon: Number(membership.point.lon) }
    : null;

  const method = [
    "accepted_exact_parcel_membership",
    "host_jurisdiction_relation",
    "parcel_membership",
    "civic_address_pip",
  ].includes(String(membership.provenance?.source_method || ""))
    ? String(membership.provenance.source_method)
    : "parcel_membership";

  const assertionId = membership.assertion_id != null ? String(membership.assertion_id) : "";
  const originalAddress = compactText(
    membership.provenance?.source_path?.original_address
      || membership.original_address
      || (assertionId && addressByAssertionId?.get?.(assertionId))
      || "",
    240,
  );

  return {
    borough,
    community,
    council,
    ...(layers.nta2020 ? { nta2020: String(layers.nta2020) } : {}),
    ...(layers.police_precinct ? { police_precinct: String(layers.police_precinct) } : {}),
    ...(point ? { point } : {}),
    method,
    source_method: sourceMethod,
    location_role: locationRole,
    confidence: membership.confidence ?? 1,
    confidence_tier: membership.confidence_tier || "strong",
    ...(originalAddress ? { original_address: originalAddress } : {}),
    ...(membership.bbl ? { bbl: String(membership.bbl) } : {}),
    ...(assertionId ? { assertion_id: assertionId } : {}),
  };
}

function mergeMeetingPlacementSlots(slots) {
  const seen = new Set();
  const out = [];
  for (const slot of slots) {
    if (!slot) continue;
    const key = [
      slot.borough || "",
      slot.community || "",
      slot.council || "",
      slot.nta2020 || "",
      slot.location_role || "",
      slot.source_method || "",
      slot.method || "",
    ].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(slot);
  }
  return out;
}

/**
 * Resolve meetings placement from stamped affected_area or the human-derivation chain
 * (matter → venue → agency HQ). Venue addresses geocode offline to CD + council.
 * Slots carry method + confidence when known. Virtual-only → explicit virtual bucket.
 *
 * Board host-jurisdiction is additive with admitted venue/subject memberships: the
 * board district is retained without discarding a physical venue placement.
 *
 * @param {object} row
 * @param {object} boundaries
 * @param {{ communityBoardGeography?: object|null, recordLocationMemberships?: object|array|Map }} [opts]
 */
export function meetingPlacementsFromRow(row, boundaries, opts = {}) {
  // The OATH calendar publishes case-party names but no hearing location.
  // Terms such as "Harlem" or "Citywide" can occur in those names and are
  // not place evidence. Keep these sessions in the explicit unlocated bucket
  // until OATH publishes a location; never turn party text into a borough or
  // district subject.
  if (row?.source_system === "oath_trial_calendar") {
    const slots = [];
    slots.unlocated_reason = "source_location_not_published";
    return slots;
  }
  const boardId = communityBoardIdForMeeting(row);
  const boardDistrict = communityDistrictIdFromBoardOntology(
    boardId,
    opts.communityBoardGeography,
  );
  const additive = [];
  if (boardDistrict) {
    additive.push({
      borough: boroughFromCommunityId(boardDistrict),
      community: boardDistrict,
      council: null,
      method: "community_board_ontology",
      source_method: "board_covers_district",
      location_role: "subject_affected_area",
      confidence: 1,
      confidence_tier: "strong",
    });
  }

  const rejectPhysicalVenue = meetingRejectsPhysicalVenue(row);
  const addressByAssertionId = originalAddressLookupForMeetingRow(row);
  for (const membership of locationMembershipsForMeetingRow(row, opts)) {
    if (rejectPhysicalVenue && membership?.role === "venue") continue;
    const slot = placementSlotFromLocationMembership(membership, addressByAssertionId);
    if (slot) additive.push(slot);
  }

  // Board meetings keep jurisdiction even when venue membership is absent.
  // Do not fall through into classic venue geocode for board rows: that path
  // would invent office/footer pins the membership gate intentionally withheld.
  if (boardDistrict) {
    const slots = mergeMeetingPlacementSlots(additive);
    if (!slots.length) {
      slots.unlocated_reason = "no_place_signal";
    }
    return slots;
  }

  const stamped = row?.affected_area || row?.place || row?._location || null;
  let area;
  let meta = {
    method: null,
    confidence: null,
    confidence_tier: null,
    unlocated_reason: null,
    virtual_only: false,
  };

  if (stamped && typeof stamped === "object" && (
    stamped.scope
    || stamped.boroughs?.length
    || stamped.unlocated_reason
    || stamped.virtual_only
  )) {
    area = stamped;
    meta.method = stamped.derivation?.methods?.[0] || stamped.source || "stamped";
    meta.confidence = stamped.derivation?.confidence ?? null;
    meta.confidence_tier = stamped.confidence_tier || null;
    meta.unlocated_reason = stamped.unlocated_reason || null;
    meta.virtual_only = !!(stamped.virtual_only || stamped.unlocated_reason === "virtual_only");
  } else {
    area = meetingPlaceFromRow(row || {});
    meta.method = area.derivation?.methods?.[0] || area.source || null;
    meta.confidence = area.derivation?.confidence ?? null;
    meta.confidence_tier = area.confidence_tier || null;
    meta.unlocated_reason = area.unlocated_reason || null;
    meta.virtual_only = !!(area.virtual_only || area.unlocated_reason === "virtual_only");
  }

  // Virtual-only with no matter/place pin → explicit Virtual bucket (not silent unlocated).
  // Hybrid / matter-located + remote venue still use the matter geography.
  const unlocatedVirtual = area?.scope === "unlocated"
    && (area?.unlocated_reason === "virtual_only" || area?.virtual_only || meta.virtual_only);
  if (unlocatedVirtual) {
    const slots = [{
      borough: "Virtual",
      community: null,
      council: null,
      method: "virtual_only",
      confidence: 0.9,
      confidence_tier: "strong",
      bucket: "virtual",
    }];
    return slots;
  }

  // Agency-level borough / CD signals supplement title/body extraction.
  const agencyCd = communityDistrictFromAgencyName(row?.agency_name);
  const agencyBoro = boroughFromAgencyName(row?.agency_name);
  const boardFromAgency = communityBoardSignals(plainText(row?.agency_name || ""));
  const merged = {
    ...area,
    boroughs: [
      ...(Array.isArray(area?.boroughs) ? area.boroughs : []),
      ...(agencyBoro ? [agencyBoro] : []),
      ...boardFromAgency.boroughs,
    ],
    community_boards: [
      ...(Array.isArray(area?.community_boards) ? area.community_boards : []),
      ...boardFromAgency.boards,
    ],
  };
  if (agencyCd) {
    merged.community_districts = [
      ...(Array.isArray(merged.community_districts) ? merged.community_districts : []),
      agencyCd,
    ];
  }

  const coords = coordsFromPropertyRow(row);
  let slots = placementsFromLocatedArea(merged, boundaries, {
    coords,
    row,
  });
  // Agency CD alone (no extractor hit).
  if (!slots.length && agencyCd) {
    slots = [{
      borough: boroughFromCommunityId(agencyCd),
      community: agencyCd,
      council: null,
      method: "agency_community_board",
    }];
    meta.method = meta.method || "agency_community_board";
    meta.confidence = meta.confidence ?? 0.85;
    meta.confidence_tier = meta.confidence_tier || "strong";
  }
  if (!slots.length && agencyBoro) {
    slots = [{ borough: agencyBoro, community: null, council: null }];
    meta.method = meta.method || "agency_borough";
    meta.confidence = meta.confidence ?? 0.85;
    meta.confidence_tier = meta.confidence_tier || "strong";
  }

  // Annotate slots with derivation meta for density payload accounting.
  // Prefer point-PIP / geocode method when the slot already carries one.
  slots = slots.map((s) => ({
    ...s,
    method: s.method || meta.method,
    confidence: s.confidence ?? meta.confidence,
    confidence_tier: s.confidence_tier || meta.confidence_tier || (
      meta.confidence == null ? null : classifyLocationEvidence({ confidence: meta.confidence })
    ),
    ...(s.borough === "Citywide" || s.method === "citywide" ? { bucket: "citywide" } : {}),
  }));

  // Agency Rules rows in the meetings domain: no local pin → citywide (parity
  // with rulePlacementsFromRow / placeFromDerivations forLens=rules). Honors
  // stamped unlocated Agency Rules densify fields without inventing a borough.
  if (!slots.length && isAgencyRulesMeetingRow(row)) {
    return [{
      borough: "Citywide",
      community: null,
      council: null,
      method: "rule_default_citywide",
      confidence: 0.8,
      confidence_tier: "strong",
      bucket: "citywide",
    }];
  }

  if (!slots.length) {
    slots.unlocated_reason = meta.unlocated_reason
      || area?.unlocated_reason
      || "no_place_signal";
  }
  // Non-board rows may still carry admitted memberships alongside derivation slots.
  // An admitted physical parcel membership supersedes a fallback citywide slot so
  // the same meeting never lands in both citywide and a polygon located_in edge.
  if (additive.length) {
    const localSlots = slots.filter((slot) => !isCitywidePlacement(slot));
    return mergeMeetingPlacementSlots([...additive, ...localSlots]);
  }
  return slots;
}

/**
 * Resolve rules placement from stamped location or rule-scope extractor.
 * Citywide rules land in the Citywide bucket (visible at every map level).
 *
 * @param {object} row
 * @param {object} boundaries
 * @param {{ communityBoardGeography?: object|null }} [opts]
 */
export function rulePlacementsFromRow(row, boundaries, opts = {}) {
  const stamped = row?.rule_location || row?.affected_area || row?.place || null;
  let area;
  let method = "rule-scope";
  let confidence = 0.8;
  if (stamped && typeof stamped === "object" && (stamped.scope || stamped.boroughs)) {
    area = stamped;
    method = stamped.derivation?.methods?.[0] || stamped.source || "stamped";
    confidence = stamped.derivation?.confidence ?? 0.8;
  } else {
    // Rule hearings may carry the same body fields as meetings; prefer hearing area when present.
    const hearingArea = affectedAreaFromRow(row || {});
    if (hearingArea.scope === "local") {
      area = hearingArea;
      method = "hearing_matter";
      confidence = hearingArea.derivation?.confidence ?? 0.88;
    } else {
      area = ruleLocationFromRow(row || {}, {
        hearingArea: hearingArea.scope === "local" ? hearingArea : null,
      });
      method = area.derivation?.methods?.[0] || area.source || "rule-scope";
      confidence = area.derivation?.confidence ?? 0.8;
    }
  }
  const agencyCd = communityDistrictFromAgencyName(row?.agency_name);
  const agencyBoro = boroughFromAgencyName(row?.agency_name);
  const merged = {
    ...area,
    boroughs: [
      ...(Array.isArray(area?.boroughs) ? area.boroughs : []),
      ...(agencyBoro ? [agencyBoro] : []),
    ],
  };
  if (agencyCd) {
    merged.community_districts = [
      ...(Array.isArray(merged.community_districts) ? merged.community_districts : []),
      agencyCd,
    ];
  }
  const coords = coordsFromPropertyRow(row);
  let slots = placementsFromLocatedArea(merged, boundaries, {
    coords,
    row,
  });
  if (!slots.length && agencyCd) {
    slots = [{
      borough: boroughFromCommunityId(agencyCd),
      community: agencyCd,
      council: null,
    }];
    method = "agency_community_board";
    confidence = 0.85;
  }
  if (!slots.length && agencyBoro) {
    slots = [{ borough: agencyBoro, community: null, council: null }];
    method = "agency_borough";
    confidence = 0.85;
  }
  return slots.map((s) => ({
    ...s,
    method: s.method || method,
    confidence: s.confidence ?? confidence,
    confidence_tier: classifyLocationEvidence({ confidence: s.confidence ?? confidence }),
    ...(s.borough === "Citywide" || s.method === "citywide" || area?.scope === "citywide"
      ? { bucket: "citywide" }
      : {}),
  }));
}

/**
 * Resolve money / contracts placement from publisher geo fields, coords, place stamp,
 * or human-derivation (performance place phrases, vendor place names, citywide body).
 * Vendor / facility addresses geocode offline when present; genuine citywide awards
 * land in the Citywide bucket. Never invents a district from agency name alone.
 *
 * @param {object} row
 * @param {object} boundaries
 * @param {{ communityBoardGeography?: object|null }} [opts]
 */
export function moneyPlacementsFromRow(row, boundaries, opts = {}) {
  const annotate = (slots, method, confidence) => slots.map((s) => ({
    ...s,
    method: s.method || method,
    confidence: s.confidence ?? confidence,
    confidence_tier: s.confidence_tier || classifyLocationEvidence({ confidence }),
    ...(s.borough === "Citywide" || s.method === "citywide" || method === "citywide"
      ? { bucket: "citywide" }
      : {}),
  }));

  const stamped = row?.place || row?.location || row?.affected_area || null;
  if (stamped && typeof stamped === "object") {
    // Citywide stamps first-class (not only borough bag).
    if (stamped.scope === "citywide" && !stamped.boroughs?.length) {
      return annotate(
        [{ borough: "Citywide", community: null, council: null, bucket: "citywide" }],
        stamped.derivation?.methods?.[0] || "citywide",
        stamped.derivation?.confidence ?? 0.8,
      );
    }
    const slots = placementsFromLocatedArea(stamped, boundaries, {
      coords: coordsFromPropertyRow(row),
      row,
    });
    if (slots.length) {
      return annotate(
        slots,
        stamped.derivation?.methods?.[0] || "stamped",
        stamped.derivation?.confidence ?? 0.9,
      );
    }
  }

  const coords = coordsFromPropertyRow(row);
  if (coords && boundaries) {
    const community = resolveCommunityDistrict(coords.lat, coords.lon, boundaries);
    const council = resolveCouncilDistrict(coords.lat, coords.lon, boundaries);
    const borough = community
      ? boroughFromCommunityId(community)
      : canonBorough(row?.borough);
    if (community || council || borough) {
      return annotate([{ borough, community, council, point: coords }], "coordinates_pip", 0.95);
    }
  }

  // Offline geocode of vendor / facility address columns.
  const geo = geocodeFromPlaceOrRow(stamped, row);
  if (geo && boundaries) {
    const community = resolveCommunityDistrict(geo.lat, geo.lon, boundaries);
    const council = resolveCouncilDistrict(geo.lat, geo.lon, boundaries);
    const borough = community
      ? boroughFromCommunityId(community)
      : (geo.borough || null);
    if (community || council || borough) {
      return annotate(
        [{
          borough,
          community,
          council,
          point: { lat: geo.lat, lon: geo.lon },
          ...(stamped?.derivation?.role === "vendor" || row?.vendor_address
            ? { source_method: stamped?.derivation?.methods?.[0] || "vendor_address" }
            : {}),
        }],
        "civic_address_pip",
        0.7,
      );
    }
  }

  // Publisher district columns (warehouse / hand-stamped).
  const cds = parseZapCommunityDistricts(row?.community_district);
  const council = normalizeCouncilDistrictId(row?.council_district || row?.cc_district);
  const borough = canonBorough(row?.borough)
    || (cds[0] ? boroughFromCommunityId(cds[0]) : null);
  if (cds.length) {
    return annotate(
      cds.map((cd) => ({
        borough: borough || boroughFromCommunityId(cd),
        community: cd,
        council: council || null,
      })),
      "publisher_district",
      0.95,
    );
  }
  if (council || borough) {
    return annotate(
      [{ borough, community: null, council: council || null }],
      "publisher_district",
      0.9,
    );
  }

  // Human derivation: title/body place phrases, vendor gazetteer, citywide awards.
  const derived = placeFromDerivations(row || {}, { forLens: "money" });
  if (derived.scope === "citywide" && !derived.boroughs?.length) {
    return annotate(
      [{ borough: "Citywide", community: null, council: null, bucket: "citywide" }],
      derived.derivation?.methods?.[0] || "citywide",
      derived.derivation?.confidence ?? 0.8,
    );
  }
  if (derived.scope !== "unlocated") {
    const slots = placementsFromLocatedArea(derived, boundaries, {
      row,
    });
    if (slots.length) {
      return annotate(
        slots,
        derived.derivation?.methods?.[0] || "derived",
        derived.derivation?.confidence ?? 0.55,
      );
    }
  }

  // Title place words (honest borough-only when present). The title method reads only the
  // title. Do NOT use vendor_name alone — "Queens Community House" is an org HQ, not the
  // service geography. Vendor address is handled earlier as a weaker path.
  const titleBoros = boroughsIn(plainText(row?.short_title || ""));
  if (titleBoros.length) {
    return annotate(
      titleBoros.map((b) => ({ borough: b, community: null, council: null })),
      "title_borough",
      0.88,
    );
  }
  // A borough named in the description, never one that is part of a mailing address
  // ("…, Brooklyn, NY 11201" is where mail goes, not where the work is).
  const bodyBoros = boroughsIn(withoutMailingAddressPlaces(plainText([
    row?.additional_description_1,
    row?.other_info_1,
  ].filter(Boolean).join(" ")), {
    vendorName: plainText(row?.vendor_name || ""),
    vendorAddress: row?.vendor_address,
  }));
  if (bodyBoros.length) {
    return annotate(
      bodyBoros.map((b) => ({ borough: b, community: null, council: null })),
      "matter_body_borough",
      0.88,
    );
  }

  // Service-borough / performance fields when warehouse columns exist.
  const serviceBoro = canonBorough(
    row?.service_borough || row?.borough_of_performance || row?.work_borough,
  );
  if (serviceBoro) {
    return annotate(
      [{ borough: serviceBoro, community: null, council: null }],
      "service_borough",
      0.85,
    );
  }

  const empty = [];
  empty.unlocated_reason = derived.unlocated_reason || "no_place_signal";
  return empty;
}

/**
 * Supplemental contract response-logistics layer. These counts stay separate
 * from Money performance-place density: an agency office, pre-bid venue, or
 * document-pickup counter does not say where contract work occurs.
 */
export function buildContractActionBasisLayer(rows = [], boundaries = null) {
  const byBorough = Object.create(null);
  const byCommunity = Object.create(null);
  const byCouncil = Object.create(null);
  const unlocated = emptyLensCounts();
  const byBasis = Object.create(null);
  const itemSets = {
    by_level: {
      borough: Object.create(null),
      community_district: Object.create(null),
      council_district: Object.create(null),
    },
    unlocated: new Set(),
  };
  const records = Object.create(null);
  const source = {
    corpus: "contract_action_address_locations",
    counted: 0,
    with_address: 0,
    located: 0,
    by_basis: byBasis,
  };
  const bumpMoney = (bag, key) => {
    if (!key) return;
    if (!bag[key]) bag[key] = emptyLensCounts();
    bag[key].money = (bag[key].money || 0) + 1;
  };
  const addItem = (level, key, id) => {
    if (!key || !id) return;
    if (!itemSets.by_level[level][key]) itemSets.by_level[level][key] = new Set();
    itemSets.by_level[level][key].add(id);
  };

  for (const row of rows || []) {
    source.counted += 1;
    const addresses = Array.isArray(row?.addresses) ? row.addresses : [];
    if (addresses.length) source.with_address += 1;
    const boroughs = new Set();
    const communities = new Set();
    const councils = new Set();
    const bases = new Set();
    const id = compactText(row?.request_id || row?.id, 80);
    const placements = [];
    for (const location of Array.isArray(row?.locations) ? row.locations : []) {
      if (location?.is_place_of_performance !== false || !location?.basis) continue;
      const borough = canonBorough(location.borough);
      const community = normalizeCommunityDistrictId(location.community_district);
      const council = normalizeCouncilDistrictId(location.council_district);
      if (borough) boroughs.add(borough);
      if (community) communities.add(community);
      if (council) councils.add(council);
      bases.add(location.basis);
      placements.push({
        borough,
        community,
        council,
        method: location.basis,
        confidence_tier: "strong",
      });
    }
    const record = compactDistrictRecord("money", row, placements);
    if (record && id) {
      const labels = [...new Set((row.locations || []).map((location) => location?.basis_label).filter(Boolean))];
      const basisMethods = [...new Set((row.locations || [])
        .filter((location) => location?.is_place_of_performance === false && location?.basis)
        .map((location) => location.basis))];
      records[id] = {
        ...record,
        basis: labels.join(" / ") || "Contract response address",
        confidence: "strong",
        basis_methods: basisMethods,
      };
    }
    if (!boroughs.size && !communities.size && !councils.size) {
      unlocated.money += 1;
      if (id) itemSets.unlocated.add(id);
      continue;
    }
    source.located += 1;
    for (const basis of bases) byBasis[basis] = (byBasis[basis] || 0) + 1;
    for (const borough of boroughs) {
      bumpMoney(byBorough, borough);
      addItem("borough", borough, id);
    }
    for (const community of communities) {
      bumpMoney(byCommunity, community);
      addItem("community_district", community, id);
    }
    for (const council of councils) {
      bumpMoney(byCouncil, council);
      addItem("council_district", council, id);
    }
  }

  for (const borough of ["Manhattan", "Bronx", "Brooklyn", "Queens", "Staten Island"]) {
    if (!byBorough[borough]) byBorough[borough] = emptyLensCounts();
  }
  for (const district of boundaries?.community_districts || []) {
    const id = normalizeCommunityDistrictId(district?.id || district?.boro_cd);
    if (!id || Number(id.slice(1)) > 18) continue;
    if (!byCommunity[id]) byCommunity[id] = emptyLensCounts();
  }
  for (const district of boundaries?.council_districts || []) {
    const id = normalizeCouncilDistrictId(district?.id);
    if (id && !byCouncil[id]) byCouncil[id] = emptyLensCounts();
  }

  return {
    basis: "contract_action_address",
    basis_label: "Located by contract response address",
    is_place_of_performance: false,
    by_level: {
      borough: byBorough,
      community_district: byCommunity,
      council_district: byCouncil,
    },
    citywide: emptyLensCounts(),
    virtual: emptyLensCounts(),
    unlocated,
    district_items: {
      by_level: Object.fromEntries(Object.entries(itemSets.by_level).map(([level, bags]) => [
        level,
        Object.fromEntries(Object.entries(bags).map(([id, values]) => [id, { money: sortedItemIds(values) }])),
      ])),
      citywide: { money: [] },
      virtual: { money: [] },
      unlocated: { money: sortedItemIds(itemSets.unlocated) },
    },
    records: { money: records },
    sources: { money: source },
    note:
      "Response logistics only. Counts name their submission, pre-bid, or document-pickup basis and are never merged into performance-place density.",
  };
}

/**
 * Build the full district_activity document from committed corpora.
 *
 * @param {object} opts
 * @param {object} opts.boundaries — district_boundaries.v1
 * @param {object[]} [opts.zapRows]
 * @param {object[]} [opts.propertyRows]
 * @param {object[]} [opts.meetingsRows]
 * @param {object[]} [opts.rulesRows]
 * @param {object[]} [opts.moneyRows]
 * @param {object[]} [opts.contractActionRows]
 * @param {object} [opts.mandateBacklinksLookup] — public notice → mandate reverse index
 * @param {object} [opts.districtCorpora] — client-readable descriptors for indexed rows
 * @param {string} [opts.builtAt]
 */
/**
 * Normalize a land_place_membership document for district-activity consumption.
 * Missing or corrupt inputs stay unavailable — never a successful empty index.
 */
export function resolveLandPlaceMembershipInput(doc) {
  if (doc == null) {
    return {
      status: "unavailable",
      reason: "land_place_membership_missing",
      index: null,
      generation_id: null,
      content_id: null,
      source_dates: null,
    };
  }
  if (!doc || typeof doc !== "object" || doc.schema !== LAND_PLACE_MEMBERSHIP_SCHEMA) {
    return {
      status: "unavailable",
      reason: "land_place_membership_corrupt",
      index: null,
      generation_id: null,
      content_id: null,
      source_dates: null,
    };
  }
  if (!doc.by_project || typeof doc.by_project !== "object"
    || !doc.by_geography || typeof doc.by_geography !== "object") {
    return {
      status: "unavailable",
      reason: "land_place_membership_corrupt",
      index: null,
      generation_id: null,
      content_id: null,
      source_dates: null,
    };
  }
  return {
    status: "ready",
    reason: null,
    index: doc,
    generation_id: doc.generation?.id || null,
    content_id: doc.generation?.content_id || null,
    source_dates: doc.source_dates || null,
  };
}

/**
 * Public NTA slots from one compact membership entry. Never invents NTA from
 * publisher CD/council fields or overlap crosswalks.
 */
export function landNtaSlotsFromMembershipEntry(entry) {
  if (!entry || typeof entry !== "object") return [];
  const places = entry.layers?.nta2020?.places;
  if (!Array.isArray(places) || !places.length) return [];
  const seen = new Set();
  const slots = [];
  for (const raw of places) {
    const ntaId = String(raw || "").trim();
    if (!ntaId || seen.has(ntaId)) continue;
    seen.add(ntaId);
    slots.push({
      nta2020: ntaId,
      location_role: "project_geometry",
      association_kind: entry.association_kind || LAND_PLACE_ASSOCIATION_KIND,
      method: LAND_PLACE_MEMBERSHIP_METHOD,
      geography_method: LAND_PLACE_MEMBERSHIP_METHOD,
      source_method: "land_place_membership",
      confidence_tier: "strong",
    });
  }
  return slots;
}

/**
 * Compare a Near You NTA land ID set against the shared place index reverse map.
 * Returns findings that fail when the materialized set drifts from L02.
 */
export function landDistrictActivityNtaFindings(activity, membership, ntaId) {
  const findings = [];
  const key = civicGeographyKey("nta2020", ntaId);
  if (!key) {
    findings.push(`invalid nta id ${ntaId}`);
    return findings;
  }
  const resolved = resolveLandPlaceMembershipInput(membership);
  const projectionStatus = activity?.geography_items?.coverage?.by_lens?.land?.types?.nta2020?.status
    || activity?.sources?.land?.place_membership?.status
    || null;
  if (resolved.status !== "ready") {
    if (projectionStatus !== "unavailable") {
      findings.push(
        `membership ${resolved.status} must yield unavailable land place query (got ${projectionStatus})`,
      );
    }
    const landIds = activity?.geography_items?.by_key?.[key]?.land;
    if (Array.isArray(landIds) && landIds.length > 0) {
      findings.push(`unavailable membership must not materialize land ids for ${ntaId}`);
    }
    return findings;
  }

  const expected = new Set(
    Array.isArray(membership?.by_geography?.nta2020?.[ntaId])
      ? membership.by_geography.nta2020[ntaId].map(String)
      : [],
  );
  const actualList = activity?.geography_items?.by_key?.[key]?.land;
  if (!Array.isArray(actualList)) {
    findings.push(`missing land array for ${key}`);
    return findings;
  }
  const actual = new Set(actualList.map(String));
  for (const id of expected) {
    if (!actual.has(id)) findings.push(`missing ${id} in ${ntaId}`);
  }
  for (const id of actual) {
    if (!expected.has(id)) findings.push(`extra ${id} in ${ntaId}`);
  }
  if (actual.size !== new Set(actualList).size) {
    findings.push(`duplicate land ids in ${ntaId}`);
  }
  return findings;
}

function vintageStamp(value) {
  if (typeof value !== "string" || !value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return `${value}T00:00:00.000Z`;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

function laterStamp(current, next) {
  if (!next) return current;
  if (!current || next > current) return next;
  return current;
}

function rowVintage(row) {
  let newest = vintageStamp(row?.stamp_value);
  const dates = row?.source_dates;
  if (!dates || typeof dates !== "object") return newest;
  const keys = Object.keys(dates);
  for (let index = 0; index < keys.length; index += 1) {
    newest = laterStamp(newest, vintageStamp(dates[keys[index]]));
  }
  return newest;
}

/** Newest input vintage, so an unchanged rebuild stamps the same built_at. */
export function districtActivityBuiltAt(inputs = {}) {
  let newest = vintageStamp(inputs.boundaries?.boundary_vintage);
  const corpora = inputs.districtCorpora || {};
  const keys = Object.keys(corpora);
  for (let index = 0; index < keys.length; index += 1) {
    newest = laterStamp(newest, rowVintage(corpora[keys[index]]));
  }
  if (!newest) {
    throw new Error("district activity rebuild has no input vintage to stamp built_at");
  }
  return newest;
}

export function buildDistrictActivity(opts = {}) {
  const boundaries = opts.boundaries;
  if (!boundaries || !boundaries.boundary_vintage) {
    throw new Error("buildDistrictActivity requires a labeled boundary layer");
  }

  // CD → councils via definitional intersects (multi-membership; centroid rejected).
  const cdIntersectsIndex = opts.cdIntersectsIndex
    || buildCommunityDistrictCouncilIntersectsIndex(opts.communityBoardGeography || {});

  const byBorough = Object.create(null);
  const byCommunity = Object.create(null);
  const byCouncil = Object.create(null);
  const builtAt = opts.builtAt || new Date().toISOString();
  // Exact request-id membership for map → list drill-throughs. These sets are
  // populated at the same moment as the choropleth counters, making the
  // generated artifact the single place interpretation layer for both.
  const districtItemSets = {
    by_level: {
      borough: Object.create(null),
      community_district: Object.create(null),
      council_district: Object.create(null),
    },
    citywide: emptyItemLensSets(),
    virtual: emptyItemLensSets(),
    unlocated: emptyItemLensSets(),
  };
  const records = Object.fromEntries(LENSES.map((lens) => [lens, Object.create(null)]));
  const citywideBag = emptyLensCounts();
  const virtualBag = emptyLensCounts();
  const unlocated = emptyLensCounts();
  const unlocatedReasons = {
    land: Object.create(null),
    property: Object.create(null),
    meetings: Object.create(null),
    rules: Object.create(null),
    money: Object.create(null),
  };
  const sources = {
    land: {
      corpus: opts.districtCorpora?.land?.corpus || "land_project_catalog",
      counted: 0,
      located: 0,
      by_method: Object.create(null),
    },
    property: { corpus: "property_domain_observations", counted: 0, located: 0, by_method: Object.create(null) },
    meetings: {
      corpus: opts.districtCorpora?.meetings?.corpus || "meetings_domain_observations",
      counted: 0,
      located: 0,
      excluded: 0,
      excluded_by_source: Object.create(null),
      by_method: Object.create(null),
    },
    rules: { corpus: "rules_domain_observations", counted: 0, located: 0, by_method: Object.create(null) },
    money: { corpus: "money_domain_observations", counted: 0, located: 0, by_method: Object.create(null) },
  };
  const geographyMemberships = new Map();
  const geographyItemSets = new Map();
  const geographyDefinitions = new Map();

  function addGeographyItem(lens, itemId, geography) {
    if (!itemId || geography?.visibility !== "public") return;
    if (!geographyItemSets.has(geography.key)) geographyItemSets.set(geography.key, emptyItemLensSets());
    geographyItemSets.get(geography.key)[lens].add(String(itemId));
    if (!geographyDefinitions.has(geography.key)) {
      geographyDefinitions.set(geography.key, {
        key: geography.key,
        type: geography.type,
        id: geography.id,
        label: geography.label,
        class: geography.class,
        source_id: geography.source_id,
        boundary_vintage: geography.boundary_vintage,
      });
    }
  }

  function itemSubjectRef(lens, itemId) {
    if (lens === "meetings" && String(itemId || "").startsWith("meeting:")) {
      return formatSubjectRef("meeting", String(itemId).slice("meeting:".length));
    }
    return formatSubjectRef(lens === "land" ? "project" : "notice", itemId);
  }

  function recordGeographyMembership(lens, level, id, itemId, slot = {}) {
    const from = itemSubjectRef(lens, itemId);
    const to = geographySubjectRef(level, id);
    if (!from || !to) return;
    const route = geographyPlacementDecision(slot);
    const locality = slot.locality || localityForSlot(lens, slot);
    const edge = makeSubjectLink({
      type: "located_in",
      from,
      to,
      method: GEOGRAPHY_LOCATION_METHOD,
      method_version: GEOGRAPHY_LOCATION_METHOD_VERSION,
      confidence: locality.confidence || slot.confidence_tier || null,
      evidence: {
        basis: "district_activity_placement",
        lens,
        location_role: locality.location_role,
        locality_basis: locality.basis,
        placement_method: slot.geography_method || slot.method || "structured_bag",
        source_method: slot.source_method || null,
        ...(locality.association_kind || slot.association_kind
          ? { association_kind: locality.association_kind || slot.association_kind }
          : {}),
        boundary_vintage: String(boundaries.boundary_vintage),
        provenance: locality.provenance,
      },
    });
    if (!edge) return;
    const candidate = {
      ...edge,
      decision: route.decision,
      reason: route.reason,
      location_role: locality.location_role,
      basis: locality.basis,
      ...(locality.association_kind || slot.association_kind
        ? { association_kind: locality.association_kind || slot.association_kind }
        : {}),
      provenance: locality.provenance,
    };
    // Role-specific edges share a geography key but keep separate evidence so a
    // venue membership and board jurisdiction over the same district both survive.
    const roleKey = locality.location_role || candidate.location_role || "";
    const key = `${lens}|${from}|${to}|${roleKey}`;
    const previous = geographyMemberships.get(key);
    if (!previous || (previous.decision === "evidence_only" && candidate.decision === "public")) {
      geographyMemberships.set(key, candidate);
    }
  }

  function bumpMethod(lens, method) {
    const key = method || "unknown";
    sources[lens].by_method[key] = (sources[lens].by_method[key] || 0) + 1;
  }

  function bumpUnlocatedReason(lens, reason) {
    const key = reason || "no_place_signal";
    unlocatedReasons[lens][key] = (unlocatedReasons[lens][key] || 0) + 1;
  }

  function addDistrictItem(lens, level, id, itemId, slot = {}) {
    if (!LENSES.includes(lens) || !id || !itemId) return;
    const levelBag = districtItemSets.by_level[level];
    if (!levelBag[id]) levelBag[id] = emptyItemLensSets();
    levelBag[id][lens].add(String(itemId));
    recordGeographyMembership(lens, level, id, itemId, slot);
  }

  function addBucketItem(lens, bucket, itemId) {
    if (!LENSES.includes(lens) || !itemId) return;
    districtItemSets[bucket][lens].add(String(itemId));
  }

  function isCitywideSlot(slot) {
    return isCitywidePlacement(slot);
  }

  function isVirtualSlot(slot) {
    return isVirtualPlacement(slot);
  }

  function placeCouncilsFromCommunity(lens, cd, itemId, slot = {}, primaryMethodRef = null) {
    const councils = councilDistrictsIntersectingCommunity(cd, cdIntersectsIndex);
    const locality = localityForSlot(lens, slot);
    for (const fromCd of councils) {
      bump(byCouncil, fromCd, lens);
      addDistrictItem(lens, "council_district", fromCd, itemId, {
        ...slot,
        council: fromCd,
        method: CD_INTERSECTS_COUNCIL_METHOD,
        geography_method: CD_INTERSECTS_COUNCIL_METHOD,
        council_method: CD_INTERSECTS_COUNCIL_METHOD,
        locality,
      });
    }
    if (councils.length && primaryMethodRef && !primaryMethodRef.method) {
      primaryMethodRef.method = CD_INTERSECTS_COUNCIL_METHOD;
    }
    return councils.length > 0;
  }

  function place(lens, { borough, community, council, method }, itemId = null) {
    sources[lens].counted += 1;
    let placed = false;
    const normalizedCommunity = normalizeCommunityDistrictId(community);
    const regularCommunity = regularCommunityDistrictId(community);
    let resolvedCouncil = council ? normalizeCouncilDistrictId(council) : null;
    if (regularCommunity) {
      const cd = regularCommunity;
      if (cd) {
        bump(byCommunity, cd, lens);
        addDistrictItem(lens, "community_district", cd, itemId);
        const b = borough || boroughFromCommunityId(cd);
        if (b && b !== "Citywide" && b !== "Virtual") {
          bump(byBorough, b, lens);
          addDistrictItem(lens, "borough", b, itemId);
        }
        // Council join when publisher field missing: definitional CD∩council intersects.
        if (!resolvedCouncil) {
          const methodRef = { method };
          if (placeCouncilsFromCommunity(lens, cd, itemId, { community: cd, borough: b }, methodRef)) {
            method = method || methodRef.method;
            placed = true;
          }
        }
        placed = true;
      }
    }
    if (!regularCommunity && normalizedCommunity) {
      const b = borough || boroughFromCommunityId(normalizedCommunity);
      if (b && b !== "Citywide" && b !== "Virtual") {
        bump(byBorough, b, lens);
        addDistrictItem(lens, "borough", b, itemId);
        placed = true;
      }
    }
    if (resolvedCouncil) {
      bump(byCouncil, resolvedCouncil, lens);
      addDistrictItem(lens, "council_district", resolvedCouncil, itemId);
      placed = true;
    }
    if (borough === "Citywide" || method === "citywide") {
      citywideBag[lens] = (citywideBag[lens] || 0) + 1;
      bump(byBorough, "Citywide", lens);
      addBucketItem(lens, "citywide", itemId);
      placed = true;
    } else if (borough === "Virtual" || method === "virtual_only") {
      virtualBag[lens] = (virtualBag[lens] || 0) + 1;
      bump(byBorough, "Virtual", lens);
      addBucketItem(lens, "virtual", itemId);
      placed = true;
    } else if (!placed && borough) {
      bump(byBorough, borough, lens);
      addDistrictItem(lens, "borough", borough, itemId);
      placed = true;
    }
    if (placed) {
      sources[lens].located += 1;
      if (method) bumpMethod(lens, method);
    } else {
      unlocated[lens] += 1;
      addBucketItem(lens, "unlocated", itemId);
    }
  }

  /**
   * Count one source row once in sources.counted, fan out to districts, and
   * mark located if any slot placed. Multi-place rows bump district bags once
   * each without inflating sources.counted (unlike multi-CD ZAP, which is
   * multi-row intentional). Citywide / virtual slots go to first-class bags.
   */
  function placeSlots(lens, slots, itemId = null) {
    sources[lens].counted += 1;
    if (!slots.length) {
      unlocated[lens] += 1;
      addBucketItem(lens, "unlocated", itemId);
      bumpUnlocatedReason(lens, slots.unlocated_reason || "no_place_signal");
      return;
    }
    let placed = false;
    let method = null;
    let sawCitywide = false;
    let sawVirtual = false;
    for (const slot of slots) {
      let slotPlaced = false;
      if (slot.method) method = slot.method;
      if (isVirtualSlot(slot)) {
        sawVirtual = true;
        slotPlaced = true;
        continue;
      }
      if (isCitywideSlot(slot)) {
        sawCitywide = true;
        slotPlaced = true;
        // Still also record in borough Citywide bag below.
        continue;
      }
      if (slot.community) {
        const normalizedCommunity = normalizeCommunityDistrictId(slot.community);
        const cd = regularCommunityDistrictId(slot.community);
        if (normalizedCommunity) {
          const b = slot.borough || boroughFromCommunityId(normalizedCommunity);
          if (cd) {
            bump(byCommunity, cd, lens);
            addDistrictItem(lens, "community_district", cd, itemId, slot);
          }
          if (b && b !== "Citywide" && b !== "Virtual") {
            bump(byBorough, b, lens);
            addDistrictItem(lens, "borough", b, itemId, slot);
          }
          // Supplement councils from definitional CD∩council intersects (multi-membership).
          // Special/joint-interest areas have no regular CD subject, so their
          // borough/council memberships above are the complete graph mapping.
          if (cd && !slot.council) {
            const methodRef = { method: null };
            if (placeCouncilsFromCommunity(lens, cd, itemId, slot, methodRef)) {
              // Keep publisher-CD / source method as the primary row label when present;
              // intersects is the council-supplement method on geography memberships.
              if (!method || method === slot.method) {
                method = method || slot.method || methodRef.method;
              }
            }
          }
          slotPlaced = true;
        }
      }
      if (slot.council) {
        const id = normalizeCouncilDistrictId(slot.council);
        if (id) {
          bump(byCouncil, id, lens);
          addDistrictItem(lens, "council_district", id, itemId, {
            ...slot,
            method: slot.council_method || slot.method,
            geography_method: slot.council_method || slot.geography_method || slot.method,
          });
          slotPlaced = true;
        }
      }
      if (!slotPlaced && slot.borough && slot.borough !== "Citywide" && slot.borough !== "Virtual") {
        bump(byBorough, slot.borough, lens);
        addDistrictItem(lens, "borough", slot.borough, itemId, slot);
        slotPlaced = true;
      }
      if (slotPlaced) placed = true;
    }
    if (sawCitywide) {
      citywideBag[lens] = (citywideBag[lens] || 0) + 1;
      bump(byBorough, "Citywide", lens);
      addBucketItem(lens, "citywide", itemId);
      placed = true;
      method = method || "citywide";
    }
    if (sawVirtual) {
      virtualBag[lens] = (virtualBag[lens] || 0) + 1;
      bump(byBorough, "Virtual", lens);
      addBucketItem(lens, "virtual", itemId);
      placed = true;
      method = method || "virtual_only";
    }
    if (placed) {
      sources[lens].located += 1;
      bumpMethod(lens, method);
    } else {
      unlocated[lens] += 1;
      addBucketItem(lens, "unlocated", itemId);
      bumpUnlocatedReason(lens, slots.unlocated_reason || "no_place_signal");
    }
  }

  function record(lens, row, slots) {
    const compact = compactDistrictRecord(lens, row, slots);
    if (compact) {
      compact.place = geographiesForSlots(lens, slots, opts.geographyLayers || []);
      records[lens][compact.id] = compact;
      for (const geography of compact.place.geographies) addGeographyItem(lens, compact.id, geography);
    }
    return compact?.id || null;
  }

  // Land — publisher community_district retained separately; public NTA slots
  // come only from the shared land_place_membership index (no CD→NTA crosswalk).
  const landPlaceResolved = resolveLandPlaceMembershipInput(opts.landPlaceMembership);
  const landPlaceIndex = landPlaceResolved.status === "ready" ? landPlaceResolved.index : null;
  let landPlaceSpatiallyMatched = 0;
  let landPlacePartiallyCovered = 0;
  for (const row of opts.zapRows || []) {
    const cds = parseZapCommunityDistricts(row.community_district);
    const boro = canonBorough(row.borough) || (cds[0] ? boroughFromCommunityId(cds[0]) : null);
    const publisherCouncil = normalizeCouncilDistrictId(
      row.cc_district || row.council_district || row.city_council_district,
    );
    const publisherSlots = cds.length
      ? cds.map((cd) => ({
          borough: boro,
          community: cd,
          council: publisherCouncil,
          // Publisher CD is the primary land method; council supplement is labeled
          // cd_intersects_council when placeSlots fans out definitional intersects.
          method: publisherCouncil ? "publisher_council" : "publisher_district",
          geography_method: "publisher_district",
          council_method: publisherCouncil ? "publisher_council" : null,
        }))
      : [{
        borough: boro,
        community: null,
        council: publisherCouncil,
        method: publisherCouncil ? "publisher_council" : null,
      }];
    const projectId = String(row.project_id || row.request_id || row.id || "");
    const membershipEntry = landPlaceIndex && projectId
      ? landPlaceIndex.by_project?.[projectId] || null
      : null;
    const ntaSlots = landNtaSlotsFromMembershipEntry(membershipEntry);
    if (membershipEntry && ntaSlots.length) landPlaceSpatiallyMatched += 1;
    const ntaCoverage = landPlaceLayerCoverage(membershipEntry, "nta2020");
    if (ntaCoverage && ntaCoverage.matched < ntaCoverage.total) landPlacePartiallyCovered += 1;
    const slots = [...publisherSlots, ...ntaSlots];
    const itemId = record("land", row, slots);
    placeSlots("land", slots, itemId);
  }
  sources.land.place_membership = {
    status: landPlaceResolved.status,
    reason: landPlaceResolved.reason || null,
    generation_id: landPlaceResolved.generation_id || null,
    content_id: landPlaceResolved.content_id || null,
    source_dates: landPlaceResolved.source_dates || null,
    association_kind: LAND_PLACE_ASSOCIATION_KIND,
    admitted: (opts.zapRows || []).length,
    spatially_matched: landPlaceResolved.status === "ready" ? landPlaceSpatiallyMatched : null,
    partially_covered: landPlaceResolved.status === "ready" ? landPlacePartiallyCovered : null,
    match_bound: landPlaceResolved.status === "ready" ? "spatially_matched_population" : null,
  };

  // Property — geometry → point-in-polygon; else borough-only.
  for (const row of opts.propertyRows || []) {
    const placements = propertyPlacementsFromRow(row, boundaries);
    const itemId = record("property", row, placements);
    placeSlots("property", placements, itemId);
  }

  const placeOpts = {
    communityBoardGeography: opts.communityBoardGeography || null,
    recordLocationMemberships: opts.recordLocationMemberships || null,
    recordLocationProjection: opts.recordLocationProjection || null,
    locationMembershipsForRow: opts.locationMembershipsForRow || null,
  };

  // Meetings — venue geocode + boundary PIP / CD resolve; virtual → Virtual bag.
  for (const row of opts.meetingsRows || []) {
    // OATH and PDC publish meeting identity and time but no hearing office or
    // other place signal. Keep those sessions in the meetings calendar, while
    // excluding them from district activity rather than presenting them as
    // residual geography.
    // Office closures and trial calendar entries are not meetings to list.
    if (["oath_trial_calendar", "pdc_calendar"].includes(row?.source_system) || meetingEntryKind(row) !== "meeting") {
      sources.meetings.counted += 1;
      sources.meetings.excluded += 1;
      sources.meetings.excluded_by_source[row.source_system] =
        (sources.meetings.excluded_by_source[row.source_system] || 0) + 1;
      continue;
    }
    const placements = meetingPlacementsFromRow(row, boundaries, placeOpts);
    const itemId = record("meetings", row, placements);
    placeSlots("meetings", placements, itemId);
  }

  // Rules — rule-scope / hearing extractors; citywide → Citywide bag.
  for (const row of opts.rulesRows || []) {
    const placements = rulePlacementsFromRow(row, boundaries, placeOpts);
    const itemId = record("rules", row, placements);
    placeSlots("rules", placements, itemId);
  }

  // Money — publisher geo, coords/gazetteer PIP, citywide phrase, service borough.
  // Skip synthetic warehouse FIX* sample rows so offline ER fixtures do not
  // inflate map unlocated / no_place_signal accounting.
  for (const row of opts.moneyRows || []) {
    if (isSyntheticWarehouseFixtureRow(row)) continue;
    const placements = moneyPlacementsFromRow(row, boundaries, placeOpts);
    const itemId = record("money", row, placements);
    placeSlots("money", placements, itemId);
  }

  const contractActionBasis = buildContractActionBasisLayer(
    opts.contractActionRows || [],
    boundaries,
  );

  // Ensure every borough / regular CD / council id has a counts bag and an
  // item-membership bag (zeros / empty lists OK). Count bags already seeded
  // empty districts; district_items must too — a zero-activity district is a
  // valid state, and digests / Near You slices must not treat omission as
  // absence of the district itself.
  for (const b of ["Manhattan", "Bronx", "Brooklyn", "Queens", "Staten Island"]) {
    if (!byBorough[b]) byBorough[b] = emptyLensCounts();
    if (!districtItemSets.by_level.borough[b]) {
      districtItemSets.by_level.borough[b] = emptyItemLensSets();
    }
  }
  // First-class non-polygon bags when any lens used them.
  if (Object.values(citywideBag).some((n) => n > 0) && !byBorough.Citywide) {
    byBorough.Citywide = emptyLensCounts();
  }
  if (Object.values(virtualBag).some((n) => n > 0) && !byBorough.Virtual) {
    byBorough.Virtual = emptyLensCounts();
  }
  for (const id of GEOGRAPHY_COMMUNITY_DISTRICT_IDS) {
    if (!byCommunity[id]) byCommunity[id] = emptyLensCounts();
    if (!districtItemSets.by_level.community_district[id]) {
      districtItemSets.by_level.community_district[id] = emptyItemLensSets();
    }
  }
  for (const d of boundaries.community_districts || []) {
    const id = d?.id;
    if (!id) continue;
    const num = Number(String(id).slice(1));
    if (Number.isFinite(num) && num > 18) continue;
    if (!byCommunity[id]) byCommunity[id] = emptyLensCounts();
    if (!districtItemSets.by_level.community_district[id]) {
      districtItemSets.by_level.community_district[id] = emptyItemLensSets();
    }
  }
  for (const id of GEOGRAPHY_COUNCIL_DISTRICT_IDS) {
    if (!byCouncil[id]) byCouncil[id] = emptyLensCounts();
    if (!districtItemSets.by_level.council_district[id]) {
      districtItemSets.by_level.council_district[id] = emptyItemLensSets();
    }
  }
  for (const d of boundaries.council_districts || []) {
    const id = d?.id != null ? String(d.id) : null;
    if (!id) continue;
    if (!byCouncil[id]) byCouncil[id] = emptyLensCounts();
    if (!districtItemSets.by_level.council_district[id]) {
      districtItemSets.by_level.council_district[id] = emptyItemLensSets();
    }
  }

  const sortedIds = (set) => [...set].sort();
  const serializeLevel = (levelBag) => Object.fromEntries(
    Object.entries(levelBag).map(([id, lenses]) => [id,
      Object.fromEntries(LENSES.map((lens) => [lens, sortedIds(lenses[lens])]))]),
  );
  const districtItems = {
    schema: "cityscroll.district_items.v1",
    boundary_vintage: String(boundaries.boundary_vintage),
    built_at: builtAt,
    lenses: LENSES.slice(),
    corpora: opts.districtCorpora || {},
    by_level: {
      borough: serializeLevel(districtItemSets.by_level.borough),
      community_district: serializeLevel(districtItemSets.by_level.community_district),
      council_district: serializeLevel(districtItemSets.by_level.council_district),
    },
    citywide: Object.fromEntries(LENSES.map((lens) => [lens, sortedIds(districtItemSets.citywide[lens])])),
    virtual: Object.fromEntries(LENSES.map((lens) => [lens, sortedIds(districtItemSets.virtual[lens])])),
    unlocated: Object.fromEntries(LENSES.map((lens) => [lens, sortedIds(districtItemSets.unlocated[lens])])),
    note: "Exact list membership stamped by the same placement pass as map counts; no client-side place reinterpretation.",
  };
  const landPlaceCoverage = sources.land.place_membership || {
    status: "unavailable",
    reason: "land_place_membership_missing",
  };
  const landNtaCoverageStatus = landPlaceCoverage.status === "ready" ? "ready" : "unavailable";
  const geographyItems = {
    schema: "cityscroll.geography_items.v1",
    built_at: builtAt,
    lenses: LENSES.slice(),
    public_types: NEAR_YOU_PUBLIC_GEOGRAPHY_TYPES.slice(),
    definitions: Object.fromEntries([...geographyDefinitions.entries()].sort(([left], [right]) =>
      left.localeCompare(right))),
    by_key: Object.fromEntries([...geographyItemSets.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, lenses]) => {
        // Per-lens observed membership only. A missing lens key stays
        // unfilterable / source_unavailable for that category alone. Never fill
        // empty sibling-lens arrays because another category admitted the place:
        // that incidental cross-category completeness made Chelsea meetings flip
        // between unsupported and numeric zero when an unrelated property row
        // appeared. Land still publishes an explicit [] under a ready place-
        // membership index so Land numeric zero remains distinct in by_key.
        const bag = Object.create(null);
        for (const lens of LENSES) {
          const ids = sortedIds(lenses[lens]);
          if (ids.length > 0) {
            bag[lens] = ids;
            continue;
          }
          if (lens === "land" && landNtaCoverageStatus === "ready") {
            bag[lens] = [];
          }
        }
        return [key, bag];
      })),
    coverage: {
      status: "ready",
      by_lens: {
        land: {
          // Publisher borough/CD/council land axes remain queryable; only the
          // shared-index NTA place query follows membership availability.
          status: "ready",
          source: "land_place_membership",
          association_kind: LAND_PLACE_ASSOCIATION_KIND,
          generation_id: landPlaceCoverage.generation_id || null,
          content_id: landPlaceCoverage.content_id || null,
          // Preserve the membership document's own vintages; build time is not a substitute.
          source_dates: landPlaceCoverage.source_dates || null,
          admitted: landPlaceCoverage.admitted ?? null,
          spatially_matched: landPlaceCoverage.spatially_matched ?? null,
          partially_covered: landPlaceCoverage.partially_covered ?? null,
          // Zero known matches are bounded to the spatially matched population.
          match_bound: landPlaceCoverage.match_bound || null,
          types: {
            nta2020: {
              status: landNtaCoverageStatus,
              reason: landPlaceCoverage.reason || null,
              generation_id: landPlaceCoverage.generation_id || null,
              content_id: landPlaceCoverage.content_id || null,
              source_dates: landPlaceCoverage.source_dates || null,
              match_bound: landPlaceCoverage.match_bound || null,
            },
          },
        },
        // Point/venue-mapped lenses publish corpus readiness without claiming a
        // closed NTA census. Missing by_key lens entries stay unfilterable;
        // measured zero requires an explicit empty array from that lens alone.
        ...Object.fromEntries(["property", "rules", "meetings", "money"].map((lens) => [lens, {
          status: "ready",
          source: sources[lens]?.corpus || opts.districtCorpora?.[lens]?.corpus || null,
          counted: sources[lens]?.counted ?? null,
          located: sources[lens]?.located ?? null,
          match_bound: "observed_nta_membership_only",
          types: {
            nta2020: {
              status: "observed_only",
              reason: "nta_membership_is_observed_hit_only",
              match_bound: "observed_nta_membership_only",
            },
          },
        }])),
      },
    },
    note: "Public typed geography membership from the same role- and basis-preserving placement pass as Near You. Sanitation districts and BIDs remain ingestion-only. Land NTA slots come from land_place_membership only. Non-land NTA slots are observed hits only: a missing lens key is unfilterable, never a sibling-fabricated zero.",
  };

  // For indexed lenses, the set cardinality is the authoritative count. This
  // also prevents a multi-signal row from incrementing one district twice.
  for (const [level, countBag] of Object.entries({
    borough: byBorough,
    community_district: byCommunity,
    council_district: byCouncil,
  })) {
    const itemBag = districtItems.by_level[level];
    for (const [id, counts] of Object.entries(countBag)) {
      for (const lens of districtItems.lenses) {
        const special = level === "borough" && id === "Citywide"
          ? districtItems.citywide[lens]
          : level === "borough" && id === "Virtual"
            ? districtItems.virtual[lens]
            : null;
        counts[lens] = special ? special.length : (itemBag[id]?.[lens]?.length || 0);
      }
    }
  }
  for (const lens of districtItems.lenses) {
    citywideBag[lens] = districtItems.citywide[lens].length;
    virtualBag[lens] = districtItems.virtual[lens].length;
    unlocated[lens] = districtItems.unlocated[lens].length;
    sources[lens].indexed = new Set([
      ...Object.values(districtItems.by_level.borough).flatMap((bag) => bag[lens]),
      ...districtItems.citywide[lens],
      ...districtItems.virtual[lens],
      ...districtItems.unlocated[lens],
    ]).size;
  }

  const geographyEdges = [...geographyMemberships.values()].sort((left, right) =>
    left.from.localeCompare(right.from)
      || left.to.localeCompare(right.to)
      || left.evidence.lens.localeCompare(right.evidence.lens),
  );
  const publicGeographyEdges = geographyEdges
    .filter((edge) => edge.decision === "public")
    .map(({ reason: _reason, ...edge }) => edge);
  const evidenceOnlyGeographyEdges = geographyEdges.filter((edge) => edge.decision === "evidence_only");
  const geographyAuditByLens = Object.fromEntries(LENSES.map((lens) => {
    const polygonMemberships = Object.values(districtItems.by_level)
      .flatMap((levelBag) => Object.values(levelBag))
      .reduce((sum, bag) => sum + (bag?.[lens]?.length || 0), 0);
    const lensEdges = geographyEdges.filter((edge) => edge.evidence.lens === lens);
    const uniquePolygonPairs = new Set(
      lensEdges.map((edge) => `${edge.from}|${edge.to}`),
    ).size;
    const byMethod = Object.create(null);
    for (const edge of lensEdges) {
      const method = edge.evidence.placement_method;
      if (!byMethod[method]) byMethod[method] = { public: 0, evidence_only: 0, total: 0 };
      byMethod[method][edge.decision] += 1;
      byMethod[method].total += 1;
    }
    const publicEdges = lensEdges.filter((edge) => edge.decision === "public").length;
    const evidenceOnlyEdges = lensEdges.length - publicEdges;
    return [lens, {
      polygon_memberships: polygonMemberships,
      unique_geography_pairs: uniquePolygonPairs,
      public_edges: publicEdges,
      evidence_only_edges: evidenceOnlyEdges,
      // Distinct record×geography pairs match polygon bags; multiple roles may
      // share one pair and therefore produce more edges than memberships.
      reconciled: polygonMemberships === uniquePolygonPairs,
      by_method: byMethod,
      // PS-04 AC8: coverage by the one canonical evidence tier, this lens only.
      by_tier: summarizeLocationEvidenceTiers(lensEdges.map((edge) => ({
        method: edge.evidence.placement_method,
        confidence_tier: edge.confidence,
      }))).by_tier,
    }];
  }));
  const polygonMemberships = Object.values(geographyAuditByLens)
    .reduce((sum, row) => sum + row.polygon_memberships, 0);
  const uniqueGeographyPairs = Object.values(geographyAuditByLens)
    .reduce((sum, row) => sum + row.unique_geography_pairs, 0);
  // PS-04 AC8: local_matches_by_evidence_tier, citywide and by domain (lens).
  const evidenceTierTotals = summarizeLocationEvidenceTiers(
    geographyEdges.map((edge) => ({
      method: edge.evidence.placement_method,
      confidence_tier: edge.confidence,
      domain: edge.evidence.lens,
    })),
    { domainOf: (item) => item.domain },
  );
  const geographySubjects = {
    schema: GEOGRAPHY_SUBJECT_GRAPH_SCHEMA,
    boundary_vintage: String(boundaries.boundary_vintage),
    built_at: builtAt,
    nodes: geographySubjectNodes(),
    public_edges: publicGeographyEdges,
    evidence_only_edges: evidenceOnlyGeographyEdges,
    audit: {
      schema: "cityscroll.geography_located_in_audit.v1",
      polygon_memberships: polygonMemberships,
      unique_geography_pairs: uniqueGeographyPairs,
      public_edges: publicGeographyEdges.length,
      evidence_only_edges: evidenceOnlyGeographyEdges.length,
      reconciled: Object.values(geographyAuditByLens).every((row) => row.reconciled)
        && polygonMemberships === uniqueGeographyPairs,
      by_lens: geographyAuditByLens,
      non_polygon: {
        citywide: { ...citywideBag },
        virtual: { ...virtualBag },
        unlocated: { ...unlocated },
      },
      note: "Each polygon membership has at least one routed located_in candidate; distinct record×geography pairs reconcile to membership bags while separate venue and jurisdiction roles may share a pair. Citywide, virtual, and unlocated remain non-polygon buckets. Weak agency-HQ and vendor fallbacks remain evidence-only.",
    },
  };

  const mandateBacklinksLookup = opts.mandateBacklinksLookup || {};
  let explanationRecordCount = 0;
  let explanationCandidateCount = 0;
  if (mandateBacklinksLookup.schema === "cityscroll.notice_mandate_backlinks.v1") {
    for (const lens of LENSES) {
      for (const record of Object.values(records[lens])) {
        const candidates = buildNearYouExplanationCandidates({
          record,
          lens,
          locatedEdges: publicGeographyEdges,
          geographyNodes: geographySubjects.nodes,
          mandateBacklinks: mandateBacklinksLookup.by_notice?.[record.id] || [],
          reverseIndexMethod: mandateBacklinksLookup.method,
        });
        if (!candidates.length) continue;
        record.why_here_candidates = candidates;
        explanationRecordCount += 1;
        explanationCandidateCount += candidates.length;
      }
    }
  }

  return {
    schema: DISTRICT_ACTIVITY_SCHEMA,
    boundary_vintage: String(boundaries.boundary_vintage),
    built_at: builtAt,
    levels: ["borough", "community_district", "council_district"],
    lenses: LENSES.slice(),
    by_level: {
      borough: byBorough,
      community_district: byCommunity,
      council_district: byCouncil,
    },
    // First-class non-district bags — shown on the map surface at every level
    // so city-scale rules and virtual meetings do not leave districts looking dead.
    citywide: { ...citywideBag },
    virtual: { ...virtualBag },
    unlocated: { ...unlocated },
    unlocated_reasons: unlocatedReasons,
    sources,
    district_items: districtItems,
    geography_items: geographyItems,
    geography_subjects: geographySubjects,
    // PS-04 AC8: local_matches_by_evidence_tier, one canonical read (site/location_evidence_tier.mjs)
    // for the whole geography graph, and by domain (lens) — see geography_subjects.audit.by_lens[*].by_tier
    // for the same breakdown scoped to one lens.
    evidence_tier_totals: evidenceTierTotals,
    explanation_paths: {
      schema: "cityscroll.near_you_explanation_paths.v1",
      reverse_index_schema: mandateBacklinksLookup.schema || null,
      reverse_index_method: mandateBacklinksLookup.method || null,
      reverse_index_generated_at: mandateBacklinksLookup.generated_at || null,
      records: explanationRecordCount,
      candidates: explanationCandidateCount,
      note: "Offline candidates join public located_in edges to public cross-spine mandate backlinks. The Near-you renderer selects at most one exact place match per card.",
    },
    records,
    basis_layers: {
      contract_action_address: contractActionBasis,
    },
    note: "Precomputed per-district per-lens activity for the map exploration surface. Counts use committed corpora + human-derivation extractors + offline civic-address gazetteer PIP against the boundary layer (method + confidence). Citywide and virtual are first-class buckets, not invented district pins. Unlocated items stay in unlocated with a reason.",
  };
}

export { compactDerivationStamp, placeFromDerivations };
