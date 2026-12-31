// The Leads front page: where the City's published records disagree.
//
// It is made on request from the lead file the site publishes, read through
// the same list a program gets, so the page and an assistant give the same
// counts. No figure is worked out here except a share of a whole, from the two
// numbers printed beside it. The filters and the squares of the crossings grid
// are links, so they work without a script. The script on the page only saves
// the round trip.

import { LEADS_LIMITS, LEAD_MATCH_STATUSES, listLeads, normalizeLeadsListInput } from "../capabilities/leads.mjs";
import { LEAD_CHANGES_PATH, summarizeLeadChanges } from "../capabilities/lead_changes.mjs";
import { LEAD_FEED_CONTENT_TYPE, renderLeadAtomFeed } from "../capabilities/lead_feed.mjs";
import { parseDatedSegment } from "../capabilities/lead_history.mjs";
import committedFeaturedOverride from "./data/lead_featured_override.json" with { type: "json" };
import { officialSourceLink } from "./affordance_grammar.mjs";
import { renderCivicDocumentAssets, renderCivicDocumentMast, renderNodeFooter } from "./civic_document_chrome.mjs";
import committedMethodCards from "./data/lead_method_cards.json" with { type: "json" };
import { METHOD_CARDS_FRONT_STYLE, renderMethodCardsSection } from "./lead_method_page.mjs";
import {
  CHECKED_AND_CLEAN_PATH,
  LEADS_AUDIT_SECTIONS_STYLE,
  OFFICIAL_CLAIM_AUDITS_PATH,
  renderCheckedAndCleanSection,
  renderOfficialClaimAuditsSection,
} from "./leads_audit_sections.mjs";

export const LEADS_PAGE_PATH = "/leads/";
export const LEADS_PAGE_URL = "https://cityscroll.org/leads/";
export const LEADS_PAGE_DATA_PATH = "/data/leads.json";
/** How many leads the feed shows before the visitor asks for all of them. */
export const LEADS_FEED_SHOWN = 8;
/** Where the closing line sends a reader who asks how a lead is made. */
export const LEADS_METHOD_HREF = "/leads/#reading-the-labels";

const HEADLINE = "Where the City's records disagree";
const SENTENCE = "A lead is a reason to look. Each one says what was read, how many, and the ordinary explanation.";
const DESCRIPTION = "Counts of New York City public records that disagree with each other or with a rule. Each lead says what was read, how many, and the ordinary explanation.";
const CROSSINGS_HEADLINE = "Where two kinds of record meet";
const CROSSINGS_SENTENCE = "Each square is two kinds of record read together. Pick a square to see its leads. A square on the diagonal compares a record with others of its own kind.";
/** What a square says when the lead file plans the reading and no lead makes it yet. */
export const CROSSING_PLANNED_WORDS = "Not read together yet";
const LOOK_UP_LABEL = "Look up a lot, a vendor, an agency or a notice";
const LABEL_WORDS = Object.freeze({ accepted: "accepted", candidate: "candidate", contradicted: "contradicted", shared_name: "shared name" });

const FORMAT_NUMBER = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 21 });
const FORMAT_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
const number = (value) => FORMAT_NUMBER.format(value);
const kindSlug = (kind) => String(kind).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const crossSlug = (kinds) => kinds.map(kindSlug).join(",");
const day = (civilDay) => `<time datetime="${esc(civilDay)}">${esc(FORMAT_DAY.format(new Date(`${civilDay}T00:00:00Z`)))}</time>`;

/** What a Leads address asks for, or null when it is another page. */
export function leadsRoute(pathname) {
  const value = String(pathname || "");
  if (value === "/leads/feed.xml") return { kind: "feed", slug: null, slash: false };
  const leadFeed = /^\/leads\/([^/]+?)\/feed\.xml$/.exec(value);
  if (leadFeed) return { kind: "feed", slug: leadFeed[1], slash: false };
  const front = /^\/leads(\/)?$/.exec(value);
  if (front) return { kind: "front", slash: Boolean(front[1]) };
  const questions = /^\/leads\/questions(\/)?$/.exec(value);
  if (questions) return { kind: "questions", slash: Boolean(questions[1]) };
  const allQuestions = /^\/leads\/questions\/all(\/)?$/.exec(value);
  if (allQuestions) return { kind: "questions", all: true, slash: Boolean(allQuestions[1]) };
  const method = /^\/leads\/method(\/)?$/.exec(value);
  if (method) return { kind: "method", slash: Boolean(method[1]) };
  const card = /^\/leads\/([^/]+?)\/card\.svg$/.exec(value);
  if (card) {
    const parsed = parseDatedSegment(card[1]);
    if (parsed.hasAt) return { kind: "lead", slug: parsed.id, at: parsed.at, card: true, slash: false };
    return { kind: "lead", slug: card[1], card: true, slash: false };
  }
  const casesCsv = /^\/leads\/([^/]+)\/cases\.csv$/.exec(value);
  if (casesCsv) return { kind: "lead-cases-csv", slug: casesCsv[1], slash: false };
  const detail = /^\/leads\/([^/]+?)(\/)?$/.exec(value);
  if (detail) {
    const parsed = parseDatedSegment(detail[1]);
    if (parsed.hasAt) return { kind: "lead", slug: parsed.id, at: parsed.at, slash: Boolean(detail[2]) };
    return { kind: "lead", slug: detail[1], slash: Boolean(detail[2]) };
  }
  return null;
}

