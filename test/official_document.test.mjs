import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { gunzipSync } from "node:zlib";

import { detectNodePageCruft } from "../site/civic_document_chrome.mjs";
import { buildCommunityBoardGeography } from "../site/community_board_geography.mjs";
import {
  OFFICIAL_DOCUMENT_MAX_BYTES,
  OFFICIAL_DOCUMENT_SCHEMA,
  OFFICIAL_DOCUMENT_VISIBLE_VOTES,
  buildOfficialDocumentView,
  communityBoardsForCouncilDistrict,
  normalizeOfficialId,
  officialDocumentPath,
  renderOfficialDocument,
  sittingCouncilMemberIds,
} from "../site/official_document.mjs";
import edgeWorker, { edgeRequestKind } from "../site/pages_edge.mjs";
import { buildPersonVotesLookup } from "../site/person_votes.mjs";
import { appendTraversalHop } from "../site/traversal_path.mjs";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url));
const json = (rel) => JSON.parse(read(rel));

// Committed materializations: the member list and the roll-call rows are the
// repository's own snapshots; the committee graph is the retained co-service
// fixture; the overlay is rebuilt from the committed boundaries.
const people = json("worker/src/data/person_hub_lookup.json");
const committeeGraph = JSON.parse(gunzipSync(read("test/fixtures/committee-co-service/committee_graph_lookup.json.gz")));
const personVotes = buildPersonVotesLookup(json("site/data/people_domain_observations.json"));
const geography = buildCommunityBoardGeography({
  sourceRegistry: json("site/data/non_council_outcome_sources/source_registry.json"),
  boundaries: json("site/data/district_boundaries.json"),
  observedAt: "2026-08-12T00:00:00.000Z",
});
const lookups = { people, committeeGraph, personVotes, geography };
const sitting = sittingCouncilMemberIds(people);
const bytes = (html) => Buffer.byteLength(html, "utf8");

test("official ids are exact numeric person ids only", () => {
  assert.equal(normalizeOfficialId("7801"), "7801");
  assert.equal(normalizeOfficialId("official:7801"), "7801");
  assert.equal(normalizeOfficialId("christopher-marte"), "");
  assert.equal(normalizeOfficialId("7801a"), "");
  assert.equal(officialDocumentPath("7801"), "/officials/7801/");
  assert.equal(buildOfficialDocumentView("Christopher Marte", lookups), null);
  assert.equal(buildOfficialDocumentView("999999999", lookups), null);
  // A list row filed under a different id than its own is never served.
  const crossed = { ...people, by_person_id: { 7801: { ...people.by_person_id["7801"], person_id: "7802" } } };
  assert.equal(buildOfficialDocumentView("7801", { ...lookups, people: crossed }), null);
});

test("coverage gate: every sitting member renders a bounded static document with a district card", () => {
  // Population properties over the materialized member list, not named records.
  assert.ok(sitting.length >= 45 && sitting.length <= 51, `sitting members: ${sitting.length}`);
  const districts = new Set();
  let withBoards = 0;
  let withCommittees = 0;
  let withColleagues = 0;
  let withVotes = 0;
  let largest = 0;
  for (const id of sitting) {
    const view = buildOfficialDocumentView(id, lookups);
    assert.equal(view?.schema, OFFICIAL_DOCUMENT_SCHEMA, id);
    assert.equal(view.sitting, true, id);
    assert.ok(view.district, `district for ${id}`);
    assert.equal(districts.has(view.district.district), false, `one member per district: ${view.district.district}`);
    districts.add(view.district.district);
    const html = renderOfficialDocument(view, { currentHref: `https://cityscroll.org/officials/${id}/` });
    largest = Math.max(largest, bytes(html));
    assert.ok(bytes(html) <= OFFICIAL_DOCUMENT_MAX_BYTES, `${id}: ${bytes(html)} bytes`);
    assert.deepEqual(detectNodePageCruft(html), [], id);
    assert.match(html, new RegExp(`data-civic-object-kind="official" data-official-id="${id}"`));
    assert.match(html, /data-official-governance="1"/);
    assert.match(html, new RegExp(`href="/districts/council/${view.district.district}/digest/"`));
    // No application shell, script or client-side data fetch in the document.
    assert.doesNotMatch(html, /<script|id="entityview"|person_hub_lookup/);
    if (view.community_boards.length) {
      withBoards += 1;
      assert.match(html, /href="\/community-boards\/[a-z-]+-cb-\d{2}\/"/);
    }
    if (view.committees.length) withCommittees += 1;
    if (view.colleagues.length) withColleagues += 1;
    if (view.vote_count > 0) withVotes += 1;
    else assert.match(html, /data-official-votes-state="unstated"/);
  }
  assert.equal(districts.size, sitting.length);
  assert.equal(withBoards, sitting.length, "every Council district overlaps at least one community board");
  // The retained committee graph is a partial fixture, so these are floors on
  // the fixture rather than a census of the live graph.
  const represented = new Set(committeeGraph.public_edges.map((edge) => edge.from.replace(/^official:/, "")));
  assert.ok(withCommittees >= sitting.filter((id) => represented.has(id)).length * 0.8, `committees: ${withCommittees}`);
  assert.ok(withColleagues >= 1, `co-service: ${withColleagues}`);
  assert.ok(withVotes >= 1, "the committed roll-call rows reach at least one sitting member");
  assert.ok(largest > 2_000);
});

