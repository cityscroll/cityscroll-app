/**
 * Publisher-neutral acquisition and materialization for the fixed DOT pilot.
 *
 * This module is intentionally an acquisition boundary: resident builders consume
 * the retained materialization and never call a publisher.  A consultation round
 * owns its channels; a channel URL is not an identity.
 */
import { createBoundedCommunityBoardTransport, COMMUNITY_BOARD_TRANSPORT_DEFAULTS } from "./community_board_source_adapters.mjs";
import { decodeFormstackResponse } from "./consultation_publisher_adapters.mjs";

export const CONSULTATION_SCHEMA = "cityscroll.consultation_materialization.v1";
export const CONSULTATION_SOURCE_SCHEMA = "cityscroll.consultation_source_observation.v1";
export const CONSULTATION_TRANSPORT_DEFAULTS = Object.freeze({
  ...COMMUNITY_BOARD_TRANSPORT_DEFAULTS,
  responseCapBytes: 5_000_000,
  parserVersion: "consultation_acquisition.v1",
});

const source = (id, role, url, locator, sourceHash = null, maxBytes = null) => ({
  id, role, url, source_hash: sourceHash, field_locator: locator,
  max_bytes: maxBytes,
});

// The set is closed by design. New URLs are candidates until separately reviewed.
export const DOT_PILOT_SEEDS = Object.freeze([
  {
    id: "dot-fast-buses-central-brooklyn",
    title: "Fast Buses: Central Brooklyn",
    category: "Transit service and corridor priorities",
    organizer: "NYC Department of Transportation",
    purpose: "Share priorities for bus service and corridor improvements along Church, Flatbush and Utica avenues.",
    geography: { kind: "corridor", labels: ["Church Avenue", "Flatbush Avenue", "Utica Avenue"], evidence: "organizer_project_copy" },
    deadline: { value: "2026-10-31", precision: "day", source: "questionnaire_copy" },
    sources: [
      source("fast-buses-project", "organizer_invitation", "https://nycdotprojects.info/project/fast-buses-central-brooklyn", "main h1; main article; response links", "8246f785cc670fac2e4f0834e1adc418326854b72dc6428bebbb004cc66bfb4b"),
      source("fast-buses-survey", "survey", "https://www.surveymonkey.com/r/fastbuses-centralbk", "questionnaire body: deadline and duration", "ea09ee4ebc60311680bb644fa2b4ff05843858f632416faed252a933ee1d00c7"),
      source("fast-buses-map", "feedback_map", "https://nycdotprojects.info/project-feedback-map/feedback-map-centralbk", "organizer project link; public map response affordance", "e582ecfb8e85be21db338c758e60e77a697c76fce880a024c01b70f764e72823"),
    ],
    channels: [
      { id: "fast-buses-survey", kind: "survey", label: "Complete the questionnaire", url: "https://www.surveymonkey.com/r/fastbuses-centralbk", state: "listed", open_now: false, deadline: "2026-10-31", duration_minutes: { min: 3, max: 5 } },
      { id: "fast-buses-map", kind: "feedback_map", label: "Open the feedback map", url: "https://nycdotprojects.info/project-feedback-map/feedback-map-centralbk", state: "listed", open_now: false },
    ],
  },
  {
    id: "dot-coney-island-transportation-study",
    title: "Coney Island Transportation Study",
    category: "Street and neighborhood design",
    organizer: "NYC Department of Transportation",
    purpose: "Share transportation and street-design issues for the Coney Island study area.",
    geography: { kind: "place_label", labels: ["Coney Island"], evidence: "organizer_project_title" },
    deadline: null,
    sources: [
      source("coney-island-project", "organizer_invitation", "https://nycdotprojects.info/project/coney-island-transportation-study", "main h1; main article; response link", "77992a53a53cdb08b3c9d422aadcd618753619ceeb341289e4d11e7ba6ac335e"),
      source("coney-island-map", "feedback_map", "https://nycdotprojects.info/project-feedback-map/traffic-and-transportation-issues-map", "public map response form; no deadline claim", "8a4264663671164187adebe96248a08d8668336e3b929fb7d3b8fa0d0f28f58f"),
    ],
    channels: [
      { id: "coney-island-map", kind: "feedback_map", label: "Open the feedback map", url: "https://nycdotprojects.info/project-feedback-map/traffic-and-transportation-issues-map", state: "listed", open_now: false },
    ],
  },
  {
    id: "dot-secure-bike-parking",
    title: "Secure Bike Parking",
    category: "Facility siting",
    organizer: "NYC Department of Transportation",
    purpose: "Suggest locations for secure bicycle parking across New York City.",
    geography: { kind: "citywide", labels: ["New York City"], evidence: "organizer_program_scope" },
    deadline: null,
    sources: [
      source("secure-bike-project", "organizer_invitation", "https://nycdotprojects.info/project/secure-bike-parking-program", "main h1; main article; response link", "d20c1728b0f312ec16d30ddd42f1834df5dcd39b33b7d3be63faa3d09971bac9"),
      source("secure-bike-suggestions", "location_suggestion", "https://nycdotprojects.info/SecureBikeParking", "public location-suggestion form; administrative links excluded", "d1a7695975e9dbce45d4c83d5aab0989d26be7891186c0b0080c4b68a83c424c", 5_000_000),
    ],
    channels: [
      { id: "secure-bike-suggestions", kind: "location_suggestion", label: "Suggest a secure bike-parking location", url: "https://nycdotprojects.info/SecureBikeParking", state: "listed", open_now: false },
    ],
  },
  {
    id: "dot-public-ebike-charging",
    title: "Public E-Bike Charging",
    category: "Facility siting and program design",
    organizer: "NYC Department of Transportation",
    purpose: "Share feedback on public e-bike charging locations and program design.",
    geography: { kind: "citywide", labels: ["New York City"], evidence: "organizer_program_scope" },
    deadline: null,
    sources: [
      source("ebike-charging-project", "organizer_invitation", "https://nycdotprojects.info/project/public-e-bike-charging-pec-program", "main h1; main article; response links", "de9bfb42e170599f316bbf94a3651904f715290c378d3a3852da84937d98b382"),
      source("ebike-charging-feedback", "feedback_landing", "https://nycdotprojects.info/content/share-your-feedback", "organizer response destination", "b709c414522ab60191f4d0c187065062fbad4d4305e6b225824ea66b7eb4ad1c"),
      source("ebike-charging-form", "microsoft_form", "https://forms.office.com/g/CsmBAJsTkD?origin=lprLink", "loading shell only; no submission or open-now evidence", "328c16f08cdab133bd3639879ec8e1a9844b49f5cce5a1c0b8d96f36744b4961"),
    ],
    channels: [
      { id: "ebike-charging-feedback", kind: "feedback_page", label: "View feedback information", url: "https://nycdotprojects.info/content/share-your-feedback", state: "listed", open_now: false },
      { id: "ebike-charging-form", kind: "survey", label: "View feedback form", url: "https://forms.office.com/g/CsmBAJsTkD?origin=lprLink", state: "unresolved", open_now: false, submission_side_effects: "excluded" },
    ],
  },
]);

