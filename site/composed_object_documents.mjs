/** Static-first documents for monitor packs, district digests, and parcels. */

import { nearYouUrlFromScope, scopeFromLensState } from "./scope_v0.mjs";
import { followingUrlFromWatch } from "./following_view.mjs";
import { signupTurnstileToken } from "./signup_turnstile.mjs";
import { normalizeWatchTemplateRegistry, packAttentionCopy } from "./watch_templates.mjs";
import {
  gateNodePageRender,
  renderCivicDocumentAssets,
  renderCivicDocumentMast,
  renderNodeActions,
  renderNodeBack,
  renderNodeFooter,
  renderNodeSection,
} from "./civic_document_chrome.mjs";
import { constellationLink, officialSourceLink } from "./affordance_grammar.mjs";
import {
  buildObservedParcelBiography,
  PARCEL_PROCESS_SECTION_ORDER,
  parcelBiographyHref,
  parcelItemOfficialSource,
  parcelRef,
} from "./parcel_scope.mjs";
import { bblReaderLabel } from "./bbl_reader.mjs";
import { parcelOpenDataSectionLabel } from "./parcel_open_data_spines.mjs";
import { asOfFilterCanNarrow, buildLedgerSummary, projectAgencyConstellationAsOf, renderCivicTimeLedgerPanel } from "./civic_time_ledger.mjs";
import { ENTITY_PIVOT_SCHEMA } from "./edge_summary.mjs";
import { readerLabel } from "./reader_surface_labels.mjs";
import { humanDateText } from "./human_date.mjs";
import { citeAsOfHref, renderCiteOrReproduce } from "./cite_or_reproduce.mjs";
import { renderConnectedRecordsSection } from "./connected_records_section.mjs";

export const CIVIC_OBJECT_EXPORT_REGISTRY = Object.freeze({
  "monitor-pack": Object.freeze({ classes: Object.freeze(["object_identity", "object_actions", "object_members", "object_provenance"]) }),
  "district-digest": Object.freeze({ classes: Object.freeze(["object_identity", "object_actions", "object_members", "object_provenance"]) }),
  parcel: Object.freeze({ classes: Object.freeze(["object_identity", "object_actions", "object_members", "object_provenance"]) }),
});

const esc = (value) => String(value ?? "").replace(/[<>&"']/g, (char) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;" }[char]));
const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

export function normalizePackId(value) {
  const id = clean(value).toLowerCase();
  return /^[a-z0-9][a-z0-9-]{0,79}$/.test(id) ? id : null;
}

export function normalizeCouncilDistrict(value) {
  const id = clean(value);
  return /^(?:[1-9]|[1-4]\d|5[01])$/.test(id) ? id : null;
}

export function monitorPackPath(id) {
  const normalized = normalizePackId(id);
  return normalized ? `/following/packs/${encodeURIComponent(normalized)}/` : "/following/packs/";
}

export function districtDigestPath(id) {
  const normalized = normalizeCouncilDistrict(id);
  return normalized ? `/districts/council/${normalized}/digest/` : "/districts/";
}

export function monitorPackSubjectRef(id) {
  const normalized = normalizePackId(id);
  return normalized ? `monitor-pack:${normalized}` : null;
}

export function districtDigestSubjectRef(id) {
  const normalized = normalizeCouncilDistrict(id);
  return normalized ? `district-digest:council-${normalized}` : null;
}

export function parcelPath(bbl) {
  return /^\d{10}$/.test(clean(bbl)) ? `/parcels/${encodeURIComponent(clean(bbl))}/` : "/parcels/";
}

export function parcelSubjectRef(bbl) {
  return parcelRef(bbl) || null;
}

export function buildParcelBiographyView({
  bbl,
  crossDomain,
  taxLien,
  cofo,
  propertyObservations = null,
  landPlaceMembership = null,
} = {}) {
  const view = buildObservedParcelBiography({
    bbl,
    crossDomain,
    taxLien,
    cofo,
    propertyObservations,
    landPlaceMembership,
  });
  if (!view.ok) return null;
  return { ...view, kind: "parcel", id: view.bbl, path: parcelPath(view.bbl), subject_ref: view.parcel_ref };
}

/** Stable reader labels for parcel biography civic-process sections. */
export function parcelSectionLabel(kind) {
  return kind === "cofo"
    ? "Certificates of Occupancy"
    : kind === "ll48"
      ? "City-owned or leased property suitability"
      : kind === "tax_lien"
        ? "Tax-lien status"
        : kind === "property"
          ? "Property disposition"
          : kind === "land"
            ? "Land-use process"
            : parcelOpenDataSectionLabel(kind);
}

export { parcelItemOfficialSource };

function orderedParcelSections(sections = {}) {
  const known = new Set(PARCEL_PROCESS_SECTION_ORDER);
  const ordered = PARCEL_PROCESS_SECTION_ORDER
    .filter((kind) => sections[kind])
    .map((kind) => [kind, sections[kind]]);
  for (const [kind, section] of Object.entries(sections)) {
    if (!known.has(kind)) ordered.push([kind, section]);
  }
  return ordered;
}

