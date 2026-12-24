// School construction forecasts and subcontracting leads.
// Each collection keeps the publisher's project key, date and source URL.
// A row does not invent a procurement identifier, a bid, a closing date
// or a second copy of a total.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { acceptRefresh, bytes, freshness, paginate, readEvidencePage } from "./procurement_evidence.mjs";

// School-construction forecasts and subcontracting leads as two collections.
// A row is published from a verified publisher manifest. It keeps the
// publisher's own project key, date and source URL. It does not invent a
// procurement identifier, a bid, a closing date or a second copy of a total.
export const PLANNED_PROJECT_SCHEMA = "cityscroll.planned_project_evidence.v1";
export const PLANNED_PROJECT_SCHEMA_V0 = "cityscroll.planned_project_evidence.v0";
export const PUBLISHER_MANIFEST_SCHEMA = "cityscroll.publisher_release_manifest.v1";
export const SCA_FACET = "sca_forecasts";
export const ICAP_FACET = "icap_leads";
export const SCA_FAMILY = "sca-forecasts";
export const ICAP_FAMILY = "icap-leads";
export const SCA_AGENCY = "education";
export const ICAP_AGENCY = "small-business-services";
export const PLANNED_MEMBER = "planned_project_evidence.json";

const PLANNED_DAY = /^\d{4}-\d{2}-\d{2}$/;
const PLANNED_HOST = /(^|\.)nyc\.gov$|(^|\.)nycsca\.org$|(^|\.)edc\.nyc$|(^|\.)cityofnewyork\.us$/i;
const FOUR_MILLION = 4_000_000;

export function officialHttps(value) {
  if (typeof value !== "string" || value.length > 300) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !PLANNED_HOST.test(url.hostname)) return null;
    return url.href;
  } catch {
    return null;
  }
}

function day(value) {
  return typeof value === "string" && PLANNED_DAY.test(value) ? value : null;
}

function text(value) {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/\s+/g, " ").trim();
  return cleaned || null;
}

function digestBytes(value) {
  return createHash("sha256").update(Buffer.from(JSON.stringify(value))).digest("hex");
}

function amountBand(row) {
  const explicit = text(row.amount_band);
  if (explicit) return explicit;
  const lower = Number(row.amount_lower ?? row.lower_bound);
  const upper = row.amount_upper ?? row.upper_bound;
  if (Number.isFinite(lower) && lower >= FOUR_MILLION && (upper == null || upper === "")) return "$4M-plus";
  return null;
}

function scopesOf(row) {
  const raw = row.scopes ?? row.scope ?? row.trade_scopes;
  const list = Array.isArray(raw) ? raw : (raw == null || raw === "" ? [] : [raw]);
  const seen = new Set();
  const scopes = [];
  for (const item of list) {
    const label = text(item);
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    scopes.push(label);
  }
  return scopes;
}

function withoutForbidden(row) {
  const {
    pin, inferred_pin, procurement_pin, bid, live_bid, closing_date,
    due, representative, representative_name, estimated_amount,
    subcontract_amount, total, project_total,
    ...copy
  } = row;
  return copy;
}

function rememberScope(seen, scopes, scope) {
  const token = scope.toLowerCase();
  if (seen.has(token)) return;
  seen.add(token);
  scopes.push(scope);
}

function addScopeLabels(seen, scopes, labels) {
  for (const scope of labels) rememberScope(seen, scopes, scope);
}

function scopesForItems(items) {
  const scopes = [];
  const seen = new Set();
  for (const item of items) {
    addScopeLabels(seen, scopes, scopesOf(item));
    const trade = text(item.trade);
    if (trade) rememberScope(seen, scopes, trade);
  }
  return scopes;
}

function uniqueBands(items) {
  const bands = [];
  const seen = new Set();
  for (const item of items) {
    const band = amountBand(item);
    if (!band || seen.has(band)) continue;
    seen.add(band);
    bands.push(band);
  }
  return bands;
}

function appendForecast(keys, lists, raw) {
  if (!raw || typeof raw !== "object") return;
  const row = withoutForbidden(raw);
  const sourceId = text(row.source_id) || "sca";
  const design = text(row.design_number) || text(row.project_id) || text(row.project_key);
  const key = design ? `${sourceId}|${design}` : `${sourceId}|row|${keys.length}`;
  const item = { ...row, source_id: sourceId, design };
  const index = keys.indexOf(key);
  if (index < 0) {
    keys.push(key);
    lists.push([item]);
    return;
  }
  lists[index].push(item);
}

