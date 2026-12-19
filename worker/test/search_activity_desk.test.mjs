/**
 * Search activity inside the ordinary Product Activity desk journey (SAH-02).
 *
 * Every specimen here is a real receipt written by the SAH-01 intake, so these
 * tests exercise the same objects an operator would be reading in production.
 * The central claim under test is historical: what Product Activity shows is what
 * the reader saw when the search ran, not what the query would return today.
 *
 * verify: node --test worker/test/search_activity_desk.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { signToken } from "optin-token";

import {
  SEARCH_ACTIVITY_FAMILIES,
  SEARCH_EXECUTION_RECEIPT_SCHEMA,
  SEARCH_EXECUTION_V2_SCHEMA,
} from "../../capabilities/search_activity.mjs";
import {
  handleAdminSearchActivity,
  handleAdminSearchActivityExport,
  handleAdminStats,
} from "../src/admin.mjs";
import { handleSearchActivity } from "../src/search_activity.mjs";
import {
  SEARCH_ACTIVITY_KEY_PREFIX,
  VISITOR_COOKIE_NAME,
  WCW_SEARCH_EXPORT_MAX_LIMIT,
  buildWcwSearchExecutionRow,
  buildWcwSearchInteractionRow,
  insertWcwSearchExecution,
  insertWcwSearchInteraction,
} from "../src/lib/search_activity.mjs";
import {
  SEARCH_ACTIVITY_FILTER_KEYS,
  SEARCH_SESSION_FILTER_KEYS,
  orderSessionTimeline,
} from "../src/lib/search_activity_view.mjs";
import { withPinnedClock } from "../../test/helpers/test_clock.mjs";
import { deriveSubscriberId } from "../src/lib/subscriptions.mjs";
import { sessionPayload } from "../src/lib/session.mjs";

const INTAKE_URL = "https://api.cityscroll.org/search-activity";
const ORIGIN = "https://cityscroll.org";
const ADMIN_KEY = "admin-secret";
const TOKEN_SECRET = "token-secret-for-session-cookies-0123456789";
const CHROME_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const NOW = "2026-09-01T18:00:00Z";

function kv() {
  const store = new Map();
  return {
    store,
    get: async (key) => (store.has(key) ? store.get(key) : null),
    put: async (key, value) => { store.set(key, value); },
    list: async ({ prefix = "", limit = 1000 } = {}) => {
      const keys = [...store.keys()].filter((key) => key.startsWith(prefix)).sort();
      return { keys: keys.slice(0, limit).map((name) => ({ name })), list_complete: keys.length <= limit };
    },
  };
}

function deskEnv(overrides = {}) {
  return {
    ANALYTICS_ENVIRONMENT: "production",
    ADMIN_KEY,
    TOKEN_SECRET,
    ALERT_STATE: kv(),
    ...overrides,
  };
}

/** The `rats` specimen: one Contract and one Meeting, exactly as rendered. */
function ratsSubmission(overrides = {}) {
  return {
    schema: SEARCH_EXECUTION_RECEIPT_SCHEMA,
    occurred_at: "2026-09-01T12:00:00.000Z",
    query: { raw: "rats", normalized: "rats" },
    search_path: "/search/",
    scope: {},
    outcome: "matched",
    rendered_count: 2,
    family_counts: { contracts: 1, meetings: 1 },
    incomplete_families: [],
    results: [
      {
        reference: "procurement:rats-abatement-2026",
        entity_type: "procurement",
        family: "contracts",
        kind: "keyword",
        rank: 1,
        title: "Rodent (rats) abatement services",
        canonical_href: "/contracts/rats-abatement-2026",
      },
      {
        reference: "meeting:cb3-rats-hearing",
        entity_type: "meeting",
        family: "meetings",
        kind: "keyword",
        rank: 2,
        title: "Public hearing on rats and refuse",
        canonical_href: "/meetings/cb3-rats-hearing",
      },
    ],
    producers: { search_method: "keyword", search_schema: "cityscroll.keyword_search_response.v1" },
    ...overrides,
  };
}

const CB3_SUBMISSION = ratsSubmission({
  occurred_at: "2026-09-01T12:05:00.000Z",
  query: { raw: "CB3", normalized: "cb3" },
  outcome: "matched",
  rendered_count: 1,
  family_counts: { meetings: 1 },
  results: [{
    reference: "committee:manhattan-cb3",
    entity_type: "committee",
    family: "meetings",
    kind: "keyword",
    rank: 1,
    title: "Manhattan Community Board 3",
    canonical_href: "/community-boards/manhattan-cb3",
  }],
});

const EMPTY_SUBMISSION = ratsSubmission({
  occurred_at: "2026-09-01T12:10:00.000Z",
  query: { raw: "zzzz nothing here", normalized: "zzzz nothing here" },
  outcome: "empty",
  rendered_count: 0,
  family_counts: {},
  results: [],
});

const PARTIAL_SUBMISSION = ratsSubmission({
  occurred_at: "2026-09-01T12:15:00.000Z",
  query: { raw: "sidewalk shed", normalized: "sidewalk shed" },
  outcome: "partial",
  rendered_count: 1,
  family_counts: { contracts: 1 },
  incomplete_families: ["land", "meetings"],
  results: [{
    reference: "procurement:sidewalk-shed-inspection",
    entity_type: "procurement",
    family: "contracts",
    kind: "keyword",
    rank: 1,
    title: "Sidewalk shed inspection services",
    canonical_href: "/contracts/sidewalk-shed-inspection",
  }],
});

function intake(body, headers = {}) {
  return new Request(INTAKE_URL, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json", "User-Agent": CHROME_UA, ...headers },
    body: JSON.stringify(body),
  });
}

function visitorCookieFrom(response) {
  const values = response.headers.getSetCookie?.() || [response.headers.get("set-cookie")].filter(Boolean);
  const header = values.find((value) => value.startsWith(`${VISITOR_COOKIE_NAME}=`));
  return header ? header.slice(`${VISITOR_COOKIE_NAME}=`.length).split(";")[0] : null;
}

async function record(env, body, headers = {}) {
  const response = await handleSearchActivity(intake(body, headers), env);
  assert.equal(response.status, 202, "the specimen must be an accepted receipt");
  return response;
}