export function districtPivotHref(id) {
  const normalized = normalizeCouncilDistrict(id);
  if (!normalized) return "/near-you/";
  return nearYouUrlFromScope(scopeFromLensState("district", { councilDistrict: normalized }), { base: "/near-you/" });
}

function subjectHref(ref) {
  const value = clean(ref);
  const match = value.match(/^([a-z-]+):(.+)$/);
  if (!match || /\s/.test(value)) return null;
  const [, kind, id] = match;
  if (kind === "exam" && /^\d{4}$/.test(id)) return `/exams/${encodeURIComponent(id)}/`;
  if (kind === "notice" && /^[A-Za-z0-9_-]{1,80}$/.test(id)) return `/notices/${encodeURIComponent(id)}`;
  if (kind === "project" && /^[A-Za-z0-9_-]{3,30}$/.test(id)) return `/#land?project=${encodeURIComponent(id)}`;
  if (kind === "bbl" && /^\d{10}$/.test(id)) return parcelPath(id);
  return null;
}

export function buildMonitorPackView(registry, id) {
  const pack = normalizeWatchTemplateRegistry(registry).templates.find((item) => item.id === normalizePackId(id));
  if (!pack) return null;
  return {
    schema: "cityscroll.monitor_pack.v1", kind: "monitor-pack", id: pack.id,
    subject_ref: monitorPackSubjectRef(pack.id), path: monitorPackPath(pack.id),
    title: pack.title, description: pack.description, serves: pack.serves,
    watches: pack.watches.map((watch) => ({ ...watch, subject_refs: (watch.filter.subject_refs_all || []).filter((ref) => subjectHref(ref)) })),
  };
}

export function buildDistrictDigestView(payload, id) {
  const district = normalizeCouncilDistrict(id);
  const record = district && payload?.schema === "district_weekly_digests.v1" ? payload.by_council_district?.[district] : null;
  if (!record) return null;
  const sections = (payload.sections || []).map((section) => ({ ...section, items: (record.items || []).filter((item) => item.district_section === section.id) })).filter((section) => section.items.length);
  return {
    schema: "cityscroll.district_digest.v1", kind: "district-digest", id: district,
    subject_ref: districtDigestSubjectRef(district), path: districtDigestPath(district), council_district: district,
    boundary_vintage: payload.boundary_vintage || null, built_at: payload.built_at || null,
    total: Number(record.total) || 0, sections, pivot_href: districtPivotHref(district),
  };
}

function actionMarkup(view, watchHref) {
  const noun = view.kind === "monitor-pack" ? "pack" : view.kind === "district-digest" ? "digest" : "parcel";
  if (view.kind === "monitor-pack") {
    const children = view.watches.map((watch) => ({ label: watch.label, lens: watch.lens, filter: watch.filter }));
    return `<section class="civic-object-actions" data-export-class="object_actions" aria-labelledby="pack-subscribe-heading">
      <h2 id="pack-subscribe-heading">Watch this pack</h2>
      <p>Review every watch below before one action creates all ${children.length} watches. Delivery is weekly.</p>
      <form method="post" action="https://api.cityscroll.org/subscribe-pack" data-monitor-pack-subscribe-form>
        <input type="hidden" name="pack_id" value="${esc(view.id)}">
        <input type="hidden" name="freq" value="weekly">
        <input type="hidden" name="children" value="${esc(JSON.stringify(children))}">
        <label>Email address <input type="email" name="email" required autocomplete="email"></label>
        <button type="submit" class="civic-object-action">Watch this pack</button>
        <p data-pack-subscribe-status role="status" aria-live="polite"></p>
      </form>
      <noscript><p class="muted node-muted">Enable JavaScript to complete the signup security check.</p></noscript>
      <p class="muted node-muted">Each named watch keeps its own lens and scope. If delivery fails partway through, retry creates only the missing watches.</p>
      ${renderNodeActions([
        { kind: "button", label: "Copy link", attrs: { "data-object-copy": true }, className: "civic-object-action" },
        { kind: "button", label: "Print / save PDF", attrs: { "data-object-print": true }, className: "civic-object-action" },
        { kind: "button", label: "Download JSON", attrs: { "data-object-export": "json" }, className: "civic-object-action" },
        { kind: "button", label: "Download XLSX", attrs: { "data-object-export": "xlsx" }, className: "civic-object-action" },
      ], { ariaLabel: "Document actions", exportClass: "object_actions", extraClass: "civic-object-action-tools" })}
    </section>`;
  }
  if (view.kind === "parcel") {
    // Copy link, Print and the downloads ride in the foot "Cite or reproduce" row.
    return renderNodeActions([
      { kind: "link", label: `Watch this ${noun}`, href: watchHref, primary: true, className: "civic-object-action" },
    ], {
      ariaLabel: "Document actions",
      exportClass: "object_actions",
      extraClass: "civic-object-actions",
    });
  }
  return renderNodeActions([
    { kind: "link", label: `Watch this ${noun}`, href: watchHref, primary: true, className: "civic-object-action" },
    { kind: "button", label: "Copy link", attrs: { "data-object-copy": true }, className: "civic-object-action" },
    { kind: "button", label: "Print / save PDF", attrs: { "data-object-print": true }, className: "civic-object-action" },
    { kind: "button", label: "Download JSON", attrs: { "data-object-export": "json" }, className: "civic-object-action" },
    { kind: "button", label: "Download XLSX", attrs: { "data-object-export": "xlsx" }, className: "civic-object-action" },
  ], {
    ariaLabel: "Document actions",
    exportClass: "object_actions",
    extraClass: "civic-object-actions",
  });
}