/** What a dated Case address (/case/<id>@YYYY-MM-DD, /case/<id>/card.svg, or /case/<id>?as_of=) asks for. */
export function caseDatedRoute(pathname) {
  const value = String(pathname || "");
  const card = /^\/case\/([^/]+?)\/card\.svg$/.exec(value);
  if (card) {
    const parsed = parseDatedSegment(card[1]);
    return { kind: "case", id: parsed.id, at: parsed.hasAt ? parsed.at : null, card: true, slash: false };
  }
  const match = /^\/case\/([^/]+?)(\/)?$/.exec(value);
  if (!match) return null;
  const parsed = parseDatedSegment(match[1]);
  return { kind: "case", id: parsed.id, at: parsed.hasAt ? parsed.at : null, slash: Boolean(match[2]) };
}

/** Every lead the list gives for a filter, in publication order, with the last page read. */
function everyLead(document, filter = {}) {
  const leads = [];
  let offset = 0;
  let page = null;
  while (offset !== null) {
    page = listLeads(document, { ...filter, limit: LEADS_LIMITS.maximum, offset });
    leads.push(...page.leads);
    offset = page.next_offset;
  }
  return { leads, page };
}

/** The filters an address names. A value the list does not declare narrows nothing. */
function readFilter(search) {
  const params = new URLSearchParams(search);
  const filter = { mismatch: null, cross: null, all: params.get("show") === "all" };
  for (const name of ["mismatch", "cross"]) {
    const value = String(params.get(name) || "").slice(0, LEADS_LIMITS.filterMaximumLength);
    if (!value) continue;
    try {
      filter[name] = normalizeLeadsListInput({ [name]: value })[name];
    } catch {
      // Not a declared kind: the page shows every lead.
    }
  }
  return filter;
}

/** The address of one view of the feed. Each view is the same page, narrowed. */
export function leadsPageHref({ mismatch = null, cross = null, all = false } = {}) {
  const params = new URLSearchParams();
  if (mismatch) params.set("mismatch", kindSlug(mismatch));
  if (cross) params.set("cross", crossSlug(cross));
  if (all) params.set("show", "all");
  const query = params.toString();
  return query ? `${LEADS_PAGE_PATH}?${query}` : LEADS_PAGE_PATH;
}

/**
 * The address a square links to: the feed narrowed to the leads that read those
 * two kinds, all of them shown, so the square's count is the number of leads
 * the link gives.
 */
export const crossingHref = (kinds) => `${LEADS_PAGE_PATH}?cross=${crossSlug(kinds)}&show=all`;

/**
 * The squares of the grid, row by row: each pair of record kinds once, the
 * diagonal included. A square's count is the one the list gives for that pair.
 * A pair that has leads is a filled square even when the file also plans a
 * further reading of it, because its leads are already read together.
 */
function crossingSquares(page, filter) {
  const pair = (first, second) => [first, second].sort().join("|");
  const counted = new Map(page.crossings.map((crossing) => [pair(...crossing.record_kinds), crossing]));
  const planned = new Map(page.crossings_planned.map((crossing) => [pair(crossing.a, crossing.b), crossing]));
  const selected = filter.cross ? pair(...filter.cross) : null;
  return page.record_kinds.flatMap((rowKind, row) => page.record_kinds.slice(row).map((columnKind, offset) => {
    const key = pair(rowKind, columnKind);
    const filled = counted.get(key);
    const plan = filled ? undefined : planned.get(key);
    // The two kinds are named in the order the lead file gives them.
    const kinds = filled?.record_kinds ?? (plan ? [plan.a, plan.b] : [rowKind, columnKind]);
    return {
      row,
      column: row + offset,
      kinds,
      slug: crossSlug(kinds),
      name: kinds[0] === kinds[1] ? `${kinds[0]} only` : `${kinds[0]} and ${kinds[1]}`,
      count: filled?.leads ?? 0,
      would_show: plan?.would_show ?? null,
      selected: key === selected,
    };
  }));
}

const newestRead = (lead) => lead.what_was_read.map((reading) => reading.read_on).sort().at(-1);

/**
 * Everything the page prints, taken from the list and the shared featured-lead rule.
 * The featured lead is chosen by `summarizeLeadChanges` (hand-set override if active,
 * then most new cases in the last seven days with ties by newest case and slug order,
 * falling back to the lead read most recently).
 */
export function leadsFrontPageView(document, search = "", { changes = null, override = committedFeaturedOverride, asOfDay = null } = {}) {
  const { leads, page } = everyLead(document);
  const filter = readFilter(search);
  const narrowed = filter.mismatch || filter.cross
    ? everyLead(document, { ...(filter.mismatch && { mismatch: filter.mismatch }), ...(filter.cross && { cross: filter.cross }) }).leads
    : leads;
  const matching = new Set(narrowed.map((lead) => lead.slug));
  const limit = filter.all ? matching.size : Math.min(LEADS_FEED_SHOWN, matching.size);
  const changeSummary = summarizeLeadChanges(document, changes, { override, asOfDay });
  const featuredLead = changeSummary.featured
    ? leads.find((lead) => lead.slug === changeSummary.featured.slug) || null
    : (leads.length ? leads.reduce((best, lead) => (newestRead(lead) > newestRead(best) ? lead : best)) : null);
  let seen = 0;
  return {
    generated_at: page.generated_at,
    record_kinds: page.record_kinds,
    filter,
    total: leads.length,
    matching: matching.size,
    shown: limit,
    squares: crossingSquares(page, filter),
    featured: featuredLead,
    featured_meta: changeSummary.featured,
    new_this_week: changeSummary.new_this_week,
    changes_summary: changeSummary,
    chips: page.mismatch_kinds.map((kind) => ({
      kind,
      slug: kindSlug(kind),
      count: leads.filter((lead) => lead.mismatch_kind === kind).length,
      selected: filter.mismatch === kind,
    })),
    leads: leads.map((lead) => {
      const matches = matching.has(lead.slug);
      if (matches) seen += 1;
      return { ...lead, visible: matches && seen <= limit };
    }),
  };
}

