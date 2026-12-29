// Public entity-centered dossier over canonical entities and immutable source records.
// Read-only: this route never changes links, source observations, or review state.

import {
  PUBLIC_DOSSIER_VERSION,
  serializePublicEntityDossier,
} from "../../entity_resolution/publication/dossier.mjs";
import {
  readerLabelForLinkConfidence,
} from "../../entity_resolution/publication/link_confidence.mjs";
import {
  ENTITY_DOSSIER_CAPABILITY_REFERENCE,
  ENTITY_DOSSIER_PROVIDER_ID,
  ENTITY_DOSSIER_REPRESENTATIONS,
  executeEntityDossier,
} from "../../capabilities/entity_dossier.mjs";
import {
  AGENCY_ENTITY_PUBLICATION,
  agencyLeadershipAnswer,
  agencyPublicationCoverage,
  readPublishedAgency,
} from "./lib/published_agency_entity.mjs";
import { MONEY_PAID } from "../../capabilities/vendor_payments.mjs";
import { isDataPlaneEnabled } from "./lib/data_plane_origin.mjs";
import { vendorDossierPayments } from "./vendor_payments.mjs";

const DOSSIER_CACHE = "public, max-age=300";
export const DOSSIER_RECORD_LIMIT = 250;

export const ENTITY_DOSSIER_HTTP_ADAPTER = Object.freeze({
  id: "worker-http.entity-dossier@1",
  capabilityReference: ENTITY_DOSSIER_CAPABILITY_REFERENCE,
  providerId: ENTITY_DOSSIER_PROVIDER_ID,
  route: "GET /entity-dossier",
  representations: ENTITY_DOSSIER_REPRESENTATIONS,
});

/** Public-facing status when the published record for this id cannot be read. */
export const DOSSIER_RECORD_UNREADABLE = {
  error: "record-unreadable",
  public_status: "unavailable",
  message:
    "A dossier is published for this id, but its stored record could not be read on this request. This is a fault on our side, not a statement that the record is absent; the same id may answer on a later request.",
};

