import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { wantsSemanticXml } from "../capabilities/semantic_view_projection.mjs";
import edgeWorker from "../site/pages_edge.mjs";
import {
  CONTRACTS_PAGE_LIMIT,
  activeFilterChips,
  buildOpenContractsResult,
  buildRegisteredContractsResult,
  canonicalContractsPath,
  contractsCompactMoney,
  contractsDeadline,
  contractsHref,
  parseContractsQuery,
  readableLabel,
  registeredReadParams,
  renderContractsCapabilityPage,
  renderContractsCapabilityXml,
} from "../site/contracts_capability_page.mjs";
import { cleanSolicitationDisplayTitle } from "../site/browse_view.mjs";
import { normalizeProcurementTitle } from "../site/procurement_title_normalizer.mjs";
import { assertCapabilityParity, auditCapabilityHtml, RECORD_CARD_LIST_MAX_HTML_BYTES } from "../tools/verify_capability_ui_tier1.mjs";
import { handleContractsBrowse } from "../worker/src/contracts.mjs";

const SNAPSHOT = JSON.parse(fs.readFileSync("site/data/money_default_open.json", "utf8"));
const AGENCIES = JSON.parse(fs.readFileSync("site/data/money_procurement_agencies.json", "utf8")).agencies;
const CLOCK = new Date(SNAPSHOT.generated_at);
const NYCHA_URL = "?mode=award&ap_agency=Housing+Authority&ap_award_method=COMPETITIVE+SEALED+BIDDING&ap_industry=Goods";

const CATALOG = [
  ["CT100", "Parks and Recreation", "Flowering bulbs for Brooklyn parks", "Goods", "SMALL PURCHASE - WRITTEN", "2026-11-28", 1134],
  ["CT101", "Parks and Recreation", "Playground safety surfacing", "Construction Services", "COMPETITIVE SEALED BIDDING", "2026-11-27", 250000],
  ["CT102", "Environmental Protection", "Water meter parts", "Goods", "COMPETITIVE SEALED BIDDING", "2026-11-26", 75000.5],
  ["CT103", "Environmental Protection", "Wastewater lab services", "Professional Services", "REQUEST FOR PROPOSAL (RFP)", "2026-11-20", 3200000],
  ["CT104", "Transportation", "Signal controller upgrade", "Goods", "COMPETITIVE SEALED BIDDING", "2026-11-25", 910000],
];

function projection(rows = CATALOG) {
  return {
    schema: "cityscroll.analytics_registered_contracts.v1",
    generated_at: "2026-12-01T17:44:00.255Z",
    snapshot_date: "2026-12-01",
    rows: rows.map(([id, agency, purpose, industry, method, date, amount], index) => ({
      prime_contract_id: id,
      agency,
      prime_vendor: `Vendor ${index + 1} LLC`,
      pin: `PIN${id}`,
      registration_date: date,
      registration_fiscal_year: 2027,
      contract_amount_band: amount >= 1_000_000 ? "$1 million–$9.99 million" : amount >= 100_000 ? "$100,000–$999,999" : "Under $100,000",
      award_method: method,
      industry,
      contract_purpose: purpose,
      current_registered_amount: amount,
      original_registered_amount: amount,
      registration_timing: "early_on_time",
      city_record_match: "none",
    })),
  };
}

async function registeredBody(search, rows) {
  const response = await handleContractsBrowse(
    new Request(`https://api.example.test/contracts?${registeredReadParams(parseContractsQuery(search))}`),
    { ANALYTICAL_PROJECTION: projection(rows) },
  );
  assert.equal(response.status, 200);
  return response.json();
}

function openPage(search = "") {
  const state = parseContractsQuery(search);
  const data = buildOpenContractsResult(SNAPSHOT, state, { clock: CLOCK, agencies: AGENCIES });
  return { state, ...data, html: renderContractsCapabilityPage(data.result, { state, options: data.options }) };
}

async function awardPage(search, rows) {
  const state = parseContractsQuery(search);
  const data = buildRegisteredContractsResult(await registeredBody(search, rows), state);
  return { state, ...data, html: renderContractsCapabilityPage(data.result, { state, options: data.options }) };
}