const STYLE = `
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.55 var(--font-body)}
.leads{max-width:1180px;margin:auto;padding:0 28px 72px}
.leads h1,.leads h2,.leads h3{font-family:var(--font-display);letter-spacing:-.01em;line-height:1.15;margin:0;overflow-wrap:anywhere}
.leads p{margin:0}
.leads a{color:var(--color-action);text-underline-offset:3px}
.leads a:hover{color:var(--color-action-hover)}
.leads [hidden]{display:none!important}
.leads .sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.leads-hero{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,.85fr);gap:44px;padding:48px 0 8px;align-items:start}
.leads-hero h1{font-size:clamp(2.1rem,5.4vw,3.6rem);letter-spacing:-.025em;line-height:1.05}
.leads-sentence{font-size:1.15rem;line-height:1.5;color:var(--ink-soft);margin-top:16px!important;max-width:34em}
.leads-card{background:var(--card);border:1px solid var(--rule);border-radius:12px}
.leads-featured{padding:20px 22px;border-top:4px solid var(--color-brand)}
.leads-featured h2{font-size:1.4rem;line-height:1.2;margin-top:10px}
.leads-meta{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.leads-kind{font:600 .72rem/1.4 var(--ui);letter-spacing:.04em;color:var(--color-brand);background:var(--cs-action-tint);border:1px solid var(--cs-action-tint-border);border-radius:5px;padding:2px 7px;white-space:nowrap}
.leads-x{color:var(--muted);font-size:.75rem}
.leads-tag{font:600 .72rem/1.4 var(--ui);color:var(--card);background:var(--color-brand);border-radius:5px;padding:2px 7px}
.leads-whole{margin-top:12px}
.leads-bar{height:8px;background:var(--paper-2);border-radius:4px;overflow:hidden}
.leads-bar i{display:block;height:100%;min-width:4px;background:var(--color-action);border-radius:4px}
.leads-whole p{display:flex;justify-content:space-between;gap:12px;font-size:.84rem;line-height:1.45;color:var(--muted);margin-top:5px}
.leads-whole b{color:var(--ink);font-weight:600}
.leads-share{white-space:nowrap}
.leads-read{font-size:.84rem;line-height:1.5;color:var(--muted);overflow-wrap:anywhere}
.leads-read .ui-official-source-link.ui-official-source-link{display:inline;color:var(--muted)}
.leads-featured .leads-read{margin-top:12px}
.leads-featured-cases{list-style:none;margin:12px 0 0;padding:0;display:grid;gap:6px}
.leads-featured-cases li{padding:8px 10px;background:var(--paper);border:1px solid var(--rule);border-radius:8px;font-size:.86rem;line-height:1.4;color:var(--ink-soft)}
.leads-featured-cases a{color:var(--ink);font-weight:500;text-decoration:none}
.leads-featured-cases a:hover{color:var(--color-action);text-decoration:underline}
.leads-featured-case-date{display:inline-block;margin-left:6px;font:500 .78rem/1.3 var(--ui);color:var(--muted)}
.leads-mini-timeline{list-style:none;margin:12px 0 0;padding:10px 12px;background:var(--paper-2);border-radius:8px;display:flex;flex-wrap:wrap;gap:8px 14px;font-size:.8rem;line-height:1.35;color:var(--ink-soft)}
.leads-mini-timeline li{display:inline-flex;align-items:baseline;gap:5px}
.leads-mini-timeline b{color:var(--ink);font-weight:600}
.leads-new-strip{margin-top:20px;padding:14px 18px;background:var(--card);border:1px solid var(--rule);border-radius:12px}
.leads-new-strip-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap}
.leads-new-strip h2{font-size:1.05rem;line-height:1.3}
.leads-new-strip-list{list-style:none;margin:10px 0 0;padding:0;display:flex;flex-wrap:wrap;gap:8px}
.leads-new-strip-list a{display:inline-flex;align-items:center;gap:8px;min-height:36px;padding:5px 12px;background:var(--paper);border:1px solid var(--rule-strong);border-radius:999px;font-size:.875rem;color:var(--ink);text-decoration:none}
.leads-new-strip-list a:hover{border-color:var(--color-action);color:var(--color-action)}
.leads-new-pill{font:600 .75rem/1.3 var(--ui);color:var(--card);background:var(--color-brand);border-radius:999px;padding:1px 7px;white-space:nowrap}
.leads-open{display:inline-block;margin-top:10px;font-weight:600}
.leads-section{padding-top:44px}
.leads-section h2{font-size:1.75rem}
.leads-sub{color:var(--ink-soft);margin-top:8px!important;max-width:45em}
.leads-grid{width:100%;max-width:860px;margin-top:22px;border-collapse:separate;border-spacing:5px;table-layout:fixed}
.leads-grid th{font:600 .72rem/1.2 var(--ui);color:var(--muted);padding:0 0 4px;vertical-align:bottom;overflow-wrap:anywhere}
.leads-grid th[scope=row]{width:150px;font-size:.84rem;color:var(--ink-soft);text-align:right;padding:0 8px 0 0;vertical-align:middle}
.leads-grid td{position:relative;padding:0;height:58px}
.leads-grid td[data-crossing]:not([data-crossing-count],[data-crossing-planned]){border:1px dashed var(--rule);border-radius:8px}
.leads a.leads-square{display:flex;flex-direction:column;align-items:center;justify-content:center;box-sizing:border-box;height:100%;border:1px solid transparent;border-radius:8px;font:600 1.3rem/1 var(--font-display);color:var(--color-brand);text-decoration:none}
.leads-square-unit{font:500 .72rem/1.2 var(--ui);margin-top:3px}
.leads-square-1,.leads-legend .leads-square-1{background:color-mix(in srgb,var(--color-action) 9%,var(--card))}
.leads-square-2,.leads-legend .leads-square-2{background:color-mix(in srgb,var(--color-action) 20%,var(--card))}
.leads-square-3,.leads-legend .leads-square-3{background:color-mix(in srgb,var(--color-action) 34%,var(--card))}
.leads a.leads-square:hover{border-color:var(--color-action);color:var(--color-brand)}
.leads a.leads-square[aria-current],.leads a.leads-crossing[aria-current]{outline:3px solid var(--color-action);outline-offset:1px}
.leads-plan,.leads-legend .leads-plan{background:repeating-linear-gradient(135deg,var(--card),var(--card) 5px,var(--paper-2) 5px,var(--paper-2) 10px);border:1px dashed var(--rule-strong)}
button.leads-plan{display:block;box-sizing:border-box;width:100%;height:100%;border-radius:8px;padding:2px 3px;font:500 .72rem/1.15 var(--ui);color:var(--ink-soft);cursor:pointer}
button.leads-plan:hover{border-color:var(--color-action)}
.leads-plan-tip{display:none;position:absolute;z-index:2;top:100%;left:0;width:240px;box-sizing:border-box;padding:10px 12px;background:var(--card);border:1px solid var(--rule-strong);border-radius:8px;box-shadow:0 6px 18px color-mix(in srgb,var(--ink) 16%,transparent);font:.84rem/1.45 var(--font-body);color:var(--ink);text-align:left}
.leads-plan-tip-end{left:auto;right:0}
.leads-grid td:hover>.leads-plan-tip,.leads-plan:focus+.leads-plan-tip{display:block}
.leads-grid td[data-closed]>.leads-plan-tip{display:none}
.leads-legend{display:flex;gap:6px 16px;flex-wrap:wrap;list-style:none;margin:12px 0 0;padding:0;font-size:.8rem;color:var(--muted)}
.leads-legend i{display:inline-block;box-sizing:border-box;width:16px;height:12px;border-radius:3px;vertical-align:-1px;margin-right:6px}
.leads-crossings{display:none;list-style:none;margin:18px 0 0;padding:0}
.leads-crossings li{border-top:1px solid var(--rule);min-width:0}
.leads a.leads-crossing{display:flex;justify-content:space-between;align-items:center;gap:12px;min-height:44px;padding:8px 6px;text-decoration:none;color:var(--ink)}
.leads-crossing-name{min-width:0;overflow-wrap:anywhere;font-weight:600}
.leads-crossing-count{flex:none;border-radius:999px;padding:3px 10px;font:600 .84rem/1.3 var(--ui);color:var(--color-brand)}
.leads-crossing-plan{padding:10px 6px;color:var(--ink-soft);font-size:.9rem;overflow-wrap:anywhere}
.leads-crossing-plan b{display:block;color:var(--ink);font-size:1rem}
.leads-crossing-state{display:inline-block;margin:4px 0;border-radius:5px;padding:1px 7px;font:500 .72rem/1.5 var(--ui)}
.leads-crossing-would{display:block}
.leads-filter{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:20px}
.leads-filter-label{font:700 .72rem/1.4 var(--ui);letter-spacing:.1em;text-transform:uppercase;color:var(--muted);margin-right:4px}
.leads-chips{display:flex;gap:8px;flex-wrap:wrap;list-style:none;margin:0;padding:0}
.leads a.leads-chip{display:inline-flex;align-items:center;gap:7px;min-height:36px;box-sizing:border-box;border:1px solid var(--rule-strong);background:var(--card);border-radius:999px;padding:5px 13px;font:500 .875rem/1.3 var(--ui);color:var(--ink-soft);text-decoration:none}
.leads a.leads-chip:hover{border-color:var(--color-action);color:var(--color-action)}
.leads a.leads-chip[aria-current]{background:var(--color-brand);border-color:var(--color-brand);color:var(--card)}
.leads-chip:focus-visible,.leads-square:focus-visible,.leads-crossing:focus-visible,.leads-plan:focus-visible,.leads-more:focus-visible,.leads-lookup button:focus-visible{outline:2px solid var(--color-action);outline-offset:3px}
.leads-status{font-size:.875rem;color:var(--muted);margin-top:12px!important}
.leads-feed{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;list-style:none;margin:16px 0 0;padding:0}
.leads-row{padding:18px 20px 16px;display:flex;flex-direction:column;gap:10px}
.leads-row:focus,#leads-title:focus{outline:2px solid var(--color-action);outline-offset:3px}
.leads-row h3{font-size:1.15rem;line-height:1.25}
.leads-row .leads-whole{margin-top:0}
.leads-labels,.leads-usual{font-size:.875rem;color:var(--ink-soft)}
.leads-labels b,.leads-usual b{color:var(--ink);font-weight:600}
.leads-row .leads-read{margin-top:auto;padding-top:4px}
.leads a.leads-more{display:flex;justify-content:center;align-items:center;min-height:44px;box-sizing:border-box;margin-top:16px;border:1.5px solid var(--color-action);border-radius:8px;background:var(--card);font-weight:600;text-decoration:none}
.leads a.leads-more:hover{background:var(--cs-action-tint)}
.leads-lookup{display:flex;gap:8px;flex-wrap:wrap;max-width:640px;margin-top:14px}
.leads-lookup-label{display:block;font:600 1.4rem/1.2 var(--font-display);color:var(--ink)}
.leads-lookup input{flex:1 1 240px;min-width:0;min-height:46px;box-sizing:border-box;padding:10px 14px;font:inherit;color:var(--ink);background:var(--card);border:1.5px solid var(--rule-strong);border-radius:8px}
.leads-lookup input:focus{outline:3px solid var(--cs-action-tint-border);border-color:var(--color-action)}
.leads-lookup button{min-height:46px;padding:10px 20px;font:600 1rem/1.3 var(--ui);color:var(--card);background:var(--color-action);border:0;border-radius:8px;cursor:pointer}
.leads-lookup button:hover{background:var(--color-action-hover)}
.leads-closing{margin-top:36px!important;padding-top:20px;border-top:1px solid var(--rule);color:var(--ink-soft);max-width:45em}
.leads .node-footer{margin-top:48px}
${METHOD_CARDS_FRONT_STYLE}
${LEADS_AUDIT_SECTIONS_STYLE}
@media(max-width:900px){
.leads{padding:0 18px 56px}
.leads-hero{grid-template-columns:1fr;gap:18px;padding-top:22px}
.leads-sentence{font-size:1.05rem;margin-top:10px!important}
.leads-featured{padding:16px 18px}
.leads-featured h2{font-size:1.25rem}
.leads-feed{grid-template-columns:1fr}
.leads-section{padding-top:36px}
.leads-section h2{font-size:1.45rem}
.leads a.leads-chip{min-height:44px}
.leads-grid th[scope=row]{width:104px;font-size:.75rem}
.leads-grid{border-spacing:3px}
}
@media(max-width:699.98px){
.leads-grid,.leads-legend{display:none}
.leads-crossings{display:block}
}
`;