const sha256 = async (bytes) => {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((v) => v.toString(16).padStart(2, "0")).join("");
};

export function validateConsultationSource(sourceRecord) {
  if (!sourceRecord?.id || !sourceRecord?.url || !sourceRecord?.field_locator) throw new Error("source requires id, url and field_locator");
  if (sourceRecord.source_hash != null && !/^[0-9a-f]{64}$/i.test(sourceRecord.source_hash)) throw new Error("source_hash must be exactly 64 hexadecimal characters");
  if (sourceRecord.role === "administrative" || /manage|admin|edit/i.test(`${sourceRecord.role} ${sourceRecord.url}`)) throw new Error("administrative source is not a resident channel");
  if (sourceRecord.role === "microsoft_form" && sourceRecord.open_now === true) throw new Error("Microsoft form loading evidence cannot prove open_now");
  return true;
}

export function validateConsultationMaterialization(records = DOT_PILOT_SEEDS) {
  if (!Array.isArray(records) || records.length !== 4) throw new Error("the fixed DOT pilot requires exactly four consultation rounds");
  const ids = new Set();
  for (const record of records) {
    if (!record.id || ids.has(record.id) || !record.title || record.organizer !== "NYC Department of Transportation") throw new Error("invalid consultation identity");
    ids.add(record.id);
    if (!Array.isArray(record.sources) || !Array.isArray(record.channels) || record.channels.length === 0) throw new Error(`${record.id}: missing sources or channels`);
    for (const item of record.sources) validateConsultationSource(item);
    for (const channel of record.channels) {
      if (!channel.id || !channel.url || channel.open_now !== false) throw new Error(`${record.id}: channel availability must be explicit`);
      if (!record.sources.some((item) => item.url === channel.url)) throw new Error(`${record.id}: channel lacks organizer-linked source`);
    }
  }
  return true;
}