function forecastFromItems(key, items) {
  const first = items[0];
  const scopes = scopesForItems(items);
  const bands = uniqueBands(items);
  return {
      id: `sca-forecast/${first.source_id}/${first.design || key.split("|").at(-1)}`,
      agency_id: SCA_AGENCY,
      kind: "sca_forecast",
      facet: SCA_FACET,
      stage: "forecast",
      project_scope: "school_construction",
      project_key: first.design,
      design_number: first.design,
      title: text(first.title) || text(first.school) || first.design,
      borough: text(first.borough),
      location: text(first.location) || text(first.place) || text(first.borough),
      scopes,
      amount_band: bands.length === 1 ? bands[0] : (bands[0] || null),
      time_precision: text(first.time_precision) || (day(first.forecast_month) ? "day" : (first.forecast_month ? "month" : null)),
      source_published_on: day(first.source_published_on) || day(first.published_on) || day(first.forecast_month),
      source_url: officialHttps(first.source_url),
      source_id: first.source_id,
      procurement_identifier: null,
    };
}

// One forecast per design number inside one SCA source. A blank design number
// stays its own source-qualified row. Repeated trades become scopes.
export function groupScaForecasts(rows) {
  const keys = [];
  const lists = [];
  for (const raw of rows || []) appendForecast(keys, lists, raw);
  return keys.map((key, index) => forecastFromItems(key, lists[index])).filter((row) => row.project_key || row.title);
}

export function projectIcapLeads(rows) {
  return (rows || []).flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const row = withoutForbidden(raw);
    const sourceId = text(row.source_id) || "qvi9-rhg4";
    const projectKey = text(row.project_id) || text(row.project_key);
    if (!projectKey) return [];
    return [{
      id: `icap-lead/${sourceId}/${projectKey}`,
      agency_id: ICAP_AGENCY,
      kind: "icap_lead",
      facet: ICAP_FACET,
      stage: "lead",
      project_scope: "subcontracting_lead",
      project_key: projectKey,
      title: text(row.title),
      borough: text(row.borough),
      location: text(row.location) || text(row.borough),
      trade: text(row.trade) || text(row.trades?.[0]),
      lead_on: day(row.lead_on) || day(row.published_start) || day(row.source_published_on),
      source_published_on: day(row.source_published_on) || day(row.published_start),
      source_url: officialHttps(row.source_url),
      source_id: sourceId,
      procurement_identifier: null,
    }];
  });
}

// Plans with no exact procurement link stay forecasts. Nothing here mints a PIN.
export function unmatchedPlansAsForecasts(plans, bridgeEdges = []) {
  const linked = new Set(
    (bridgeEdges || [])
      .filter((edge) => text(edge?.target_id) && text(edge?.plan_source_record_id))
      .map((edge) => text(edge.plan_source_record_id)),
  );
  return (plans || []).filter((plan) => plan && !linked.has(text(plan.source_record_id))).map((plan) => ({
    id: `plan-forecast/${text(plan.source) || "plan"}/${text(plan.source_record_id) || "unkeyed"}`,
    agency_id: SCA_AGENCY,
    kind: "unmatched_plan_forecast",
    facet: SCA_FACET,
    stage: "forecast",
    project_scope: "procurement_plan",
    project_key: text(plan.source_record_id),
    title: text(plan.title) || text(plan.description),
    source_url: officialHttps(plan.source_url),
    source_id: text(plan.source) || "mocs",
    procurement_identifier: null,
    scopes: scopesOf(plan),
    amount_band: amountBand(plan),
  }));
}

function unavailable(facet, reason) {
  return {
    facet,
    status: "unavailable",
    reason,
    rows: [],
    count: 0,
    source_url: null,
    as_of: null,
    release_revision: null,
    digest: null,
  };
}

function verifyManifest(doc, bytes) {
  if (!doc || doc.schema !== PUBLISHER_MANIFEST_SCHEMA) return { ok: false, reason: "schema" };
  if (doc.facet !== SCA_FACET && doc.facet !== ICAP_FACET) return { ok: false, reason: "facet" };
  const receipt = doc.receipt;
  if (!receipt || receipt.verified !== true || typeof receipt.generation !== "string" || !receipt.generation.trim()) {
    return { ok: false, reason: "unverified" };
  }
  if (!["accepted", "rollback", "unavailable"].includes(receipt.status)) return { ok: false, reason: "status" };
  if (doc.state !== "complete" && doc.state !== "unavailable") return { ok: false, reason: "state" };
  const payload = { facet: doc.facet, release_revision: doc.release_revision, as_of: doc.as_of, rows: doc.rows || [] };
  const digest = digestBytes(payload);
  if (doc.digest !== digest) return { ok: false, reason: "digest" };
  if (bytes && createHash("sha256").update(bytes).digest("hex") !== doc.digest && doc.file_sha256
    && createHash("sha256").update(bytes).digest("hex") !== doc.file_sha256) {
    return { ok: false, reason: "file" };
  }
  if (doc.count != null && doc.count !== (doc.rows || []).length && doc.state === "complete") {
    return { ok: false, reason: "count" };
  }
  return { ok: true, digest };
}

