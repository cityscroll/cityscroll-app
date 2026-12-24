// Lineage of proposed-contract comment notices. Versions stay retained when a
// source cursor would skip them, and a later notice joins an earlier one only
// through an explicit predecessor reference.

import test from "node:test";
import assert from "node:assert/strict";
import {
  COMMENT_WINDOW_HISTORY_SCHEMA,
  buildCommentWindowHistory,
  noticeContentHash,
} from "../warehouse/lib/comment_window_history.mjs";

const TIMELY = "20260601001";
const REOPENING = "20260604002";
const CORRECTION = "20260608003";
const WITHDRAWAL = "20260609004";
const OTHER_PROPOSAL = "20260520007";
const SHARED_PIN_PROPOSAL = "20260501005";
const SIMILAR_NAME = "20260615008";
const EPIN_ONLY = "20260616009";
const PROMISE = "20260617010";
const CORRECTION_OF_OTHER = "20260618011";

function notice(overrides = {}) {
  return {
    agency_name: "Department of Parks and Recreation",
    section_name: "Public Comment on Contract Awards",
    type_of_notice_description: "Notice",
    vendor_name: "Harbor Classroom Inc",
    pin: "84626L0001001",
    contract_amount: "$250,000",
    ...overrides,
  };
}

function commentText(pin, when, extra = "") {
  return "This is a notice seeking comments about the proposed contract below. "
    + `E-PIN: ${pin}. Comments must be submitted by 10:00 A.M. on ${when} `
    + `to comments@parks.nyc.gov.${extra ? ` ${extra}` : ""}`;
}

function observation(observedAt, noticeBody, links = []) {
  return {
    observed_at: observedAt,
    notice: noticeBody,
    registration_links: links,
  };
}

function chainObservations() {
  const timely = notice({
    request_id: TIMELY,
    start_date: "2026-06-01",
    issue_date: "2026-06-01",
    notice_text: commentText("84626L0001001", "Friday, June 12, 2026"),
  });
  const edited = notice({
    ...timely,
    notice_text: commentText(
      "84626L0001001",
      "Friday, June 12, 2026",
      "Questions may be directed to the agency counsel.",
    ),
  });
  return [
    observation("2026-06-01T15:00:00.000Z", timely, [{
      request_id: TIMELY,
      registration_id: "CT1-846-2026-0001",
      status: "accepted",
      exact: true,
      observed_at: "2026-06-01T15:00:00.000Z",
    }]),
    observation("2026-06-02T15:00:00.000Z", { ...timely }),
    observation("2026-06-03T15:00:00.000Z", edited),
    observation("2026-06-04T15:00:00.000Z", notice({
      request_id: REOPENING,
      start_date: "2026-06-04",
      issue_date: "2026-06-04",
      notice_text: commentText("84626L0001001", "Thursday, June 18, 2026"),
      explicit_predecessor: { request_id: TIMELY, relation: "reopening" },
    }), [{
      request_id: REOPENING,
      registration_id: "CT1-should-not-count",
      status: "accepted",
      exact: false,
    }]),
    observation("2026-06-08T15:00:00.000Z", notice({
      request_id: CORRECTION,
      start_date: "2026-06-08",
      issue_date: "2026-06-08",
      notice_text: commentText("84626L0001001", "Wednesday, June 10, 2026"),
      explicit_predecessor: { request_id: REOPENING, relation: "correction" },
    })),
    observation("2026-06-09T15:00:00.000Z", notice({
      request_id: WITHDRAWAL,
      start_date: "2026-06-09",
      issue_date: "2026-06-09",
      notice_text: "The agency withdraws the proposed contract comment period for E-PIN 84626L0001001.",
      explicit_predecessor: { request_id: CORRECTION, relation: "withdrawal" },
    })),
  ];
}