/** The ordinary operator journey: authenticated Product Activity, rendered. */
async function productActivity(env, query = "") {
  const response = await handleAdminStats(
    new Request(`https://api.cityscroll.org/admin/stats?key=${ADMIN_KEY}&view=html${query}`),
    env,
    { now: NOW },
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  return response.text();
}

async function readModel(env, query = "") {
  const response = await handleAdminSearchActivity(
    new Request(`https://api.cityscroll.org/admin/search-activity?key=${ADMIN_KEY}${query}`),
    env,
  );
  return { status: response.status, body: await response.json() };
}

/** Populate the store with the five commissioned specimens. */
async function seedSpecimens(env) {
  await record(env, ratsSubmission());
  await record(env, CB3_SUBMISSION);
  await record(env, EMPTY_SUBMISSION);
  await record(env, PARTIAL_SUBMISSION);
}

// ---- A1: the execution appears in the ordinary journey ----

test("a retained rats execution appears inside Product Activity with its stored facts", async () => {
  const env = deskEnv();
  await seedSpecimens(env);
  const html = await productActivity(env);

  assert.match(html, /<h1>Product activity<\/h1>/, "still the existing desk page");
  assert.match(html, /id="search-activity-heading">Search activity</, "a section, not a second dashboard");

  assert.match(html, /<h3>rats<\/h3>/, "the raw query the reader submitted");
  assert.match(html, /9\/1\/2026, 12:00:00\u202fPM UTC|9\/1\/2026, 12:00:00 PM UTC/, "the execution timestamp");
  assert.match(html, /All retained searches from this browser/, "a route into this browser's other executions");
  assert.match(html, />Matched</, "the stored terminal state");
  assert.match(html, /2 rows/, "the stored rendered count");
  assert.match(html, /All families complete/, "coverage state");
  assert.match(html, /Anonymous browser/, "recognition state");
  assert.match(html, /chrome 141 · macos · desktop/, "browser and device summary");

  const { body } = await readModel(env);
  const rats = body.items.find((item) => item.query.raw === "rats");
  assert.ok(html.includes(rats.visitor_id), "the visitor identity is shown, not just counted");
  assert.ok(html.includes(rats.execution_id), "the execution identity is shown");
});

// ---- reconciled with US-22's front-door scope: a narrowed search never reads
// ---- as "every family checked out empty" ----

test("a Contracts-only execution names its scope and never claims every family is complete", async () => {
  const env = deskEnv();
  await record(env, ratsSubmission({
    occurred_at: "2026-09-01T12:20:00.000Z",
    query: { raw: "widgets", normalized: "widgets" },
    front_door_scope: "contracts",
    rendered_count: 1,
    family_counts: { contracts: 1 },
    incomplete_families: [],
    results: [{
      reference: "procurement:widgets-2026",
      entity_type: "procurement",
      family: "contracts",
      kind: "keyword",
      rank: 1,
      title: "Widget supply contract",
      canonical_href: "/contracts/widgets-2026",
    }],
  }));
  const html = await productActivity(env);
  const card = html.slice(html.indexOf("<h3>widgets</h3>"), html.indexOf("</article>", html.indexOf("<h3>widgets</h3>")));

  assert.match(card, /<dt>Scope<\/dt><dd>Contracts only<\/dd>/, "the requested scope is a visible fact");
  assert.match(card, /All requested families complete \(Contracts only\)/,
    "coverage never implies the five unrequested families were checked and found empty");
  assert.ok(!card.includes("All families complete"),
    "the unscoped wording never appears for a narrowed execution");

  const { body } = await readModel(env);
  const widgets = body.items.find((item) => item.query.raw === "widgets");
  assert.equal(widgets.front_door_scope, "contracts");
});

test("a receipt stored before the front-door scope existed reads as all sources", async () => {
  const env = deskEnv();
  await record(env, ratsSubmission());
  const html = await productActivity(env);
  const card = html.slice(html.indexOf("<h3>rats</h3>"));
  assert.match(card, /<dt>Scope<\/dt><dd>All sources<\/dd>/);
  assert.match(card, /All families complete/);
});

// ---- A2: the stored result list, never a rerun ----

test("expanding the rats execution shows the Contract and Meeting stored at execution time", async () => {
  const env = deskEnv();
  await record(env, ratsSubmission());
  const html = await productActivity(env);

  const section = html.slice(html.indexOf("search-activity-panel"));
  assert.match(section, /<details class="results"><summary>2 stored results as rendered<\/summary>/);

  for (const [rank, family, title, reference, href] of [
    ["1", "contracts", "Rodent (rats) abatement services", "procurement:rats-abatement-2026", "/contracts/rats-abatement-2026"],
    ["2", "meetings", "Public hearing on rats and refuse", "meeting:cb3-rats-hearing", "/meetings/cb3-rats-hearing"],
  ]) {
    assert.match(section, new RegExp(`<th scope="row">${rank}</th><td>${family}</td>`), `rank ${rank} keeps its family`);
    assert.ok(section.includes(title), `stored title ${title}`);
    assert.ok(section.includes(reference), `stable reference ${reference}`);
    assert.ok(section.includes(`https://cityscroll.org${href}`), `canonical link ${href}`);
  }
});

test("Product Activity paints a receipt whose rows no live query could return", async () => {
  const env = deskEnv();
  // A row that exists only in the receipt. If the desk re-ran the query, this
  // could not appear; because it renders, the page is reading history.
  await record(env, ratsSubmission({
    occurred_at: "2026-09-01T09:00:00.000Z",
    query: { raw: "rats", normalized: "rats" },
    rendered_count: 1,
    family_counts: { contracts: 1 },
    results: [{
      reference: "procurement:withdrawn-since-execution",
      entity_type: "procurement",
      family: "contracts",
      kind: "keyword",
      rank: 1,
      title: "Award withdrawn after this search ran",
      canonical_href: "/contracts/withdrawn-since-execution",
    }],
  }));

  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Product Activity must not run a search"); };
  try {
    const html = await productActivity(env);
    assert.ok(html.includes("Award withdrawn after this search ran"));
    assert.ok(html.includes("procurement:withdrawn-since-execution"));
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---- A3: identity continuity, and partial vs empty ----

test("visitor filtering connects every retained execution from one browser", async () => {
  const env = deskEnv();
  const first = await record(env, ratsSubmission());
  const visitorId = visitorCookieFrom(first);
  assert.ok(visitorId);
  const cookie = { Cookie: `${VISITOR_COOKIE_NAME}=${visitorId}` };
  await record(env, CB3_SUBMISSION, cookie);
  // A different browser's execution must not be pulled into the same story.
  await record(env, EMPTY_SUBMISSION);

  const html = await productActivity(env, `&visitor=${encodeURIComponent(visitorId)}`);
  assert.ok(html.includes("<h3>rats</h3>"));
  assert.ok(html.includes("<h3>CB3</h3>"));
  assert.ok(!html.includes("zzzz nothing here"), "another browser's search stays out");

  const { body } = await readModel(env, `&visitor=${encodeURIComponent(visitorId)}`);
  assert.equal(body.count, 2);
  assert.equal(body.scan_complete, true, "the filtered read reached the end of retention");
  assert.deepEqual(body.items.map((item) => item.visitor_id), [visitorId, visitorId]);
});

test("a later recognized receipt shows both identities without rewriting the earlier anonymous one", async () => {
  const env = deskEnv();
  const first = await record(env, ratsSubmission());
  const visitorId = visitorCookieFrom(first);

  const email = "resident@example.org";
  const sessionToken = await signToken(TOKEN_SECRET, sessionPayload(email), { ttlSeconds: 3600 });
  await record(env, CB3_SUBMISSION, {
    Cookie: `${VISITOR_COOKIE_NAME}=${visitorId}; cs_session=${sessionToken}`,
  });

  const { body } = await readModel(env, `&visitor=${encodeURIComponent(visitorId)}`);
  assert.equal(body.count, 2);
  const anonymous = body.items.find((item) => item.query.raw === "rats");
  const recognized = body.items.find((item) => item.query.raw === "CB3");
  assert.equal(anonymous.recognition, "anonymous");
  assert.equal(anonymous.subscriber_id, null, "an earlier receipt is never back-filled with an account");
  assert.equal(anonymous.account_label, null);
  assert.equal(recognized.recognition, "recognized");
  assert.equal(recognized.subscriber_id, await deriveSubscriberId(email));
  assert.equal(recognized.account_label, "r…@example.org");
  assert.equal(recognized.visitor_id, visitorId, "one browser, two identity states");

  const html = await productActivity(env, `&visitor=${encodeURIComponent(visitorId)}`);
  assert.ok(html.includes("Anonymous browser"), "the earlier execution still reads anonymous");
  assert.ok(html.includes("Recognized · r…@example.org"), "the later one carries the redacted label");
  assert.ok(html.includes(recognized.subscriber_id), "and the separate subscriber identity");
  assert.ok(!html.includes(email), "the raw address never reaches the page");

  const subscriberOnly = await readModel(env, `&subscriber=${encodeURIComponent(recognized.subscriber_id)}`);
  assert.equal(subscriberOnly.body.count, 1, "subscriber filtering never claims the anonymous receipt");
});

test("partial coverage stays distinguishable from an honest zero-result search", async () => {
  const env = deskEnv();
  await seedSpecimens(env);
  const html = await productActivity(env);

  assert.match(html, />Partial coverage</);
  assert.match(html, /Incomplete: land, meetings/);
  assert.match(html, />No results</);
  assert.match(html, /Complete coverage, zero results/);

  const partial = await readModel(env, "&outcome=partial");
  assert.equal(partial.body.count, 1);
  assert.deepEqual(partial.body.items[0].incomplete_families, ["land", "meetings"]);
  const empty = await readModel(env, "&outcome=empty");
  assert.equal(empty.body.count, 1);
  assert.deepEqual(empty.body.items[0].incomplete_families, []);
  assert.equal(empty.body.items[0].rendered_count, 0);

  // The four terminal states stay four distinct states.
  await record(env, ratsSubmission({
    occurred_at: "2026-09-01T12:20:00.000Z",
    outcome: "unavailable",
    rendered_count: 0,
    family_counts: {},
    results: [],
    incomplete_families: [...SEARCH_ACTIVITY_FAMILIES],
  }));
  const all = await readModel(env);
  assert.deepEqual(
    [...new Set(all.body.items.map((item) => item.outcome))].sort(),
    ["empty", "matched", "partial", "unavailable"],
  );
});

test("a family filter finds both rendered rows and recorded coverage gaps", async () => {
  const env = deskEnv();
  await seedSpecimens(env);

  const contracts = await readModel(env, "&family=contracts");
  assert.deepEqual(contracts.body.items.map((item) => item.query.raw).sort(), ["rats", "sidewalk shed"]);

  const land = await readModel(env, "&family=land");
  assert.deepEqual(land.body.items.map((item) => item.query.raw), ["sidewalk shed"],
    "the family a reader never saw is exactly the one to search for");
});

// ---- A4: Desk and JSON agree; only backed filters; fail closed ----

test("Desk and the authenticated JSON agree on execution and result identities", async () => {
  const env = deskEnv();
  await seedSpecimens(env);
  const html = await productActivity(env);
  const { body } = await readModel(env);
  assert.equal(body.count, 4);

  for (const item of body.items) {
    assert.ok(html.includes(item.execution_id), `execution ${item.execution_id}`);
    assert.ok(html.includes(item.visitor_id), "visitor identity");
    assert.ok(html.includes(item.query.raw), "raw query");
    assert.ok(html.includes(item.outcome === "empty" ? "No results" : item.outcome === "partial" ? "Partial coverage" : "Matched"));
    for (const row of item.results) {
      assert.ok(html.includes(row.reference), `reference ${row.reference}`);
      assert.ok(html.includes(row.title), `title ${row.title}`);
      assert.ok(html.includes(`https://cityscroll.org${row.canonical_href}`), `link ${row.canonical_href}`);
      assert.match(html, new RegExp(`<th scope="row">${row.rank}</th><td>${row.family}</td>`));
    }
  }
});

test("only filters backed by a retained field are offered, and an unknown one is refused", async () => {
  const env = deskEnv();
  await seedSpecimens(env);

  const html = await productActivity(env);
  const section = html.slice(html.indexOf("search-activity-filters"), html.indexOf("</form>"));
  for (const key of SEARCH_ACTIVITY_FILTER_KEYS) {
    assert.match(section, new RegExp(`name="${key}"`), `${key} is offered`);
  }
  const offered = [...section.matchAll(/ name="([a-z_]+)"/g)].map(([, name]) => name);
  assert.deepEqual(
    offered.filter((name) => !["key", "view"].includes(name)).sort(),
    [...SEARCH_ACTIVITY_FILTER_KEYS].sort(),
    "the form offers the closed vocabulary and nothing else",
  );

  const invented = await readModel(env, "&ip=203.0.113.7");
  assert.equal(invented.status, 400);
  assert.equal(invented.body.error, "unsupported-filter");
  assert.deepEqual(invented.body.unsupported_filters, ["ip"]);

  const badOutcome = await readModel(env, "&outcome=probably");
  assert.equal(badOutcome.status, 400, "a value outside the stored vocabulary is not silently empty");
  assert.deepEqual(badOutcome.body.invalid_filters, ["outcome"]);

  const deskRefusal = await productActivity(env, "&ip=203.0.113.7");
  assert.match(deskRefusal, /Unsupported filter: ip/);
  assert.ok(!deskRefusal.includes("<h3>rats</h3>"), "a refused filter shows nothing rather than everything");
});

test("both surfaces fail closed and stay private", async () => {
  const env = deskEnv();
  await seedSpecimens(env);

  for (const path of ["/admin/stats?view=html", "/admin/search-activity"]) {
    const unconfigured = path.startsWith("/admin/stats")
      ? await handleAdminStats(new Request(`https://api.cityscroll.org${path}`), { ALERT_STATE: env.ALERT_STATE }, { now: NOW })
      : await handleAdminSearchActivity(new Request(`https://api.cityscroll.org${path}`), { ALERT_STATE: env.ALERT_STATE });
    assert.equal(unconfigured.status, 404, `${path} hides itself until ADMIN_KEY is configured`);

    const wrongKey = path.startsWith("/admin/stats")
      ? await handleAdminStats(new Request(`https://api.cityscroll.org${path}&key=wrong`), env, { now: NOW })
      : await handleAdminSearchActivity(new Request(`https://api.cityscroll.org${path}?key=wrong`), env);
    assert.equal(wrongKey.status, 401, `${path} rejects a wrong key`);
    assert.ok(!(await wrongKey.text()).includes("rats"), "no receipt content leaks to an unauthenticated caller");
  }
});

test("the existing Product Activity summary and JSON body are unchanged", async () => {
  const env = deskEnv();
  await seedSpecimens(env);

  const html = await productActivity(env);
  for (const label of ["Accounts with watches", "Active watches", "Digests · 7 days", "Page views · 7 days",
    "Searches · 7 days", "Deep links · 7 days", "Exports · 7 days", "Watches confirmed · 7 days",
    "Delivery operations", "Daily activity", "Owed delivery backlog"]) {
    assert.ok(html.includes(label), `summary keeps ${label}`);
  }

  const jsonResponse = await handleAdminStats(
    new Request(`https://api.cityscroll.org/admin/stats?key=${ADMIN_KEY}`), env, { now: NOW },
  );
  const jsonText = await jsonResponse.text();
  assert.equal(jsonResponse.headers.get("content-type"), "application/json");
  assert.doesNotMatch(jsonText, /search_activity|execution_id|visitor_id/,
    "receipt detail stays on its own authenticated route, out of the stats body");
});

// ---- A5: an honest read — preserved read params, failures, truncation ----

test("applying a filter keeps the operator on the same receipt set: read params ride the form", async () => {
  const env = deskEnv();
  await seedSpecimens(env);

  const html = await productActivity(env, "&traffic_class=developer&limit=5");
  const form = html.slice(html.indexOf('<form class="search-activity-filters"'), html.indexOf("</form>"));
  assert.match(form, new RegExp(`<input type="hidden" name="key" value="${ADMIN_KEY}">`));
  assert.match(form, /<input type="hidden" name="view" value="html">/);
  assert.match(form, /<input type="hidden" name="limit" value="5">/);
  assert.match(form, /<input type="hidden" name="traffic_class" value="developer">/,
    "a developer cut never silently becomes a production cut on submit");

  const production = await productActivity(env);
  const productionForm = production.slice(production.indexOf('<form class="search-activity-filters"'), production.indexOf("</form>"));
  assert.ok(!productionForm.includes('name="traffic_class"'), "absent read params stay absent");
  assert.ok(!productionForm.includes('name="limit"'));
});

test("a receipt-store read failure reports read-failed, never a complete scan or missing config", async () => {
  const env = deskEnv();
  await seedSpecimens(env);
  const realGet = env.ALERT_STATE.get;
  env.ALERT_STATE.get = async (key) => {
    if (key.startsWith(SEARCH_ACTIVITY_KEY_PREFIX)) throw new Error("kv unavailable");
    return realGet(key);
  };

  const { status, body } = await readModel(env);
  assert.equal(status, 503);
  assert.equal(body.error, "read-failed");
  assert.equal(body.scan_complete, undefined, "a read that could not read claims no scan at all");

  const html = await productActivity(env);
  assert.match(html, /The receipt store could not be read\. This is a read failure, not a configuration problem — retry\./);
  assert.ok(!html.includes("until the receipt store is configured"),
    "a transient read failure is not dressed as missing configuration");
});

test("a corrupt stored receipt is skipped while the rest of the read stays honest", async () => {
  const env = deskEnv();
  await seedSpecimens(env);
  const [key] = [...env.ALERT_STATE.store.keys()];
  env.ALERT_STATE.store.set(key, "{not json");

  const { status, body } = await readModel(env);
  assert.equal(status, 200);
  assert.equal(body.count, 3, "the readable receipts still come back");
  assert.equal(body.scanned, 4, "the unreadable receipt still counts against the scan");
  assert.equal(body.scan_complete, true);
});

test("a filtered page that fills before the scan bound reports possible older matches", async () => {
  const env = deskEnv();
  await seedSpecimens(env);

  const { body } = await readModel(env, "&outcome=matched&limit=1");
  assert.equal(body.count, 1);
  assert.equal(body.scan_complete, false, "a filled page never claims the end of retention");
  assert.ok(body.scanned >= body.count && body.scanned <= 4);
});

test("the query filter matches the stored normalized query, not only the raw text", async () => {
  const env = deskEnv();
  await record(env, ratsSubmission({
    query: { raw: "colour of money", normalized: "color of money" },
  }));

  const viaNormalized = await readModel(env, `&query=${encodeURIComponent("color of")}`);
  assert.equal(viaNormalized.body.count, 1);
  const viaRaw = await readModel(env, `&query=${encodeURIComponent("colour")}`);
  assert.equal(viaRaw.body.count, 1);
});

// ---- escaping ----

test("receipt text and stored links are escaped before they reach an operator", async () => {
  const env = deskEnv();
  await record(env, ratsSubmission({
    query: { raw: 'rats <img src=x onerror="alert(1)">', normalized: "rats img" },
    rendered_count: 1,
    family_counts: { contracts: 1 },
    results: [{
      reference: 'procurement:"><script>alert(2)</script>',
      entity_type: "procurement",
      family: "contracts",
      kind: "keyword",
      rank: 1,
      title: "<script>alert(3)</script> & friends",
      canonical_href: "/contracts/quote-test",
    }],
  }));

  const html = await productActivity(env);
  assert.ok(!html.includes("<script>alert(3)</script>"), "no injected element survives");
  assert.ok(!html.includes('<img src=x'), "no injected attribute survives");
  assert.match(html, /rats &lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.match(html, /&lt;script&gt;alert\(3\)&lt;\/script&gt; &amp; friends/);
  assert.match(html, /procurement:&quot;&gt;&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
});

test("a stored link outside the safe result roots renders as text, never as a link", async () => {
  const env = deskEnv();
  await record(env, ratsSubmission());
  const [key] = [...env.ALERT_STATE.store.keys()];
  const receipt = JSON.parse(env.ALERT_STATE.store.get(key));
  // Simulate a receipt written by a looser contract than today's intake accepts.
  receipt.results[0].canonical_href = "https://evil.example/steal";
  env.ALERT_STATE.store.set(key, JSON.stringify(receipt));

  const html = await productActivity(env);
  assert.ok(!html.includes("https://evil.example/steal"), "an unsafe stored URL is not rendered at all");
  assert.match(html, /No canonical link stored/);
});

// ---- Durable Session Timeline (v2 telemetry in D1) and the JSONL export ----
//
// Fixtures only: every row below is written through the same row builders and
// idempotent inserts the v2 intake uses, into node:sqlite with the real migration
// applied, with fixed received_at instants so ordering is deterministic.

const WCW_MIGRATION = readFileSync(new URL("../migrations/0044_wcw_search_telemetry.sql", import.meta.url), "utf8");
const FULL_LABEL = "maria.ortiz@bodega-supply.example";
const OTHER_LABEL = "lee@cleanco.example";

function wrapD1(sqlite) {
  return {
    prepare(sql) {
      let args = [];
      const statement = {
        bind(...values) { args = values; return statement; },
        async run() { return sqlite.prepare(sql).run(...args); },
        async first() { return sqlite.prepare(sql).get(...args) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
      };
      return statement;
    },
  };
}

function durableEnv(overrides = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(WCW_MIGRATION);
  return deskEnv({ DB: wrapD1(sqlite), ...overrides });
}

async function storeExecution(env, {
  id, session, seq, at, query, outcome = "matched", total = 12, label = null, trafficClass = "production",
  surface = "wincitywork_live", topResults = [{ notice_id: `${id}-n1`, rank: 1, match_tier: "exact" }],
}) {
  const row = buildWcwSearchExecutionRow({
    execution_id: id,
    occurred_at: at,
    surface,
    search_session_id: session,
    seq_index: seq,
    prev_execution_id: null,
    ms_since_prev: seq ? 9000 : null,
    query: { raw: query, normalized: query.toLowerCase().trim() },
    active_filters: { borough: "bronx" },
    has_profile_codes: false,
    sort_mode: "relevance",
    outcome,
    total_count: total,
    open_cr_count: null,
    open_pp_count: null,
    planned_count: null,
    semantic_active: false,
    expanded_terms: [],
    top_results: outcome === "empty" ? [] : topResults,
    latency_ms: 120,
  }, {
    receivedAt: at,
    visitorId: "v1_fixture",
    subscriberId: label ? `sub_${label.length}` : null,
    accountLabel: label,
    trafficClass,
  });
  await insertWcwSearchExecution(env.DB, row);
}

async function storeInteraction(env, { id, execution, session, at, action, notice = "n-1", rank = 1, trafficClass = "production" }) {
  await insertWcwSearchInteraction(env.DB, buildWcwSearchInteractionRow({
    event_id: id,
    execution_id: execution,
    search_session_id: session,
    occurred_at: at,
    action,
    notice_id: notice,
    rank_position: rank,
    dwell_ms: 3000,
    target_meta: {},
  }, { receivedAt: at, trafficClass }));
}

/**
 * Session A (signed-in, converted, high reformulation): four searches, one of them
 * empty, a pogo_back and a pursue_bid. Session B: anonymous, one search. Session C:
 * another signed-in reader. Plus one developer and one synthetic session that the
 * default view must not show.
 */
async function seedDurable(env) {
  await storeExecution(env, { id: "exec_a0", session: "sess_a", seq: 0, at: "2026-12-01T15:00:00.000Z", query: "bodega cat", label: FULL_LABEL });
  await storeExecution(env, { id: "exec_a1", session: "sess_a", seq: 1, at: "2026-12-01T15:01:00.000Z", query: "bodega cat pest", outcome: "empty", total: 0, label: FULL_LABEL });
  await storeExecution(env, { id: "exec_a2", session: "sess_a", seq: 2, at: "2026-12-01T15:02:00.000Z", query: "pest control bronx", label: FULL_LABEL });
  await storeExecution(env, { id: "exec_a3", session: "sess_a", seq: 3, at: "2026-12-01T15:03:00.000Z", query: "rodent abatement", label: FULL_LABEL });
  await storeInteraction(env, { id: "evt_a0_click", execution: "exec_a0", session: "sess_a", at: "2026-12-01T15:00:20.000Z", action: "click_notice" });
  await storeInteraction(env, { id: "evt_a0_pogo", execution: "exec_a0", session: "sess_a", at: "2026-12-01T15:00:30.000Z", action: "pogo_back" });
  await storeInteraction(env, { id: "evt_a3_pursue", execution: "exec_a3", session: "sess_a", at: "2026-12-01T15:03:40.000Z", action: "pursue_bid", notice: "n-9", rank: 2 });

  await storeExecution(env, { id: "exec_b0", session: "sess_b", seq: 0, at: "2026-12-01T16:00:00.000Z", query: "window washing", surface: "cityscroll_search" });
  await storeExecution(env, { id: "exec_c0", session: "sess_c", seq: 0, at: "2026-12-01T17:00:00.000Z", query: "janitorial", label: OTHER_LABEL });
  await storeInteraction(env, { id: "evt_c0_alert", execution: "exec_c0", session: "sess_c", at: "2026-12-01T17:00:10.000Z", action: "alert_subscribe" });

  await storeExecution(env, { id: "exec_dev0", session: "sess_dev", seq: 0, at: "2026-12-01T18:00:00.000Z", query: "developer probe", label: "operator@cityscroll.example", trafficClass: "developer" });
  await storeExecution(env, { id: "exec_syn0", session: "sess_syn", seq: 0, at: "2026-12-01T18:30:00.000Z", query: "synthetic probe", trafficClass: "synthetic" });
}

async function durableRead(env, query = "") {
  const response = await handleAdminSearchActivity(
    new Request(`https://api.cityscroll.org/admin/search-activity?key=${ADMIN_KEY}${query}`),
    env,
  );
  return { status: response.status, headers: response.headers, body: await response.json() };
}

async function exportPage(env, query = "") {
  const response = await handleAdminSearchActivity(
    new Request(`https://api.cityscroll.org/admin/search-activity/export.jsonl?key=${ADMIN_KEY}${query}`),
    env,
  );
  const text = await response.text();
  const lines = response.status === 200 && text ? text.trimEnd().split("\n").map((line) => JSON.parse(line)) : [];
  return { status: response.status, headers: response.headers, text, lines };
}

const sessionIds = (body) => body.sessions.map((session) => session.search_session_id);

test("durable view: ADMIN_KEY gate fails closed on the JSON route and the export", async () => {
  const env = durableEnv();
  await seedDurable(env);
  const unset = { ...env, ADMIN_KEY: undefined };
  for (const path of ["/admin/search-activity", "/admin/search-activity/export.jsonl"]) {
    const hidden = await handleAdminSearchActivity(new Request(`https://api.cityscroll.org${path}?key=${ADMIN_KEY}`), unset);
    assert.equal(hidden.status, 404, `${path} is 404 while ADMIN_KEY is unset`);
    const wrong = await handleAdminSearchActivity(new Request(`https://api.cityscroll.org${path}?key=wrong`), env);
    assert.equal(wrong.status, 401, `${path} rejects a wrong key`);
    const missing = await handleAdminSearchActivity(new Request(`https://api.cityscroll.org${path}`), env);
    assert.equal(missing.status, 401, `${path} rejects a missing key`);
    for (const response of [hidden, wrong, missing]) {
      const text = await response.text();
      assert.ok(!text.includes(FULL_LABEL) && !text.includes("bodega"), "nothing leaks without the key");
    }
  }
  const direct = await handleAdminSearchActivityExport(new Request("https://api.cityscroll.org/admin/search-activity/export.jsonl"), unset);
  assert.equal(direct.status, 404, "the export handler is gated on its own as well");
  const stats = await handleAdminStats(new Request("https://api.cityscroll.org/admin/stats?view=html&key=wrong"), env, { now: NOW });
  assert.equal(stats.status, 401);
});

test("durable view: the full account label renders in JSON and on Desk, and filters cleanly", async () => {
  const env = durableEnv();
  await seedDurable(env);

  const all = await durableRead(env);
  assert.equal(all.status, 200);
  assert.equal(all.headers.get("cache-control"), "private, no-store");
  assert.equal(all.body.source, "durable");
  const sessionA = all.body.sessions.find((session) => session.search_session_id === "sess_a");
  assert.equal(sessionA.account_label, FULL_LABEL, "the full label, never a redaction");
  assert.ok(!JSON.stringify(all.body).includes("m…@"), "no redacted label is produced");

  const html = await productActivity(env);
  assert.match(html, /id="search-activity"/);
  assert.match(html, /Search activity · session timeline/);
  assert.ok(html.includes(FULL_LABEL), "Desk shows the full account label");
  assert.ok(html.includes(OTHER_LABEL));

  const exact = await durableRead(env, `&account=${encodeURIComponent(FULL_LABEL)}`);
  assert.deepEqual(sessionIds(exact.body), ["sess_a"]);
  const byDomain = await durableRead(env, "&account=CLEANCO.example");
  assert.deepEqual(sessionIds(byDomain.body), ["sess_c"], "case-insensitive substring of the stored label");
  const signedIn = await durableRead(env, "&signed_in_only=1");
  assert.deepEqual(sessionIds(signedIn.body), ["sess_c", "sess_a"], "anonymous sess_b drops out");
  const nobody = await durableRead(env, "&account=nobody@example.org");
  assert.equal(nobody.body.session_count, 0);

  const deskFiltered = await productActivity(env, `&account=${encodeURIComponent(OTHER_LABEL)}`);
  assert.ok(deskFiltered.includes(OTHER_LABEL));
  assert.ok(!deskFiltered.includes(FULL_LABEL), "the Desk filter narrows the rendered sessions too");
  assert.match(deskFiltered, new RegExp(`name="account" value="${OTHER_LABEL.replace(/\./g, "\\.")}"`));
});

test("durable view: production by default; developer and synthetic only when asked", async () => {
  const env = durableEnv();
  await seedDurable(env);

  const defaults = await durableRead(env);
  assert.equal(defaults.body.traffic_class, "production");
  assert.equal(defaults.body.surface, "all");
  assert.deepEqual(sessionIds(defaults.body), ["sess_c", "sess_b", "sess_a"], "newest session first");
  const html = await productActivity(env);
  assert.ok(!html.includes("developer probe") && !html.includes("synthetic probe"));
  assert.ok(!html.includes("operator@cityscroll.example"));

  assert.deepEqual(sessionIds((await durableRead(env, "&traffic_class=developer")).body), ["sess_dev"]);
  assert.deepEqual(sessionIds((await durableRead(env, "&traffic_class=synthetic")).body), ["sess_syn"]);
  assert.equal((await durableRead(env, "&traffic_class=all")).body.session_count, 5);
  assert.deepEqual(sessionIds((await durableRead(env, "&surface=cityscroll_search")).body), ["sess_b"]);

  const exported = await exportPage(env);
  assert.ok(exported.lines.every((line) => line.traffic_class === "production"), "export defaults to production");
  assert.equal((await exportPage(env, "&traffic_class=all")).lines.length, 8);
});

test("durable view: the Session Timeline orders reformulations and interactions by (session, seq_index)", async () => {
  const env = durableEnv();
  await seedDurable(env);
  // An interaction stamped by a skewed client clock BEFORE its search still sits
  // after that search: the session's own sequence is authoritative.
  await storeInteraction(env, { id: "evt_a2_skewed", execution: "exec_a2", session: "sess_a", at: "2026-12-01T14:00:00.000Z", action: "click_notice" });

  const { body } = await durableRead(env, "&account=maria");
  const [session] = body.sessions;
  assert.deepEqual(session.reformulation_chain.map((step) => step.query_raw),
    ["bodega cat", "bodega cat pest", "pest control bronx", "rodent abatement"]);
  assert.deepEqual(session.timeline.map((entry) => entry.type === "execution" ? entry.execution_id : entry.event_id), [
    "exec_a0", "evt_a0_click", "evt_a0_pogo",
    "exec_a1",
    "exec_a2", "evt_a2_skewed",
    "exec_a3", "evt_a3_pursue",
  ]);
  assert.deepEqual(session.timeline.map((entry) => entry.seq_index), [0, 0, 0, 1, 2, 2, 3, 3]);
  assert.equal(session.pogo_back_count, 1);
  assert.equal(session.pursue_bid_count, 1);
  assert.equal(session.converted, true);
  assert.deepEqual(session.timeline[0].top_results, [{ notice_id: "exec_a0-n1", rank: 1, match_tier: "exact" }]);

  const html = await productActivity(env, "&account=maria");
  const order = ["#0</span> bodega cat<", "Opened notice", "Bounced back (pogo)", "#1</span> bodega cat pest<",
    "#2</span> pest control bronx<", "#3</span> rodent abatement<", "Pursued bid"].map((needle) => html.indexOf(needle));
  assert.ok(order.every((index) => index > 0), "every timeline entry renders");
  assert.deepEqual([...order].sort((a, b) => a - b), order, "Desk renders the same order");
  assert.match(html, /<details class="session">/, "each session is expandable");

  // An interaction whose search is not on the page closes the timeline instead of vanishing.
  const ordered = orderSessionTimeline(
    [{ execution_id: "x1", seq_index: 0, occurred_at: "2026-12-01T10:00:00.000Z" }],
    [{ event_id: "e_orphan", execution_id: "missing", occurred_at: "2026-12-01T09:00:00.000Z" },
      { event_id: "e1", execution_id: "x1", occurred_at: "2026-12-01T10:00:01.000Z" }],
  );
  assert.deepEqual(ordered.map((entry) => entry.event_id || entry.execution_id), ["x1", "e1", "e_orphan"]);
  assert.equal(ordered[2].attached, false);
});

test("durable view: zero-result, high-reformulation, converted, query and date filters", async () => {
  const env = durableEnv();
  await seedDurable(env);

  const zero = await durableRead(env, "&zero_results=1");
  assert.deepEqual(sessionIds(zero.body), ["sess_a"]);
  const [zeroSession] = zero.body.sessions;
  assert.equal(zeroSession.execution_count, 4, "the whole session is shown around the zero-result search");
  assert.deepEqual(zeroSession.timeline.filter((entry) => entry.type === "execution" && entry.matches_filters)
    .map((entry) => entry.execution_id), ["exec_a1"], "only the matching search is marked");

  assert.deepEqual(sessionIds((await durableRead(env, "&high_reformulation=1")).body), ["sess_a"]);
  assert.deepEqual(sessionIds((await durableRead(env, "&converted=1")).body), ["sess_c", "sess_a"]);
  assert.deepEqual(sessionIds((await durableRead(env, "&query=WINDOW")).body), ["sess_b"]);
  assert.deepEqual(sessionIds((await durableRead(env, "&since=2026-12-01T16:30:00Z")).body), ["sess_c"]);
  assert.deepEqual(sessionIds((await durableRead(env, "&until=2026-12-01T15:30:00Z")).body), ["sess_a"]);
  assert.equal((await durableRead(env, "&until=2026-11-30")).body.session_count, 0);
  assert.equal((await durableRead(env, "&zero_results=0")).body.session_count, 3, "an unchecked flag filters nothing");

  const limited = await durableRead(env, "&limit=2");
  assert.deepEqual(sessionIds(limited.body), ["sess_c", "sess_b"]);
  assert.equal(limited.body.has_more, true);
  assert.equal((await durableRead(env, "&limit=3")).body.has_more, false);

  const { summary } = (await durableRead(env)).body;
  assert.deepEqual(summary.top_zero_result_queries.map((row) => [row.query_normalized, row.executions]), [["bodega cat pest", 1]]);
  assert.deepEqual(summary.top_pogo_queries.map((row) => [row.query_normalized, row.pogo_backs]), [["bodega cat", 1]]);
  const html = await productActivity(env);
  assert.match(html, /Top zero-result queries/);
  assert.match(html, /Top pogo-sticking queries/);

  for (const bad of ["&zero_results=maybe", "&traffic_class=everyone", "&surface=elsewhere", "&since=yesterday", "&ip=1", "&limit=-4"]) {
    const refused = await durableRead(env, bad);
    assert.equal(refused.status, 400, `${bad} is refused, not read as an empty page`);
    assert.equal(refused.body.error, "unsupported-filter");
  }
  const form = html.slice(html.indexOf('<form class="search-activity-filters"'), html.indexOf("</form>"));
  for (const key of [...SEARCH_SESSION_FILTER_KEYS, "traffic_class", "surface"]) {
    assert.match(form, new RegExp(`name="${key}"`), `${key} is offered on Desk`);
  }
});

test("durable view: the stored-receipt view stays reachable and is the fallback without the tables", async () => {
  const env = durableEnv();
  await seedDurable(env);
  await seedSpecimens(env);

  const receipts = await readModel(env, "&source=receipts");
  assert.equal(receipts.status, 200);
  assert.ok(receipts.body.items.some((item) => item.query?.raw === "rats"), "v1 receipts are still served");
  const receiptsDesk = await productActivity(env, "&source=receipts");
  assert.match(receiptsDesk, /<h3>rats<\/h3>/);
  assert.match(receiptsDesk, /<input type="hidden" name="source" value="receipts">/, "the choice survives a filter submit");

  // D1 bound, migration not applied yet: fall back to the receipt view, not an error.
  const bare = deskEnv({ DB: wrapD1(new DatabaseSync(":memory:")) });
  await seedSpecimens(bare);
  const fallback = await readModel(bare);
  assert.equal(fallback.status, 200);
  assert.ok(Array.isArray(fallback.body.items) && fallback.body.items.length > 0);
  assert.match(await productActivity(bare), /<h3>rats<\/h3>/);
  assert.equal((await exportPage(bare)).status, 503, "the export is durable-only and says so");
  assert.equal((await exportPage(deskEnv())).status, 503);

  // A real D1 failure is reported, never hidden behind the fallback.
  const broken = deskEnv({ DB: { prepare() { return { bind() { return { all: async () => { throw new Error("D1 down"); } }; } }; } } });
  const failed = await durableRead(broken);
  assert.equal(failed.status, 503);
  assert.equal(failed.body.error, "read-failed");
  assert.match(await productActivity(broken), /could not be read/);
});

test("export.jsonl: ordered by (received_at, execution_id) with nested interactions", async () => {
  const env = durableEnv();
  await seedDurable(env);
  // Two executions at the same instant: the id breaks the tie.
  await storeExecution(env, { id: "exec_tie_b", session: "sess_t", seq: 0, at: "2026-12-01T16:00:00.000Z", query: "tie b" });
  await storeExecution(env, { id: "exec_tie_a", session: "sess_t2", seq: 0, at: "2026-12-01T16:00:00.000Z", query: "tie a" });

  const page = await exportPage(env);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
  assert.equal(page.headers.get("cache-control"), "private, no-store");
  assert.ok(page.text.endsWith("\n"), "newline-terminated JSON lines");
  assert.deepEqual(page.lines.map((line) => line.execution_id),
    ["exec_a0", "exec_a1", "exec_a2", "exec_a3", "exec_b0", "exec_tie_a", "exec_tie_b", "exec_c0"]);
  const first = page.lines[0];
  for (const field of ["traffic_class", "surface", "account_label", "subscriber_id", "search_session_id", "seq_index",
    "query_raw", "active_filters_json", "top_results_json", "outcome", "total_count", "received_at", "interactions"]) {
    assert.ok(Object.hasOwn(first, field), `export line carries ${field}`);
  }
  assert.equal(first.account_label, FULL_LABEL, "the export carries the full label");
  assert.equal(first.active_filters_json, JSON.stringify({ borough: "bronx" }), "stored JSON text kept verbatim");
  assert.deepEqual(first.interactions.map((row) => [row.event_id, row.action, row.traffic_class]),
    [["evt_a0_click", "click_notice", "production"], ["evt_a0_pogo", "pogo_back", "production"]]);
  assert.equal(first.interaction_count, 2);
  assert.equal(page.headers.get("x-search-activity-has-more"), "false");
  assert.equal(page.headers.get("x-search-activity-next-after-id"), "exec_c0");
});

test("export.jsonl: cursor pagination is deterministic and duplicate-free", async () => {
  const env = durableEnv();
  await seedDurable(env);
  for (const suffix of ["a", "b", "c"]) {
    await storeExecution(env, { id: `exec_same_${suffix}`, session: `sess_same_${suffix}`, seq: 0, at: "2026-12-01T16:00:00.000Z", query: `same ${suffix}` });
  }
  const full = (await exportPage(env)).lines.map((line) => line.execution_id);

  async function walk(limit, { bareAfterId = false } = {}) {
    const seen = [];
    let cursor = "";
    for (let guard = 0; guard < 50; guard += 1) {
      const page = await exportPage(env, `&limit=${limit}${cursor}`);
      assert.equal(page.status, 200);
      seen.push(...page.lines.map((line) => line.execution_id));
      if (page.headers.get("x-search-activity-has-more") !== "true") return seen;
      const after = page.headers.get("x-search-activity-next-after-id");
      const since = page.headers.get("x-search-activity-next-since");
      assert.equal(after, page.lines.at(-1).execution_id);
      assert.equal(since, page.lines.at(-1).received_at);
      cursor = bareAfterId
        ? `&after_id=${encodeURIComponent(after)}`
        : `&since=${encodeURIComponent(since)}&after_id=${encodeURIComponent(after)}`;
    }
    throw new Error("cursor walk did not terminate");
  }

  for (const limit of [1, 2, 3, 4]) {
    const walked = await walk(limit);
    assert.deepEqual(walked, full, `limit=${limit} walks the same rows in the same order`);
    assert.equal(new Set(walked).size, walked.length, `limit=${limit} never repeats a row`);
    assert.deepEqual(await walk(limit), walked, "a second walk is identical");
    assert.deepEqual(await walk(limit, { bareAfterId: true }), full, "after_id alone resolves its own instant");
  }

  const sinceOnly = await exportPage(env, "&since=2026-12-01T16:00:00.000Z");
  assert.equal(sinceOnly.lines[0].received_at, "2026-12-01T16:00:00.000Z", "since alone is an inclusive bound");

  assert.equal((await exportPage(env, "&after_id=exec_never_stored")).status, 400, "an unknown cursor is refused");
  assert.equal((await exportPage(env, "&limit=0")).status, 400);
  assert.equal((await exportPage(env, "&account=x")).status, 400, "the export takes only scope and cursor");
  const clamped = await exportPage(env, `&limit=${WCW_SEARCH_EXPORT_MAX_LIMIT + 5000}`);
  assert.equal(clamped.status, 200, "a limit above the ceiling is clamped, not refused");
});

test("durable view: a signed-in search through the real intake shows the full label on Desk", () => withPinnedClock("2026-12-01T15:30:06.000Z", async () => {
  const env = durableEnv();
  const token = await signToken(TOKEN_SECRET, sessionPayload("Maria.Ortiz@Bodega-Supply.example"), { ttlSeconds: 3600 });
  const response = await handleSearchActivity(new Request(INTAKE_URL, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json", "User-Agent": CHROME_UA, Cookie: `cs_session=${token}` },
    body: JSON.stringify({
      schema: SEARCH_EXECUTION_V2_SCHEMA,
      surface: "wincitywork_live",
      execution_id: "exec_0123456789abcdef",
      occurred_at: "2026-12-01T15:30:00.000Z",
      search_session_id: "sess_0123456789abcdef",
      seq_index: 0,
      query: { raw: "Bodega Cat", normalized: "bodega cat" },
      outcome: "matched",
      total_count: 3,
    }),
  }), env);
  assert.equal(response.status, 202);
  const { body } = await durableRead(env);
  assert.equal(body.sessions[0].account_label, FULL_LABEL, "the Worker-resolved label, lower-cased and unredacted");
  assert.equal(body.sessions[0].subscriber_id, await deriveSubscriberId("maria.ortiz@bodega-supply.example"));
  assert.ok((await productActivity(env)).includes(FULL_LABEL));
}));