export function consultationLifecycle(record, asOf = new Date().toISOString()) {
  const day = String(asOf).slice(0, 10);
  const deadline = record?.deadline?.value || null;
  const passed = Boolean(deadline && day > deadline);
  return { invitation: "listed", current: passed ? "deadline_passed" : "unresolved", open_now: false, response_action: passed ? "removed" : "view_channel" };
}

/**
 * Microsoft Forms loading shells cannot prove open_now. Their transport
 * failures still record repair evidence, but they must not freeze the retained
 * first-class vintage or fail the scheduled producer when every organizer
 * invitation and resident evidence source verified.
 */
export function consultationSourceFailureBlocksRefresh(role) {
  return role !== "microsoft_form";
}

export function consultationSourceRoleById(sourceId) {
  for (const record of DOT_PILOT_SEEDS) {
    const match = record.sources.find((item) => item.id === sourceId);
    if (match) return match.role;
  }
  return null;
}

export function materializeConsultations({ observations = [], asOf = "2026-09-14T00:00:00.000Z" } = {}) {
  validateConsultationMaterialization(DOT_PILOT_SEEDS);
  const byUrl = new Map(observations.map((item) => [item.url, item]));
  return {
    schema: CONSULTATION_SCHEMA,
    observed_at: asOf,
    source_policy: "fixed-organizer-seeds-only",
    consultations: DOT_PILOT_SEEDS.map((record) => ({
      ...record,
      sources: record.sources.map((item) => ({ ...item, observation: byUrl.get(item.url)?.observation_id || null })),
      lifecycle: consultationLifecycle(record, asOf),
    })),
  };
}

/** Whether the page's own heading names this consultation. */
function pageNames(bytes, title) {
  const words = (value) => value.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim().toLowerCase();
  return [...new TextDecoder().decode(bytes).matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].some(([, heading]) => words(heading).includes(words(title)));
}