function boundaryObservations() {
  return [
    observation("2026-05-01T15:00:00.000Z", notice({
      request_id: SHARED_PIN_PROPOSAL,
      start_date: "2026-05-01",
      issue_date: "2026-05-01",
      vendor_name: "West Side Clinics Inc",
      pin: "99926L0004004",
      notice_text: commentText("99926L0004004", "Friday, May 15, 2026"),
    })),
    observation("2026-05-20T15:00:00.000Z", notice({
      request_id: OTHER_PROPOSAL,
      start_date: "2026-05-20",
      issue_date: "2026-05-20",
      vendor_name: "North River Tutors LLC",
      pin: "85826L0002002",
      notice_text: commentText("85826L0002002", "Wednesday, June 3, 2026"),
    }), [{
      request_id: OTHER_PROPOSAL,
      registration_id: "CT1-858-2026-0007",
      status: "accepted",
      exact: true,
      observed_at: "2026-05-20T15:00:00.000Z",
    }]),
    observation("2026-06-15T15:00:00.000Z", notice({
      request_id: SIMILAR_NAME,
      start_date: "2026-06-15",
      issue_date: "2026-06-15",
      vendor_name: "North River Tutors LLC",
      pin: "85826L0002999",
      notice_text: commentText("85826L0002999", "Monday, June 29, 2026"),
    })),
    observation("2026-06-16T15:00:00.000Z", notice({
      request_id: EPIN_ONLY,
      start_date: "2026-06-16",
      issue_date: "2026-06-16",
      vendor_name: "Different Vendor Partners",
      pin: "85826L0002002",
      notice_text: commentText("85826L0002002", "Tuesday, June 30, 2026"),
    })),
    observation("2026-06-17T15:00:00.000Z", notice({
      request_id: PROMISE,
      start_date: "2026-06-17",
      issue_date: "2026-06-17",
      vendor_name: "Unrelated Workshop Cooperative",
      pin: "11126L0003003",
      notice_text: `${commentText("11126L0003003", "Wednesday, July 1, 2026")} The agency will correct the earlier notice.`,
    })),
    observation("2026-06-18T15:00:00.000Z", notice({
      request_id: CORRECTION_OF_OTHER,
      start_date: "2026-06-18",
      issue_date: "2026-06-18",
      vendor_name: "West Side Clinics Inc",
      pin: "99926L0004004",
      notice_text: commentText("99926L0004004", "Friday, June 19, 2026"),
      explicit_predecessor: { request_id: OTHER_PROPOSAL, relation: "correction" },
    })),
  ];
}

function episodeFor(history, requestId) {
  return history.episodes.find((episode) => episode.request_ids.includes(requestId));
}

function assertNoNegativeInferences(history) {
  const serialized = JSON.stringify(history);
  assert.equal(serialized.includes("not_registered"), false);
  assert.equal(serialized.includes("no_comments"), false);
  assert.equal(serialized.includes("no_earlier_coverage"), false);
  assert.equal(serialized.includes("absence_of_comments"), false);
  for (const episode of history.episodes) {
    assert.equal(episode.comments.status, "unknown");
    assert.notEqual(episode.earlier_coverage.status, "none");
    for (const registration of Object.values(episode.registration_by_request)) {
      assert.notEqual(registration.status, "not_registered");
    }
  }
}