function parcelSecondaryActionsMarkup() {
  const quiet = "civic-object-action cite-reproduce-secondary-control";
  return renderNodeActions([
    { kind: "button", label: "Copy link", attrs: { "data-object-copy": true }, className: quiet },
    { kind: "button", label: "Print / save PDF", attrs: { "data-object-print": true }, className: quiet },
    { kind: "button", label: "Download JSON", attrs: { "data-object-export": "json" }, className: quiet },
    { kind: "button", label: "Download XLSX", attrs: { "data-object-export": "xlsx" }, className: quiet },
  ], { ariaLabel: "Copy, print and download", exportClass: "object_actions", extraClass: "civic-object-action-tools cite-reproduce-secondary-actions" });
}

/** Publishers the parcel's own sections name, in section order, without repeats. */
function parcelCitationSource(view) {
  const names = [];
  for (const [, section] of orderedParcelSections(view.sections || {})) {
    for (const item of section?.items || []) {
      const name = clean(item?.source);
      if (name && !names.includes(name)) names.push(name);
    }
    for (const entry of Array.isArray(section?.provenance) ? section.provenance : []) {
      const name = clean(entry?.name);
      if (name && entry?.status !== "not_joined" && !names.includes(name)) names.push(name);
    }
  }
  return names.length ? { name: names.slice(0, 6).join("; "), href: null } : null;
}

/** Latest section vintage the parcel view carries; the data it was read from. */
function parcelRetrievedDate(view) {
  const days = Object.values(view.sections || {})
    .map((section) => clean(section?.coverage?.vintage).slice(0, 10))
    .filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day));
  return days.length ? days.sort().at(-1) : null;
}

function parcelCiteRow(view, title, canonical, canNarrow) {
  return renderCiteOrReproduce({
    name: title,
    source: parcelCitationSource(view),
    release: "",
    recordDate: null,
    retrievedDate: parcelRetrievedDate(view),
    url: canonical,
    asOfHrefValue: citeAsOfHref({ path: view.path, canNarrow }),
    secondaryHtml: parcelSecondaryActionsMarkup(),
    escape: esc,
  });
}

function subjectLink(ref, hrefOverride = null, source = {}) {
  const href = hrefOverride || subjectHref(ref);
  const value = clean(ref);
  const match = value.match(/^([a-z-]+):(.+)$/);
  const label = match?.[1] === "bbl"
    ? bblReaderLabel(match[2]) || value
    : match?.[1] === "project"
    ? `Project ${match[2]}`
    : match?.[1] === "notice"
    ? `Notice ${match[2]}`
    : value;
  const target = value.match(/^([a-z-]+):(.+)$/);
  return href ? constellationLink({
    href,
    label,
    className: "composed-object-link",
    attributes: {
      "data-subject-ref": ref,
      "data-pivot-schema": ENTITY_PIVOT_SCHEMA,
      "data-pivot-status": "accepted",
      "data-pivot-relation-label": "linked record",
      "data-pivot-target-kind": target?.[1] || "record",
      "data-pivot-target-id": target?.[2] || "",
      "data-pivot-source-kind": source.kind || "",
      "data-pivot-source-id": source.id || "",
    },
    escape: esc,
  }) : esc(label);
}

function canonicalParcelItemHref(item, view, kind) {
  const ref = clean(item?.subject_ref);
  if (ref.startsWith("notice:")) {
    const noticeHref = subjectHref(ref);
    if (noticeHref) return noticeHref;
  }
  // Never emit a self-looping anchor back to this same parcel for CofO, LL48, or tax-lien rows.
  if (kind === "cofo" || kind === "ll48" || kind === "tax_lien") return null;
  const raw = clean(item?.href);
  if (raw && view?.bbl && raw === parcelBiographyHref(view.bbl)) return null;
  return raw || subjectHref(ref);
}

