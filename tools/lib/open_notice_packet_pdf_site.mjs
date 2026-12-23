/**
 * Bridge the bid-packet PDF work site into an open notice's `bidder_geography`.
 *
 * The procurement document read model publishes one compact digest per notice
 * (`procurement_documents.json` `subject_digests["notice:<request_id>"]`). The
 * model is read from the release production serves, not from the checkout, and
 * the coverage block records which release and which manifest bytes were read. Its
 * `work_site_boroughs`, `work_site_label` and `work_site_source_ref` come from a
 * verbatim work-site sentence on a cover or scope page. This module turns that
 * digest into a `packet_pdf_site` candidate and applies one deterministic
 * precedence over the notice-text projection:
 *
 *   exact_site > packet_pdf_site > named_borough > agency_or_code
 *     > facility_gazetteer > citywide_scope > unspecified
 *
 * The packet candidate fails closed. It is rejected when its label names an agency
 * HQ or bid-drop address or reads as submission, pickup, meeting or contact
 * boilerplate, and every borough it publishes must also be named in its own label
 * after that check. A rejected or empty candidate leaves the next lower verified
 * basis in place; nothing is inferred from the digest's other fields.
 */

import {
  BIDDER_GEOGRAPHY_BOROUGHS,
  OPEN_NOTICE_BIDDER_GEOGRAPHY_COVERAGE_SCHEMA,
  buildBidderGeography,
} from "../../site/open_notice_bidder_geography.mjs";

export const BIDDER_GEOGRAPHY_PRECEDENCE = Object.freeze([
  "exact_site",
  "packet_pdf_site",
  "named_borough",
  "agency_or_code",
  "facility_gazetteer",
  "citywide_scope",
  "unspecified",
]);

export const PACKET_PDF_SITE_RULE_VERSION = "bidder-geography-v2";
export const PACKET_PDF_SITE_SOURCE = "procurement_documents.subject_digests";
export const PACKET_PDF_SITE_SERVED_PATH = "data/procurement_documents.json";
export const PROCUREMENT_DOCUMENTS_MANIFEST_SCHEMA = "cityscroll.procurement_document_read_model.v1";

export const PACKET_PDF_SITE_RULE = [
  "Bidder service geography is derived in precedence order: exact_site from resolved work_sites;",
  "packet_pdf_site from the bid packet's verbatim work-site sentence (procurement document digest),",
  "kept only for boroughs that sentence itself names and rejected when it names an agency HQ or",
  "bid-drop address or reads as submission, pickup, meeting or contact boilerplate;",
  "named_borough from the notice title and boilerplate-stripped description after removing agency HQ",
  "and bid-drop addresses; agency_or_code from single-borough agencies, DDC borough prefixes and",
  "Parks borough prefixes; facility_gazetteer from a curated NYC facility map; citywide_scope from",
  "explicit citywide, five boroughs, all boroughs, various locations, When & Where phrasing",
  "without a borough list, and citywide prequalified-list codes (PQL); otherwise unspecified. Nothing is guessed from a bare agency name, a",
  "vendor field, or an address where bids are delivered or opened.",
].join(" ");

// Agency HQ, contracts-office and bid-drop addresses. Kept in step with the notice-text
// stoplist in site/open_notice_bidder_geography.mjs; test/open_notice_packet_pdf_site.test.mjs
// drives every address through both paths.
const PACKET_HQ_ADDRESSES = Object.freeze([
  /\b(?:1|one)\s+centre\s+st(?:reet)?\b/i,
  /\b30-30\s+thomson\s+ave(?:nue)?\b/i,
  /\b59-17\s+junction\s+(?:blvd|boulevard)\b/i,
  /\b255\s+greenwich\s+st(?:reet)?\b/i,
  /\b125\s+worth\s+st(?:reet)?\b/i,
  /\b50\s+water\s+st(?:reet)?\b/i,
  /\b42-09\s+28th\s+st(?:reet)?\b/i,
  /\b96-05\s+horace\s+harding\b/i,
]);