export function projectionFromManifest(doc) {
  const check = verifyManifest(doc);
  if (!check.ok) return { ok: false, reason: check.reason, collection: unavailable(doc?.facet || "unknown", check.reason) };
  if (doc.receipt.status === "rollback") {
    return { ok: true, rollback: true, generation: doc.receipt.generation, restores: doc.receipt.restores || null };
  }
  if (doc.state === "unavailable" || doc.receipt.status === "unavailable") {
    return { ok: true, collection: { ...unavailable(doc.facet, "publisher_unavailable"), release_revision: doc.release_revision || null, as_of: day(doc.as_of) } };
  }
  const rows = doc.facet === SCA_FACET ? groupScaForecasts(doc.rows) : projectIcapLeads(doc.rows);
  return {
    ok: true,
    collection: {
      facet: doc.facet,
      status: "complete",
      reason: null,
      rows,
      count: rows.length,
      source_url: officialHttps(doc.source_url),
      as_of: day(doc.as_of),
      release_revision: text(doc.release_revision),
      digest: check.digest,
      generation: doc.receipt.generation.trim(),
    },
  };
}

export function readPublisherReleaseDir(dir) {
  const found = { [SCA_FACET]: null, [ICAP_FACET]: null };
  if (!dir || !existsSync(dir)) {
    return { present: false, manifests: found, problems: ["absent"] };
  }
  let names = [];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return { present: false, manifests: found, problems: ["unreadable"] };
  }
  const problems = [];
  for (const name of names) {
    const full = join(dir, name);
    let bytes;
    let doc;
    try {
      bytes = readFileSync(full);
      doc = JSON.parse(bytes.toString("utf8"));
    } catch {
      problems.push(`${name}:invalid`);
      continue;
    }
    const check = verifyManifest(doc, bytes);
    if (!check.ok) {
      problems.push(`${name}:${check.reason}`);
      continue;
    }
    if (found[doc.facet]) {
      problems.push(`${name}:duplicate`);
      continue;
    }
    found[doc.facet] = doc;
  }
  return { present: true, manifests: found, problems };
}

export function projectPlannedCollections(dir) {
  const loaded = readPublisherReleaseDir(dir);
  const collections = {
    [SCA_FACET]: unavailable(SCA_FACET, loaded.present ? "missing_manifest" : "absent"),
    [ICAP_FACET]: unavailable(ICAP_FACET, loaded.present ? "missing_manifest" : "absent"),
  };
  const isolated = [];
  if (!loaded.present) return { collections, isolated, problems: loaded.problems, rollback: null };
  let rollback = null;
  for (const facet of [SCA_FACET, ICAP_FACET]) {
    const doc = loaded.manifests[facet];
    if (!doc) continue;
    const projected = projectionFromManifest(doc);
    if (!projected.ok) {
      isolated.push({ facet, reason: projected.reason });
      continue;
    }
    if (projected.rollback) {
      rollback = projected;
      continue;
    }
    collections[facet] = projected.collection;
  }
  for (const problem of loaded.problems) isolated.push({ problem });
  return { collections, isolated, problems: loaded.problems, rollback };
}

const state = {
  active: null,
  previous: null,
  refresh: { served_version: null, candidate_version: null, candidate_parent: null, last_attempt_at: null, last_served_success_at: null, consecutive_failures: 0, last_error: null },
  readback: { outcome: "absent", activated: false, generation: null },
};

export function resetPlannedProjectEvidence() {
  state.active = null;
  state.previous = null;
  state.refresh = { served_version: null, candidate_version: null, candidate_parent: null, last_attempt_at: null, last_served_success_at: null, consecutive_failures: 0, last_error: null };
  state.readback = { outcome: "absent", activated: false, generation: null };
}

export function plannedProjectReadback() {
  return { ...state.readback, active_generation: state.active?.generation ?? null };
}

function remember(outcome, extra = {}) {
  state.readback = { outcome, generation: state.active?.generation ?? null, ...extra };
  return { activated: Boolean(extra.activated), active: state.active, readback: plannedProjectReadback() };
}