test("a confirmed chain keeps one episode across reprint, edit, reopening, short correction, and withdrawal", () => {
  const observations = chainObservations();
  const published = buildCommentWindowHistory(observations, { asOf: "2026-06-01T15:00:00.000Z" });
  assert.equal(published.schema_version, COMMENT_WINDOW_HISTORY_SCHEMA);
  assert.equal(published.summary.confirmed_chain_count, 1);
  assert.equal(published.summary.unresolved_episode_count, 0);
  assert.equal(published.episodes[0].original_finding.days, 11);
  assert.equal(published.episodes[0].original_finding.is_short, false);
  assert.equal(published.episodes[0].earlier_coverage.status, "unknown");
  assert.equal(published.episodes[0].registration_by_request[TIMELY].status, "accepted");
  assert.equal(published.episodes[0].registration_by_request[TIMELY].registration_id, "CT1-846-2026-0001");

  const reprinted = buildCommentWindowHistory(observations, { asOf: "2026-06-02T15:00:00.000Z" });
  assert.equal(reprinted.summary.version_count, 1);
  assert.equal(reprinted.summary.reprint_count, 1);
  assert.equal(reprinted.summary.confirmed_chain_count, 1);
  assert.deepEqual(reprinted.episodes[0].versions[0].reprint_observed_at, ["2026-06-02T15:00:00.000Z"]);

  const edited = buildCommentWindowHistory(observations, { asOf: "2026-06-03T15:00:00.000Z" });
  assert.equal(edited.summary.version_count, 2);
  assert.equal(edited.summary.confirmed_chain_count, 1);
  const edit = edited.episodes[0].versions[1];
  assert.equal(edit.kind, "same_id_edit");
  assert.equal(edit.ordering.start_date, "2026-06-01");
  assert.equal(edit.ordering.request_id, TIMELY);
  assert.equal(edit.ordering.unchanged_from_previous_version, true);
  assert.equal(edited.episodes[0].original_finding.days, 11);
  assert.equal(edited.episodes[0].original_finding.observed_at, "2026-06-01T15:00:00.000Z");
  assert.notEqual(edit.version_hash, edited.episodes[0].versions[0].version_hash);

  const reopened = buildCommentWindowHistory(observations, { asOf: "2026-06-04T15:00:00.000Z" });
  assert.equal(reopened.summary.confirmed_chain_count, 1);
  assert.equal(reopened.summary.unresolved_episode_count, 0);
  assert.equal(reopened.episodes[0].status, "reopened");
  assert.equal(reopened.episodes[0].effective.kind, "reopening");
  assert.equal(reopened.episodes[0].effective.days, 14);
  assert.equal(reopened.episodes[0].effective.is_short, false);
  assert.equal(reopened.episodes[0].original_finding.days, 11);
  assert.deepEqual(
    reopened.episodes[0].request_ids,
    [TIMELY, REOPENING].sort(),
  );
  assert.equal(reopened.lineage_changes.length, 1);
  assert.equal(reopened.lineage_changes[0].evidence, "explicit_predecessor");
  assert.equal(reopened.lineage_changes[0].relation, "reopening");
  assert.equal(reopened.episodes[0].replacement_windows[0].days, 14);
  assert.equal(reopened.episodes[0].registration_by_request[REOPENING].status, "unknown");
  assert.equal(reopened.episodes[0].registration_by_request[REOPENING].basis, "exact_link_not_supplied");

  const corrected = buildCommentWindowHistory(observations, { asOf: "2026-06-08T15:00:00.000Z" });
  assert.equal(corrected.summary.confirmed_chain_count, 1);
  assert.equal(corrected.summary.unresolved_episode_count, 1);
  assert.equal(corrected.episodes[0].unresolved, true);
  assert.equal(corrected.episodes[0].status, "corrected");
  assert.equal(corrected.episodes[0].effective.is_short, true);
  assert.equal(corrected.episodes[0].effective.days, 2);
  assert.equal(corrected.episodes[0].original_finding.days, 11);
  assert.equal(corrected.episodes[0].original_finding.observed_at, "2026-06-01T15:00:00.000Z");
  assert.equal(corrected.summary.version_count, 4);
  const shortWindow = corrected.episodes[0].replacement_windows.at(-1);
  assert.equal(shortWindow.relation, "correction");
  assert.equal(shortWindow.is_short, true);
  assert.equal(shortWindow.days, 2);
  assert.equal(corrected.summary.unresolved_match_count, 0);

  const withdrawn = buildCommentWindowHistory(observations, { asOf: "2026-06-09T15:00:00.000Z" });
  assert.equal(withdrawn.summary.confirmed_chain_count, 1);
  assert.equal(withdrawn.summary.unresolved_episode_count, 0);
  assert.equal(withdrawn.episodes[0].status, "withdrawn");
  assert.equal(withdrawn.episodes[0].original_finding.days, 11);
  assert.equal(withdrawn.episodes[0].effective.kind, "withdrawal");
  assert.equal(withdrawn.summary.unresolved_episode_count, withdrawn.episodes.filter((episode) => episode.unresolved).length);
  assertNoNegativeInferences(withdrawn);
});

