/**
 * Compare the two public sources behind a documented relation, in place.
 *
 * A Browse payload may carry relation rows and, for each row, a verified
 * evidence record with one dated citation for each end. For the record a
 * reader selected, this module renders every such relation: the other record,
 * what the sources document, when it took effect and when it became known, and
 * a native disclosure with the two excerpts and a link to each original.
 *
 * The payload was checked against contracts/relation_evidence.v1.json when it
 * was built (tools/build_relations_reads.mjs). Nothing is checked, matched or
 * inferred again here, so a browser can load this file on its own. A payload
 * without verified evidence renders nothing.
 *
 * The research reader marks two evidence records for the same two ends as a
 * conflict, because it compares their values and the values here are names of
 * records. Two such records are two relations, so that mark is not shown.
 *
 * What is shown is what two sources print. It does not establish that a
 * request was met, that anyone may bid, or that one record led to another.
 */

const ATTACHMENT_SCHEMA = "cityscroll.research_read_attachment.v1";
const EVIDENCE_SCHEMA = "cityscroll.relation_evidence_attachment.v1";
/** Relations listed for one record. The rest are counted. */
export const MAX_LISTED_RELATIONS = 24;

/** The record kind an endpoint id belongs to when the id does not name one. */
const RECORD_KINDS = Object.freeze({
  ri_response: Object.freeze({ out: "request", in: "answer" }),
  ri_purchase: Object.freeze({ out: "purchase", in: "purchase" }),
  ri_clause: Object.freeze({ out: "clause", in: "clause" }),
});

/** What the excerpt of each end is called: the earlier end, then the later one. */
const SIDE_KEYS = Object.freeze({
  ri_response: Object.freeze({ earlier: "relation_side_request", later: "relation_side_answer" }),
  ri_purchase: Object.freeze({ earlier: "relation_side_solicitation", later: "relation_side_award" }),
  ri_clause: Object.freeze({ earlier: "relation_side_earlier_words", later: "relation_side_replacing_words" }),
});

const KINDS = Object.freeze([
  "answers_part", "answers_scope", "documented_predecessor", "documented_split", "documented_bundle", "supersedes_clause",
]);

/**
 * The English for every string here. site/i18n.js holds the same text and each
 * translation, and swaps them in by key when the page language changes.
 */
export const RELATION_STRINGS = Object.freeze({
  relation_heading: "Compare the sources",
  relation_entrance: "Compare the sources for",
  relation_answers_part_later: "Answer printed against part of this request",
  relation_answers_part_earlier: "Request this answer was printed against, in part",
  relation_answers_scope_later: "Answer printed against this request",
  relation_answers_scope_earlier: "Request this answer was printed against",
  relation_documented_predecessor_later: "Award under the same procurement number",
  relation_documented_predecessor_earlier: "Earlier solicitation under the same procurement number",
  relation_documented_split_later: "One of several awards under this solicitation’s number",
  relation_documented_split_earlier: "Solicitation with several awards under its number",
  relation_documented_bundle_later: "Award that names this and other solicitations",
  relation_documented_bundle_earlier: "One of the solicitations this award names",
  relation_supersedes_clause_later: "Replaced by an addendum",
  relation_supersedes_clause_earlier: "Earlier wording this addendum replaced",
  relation_effective: "Took effect",
  relation_ended: "Ended",
  relation_known: "Known since",
  relation_compare: "Read both excerpts",
  relation_side_request: "Request",
  relation_side_answer: "Answer",
  relation_side_solicitation: "Solicitation",
  relation_side_award: "Award",
  relation_side_earlier_words: "Earlier words",
  relation_side_replacing_words: "Replacing words",
  relation_published: "Published",
  relation_page: "Page",
  relation_row: "Row",
  relation_open_source: "Open the original source",
  relation_open_record: "See this from the other record",
  relation_partial: "This is one part of what the sources say.",
  relation_unlisted: "More relations not listed here:",
  relation_failed: "That record did not load. Its original source is still linked here.",
  relation_retry: "Try again",
  relation_return: "Back to where you started",
});