function parcelItemDetails(item, kind) {
  const parts = [];
  if (kind === "ll48") {
    if (item.agency) parts.push(clean(item.agency));
    if (item.current_uses) parts.push(clean(item.current_uses));
  } else if (kind === "cofo") {
    if (item.application_status) parts.push(clean(item.application_status));
    if (item.filing_status && item.filing_status !== item.application_status) parts.push(clean(item.filing_status));
  } else if (kind === "tax_lien") {
    if (item.outcome) parts.push(clean(item.outcome));
    if (item.nta_name) parts.push(clean(item.nta_name));
  } else if (kind === "property" && item.agency_name) {
    parts.push(clean(item.agency_name));
  } else if (parcelOpenDataSectionLabel(kind) && item.detail) {
    parts.push(clean(item.detail));
  }
  return parts.filter(Boolean).join(" · ");
}

/** Reader nouns for one held record kind. The count is never shown as zero. */
const PARCEL_RECORD_NOUNS = Object.freeze({
  property: Object.freeze(["property notice", "property notices"]),
  land: Object.freeze(["land-use application", "land-use applications"]),
  tax_lien: Object.freeze(["tax-lien listing", "tax-lien listings"]),
  ll48: Object.freeze(["suitability record", "suitability records"]),
  cofo: Object.freeze(["certificate of occupancy", "certificates of occupancy"]),
  pluto: Object.freeze(["tax lot record", "tax lot records"]),
  dob_permits: Object.freeze(["building permit", "building permits"]),
  dob_violations: Object.freeze(["buildings violation", "buildings violations"]),
  hpd: Object.freeze(["housing record", "housing records"]),
  acris: Object.freeze(["recorded deed", "recorded deeds"]),
  bsa: Object.freeze(["appeals application", "appeals applications"]),
});

const PARCEL_AS_OF_SUBJECT = Object.freeze({
  property: "Property notices",
  land: "Land-use applications",
  tax_lien: "Tax-lien list",
  ll48: "Suitability list",
  cofo: "Certificates of occupancy",
  pluto: "Tax lot records",
  dob_permits: "Building permits",
  dob_violations: "Buildings violations",
  hpd: "Housing records",
  acris: "Recorded deeds",
  bsa: "Appeals applications",
});

const PARCEL_LONG_SECTION = 1;
const PARCEL_UNPUBLISHED = "The city has not published this for this lot";

function parcelRecordNoun(kind, count) {
  const pair = PARCEL_RECORD_NOUNS[kind];
  if (pair) return count === 1 ? pair[0] : pair[1];
  const label = (parcelSectionLabel(kind) || "record").toLowerCase();
  return count === 1 ? label : `${label}s`;
}

function parcelAsOfLine(kind, vintage) {
  const day = humanDateText(clean(vintage).slice(0, 10));
  if (!day) return "";
  const subject = PARCEL_AS_OF_SUBJECT[kind] || parcelSectionLabel(kind) || "These records";
  return `${subject} as of ${day}`;
}

/** Say what an item date is, in reader words, beside the worded day. */
function parcelItemDateLine(item) {
  const day = humanDateText(clean(item?.date));
  if (!day) return "";
  const basis = clean(item?.date_basis).toLowerCase();
  const what = basis.includes("issue")
    ? "Issued"
    : basis.includes("completed")
      ? "Completed"
      : basis.includes("event") || basis.includes("hearing") || basis.includes("start")
        ? "Hearing date"
        : basis.includes("observation") || basis.includes("vintage") || basis.includes("recorded")
          ? "Recorded"
          : "Dated";
  return `${what} ${day}`;
}

export function parcelStreetAddress(view) {
  const addresses = Array.isArray(view?.governance?.addresses) ? view.governance.addresses : [];
  return addresses.map((value) => clean(value)).find(Boolean) || "";
}

export function parcelPageHeading(view) {
  const place = bblReaderLabel(view?.bbl) || `Parcel ${view?.bbl || ""}`;
  const street = parcelStreetAddress(view);
  return street ? { title: street, placeLine: place } : { title: place, placeLine: "" };
}

function parcelSectionBody(view, kind, section) {
  const label = parcelSectionLabel(kind);
  const list = `<h2>${esc(label)}</h2><ul class="node-record-list">${section.items.map((item) => parcelRecordItem(item, view, kind)).join("")}</ul>${parcelSectionProvenanceMarkup(section)}`;
  return list;
}