// Union of the PDF extractor's work-site reject cues and the notice-text boilerplate cues
// that describe where bids go, where documents are picked up or where people meet.
const PACKET_BOILERPLATE_RE = /\b(?:bid\s*-?\s*drop|bid\s+opening|headquarters|agency\s+(?:hq|office)|drop[\s-]?off|mailing\s+address|bids?\s+(?:are|is|will\s+be|must\s+be|shall\s+be|may\s+be|are\s+to\s+be)\s+(?:due|received|submitted|delivered|opened|mailed|sent)|(?:submit|send|deliver|mail)\s+(?:your\s+|the\s+|all\s+)?(?:bids?|proposals?|responses?|applications?|hard\s+cop\w*)|sealed\s+(?:bids?|proposals?)|hand[\s-]?deliver\w*|pick[\s-]?up|pre-?bid|pre-?proposal|pre-?submission|conference|site\s+(?:visits?|tours?|inspections?)|walk[\s-]?through|contracts?\s+office|vendor(?:'s|’s|s')?\s+(?:business\s+)?(?:address|office)|bidder(?:'s|’s|s')?\s+(?:business\s+)?(?:address|office)|attn|attention|inquiries|contact|RSVP)\b/i;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g;

function cleanLabel(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function scrubContacts(text) {
  return text.replace(EMAIL_RE, "[email removed]").replace(PHONE_RE, "[phone removed]");
}

function canonicalBoroughs(values) {
  const set = new Set((Array.isArray(values) ? values : []).filter((value) => typeof value === "string"));
  return BIDDER_GEOGRAPHY_BOROUGHS.filter((borough) => set.has(borough));
}

/** Boroughs the label itself names, read through the notice-text named-borough rule. */
function boroughsNamedInLabel(label) {
  const named = buildBidderGeography({ notice: { short_title: "", description: label } });
  return named.basis === "named_borough" ? named.service_boroughs : [];
}

/**
 * Classify one digest's packet work site.
 *
 * @param {object|null|undefined} digest one `subject_digests` entry
 * @returns {{ status: "no_digest"|"no_site"|"rejected_hq_or_bid_drop"|"rejected_uncorroborated"|"accepted",
 *   result: null|{ service_boroughs: string[], is_citywide: false, basis: "packet_pdf_site", evidence: string, source_ref: string } }}
 */
export function packetPdfSiteCandidate(digest) {
  if (!digest || typeof digest !== "object") return { status: "no_digest", result: null };
  const boroughs = canonicalBoroughs(digest.work_site_boroughs);
  const label = cleanLabel(digest.work_site_label);
  const sourceRef = cleanLabel(digest.work_site_source_ref);
  if (!boroughs.length || !label || !sourceRef) return { status: "no_site", result: null };
  if (PACKET_HQ_ADDRESSES.some((pattern) => pattern.test(label)) || PACKET_BOILERPLATE_RE.test(label)) {
    return { status: "rejected_hq_or_bid_drop", result: null };
  }
  const named = new Set(boroughsNamedInLabel(label));
  const corroborated = boroughs.filter((borough) => named.has(borough));
  if (!corroborated.length) return { status: "rejected_uncorroborated", result: null };
  const evidence = scrubContacts(`Bid packet work site: ${label}`);
  return {
    status: "accepted",
    result: {
      service_boroughs: corroborated,
      is_citywide: false,
      basis: "packet_pdf_site",
      // Same 180-character bound as the notice-text evidence.
      evidence: evidence.length <= 180 ? evidence : `${evidence.slice(0, 179).trimEnd()}…`,
      source_ref: sourceRef,
    },
  };
}

/** Pick the candidate whose basis ranks highest in BIDDER_GEOGRAPHY_PRECEDENCE. */
export function selectBidderGeography(candidates) {
  let best = null;
  let bestRank = Infinity;
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    if (!candidate) continue;
    const rank = BIDDER_GEOGRAPHY_PRECEDENCE.indexOf(candidate.basis);
    if (rank < 0) throw new Error(`bidder geography: unknown basis ${candidate.basis}`);
    if (rank < bestRank) {
      best = candidate;
      bestRank = rank;
    }
  }
  return best;
}

/**
 * Full precedence for one notice: the notice-text projection plus the packet candidate.
 *
 * @param {{ notice?: object, textRow?: object|null, workSites?: object[], packetDigest?: object|null }} input
 */
export function resolveBidderGeography({ notice = {}, textRow = null, workSites = [], packetDigest = null } = {}) {
  const base = buildBidderGeography({ notice, textRow, workSites });
  return selectBidderGeography([base, packetPdfSiteCandidate(packetDigest).result]);
}

/**
 * Read `subject_digests` from a procurement document manifest. Returns an unavailable
 * reason instead of throwing so the notice-text projection still publishes.
 *
 * @param {unknown} manifest parsed procurement_documents.json, or null when absent
 */
