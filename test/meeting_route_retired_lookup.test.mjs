// The Pages deployment does not upload the legislative matter lookup: it is
// served from a pinned data-plane release. A published meeting must open
// whether or not that lookup can be read, and must never claim "no vote has
// followed" from a lookup it could not read.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import edgeWorker, { isMeetingDocumentHtml } from "../site/pages_edge.mjs";
import {
  LEGISLATIVE_MATTER_LOOKUP_LOADER_REQUIRED,
  LEGISLATIVE_MATTER_LOOKUP_UNREADABLE,
  ensureLegislativeMatterLookup,
  projectLegislativeHearingConsequence,
  resetLegislativeMatterLookupCache,
} from "../site/legislative_hearing_consequence.mjs";

const LOOKUP_PATH = "/data/legislative_matter_lookup.json";
const SCHEMA = "cityscroll.shared_meeting_read_model.v1";
const SHELL = "<!doctype html><html><head><title>CityScroll · track RFPs, rezonings, meetings</title></head><body></body></html>";
const NO_FOLLOW_UP = /No published amendment or vote on this matter has followed this hearing yet/;

// Fixture, not live data: the frozen two-appearance chain for matter 78605.
const lookupFixture = JSON.parse(
  readFileSync(new URL("./fixtures/legislative-matter-population/legislative_matter_lookup.json", import.meta.url), "utf8"),
);

const REQUEST_ID = "20260408025";
const MEETING_ID = `meeting:city_record:${REQUEST_ID}`;
const ROW = {
  source_system: "city_record",
  meeting_id: MEETING_ID,
  request_id: REQUEST_ID,
  title: "Subcommittee on Zoning and Franchises",
  agency: "City Council",
  event_date: "2026-04-22T11:00:00-04:00",
  decides: "Zoning, 147-14 Northern Boulevard Rezoning, Queens (C 220415 ZMQ).",
  council_hearing_kind: "land_use",
  meeting_outcome: {
    request_id: REQUEST_ID,
    snapshot_state: "present",
    event: {
      event_id: "any",
      name: "Subcommittee on Zoning and Franchises",
      date: "2026-04-22",
      url: "https://nyc.legistar.com/MeetingDetail.aspx?LEGID=any",
      documents: [],
    },
    matters: [{
      matter_id: "78605",
      matter_file: "LU 0056-2026",
      matter_url: "https://nyc.legistar.com/Gateway.aspx?M=L&ID=78605",
      title: "Zoning, 147-14 Northern Boulevard Rezoning, Queens (C 220415 ZMQ).",
      outcome: "Laid Over by Subcommittee",
    }],
    join: { matched: true, method: "exact_date_body_tokens" },
  },
};
const catalog = { schema: SCHEMA, version: 1, generated_at: "2026-12-01T12:00:00.000Z", rows: [ROW], hearings: [ROW] };

/** An artifact holding the meeting catalog and, per case, some answer for the lookup path. */
function artifact(lookupResponse) {
  return {
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === LOOKUP_PATH) return lookupResponse();
      if (pathname === "/data/shared_meeting_read_model.json") return Response.json(catalog);
      // Cloudflare Pages answers a path the artifact does not hold with the app shell.
      return new Response(SHELL, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
    },
  };
}