/** Public-facing status when no canonical entity is published for this id. */
export const DOSSIER_NOT_YET_PUBLIC = {
  error: "not-found",
  public_status: "not_yet_public",
  message:
    "No public entity dossier is available for this id. Subject-registry links on notice lifecycles are live; this dossier surface only returns linked assertions for canonical entity ids published from the resolution store and city agencies published from the agency entity records. This id is outside that published set, which is not evidence that no public record names it. Do not treat name-shaped or contract ids as live dossier keys until a resolved entity returns linked records.",
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": status === 200 ? DOSSIER_CACHE : "no-store",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

/** The exact not-yet-public body: the disclosure plus what the set does cover. */
export function dossierNotYetPublicBody(publication = AGENCY_ENTITY_PUBLICATION) {
  return { ...DOSSIER_NOT_YET_PUBLIC, coverage: agencyPublicationCoverage(publication) };
}

function notYetPublicResponse(request) {
  const url = new URL(request.url);
  const wantsJson = url.searchParams.get("format") === "json"
    || (request.headers.get("accept") || "").includes("application/json");
  if (wantsJson || !request.headers.get("accept")?.includes("text/html")) {
    // Default API clients (and bare GETs) get the structured not-yet-public body.
    return json(dossierNotYetPublicBody(), 404);
  }
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Entity dossier not yet public · CityScroll</title>
    <style>body{margin:0;background:#f7f2e8;color:#17202a;font:16px/1.5 system-ui,sans-serif}main{width:min(720px,calc(100% - 32px));margin:48px auto}h1{font:700 2rem Georgia,serif}.note{color:#5e6a73;max-width:60ch}</style>
    </head><body><main>
      <p style="text-transform:uppercase;letter-spacing:.1em;font-size:.72rem;font-weight:800;color:#9c3f32">CityScroll · not yet public</p>
      <h1>Entity dossier not yet public</h1>
      <p class="note">${escapeHtml(DOSSIER_NOT_YET_PUBLIC.message)}</p>
      <p class="note">Subject-registry fields on contract lifecycles remain the live cross-spine identifiers.</p>
    </main></body></html>`;
  return new Response(html, {
    status: 404,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function clean(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
  }[char]));
}

function formattedValue(value) {
  if (typeof value === "number") return new Intl.NumberFormat("en-US").format(value);
  return clean(value);
}

function humanStatus(value) {
  return clean(value).replace(/_/g, " ").replace(/^./, (letter) => letter.toUpperCase());
}

function observedTime(value) {
  const text = clean(value);
  const date = new Date(text);
  if (!text || Number.isNaN(date.valueOf())) return text;
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(date) + " UTC";
}

function sourceLink(source = {}) {
  const label = `${clean(source.system)} · ${clean(source.id)}`;
  return source.url
    ? `<a href="${escapeHtml(source.url)}" rel="noopener">${escapeHtml(label)}</a>`
    : escapeHtml(label);
}

function assertionGroupHtml(group) {
  if (group.status === "not_observed") {
    return `<section class="fact missing" data-fact="${escapeHtml(group.fact)}">
      <div class="fact-head"><h2>${escapeHtml(group.label)}</h2><span class="status">Not observed</span></div>
      <p>${escapeHtml(group.missingness)}</p>
    </section>`;
  }
  const assertions = group.assertions.map((assertion) => `<li>
    <p class="value">${escapeHtml(formattedValue(assertion.value))}</p>
    <p class="source">Source assertion · ${sourceLink(assertion.provenance.source)}</p>
    <dl>
      <div><dt>Publisher field</dt><dd>${escapeHtml(assertion.provenance.source_field)}</dd></div>
      <div><dt>Observed</dt><dd><time datetime="${escapeHtml(assertion.provenance.observed_at)}">${escapeHtml(observedTime(assertion.provenance.observed_at))}</time></dd></div>
      <div><dt>Derivation</dt><dd>${escapeHtml(humanStatus(assertion.derivation.status))}</dd></div>
      <div><dt>Confidence / review</dt><dd>${escapeHtml(humanStatus(assertion.confidence.status))} · ${escapeHtml(humanStatus(assertion.review.status))}</dd></div>
    </dl>
  </li>`).join("");
  const disagreement = group.status === "disagreement"
    ? `<p class="disagreement">${escapeHtml(group.disagreement)}</p>`
    : "";
  return `<section class="fact ${escapeHtml(group.status)}" data-fact="${escapeHtml(group.fact)}">
    <div class="fact-head"><h2>${escapeHtml(group.label)}</h2><span class="status">${escapeHtml(group.status)}</span></div>
    ${disagreement}<ul>${assertions}</ul>
  </section>`;
}

function linkConfidenceBadge(linkConfidence = {}) {
  const status = clean(linkConfidence.status) || "not_scored";
  const label = readerLabelForLinkConfidence(status);
  return `<span class="link-band link-band-${escapeHtml(status)}" title="Cross-source match strength for this linked record">${escapeHtml(label)}</span>`;
}

function linkConfidenceSummaryHtml(summary = {}) {
  const total = Number(summary.total) || 0;
  if (!total) return "<p class=\"link-summary\">No linked records to score.</p>";
  const strong = Number(summary.strong) || 0;
  const tentative = Number(summary.tentative) || 0;
  const notScored = Number(summary.not_scored) || 0;
  return `<p class="link-summary" data-link-confidence-summary="1">${strong} strong · ${tentative} tentative · ${notScored} not scored of ${total} linked records. Bands reflect match strength, not publisher certainty.</p>`;
}

/** The leadership answer, rendered so the question is never silently dropped.
 *
 * All three answers occupy the same block: a named officer with the dataset and
 * the date behind it, a stated "not recorded", or a stated read failure. The
 * block is omitted only for entities the leadership question does not apply to.
 */
function leadershipHtml(leadership) {
  if (!leadership) return "";
  const heading = `<div class="fact-head"><h2>${escapeHtml(leadership.question)}</h2><span class="status">${escapeHtml(humanStatus(leadership.status))}</span></div>`;
  if (leadership.status === "published") {
    const title = clean(leadership.title);
    return `<section class="leadership" data-leadership="published">${heading}
      <p class="value">${escapeHtml(leadership.person)}${title ? `, ${escapeHtml(title)}` : ""}</p>
      <dl>
        <div><dt>Source</dt><dd>${sourceLink(leadership.source)}</dd></div>
        <div><dt>Publisher fields</dt><dd>${escapeHtml(leadership.source_fields.join(", "))}</dd></div>
        <div><dt>Source last updated</dt><dd><time datetime="${escapeHtml(leadership.observed_at)}">${escapeHtml(leadership.observed_at)}</time></dd></div>
        <div><dt>Confidence</dt><dd>${escapeHtml(humanStatus(leadership.confidence.status))} · ${escapeHtml(humanStatus(leadership.confidence.basis))}</dd></div>
      </dl>
    </section>`;
  }
  if (leadership.status === "not_recorded") {
    const consulted = leadership.consulted_sources
      .map((source) => `<li>${sourceLink(source)} · last updated <time datetime="${escapeHtml(source.observed_at)}">${escapeHtml(source.observed_at)}</time></li>`)
      .join("");
    return `<section class="leadership missing" data-leadership="not_recorded">${heading}
      <p class="value">Not recorded</p><p>${escapeHtml(leadership.note)}</p>
      <ul>${consulted}</ul>
    </section>`;
  }
  return `<section class="leadership missing" data-leadership="unreadable">${heading}
    <p class="value">Could not be read</p><p>${escapeHtml(leadership.note)}</p>
  </section>`;
}

const paidText = (amount) => `$${Number(amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** What the City paid this vendor, first in the document because it is the question most often asked of a company. */
function paymentsHtml(payments) {
  if (!payments) return "";
  const row = (label, figures) => `<li><p class="value">${escapeHtml(label)} · ${escapeHtml(paidText(figures.amount_usd))}</p><p class="source">${escapeHtml(formattedValue(figures.payments))} payments</p></li>`;
  const lead = payments.by_year.find((year) => year.fiscal_year === payments.lead_year.fiscal_year);
  const others = lead.other_agencies ? row(`${lead.other_agencies.agency_count} other agencies`, lead.other_agencies) : "";
  const related = payments.related_payees.length
    ? `<h3>Related payees</h3><p class="source">${escapeHtml(payments.related_payees_note)}</p><ul>${payments.related_payees.map((payee) => row(`${payee.name}, fiscal ${payee.by_year[0].fiscal_year}`, payee.by_year[0])).join("")}</ul>`
    : "";
  return `<section class="leadership" data-vendor-payments="${escapeHtml(payments.slug)}">
    <div class="fact-head"><h2>What the City paid</h2><span class="status">Money paid</span></div>
    <p class="value">${escapeHtml(paidText(lead.amount_usd))} in fiscal ${escapeHtml(lead.fiscal_year)}${lead.complete ? "" : " so far"}, in ${escapeHtml(formattedValue(lead.payments))} payments</p>
    <p>Paid to ${escapeHtml(payments.name)}. ${escapeHtml(MONEY_PAID.definition)}</p>
    <h3>By fiscal year</h3><ul>${payments.by_year.map((year) => row(`Fiscal ${year.fiscal_year}${year.complete ? "" : " so far"}`, year)).join("")}</ul>
    <h3>By agency, fiscal ${escapeHtml(lead.fiscal_year)}</h3><ul>${lead.by_agency.map((agency) => row(agency.agency, agency)).join("")}${others}</ul>
    ${related}
    <p class="source">${sourceLink({ system: payments.source.name, id: `read ${observedTime(lead.read_at)}`, url: payments.source.url })}</p>
  </section>`;
}

export function renderEntityDossierPage(dossier) {
  const records = dossier.linked_records.map((record) => `<li>
      <div class="record-main">${sourceLink(record.source)}${linkConfidenceBadge(record.link_confidence)}</div>
      <span><time datetime="${escapeHtml(record.observed_at)}">${escapeHtml(observedTime(record.observed_at))}</time></span>
    </li>`).join("");
  const facts = dossier.assertions.map(assertionGroupHtml).join("\n");
  const derived = dossier.derived_assertions.map((assertion) => `<section class="derived">
    <p class="eyebrow">Derived conclusion</p>
    <h2>${escapeHtml(assertion.label)}</h2>
    <p class="derived-value">${escapeHtml(assertion.value)}</p>
    <p>CityScroll display name (not a publisher field). Derivation: ${escapeHtml(humanStatus(assertion.derivation.status))} from ${assertion.derivation.evidence_assertion_ids.length} linked source assertion${assertion.derivation.evidence_assertion_ids.length === 1 ? "" : "s"}. Confidence: ${escapeHtml(humanStatus(assertion.confidence.status))}. Review: ${escapeHtml(humanStatus(assertion.review.status))}.</p>
  </section>`).join("");
  const relationshipsUrl = `/entity-relationships?id=${encodeURIComponent(dossier.entity.id)}`;
  const summary = dossier.link_confidence_summary || {};
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(dossier.entity.name)} · Entity dossier · CityScroll</title>
    <style>
      :root{--paper:#f7f2e8;--card:#ffffff;--ink:#17202a;--muted:#5e6a73;--line:#d7cdbd;--accent:#9c3f32;--warn:#8a4b11;--blue:#295d76;--strong:#1f6b4a;--tentative:#8a4b11}
      *{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.5 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}a{color:var(--blue);overflow-wrap:anywhere}main{width:min(1100px,calc(100% - 32px));margin:0 auto;padding:48px 0 72px}.eyebrow{text-transform:uppercase;letter-spacing:.12em;font-size:.72rem;font-weight:800;color:var(--accent)}h1{font:700 clamp(2rem,5vw,4.5rem)/.98 Georgia,serif;max-width:15ch;margin:.25rem 0 1rem}.lede{max-width:70ch;color:var(--muted);font-size:1.05rem}.scope,.records,.derived,.fact,.leadership{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px;min-width:0}.summary{display:grid;grid-template-columns:minmax(0,1fr) minmax(260px,.45fr);gap:18px;margin:28px 0}.summary h2,.fact h2,.derived h2,.leadership h2{margin:0;font:700 1.25rem Georgia,serif}.leadership{margin-bottom:18px;border-left:5px solid var(--accent)}.leadership dl{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.leadership dl div{min-width:0}.leadership dt{font-size:.72rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted)}.leadership dd{margin:2px 0 0;overflow-wrap:anywhere}.leadership ul{list-style:none;padding:0;margin:10px 0 0;color:var(--muted);font-size:.88rem}.leadership.missing{background:#f5f0e7}.scope dl,.fact dl{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.scope dl div,.fact dl div{min-width:0}.scope dt,.fact dt{font-size:.72rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted)}.scope dd,.fact dd{margin:2px 0 0;overflow-wrap:anywhere}.records ul,.fact ul{list-style:none;padding:0;margin:12px 0 0}.records li{display:flex;gap:12px;justify-content:space-between;align-items:flex-start;border-top:1px solid var(--line);padding:10px 0}.records li span{color:var(--muted);font-size:.85rem;white-space:nowrap}.record-main{display:flex;flex-wrap:wrap;gap:8px;align-items:center;min-width:0}.link-band{border:1px solid var(--line);border-radius:999px;padding:2px 8px;font-size:.68rem;text-transform:uppercase;letter-spacing:.05em;font-weight:700;white-space:nowrap}.link-band-strong{background:#e7f5ee;border-color:#8fbfa4;color:var(--strong)}.link-band-tentative{background:#fff1df;border-color:#d39355;color:var(--tentative)}.link-band-not_scored{background:#f0ebe3;color:var(--muted)}.link-summary{margin:10px 0 0;color:var(--muted);font-size:.88rem}.derived{border-left:5px solid var(--blue);margin-bottom:18px}.derived-value{font:700 1.5rem Georgia,serif;margin:.3rem 0}.facts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-items:start;gap:18px}.fact-head{display:flex;align-items:start;justify-content:space-between;gap:12px}.status{border:1px solid var(--line);border-radius:999px;padding:3px 8px;font-size:.7rem;text-transform:uppercase;letter-spacing:.05em;white-space:nowrap}.fact.disagreement{border-color:#d39355}.fact.disagreement .status{background:#fff1df;border-color:#d39355;color:var(--warn)}.fact.missing{color:var(--muted);background:#f5f0e7}.fact li{border-top:1px solid var(--line);padding:12px 0}.value{font-weight:750;font-size:1.08rem;margin:0;overflow-wrap:anywhere}.source{margin:.15rem 0 .7rem;color:var(--muted);font-size:.88rem}.disagreement{border-left:4px solid #d39355;padding-left:10px;color:var(--warn)}footer{margin-top:28px;color:var(--muted);font-size:.86rem}
      @media(max-width:760px){main{padding-top:28px}.summary,.facts{grid-template-columns:1fr}.scope dl,.fact dl,.leadership dl{grid-template-columns:1fr}.records li{display:block}.records li span{display:block;margin-top:3px}}
    </style></head><body><main>
      <header><p class="eyebrow">CityScroll · bounded public dossier</p><h1>${escapeHtml(dossier.entity.name)}</h1><p class="lede">Public assertions linked to one canonical ${escapeHtml(dossier.entity.type)}. Conflicting values remain separate and attributed. Cross-source links show match strength (strong vs tentative).</p><p><a href="${escapeHtml(relationshipsUrl)}">Explore typed public relationships</a></p></header>
      <div class="summary"><section class="scope"><h2>Dossier scope</h2><p>${escapeHtml(dossier.scope.note)}</p><dl>
        <div><dt>Sources</dt><dd>${escapeHtml(dossier.scope.sources.join(", ") || "No linked sources")}</dd></div>
      <div><dt>Observation period</dt><dd>${escapeHtml(dossier.scope.observed_from ? observedTime(dossier.scope.observed_from) : "Not observed")} – ${escapeHtml(dossier.scope.observed_through ? observedTime(dossier.scope.observed_through) : "Not observed")}</dd></div>
      <div><dt>Link strength</dt><dd>${escapeHtml(`${Number(summary.strong) || 0} strong · ${Number(summary.tentative) || 0} tentative · ${Number(summary.not_scored) || 0} not scored`)}</dd></div>
      </dl></section><section class="records"><h2>Linked source records</h2>${linkConfidenceSummaryHtml(summary)}<ul>${records || "<li>No linked source records.</li>"}</ul></section></div>
      ${paymentsHtml(dossier.payments)}
      ${leadershipHtml(dossier.leadership)}
      ${derived}<div class="facts">${facts}</div>
      <footer>Dossier contract ${escapeHtml(dossier.version)} · Missing fields mean only that they were not observed in these linked records. Link strength bands are CityScroll match assessments, not publisher scores.</footer>
    </main></body></html>`;
}

/** Serialize the published agency record for this id, when one is published. */
export function publishedAgencyDossier(canonicalEntityId, publication = AGENCY_ENTITY_PUBLICATION) {
  const published = readPublishedAgency(publication, canonicalEntityId);
  if (!published) return null;
  if (published.status === "unreadable") return published;
  const dossier = serializePublicEntityDossier(published.rows, {
    recordLimit: DOSSIER_RECORD_LIMIT,
    truncated: false,
  });
  // A published record that will not serialize is a fault to disclose, never an
  // empty dossier and never an unpublished answer.
  if (!dossier) return { status: "unreadable", reason: "record-observations-unreadable" };
  // "Who leads this agency" is the question most often put to an organization,
  // so the dossier answers it in its own right rather than leaving the reader
  // to notice whether a principal-officer assertion happened to be present.
  const leadership = agencyLeadershipAnswer(canonicalEntityId, publication);
  return { status: "published", dossier: leadership ? { ...dossier, leadership } : dossier };
}

/** Query one dossier by canonical entity id. */
export async function readEntityDossier(db, canonicalEntityId, publication = AGENCY_ENTITY_PUBLICATION) {
  const published = publishedAgencyDossier(canonicalEntityId, publication);
  if (published?.status === "published") return published.dossier;
  if (published?.status === "unreadable") throw new Error(published.reason);
  if (!db) return null;
  const entityId = clean(canonicalEntityId);
  if (!entityId || entityId.length > 300) return null;
  const result = await db.prepare(
    `SELECT entity.id AS entity_id, entity.entity_type, entity.display_name,
            record.source_system, record.source_system_id,
            record.raw_snapshot, record.ingested_at,
            link.link_confidence_score AS link_confidence_score
       FROM canonical_entity AS entity
       LEFT JOIN (
         SELECT canonical_entity_id,
                source_record_id,
                MAX(confidence) AS link_confidence_score
           FROM entity_link
          WHERE decision = 'auto_link'
          GROUP BY canonical_entity_id, source_record_id
       ) AS link
         ON link.canonical_entity_id = entity.id
       LEFT JOIN source_records AS record
         ON link.source_record_id = (
           record.source_system || ':' || record.source_system_id || ':' || record.content_hash
         )
      WHERE entity.id = ?
      ORDER BY record.ingested_at DESC, record.source_system ASC, record.source_system_id ASC
      LIMIT ?`,
  ).bind(entityId, DOSSIER_RECORD_LIMIT + 1).all();
  const rows = result?.results || [];
  const truncated = rows.length > DOSSIER_RECORD_LIMIT;
  return serializePublicEntityDossier(rows.slice(0, DOSSIER_RECORD_LIMIT), {
    recordLimit: DOSSIER_RECORD_LIMIT,
    truncated,
  });
}

/** A vendor with no linked notice still has a dossier when the City has paid it: the payments are the record. */
function paymentsOnlyDossier(entityId, payments) {
  // Years are newest first, and each is read again only while it is the newest.
  return {
    version: PUBLIC_DOSSIER_VERSION,
    entity: { id: entityId, type: "vendor", name: payments.name },
    scope: {
      sources: ["checkbook_nyc"],
      observed_from: payments.by_year.at(-1).read_at,
      observed_through: payments.by_year[0].read_at,
      completeness: "linked_records_only",
      record_limit: DOSSIER_RECORD_LIMIT,
      truncated: false,
      note: "This dossier holds the City's payments to this vendor. No City Record notice is linked to it, which does not mean that none exists.",
    },
    linked_records: [],
    link_confidence_summary: { strong: 0, tentative: 0, not_scored: 0, total: 0 },
    assertions: [],
    derived_assertions: [],
  };
}

/** The payment reader a deployment with a data store gives the dossier. */
export function vendorPaymentReader(env) {
  return isDataPlaneEnabled(env) ? (entityId) => vendorDossierPayments(env, entityId) : null;
}

/**
 * The dossier as linked records tell it, with what the City paid a vendor
 * added. A failed payment read leaves the linked records standing and says so.
 */
async function withPayments(result, entityId, readPayments) {
  if (!readPayments || !String(entityId).startsWith("vendor:stem:")) return result;
  let payments = null;
  let status = "unavailable";
  try {
    payments = await readPayments(entityId);
    status = payments ? "available" : "none_held";
  } catch (error) {
    console.error("vendor payment totals unavailable for dossier:", String(error?.message || error));
  }
  const dossier = result.dossier
    || (payments && result.availability === "not_yet_public" ? paymentsOnlyDossier(entityId, payments) : null);
  if (!dossier) return result;
  return {
    capability_reference: ENTITY_DOSSIER_CAPABILITY_REFERENCE,
    availability: "available",
    dossier: { ...dossier, payments_status: status, payments },
    error: null,
  };
}

/** Explicit D1 provider for the transport-neutral entity.dossier.get@1 contract. */
export function workerD1EntityDossier(db, { publication = AGENCY_ENTITY_PUBLICATION, readPayments = null } = {}) {
  const linked = linkedRecordDossier(db, publication);
  return Object.freeze({
    capabilityReference: ENTITY_DOSSIER_CAPABILITY_REFERENCE,
    providerId: ENTITY_DOSSIER_PROVIDER_ID,
    execute: async ({ entityId }) => withPayments(await linked({ entityId }), entityId, readPayments),
  });
}

function linkedRecordDossier(db, publication) {
  return async ({ entityId }) => {
    const published = publishedAgencyDossier(entityId, publication);
    if (published?.status === "published") {
      return {
        capability_reference: ENTITY_DOSSIER_CAPABILITY_REFERENCE,
        availability: "available",
        dossier: published.dossier,
        error: null,
      };
    }
    if (published?.status === "unreadable") {
      return {
        capability_reference: ENTITY_DOSSIER_CAPABILITY_REFERENCE,
        availability: "unavailable",
        dossier: null,
        error: "record-unreadable",
      };
    }
    if (!db) {
      return {
        capability_reference: ENTITY_DOSSIER_CAPABILITY_REFERENCE,
        availability: "unavailable",
        dossier: null,
        error: "no-store",
      };
    }
    try {
      const dossier = await readEntityDossier(db, entityId, publication);
      return dossier ? {
        capability_reference: ENTITY_DOSSIER_CAPABILITY_REFERENCE,
        availability: "available",
        dossier,
        error: null,
      } : {
        capability_reference: ENTITY_DOSSIER_CAPABILITY_REFERENCE,
        availability: "not_yet_public",
        dossier: null,
        error: "not-found",
      };
    } catch {
      return {
        capability_reference: ENTITY_DOSSIER_CAPABILITY_REFERENCE,
        availability: "unavailable",
        dossier: null,
        error: "dossier-unavailable",
      };
    }
  };
}

export async function handleEntityDossier(request, env) {
  if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
  const url = new URL(request.url);
  const entityId = clean(url.searchParams.get("id"));
  if (!entityId || entityId.length > 300) return json({ error: "id-required" }, 400);
  // The published agency records answer without a store, so the store guard
  // applies only to ids this route would have to look up in D1.
  if (!env?.DB && !readPublishedAgency(AGENCY_ENTITY_PUBLICATION, entityId)) {
    return json({ error: "no-store" }, 503);
  }
  let result;
  try {
    result = await executeEntityDossier(
      workerD1EntityDossier(env?.DB, { readPayments: vendorPaymentReader(env) }),
      { entityId },
    );
  } catch {
    return json({ error: "dossier-unavailable" }, 503);
  }
  if (result.availability === "unavailable") {
    return result.error === "record-unreadable"
      ? json(DOSSIER_RECORD_UNREADABLE, 503)
      : json({ error: result.error }, 503);
  }
  if (result.availability === "not_yet_public") return notYetPublicResponse(request);
  const { dossier } = result;
  if (url.searchParams.get("format") === "json"
      || (request.headers.get("accept") || "").includes("application/json")) {
    return json(dossier);
  }
  return new Response(renderEntityDossierPage(dossier), {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": DOSSIER_CACHE,
    },
  });
}

export { PUBLIC_DOSSIER_VERSION };