function parcelRecordSummary(view) {
  const rows = orderedParcelSections(view.sections || {}).flatMap(([kind, section]) => {
    const label = parcelSectionLabel(kind);
    if (!label || section?.status === "not_joined") return [];
    const count = (section.items || []).length;
    const asOf = parcelAsOfLine(kind, section.coverage?.vintage);
    const asOfHtml = asOf
      ? `<span class="parcel-record-as-of" data-as-of-for="${esc(label)}">${esc(asOf)}</span>`
      : "";
    if (!count) {
      const why = section.status === "unavailable"
        ? "This lot could not be checked in the city's published records."
        : PARCEL_UNPUBLISHED;
      return [`<li class="parcel-record-kind" data-parcel-kind="${esc(kind)}" data-parcel-held="0"><span class="parcel-record-kind-name">${esc(label)}</span> <span class="parcel-record-kind-count">${esc(why)}</span> ${asOfHtml}</li>`];
    }
    const held = `${count.toLocaleString("en-US")} ${parcelRecordNoun(kind, count)}`;
    const folded = count >= PARCEL_LONG_SECTION;
    const open = folded ? "" : " open";
    // The disclosure itself stays a short action. The kind, count, and date sit beside it
    // so they stay visible while the list is closed and stay under the four-word control ceiling.
    return [`<li class="parcel-record-kind" data-parcel-kind="${esc(kind)}" data-parcel-held="1"><span class="parcel-record-kind-name">${esc(label)}</span> <span class="parcel-record-kind-count">${esc(held)}</span> ${asOfHtml}<details class="parcel-section-fold" id="parcel-biography-${esc(kind)}" data-parcel-biography-domain="${esc(kind)}" data-parcel-section-folded="${folded ? "1" : "0"}"${open}><summary>Show records</summary>${parcelSectionBody(view, kind, section)}</details></li>`];
  });
  if (!rows.length) return "";
  return `<section class="parcel-record-summary node-section node-card" data-export-class="object_members" aria-labelledby="parcel-record-summary-heading"><h2 id="parcel-record-summary-heading">What is published for this lot</h2><ul class="parcel-record-summary-list">${rows.join("")}</ul></section>`;
}

function parcelRecordItem(item, view, kind = "") {
  const label = readerLabel(clean(item.label || item.id), "Record");
  const href = canonicalParcelItemHref(item, view, kind);
  // Primary travel is internal (the constellation link). Source name is omit-by-default;
  // a trailing ↗ opens the official record only when a genuine deep link exists.
  const main = href
    ? constellationLink({
      href,
      label,
      className: "composed-object-link",
      attributes: item.subject_ref ? {
        "data-subject-ref": item.subject_ref,
        "data-pivot-schema": ENTITY_PIVOT_SCHEMA,
        "data-pivot-status": "accepted",
        "data-pivot-relation-label": item.relation || "linked record",
        "data-pivot-target-kind": item.subject_ref.split(":", 1)[0] || "record",
        "data-pivot-target-id": item.subject_ref.split(":").slice(1).join(":") || "",
        "data-pivot-source-kind": "parcel",
        "data-pivot-source-id": view?.bbl || "",
      } : {},
      escape: esc,
    })
    : esc(label);
  const official = parcelItemOfficialSource(item);
  const provenance = official
    ? ` ${officialSourceLink({
      href: official.href,
      label: official.label,
      className: "node-source-link",
      escape: esc,
    })}`
    : "";
  const detail = parcelItemDetails(item, kind);
  const meta = [detail, parcelItemDateLine(item)].filter(Boolean).join(" · ");
  return `<li class="node-record">
    <div class="node-record-main">${main}${provenance}</div>
    ${meta ? `<span class="muted node-muted">${esc(meta)}</span>` : ""}
  </li>`;
}