const absentAsShell = () => new Response(SHELL, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
const absentAs404 = () => new Response("Not found", { status: 404 });

async function openMeeting(env) {
  resetLegislativeMatterLookupCache();
  const response = await edgeWorker.fetch(
    new Request(`https://cityscroll.org/meetings/${encodeURIComponent(MEETING_ID)}/`),
    env,
  );
  const html = await response.text();
  return { response, html };
}

test.after(() => resetLegislativeMatterLookupCache());

for (const [label, lookupResponse] of [["the app shell", absentAsShell], ["a 404", absentAs404]]) {
  test(`a lookup the artifact answers with ${label} is read from the data plane and the meeting opens with its next event`, async () => {
    const calls = [];
    const { response, html } = await openMeeting({
      ASSETS: artifact(lookupResponse),
      DATA_PLANE_FETCH: async (url) => {
        const { pathname } = new URL(url);
        calls.push(pathname);
        return pathname === LOOKUP_PATH ? Response.json(lookupFixture) : new Response("missing", { status: 404 });
      },
    });
    assert.equal(response.status, 200);
    assert.equal(isMeetingDocumentHtml(html, MEETING_ID), true);
    assert.equal(calls.filter((path) => path === LOOKUP_PATH).length, 1);
    assert.match(html, /Next official event on this matter: Approved by Subcommittee/);
    assert.doesNotMatch(html, NO_FOLLOW_UP);
  });

  test(`a lookup the artifact answers with ${label} and the data plane cannot serve still opens the meeting, without next-event facts`, async () => {
    for (const dataPlane of [
      async () => new Response("unavailable", { status: 503 }),
      async () => { throw new Error("offline"); },
      async () => new Response(SHELL, { status: 200, headers: { "Content-Type": "text/html" } }),
      async () => Response.json({ schema: "something.else.v1" }),
    ]) {
      const { response, html } = await openMeeting({ ASSETS: artifact(lookupResponse), DATA_PLANE_FETCH: dataPlane });
      assert.equal(response.status, 200);
      assert.equal(isMeetingDocumentHtml(html, MEETING_ID), true);
      // The rest of the consequence block is drawn from the meeting record itself.
      assert.match(html, /data-legislative-hearing-consequence="1"/);
      assert.match(html, /Laid Over by Subcommittee/);
      // An unread lookup proves nothing about what followed the hearing.
      assert.doesNotMatch(html, /Next official event on this matter/);
      assert.doesNotMatch(html, NO_FOLLOW_UP);
    }
  });
}

test("a failed lookup read is retried by the next request instead of being remembered", async () => {
  let healthy = false;
  const env = {
    ASSETS: artifact(absentAsShell),
    DATA_PLANE_FETCH: async (url) => (healthy && new URL(url).pathname === LOOKUP_PATH
      ? Response.json(lookupFixture)
      : new Response("unavailable", { status: 503 })),
  };
  const first = await openMeeting(env);
  assert.equal(first.response.status, 200);
  assert.doesNotMatch(first.html, /Next official event on this matter/);
  healthy = true;
  const second = await edgeWorker.fetch(
    new Request(`https://cityscroll.org/meetings/${encodeURIComponent(MEETING_ID)}/`),
    env,
  );
  assert.equal(second.status, 200);
  assert.match(await second.text(), /Next official event on this matter: Approved by Subcommittee/);
});

test("a lookup the artifact does hold is used without a data-plane read", async () => {
  const calls = [];
  const { response, html } = await openMeeting({
    ASSETS: artifact(() => Response.json(lookupFixture)),
    DATA_PLANE_FETCH: async (url) => { calls.push(new URL(url).pathname); return new Response("missing", { status: 404 }); },
  });
  assert.equal(response.status, 200);
  assert.equal(calls.includes(LOOKUP_PATH), false);
  assert.match(html, /Next official event on this matter: Approved by Subcommittee/);
});

test("HEAD on a published meeting answers 200 when the lookup cannot be read", async () => {
  resetLegislativeMatterLookupCache();
  const response = await edgeWorker.fetch(
    new Request(`https://cityscroll.org/meetings/${encodeURIComponent(MEETING_ID)}/`, { method: "HEAD" }),
    { ASSETS: artifact(absentAsShell), DATA_PLANE_FETCH: async () => { throw new Error("offline"); } },
  );
  assert.equal(response.status, 200);
});

// ---- The loader contract the edge relies on ----

test("the lookup is read only through a caller-supplied loader", async () => {
  resetLegislativeMatterLookupCache();
  await assert.rejects(
    ensureLegislativeMatterLookup(),
    (error) => error instanceof TypeError && error.message === LEGISLATIVE_MATTER_LOOKUP_LOADER_REQUIRED,
  );
  const source = readFileSync(new URL("../site/legislative_hearing_consequence.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /import\s*\(/, "the module must not import the lookup, or anything else, on demand");
});

test("a loader that throws or returns another document rejects and is read again next time", async () => {
  resetLegislativeMatterLookupCache();
  let reads = 0;
  for (const load of [
    async () => { reads += 1; throw new Error("offline"); },
    async () => { reads += 1; return null; },
    async () => { reads += 1; return { schema: "something.else.v1", matters: {} }; },
    async () => { reads += 1; return { schema: "cityscroll.legislative_matter_lookup.v1", matters: [] }; },
  ]) {
    await assert.rejects(ensureLegislativeMatterLookup(load));
  }
  assert.equal(reads, 4);
  const loaded = await ensureLegislativeMatterLookup(async () => { reads += 1; return lookupFixture; });
  assert.equal(loaded, lookupFixture);
  // Once read, the document is kept: later calls do not read again.
  assert.equal(await ensureLegislativeMatterLookup(async () => { reads += 1; return null; }), lookupFixture);
  assert.equal(reads, 5);
});

test("concurrent requests share one in-flight read", async () => {
  resetLegislativeMatterLookupCache();
  let reads = 0;
  const load = async () => { reads += 1; await new Promise((resolve) => setImmediate(resolve)); return lookupFixture; };
  const [left, right] = await Promise.all([ensureLegislativeMatterLookup(load), ensureLegislativeMatterLookup(load)]);
  assert.equal(left, lookupFixture);
  assert.equal(right, lookupFixture);
  assert.equal(reads, 1);
});

test("an unread lookup projects its own state and needs no primed lookup", () => {
  resetLegislativeMatterLookupCache();
  const projection = projectLegislativeHearingConsequence(ROW, null, { lookupUnavailable: true });
  assert.equal(projection.state, "single");
  assert.equal(projection.next_event, null);
  assert.equal(projection.next_event_state, "lookup_unavailable");
  assert.equal(projection.process_position.label, "Laid Over by Subcommittee");
});