// The same view the server draws, redrawn in place when a filter is chosen.
const SCRIPT = `(() => {
  document.querySelectorAll("[data-leads-plan]").forEach((button) => {
    const square = button.parentNode;
    button.addEventListener("click", () => { square.removeAttribute("data-closed"); button.focus(); });
    button.addEventListener("keydown", (event) => { if (event.key === "Escape") square.setAttribute("data-closed", ""); });
    button.addEventListener("blur", () => square.removeAttribute("data-closed"));
  });
  const feed = document.querySelector("[data-leads-feed]");
  if (!feed || !window.history || !history.pushState) return;
  const cap = Number(feed.dataset.leadsShown);
  const kinds = JSON.parse(feed.dataset.leadsKinds);
  const rows = Array.from(feed.querySelectorAll("[data-lead]"));
  const chips = Array.from(document.querySelectorAll("[data-leads-chip]"));
  const squares = Array.from(document.querySelectorAll("[data-leads-cross]"));
  const title = document.getElementById("leads-title");
  const more = document.querySelector("[data-leads-more]");
  const status = document.querySelector("[data-leads-status]");
  const clear = document.querySelector("[data-leads-clear]");
  const none = document.querySelector("[data-leads-none]");
  const key = (value) => String(value || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const pair = (value) => value.split(",").sort().join(",");
  const address = (state) => {
    const params = new URLSearchParams();
    if (state.mismatch) params.set("mismatch", state.mismatch);
    if (state.cross) params.set("cross", state.cross);
    if (state.all) params.set("show", "all");
    const query = params.toString();
    return query ? "/leads/?" + query : "/leads/";
  };
  const read = () => {
    const params = new URLSearchParams(location.search);
    const mismatch = key(params.get("mismatch"));
    const cross = String(params.get("cross") || "").split(",").map(key);
    return {
      mismatch: chips.some((chip) => chip.dataset.leadsChip === mismatch) ? mismatch : "",
      cross: cross.length === 2 && cross.every((kind) => kinds[kind]) ? cross.join(",") : "",
      all: params.get("show") === "all",
    };
  };
  const draw = () => {
    const state = read();
    const matching = rows.filter((row) => (!state.mismatch || row.dataset.mismatch === state.mismatch)
      && (!state.cross || pair(row.dataset.cross) === pair(state.cross)));
    const limit = state.all ? matching.length : Math.min(cap, matching.length);
    squares.forEach((square) => {
      if (state.cross && pair(square.dataset.leadsCross) === pair(state.cross)) square.setAttribute("aria-current", "true"); else square.removeAttribute("aria-current");
    });
    rows.forEach((row) => { const at = matching.indexOf(row); row.hidden = at < 0 || at >= limit; });
    let words = limit + " of " + rows.length + " leads";
    chips.forEach((chip) => {
      const on = chip.dataset.leadsChip === state.mismatch;
      if (on) { chip.setAttribute("aria-current", "true"); words += " \\u00b7 " + chip.dataset.leadsLabel; } else chip.removeAttribute("aria-current");
      chip.setAttribute("href", address({ mismatch: on ? "" : chip.dataset.leadsChip, cross: state.cross }) + "#leads");
    });
    if (state.cross) words += " \\u00b7 " + state.cross.split(",").map((kind) => kinds[kind]).join(" \\u00d7 ");
    status.textContent = "Showing " + words;
    more.hidden = limit >= matching.length;
    more.setAttribute("href", address({ mismatch: state.mismatch, cross: state.cross, all: true }) + "#leads");
    more.textContent = "Show all " + matching.length + " leads";
    clear.hidden = !(state.mismatch || state.cross);
    none.hidden = matching.length > 0;
    return { matching, limit };
  };
  const go = (event) => {
    if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const before = rows.filter((row) => !row.hidden).length;
    history.pushState(null, "", event.currentTarget.getAttribute("href").split("#")[0]);
    const { matching, limit } = draw();
    if (event.currentTarget === more && limit > before) { matching[before].tabIndex = -1; matching[before].focus(); }
    if (squares.includes(event.currentTarget)) { title.tabIndex = -1; title.focus(); }
  };
  chips.concat(squares, more, clear).forEach((link) => link.addEventListener("click", go));
  window.addEventListener("popstate", draw);
})();`;