// Only a verified accepted receipt replaces the served collections. A bad
// input is recorded and leaves the previous collections in place.
export function activatePlannedCollections(projected, { at }) {
  if (!projected) return remember("absent", { activated: false });
  if (projected.rollback) {
    if (state.active && projected.restores === state.active.generation && state.previous) {
      state.active = state.previous;
      state.previous = null;
      state.refresh = acceptRefresh(state.refresh, {
        type: "candidate",
        at,
        version: state.active.generation,
        parent_version: state.refresh.served_version,
      });
      state.refresh = acceptRefresh(state.refresh, { type: "served", at, version: state.active.generation, manifest_verified: true, page_verified: true });
      return remember("rollback", { activated: true });
    }
    state.refresh = acceptRefresh({ ...state.refresh, last_attempt_at: null }, { type: "failed", at, stage: "rollback", reason: "unmatched" });
    return remember("invalid", { activated: false, reason: "rollback" });
  }
  const generations = [projected.collections[SCA_FACET], projected.collections[ICAP_FACET]]
    .map((item) => item.generation)
    .filter(Boolean);
  const verified = projected.collections[SCA_FACET].status === "complete" || projected.collections[ICAP_FACET].status === "complete";
  if (!verified || generations.length === 0) {
    if (projected.problems?.length) {
      state.refresh = acceptRefresh({ ...state.refresh, last_attempt_at: null }, { type: "failed", at, stage: "acquire", reason: projected.problems.join(",") });
    }
    return remember(state.active ? "retained" : "absent", { activated: false, isolated: projected.isolated });
  }
  const generation = generations.sort().join("+");
  if (state.active?.generation === generation) {
    return remember("accepted", { activated: false, reason: "replay" });
  }
  const next = {
    schema: PLANNED_PROJECT_SCHEMA,
    generation,
    sca_forecasts: projected.collections[SCA_FACET],
    icap_leads: projected.collections[ICAP_FACET],
  };
  const parent = state.refresh.served_version;
  state.refresh = acceptRefresh(state.refresh, { type: "candidate", at, version: generation, parent_version: parent });
  state.refresh = acceptRefresh(state.refresh, { type: "served", at, version: generation, manifest_verified: true, page_verified: true });
  if (state.active) state.previous = state.active;
  state.active = next;
  return remember("accepted", { activated: true });
}

export function normalizeLegacy(doc) {
  if (!doc || doc.schema !== PLANNED_PROJECT_SCHEMA_V0) return null;
  if (!doc.receipt || doc.receipt.verified !== true) return null;
  return {
    schema: PLANNED_PROJECT_SCHEMA_V0,
    generation: doc.receipt.generation,
    sca_forecasts: { facet: SCA_FACET, status: "complete", rows: groupScaForecasts(doc.forecasts || []), count: (doc.forecasts || []).length },
    icap_leads: { facet: ICAP_FACET, status: "complete", rows: projectIcapLeads(doc.leads || []), count: (doc.leads || []).length },
  };
}

export function capabilityFamilies(projected) {
  const sca = projected?.collections?.[SCA_FACET];
  const icap = projected?.collections?.[ICAP_FACET];
  const status = (collection) => (collection?.status === "complete" ? "available" : "unavailable");
  return [
    {
      id: SCA_FAMILY,
      source_id: "tsak-vtv3",
      agency_ids: [SCA_AGENCY],
      status: status(sca),
      unit: "design number",
      version: sca?.release_revision || "unavailable",
      source_as_of: sca?.as_of || null,
    },
    {
      id: ICAP_FAMILY,
      source_id: "qvi9-rhg4",
      agency_ids: [ICAP_AGENCY],
      status: status(icap),
      unit: "project lead",
      version: icap?.release_revision || "unavailable",
      source_as_of: icap?.as_of || null,
    },
  ];
}

export function evidenceInputs(projected) {
  const inputs = {};
  const sca = projected?.collections?.[SCA_FACET];
  const icap = projected?.collections?.[ICAP_FACET];
  if (sca?.status === "complete" && sca.rows.length) {
    inputs[SCA_AGENCY] = {
      [SCA_FAMILY]: {
        state: "available",
        source_contract_id: "sca-cip-forecast",
        source_as_of: sca.as_of,
        source_url: sca.source_url,
        coverage: "School construction forecasts grouped by design number. Not a bid and not a procurement identifier.",
        records: sca.rows,
      },
    };
  }
  if (icap?.status === "complete" && icap.rows.length) {
    const slot = inputs[ICAP_AGENCY] ??= {};
    slot[ICAP_FAMILY] = {
      state: "available",
      source_contract_id: "icap-subcontracting-leads",
      source_as_of: icap.as_of,
      source_url: icap.source_url,
      coverage: "Subcontracting leads with the publisher's trade and location. Not a bid.",
      records: icap.rows,
    };
  }
  return inputs;
}

