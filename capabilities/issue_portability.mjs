/**
 * Issue portability: one tracked-issue history and one source-qualified board
 * document classifier, shared by every monitored issue and board.
 *
 * Nothing here names a particular issue, board, address, or alias. The issue,
 * its board, its alias sets, its event provenance, and its monitor targets are
 * explicit inputs. An absent issue or board leaves the view unconfigured; it
 * never inherits another issue's defaults.
 *
 * Two rules keep authority where the source put it:
 *   - Board membership is decided from the document's own board identity,
 *     separately from text matching. A passage that names an alias but comes
 *     from another board is not admitted.
 *   - Institutional force comes only from an explicit source kind. Words in a
 *     passage ("the board approved ...") never upgrade a mention, testimony,
 *     or a chair's individual statement into a board act.
 *
 * This module is transport-neutral and imports nothing from `site/`. The
 * resident compatibility adapters under `site/` re-export from here and
 * supply their own issue configuration.
 */

export const ISSUE_PORTABILITY_CAPABILITY_ID = "issues.portability";
export const ISSUE_PORTABILITY_CAPABILITY_VERSION = "1.0.0";

// ---------------------------------------------------------------------------
// Board document classifier
// ---------------------------------------------------------------------------

export const BOARD_DOCUMENT_ISSUE_SLICE_SCHEMA = "cityscroll.board_document_issue_slice.v1";
export const BOARD_DOCUMENT_ACTION_TYPES = Object.freeze([
  "mention",
  "public_testimony",
  "committee_recommendation",
  "chair_action",
  "formal_board_action",
]);
export const BOARD_DOCUMENT_SOURCE_KINDS = Object.freeze([
  "minutes",
  "agenda",
  "committee_recommendation",
  "testimony",
  "chair_statement",
  "formal_vote",
  "resolution",
  "official_board_statement",
]);
/** Source kinds that, and only that, may carry a formal board action. */
export const FORMAL_BOARD_SOURCE_KINDS = Object.freeze(["formal_vote", "resolution", "official_board_statement"]);

const ACTION_LABELS = Object.freeze({
  mention: "Mention",
  public_testimony: "Public testimony",
  committee_recommendation: "Committee recommendation",
  chair_action: "Chair action (individual)",
  formal_board_action: "Formal board action",
});
const FORMAL_KINDS = new Set(FORMAL_BOARD_SOURCE_KINDS);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const BOARD_ID = /^(bronx|brooklyn|manhattan|queens|staten-island)-cb-(\d{2})$/;
const clean = (value, max = 600) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const isoDate = (value) => { const v = clean(value, 10); return ISO_DATE.test(v) ? v : null; };
const slug = (value) => clean(value, 180).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "document";
const escapeHtml = (value) => clean(value, 4_000).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;" }[c]));
const lower = (value) => value.toLocaleLowerCase("en-US");

/** Resolve a community-board id to its typed identity, or null. */
export function boardIdentity(boardId) {
  const value = clean(boardId, 80).toLowerCase();
  const match = value.match(BOARD_ID);
  if (!match) return null;
  return { board_id: value, board_name: `Community Board ${Number(match[2])}`, borough: match[1], district: Number(match[2]) };
}

function actionFor(row, matchedText) {
  const kind = clean(row.source_kind, 80).toLowerCase();
  if (FORMAL_KINDS.has(kind)) return "formal_board_action";
  if (kind === "committee_recommendation") return "committee_recommendation";
  if (kind === "testimony") return "public_testimony";
  if (kind === "chair_statement") return "chair_action";
  return matchedText ? "mention" : null;
}

function excerptFor(row, matchedText) {
  const source = clean(row.excerpt || row.text, 4_000);
  if (!source || !matchedText) return null;
  const index = lower(source).indexOf(lower(matchedText));
  if (source.length <= 320) return source;
  const start = Math.max(0, (index < 0 ? 0 : index) - 120);
  return `${start ? "…" : ""}${source.slice(start, start + 320)}${start + 320 < source.length ? "…" : ""}`;
}