function kindsHtml([first, second]) {
  return `<span class="leads-kind">${esc(first)}</span><span class="leads-x" aria-hidden="true">×</span><span class="sr-only"> read with </span><span class="leads-kind">${esc(second)}</span>`;
}

/** The share a count is of its whole, in words that never round a part up to all of it. */
export function leadShare(count, outOf) {
  if (!(outOf > 0)) return "";
  const percent = (100 * count) / outOf;
  if (percent > 0 && percent < 1) return "under 1%";
  if (percent > 99 && percent < 100) return "over 99%";
  return `${Math.round(percent)}%`;
}

function wholeHtml(lead) {
  const share = leadShare(lead.count, lead.out_of);
  const width = lead.out_of > 0 ? Math.min(100, Math.max(0, (100 * lead.count) / lead.out_of)).toFixed(2) : "0";
  return `<div class="leads-whole"><div class="leads-bar" aria-hidden="true"><i style="width:${width}%"></i></div><p><span><b data-lead-count="${esc(lead.count)}">${esc(number(lead.count))}</b> of <b data-lead-out-of="${esc(lead.out_of)}">${esc(number(lead.out_of))}</b> ${esc(lead.out_of_label)}</span>${share ? `<span class="leads-share" data-lead-share>${esc(share)}</span>` : ""}</p></div>`;
}