/** Loaded with the section, so a page without relations carries none of it. */
const STYLE = `<style>
.relations-inspection{display:grid;min-width:0;gap:var(--space-4,1rem);padding:var(--space-4,1rem);border:1px solid var(--color-border-strong,#7a828f);border-radius:8px;background:var(--color-surface,#fff);color:var(--color-text,#12181f);font:1rem/1.5 var(--font-interface,system-ui,sans-serif);overflow-wrap:anywhere}
.relations-inspection h2,.relations-inspection h3,.relations-inspection p,.relations-inspection figure,.relations-inspection blockquote,.relations-inspection dl,.relations-inspection dd{margin:0}
.relations-inspection h2#relations-inspection-heading{padding:0;border:0;color:inherit;font:700 1.25rem/1.3 var(--font-interface,system-ui,sans-serif);letter-spacing:0;text-transform:none}
.relations-inspection h3{font-size:1rem;line-height:1.4}
.relations-inspection article{display:grid;min-width:0;gap:var(--space-2,.5rem);padding-top:var(--space-3,.75rem);border-top:1px solid var(--color-border,#d5d9df)}
.relations-inspection-kind{font-weight:700}
.relations-inspection dl{display:flex;flex-wrap:wrap;gap:0 var(--space-4,1rem)}
.relations-inspection dl div{display:flex;flex-wrap:wrap;gap:0 .4em}
.relations-inspection dt{color:var(--color-text-soft,#3e4652)}
.relations-inspection a,.relations-inspection button,.relations-inspection summary{min-width:44px;min-height:44px;color:var(--color-action,#1b3a8f);font:inherit;font-weight:700}
.relations-inspection a{display:inline-flex;align-items:center;text-decoration:underline;text-underline-offset:3px}
.relations-inspection button{padding:.5rem .9rem;border:1px solid currentcolor;border-radius:7px;background:transparent;cursor:pointer}
.relations-inspection summary{box-sizing:border-box;padding:.6rem 0;cursor:pointer}
.relations-inspection :is(a,button,summary):focus-visible{outline:3px solid var(--color-focus,var(--color-action,#1b3a8f));outline-offset:2px;scroll-margin-block:6rem}
.relations-inspection-pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--space-3,.75rem)}
.relations-inspection figure{display:grid;align-content:start;min-width:0;gap:var(--space-2,.5rem);padding:var(--space-3,.75rem);border-inline-start:3px solid var(--color-border-strong,#7a828f);background:var(--color-surface-muted,#f3f4f7)}
.relations-inspection figcaption{font-weight:700}
.relations-inspection blockquote{white-space:normal}
@media(max-width:680px){.relations-inspection-pair{grid-template-columns:minmax(0,1fr)}}
</style>`;