/** Normalize alias sets: `[{ id, terms }]`, de-duplicated, empty sets dropped. */
export function normalizeAliasSets(input) {
  return (Array.isArray(input) ? input : [])
    .map((group, index) => ({
      id: clean(group?.id, 100) || `alias-${index + 1}`,
      terms: [...new Set((Array.isArray(group?.terms) ? group.terms : [group?.term]).map((term) => clean(term, 240)).filter(Boolean))],
    }))
    .filter((group) => group.terms.length)
    .map((group) => Object.freeze({ ...group, terms: Object.freeze(group.terms) }));
}

/**
 * Normalize one issue/board classifier configuration. `issue_id` and a valid
 * `board_id` are required inputs: when either is missing the config is
 * returned with `issue_id`/`board_id` null and `configured: false`, and the
 * classifier admits nothing. `board_label` is the optional short reader label
 * (for example "Brooklyn CB1"); it defaults to the board's own name.
 */
export function normalizeBoardDocumentIssueConfig(input = {}) {
  const issueId = clean(input?.issue_id, 160) || null;
  const identity = boardIdentity(input?.board_id);
  const config = {
    issue_id: issueId,
    board_id: identity?.board_id || null,
    aliases: Object.freeze(normalizeAliasSets(input?.aliases)),
    through_date: isoDate(input?.through_date),
  };
  const label = clean(input?.board_label, 40);
  const reasons = [];
  if (!issueId) reasons.push("issue_id_missing");
  if (!identity) reasons.push("board_id_missing");
  Object.defineProperties(config, {
    board_label: { value: label || identity?.board_name || null, enumerable: false },
    configured: { value: reasons.length === 0, enumerable: false },
    unconfigured_reasons: { value: Object.freeze(reasons), enumerable: false },
  });
  return Object.freeze(config);
}

function sliceOf(config, hits, rows) {
  const throughDate = config.through_date || rows.map((row) => isoDate(row?.retrieval_date || row?.retrieved_at || row?.observed_on)).filter(Boolean).sort().at(-1) || null;
  const slice = {
    schema: BOARD_DOCUMENT_ISSUE_SLICE_SCHEMA,
    issue_id: config.issue_id,
    board_id: config.board_id,
    aliases: config.aliases,
    hits: Object.freeze(hits),
    coverage: Object.freeze({ documents_searched: rows.length, through_date: throughDate }),
    matched: hits.length > 0,
  };
  Object.defineProperties(slice, {
    board_label: { value: config.board_label, enumerable: false },
    configured: { value: config.configured, enumerable: false },
    unconfigured_reasons: { value: config.unconfigured_reasons, enumerable: false },
  });
  return Object.freeze(slice);
}

/**
 * Classify retained board documents for one explicit issue on one explicit
 * board. A single pass over the in-memory rows: no fetch, no extra round trip.
 */