test("a promise, a similar name, or a shared E-PIN does not prove a correction", () => {
  const history = buildCommentWindowHistory(boundaryObservations());
  assertNoNegativeInferences(history);

  const linked = history.lineage_changes.filter((change) => change.successor_request_id === CORRECTION_OF_OTHER);
  assert.equal(linked.length, 1);
  assert.equal(linked[0].prior_request_id, OTHER_PROPOSAL);
  assert.equal(linked[0].relation, "correction");
  assert.equal(linked[0].evidence, "explicit_predecessor");

  const corrected = episodeFor(history, CORRECTION_OF_OTHER);
  const lookalike = episodeFor(history, SHARED_PIN_PROPOSAL);
  assert.notEqual(corrected.episode_id, lookalike.episode_id);
  assert.equal(corrected.request_ids.includes(OTHER_PROPOSAL), true);
  assert.equal(corrected.request_ids.includes(SHARED_PIN_PROPOSAL), false);
  assert.equal(corrected.unresolved, true);
  assert.equal(lookalike.unresolved, false);
  assert.equal(corrected.registration_by_request[OTHER_PROPOSAL].status, "accepted");
  assert.equal(lookalike.registration_by_request[SHARED_PIN_PROPOSAL].status, "unknown");
  assert.equal(lookalike.earlier_coverage.status, "unknown");
  assert.equal(episodeFor(history, PROMISE).earlier_coverage.status, "unknown");

  const matches = history.unresolved_matches;
  assert.equal(matches.every((match) => match.proves_correction === false), true);
  assert.equal(matches.some((match) => (
    match.reason === "similar_name"
    && match.candidate_request_id === SIMILAR_NAME
    && match.potential_prior_request_id === OTHER_PROPOSAL
  )), true);
  assert.equal(matches.some((match) => (
    match.reason === "epin_alone"
    && match.candidate_request_id === EPIN_ONLY
    && match.potential_prior_request_id === OTHER_PROPOSAL
  )), true);
  assert.equal(matches.some((match) => (
    match.reason === "epin_alone"
    && match.candidate_request_id === CORRECTION_OF_OTHER
    && match.potential_prior_request_id === SHARED_PIN_PROPOSAL
  )), true);
  assert.equal(matches.some((match) => (
    match.reason === "agency_promise"
    && match.candidate_request_id === PROMISE
    && match.proves_correction === false
  )), true);
  assert.equal(history.lineage_changes.some((change) => (
    change.successor_request_id === SIMILAR_NAME
    || change.successor_request_id === EPIN_ONLY
    || change.successor_request_id === PROMISE
    || change.prior_request_id === SHARED_PIN_PROPOSAL
  )), false);

  const chainsTouchingCorrection = history.episodes.filter((episode) => (
    episode.request_ids.includes(CORRECTION_OF_OTHER) || episode.request_ids.includes(OTHER_PROPOSAL)
  ));
  assert.equal(chainsTouchingCorrection.length, 1);
  assert.equal(history.summary.unresolved_episode_count, history.episodes.filter((episode) => episode.unresolved).length);
});

test("shuffled duplicates replay one canonical history, and an earlier snapshot misses the later correction", () => {
  const observations = [...chainObservations(), ...boundaryObservations()];
  const canonical = buildCommentWindowHistory(observations);
  const duplicated = [...observations, ...observations.map((row) => ({
    observed_at: row.observed_at,
    notice: { ...row.notice },
    registration_links: row.registration_links.map((link) => ({ ...link })),
  }))];
  let seed = 0xC0FFEE;
  const shuffled = [...duplicated];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const swap = seed % (index + 1);
    [shuffled[index], shuffled[swap]] = [shuffled[swap], shuffled[index]];
  }
  assert.deepEqual(buildCommentWindowHistory(shuffled), canonical);
  assert.deepEqual(buildCommentWindowHistory([...observations].reverse()), canonical);

  const beforeCorrection = buildCommentWindowHistory(observations, { asOf: "2026-06-04T16:00:00.000Z" });
  const visibleIds = beforeCorrection.episodes.flatMap((episode) => episode.versions.map((version) => version.request_id));
  assert.equal(visibleIds.includes(CORRECTION), false);
  assert.equal(visibleIds.includes(CORRECTION_OF_OTHER), false);
  assert.equal(beforeCorrection.lineage_changes.some((change) => change.relation === "correction"), false);
  assert.equal(episodeFor(beforeCorrection, TIMELY).effective.kind, "reopening");
  assert.equal(episodeFor(beforeCorrection, TIMELY).original_finding.days, canonical && episodeFor(canonical, TIMELY).original_finding.days);

  assert.ok(canonical.lineage_changes.length > 0);
  assert.ok(canonical.unresolved_matches.length > 0);
  const confirmedPairs = new Set(canonical.lineage_changes.map((change) => (
    `${change.successor_request_id}|${change.prior_request_id}`
  )));
  for (const match of canonical.unresolved_matches) {
    assert.equal(match.proves_correction, false);
    if (!match.potential_prior_request_id) continue;
    assert.equal(confirmedPairs.has(`${match.candidate_request_id}|${match.potential_prior_request_id}`), false);
  }
  assert.notEqual(canonical.lineage_changes, canonical.unresolved_matches);
  assertNoNegativeInferences(canonical);
  const timely = observations[0].notice;
  const spaced = noticeContentHash({ ...timely, notice_text: `${timely.notice_text}   ` });
  assert.equal(spaced.version_hash, noticeContentHash(timely).version_hash);
  assert.equal(spaced.body_hash, noticeContentHash({ ...timely, request_id: "other-request" }).body_hash);
  const whitespaceReprint = buildCommentWindowHistory([
    observations[0],
    observation("2026-06-01T18:00:00.000Z", { ...timely, notice_text: `${timely.notice_text}   ` }),
  ]);
  assert.equal(whitespaceReprint.summary.version_count, 1);
  assert.equal(whitespaceReprint.summary.reprint_count, 1);
  assert.equal(whitespaceReprint.summary.confirmed_chain_count, 1);
});