function parcelGovernanceMarkup(view) {
  const gov = view?.governance;
  if (!gov || typeof gov !== "object") return "";
  const rows = [];
  if (gov.addresses?.length) {
    const titled = parcelStreetAddress(view);
    const rest = gov.addresses.map((value) => clean(value)).filter((value) => value && value !== titled);
    if (rest.length) {
      rows.push(`<li class="node-record"><div class="node-record-main"><strong>Also listed at:</strong> ${esc(rest.slice(0, 3).join("; "))}</div></li>`);
    }
  }
  if (gov.borough?.href) {
    const boroughLink = constellationLink({
      href: gov.borough.href,
      label: gov.borough.name,
      className: "composed-object-link",
      attributes: {
        "data-pivot-schema": ENTITY_PIVOT_SCHEMA,
        "data-pivot-status": "accepted",
        "data-pivot-relation-label": "located in",
        "data-pivot-target-kind": "place",
        "data-pivot-target-id": gov.borough.name,
        "data-pivot-source-kind": "parcel",
        "data-pivot-source-id": view.bbl || "",
      },
      escape: esc,
    });
    const neighborhood = gov.neighborhoods?.length ? ` · ${esc(gov.neighborhoods.join(", "))}` : "";
    rows.push(`<li class="node-record"><div class="node-record-main"><strong>Borough:</strong> ${boroughLink}${neighborhood}</div></li>`);
  }
  if (gov.community_boards?.length) {
    const links = gov.community_boards.map((board) => constellationLink({
      href: board.href,
      label: board.label,
      className: "composed-object-link",
      attributes: {
        "data-pivot-schema": ENTITY_PIVOT_SCHEMA,
        "data-pivot-status": "accepted",
        "data-pivot-relation-label": "in community district",
        "data-pivot-target-kind": "community-board",
        "data-pivot-target-id": board.body_id,
        "data-pivot-source-kind": "parcel",
        "data-pivot-source-id": view.bbl || "",
      },
      escape: esc,
    })).join(", ");
    rows.push(`<li class="node-record"><div class="node-record-main"><strong>Community Board:</strong> ${links}</div></li>`);
  }
  if (gov.council_districts?.length) {
    const links = gov.council_districts.map((item) => constellationLink({
      href: item.href,
      label: item.label,
      className: "composed-object-link",
      attributes: {
        "data-pivot-schema": ENTITY_PIVOT_SCHEMA,
        "data-pivot-status": "accepted",
        "data-pivot-relation-label": "in council district",
        "data-pivot-target-kind": "district",
        "data-pivot-target-id": item.district,
        "data-pivot-source-kind": "parcel",
        "data-pivot-source-id": view.bbl || "",
      },
      escape: esc,
    })).join(", ");
    rows.push(`<li class="node-record"><div class="node-record-main"><strong>City Council district:</strong> ${links}</div></li>`);
  }
  if (gov.agencies?.length) {
    const links = gov.agencies.map((agency) => (agency.href
      ? constellationLink({
        href: agency.href,
        label: agency.name,
        className: "composed-object-link",
        attributes: {
          "data-pivot-schema": ENTITY_PIVOT_SCHEMA,
          "data-pivot-status": "accepted",
          "data-pivot-relation-label": "named agency",
          "data-pivot-target-kind": "agency",
          "data-pivot-target-id": agency.ref || agency.name,
          "data-pivot-source-kind": "parcel",
          "data-pivot-source-id": view.bbl || "",
        },
        escape: esc,
      })
      : esc(agency.name))).join(", ");
    rows.push(`<li class="node-record"><div class="node-record-main"><strong>Connected agencies:</strong> ${links}</div></li>`);
  }
  if (!rows.length) return "";
  return renderNodeSection({
    heading: "Place and connected agencies",
    headingId: "parcel-governance-heading",
    exportClass: "object_members",
    extraClass: "node-card civic-object-section parcel-governance",
    attrs: { "data-parcel-governance": "1", id: "parcel-governance" },
    body: `<ul class="node-record-list">${rows.join("")}</ul>`,
  });
}

/** Trailing provenance line for an exact-BBL open-data section. */
function parcelSectionProvenanceMarkup(section) {
  const sources = (Array.isArray(section?.provenance) ? section.provenance : [])
    .filter((entry) => entry?.status !== "not_joined" && /^https:\/\/data\.cityofnewyork\.us\/d\/[a-z0-9]{4}-[a-z0-9]{4}$/.test(clean(entry?.landing_page)));
  if (!sources.length) return "";
  const links = sources.map((entry) => officialSourceLink({
    href: entry.landing_page,
    label: clean(entry.name),
    className: "node-source-link",
    escape: esc,
  })).join(" · ");
  const shown = section.items.length;
  const total = Number.isFinite(section.row_count) ? section.row_count : shown;
  const scope = total > shown ? `Showing the ${shown} most recent of ${total} rows matched by exact BBL.` : "Matched by exact BBL.";
  const vintage = clean(section.coverage?.vintage).slice(0, 10);
  return `<p class="muted node-muted" data-parcel-spine-provenance="1">${esc(scope)}${vintage ? ` ${esc(`Source checked ${humanDateText(vintage)}.`)}` : ""} ${links}</p>`;
}

function parcelMembersMarkup(view) {
  // One top-level card per civic-process section that has items. Empty sections
  // are omitted entirely (no "no records listed" absence disclaimers).
  const governance = parcelGovernanceMarkup(view);
  const sections = orderedParcelSections(view.sections || {}).map(([kind, section]) => {
    const label = parcelSectionLabel(kind);
    if (!label) return "";
    if (section.status === "unavailable") {
      return renderNodeSection({
        heading: label,
        exportClass: "object_members",
        extraClass: "node-card civic-object-section",
        attrs: { "data-parcel-biography-domain": kind, "data-parcel-section-unavailable": "1", id: `parcel-biography-${kind}` },
        body: `<p>This lot could not be checked in the city's published records.</p>`,
      });
    }
    // Held records open from the summary row above. A second card would
    // repeat the same list and keep the page long while it is closed.
    return "";
  }).filter(Boolean).join("");
  return `${governance}${sections}`;
}

function parcelLedgerView(view) {
  return {
    ...view,
    categories: orderedParcelSections(view.sections || {}).map(([id, section]) => ({
      id,
      label: parcelSectionLabel(id) || id,
      status: section.items?.length ? "matched" : "empty",
      items: section.items || [],
    })),
  };
}

function parcelLedgerMarkup(view, asOfDay = null) {
  if (!asOfFilterCanNarrow(view)) return "";
  const ledgerView = parcelLedgerView(view);
  const projected = asOfDay ? projectAgencyConstellationAsOf(ledgerView, asOfDay, { axis: "valid" }) : null;
  return renderCivicTimeLedgerPanel({
    path: view.path,
    asOfDay,
    summary: projected ? buildLedgerSummary(ledgerView, projected) : null,
    subjectLabel: "this parcel’s linked records",
  });
}