export function packetSiteDigestsFromManifest(manifest) {
  if (manifest == null) {
    return { subjectDigests: null, generatedAt: null, unavailableReason: "procurement_documents_unavailable" };
  }
  if (typeof manifest !== "object"
    || manifest.schema !== PROCUREMENT_DOCUMENTS_MANIFEST_SCHEMA
    || !manifest.subject_digests
    || typeof manifest.subject_digests !== "object"
    || Array.isArray(manifest.subject_digests)) {
    return { subjectDigests: null, generatedAt: null, unavailableReason: "procurement_documents_invalid" };
  }
  return {
    subjectDigests: manifest.subject_digests,
    generatedAt: typeof manifest.generated_at === "string" ? manifest.generated_at : null,
    unavailableReason: null,
  };
}

function zeroByBasis(bases) {
  return Object.fromEntries(bases.map((basis) => [basis, 0]));
}

/**
 * Apply packet work sites to notices that already carry the notice-text `bidder_geography`,
 * re-count coverage in precedence order and describe what the packet basis contributed.
 *
 * @param {{ notices: object[], coverage: object }} attached output of attachOpenNoticeBidderGeography
 * @param {{ subjectDigests?: object|null, generatedAt?: string|null, unavailableReason?: string|null,
 *   release?: { release_id?: string|null, manifest_sha256?: string|null }|null }} packet
 */
export function applyPacketPdfSites(
  attached,
  { subjectDigests = null, generatedAt = null, unavailableReason = null, release = null } = {},
) {
  const notices = Array.isArray(attached?.notices) ? attached.notices : [];
  const digests = subjectDigests && typeof subjectDigests === "object" ? subjectDigests : null;
  const byBasis = zeroByBasis(BIDDER_GEOGRAPHY_PRECEDENCE);
  const displaced = zeroByBasis(BIDDER_GEOGRAPHY_PRECEDENCE.slice(2));
  const stats = {
    notices_with_digest: 0,
    notices_with_packet_site: 0,
    contributed: 0,
    net_gain: 0,
    outranked_by_exact_site: 0,
    rejected_hq_or_bid_drop: 0,
    rejected_uncorroborated: 0,
  };
  let specified = 0;
  const published = notices.map((notice) => {
    const base = notice?.bidder_geography;
    if (!base || !BIDDER_GEOGRAPHY_PRECEDENCE.includes(base.basis)) {
      throw new Error(`bidder geography: notice ${notice?.request_id} has no notice-text projection`);
    }
    const digest = digests ? digests[`notice:${String(notice?.request_id || "")}`] : null;
    const candidate = packetPdfSiteCandidate(digest);
    if (candidate.status !== "no_digest") stats.notices_with_digest += 1;
    if (candidate.status !== "no_digest" && candidate.status !== "no_site") stats.notices_with_packet_site += 1;
    if (candidate.status === "rejected_hq_or_bid_drop") stats.rejected_hq_or_bid_drop += 1;
    if (candidate.status === "rejected_uncorroborated") stats.rejected_uncorroborated += 1;
    const chosen = selectBidderGeography([base, candidate.result]);
    if (candidate.result && chosen !== candidate.result) stats.outranked_by_exact_site += 1;
    if (chosen === candidate.result) {
      stats.contributed += 1;
      displaced[base.basis] += 1;
      if (base.basis === "unspecified") stats.net_gain += 1;
    }
    byBasis[chosen.basis] += 1;
    if (chosen.basis !== "unspecified") specified += 1;
    return chosen === base ? notice : { ...notice, bidder_geography: chosen };
  });
  const total = published.length;
  const prior = attached?.coverage && typeof attached.coverage === "object" ? attached.coverage : {};
  return {
    notices: published,
    coverage: {
      ...prior,
      schema: OPEN_NOTICE_BIDDER_GEOGRAPHY_COVERAGE_SCHEMA,
      rule_version: PACKET_PDF_SITE_RULE_VERSION,
      rule: PACKET_PDF_SITE_RULE,
      precedence: [...BIDDER_GEOGRAPHY_PRECEDENCE],
      open_notices: total,
      available: specified,
      missing: total - specified,
      by_basis: byBasis,
      packet_pdf_site: {
        source: PACKET_PDF_SITE_SOURCE,
        served_path: PACKET_PDF_SITE_SERVED_PATH,
        state: digests ? "measured" : "unavailable",
        unavailable_reason: digests ? null : (unavailableReason || "procurement_documents_unavailable"),
        digests_generated_at: digests ? generatedAt : null,
        // The release and the manifest bytes these digests were read from. The digest
        // is enough to read the same bytes again; a local file has no release id.
        release_id: digests ? (release?.release_id ?? null) : null,
        manifest_sha256: digests ? (release?.manifest_sha256 ?? null) : null,
        ...stats,
        displaced_by_basis: displaced,
      },
    },
  };
}