function readHtml(lead) {
  const sources = [...new Map(lead.what_was_read.map((reading) => [reading.url, reading])).values()]
    .map((reading) => officialSourceLink({ href: reading.url, label: reading.source, escape: esc, newTabLabel: "(opens in new tab)" }));
  const days = [...new Set(lead.what_was_read.map((reading) => reading.read_on))].sort();
  const when = days.length > 1 ? `${day(days[0])} to ${day(days.at(-1))}` : day(days[0]);
  const named = sources.length > 1 ? `${sources.slice(0, -1).join(", ")} and ${sources.at(-1)}` : sources[0];
  return `<p class="leads-read" data-lead-read="${esc(days.join(" "))}">${esc(lead.mismatch_kind)} · Read ${when} from ${named}</p>`;
}

const leadHref = (lead) => `/leads/${lead.slug}`;

function labelsHtml(lead) {
  if (!lead.labels) return "";
  const counted = LEAD_MATCH_STATUSES.filter((status) => lead.labels[status] > 0)
    .map((status) => `<span data-lead-label="${status}" data-lead-label-count="${esc(lead.labels[status])}"><b>${esc(number(lead.labels[status]))}</b> ${LABEL_WORDS[status]}</span>`);
  return counted.length ? `<p class="leads-labels">Name matches: ${counted.join(" · ")}</p>` : "";
}

function rowHtml(lead) {
  const href = leadHref(lead);
  const title = `<a href="${esc(href)}">${esc(lead.title)}</a>`;
  return `<li class="leads-card leads-row" data-lead="${esc(lead.slug)}" data-mismatch="${esc(kindSlug(lead.mismatch_kind))}" data-cross="${esc(crossSlug(lead.record_kinds))}"${lead.visible ? "" : " hidden"}>
<p class="leads-meta">${kindsHtml(lead.record_kinds)}</p>
<h3>${title}</h3>
${wholeHtml(lead)}
${labelsHtml(lead)}
<p class="leads-usual"><b>Usually:</b> ${esc(lead.ordinary_explanations[0])}</p>
${readHtml(lead)}
</li>`;
}

function featuredHtml(lead, meta = null) {
  if (!lead) return "";
  const href = leadHref(lead);
  const newCount = Number(meta?.new_count || 0);
  const reason = meta?.reason || "most_recently_read";
  const badge = newCount > 0
    ? `${number(newCount)} new this week`
    : (meta?.override_active ? "Featured" : "Newest read");
  const cases = Array.isArray(meta?.new_cases) ? meta.new_cases.slice(0, 3) : [];
  const casesHtml = cases.length
    ? `\n<ul class="leads-featured-cases" data-featured-new-cases>${cases.map((item) => `<li><a href="/case/${esc(item.id)}">${esc(item.statement)}</a>${item.date ? `<span class="leads-featured-case-date">${day(item.date)}</span>` : ""}</li>`).join("")}</ul>`
    : "";
  const timeline = Array.isArray(meta?.timeline) && meta.timeline.length >= 2 ? meta.timeline : null;
  const timelineHtml = timeline
    ? `\n<ol class="leads-mini-timeline" aria-label="Newest case timeline" data-featured-timeline>${timeline.map((step) => `<li><b>${esc(step.label)}</b> ${day(step.date)}</li>`).join("")}</ol>`
    : "";
  return `<article class="leads-card leads-featured" aria-labelledby="leads-featured-title" data-lead-featured-reason="${esc(reason)}" data-lead-featured="${esc(lead.slug)}">
<p class="leads-meta"><span class="leads-tag" data-featured-badge>${esc(badge)}</span> ${kindsHtml(lead.record_kinds)}</p>
<h2 id="leads-featured-title">${esc(lead.title)}</h2>
${wholeHtml(lead)}${casesHtml}${timelineHtml}
${readHtml(lead)}
<a class="leads-open" href="${esc(href)}">Open this lead <span aria-hidden="true">→</span></a>
</article>`;
}

function newThisWeekStripHtml(items) {
  if (!Array.isArray(items) || !items.length) return "";
  const list = items.map((item) => `<li><a href="${esc(leadHref(item))}" data-new-week-slug="${esc(item.slug)}" data-new-week-count="${esc(item.new_count)}"><span>${esc(item.title)}</span> <span class="leads-new-pill">${esc(number(item.new_count))} new</span></a></li>`).join("\n");
  return `<section class="leads-new-strip" aria-labelledby="leads-new-week-title" data-leads-new-week>
<div class="leads-new-strip-head"><h2 id="leads-new-week-title">New this week</h2></div>
<ul class="leads-new-strip-list">
${list}
</ul>
</section>`;
}

const leadWord = (count) => (count === 1 ? "lead" : "leads");