function pagePointers(agency, version, family, familyPages) {
  return familyPages.map((page, index) => ({
    path: `/data/procurement_evidence/${agency}/${version}/${family}-${index}.json`,
    sha256: page.sha256,
    body: page.body,
  }));
}

function bundleFamily(agency, family, spec) {
  const version = createHash("sha256").update(JSON.stringify({
    agency,
    family,
    as_of: spec.source_as_of,
    ids: spec.records.map((row) => row.id),
  })).digest("hex");
  const familyPages = paginate({ version, records: spec.records });
  const pointers = pagePointers(agency, version, family, familyPages);
  return {
    version,
    family: {
      state: spec.state,
      total: spec.records.length,
      source_as_of: spec.source_as_of,
      source_contract_id: spec.source_contract_id,
      source_url: spec.source_url,
      coverage: spec.coverage,
      pages: pointers.map(({ path, sha256 }) => ({ path, sha256 })),
    },
    bodies: Object.fromEntries(pointers.map((page) => [page.path, page.body])),
  };
}

function bundleAgency(agency, family, spec) {
  const built = bundleFamily(agency, family, spec);
  return {
    manifest: {
      schema: "cityscroll.procurement_evidence_manifest.v1",
      agency_id: agency,
      version: built.version,
      families: { [family]: built.family },
    },
    bodies: built.bodies,
  };
}

export function buildEvidenceBundle(projected) {
  const inputs = evidenceInputs(projected);
  const pages = {};
  const education = inputs[SCA_AGENCY]?.[SCA_FAMILY];
  const leads = inputs[ICAP_AGENCY]?.[ICAP_FAMILY];
  if (education) pages[SCA_AGENCY] = bundleAgency(SCA_AGENCY, SCA_FAMILY, education);
  if (leads) pages[ICAP_AGENCY] = bundleAgency(ICAP_AGENCY, ICAP_FAMILY, leads);
  return pages;
}

export async function readBackThroughEvidence(projected, { fetchImpl, timeoutMs = 12000 } = {}) {
  const bundle = buildEvidenceBundle(projected);
  const localFetch = fetchImpl || (async (url) => {
    const path = new URL(url).pathname;
    for (const agency of Object.values(bundle)) {
      if (path.endsWith("/manifest.json")) {
        const prefix = `/data/procurement_evidence/${agency.manifest.agency_id}/manifest.json`;
        if (path === prefix) {
          const body = Buffer.from(`${JSON.stringify(agency.manifest)}\n`);
          return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
        }
      }
      const page = agency.bodies[path];
      if (page) {
        return new Response(bytes(page), { status: 200, headers: { "content-type": "application/json" } });
      }
    }
    return new Response("missing", { status: 404 });
  });
  const sca = await readEvidencePage(localFetch, { agency: SCA_AGENCY, family: SCA_FAMILY, timeoutMs });
  const icap = await readEvidencePage(localFetch, { agency: ICAP_AGENCY, family: ICAP_FAMILY, timeoutMs });
  return { sca, icap };
}

export function collectionStatus({ now, sourceCheckAt, groupError = null } = {}) {
  const clock = freshness(state.refresh, { now, sourceCheckAt });
  if (groupError === "no_active_group" || groupError === "group_not_promoted") {
    return { status: "missing", clock, collections: state.active, erased: false };
  }
  if (groupError === "group_unavailable" || clock.state === "stale" || clock.state === "unavailable") {
    return { status: groupError === "group_unavailable" ? "stale" : clock.state, clock, collections: state.active, erased: false };
  }
  return { status: clock.state, clock, collections: state.active, erased: false };
}

export async function annotatePlannedGroupMiss(servedPath, response) {
  if (!servedPath?.endsWith(PLANNED_MEMBER) || !response || response.status !== 404) return response;
  let body = {};
  try { body = await response.clone().json(); } catch { body = {}; }
  if (body.error !== "no_active_group" && body.error !== "group_unavailable" && body.error !== "group_not_promoted") return response;
  const status = collectionStatus({ groupError: body.error, now: "2020-01-01T00:00:00.000Z" });
  return Response.json({
    schema: PLANNED_PROJECT_SCHEMA,
    status: status.status,
    sca_forecasts: { status: "unavailable" },
    icap_leads: { status: "unavailable" },
    retained_generation: state.active?.generation ?? null,
    cause: body.error,
  }, { status: 200, headers: { "cache-control": "no-store", "x-cityscroll-planned-evidence": status.status } });
}