export async function acquireConsultationSources({ fetchImpl = globalThis.fetch, asOf = new Date().toISOString(), previous = null, transportOptions = {} } = {}) {
  const config = { ...CONSULTATION_TRANSPORT_DEFAULTS, ...transportOptions };
  const request = createBoundedCommunityBoardTransport(fetchImpl, config);
  const observations = [];
  for (const record of DOT_PILOT_SEEDS) for (const item of record.sources) {
    const response = await request(item.url, { method: "GET" }, { maxBytes: Math.min(item.max_bytes || config.responseCapBytes, config.responseCapBytes) });
    const bytes = response.bytes || new Uint8Array();
    // The invitation text is ours, taken from the organizer's page. It can only
    // carry the day of this read if the page still names the consultation.
    const named = item.role !== "organizer_invitation" || !response.ok || pageNames(bytes, record.title);
    const ok = response.ok && named;
    observations.push({
      observation_id: `${record.id}:${item.id}`,
      consultation_id: record.id,
      source_id: item.id,
      source_role: item.role,
      url: item.url,
      observed_at: asOf,
      ok,
      status: response.status,
      source_hash: response.ok ? `sha256:${await sha256(bytes)}` : null,
      receipt: response.receipt,
      failure: ok ? null : named ? response.receipt.reason : "consultation_not_named_on_page",
      blocks_refresh: ok ? false : consultationSourceFailureBlocksRefresh(item.role),
    });
  }
  const failures = observations.filter((item) => !item.ok);
  const blockingFailures = failures.filter((item) => item.blocks_refresh);
  const softFailures = failures.filter((item) => !item.blocks_refresh);
  const preserveLastGood = blockingFailures.length > 0 && Boolean(previous);
  const materialization = preserveLastGood
    ? previous
    : materializeConsultations({ observations, asOf });
  return {
    materialization,
    observations,
    receipt: {
      schema: CONSULTATION_SOURCE_SCHEMA,
      observed_at: asOf,
      transport: { ...CONSULTATION_TRANSPORT_DEFAULTS, ...transportOptions },
      request_graph: request.graph,
      stats: request.stats(),
      failures: failures.length,
      blocking_failures: blockingFailures.length,
      soft_failures: softFailures.length,
      last_good_preserved: preserveLastGood,
    },
  };
}

/**
 * Additional consultation rounds whose public publisher pages or hosted survey
 * endpoints answer HTTP 200 directly and are refreshed alongside the DOT pilot.
 * For Bloomingdale Library and Housing, the NYCEDC project page sits behind a
 * measured Radware bot manager wall, so the refresh reads the public Formstack
 * survey endpoints directly without bypassing Radware.
 */
export const EXTENDED_CONSULTATION_SEEDS = Object.freeze([
  {
    id: "cb14-community-budget-fy2028",
    title: "Brooklyn CB14 district needs, FY2028",
    page_heading_match: "Community Budget",
    category: "Community budget",
    organizer: "Brooklyn Community Board 14",
    purpose: "Share district needs and budget recommendations for the next fiscal year.",
    place: "Community Board 14",
    geography: { kind: "community_board", labels: ["CB14"], evidence: "board_identity", method: "community_board_ontology" },
    deadline: { value: "2026-09-04", precision: "day", historical: true },
    sources: [
      source("cb14-budget-page", "organizer_invitation", "https://cb14brooklyn.com/city-budget/community-budget-recommendations/", "organizer budget recommendations page"),
    ],
    channels: [
      { id: "cb14-google-form", kind: "google_form", label: "View the published form", url: "https://docs.google.com/forms/d/e/1FAIpQLSde52JfdijqUs_dGI678yM1jvL0aJqLw_7TRoYhEubt9mgyrQ/viewform?usp=send_form", state: "listed", open_now: false },
      { id: "cb14-offline-pdf", kind: "offline_pdf", label: "View the paper form", url: "https://cb14brooklyn.com/wp-content/uploads/2026/06/FY28-Budget-Recommendation-Form-with-QR.pdf", state: "listed", open_now: false },
    ],
  },
  {
    id: "bloomingdale-library-and-housing",
    title: "Bloomingdale Library and Housing",
    category: "Library redevelopment",
    organizer: "NYCEDC",
    purpose: "Share feedback about the Bloomingdale library and housing project.",
    place: "Bloomingdale",
    geography: { labels: ["Bloomingdale"], evidence: "accepted_address_geocoding", community_districts: ["M10"], method: "civic_address_pip" },
    deadline: null,
    sources: [
      source("bloomingdale-survey-en", "formstack_survey", "https://nycedc.formstack.com/forms/bloomingdale_library_and_housing_survey", "Formstack embedded formResponse JSON"),
      source("bloomingdale-survey-es", "formstack_survey", "https://nycedc.formstack.com/forms/bloomingdale_library_and_housing_survey_sp", "Formstack embedded formResponse JSON"),
    ],
    reference_sources: [
      { role: "organizer project page", url: "https://edc.nyc/project/bloomingdale-library" },
    ],
    channels: [
      { id: "bloomingdale-survey-en", kind: "survey", language: "en", label: "View the English survey", url: "https://nycedc.formstack.com/forms/bloomingdale_library_and_housing_survey", state: "listed", open_now: false },
      { id: "bloomingdale-survey-es", kind: "survey", language: "es", label: "View the Spanish survey", url: "https://nycedc.formstack.com/forms/bloomingdale_library_and_housing_survey_sp", state: "listed", open_now: false },
    ],
  },
]);