function squareHtml(square) {
  const at = `data-crossing="${esc(square.slug)}"`;
  if (square.count) {
    return `<td ${at} data-crossing-count="${square.count}"><a class="leads-square leads-square-${Math.min(square.count, 3)}" href="${esc(crossingHref(square.kinds))}#leads" data-leads-cross="${esc(square.slug)}"${square.selected ? ' aria-current="true"' : ""}><span class="sr-only">${esc(square.name)}, </span><b>${esc(number(square.count))}</b> <span class="leads-square-unit">${leadWord(square.count)}</span></a></td>`;
  }
  if (square.would_show) {
    const tip = `leads-plan-${kindSlug(square.slug)}`;
    return `<td ${at} data-crossing-planned><button type="button" class="leads-plan" data-leads-plan aria-describedby="${tip}"><span class="sr-only">${esc(square.name)}: </span>${esc(CROSSING_PLANNED_WORDS)}</button><span class="leads-plan-tip${square.column > 3 ? " leads-plan-tip-end" : ""}" role="tooltip" id="${tip}">${esc(square.would_show)}</span></td>`;
  }
  return `<td ${at}></td>`;
}

/** The grid as a table at full width, and under 700 pixels the same squares as a list. */
function crossingsHtml(view) {
  const kinds = view.record_kinds;
  const rows = kinds.map((kind, row) => `<tr><th scope="row">${esc(kind)}</th>${"<td></td>".repeat(row)}${view.squares.filter((square) => square.row === row).map(squareHtml).join("")}</tr>`).join("\n");
  // The list: filled crossings with the most leads first, then the planned ones. Equal counts keep the grid's order.
  const filled = view.squares.filter((square) => square.count).sort((a, b) => b.count - a.count);
  const planned = view.squares.filter((square) => !square.count && square.would_show);
  const items = [
    ...filled.map((square) => `<li><a class="leads-crossing" href="${esc(crossingHref(square.kinds))}#leads" data-leads-cross="${esc(square.slug)}" data-crossing-count="${square.count}"${square.selected ? ' aria-current="true"' : ""} aria-label="${esc(square.name)}, ${esc(number(square.count))} ${leadWord(square.count)}"><span class="leads-crossing-name">${esc(square.name)}</span> <span class="leads-crossing-count leads-square-${Math.min(square.count, 3)}">${esc(number(square.count))} ${leadWord(square.count)}</span></a></li>`),
    ...planned.map((square) => `<li class="leads-crossing-plan" data-crossing-planned="${esc(square.slug)}"><b>${esc(square.name)}</b><span class="leads-crossing-state leads-plan">${esc(CROSSING_PLANNED_WORDS)}</span><span class="leads-crossing-would">${esc(square.would_show)}</span></li>`),
  ].join("\n");
  return `<section class="leads-section" id="crossings" aria-labelledby="crossings-title">
<h2 id="crossings-title">${esc(CROSSINGS_HEADLINE)}</h2>
<p class="leads-sub">${esc(CROSSINGS_SENTENCE)}</p>
<table class="leads-grid" aria-labelledby="crossings-title" data-leads-grid>
<thead><tr><td></td>${kinds.map((kind) => `<th scope="col">${esc(kind)}</th>`).join("")}</tr></thead>
<tbody>
${rows}
</tbody>
</table>
<ul class="leads-legend" aria-label="What the squares mean">
<li><i class="leads-square-1"></i>1 lead</li><li><i class="leads-square-2"></i>2 leads</li><li><i class="leads-square-3"></i>3 or more</li><li><i class="leads-plan"></i>${esc(CROSSING_PLANNED_WORDS)}</li>
</ul>
<ol class="leads-crossings" aria-labelledby="crossings-title" data-leads-crossings>
${items}
</ol>
</section>`;
}

function statusWords(view) {
  const { filter } = view;
  return `Showing ${view.shown} of ${view.total} leads${filter.mismatch ? ` · ${filter.mismatch}` : ""}${filter.cross ? ` · ${filter.cross.join(" × ")}` : ""}`;
}