function packMembersMarkup(view) {
  const attention = packAttentionCopy(view, { frequency: "weekly" });
  const items = view.watches.map((watch) => `<li class="node-record">${constellationLink({ href: followingUrlFromWatch(watch, { frequency: "weekly" }), label: watch.label, className: "composed-object-link", escape: esc })}${watch.subject_refs.length ? `<ul class="node-record-list">${watch.subject_refs.map((ref) => subjectLink(ref, null, { kind: "monitor-pack", id: view.id })).map((link) => `<li>${link}</li>`).join("")}</ul>` : ""}</li>`).join("");
  return `<section class="node-section node-card civic-object-section" data-export-class="object_members" data-pack-attention="1">
    <h2>Watches in this pack</h2>
    <p class="following-pack-cost" data-pack-cost>${esc(attention.summary)}</p>
    <p class="muted node-muted" data-pack-sample-subject>Sample subject line: ${esc(attention.sampleSubject)}</p>
    <ul class="node-record-list">${items}</ul>
    <p class="muted node-muted">Each watch starts when you subscribe. When you have more than one watch, we send one email with a part for each watch.</p>
  </section>`;
}

function digestMembersMarkup(view) {
  return view.sections.map((section) => {
    const items = section.items.map((item) => {
      const ref = item.request_id ? `notice:${item.request_id}` : item.project_id ? `project:${item.project_id}` : null;
      return `<li class="node-record">${ref ? subjectLink(ref, null, { kind: "district-digest", id: view.id }) : esc(item.short_title || item.project_name || item.district_item_id)}</li>`;
    }).join("");
    return `<section class="node-section node-card civic-object-section" data-export-class="object_members"><h2>${esc(section.label)}</h2><ul class="node-record-list">${items}</ul></section>`;
  }).join("");
}