test("every sitting member with rows in the current roll-call tranche shows recorded votes on the served lookup", () => {
  const tranche = json("site/data/people_domain_observations.json");
  const servedVotes = JSON.parse(readFileSync(new URL("../site/data/person_votes_lookup.json", import.meta.url), "utf8"));
  const tranchePersonIds = new Set(
    (tranche.rows || [])
      .map((row) => normalizeOfficialId(row?.person_id))
      .filter(Boolean),
  );
  const expected = sitting.filter((id) => tranchePersonIds.has(id));
  assert.ok(expected.length >= 45, `sitting members with roll-call rows: ${expected.length}`);
  const missing = [];
  let showing = 0;
  for (const id of expected) {
    const view = buildOfficialDocumentView(id, { ...lookups, personVotes: servedVotes });
    const html = renderOfficialDocument(view);
    const showsVote = (view?.vote_count || 0) > 0
      && /data-official-votes-state="recorded"/.test(html)
      && /data-official-votes="[1-9]\d*"/.test(html);
    if (showsVote) showing += 1;
    else missing.push(id);
  }
  assert.equal(
    showing,
    expected.length,
    `sitting members with tranche rows and a recorded vote on the served page: ${showing} of ${expected.length} (missing ${missing.join(",")})`,
  );
});

test("district card reads the overlay edges and never guesses when the overlay is unpublished", () => {
  const index = new Map();
  let pairs = 0;
  for (let district = 1; district <= 51; district += 1) {
    const boards = communityBoardsForCouncilDistrict(String(district), geography);
    pairs += boards.length;
    index.set(district, boards);
    assert.ok(boards.length >= 1, `district ${district}`);
  }
  assert.equal(pairs, geography.gate.observed_pair_count);
  assert.deepEqual(communityBoardsForCouncilDistrict("1", { ...geography, gate: { publication_allowed: false } }), []);
  assert.deepEqual(communityBoardsForCouncilDistrict("52", geography), []);
  assert.deepEqual(communityBoardsForCouncilDistrict("1", null), []);

  const id = sitting[0];
  const withoutOverlay = buildOfficialDocumentView(id, { ...lookups, geography: null });
  assert.deepEqual(withoutOverlay.community_boards, []);
  const html = renderOfficialDocument(withoutOverlay);
  assert.match(html, /data-official-governance="1"/);
  assert.doesNotMatch(html, /\/community-boards\//);
});

test("roll-call votes are bounded, exact-id only and honestly unstated when absent", () => {
  const voted = sitting.find((id) => personVotes.by_person_id[id]?.votes?.length > OFFICIAL_DOCUMENT_VISIBLE_VOTES);
  assert.ok(voted, "expected a sitting member with more votes than one page shows");
  const view = buildOfficialDocumentView(voted, lookups);
  assert.equal(view.votes.length, OFFICIAL_DOCUMENT_VISIBLE_VOTES);
  assert.equal(view.vote_count, personVotes.by_person_id[voted].votes.length);
  const allowed = new Set(personVotes.by_person_id[voted].votes.map((vote) => vote.vote));
  for (const vote of view.votes) assert.ok(allowed.has(vote.vote), vote.vote);
  const html = renderOfficialDocument(view);
  assert.match(html, new RegExp(`Showing ${OFFICIAL_DOCUMENT_VISIBLE_VOTES} of ${view.vote_count} recorded roll-call votes`));
  assert.match(html, new RegExp(`id="official-skim" href="/officials/${voted}/\\?tab=profile#official-skim"`));

  // Rows filed under another id are not this member's rows.
  const other = sitting.find((id) => id !== voted);
  assert.ok(other, "expected a second sitting member for the exact-id check");
  const withoutOther = {
    ...personVotes,
    by_person_id: { ...personVotes.by_person_id },
    ...(personVotes.member_vote_states
      ? { member_vote_states: { ...personVotes.member_vote_states } }
      : {}),
  };
  delete withoutOther.by_person_id[other];
  if (withoutOther.member_vote_states) delete withoutOther.member_vote_states[other];
  const misfiled = { ...personVotes, by_person_id: { [other]: personVotes.by_person_id[voted] } };
  assert.equal(buildOfficialDocumentView(other, { ...lookups, personVotes: misfiled }).vote_count, 0);
  const unstated = renderOfficialDocument(buildOfficialDocumentView(other, {
    ...lookups,
    personVotes: withoutOther,
  }));
  assert.match(unstated, /data-official-votes="0"/);
  assert.match(unstated, /It does not say how, or whether, this member voted\./);
  assert.doesNotMatch(unstated, /\b0 (?:recorded|roll-call) votes\b/);
});

test("session vote states keep recorded members, an unaffected member, and a completed collection with no roll call", () => {
  const canary = sitting[0];
  const second = sitting[1];
  const negative = sitting.find((id) => id !== canary && id !== second);
  const untouched = sitting.find((id) => id !== canary && id !== second && id !== negative);
  assert.ok(canary && second && negative && untouched);
  const vote = {
    vote: "Affirmative",
    matter_id: "77",
    matter_file: "Int 0001-2026",
    matter_title: "A fixture bill",
    event_id: "5000",
    event_item_id: "50001",
    event_date: "2026-03-01",
    agency_name: "City Council",
    action: "Approved",
  };
  const withoutUnrecorded = { ...personVotes.by_person_id };
  delete withoutUnrecorded[negative];
  delete withoutUnrecorded[untouched];
  const synthetic = {
    ...personVotes,
    by_person_id: {
      ...withoutUnrecorded,
      [canary]: {
        person_id: canary,
        person_name: people.by_person_id[canary].person_name,
        vote_count: 1,
        votes: [vote],
      },
      [second]: {
        person_id: second,
        person_name: people.by_person_id[second].person_name,
        vote_count: 1,
        votes: [{ ...vote, event_id: "5001", event_item_id: "50011", matter_id: "78", matter_file: "Int 0002-2026" }],
      },
    },
    member_vote_states: {
      [canary]: "recorded",
      [second]: "recorded",
      [negative]: "no_recorded_vote",
    },
  };
  const withStates = { ...lookups, personVotes: synthetic };
  const canaryHtml = renderOfficialDocument(buildOfficialDocumentView(canary, withStates));
  const secondHtml = renderOfficialDocument(buildOfficialDocumentView(second, withStates));
  const negativeHtml = renderOfficialDocument(buildOfficialDocumentView(negative, withStates));
  assert.match(canaryHtml, /data-official-votes-state="recorded"/);
  assert.match(canaryHtml, /Int 0001-2026/);
  assert.match(secondHtml, /data-official-votes-state="recorded"/);
  assert.match(secondHtml, /Int 0002-2026/);
  assert.match(negativeHtml, /data-official-votes-state="no_recorded_vote"/);
  assert.doesNotMatch(negativeHtml, /\b0 (?:recorded|roll-call) votes\b/);

  assert.equal(synthetic.by_person_id[untouched], undefined);
  const untouchedHtml = renderOfficialDocument(buildOfficialDocumentView(untouched, withStates));
  assert.match(untouchedHtml, /data-official-votes-state="unstated"/);

  const failed = {
    ...synthetic,
    by_person_id: { ...synthetic.by_person_id },
    member_vote_states: {},
    source_health: { status: "unavailable", credential: "LEGISTAR_API_TOKEN" },
  };
  delete failed.by_person_id[negative];
  const failedHtml = renderOfficialDocument(buildOfficialDocumentView(negative, { ...lookups, personVotes: failed }));
  assert.match(failedHtml, /data-official-votes-state="unavailable"/);
  assert.match(failedHtml, /LEGISTAR_API_TOKEN/);
  assert.doesNotMatch(failedHtml, /\b0 (?:recorded|roll-call) votes\b/);
  assert.equal(JSON.stringify(failed.source_health).includes("fixture-token"), false);
});

test("a member outside the sitting cohort gets no district card", () => {
  const former = Object.keys(people.by_person_id).find((id) => !sitting.includes(id));
  const view = buildOfficialDocumentView(former, lookups);
  assert.equal(view.sitting, false);
  assert.equal(view.district, null);
  const html = renderOfficialDocument(view);
  assert.doesNotMatch(html, /data-official-governance/);
  assert.match(html, /member record/);
  // Without a retrieval day the list cannot say who is sitting.
  assert.deepEqual(sittingCouncilMemberIds({ ...people, retrieved_at: null }), []);
});

function assetsFor(files) {
  return {
    async fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (Object.hasOwn(files, pathname)) {
        const body = files[pathname];
        return new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 });
      }
      return new Response("missing", { status: 404 });
    },
  };
}