/** The page for one address, from the published lead file and optional data-plane read models. */
export function renderLeadsFrontPage(document, {
  search = "",
  inputSha256 = "",
  changes = null,
  override = committedFeaturedOverride,
  asOfDay = null,
  checkedAndClean = null,
  officialClaimAudits = null,
} = {}) {
  const view = leadsFrontPageView(document, search, { changes, override, asOfDay });
  const { filter } = view;
  const narrowed = Boolean(filter.mismatch || filter.cross);
  const chips = view.chips.map((chip) => `<li><a class="leads-chip" href="${esc(leadsPageHref({ mismatch: chip.selected ? null : chip.kind, cross: filter.cross }))}#leads"${chip.selected ? ' aria-current="true"' : ""} data-leads-chip="${esc(chip.slug)}" data-leads-label="${esc(chip.kind)}">${esc(chip.kind)} <span data-leads-chip-count="${chip.count}">${esc(number(chip.count))}</span></a></li>`).join("\n");
  const kinds = Object.fromEntries(view.record_kinds.map((kind) => [kindSlug(kind), kind]));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Leads: ${esc(HEADLINE.toLowerCase())} · CityScroll</title>
<meta name="description" content="${esc(DESCRIPTION)}">
<link rel="canonical" href="${LEADS_PAGE_URL}">
<link rel="alternate" type="application/atom+xml" title="CityScroll Leads — New cases" href="/leads/feed.xml">
<link rel="icon" href="/assets/brand/favicon.svg" type="image/svg+xml">
${renderCivicDocumentAssets("/")}
<style>${STYLE}</style>${inputSha256 ? `\n<meta name="input-sha256" content="${esc(inputSha256)}">` : ""}
<meta name="leads-published" content="${esc(view.generated_at)}">
<meta property="og:type" content="website"><meta property="og:site_name" content="CityScroll">
<meta property="og:title" content="${esc(HEADLINE)}">
<meta property="og:description" content="${esc(DESCRIPTION)}">
<meta property="og:url" content="${LEADS_PAGE_URL}">
<meta property="og:image" content="https://cityscroll.org/assets/brand/cityscroll-social-card.png">
</head>
<body><a class="skip" href="#main">Skip to content</a>
${renderCivicDocumentMast({ current: "leads" })}
<div class="leads">
<main id="main" tabindex="-1" data-leads-total="${view.total}">
<div class="leads-hero">
<div>
<h1>${esc(HEADLINE)}</h1>
<p class="leads-sentence">${esc(SENTENCE)}</p>
</div>
${featuredHtml(view.featured, view.featured_meta)}
</div>
${newThisWeekStripHtml(view.new_this_week)}
${crossingsHtml(view)}
<section class="leads-section" id="leads" aria-labelledby="leads-title">
<h2 id="leads-title">Leads</h2>
<p class="leads-sub">Counted from published records. A count is where to start reading. The records behind it settle what happened.</p>
<nav class="leads-filter" aria-label="Kind of mismatch">
<span class="leads-filter-label" aria-hidden="true">Kind of mismatch</span>
<ul class="leads-chips">
${chips}
</ul>
</nav>
<p class="leads-status"><span data-leads-status aria-live="polite">${esc(statusWords(view))}</span> <a href="${LEADS_PAGE_PATH}#leads" data-leads-clear${narrowed ? "" : " hidden"}>Clear the filter</a></p>
<ul class="leads-feed" data-leads-feed data-leads-shown="${LEADS_FEED_SHOWN}" data-leads-kinds="${esc(JSON.stringify(kinds))}">
${view.leads.map(rowHtml).join("\n")}
</ul>
<p class="leads-status" data-leads-none${view.matching ? " hidden" : ""}>No lead reads these records this way yet.</p>
<a class="leads-more" href="${esc(leadsPageHref({ ...filter, all: true }))}#leads" data-leads-more${view.shown < view.matching ? "" : " hidden"}>Show all ${view.matching} leads</a>
</section>
<section class="leads-section" aria-label="Look up a record">
<form class="leads-lookup-form" action="/search/" method="get" role="search">
<label class="leads-lookup-label" for="leads-lookup">${esc(LOOK_UP_LABEL)}</label>
<div class="leads-lookup"><input id="leads-lookup" name="q" type="search" maxlength="240" autocomplete="off"><button type="submit">Look it up</button></div>
</form>
</section>
${(() => { try { return renderMethodCardsSection(document, committedMethodCards); } catch { return ""; } })()}
${renderCheckedAndCleanSection(checkedAndClean)}
${renderOfficialClaimAuditsSection(officialClaimAudits)}
<p class="leads-closing" id="reading-the-labels">Every lead is counted from records an agency publishes, and a name match keeps its label. <a href="${LEADS_METHOD_HREF}">How leads are made</a>.</p>
</main>
${renderNodeFooter({ developerLinks: '<a href="/api.html">API and feeds</a>' })}
</div>
<script>${SCRIPT}</script>
</body></html>
`;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Answers a Leads address. `read` gives the published lead file; `readChanges` optionally reads data-plane lead read models. */
export async function handleLeadsFrontPage(request, route, { read, readChanges = null, override = committedFeaturedOverride } = {}) {
  const url = new URL(request.url);
  if (!route.slash) {
    url.pathname = LEADS_PAGE_PATH;
    return Response.redirect(url.toString(), 301);
  }
  const readOptional = async (path) => {
    if (typeof readChanges !== "function") return null;
    try {
      const answer = await readChanges(path);
      return answer?.ok ? JSON.parse(await answer.text()) : null;
    } catch {
      return null;
    }
  };
  let html = null;
  try {
    const [answer, changes, checkedAndClean, officialClaimAudits] = await Promise.all([
      read(LEADS_PAGE_DATA_PATH),
      readOptional(`/${LEAD_CHANGES_PATH}`),
      readOptional(CHECKED_AND_CLEAN_PATH),
      readOptional(OFFICIAL_CLAIM_AUDITS_PATH),
    ]);
    if (answer?.ok) {
      const text = await answer.text();
      html = renderLeadsFrontPage(JSON.parse(text), {
        search: url.search,
        inputSha256: await sha256Hex(text),
        changes,
        override,
        checkedAndClean,
        officialClaimAudits,
      });
    }
  } catch {
    html = null;
  }
  if (html === null) {
    return new Response("This page could not be read. Please try again.", {
      status: 503, headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60", "Cache-Control": "no-store" },
    });
  }
  return new Response(request.method === "HEAD" ? null : html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" },
  });
}

/** Answers /leads/feed.xml (all leads) and /leads/<slug>/feed.xml (one lead) as Atom XML. */
export async function handleLeadsFeed(request, route, { read, readChanges = null, notFound }) {
  try {
    const [answer, changesAnswer] = await Promise.all([
      read(LEADS_PAGE_DATA_PATH),
      typeof readChanges === "function" ? Promise.resolve(readChanges(`/${LEAD_CHANGES_PATH}`)).catch(() => null) : Promise.resolve(null),
    ]);
    if (!answer?.ok) {
      return new Response("This feed could not be read. Please try again.", {
        status: 503,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60", "Cache-Control": "no-store" },
      });
    }
    const leadsDoc = JSON.parse(await answer.text());
    let changesDoc = null;
    if (changesAnswer?.ok) {
      try {
        changesDoc = JSON.parse(await changesAnswer.text());
      } catch {
        changesDoc = null;
      }
    }
    const xml = renderLeadAtomFeed({ leadsDocument: leadsDoc, changesDocument: changesDoc, slug: route.slug || null });
    if (xml === null) return notFound();
    return new Response(request.method === "HEAD" ? null : xml, {
      status: 200,
      headers: {
        "Content-Type": LEAD_FEED_CONTENT_TYPE,
        "Cache-Control": "public, max-age=300",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return new Response("This feed could not be read. Please try again.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60", "Cache-Control": "no-store" },
    });
  }
}