export function renderComposedObjectDocument(view, options = {}) {
  if (!view || !CIVIC_OBJECT_EXPORT_REGISTRY[view.kind]) throw new Error("Unknown composed object");
  const isPack = view.kind === "monitor-pack";
  const isParcel = view.kind === "parcel";
  const parcelHeading = isParcel ? parcelPageHeading(view) : null;
  const title = isPack ? view.title : isParcel ? parcelHeading.title : `Council District ${view.council_district} weekly digest`;
  const watchHref = isPack
    ? followingUrlFromWatch(view.watches[0] || { lens: "money", filter: {} }, { frequency: "weekly" })
    : isParcel
      ? followingUrlFromWatch({ lens: "property", filter: { subject_refs_all: [view.parcel_ref] } }, { frequency: "weekly" })
      : followingUrlFromWatch({ lens: "district", filter: { councilDistrict: view.council_district } }, { frequency: "weekly" });
  const members = isParcel
    ? parcelMembersMarkup(view)
    : isPack
      ? packMembersMarkup(view)
      : digestMembersMarkup(view);
  const edgeRail = isParcel ? parcelRecordSummary(view) : "";
  const ledgerPanel = isParcel ? parcelLedgerMarkup(view, options.asOf || null) : "";
  const ledger = ledgerPanel
    ? `<details class="parcel-section-fold" data-parcel-as-of-fold="1"${options.asOf ? " open" : ""}><summary>View as of another date</summary>${ledgerPanel}</details>`
    : "";
  const pivot = isPack
    ? ""
    : isParcel
      ? `<p class="node-pivot civic-object-pivot">${constellationLink({ href: parcelBiographyHref(view.bbl), label: "Open this parcel in Property", className: "composed-object-link", attributes: { "data-subject-ref": view.parcel_ref }, escape: esc })}</p>`
      : `<p class="node-pivot civic-object-pivot">${constellationLink({ href: view.pivot_href, label: `Explore Council District ${view.council_district} on Near you`, className: "composed-object-link", attributes: { "data-subject-ref": `district:council-${view.council_district}` }, escape: esc })}</p>`;
  const lede = isPack
    ? (view.serves || view.description)
    : isParcel
      ? "Public records connected with this parcel, arranged by civic process."
      : `This digest has ${view.total} current public records for this council district.`;
  const kicker = isPack ? "Monitor pack" : isParcel ? "Parcel record" : "District digest";
  const back = isParcel
    ? renderNodeBack({ href: "/browse/property/", label: "Back to Property", extraClass: "civic-object-back" })
    : renderNodeBack({ href: "/following/", label: "Back to Following", extraClass: "civic-object-back" });
  const description = isPack
    ? view.description
    : isParcel
      ? "A reader-friendly record of public information connected with this parcel."
      : `A weekly public-data digest for Council District ${view.council_district}.`;
  const canonical = `https://cityscroll.org${view.path}`;
  const payloadView = isParcel && asOfFilterCanNarrow(view) ? parcelLedgerView(view) : view;
  const payload = JSON.stringify(payloadView).replace(/<\/script/gi, "<\\/script");
  // Property is not a primary nav route; highlight Browse for parcel documents.
  const mastHighlight = isParcel ? "browse" : "following";
  const ledgerRuntime = isParcel ? '<script type="module" src="/civic_time_ledger_runtime.mjs"></script><script type="module" src="/cite_or_reproduce_client.mjs"></script>' : "";
  // The as-of panel renders exactly when the ledger view replaced the payload.
  const citeRow = isParcel ? parcelCiteRow(view, title, canonical, payloadView !== view) : "";
  const connectedRecords = renderConnectedRecordsSection({
    links: view.reviewed_links || options.reviewedLinks || null,
    subjectRef: view.subject_ref,
    pagePath: view.path,
  });
  return gateNodePageRender(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · CityScroll</title><meta name="description" content="${esc(description)}"><link rel="canonical" href="${esc(canonical)}"><meta property="og:url" content="${esc(canonical)}">${renderCivicDocumentAssets(options.assetPrefix || "/")}</head><body><a class="skip" href="#main">Skip to content</a>${renderCivicDocumentMast({ current: mastHighlight, surfaceClass: "civic-object-mast" })}<main id="main" class="node-document civic-object-document" data-civic-object-kind="${esc(view.kind)}" data-subject-ref="${esc(view.subject_ref)}" data-node-document="1">${back}<header class="node-hero civic-object-hero" data-export-class="object_identity"><p class="node-kicker civic-object-kicker">${esc(kicker)}</p><h1>${esc(title)}</h1>${parcelHeading?.placeLine ? `<p class="node-place">${esc(parcelHeading.placeLine)}</p>` : ""}<p class="node-lede">${esc(lede)}</p>${pivot}</header>${edgeRail}${actionMarkup(view, watchHref)}${ledger}${members}${connectedRecords}${citeRow}</main>${renderNodeFooter({ extraClass: "civic-object-footer" })}<script id="civic-object-payload" type="application/json">${payload}</script><script defer src="/export_workflows.js"></script><script type="module" src="/composed_object_documents.mjs"></script>${ledgerRuntime}</body></html>`);
}

function exportRows(payload) {
  if (!payload) return [];
  if (payload.kind === "monitor-pack") return payload.watches || [];
  if (payload.kind === "parcel") {
    return Object.entries(payload.sections || {}).flatMap(([kind, section]) =>
      (section.items || []).map((item) => ({ section: kind, ...item }))
    );
  }
  return (payload.sections || []).flatMap((section) =>
    (section.items || []).map((item) => ({ section: section.id || section.label, ...item }))
  );
}

if (typeof window !== "undefined") {
  const root = document.querySelector("[data-civic-object-kind]");
  const packForm = root?.querySelector("[data-monitor-pack-subscribe-form]");
  packForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!packForm.reportValidity()) return;
    const button = packForm.querySelector('button[type="submit"]');
    const status = packForm.querySelector("[data-pack-subscribe-status]");
    button.disabled = true;
    status.textContent = "Checking and creating watches…";
    try {
      const body = Object.fromEntries(new FormData(packForm).entries());
      body.children = JSON.parse(body.children);
      body.turnstileToken = await signupTurnstileToken(packForm);
      const response = await fetch(packForm.action, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.ok) throw new Error("subscribe-pack");
      status.textContent = result.created
        ? `${result.created} watches created. Check your email for the welcome message.`
        : "These watches are already active.";
    } catch {
      status.textContent = "Could not create the pack. Please retry.";
    } finally {
      button.disabled = false;
    }
  });
  const payload = JSON.parse(document.getElementById("civic-object-payload")?.textContent || "null");
  const canonical = document.querySelector('link[rel="canonical"]')?.href || location.href;
  root?.querySelector("[data-object-copy]")?.addEventListener("click", async (event) => {
    try {
      await navigator.clipboard.writeText(canonical);
      event.currentTarget.textContent = "Copied";
    } catch {
      event.currentTarget.textContent = "Copy failed";
    }
  });
  root?.querySelector("[data-object-print]")?.addEventListener("click", () => window.print());
  root?.querySelector('[data-object-export="json"]')?.addEventListener("click", () => {
    window.CrolExports?.downloadFile(
      `cityscroll-${payload.kind}-${payload.id}.json`,
      JSON.stringify({ ...payload, canonical_url: canonical }, null, 2),
      "application/json",
    );
  });
  root?.querySelector('[data-object-export="xlsx"]')?.addEventListener("click", () => {
    if (!window.CrolExports || !payload) return;
    const rows = exportRows(payload);
    const columns = Object.keys(rows[0] || { kind: "" })
      .filter((key) => typeof rows[0]?.[key] !== "object")
      .map((key) => [key, (row) => row[key]]);
    window.CrolExports.downloadFile(
      `cityscroll-${payload.kind}-${payload.id}.xlsx`,
      new Blob([window.CrolExports.buildListWorkbook(payload.kind, columns, rows)], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }),
    );
  });
}