export async function acquireExtendedConsultations({ fetchImpl = globalThis.fetch, asOf = new Date().toISOString(), previous = null, transportOptions = {} } = {}) {
  const config = { ...CONSULTATION_TRANSPORT_DEFAULTS, ...transportOptions };
  const request = createBoundedCommunityBoardTransport(fetchImpl, config);
  const previousById = new Map((previous?.extended_consultations || []).map((row) => [row.id, row]));
  const observations = [];
  const rounds = [];
  for (const record of EXTENDED_CONSULTATION_SEEDS) {
    const roundObservations = [];
    for (const item of record.sources) {
      const response = await request(item.url, { method: "GET" }, { maxBytes: Math.min(item.max_bytes || config.responseCapBytes, config.responseCapBytes) });
      const bytes = response.bytes || new Uint8Array();
      const html = new TextDecoder().decode(bytes);
      let ok = response.ok;
      let failure = ok ? null : response.receipt.reason;
      let formstack = null;
      if (ok && item.role === "organizer_invitation") {
        const expectedHeading = record.page_heading_match || record.title;
        const named = pageNames(bytes, expectedHeading);
        if (!named) {
          ok = false;
          failure = "consultation_not_named_on_page";
        }
      } else if (ok && item.role === "formstack_survey") {
        formstack = decodeFormstackResponse(html);
        if (!formstack.readable) {
          ok = false;
          failure = "formstack_response_unreadable";
        }
      }
      const obs = {
        observation_id: `${record.id}:${item.id}`,
        consultation_id: record.id,
        source_id: item.id,
        source_role: item.role,
        url: item.url,
        observed_at: asOf,
        ok,
        status: response.status,
        source_hash: response.ok ? `sha256:${await sha256(bytes)}` : null,
        formstack_closed: formstack ? Boolean(formstack.closed) : null,
        formstack_accepted: formstack ? Boolean(formstack.accepted) : null,
        receipt: response.receipt,
        failure,
        blocks_refresh: false,
      };
      observations.push(obs);
      roundObservations.push(obs);
    }
    const allOk = roundObservations.length > 0 && roundObservations.every((item) => item.ok);
    const formstackObs = roundObservations.filter((item) => item.source_role === "formstack_survey");
    const allFormstackClosed = formstackObs.length > 0 && formstackObs.every((item) => item.formstack_closed === true);
    if (!allOk && previousById.has(record.id)) {
      rounds.push(previousById.get(record.id));
      continue;
    }
    const baseLifecycle = consultationLifecycle(record, asOf);
    const closedByForm = allFormstackClosed || Boolean(record.deadline?.historical);
    const lifecycle = closedByForm
      ? { invitation: "listed", current: allFormstackClosed ? "form_closed" : "deadline_passed", open_now: false, response_action: "removed" }
      : baseLifecycle;
    const { page_heading_match: _ignored, reference_sources: refSources = [], ...rest } = record;
    const obsByUrl = new Map(roundObservations.map((item) => [item.url, item]));
    rounds.push({
      ...rest,
      observed_at: allOk ? asOf : (previousById.get(record.id)?.observed_at || "2026-09-14"),
      sources: [
        ...record.sources.map((item) => {
          const observedHash = obsByUrl.get(item.url)?.source_hash;
          return {
            ...item,
            source_hash: observedHash ? (observedHash.startsWith("sha256:") ? observedHash.slice(7) : observedHash) : item.source_hash,
            observation: obsByUrl.get(item.url)?.observation_id || null,
          };
        }),
        ...refSources,
      ],
      lifecycle,
    });
  }
  return { extended_consultations: rounds, observations };
}

validateConsultationMaterialization();