export function classifyBoardDocumentIssueDocuments(documents = [], input = {}) {
  const config = normalizeBoardDocumentIssueConfig(input);
  const rows = Array.isArray(documents) ? documents : [];
  const hits = [];
  if (!config.configured) return sliceOf(config, hits, rows);
  const needles = config.aliases.map((group) => ({ id: group.id, terms: group.terms.map((term) => ({ term, needle: lower(term) })) }));
  for (const row of rows) {
    // Board membership first, from the row's own identity; text second.
    const identity = boardIdentity(row?.board_id || row?.body_id);
    if (!identity || identity.board_id !== config.board_id) continue;
    const haystack = lower(clean(row.text || row.excerpt || row.body, 20_000));
    const matched = needles.flatMap((group) => group.terms.filter((item) => haystack.includes(item.needle)).map((item) => ({ alias_group: group.id, term: item.term })));
    if (!matched.length) continue;
    const meetingDate = isoDate(row.meeting_date || row.date);
    const retrievalDate = isoDate(row.retrieval_date || row.retrieved_at || row.observed_on);
    const documentUrl = clean(row.document_url || row.source_url, 2_000);
    if (!meetingDate || !retrievalDate || !/^https:\/\//.test(documentUrl)) continue;
    const actionType = actionFor(row, matched[0].term);
    const documentId = clean(row.document_id || row.id, 240) || `${identity.board_id}:${meetingDate}:${slug(documentUrl)}`;
    hits.push(Object.freeze({
      schema: BOARD_DOCUMENT_ISSUE_SLICE_SCHEMA,
      issue_id: config.issue_id,
      document_id: documentId,
      board_id: identity.board_id,
      board_name: identity.board_name,
      meeting_date: meetingDate,
      document_url: documentUrl,
      retrieval_date: retrievalDate,
      excerpt: excerptFor(row, matched[0].term),
      matched_aliases: Object.freeze(matched.map((item) => Object.freeze(item))),
      action_type: actionType,
      action_label: ACTION_LABELS[actionType],
      route: `/following/packs/${slug(config.issue_id)}/board-documents/${slug(documentId)}/`,
      source_kind: clean(row.source_kind, 80).toLowerCase() || "minutes",
    }));
  }
  hits.sort((a, b) => a.meeting_date.localeCompare(b.meeting_date) || a.document_id.localeCompare(b.document_id));
  return sliceOf(config, hits, rows);
}

/** Static resident HTML for one classified slice. Board copy comes from the config. */
export function renderBoardDocumentIssueSlice(slice) {
  const view = slice?.schema === BOARD_DOCUMENT_ISSUE_SLICE_SCHEMA && Array.isArray(slice.hits) ? slice : classifyBoardDocumentIssueDocuments([], slice);
  const label = view.board_label || boardIdentity(view.board_id)?.board_name || null;
  const searched = view.coverage.documents_searched;
  const body = view.hits.map((hit) => `<article data-action-type="${escapeHtml(hit.action_type)}"><h3><a href="${escapeHtml(hit.route)}">${escapeHtml(hit.action_label)}</a></h3><p>${escapeHtml(hit.board_name)} · <time datetime="${escapeHtml(hit.meeting_date)}">${escapeHtml(hit.meeting_date)}</time></p><p>${escapeHtml(hit.excerpt)}</p><p><a href="${escapeHtml(hit.document_url)}">Open source document</a></p><details><summary>Source details</summary><p>Retrieved ${escapeHtml(hit.retrieval_date)} · matched ${escapeHtml(hit.matched_aliases.map((item) => item.term).join(", "))}</p></details></article>`).join("");
  if (!view.issue_id || !view.board_id) {
    return `<section id="board-document-issue-slice" data-schema="${BOARD_DOCUMENT_ISSUE_SLICE_SCHEMA}" data-configured="false"><h2>What board material says</h2><p>No issue and board are set for this view, so no retained document is matched here.</p></section>`;
  }
  const empty = `<p>No retained ${escapeHtml(label)} document matched these reviewed aliases. Searched ${searched} retained document${searched === 1 ? "" : "s"} through ${escapeHtml(view.coverage.through_date || "an unknown date")}.</p>`;
  return `<section id="board-document-issue-slice" data-schema="${BOARD_DOCUMENT_ISSUE_SLICE_SCHEMA}"><h2>What ${escapeHtml(label)} material says</h2>${body || empty}</section>`;
}

// ---------------------------------------------------------------------------
// Tracked issue registry and builder
// ---------------------------------------------------------------------------

export const TRACKED_ISSUE_MONITOR_PACK_SCHEMA = "cityscroll.tracked_issue_monitor_pack.v1";
export const TRACKED_ISSUE_REGISTRY_SCHEMA = "cityscroll.monitor_pack.tracked_issue_registry.v1";
export const TRACKED_ISSUE_REGISTRY_VERSION = 1;
export const TRACKED_ISSUE_EVENT_TYPES = Object.freeze([
  "contract_registration", "award", "term", "value", "responsible_entity",
  "checkbook_event", "board_document_hit", "reported_claim", "litigation_event",
]);
export const TRACKED_ISSUE_ACTION_TYPES = Object.freeze([
  "formal_board_action", "individual_official_action", "public_comment",
  "litigation_event", "reported_claim", "committee_recommendation", "mention",
]);
export const TRACKED_ISSUE_SECTIONS = Object.freeze({
  knows: "What CityScroll knows",
  timeline: "Timeline",
  watch: "What to watch",
  not_yet_covered: "Not yet covered",
});
const EVENT_TYPES = new Set(TRACKED_ISSUE_EVENT_TYPES);
const ACTION_TYPES = new Set(TRACKED_ISSUE_ACTION_TYPES);
const REQUIRED_SECTIONS = Object.freeze(Object.keys(TRACKED_ISSUE_SECTIONS));
const ISSUE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Board-document action → tracked-issue action. Testimony stays public comment. */
export const BOARD_ACTION_TO_ISSUE_ACTION = Object.freeze({
  mention: "mention",
  public_testimony: "public_comment",
  committee_recommendation: "committee_recommendation",
  chair_action: "individual_official_action",
  formal_board_action: "formal_board_action",
});

const text = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

function required(value, name, noun = "tracked issue") {
  const result = text(value);
  if (!result) throw new TypeError(`${noun} monitor pack requires ${name}`);
  return result;
}

function normalizeEvent(event, index, noun = "tracked issue") {
  const type = required(event?.type, `event ${index} type`, noun);
  if (!EVENT_TYPES.has(type)) throw new TypeError(`unsupported ${noun} event type: ${type}`);
  const sourceObservationRef = required(event?.source_observation_ref, `event ${index} source observation`, noun);
  const canonicalHref = required(event?.canonical_href, `event ${index} canonical route`, noun);
  const label = required(event?.label, `event ${index} label`, noun);
  if (!/^\//.test(canonicalHref)) throw new TypeError(`event ${index} canonical route must be internal`);
  const action = event?.action_type == null ? null : required(event.action_type, `event ${index} action type`, noun);
  if (action && !ACTION_TYPES.has(action)) throw new TypeError(`unsupported ${noun} action type: ${action}`);
  const sourceKind = event?.source_kind == null ? null : clean(event.source_kind, 80).toLowerCase();
  // A board document event is source-qualified: only a formal source kind may
  // carry a formal board action, so a mention or testimony never becomes one.
  if (type === "board_document_hit" && action === "formal_board_action" && !FORMAL_KINDS.has(sourceKind)) {
    throw new TypeError(`event ${index} claims a formal board action without a formal source kind`);
  }
  const normalized = {
    type, label, date: text(event.date) || null, source_observation_ref: sourceObservationRef,
    canonical_href: canonicalHref, source_url: text(event.source_url) || null,
    excerpt: text(event.excerpt) || null, action_type: action,
  };
  if (sourceKind) normalized.source_kind = sourceKind;
  return normalized;
}

function normalizeAlias(alias, index, defaultTarget, noun) {
  const value = required(typeof alias === "string" ? alias : alias?.value, `alias ${index}`, noun);
  const target = required(typeof alias === "string" ? defaultTarget : alias?.target_subject_ref, `alias ${index} target`, noun);
  const observation = required(typeof alias === "string" ? `editorial_alias:${value}` : alias?.source_observation_ref, `alias ${index} source observation`, noun);
  if (/\s/.test(target) || !target.includes(":")) throw new TypeError(`alias ${index} target must be a subject reference`);
  return { value, target_subject_ref: target, source_observation_ref: observation };
}

/**
 * Validate the narrow waist between separately authoritative civic objects and
 * the resident page. Structure only, never title similarity: an editorial
 * label cannot create or upgrade a canonical object.
 */
export function validateTrackedIssueRegistry(registry, { noun = "tracked issue" } = {}) {
  const required_ = (value, name) => required(value, name, noun);
  if (!registry || typeof registry !== "object") throw new TypeError("tracked issue registry must be an object");
  if (registry.schema !== TRACKED_ISSUE_REGISTRY_SCHEMA) throw new TypeError("unsupported tracked issue registry schema");
  if (registry.version !== TRACKED_ISSUE_REGISTRY_VERSION) throw new TypeError("unsupported tracked issue registry version");
  if (registry.namespace !== "monitor-pack") throw new TypeError("tracked issue registry must use monitor-pack namespace");
  const issueSlug = required_(registry.issue_slug, "issue slug");
  if (!Array.isArray(registry.exact_anchors) || !registry.exact_anchors.length) throw new TypeError("tracked issue registry requires exact anchors");
  for (const [index, anchor] of registry.exact_anchors.entries()) {
    required_(anchor?.key, `exact anchor ${index} key`);
    required_(anchor?.value, `exact anchor ${index} value`);
  }
  if (!Array.isArray(registry.aliases) || !registry.aliases.length) throw new TypeError("tracked issue registry requires curated aliases");
  for (const [index, alias] of registry.aliases.entries()) normalizeAlias(alias, index, `monitor-pack:${issueSlug}`, noun);
  if (!Array.isArray(registry.source_links) || !registry.source_links.length) throw new TypeError("tracked issue registry requires source links");
  for (const [index, link] of registry.source_links.entries()) {
    required_(link?.label, `source link ${index} label`);
    required_(link?.source_observation_ref, `source link ${index} source observation`);
    if (!/^https?:\/\//.test(required_(link?.href, `source link ${index} href`))) throw new TypeError(`source link ${index} must be absolute`);
  }
  if (!registry.location_evidence?.method || !registry.location_evidence?.source_observation_ref) {
    throw new TypeError("tracked issue registry requires location evidence");
  }
  if (!Array.isArray(registry.watch_children) || !registry.watch_children.length) throw new TypeError("tracked issue registry requires watch children");
  if (!registry.coverage_statements || typeof registry.coverage_statements !== "object") throw new TypeError("tracked issue registry requires coverage statements");
  if (!registry.sections || REQUIRED_SECTIONS.some((section) => !registry.sections[section])) throw new TypeError("tracked issue registry requires four resident sections");
  if (!Array.isArray(registry.timeline)) throw new TypeError("tracked issue registry requires timeline events");
  for (const [index, event] of registry.timeline.entries()) normalizeEvent(event, index, noun);
  return true;
}

function boardRefOf(boardId) {
  return `community-board:${boardId}`;
}

function assertWatchTargetsBoard(watch, index, board) {
  const filter = watch?.filter || {};
  const scoped = filter.communityBoard ?? filter.community_board ?? null;
  if (scoped != null && scoped !== boardRefOf(board.board_id)) {
    throw new TypeError(`watch ${index} targets ${scoped}, not this issue's board ${boardRefOf(board.board_id)}`);
  }
}

/**
 * Convert a classified board slice into tracked-issue timeline events. Each
 * event keeps its source kind, so the issue history can never hold a stronger
 * action than its source document granted. Hits from another issue or board
 * are rejected rather than re-labelled.
 */
export function boardSliceToTrackedIssueEvents(slice, { issue_id: issueId, board_id: boardId, board_route: boardRoute }) {
  if (slice?.schema !== BOARD_DOCUMENT_ISSUE_SLICE_SCHEMA) throw new TypeError("board slice schema required");
  if (slice.issue_id !== issueId) throw new TypeError(`board slice is for ${slice.issue_id}, not ${issueId}`);
  if (slice.board_id !== boardId) throw new TypeError(`board slice is for ${slice.board_id}, not ${boardId}`);
  return slice.hits.map((hit) => ({
    type: "board_document_hit",
    action_type: BOARD_ACTION_TO_ISSUE_ACTION[hit.action_type],
    source_kind: hit.source_kind,
    label: `${hit.board_name} document (${hit.action_label.toLowerCase()})`,
    date: hit.meeting_date,
    source_observation_ref: `board_document:${hit.board_id}:${hit.document_id}`,
    canonical_href: boardRoute,
    source_url: hit.document_url,
    excerpt: hit.excerpt,
  }));
}

const COUNT_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/**
 * Build one schema-checked tracked issue. Every issue-specific fact is an
 * input: the issue, its board, its exact anchors, its alias sets, its event
 * provenance, its monitor targets, and its reader presentation. Missing inputs
 * throw; nothing falls back to another issue.
 */
export function buildTrackedIssue(input = {}) {
  const noun = text(input.noun) || "tracked issue";
  const issue = input.issue || {};
  const issueSlug = required(issue.slug, "issue slug");
  if (!ISSUE_SLUG.test(issueSlug)) throw new TypeError(`issue slug must be lowercase words: ${issueSlug}`);
  const subjectRef = `monitor-pack:${issueSlug}`;
  const title = required(issue.title, "issue title");
  const summary = required(issue.summary, "issue summary");
  const board = boardIdentity(input.board?.board_id);
  if (!board) throw new TypeError("tracked issue requires a valid board_id");
  const boardRoute = required(input.board?.route, "board route");
  const anchors = input.anchors && typeof input.anchors === "object" ? { ...input.anchors } : null;
  if (!anchors || !Object.keys(anchors).length) throw new TypeError("tracked issue requires exact anchors");
  if (anchors.board_ref != null && anchors.board_ref !== boardRefOf(board.board_id)) {
    throw new TypeError(`anchor board_ref ${anchors.board_ref} does not match board ${board.board_id}`);
  }
  const aliasSets = normalizeAliasSets(input.alias_sets);
  if (!aliasSets.length) throw new TypeError("tracked issue requires alias sets");
  const aliases = [...new Set(aliasSets.flatMap((group) => group.terms))];
  const events = (Array.isArray(input.events) ? input.events : []).map((event, index) => normalizeEvent(event, index, noun));
  for (const [index, event] of events.entries()) {
    if (event.type === "board_document_hit" && event.canonical_href !== boardRoute) {
      throw new TypeError(`event ${index} is a board document from another board route: ${event.canonical_href}`);
    }
  }
  const watches = Array.isArray(input.watches) ? input.watches : [];
  watches.forEach((watch, index) => {
    required(watch?.id, `watch ${index} id`);
    assertWatchTargetsBoard(watch, index, board);
  });
  if (new Set(watches.map((watch) => watch.id)).size !== watches.length) throw new TypeError("tracked issue watch ids must be unique");
  const sourceLinks = Array.isArray(input.source_links) ? input.source_links : [];
  const coverage = input.coverage_statements;
  const sections = { ...TRACKED_ISSUE_SECTIONS, ...(input.sections || {}) };
  const routes = input.routes ? { ...input.routes } : { issue: `/following/packs/${issueSlug}/`, board: boardRoute };
  if (routes.issue !== `/following/packs/${issueSlug}/`) throw new TypeError(`issue route must be /following/packs/${issueSlug}/`);
  if (routes.board !== boardRoute) throw new TypeError("routes.board must be this issue's board route");
  const registry = {
    schema: TRACKED_ISSUE_REGISTRY_SCHEMA, version: TRACKED_ISSUE_REGISTRY_VERSION, namespace: "monitor-pack",
    issue_slug: issueSlug, exact_anchors: Object.entries(anchors).map(([key, value]) => ({ key, value })),
    aliases: aliases.map((value) => ({ value, target_subject_ref: subjectRef, source_observation_ref: `editorial_alias:${value}` })),
    location_evidence: input.location_evidence,
    watch_children: watches, source_links: sourceLinks, coverage_statements: coverage,
    timeline: events,
    sections,
  };
  validateTrackedIssueRegistry(registry, { noun });
  const presentation = input.presentation || {};
  const watchAttribute = text(presentation.watch_action_attribute) || "data-tracked-issue-create-watches";
  if (!/^data-[a-z0-9-]+$/.test(watchAttribute)) throw new TypeError("watch action attribute must be a data-* name");
  return {
    schema: TRACKED_ISSUE_MONITOR_PACK_SCHEMA, kind: "monitor-pack", id: issueSlug,
    subject_ref: subjectRef, title,
    anchors, aliases, alias_records: registry.aliases, source_links: sourceLinks,
    location_evidence: registry.location_evidence, registry,
    routes, events, watches,
    coverage,
    board: Object.freeze({ ...board, board_ref: boardRefOf(board.board_id), route: boardRoute }),
    alias_sets: Object.freeze(aliasSets),
    presentation: Object.freeze({
      summary,
      identity_line: required(presentation.identity_line, "presentation identity line"),
      nav_links: Object.freeze((presentation.nav_links || [{ href: boardRoute, label: `Open ${board.board_name}` }])
        .map((link, index) => Object.freeze({ href: required(link?.href, `nav link ${index} href`), label: required(link?.label, `nav link ${index} label`) }))),
      watch_action_attribute: watchAttribute,
      watch_action_label: text(presentation.watch_action_label) || `Watch all ${COUNT_WORDS[watches.length] || watches.length}`,
    }),
  };
}

/** The board classifier config for a built tracked issue: one alias source. */
export function trackedIssueBoardDocumentConfig(pack, { board_label: boardLabel, through_date: throughDate } = {}) {
  return normalizeBoardDocumentIssueConfig({
    issue_id: pack.id,
    board_id: pack.board.board_id,
    board_label: boardLabel,
    aliases: pack.alias_sets,
    through_date: throughDate,
  });
}

/** Create each watch child once, namespaced by its own issue. */
export async function createTrackedIssueWatchChildren(pack, createChild) {
  if (typeof createChild !== "function") throw new TypeError("createChild must be a function");
  const created = [];
  for (const watch of pack.watches) {
    const result = await createChild({ pack_id: pack.id, child_id: `${pack.id}:${watch.id}`, ...watch });
    if (result?.created !== false) created.push(watch.id);
  }
  return { pack_id: pack.id, created, child_count: pack.watches.length };
}

/**
 * Report cross-issue collisions among concurrently configured tracked issues:
 * duplicate issue ids, watch child ids, alias terms claimed by two issues, and
 * timeline events whose observation is held by another issue on another board.
 */
export function trackedIssueCollisions(packs = []) {
  const collisions = [];
  const owners = { issue: new Map(), child: new Map(), alias: new Map() };
  const claim = (kind, key, owner) => {
    const prior = owners[kind].get(key);
    if (prior && prior !== owner) collisions.push({ kind, key, issues: [prior, owner] });
    else owners[kind].set(key, owner);
  };
  for (const pack of packs) {
    if (owners.issue.has(pack.id)) collisions.push({ kind: "issue", key: pack.id, issues: [pack.id, pack.id] });
    owners.issue.set(pack.id, pack.id);
    for (const watch of pack.watches) claim("child", `${pack.id}:${watch.id}`, pack.id);
    for (const alias of pack.aliases) claim("alias", lower(alias), pack.id);
    for (const event of pack.events) {
      if (event.type === "board_document_hit" && event.canonical_href !== pack.board.route) {
        collisions.push({ kind: "event", key: event.source_observation_ref, issues: [pack.id] });
      }
    }
  }
  return collisions;
}
