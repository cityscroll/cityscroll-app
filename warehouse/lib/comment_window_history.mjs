/**
 * Chronological evidence history for proposed-contract comment notices.
 *
 * City Record deltas advance on (start_date, request_id). A later revision of
 * an old request can leave those ordering fields untouched, so a new-row cursor
 * never sees it. This reducer retains every observed version, compares
 * normalized content hashes, and pairs an earlier notice with a later one only
 * when the later notice carries an explicit predecessor reference.
 *
 * An agency promise, a similar vendor name, or a shared E-PIN is recorded as
 * an unresolved match. None of those is a confirmed correction. Accepted
 * registration is shown only for an exact link supplied by the caller. Missing
 * registration, comment, or earlier-coverage data stays unknown.
 *
 * Schema: contract_comment_window_history.v1
 * The clock is the caller-supplied observed_at / asOf. This module does not
 * read the ambient clock and does not fetch source rows.
 */

import { createHash } from "node:crypto";
import { measureCommentWindow } from "./comment_windows.mjs";

export const COMMENT_WINDOW_HISTORY_SCHEMA = "contract_comment_window_history.v1";

const RELATIONS = new Set(["reopening", "correction", "withdrawal", "reprint"]);
const OBSERVED_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const PROMISE_RE = /\b(?:will|(?:promise|intend|plan)(?:s|ed|d)?\s+to)\s+(?:correct|fix|reopen|revise|republish|extend)\b/i;
const EXCLUDED_CONTENT_FIELDS = new Set([
  "explicit_predecessor",
  "ingested_at",
  "observed_at",
  "registration",
  "registration_links",
  "snapshot_date",
]);

function clean(value) {
  if (value == null) return "";
  return String(value).replace(/\s+/g, " ").trim();
}