const visible = (html) => html.replace(/<(script|style)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

test("the open list is a thin document that leads with its records and ships only its island and collector scripts", () => {
  const { html, result } = openPage();
  assert.ok(Buffer.byteLength(html) <= RECORD_CARD_LIST_MAX_HTML_BYTES, `open list is ${Buffer.byteLength(html)} bytes`);
  assert.ok(result.results.length >= 3 && result.results.length <= CONTRACTS_PAGE_LIMIT);
  // The shared header names its translation keys on every page that carries it.
  assert.doesNotMatch(html.replace(/<header class="document-mast[\s\S]*?<\/header>/, ""), /id="tab-money"|data-i18n=/, "the application shell is not copied into the response");
  const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((match) => match[0]);
  assert.deepEqual(scripts, [
    '<script type="module" src="/contracts_island.mjs">',
    '<script type="module" src="/analytics.js?v=1.4.0">',
  ]);
  const firstRecord = html.indexOf('<li class="cap-row record-card"');
  assert.ok(firstRecord > 0 && firstRecord < 9000, "records begin near the top of the document");
  assert.match(html, /<a class="cap-hub-tab" href="\/browse\/contracts\/" aria-current="page" data-contracts-nav>Open RFPs<\/a>/);
});

test("the island stays under its byte budget and never reads another origin", () => {
  const source = fs.readFileSync("site/contracts_island.mjs", "utf8");
  assert.ok(Buffer.byteLength(source) < 6 * 1024, `island is ${Buffer.byteLength(source)} bytes`);
  assert.doesNotMatch(source, /https?:\/\/|workers\.dev|cityofnewyork/);
  assert.match(source, /location\.assign\(url\)/, "a failed swap falls back to a normal navigation");
  assert.match(source, /querySelector\("\.cap-row-main"\) \|\| row/, "the trail control has a host on a record card");
  assert.doesNotMatch(source, /querySelector\("\.cap-row-main"\)\.append/);
});

// The title an open row should show for a snapshot notice: the shared title rules
// applied to the published title as the page reads it (control characters read as
// spaces, runs of space collapsed), with the listed acronyms the solicitation
// headings restore. Which notice closes soonest rotates with the open population,
// so this follows the page's rules rather than assuming the first title has no
// acronym or stray character.
function expectedOpenTitle(notice) {
  const published = String(notice.short_title).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return cleanSolicitationDisplayTitle(normalizeProcurementTitle(published, { pin: notice.pin }).display_title);
}

// A long heading is cut at a word and ends in an ellipsis.
function assertOpenTitle(actual, notice) {
  const expected = expectedOpenTitle(notice);
  if (actual.endsWith("…") && actual !== expected) {
    assert.ok(expected.startsWith(actual.slice(0, -1)), `${actual} is a cut of ${expected}`);
  } else {
    assert.equal(actual, expected);
  }
}

test("a published title carrying a control character reads as words, and the expected open title follows the page", () => {
  const first = openPage().result.results[0];
  const source = SNAPSHOT.notices.find((notice) => notice.request_id === first.id);
  // City Record published two notices on 2026-12-30 whose titles carry U+001A.
  const title = "OPEN-ENDED \u001a JUSTICE INVOLVED SUPPORTIVE HOUSING (JISH)";
  const notice = { ...source, short_title: title, raw_title: title, display_title: null };
  const { result } = buildOpenContractsResult({ ...SNAPSHOT, notices: [notice] }, parseContractsQuery(""), { clock: CLOCK, agencies: AGENCIES });
  assert.equal(result.results[0].display_title, "Open-Ended Justice Involved Supportive Housing (JISH)");
  assertOpenTitle(result.results[0].display_title, notice);
});

test("open rows carry the capability's titles, identifiers, deadlines and agency links, and pass the Tier 1 audit", () => {
  const { html, result } = openPage();
  const first = result.results[0];
  const source = SNAPSHOT.notices.find((notice) => notice.request_id === first.id);
  assert.ok(source, "the first open row is a notice in the snapshot");
  assertOpenTitle(first.display_title, source);
  assert.ok(result.results.every((row) => !/^[^a-z]{40,}$/.test(row.display_title)), "no heading is all capitals");
  // The card carries the record id as its hook; the PIN itself stays on the record page.
  assert.ok(html.includes(` data-id="${first.id}"`), "the first open row carries its record id");
  if (first.pin) assert.doesNotMatch(visible(html), new RegExp(`PIN ${first.pin}`), "no PIN on the card");
  // The first open row is whichever solicitation currently closes soonest, so its deadline
  // and agency are read from the snapshot rather than pinned to one record.
  assert.match(html, new RegExp(`Responses due ${contractsDeadline(source.due_date).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  // Whether a given solicitation's agency resolves to a registered agency page rotates with the
  // open population, so assert the property over the rows rather than over the first one.
  const linked = result.results.filter((row) => row.agency_href);
  assert.ok(linked.length > 0, "open rows link the agencies the registry resolves");
  for (const row of linked) assert.ok(html.includes(`href="${row.agency_href}"`));
  const audit = auditCapabilityHtml(html, { route: "/browse/contracts/", maxBytes: RECORD_CARD_LIST_MAX_HTML_BYTES, requireShellMarker: true });
  assert.deepEqual(audit.failures, []);
  assert.ok(audit.bytes <= RECORD_CARD_LIST_MAX_HTML_BYTES);
  const xml = renderContractsCapabilityXml(result, { state: parseContractsQuery("") });
  const parity = assertCapabilityParity({ route: "/browse/contracts/", capabilityRef: "contracts.browse@1", capabilityPayload: result, html, xml });
  assert.deepEqual(parity.failures, []);
  assert.ok(parity.tokens.ids.length >= 3 && parity.tokens.titles.length >= 3);
  assert.match(xml, /capability="contracts\.browse@1"/);
});

test("a raw deadline stamp reads as New York time, never as an ISO string", () => {
  assert.equal(contractsDeadline("2026-12-02T10:00:00.000"), "Dec 2, 2026, 10:00 AM ET");
  assert.equal(contractsDeadline("2026-12-02T14:30:00.000"), "Dec 2, 2026, 2:30 PM ET");
  assert.equal(contractsDeadline("2026-12-02T00:00:00.000"), "Dec 2, 2026");
  assert.equal(contractsDeadline("not a date"), "");
  assert.equal(contractsCompactMoney(1_234_000_000), "$1.2B");
  assert.equal(contractsCompactMoney(150_800), "$150,800");
  assert.equal(readableLabel("COMPETITIVE SEALED BIDDING"), "Competitive sealed bidding");
  assert.equal(readableLabel("REQUEST FOR PROPOSAL (RFP)"), "Request for proposal (RFP)");
});

test("every active URL filter is one visible chip that clears exactly that filter", () => {
  const state = parseContractsQuery(NYCHA_URL.slice(1));
  const chips = activeFilterChips(state);
  assert.deepEqual(chips.map((chip) => chip.key), ["mode", "agency", "award_method", "industry"]);
  const byKey = Object.fromEntries(chips.map((chip) => [chip.key, new URL(chip.href, "https://cityscroll.org")]));
  assert.equal(byKey.agency.searchParams.has("ap_agency"), false);
  assert.equal(byKey.agency.searchParams.get("ap_industry"), "Goods");
  assert.equal(byKey.award_method.searchParams.has("ap_award_method"), false);
  assert.equal(byKey.award_method.searchParams.get("ap_agency"), "Housing Authority");
  assert.equal(byKey.industry.searchParams.has("ap_industry"), false);
  assert.equal(byKey.industry.searchParams.get("ap_award_method"), "COMPETITIVE SEALED BIDDING");
  assert.equal(byKey.mode.search, "", "removing the list kind returns to the open list");
});

test("agency and ap_agency are one filter, so a link written either way selects the same control", () => {
  for (const query of ["mode=award&agency=Housing+Authority", "mode=award&ap_agency=Housing+Authority"]) {
    assert.equal(parseContractsQuery(query).agency, "Housing Authority");
  }
  assert.equal(parseContractsQuery("agency=Aging").agency, "Aging");
  assert.equal(contractsHref(parseContractsQuery("mode=award&agency=Aging")), "/browse/contracts/?mode=award&ap_agency=Aging");
});

test("a list kind this page does not serve redirects instead of showing another list under its address", () => {
  assert.equal(canonicalContractsPath("https://cityscroll.org/browse/contracts/?mode=allrfp&q=bridge"), "/browse/contracts/?q=bridge");
  assert.equal(canonicalContractsPath("https://cityscroll.org/browse/contracts/?mode=archive"), "/browse/contracts/");
  assert.equal(canonicalContractsPath("https://cityscroll.org/browse/contracts/?min_amount=1000000&agency=Aging"), "/browse/contracts/?agency=Aging");
  assert.equal(canonicalContractsPath("https://cityscroll.org/browse/contracts/?ap_agency=Aging"), "/browse/contracts/");
  assert.equal(canonicalContractsPath("https://cityscroll.org/browse/contracts/?mode=award&ap_min=1"), null);
  assert.equal(canonicalContractsPath("https://cityscroll.org/browse/contracts/?mode=award"), null);
  assert.equal(canonicalContractsPath("https://cityscroll.org/browse/contracts/"), null);
});

test("recent awards read the registered population newest first, with every filter applied before the page is cut", async () => {
  const { result, html, state } = await awardPage("mode=award");
  assert.equal(result.population, "registered");
  assert.deepEqual(result.results.map((row) => row.id), ["CT100", "CT101", "CT102", "CT104", "CT103"]);
  assert.equal(result.total_matches, 5);
  const method = await awardPage("mode=award&ap_award_method=COMPETITIVE+SEALED+BIDDING&ap_industry=Goods");
  assert.deepEqual(method.result.results.map((row) => row.id), ["CT102", "CT104"]);
  assert.equal(method.result.total_matches, 2);
  assert.match(method.html, /Showing|2 registered contracts/);
  const keyword = await awardPage("mode=award&q=playground");
  assert.deepEqual(keyword.result.results.map((row) => row.id), ["CT101"]);
  assert.equal(activeFilterChips(state).length, 1);
  const audit = auditCapabilityHtml(html, { route: "/browse/contracts/?mode=award", requireShellMarker: true });
  assert.deepEqual(audit.failures, []);
  const parity = assertCapabilityParity({
    route: "/browse/contracts/?mode=award",
    capabilityRef: "contracts.browse@1",
    capabilityPayload: result,
    html,
    xml: renderContractsCapabilityXml(result, { state }),
  });
  assert.deepEqual(parity.failures, []);
});

test("a cursor continues the same ordered list and the page links to it", async () => {
  const state = parseContractsQuery("mode=award");
  const rows = Array.from({ length: 30 }, (_, index) => [`CT${200 + index}`, "Aging", `Senior meals ${index}`, "Human Services", "SMALL PURCHASE - WRITTEN", `2026-11-${String(30 - index).padStart(2, "0")}`, 1000 + index]);
  const response = await handleContractsBrowse(
    new Request(`https://api.example.test/contracts?${registeredReadParams(state)}`),
    { ANALYTICAL_PROJECTION: projection(rows.map((row) => [row[0], row[1], row[2], row[3], row[4], row[5].replace("2026-11-0", "2026-11-1"), row[6]])) },
  );
  const first = await response.json();
  assert.equal(first.results.length, CONTRACTS_PAGE_LIMIT);
  assert.equal(first.pagination.truncated, true);
  const built = buildRegisteredContractsResult(first, state);
  const html = renderContractsCapabilityPage(built.result, { state, options: built.options });
  assert.match(html, /rel="next"[^>]*>Next 25<\/a>/);
  const next = await handleContractsBrowse(
    new Request(`https://api.example.test/contracts?${registeredReadParams({ ...state, after: first.pagination.next_cursor })}`),
    { ANALYTICAL_PROJECTION: projection(rows.map((row) => [row[0], row[1], row[2], row[3], row[4], row[5].replace("2026-11-0", "2026-11-1"), row[6]])) },
  );
  const second = await next.json();
  assert.equal(second.results.length, 5);
  assert.equal(new Set([...first.results, ...second.results].map((row) => row.id)).size, 30);
});

test("the Housing Authority award selection explains the empty list instead of printing a zero total", async () => {
  const { html, state, result } = await awardPage(NYCHA_URL.slice(1));
  assert.equal(result.availability, "empty");
  const text = visible(html);
  assert.doesNotMatch(text, /Try a broader keyword/);
  assert.doesNotMatch(text, /\$0 across 0 contracts/);
  assert.doesNotMatch(html, /<details class="cap-market"/, "no analytics panel opens above the empty state");
  assert.match(html, /<h2 id="contracts-empty-title">No registered contracts for Housing Authority<\/h2>/);
  assert.match(text, /public authority/);
  assert.match(html, /href="\/browse\/contracts\/\?agency=Housing\+Authority"/);
  assert.match(html, /href="\/agencies\/housing-authority\/"/);
  const agency = html.match(/<select id="contracts-agency"[\s\S]*?<\/select>/)[0];
  assert.match(agency, /<option selected>Housing Authority<\/option>/);
  assert.doesNotMatch(agency, /<option selected>All agencies/);
  for (const key of ["mode", "agency", "award_method", "industry"]) {
    assert.match(html, new RegExp(`data-filter="${key}"`));
  }
  const method = html.match(/<select id="contracts-method"[\s\S]*?<\/select>/)[0];
  assert.match(method, /selected>Competitive sealed bidding<\/option>|value="COMPETITIVE SEALED BIDDING" selected/);
  assert.match(html, /<details class="cap-more-filters" open>/, "an active extra filter keeps its control visible");
  assert.equal(state.agency, "Housing Authority");
  assert.deepEqual(auditCapabilityHtml(html, { route: "/browse/contracts/", requireShellMarker: true }).failures, []);
});

test("an agency that exists but filters to nothing names the filters and offers removal, and only mentions a keyword the reader typed", async () => {
  const bare = await awardPage("mode=award&ap_agency=Transportation&ap_industry=Human+Services");
  const bareText = visible(bare.html);
  assert.match(bareText, /No registered contracts match this selection/);
  assert.doesNotMatch(bareText, /broader keyword/);
  assert.match(bare.html, /Remove Industry: Human Services/);
  const typed = await awardPage("mode=award&ap_agency=Transportation&q=zzzz");
  assert.match(visible(typed.html), /Try a broader keyword or remove the keyword/);
});

test("market context is a collapsed disclosure unless the link asks for it open", async () => {
  const closed = await awardPage("mode=award");
  assert.match(closed.html, /<details class="cap-market"><summary>Market context<\/summary>/);
  const open = await awardPage("mode=award&context=1");
  assert.match(open.html, /<details class="cap-market" open>/);
  assert.match(closed.html, /5 registered contracts with \$[\d.,]+[MK]? in current registered value/);
});

test("every select carries its current value and a closed filter set leaves no control showing a stale default", async () => {
  const open = openPage("agency=Aging");
  assert.match(open.html, /<select id="contracts-agency" name="agency"><option value="">All agencies<\/option>[\s\S]*<option selected>Aging<\/option>/);
  assert.doesNotMatch(open.html, /contracts-min/, "no open solicitation publishes an amount, so the open list offers no value floor");
  assert.deepEqual(activeFilterChips(open.state).map((chip) => chip.key), ["agency"]);
  const unknown = openPage("agency=Not+A+Listed+Agency");
  assert.match(unknown.html, /<option selected>Not A Listed Agency<\/option>/);
  assert.match(visible(unknown.html), /No open RFPs match this selection/);
  const awards = await awardPage("mode=award&ap_min=1000000");
  assert.match(awards.html, /<option value="1000000" selected>\$1M or more<\/option>/);
  assert.deepEqual(awards.result.results.map((row) => row.id), ["CT103"]);
  assert.deepEqual(activeFilterChips(awards.state).map((chip) => chip.key), ["mode", "min_amount"]);
});

test("the edge serves the capability document, its XML view, and a plain redirect for a retired list kind", async () => {
  const assets = {
    "/data/money_default_open.json": JSON.stringify(SNAPSHOT),
    "/data/money_procurement_agencies.json": JSON.stringify({ agencies: AGENCIES }),
  };
  const env = {
    ASSETS: { async fetch(request) {
      const body = assets[new URL(request.url).pathname];
      return body ? new Response(body, { status: 200, headers: { "content-type": "application/json" } }) : new Response("missing", { status: 404 });
    } },
  };
  const open = buildOpenContractsResult(SNAPSHOT, parseContractsQuery(""), { clock: CLOCK, agencies: AGENCIES });
  const firstOpenId = open.result.results[0].id;
  // determinism-lint: allow clock the test pins the evaluation moment the edge reads from the system clock.
  const realDate = globalThis.Date;
  globalThis.Date = class extends realDate {
    constructor(...args) { super(...(args.length ? args : [CLOCK.valueOf()])); }
    static now() { return CLOCK.valueOf(); }
  };
  try {
    const page = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/contracts/"), env);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);
    const html = await page.text();
    assert.ok(Buffer.byteLength(html) <= RECORD_CARD_LIST_MAX_HTML_BYTES);
    assert.match(html, /data-capability-ref="contracts\.browse@1"/);
    assert.doesNotMatch(html, /id="tab-money"/);
    const xml = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/contracts/", { headers: { accept: "application/xml" } }), env);
    assert.match(xml.headers.get("content-type"), /application\/xml/);
    const xmlBody = await xml.text();
    assert.match(xmlBody, /<cityscroll-view[^>]*capability="contracts\.browse@1"/);
    assert.match(xmlBody, new RegExp(firstOpenId));
    const viaQuery = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/contracts/?format=xml"), env);
    assert.equal(wantsSemanticXml(new Request("https://cityscroll.org/browse/contracts/?format=xml")), true);
    assert.match(viaQuery.headers.get("content-type"), /application\/xml/);
    const retired = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/contracts/?mode=allrfp"), env);
    assert.equal(retired.status, 302);
    assert.equal(new URL(retired.headers.get("location")).search, "");
  } finally {
    globalThis.Date = realDate;
  }
});

test("when the registered read cannot answer, recent awards say so with a 503 that is never cached", async () => {
  const env = { ASSETS: { async fetch() { return new Response("missing", { status: 404 }); } }, CONTRACTS_READ_MODEL: "https://contracts.invalid/contracts" };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("{}", { status: 503 });
  try {
    const response = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/contracts/?mode=award"), env);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const html = await response.text();
    assert.match(visible(html), /Recent awards could not be read/);
    assert.match(html, /href="\/browse\/contracts\/"/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a very long publisher title is cut at a word so the document keeps its byte budget", () => {
  const long = `${"Citywide emergency generator maintenance and repair services ".repeat(30)}end`;
  const openNotice = SNAPSHOT.notices.find((notice) => notice.due_date) || SNAPSHOT.notices[0];
  const snapshot = {
    ...SNAPSHOT,
    notices: [{ ...openNotice, display_title: long, short_title: long, due_date: "2099-01-01T00:00:00.000" }],
  };
  const state = parseContractsQuery("");
  const { result } = buildOpenContractsResult(snapshot, state, { clock: CLOCK, agencies: AGENCIES });
  const title = result.results[0].display_title;
  assert.ok(title.length <= 220 && title.endsWith("…"));
  assert.ok(!/\s…$/.test(title));
});

test("a configured external arrival keeps its return link and the document stays a capability view", () => {
  const state = parseContractsQuery("");
  const { result, options } = buildOpenContractsResult(SNAPSHOT, state, { clock: CLOCK, agencies: AGENCIES });
  const html = renderContractsCapabilityPage(result, {
    state,
    options,
    externalReturn: { href: "/partner/", label: "← Return to Partner Tool" },
  });
  assert.match(html, /← Return to Partner Tool/);
  assert.match(html, /<link rel="alternate" type="application\/xml"[^>]*href="\/browse\/contracts\/\?format=xml"/);
});

test("a stale open-solicitation snapshot is named and never reported as an empty list", () => {
  const stale = { ...SNAPSHOT, generated_at: "2026-11-01T00:00:00.000Z", open_as_of: "2026-11-01" };
  const state = parseContractsQuery("");
  const { result, options } = buildOpenContractsResult(stale, state, { clock: CLOCK, agencies: AGENCIES });
  const standalone = renderContractsCapabilityPage(result, { state, options });
  assert.match(standalone, /data-contracts-freshness="stale"/);
  assert.doesNotMatch(standalone, /Open all live bids/);
  const html = renderContractsCapabilityPage(result, {
    state, options, externalBridge: { basePath: "/partner/", label: "Bids & Offers" },
  });
  assert.match(html, /href="\/partner\/live#discover">Open all live bids in Bids &amp; Offers -&gt;/);
  // The post-deploy freshness smoke reads this marker; a stale page must carry it.
  assert.match(html, /data-contracts-freshness="stale"/);
  if (result.results.length) {
    assert.match(visible(html), /updated Nov 1, 2026/);
    assert.doesNotMatch(visible(html), /bounded extract, not a live citywide count/);
  } else {
    assert.match(visible(html), /cannot be confirmed|out of date/);
    assert.doesNotMatch(visible(html), /No open RFPs match/);
  }
});

test("a current open-solicitation snapshot carries no freshness warning marker and states its day", () => {
  const state = parseContractsQuery("");
  const { result, options } = buildOpenContractsResult(SNAPSHOT, state, { clock: CLOCK, agencies: AGENCIES });
  const html = renderContractsCapabilityPage(result, { state, options });
  assert.doesNotMatch(html, /data-contracts-freshness/);
  assert.match(html, /<p class="cap-provenance">[^<]*As of [^<]*\.<\/p>/);
  assert.match(html, /<li class="cap-row record-card"/);
});

test("a page number past the end answers the last page instead of an empty list", () => {
  const state = parseContractsQuery("page=99");
  const { result } = buildOpenContractsResult(SNAPSHOT, state, { clock: CLOCK, agencies: AGENCIES });
  assert.equal(state.page, Math.ceil(result.total_matches / CONTRACTS_PAGE_LIMIT));
  assert.ok(result.results.length > 0);
  assert.equal(result.pagination.truncated, false);
});