test("edge serves /officials/<id>/ static-first and keeps the interactive profile behind its parameters", async () => {
  const shell = "<title>CityScroll</title><div id=\"entityview\">Profile</div>";
  const env = {
    ASSETS: assetsFor({
      "/": shell,
      "/data/person_hub_lookup.json": people,
      "/data/committee_graph_lookup.json": committeeGraph,
      "/data/person_votes_lookup.json": personVotes,
      "/data/community_board_geography_lookup.json": geography,
    }),
  };
  const id = sitting[0];
  assert.equal(edgeRequestKind(`https://cityscroll.org/officials/${id}/`), "entity");

  const response = await edgeWorker.fetch(new Request(`https://cityscroll.org/officials/${id}/`), env);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/html/);
  const html = await response.text();
  assert.match(html, new RegExp(`data-official-id="${id}"`));
  assert.match(html, new RegExp(`<link rel="canonical" href="https://cityscroll.org/officials/${id}/">`));
  assert.doesNotMatch(html, /id="entityview"/);
  assert.ok(bytes(html) <= OFFICIAL_DOCUMENT_MAX_BYTES);

  const head = await edgeWorker.fetch(new Request(`https://cityscroll.org/officials/${id}/`, { method: "HEAD" }), env);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");

  for (const query of ["?tab=profile", "?event=22526&notice=20260706036"]) {
    const interactive = await edgeWorker.fetch(new Request(`https://cityscroll.org/officials/${id}/${query}`), env);
    assert.equal(interactive.status, 200, query);
    assert.match(await interactive.text(), /id="entityview"/, query);
  }
  // An id the member list does not carry keeps the previous behaviour.
  const unknown = await edgeWorker.fetch(new Request("https://cityscroll.org/officials/999999999/"), env);
  assert.match(await unknown.text(), /id="entityview"/);
  // A missing member list degrades to the interactive profile, never an error.
  const degraded = await edgeWorker.fetch(
    new Request(`https://cityscroll.org/officials/${id}/`),
    { ASSETS: assetsFor({ "/": shell }) },
  );
  assert.equal(degraded.status, 200);
  assert.match(await degraded.text(), /id="entityview"/);

  // The traversal path a reader arrived with is carried by the back link.
  const walked = appendTraversalHop(`/officials/${id}/`, {
    source: { kind: "committee", id: "12", name: "Committee on General Welfare", href: "/committees/12/" },
    relation: "has member",
    destination: { kind: "official", id, name: "Member", href: `/officials/${id}/` },
  });
  const walk = new URL(walked.href, "https://cityscroll.org").search;
  assert.ok(walk.includes("walk="));
  const traversed = await edgeWorker.fetch(new Request(`https://cityscroll.org/officials/${id}/${walk}`), env);
  const traversedHtml = await traversed.text();
  assert.ok(traversedHtml.includes(`data-official-id="${id}"`), "traversal request stays static-first");
  assert.ok(/<a href="\/committees\/12\/[^"]*" data-route-back="traversal"/.test(traversedHtml), "back link returns along the traversal path");
});