function compareText(left, right) {
  const a = left || "";
  const b = right || "";
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function orderedBy(items, compare) {
  return items.toSorted(compare);
}

function normalizeValue(value) {
  if (typeof value === "string") return value.replace(/\s+/g, " ").trim();
  if (Array.isArray(value)) return normalizeList(value);
  if (value && typeof value === "object") return normalizeRecord(value);
  return value;
}

function normalizeList(values) {
  const out = [];
  for (const value of values) out.push(normalizeValue(value));
  return out;
}

function assignNormalized(out, key, raw) {
  if (EXCLUDED_CONTENT_FIELDS.has(key)) return;
  const normalized = normalizeValue(raw);
  if (normalized == null || normalized === "") return;
  if (typeof normalized === "object" && !Array.isArray(normalized) && Object.keys(normalized).length === 0) return;
  out[key] = normalized;
}

function normalizeRecord(value) {
  const out = {};
  const keys = Object.keys(value).toSorted();
  if (!keys.length) return out;
  for (let index = 0; index < keys.length; index += 1) {
    assignNormalized(out, keys[index], value[keys[index]]);
    if (index + 1 === keys.length) return out;
  }
}

function joinCanonical(values) {
  const parts = [];
  for (const value of values) parts.push(stableCanonicalJson(value));
  return parts.join(",");
}

function joinRecord(value) {
  const parts = [];
  const keys = Object.keys(value).toSorted();
  for (const key of keys) {
    parts.push(`${JSON.stringify(key)}:${stableCanonicalJson(value[key])}`);
  }
  return parts.join(",");
}

function stableCanonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${joinCanonical(value)}]`;
  return `{${joinRecord(value)}}`;
}

function fingerprintHex(value) {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Observation time, predecessor pointers, and registration links are excluded
 * so an unchanged reprint hashes the same. The body fingerprint also omits
 * request_id so two distinct requests that repeat the same text can be held
 * for review without being merged.
 */
export function normalizedNoticeContent(notice = {}) {
  return normalizeValue(notice || {});
}

export function noticeContentHash(notice = {}) {
  const versionContent = normalizeValue(notice || {});
  const bodyContent = normalizeValue(notice || {});
  if (bodyContent && typeof bodyContent === "object" && !Array.isArray(bodyContent)) {
    delete bodyContent.request_id;
  }
  return {
    version_hash: fingerprintHex(stableCanonicalJson(versionContent)),
    body_hash: fingerprintHex(stableCanonicalJson(bodyContent)),
  };
}

function explicitPredecessor(notice) {
  const raw = notice?.explicit_predecessor;
  if (raw == null) return { ok: true, value: null };
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, value: null };
  const requestId = clean(raw.request_id);
  const relation = clean(raw.relation);
  if (!requestId || !RELATIONS.has(relation)) return { ok: false, value: null };
  return { ok: true, value: { request_id: requestId, relation } };
}

function noticeCorpus(notice) {
  return [
    notice?.notice_text,
    notice?.additional_description_1,
    notice?.additional_description_2,
    notice?.additional_description_3,
  ].filter(Boolean).join("\n");
}

function epinKey(notice) {
  return String(notice?.epin ?? notice?.pin ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function vendorKey(notice) {
  return clean(notice?.vendor_name).toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
}

function agencyPromise(text) {
  return PROMISE_RE.test(text || "");
}

function compactFinding(measurement, observedAt, kind) {
  return {
    observed_at: observedAt,
    kind,
    request_id: measurement.request_id,
    disposition: measurement.disposition,
    publication_day: measurement.publication?.publication_day ?? null,
    deadline_day: measurement.deadline?.day ?? null,
    days: measurement.interval?.days ?? null,
    band: measurement.interval?.band ?? null,
    is_short: measurement.interval?.is_short === true,
    is_measured: measurement.interval?.is_measured === true,
  };
}

function incompleteMatch(requestId, observedAt) {
  return {
    candidate_request_id: requestId || null,
    candidate_observed_at: observedAt,
    potential_prior_request_id: null,
    reason: "incomplete_observation",
    proves_correction: false,
  };
}

function heldMatch(requestId, observedAt, priorId, reason) {
  return {
    candidate_request_id: requestId,
    candidate_observed_at: observedAt,
    potential_prior_request_id: priorId,
    reason,
    proves_correction: false,
  };
}

function prepareOne(observation, asOf) {
  const observedAt = clean(observation?.observed_at);
  const notice = observation?.notice;
  const requestId = clean(notice?.request_id);
  const validTime = OBSERVED_AT_RE.test(observedAt);
  if (!validTime || !requestId) {
    return {
      row: null,
      unresolved: incompleteMatch(requestId, validTime ? observedAt : null),
    };
  }
  if (asOf != null && observedAt > asOf) return { row: null, unresolved: null };
  const predecessor = explicitPredecessor(notice);
  let link = predecessor.value;
  let unresolved = null;
  if (!predecessor.ok) {
    unresolved = heldMatch(requestId, observedAt, null, "invalid_explicit_predecessor");
    link = null;
  } else if (link && link.request_id === requestId) {
    unresolved = heldMatch(requestId, observedAt, requestId, "self_reference");
    link = null;
  }
  const hashes = noticeContentHash(notice);
  return {
    unresolved,
    row: {
      observed_at: observedAt,
      notice,
      request_id: requestId,
      predecessor: link,
      version_hash: hashes.version_hash,
      body_hash: hashes.body_hash,
      registration_links: Array.isArray(observation.registration_links) ? observation.registration_links : [],
    },
  };
}

function prepareAll(observations, asOf) {
  const rows = [];
  const unresolved = [];
  const source = Array.isArray(observations) ? observations : [];
  for (const observation of source) {
    const outcome = prepareOne(observation, asOf);
    if (outcome.unresolved) unresolved.push(outcome.unresolved);
    if (outcome.row) rows.push(outcome.row);
  }
  return { rows, unresolved };
}

function comparePrepared(left, right) {
  return compareText(left.observed_at, right.observed_at)
    || compareText(left.request_id, right.request_id)
    || compareText(left.version_hash, right.version_hash);
}

function findVersionByHash(list, versionHash) {
  for (const version of list) {
    if (version.version_hash === versionHash) return version;
  }
  return null;
}

function addVersion(versions, row, stats) {
  const list = versions.get(row.request_id) || [];
  const existing = findVersionByHash(list, row.version_hash);
  if (existing) {
    existing.reprint_observed_at.push(row.observed_at);
    stats.reprints += 1;
    versions.set(row.request_id, list);
    return;
  }
  const previous = list[list.length - 1] || null;
  const relation = row.predecessor?.relation || null;
  let kind = "publication";
  if (relation) kind = relation;
  else if (previous) kind = "same_id_edit";
  const measurement = measureCommentWindow(row.notice, { observedAt: row.observed_at });
  const startDate = clean(row.notice?.start_date) || null;
  list.push({
    request_id: row.request_id,
    observed_at: row.observed_at,
    version_hash: row.version_hash,
    body_hash: row.body_hash,
    kind,
    predecessor: row.predecessor,
    notice: row.notice,
    ordering: {
      start_date: startDate,
      request_id: row.request_id,
      unchanged_from_previous_version: previous
        ? previous.ordering.start_date === startDate && previous.request_id === row.request_id
        : null,
    },
    reprint_observed_at: [],
    measurement: compactFinding(measurement, row.observed_at, kind),
  });
  versions.set(row.request_id, list);
}

function collapseVersions(rows) {
  const versions = new Map();
  const seen = new Set();
  const stats = { reprints: 0 };
  if (!rows.length) return { versions, reprints: 0 };
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const key = `${row.request_id}|${row.version_hash}|${row.observed_at}`;
    if (!seen.has(key)) {
      seen.add(key);
      addVersion(versions, row, stats);
    }
    if (index + 1 === rows.length) return { versions, reprints: stats.reprints };
  }
}

function requestIdsOf(versions) {
  return orderedBy([...versions.keys()], compareText);
}

function findRoot(parent, id) {
  let current = id;
  while (parent.get(current) !== current) current = parent.get(current);
  return current;
}

function assignParents(ids) {
  const parent = new Map();
  if (!ids.length) return parent;
  for (let index = 0; index < ids.length; index += 1) {
    parent.set(ids[index], ids[index]);
    if (index + 1 === ids.length) return parent;
  }
}

function linkEdge(parent, left, right) {
  const a = findRoot(parent, left);
  const b = findRoot(parent, right);
  if (a === b) return;
  if (a < b) parent.set(b, a);
  else parent.set(a, b);
}

function absorbRequest(list, parent, changes, unresolved) {
  for (const version of list || []) {
    const prior = version.predecessor;
    if (!prior) continue;
    if (!parent.has(prior.request_id)) {
      unresolved.push(heldMatch(
        version.request_id,
        version.observed_at,
        prior.request_id,
        "explicit_predecessor_not_retained",
      ));
      continue;
    }
    linkEdge(parent, version.request_id, prior.request_id);
    changes.push({
      prior_request_id: prior.request_id,
      successor_request_id: version.request_id,
      relation: prior.relation,
      successor_observed_at: version.observed_at,
      version_hash: version.version_hash,
      evidence: "explicit_predecessor",
    });
  }
}

function collectLineage(versions, parent) {
  const ids = requestIdsOf(versions);
  const changes = [];
  const unresolved = [];
  for (const id of ids) absorbRequest(versions.get(id), parent, changes, unresolved);
  return { changes, unresolved };
}

function groupsFrom(ids, parent) {
  const groups = new Map();
  if (!ids.length) return groups;
  for (let index = 0; index < ids.length; index += 1) {
    const id = ids[index];
    const root = findRoot(parent, id);
    const list = groups.get(root) || [];
    list.push(id);
    groups.set(root, list);
    if (index + 1 === ids.length) return groups;
  }
}

function appendAll(target, list) {
  for (const version of list || []) target.push(version);
}

function gatherVersions(ids, versions) {
  const collected = [];
  for (const id of ids) appendAll(collected, versions.get(id));
  return collected;
}

function compareVersion(left, right) {
  return compareText(left.observed_at, right.observed_at)
    || compareText(left.request_id, right.request_id)
    || compareText(left.version_hash, right.version_hash);
}

function findKind(versions, kind) {
  for (const version of versions) {
    if (version.kind === kind) return version;
  }
  return null;
}

function findChangeVersion(versions, change) {
  for (const version of versions) {
    if (version.request_id === change.successor_request_id && version.version_hash === change.version_hash) {
      return version;
    }
  }
  return null;
}

function replacementWindows(ids, versions, changes) {
  const windows = [];
  for (const change of changes) {
    if (!ids.includes(change.successor_request_id)) continue;
    if (change.relation !== "reopening" && change.relation !== "correction") continue;
    const version = findChangeVersion(versions, change);
    windows.push({
      prior_request_id: change.prior_request_id,
      successor_request_id: change.successor_request_id,
      relation: change.relation,
      observed_at: change.successor_observed_at,
      publication_day: version?.measurement.publication_day ?? null,
      deadline_day: version?.measurement.deadline_day ?? null,
      days: version?.measurement.days ?? null,
      band: version?.measurement.band ?? null,
      is_short: version?.measurement.is_short === true,
      disposition: version?.measurement.disposition ?? null,
    });
  }
  return orderedBy(windows, (left, right) => (
    compareText(left.observed_at, right.observed_at)
    || compareText(left.successor_request_id, right.successor_request_id)
  ));
}

function firstConfirmedPrior(ids, changes) {
  let best = null;
  for (const change of changes) {
    if (!ids.includes(change.successor_request_id)) continue;
    if (!best || change.successor_observed_at < best.successor_observed_at) best = change;
  }
  return best;
}

function registrationFor(requestId, links) {
  const ids = [];
  for (const link of links) {
    if (link.request_id !== requestId) continue;
    if (!ids.includes(link.registration_id)) ids.push(link.registration_id);
  }
  if (ids.length === 1) {
    return { status: "accepted", registration_id: ids[0], basis: "exact_link" };
  }
  if (ids.length > 1) {
    return { status: "unknown", registration_id: null, basis: "conflicting_exact_links" };
  }
  return { status: "unknown", registration_id: null, basis: "exact_link_not_supplied" };
}

function registrationMap(ids, links) {
  const out = {};
  if (!ids.length) return out;
  for (let index = 0; index < ids.length; index += 1) {
    out[ids[index]] = registrationFor(ids[index], links);
    if (index + 1 === ids.length) return out;
  }
}

function publicVersion(version) {
  return {
    request_id: version.request_id,
    observed_at: version.observed_at,
    version_hash: version.version_hash,
    body_hash: version.body_hash,
    kind: version.kind,
    ordering: version.ordering,
    reprint_observed_at: [...version.reprint_observed_at],
    measurement: version.measurement,
  };
}

function mapPublic(versions) {
  const out = [];
  for (const version of versions) out.push(publicVersion(version));
  return out;
}

function buildEpisode(memberIds, versions, changes, links) {
  const ids = orderedBy([...memberIds], compareText);
  const all = orderedBy(gatherVersions(ids, versions), compareVersion);
  const origin = all[0];
  const publication = findKind(all, "publication") || origin;
  const effective = all[all.length - 1];
  const windows = replacementWindows(ids, all, changes);
  const status = effective.kind === "withdrawal"
    ? "withdrawn"
    : effective.kind === "reopening"
      ? "reopened"
      : effective.kind === "correction"
        ? "corrected"
        : "open";
  const lastWindow = windows[windows.length - 1] || null;
  const effectiveShort = effective.measurement.is_short === true || lastWindow?.is_short === true;
  const unresolved = status !== "withdrawn" && (
    effectiveShort || effective.measurement.disposition === "unresolved"
  );
  const confirmedPrior = firstConfirmedPrior(ids, changes);
  return {
    episode_id: `episode:${origin.request_id}`,
    request_ids: ids,
    status,
    unresolved,
    original_finding: {
      request_id: publication.request_id,
      observed_at: publication.observed_at,
      kind: publication.kind,
      disposition: publication.measurement.disposition,
      publication_day: publication.measurement.publication_day,
      deadline_day: publication.measurement.deadline_day,
      days: publication.measurement.days,
      band: publication.measurement.band,
      is_short: publication.measurement.is_short,
      is_measured: publication.measurement.is_measured,
    },
    effective: {
      request_id: effective.request_id,
      observed_at: effective.observed_at,
      kind: effective.kind,
      disposition: effective.measurement.disposition,
      publication_day: effective.measurement.publication_day,
      deadline_day: effective.measurement.deadline_day,
      days: effective.measurement.days,
      band: effective.measurement.band,
      is_short: effective.measurement.is_short,
      is_measured: effective.measurement.is_measured,
    },
    replacement_windows: windows,
    versions: mapPublic(all),
    registration_by_request: registrationMap(ids, links),
    comments: { status: "unknown", basis: "unavailable" },
    earlier_coverage: confirmedPrior
      ? {
        status: "confirmed",
        basis: "explicit_predecessor",
        prior_request_id: confirmedPrior.prior_request_id,
      }
      : { status: "unknown", basis: "unavailable", prior_request_id: null },
  };
}

function episodesFrom(groups, versions, changes, links) {
  const episodes = [];
  for (const memberIds of groups.values()) {
    episodes.push(buildEpisode(memberIds, versions, changes, links));
  }
  return episodes;
}

function buildEpisodes(versions, parent, changes, links) {
  return episodesFrom(groupsFrom(requestIdsOf(versions), parent), versions, changes, links);
}

function acceptedLink(link, fallbackObservedAt, asOf) {
  if (!link || link.exact !== true || link.status !== "accepted") return null;
  const requestId = clean(link.request_id);
  const registrationId = clean(link.registration_id);
  const observedAt = clean(link.observed_at) || fallbackObservedAt;
  if (!requestId || !registrationId || !OBSERVED_AT_RE.test(observedAt)) return null;
  if (asOf != null && observedAt > asOf) return null;
  return { request_id: requestId, registration_id: registrationId, observed_at: observedAt };
}

function absorbLinks(target, list, fallback, asOf) {
  for (const link of list || []) {
    const accepted = acceptedLink(link, fallback, asOf);
    if (accepted) target.push(accepted);
  }
}

function collectRegistrationLinks(rows, extraLinks, asOf) {
  const links = [];
  for (const row of rows) absorbLinks(links, row.registration_links, row.observed_at, asOf);
  absorbLinks(links, Array.isArray(extraLinks) ? extraLinks : [], "", asOf);
  return links;
}

function anyPromise(list) {
  for (const version of list) {
    if (agencyPromise(noticeCorpus(version.notice))) return true;
  }
  return false;
}

function anyExplicit(list) {
  for (const version of list) {
    if (version.predecessor) return true;
  }
  return false;
}

function representative(requestId, list) {
  const first = list[0];
  return {
    request_id: requestId,
    observed_at: first.observed_at,
    epin: epinKey(first.notice),
    vendor: vendorKey(first.notice),
    body_hash: first.body_hash,
    promise: anyPromise(list),
    explicit: anyExplicit(list),
  };
}

function representativesOf(versions) {
  const reps = [];
  for (const [requestId, list] of versions.entries()) reps.push(representative(requestId, list));
  return reps;
}

function compareRep(left, right) {
  return compareText(left.observed_at, right.observed_at)
    || compareText(left.request_id, right.request_id);
}

function sameComponent(parent, left, right) {
  return findRoot(parent, left) === findRoot(parent, right);
}

function recordKey(index, rep, matches, parent, reason, key) {
  if (!key) return;
  const priors = index.get(key) || [];
  for (const prior of priors) {
    if (sameComponent(parent, rep.request_id, prior.request_id)) continue;
    matches.push(heldMatch(rep.request_id, rep.observed_at, prior.request_id, reason));
  }
  priors.push(rep);
  index.set(key, priors);
}

function promiseMatch(rep, reps) {
  if (!rep.promise || rep.explicit) return null;
  const hints = [];
  for (const other of reps) {
    if (other.request_id === rep.request_id) continue;
    const sharedEpin = rep.epin && rep.epin === other.epin;
    const sharedVendor = rep.vendor && rep.vendor === other.vendor;
    if (sharedEpin || sharedVendor) hints.push(other);
  }
  return heldMatch(
    rep.request_id,
    rep.observed_at,
    hints.length === 1 ? hints[0].request_id : null,
    "agency_promise",
  );
}

function weakMatches(reps, parent) {
  const ordered = orderedBy(reps, compareRep);
  const byEpin = new Map();
  const byVendor = new Map();
  const byBody = new Map();
  const matches = [];
  for (const rep of ordered) {
    recordKey(byEpin, rep, matches, parent, "epin_alone", rep.epin);
    recordKey(byVendor, rep, matches, parent, "similar_name", rep.vendor);
    recordKey(byBody, rep, matches, parent, "repeated_body_without_explicit_link", rep.body_hash);
    const promise = promiseMatch(rep, ordered);
    if (promise) matches.push(promise);
  }
  return matches;
}

function matchKey(match) {
  return [
    match.candidate_request_id,
    match.candidate_observed_at,
    match.potential_prior_request_id,
    match.reason,
  ].join("|");
}

function uniqueMatches(matches) {
  const seen = new Set();
  const unique = [];
  if (!matches.length) return unique;
  for (let index = 0; index < matches.length; index += 1) {
    const key = matchKey(matches[index]);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(matches[index]);
    }
    if (index + 1 === matches.length) return unique;
  }
}

function compareChange(left, right) {
  return compareText(left.successor_observed_at, right.successor_observed_at)
    || compareText(left.successor_request_id, right.successor_request_id)
    || compareText(left.prior_request_id, right.prior_request_id)
    || compareText(left.relation, right.relation);
}

function compareMatch(left, right) {
  return compareText(left.candidate_request_id, right.candidate_request_id)
    || compareText(left.potential_prior_request_id, right.potential_prior_request_id)
    || compareText(left.reason, right.reason);
}

function countEpisodes(episodes) {
  let versionCount = 0;
  let unresolvedEpisodeCount = 0;
  for (const episode of episodes) {
    versionCount += episode.versions.length;
    if (episode.unresolved) unresolvedEpisodeCount += 1;
  }
  return { versionCount, unresolvedEpisodeCount };
}

function finish(asOf, episodes, lineageChanges, unresolvedMatches, reprintCount) {
  const episodeList = orderedBy(episodes, (left, right) => compareText(left.episode_id, right.episode_id));
  const changes = orderedBy(lineageChanges, compareChange);
  const matches = orderedBy(unresolvedMatches, compareMatch);
  const counts = countEpisodes(episodeList);
  return {
    schema_version: COMMENT_WINDOW_HISTORY_SCHEMA,
    as_of: asOf,
    episodes: episodeList,
    lineage_changes: changes,
    unresolved_matches: matches,
    summary: {
      confirmed_chain_count: episodeList.length,
      unresolved_episode_count: counts.unresolvedEpisodeCount,
      version_count: counts.versionCount,
      reprint_count: reprintCount,
      lineage_change_count: changes.length,
      unresolved_match_count: matches.length,
    },
  };
}

/**
 * Build the evidence history visible at `options.asOf`.
 * Observations at a later instant are omitted, so an earlier snapshot cannot
 * see a correction that had not been observed yet.
 *
 * @param {Array<{observed_at: string, notice: object, registration_links?: object[]}>} observations
 * @param {{asOf?: string|null, registrationLinks?: object[]}} [options]
 */
export function buildCommentWindowHistory(observations = [], options = {}) {
  const asOf = options.asOf ?? null;
  if (asOf != null && !OBSERVED_AT_RE.test(String(asOf))) {
    throw new Error("asOf must be a UTC timestamp YYYY-MM-DDTHH:mm:ss.sssZ");
  }
  const prepared = prepareAll(observations, asOf);
  const ordered = orderedBy(prepared.rows, comparePrepared);
  const collapsed = collapseVersions(ordered);
  const parent = assignParents(requestIdsOf(collapsed.versions));
  const linked = collectLineage(collapsed.versions, parent);
  const registrationLinks = collectRegistrationLinks(ordered, options.registrationLinks, asOf);
  const episodes = buildEpisodes(collapsed.versions, parent, linked.changes, registrationLinks);
  const matches = weakMatches(representativesOf(collapsed.versions), parent);
  const unresolved = uniqueMatches([
    ...prepared.unresolved,
    ...linked.unresolved,
    ...matches,
  ]);
  return finish(asOf, episodes, linked.changes, unresolved, collapsed.reprints);
}