function esc(value) {
  return String(value ?? "").replace(/[<>&"']/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

/** One string as an element the language runtime can translate by itself. */
const say = (key, tag = "span") => `<${tag} data-i18n="${key}">${esc(RELATION_STRINGS[key])}</${tag}>`;
/** Publisher text keeps its own language and direction on a translated page. */
const printed = (value) => `<bdi lang="en">${esc(value)}</bdi>`;
const fact = (key, value) => `<div>${say(key, "dt")}<dd>${value}</dd></div>`;
const day = (value) => `<time datetime="${esc(value)}">${esc(value)}</time>`;
const otherEnd = (direction) => (direction === "out" ? "in" : "out");

/** The `kind:id` form the connection query uses. An id already in that form is kept. */
export function relationRecordRef(family, direction, id) {
  return /^[a-z][a-z-]{1,31}:\S+$/.test(id) ? id : `${RECORD_KINDS[family]?.[direction]}:${id}`;
}

/** Evidence for a row, or null when this page cannot show both of its ends. */
function evidenceFor(evidence, row) {
  const record = Object.hasOwn(evidence.records, row.value) ? evidence.records[row.value] : null;
  return record?.citations?.length === 2 && KINDS.includes(record.kind) && RECORD_KINDS[record.family] ? record : null;
}

/** One row with its evidence. A row names only its other end; the evidence names both. */
function relationFrom(evidence, row) {
  const record = evidenceFor(evidence, row);
  if (!record) return null;
  const direction = row.counterpart_id === record.in_id ? "out" : "in";
  const id = direction === "out" ? record.out_id : record.in_id;
  return {
    direction,
    ref: relationRecordRef(record.family, direction, id),
    other_ref: relationRecordRef(record.family, otherEnd(direction), row.counterpart_id),
    other_id: row.counterpart_id,
    id,
    effective_from: row.effective_from,
    effective_to: row.effective_to,
    known_from: row.known_from,
    record,
  };
}

/** Every relation in a payload's research extension that carries its evidence. */
export function relationsIn(research) {
  const evidence = research?.evidence;
  if (research?.schema !== ATTACHMENT_SCHEMA || research.status !== "ok") return [];
  if (evidence?.schema !== EVIDENCE_SCHEMA || !evidence.records || !Array.isArray(research.rows)) return [];
  return research.rows.map((row) => relationFrom(evidence, row)).filter(Boolean);
}

/**
 * Which end of a relation came first. The contract does not name one, and in a
 * release the out end is the earlier record. A purchase or clause whose in end
 * was published first is read the other way round, never mislabelled.
 */
function earlierEnd({ family, citations }) {
  const [out, into] = citations;
  return family !== "ri_response" && into.published_on < out.published_on ? "in" : "out";
}

const place = (record, end) => (earlierEnd(record) === end ? "earlier" : "later");
const labelOf = (labels, id) => labels?.get(id) || id;

/** The evidence does not say what language an excerpt is in, so its `lang` is empty. */
function citationHtml(relation, end, labels) {
  const { record } = relation;
  const cite = record.citations[end === "out" ? 0 : 1];
  const id = end === "out" ? record.out_id : record.in_id;
  const locator = cite.page == null ? fact("relation_row", esc(cite.row)) : fact("relation_page", esc(cite.page));
  return `<figure data-relation-end="${end}"><figcaption>${say(SIDE_KEYS[record.family][place(record, end)])} · ${printed(labelOf(labels, id))}</figcaption>`
    + `<blockquote lang="" dir="auto">${esc(cite.excerpt)}</blockquote>`
    + `<dl>${fact("relation_published", day(cite.published_on))}${locator}</dl>`
    + `${sourceLink(cite)}</figure>`;
}

const sourceLink = (cite) => `<p><a data-relation-source href="${esc(cite.source_url)}" data-i18n="relation_open_source">${esc(RELATION_STRINGS.relation_open_source)}</a></p>`;

function relationHtml(relation, { labels, hrefFor }) {
  const { record, direction } = relation;
  const other = otherEnd(direction);
  const [first, second] = earlierEnd(record) === "out" ? ["out", "in"] : ["in", "out"];
  const href = hrefFor(relation.other_ref, other);
  const partial = record.coverage === "partial" ? `<p>${say("relation_partial")}</p>` : "";
  const ended = relation.effective_to ? fact("relation_ended", day(relation.effective_to)) : "";
  return `<article data-relation="${esc(record.token)}" data-relation-kind="${esc(record.kind)}" data-relation-side="${direction}">`
    + `<h3>${printed(labelOf(labels, relation.other_id))}</h3>`
    + `<p class="relations-inspection-kind">${say(`relation_${record.kind}_${place(record, other)}`)}</p>`
    + `<dl>${fact("relation_effective", day(relation.effective_from))}${ended}${fact("relation_known", day(relation.known_from))}</dl>`
    + `<p data-relation-scope>${printed(record.scope)}</p>${partial}`
    + `<details><summary data-i18n="relation_compare">${esc(RELATION_STRINGS.relation_compare)}</summary>`
    + `<div class="relations-inspection-pair">${citationHtml(relation, first, labels)}${citationHtml(relation, second, labels)}</div></details>`
    + (href ? `<p><a data-relation-open="${other}" href="${esc(href)}" data-i18n="relation_open_record">${esc(RELATION_STRINGS.relation_open_record)}</a></p>` : "")
    + `<div role="status" data-relation-status></div></article>`;
}

/** A record this page can only see from the other end: its source and a way to ask again. */
function failedHtml(relation, { labels, hrefFor }) {
  const { record } = relation;
  const end = otherEnd(relation.direction);
  const retry = hrefFor(relation.other_ref, end);
  return `<article data-relation="${esc(record.token)}" data-relation-failed><h3>${printed(labelOf(labels, relation.other_id))}</h3>`
    + `<p>${say("relation_failed")}</p>${sourceLink(record.citations[end === "out" ? 0 : 1])}`
    + (retry ? `<p><a data-relation-retry href="${esc(retry)}" data-i18n="relation_retry">${esc(RELATION_STRINGS.relation_retry)}</a></p>` : "")
    + `</article>`;
}

/**
 * The relations of one record, asked in one direction or both. When the record
 * appears only as the other end of a relation, its own rows are missing and
 * the state is `not_loaded`. Null when nothing here names the record.
 */
export function inspectRelations(research, { from, direction = "both" } = {}) {
  const relations = relationsIn(research);
  const own = relations.filter((relation) => relation.ref === from && (direction === "both" || relation.direction === direction));
  if (own.length) return { state: "shown", from, id: own[0].id, relations: own };
  const reached = relations.find((relation) => relation.other_ref === from);
  if (!reached || relations.some((relation) => relation.ref === from)) return null;
  return { state: "not_loaded", from, id: reached.other_id, relations: [reached] };
}

/**
 * Render one inspection. `hrefFor(ref, direction)` supplies the link that asks
 * from another record; `return_href` leads back to the scope. `labels` maps an
 * endpoint id to the title the page shows for it.
 */
export function renderRelationInspection(inspection, { hrefFor = () => null, labels = null, return_href: returnHref = null } = {}) {
  if (!inspection?.relations?.length) return "";
  const options = { labels, hrefFor };
  const listed = inspection.relations.slice(0, MAX_LISTED_RELATIONS);
  const left = inspection.relations.length - listed.length;
  const body = inspection.state === "shown"
    ? listed.map((relation) => relationHtml(relation, options)).join("")
    : failedHtml(listed[0], options);
  return `<section class="relations-inspection" data-relations-inspection="${esc(inspection.state)}" data-origin="${esc(inspection.from)}" aria-labelledby="relations-inspection-heading">${STYLE}`
    + `<h2 id="relations-inspection-heading" data-i18n="relation_heading">${esc(RELATION_STRINGS.relation_heading)}</h2>`
    + (inspection.state === "shown" ? `<p>${printed(labelOf(labels, inspection.id))}</p>` : "")
    + body
    + (left ? `<p data-relation-unlisted>${say("relation_unlisted")} ${left}</p>` : "")
    + (returnHref ? `<p><a data-relation-return href="${esc(returnHref)}" data-i18n="relation_return">${esc(RELATION_STRINGS.relation_return)}</a></p>` : "")
    + `<script type="module" src="/relations_inspection.mjs"></script></section>`;
}

/* ---- In the browser: optional help. Every link and disclosure works without it. ---- */

const READING = "relationsReading";

/** The Browse list scrolls inside its own box on some pages, which Back does not restore. */
const scrollBox = (view) => view.document.querySelector("[data-relations-inspection]").closest(".list");

/** Keep the open comparisons and the list position in this history entry, so Back finds them. */
function rememberReading(view) {
  const open = [...view.document.querySelectorAll("[data-relation] details[open]")]
    .map((details) => details.closest("[data-relation]").dataset.relation);
  const reading = { open, top: scrollBox(view)?.scrollTop ?? 0 };
  view.history.replaceState({ ...view.history.state, [READING]: reading }, "");
}

function resumeReading(view) {
  const reading = view.history.state?.[READING];
  if (!Array.isArray(reading?.open)) return;
  const opened = new Set(reading.open);
  for (const article of view.document.querySelectorAll("[data-relation]")) {
    const details = article.querySelector("details");
    if (details && opened.has(article.dataset.relation)) details.open = true;
  }
  const box = scrollBox(view);
  if (box) box.scrollTop = reading.top;
}

function showFailure(view, link) {
  const status = link.closest("[data-relation]").querySelector("[data-relation-status]");
  const say = (key) => (typeof view.t === "function" ? view.t(key) : RELATION_STRINGS[key]);
  const message = view.document.createElement("p");
  message.dataset.i18n = "relation_failed";
  message.textContent = say("relation_failed");
  const source = link.closest("[data-relation]").querySelector(`[data-relation-end="${link.dataset.relationOpen}"] [data-relation-source]`);
  const original = source.cloneNode(true);
  const retry = view.document.createElement("button");
  retry.type = "button";
  retry.dataset.i18n = "relation_retry";
  retry.textContent = say("relation_retry");
  retry.addEventListener("click", () => openRecord(view, link));
  status.replaceChildren(message, original, " ", retry);
}

/** Follow a link to the other record only once it answers, so a failure loses nothing on the page. */
export async function openRecord(view, link) {
  let answered = false;
  try {
    answered = (await view.fetch(link.href, { credentials: "same-origin" })).ok;
  } catch { /* shown below */ }
  if (answered) view.location.assign(link.href);
  else showFailure(view, link);
  return answered;
}

const isPlainClick = (event) => event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

/** Install the listeners once per document. */
export function installRelationInspection(view = globalThis.window) {
  const doc = view?.document;
  if (!doc?.querySelector?.("[data-relations-inspection]") || doc.__relationInspectionInstalled) return false;
  doc.__relationInspectionInstalled = true;
  resumeReading(view);
  doc.addEventListener("toggle", (event) => {
    if (event.target.closest?.("[data-relation]")) rememberReading(view);
  }, true);
  doc.addEventListener("click", (event) => {
    if (event.target.closest?.("[data-relations-inspection] a")) rememberReading(view);
    const link = event.target.closest?.("a[data-relation-open]");
    if (!link || event.defaultPrevented || !isPlainClick(event)) return;
    event.preventDefault();
    openRecord(view, link);
  });
  return true;
}

installRelationInspection();
