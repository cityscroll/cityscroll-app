// Each counted finding has its own page: the answer in its title and first
// sentence, its table, how it was counted, the date, its sources, a download
// and a line to cite.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { oversightFindingPage } from "../site/oversight_pages.mjs";
import edge, { edgeRequestKind } from "../site/pages_edge.mjs";
import { OVERSIGHT_FINDING_PAGES_PATH, OVERSIGHT_PAGE_SOURCE, oversightOutputs } from "../tools/build_oversight_page.mjs";
import {
  PROCUREMENT_OVERSIGHT_AGENCY_INDICATORS,
  PROCUREMENT_OVERSIGHT_INDICATORS,
  PROCUREMENT_OVERSIGHT_PAGE_SLUGS,
  procurementOversightPageUrl,
} from "../capabilities/procurement_oversight.mjs";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const indicators = JSON.parse(read(OVERSIGHT_PAGE_SOURCE));
const outputs = oversightOutputs(indicators);
const decode = (text) => text.replace(/<[^>]+>/g, "").replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&").trim();
const published = JSON.parse(read(OVERSIGHT_FINDING_PAGES_PATH)).pages;
const pageFor = (id) => published[PROCUREMENT_OVERSIGHT_PAGE_SLUGS[id]].html;
const heading = (html) => decode(/<h1>([\s\S]*?)<\/h1>/.exec(html)[1]);
const answer = (html) => decode(/<p class="oversight-answer">([\s\S]*?)<\/p>/.exec(html)[1]);
const tableRows = (html) => [...(/<table class="oversight-table">([\s\S]*?)<\/table>/.exec(html)[1].matchAll(/<tr>([\s\S]*?)<\/tr>/g))]
  .map((row) => [...row[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map((cell) => decode(cell[1])));

test("the four published figures open their pages", () => {
  assert.equal(PROCUREMENT_OVERSIGHT_PAGE_SLUGS.bid_competition, "one-bidder");
  assert.equal(PROCUREMENT_OVERSIGHT_PAGE_SLUGS.purchase_order_threshold_bunching, "20000-dollar-orders");
  assert.equal(PROCUREMENT_OVERSIGHT_PAGE_SLUGS.audit_recommendation_accountability, "audit-follow-up");
  assert.equal(PROCUREMENT_OVERSIGHT_PAGE_SLUGS.sub_vendor_reporting, "missing-subcontractors");

  const bids = pageFor("bid_competition");
  assert.equal(heading(bids), "One solicitation in seven drew a single bid");
  assert.equal(answer(bids), "81 of 583 solicitations drew a single bidder, across the results DOT, DEP and DCAS post online.");
  assert.deepEqual(tableRows(bids), [
    ["Agency", "Solicitations", "One bidder", "Share"],
    ["Citywide Administrative Services", "170", "41", "24.1%"],
    ["Transportation", "407", "40", "9.8%"],
    ["Environmental Protection", "6", "0", "Too few to compare"],
  ]);
  assert.ok(decode(bids).includes("Another 56 solicitations had no complete bidder list and are not counted."));
  assert.ok(decode(bids).includes('CityScroll. "One solicitation in seven drew a single bid." Files read December 26, 2026. cityscroll.org/oversight/one-bidder/'));

  const orders = pageFor("purchase_order_threshold_bunching");
  assert.match(answer(orders), /\b277\b.*exactly \$20,000.*\b209\b.*within \$100 below.*none.*within \$100 above/);
  // The figure is for one kind of order, and the page names it and shows the others.
  assert.match(answer(orders), /\(POC\)/);
  assert.deepEqual(tableRows(orders).map((row) => row.slice(1)), [
    ["Limit", "Exactly at it", "Within $100 below", "Within $100 above"],
    ["$20,000", "277", "209", "0"],
    ["$20,000", "139", "382", "6"],
    ["$35,000", "9", "4", "0"],
    ["None, read at $20,000", "78", "41", "31"],
    ["None, read at $35,000", "8", "18", "15"],
  ]);

  assert.match(answer(pageFor("audit_recommendation_accountability")), /^305 of 796 audit recommendations that still apply are not fully implemented/);
  assert.match(answer(pageFor("sub_vendor_reporting")), /^1,648 of 11,180 contracts marked as having subcontractors list none/);
});

test("the new findings render the published groups and explain their limits", () => {
  const expected = [
    ["noncomp_justifications", /2,423 emergency contracts list a term over 90 days/, 6, "Standard prime contracts", /whether the dates are correct/],
    ["subcontract_equity", /3\.8% of positive payment dollars/, 2, "Printed in an M/WBE category", /Whether an agency met a goal/],
    ["payment_seasonality", /June accounted for 7\.6%/, 12, "July 2025", /When the City ordered or received/],
    ["expense_category_forensics", /21\.6% of positive payment dollars/, 4, "Does not say what was bought", /What the City bought/],
  ];
  for (const [id, headline, rowCount, rowLabel, limits] of expected) {
    const html = pageFor(id);
    assert.match(heading(html), headline, id);
    const rows = tableRows(html).slice(1);
    assert.equal(rows.length, rowCount, id);
    assert.ok(rows.some(([label]) => label === rowLabel), id);
    assert.match(decode(html), limits, id);
    assert.doesNotMatch(rows.flat().join(" "), /\b(Inc|LLC|Corp)\b/, id);
  }
});

test("the committed pages, tables, list and llms.txt are what the builder writes", () => {
  assert.equal(outputs.size, 3);
  assert.deepEqual(Object.keys(published), Object.values(PROCUREMENT_OVERSIGHT_PAGE_SLUGS));
  for (const [path, content] of outputs) assert.equal(read(path), content, path);
});

test("the four findings show every printed agency with connected column help and notes", async () => {
  for (const id of PROCUREMENT_OVERSIGHT_INDICATORS) {
    const html = pageFor(id);
    const section = /<section[^>]*id="every-agency"[^>]*>([\s\S]*?)<\/section>/.exec(html);
    if (!PROCUREMENT_OVERSIGHT_AGENCY_INDICATORS.includes(id)) {
      assert.equal(section, null, id);
      continue;
    }
    assert.ok(section, id);
    assert.ok(html.indexOf('<table class="oversight-table">') < section.index, id);
    assert.match(section[1], /<h2 id="every-agency-title">Every agency<\/h2>/);
    const { rows, columns, fields, notes } = indicators.indicators[id].agency_rows;
    const rendered = tableRows(section[1]);
    assert.equal(rendered.length, rows.length + 1, id);
    assert.ok(rendered.every((row) => row.length === columns.length), id);
    assert.deepEqual(rendered.slice(1).map((row) => row[0]), rows.map((row) => row[0]), id);
    columns.forEach((column, index) => {
      assert.ok(section[1].includes(`aria-describedby="agency-column-${index}"`), column);
      const description = new RegExp(`<dd id="agency-column-${index}">([^<]+)</dd>`).exec(section[1]);
      assert.equal(decode(description[1]), fields[column].replace("City Record snapshot", "City Record files used here"));
      if (column.endsWith("_share") || column === "returning_vendor_rate") {
        rows.forEach((row, rowIndex) => {
          const cell = rendered[rowIndex + 1][index];
          if (row[index] === null) assert.equal(cell, "too few to give a share");
          else assert.match(cell, /%$/);
        });
      }
    });
    for (const note of notes) assert.ok(decode(section[1]).includes(note), id);
    assert.equal(await (await visit(new URL(procurementOversightPageUrl(id)).pathname)).text(), html, id);
    assert.ok(read("site/oversight/index.html").includes(`href="/oversight/${PROCUREMENT_OVERSIGHT_PAGE_SLUGS[id]}/#every-agency"`), id);
  }
});

test("every finding has a page that carries its whole answer", () => {
  assert.deepEqual(Object.keys(PROCUREMENT_OVERSIGHT_PAGE_SLUGS), [...PROCUREMENT_OVERSIGHT_INDICATORS]);
  assert.equal(new Set(Object.values(PROCUREMENT_OVERSIGHT_PAGE_SLUGS)).size, PROCUREMENT_OVERSIGHT_INDICATORS.length);
  const titles = new Set();
  for (const id of PROCUREMENT_OVERSIGHT_INDICATORS) {
    const slug = PROCUREMENT_OVERSIGHT_PAGE_SLUGS[id];
    const url = procurementOversightPageUrl(id);
    assert.match(slug, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.equal(url, `https://cityscroll.org/oversight/${slug}/`);
    const html = pageFor(id);
    const title = heading(html);
    titles.add(title);
    assert.ok(decode(/<title>([\s\S]*?)<\/title>/.exec(html)[1]).startsWith(title), id);
    assert.match(answer(html), /\d/, id);
    assert.ok(html.includes(`<link rel="canonical" href="${url}">`), id);
    const rows = tableRows(html);
    assert.ok(rows.length >= 2 && rows.every((row) => row.length === rows[0].length), id);
    assert.match(html, /<section id="how-it-was-counted"/);
    assert.match(html, /<h2>What this does not prove<\/h2>/);
    assert.match(decode(/<p class="oversight-read">([\s\S]*?)<\/p>/.exec(html)[1]), /[A-Z][a-z]+ \d{1,2}, 202\d\./, id);
    const sources = [.../<ul class="oversight-sources">([\s\S]*?)<\/ul>/.exec(html)[1].matchAll(/href="(https:\/\/[^"]+)"/g)].map((match) => match[1]);
    assert.ok(sources.length >= 1, id);
    assert.ok(html.includes(`href="/oversight/${slug}/table.csv" download="cityscroll-${slug}.csv"`), id);
    assert.ok(decode(/<p class="oversight-cite">([\s\S]*?)<\/p>/.exec(html)[1]).endsWith(`cityscroll.org/oversight/${slug}/`), id);

    const dataset = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)[1]);
    assert.equal(dataset["@type"], "Dataset");
    assert.equal(dataset.url, url);
    assert.equal(dataset.name, title);
    assert.ok(dataset.description.startsWith(answer(html)), id);
    assert.deepEqual(dataset.isBasedOn, sources);
    assert.match(dataset.dateModified, /^202\d-\d{2}-\d{2}$/);
    assert.equal(dataset.distribution[0].contentUrl, `${url}table.csv`);

    const csv = published[slug].table_csv.trimEnd().split("\n");
    assert.equal(csv.length, rows.length, id);
  }
  assert.equal(titles.size, PROCUREMENT_OVERSIGHT_INDICATORS.length);
});

test("the list links to every page, says each answer, and keeps the old section addresses", () => {
  const html = read("site/oversight/index.html");
  for (const id of PROCUREMENT_OVERSIGHT_INDICATORS) {
    const page = pageFor(id);
    assert.ok(html.includes(`href="/oversight/${PROCUREMENT_OVERSIGHT_PAGE_SLUGS[id]}/"`), id);
    assert.ok(decode(html).includes(answer(page)), id);
  }
  for (const anchor of [
    "small-purchases-at-the-limit", "subcontractor-payments", "contract-renewals", "capital-projects", "exclusion-lists",
    "audit-recommendations", "notice-deadlines", "bid-document-changes", "bid-competition", "leased-property-owners",
    "vendor-connections", "retroactive-registration", "awards-without-competition", "concentrated-markets",
    "lobbying-and-awards", "nonprofit-government-grants", "registered-value-growth", "days-to-first-payment",
    "solicitations-without-a-resolution", "planned-procurements", "payments-after-the-end-date",
    "large-registered-increases", "prequalified-list-awards", "technology-and-consulting",
    "emergency-contract-length", "mwbe-payment-share", "payments-by-month", "spending-categories", "reading-the-labels",
  ]) assert.ok(html.includes(`id="${anchor}"`), anchor);
});

test("the sitemap and llms.txt name every page", () => {
  const sitemap = read("site/sitemap.xml");
  const llms = read("site/llms.txt");
  assert.match(llms, /^# CityScroll\n/);
  assert.match(llms, /https:\/\/api\.cityscroll\.org\/mcp/);
  for (const id of PROCUREMENT_OVERSIGHT_INDICATORS) {
    const url = procurementOversightPageUrl(id);
    assert.ok(sitemap.includes(`<loc>${url}</loc>`), url);
    assert.ok(llms.includes(`](${url}): ${answer(pageFor(id))}`), url);
  }
  // Every address of ours that llms.txt names is a page this site serves.
  for (const [, path] of llms.matchAll(/https:\/\/cityscroll\.org(\/[^)\s]*)/g)) {
    if (path.startsWith("/oversight/")) continue;
    const file = path.endsWith("/") ? `site${path}index.html` : `site${path}`;
    assert.ok(existsSync(new URL(file, root)) || sitemap.includes(`https://cityscroll.org${path}<`), path);
  }
});

test("a title that states a share follows the figures", () => {
  const moved = structuredClone(indicators);
  for (const form of ["overview", "detail"]) {
    const { competition } = moved.indicators.bid_competition[form].figures;
    competition.single_bidder_solicitations = 115;
    competition.single_bidder_rate = "0.200348";
  }
  const { html } = JSON.parse(oversightOutputs(moved).get(OVERSIGHT_FINDING_PAGES_PATH)).pages["one-bidder"];
  assert.equal(heading(html), "One solicitation in five drew a single bid");
  assert.match(answer(html), /^115 of 583 /);
});

const assets = {
  async fetch(input) {
    const { pathname } = new URL(input.url || input);
    const file = new URL(`site${pathname.endsWith("/") ? `${pathname}index.html` : pathname}`, root);
    if (!existsSync(file)) return new Response("missing", { status: 404 });
    return new Response(readFileSync(file), { headers: { "Content-Type": pathname.endsWith(".json") ? "application/json" : "text/html; charset=utf-8" } });
  },
};
const notPublished = async () => new Response("missing", { status: 404 });
const visit = (path, init, published = notPublished) => edge.fetch(new Request(`https://cityscroll.org${path}`, init), { ASSETS: assets, DATA_PLANE_FETCH: published }, {});

/** What a refresh of the bid records publishes: the bid entry of the read model, counted again on a later day. */
function refreshedBids(change = () => {}) {
  const indicator = structuredClone(indicators.indicators.bid_competition);
  for (const form of ["overview", "detail"]) {
    const { competition, by_agency: agencies } = indicator[form].figures;
    competition.solicitations += 2;
    competition.solicitations_with_a_known_bidder_list += 1;
    competition.single_bidder_solicitations += 1;
    const dot = agencies.find((row) => row.agency === "DOT");
    dot.solicitations_with_a_known_bidder_list += 1;
    dot.single_bidder_solicitations += 1;
    indicator[form].vintage = { ...indicator[form].vintage, read_on: "2027-01-04" };
  }
  const document = { schema: "cityscroll.bid_ledger_competition.v1", build_commit: "example-commit", indicator };
  change(document);
  return document;
}
const publishes = (document) => async (url) => (new URL(url).pathname === "/data/bid-ledger/competition.json" ? Response.json(document) : notPublished());

test("the site serves every finding and its table at the address given out", async () => {
  const routes = JSON.parse(read("site/_routes.json"));
  assert.ok(routes.include.includes("/oversight/*"));
  for (const id of PROCUREMENT_OVERSIGHT_INDICATORS) {
    const { pathname } = new URL(procurementOversightPageUrl(id));
    assert.equal(edgeRequestKind(`https://cityscroll.org${pathname}`), "oversight-finding");
    const page = await visit(pathname);
    assert.equal(page.status, 200, pathname);
    assert.match(page.headers.get("Content-Type"), /^text\/html/);
    assert.equal(page.headers.get("X-Robots-Tag"), null);
    assert.equal(answer(await page.text()), answer(pageFor(id)));
    const table = await visit(`${pathname}table.csv`);
    assert.equal(table.status, 200, pathname);
    assert.equal(table.headers.get("Content-Type"), "text/csv; charset=utf-8");
    assert.equal(await table.text(), published[PROCUREMENT_OVERSIGHT_PAGE_SLUGS[id]].table_csv);
  }
});

test("an address without its slash moves, an unknown finding is a real 404, and the list is served", async () => {
  const bare = await visit("/oversight/one-bidder");
  assert.equal(bare.status, 301);
  assert.equal(bare.headers.get("Location"), "https://cityscroll.org/oversight/one-bidder/");
  for (const path of ["/oversight/no-such-finding/", "/oversight/constructor/", "/oversight/one-bidder/other.csv"]) {
    const missing = await visit(path);
    assert.equal(missing.status, 404, path);
    assert.equal(missing.headers.get("X-Robots-Tag"), "noindex", path);
    assert.match(await missing.text(), /href="\/oversight\/"/);
  }
  const head = await visit("/oversight/one-bidder/", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  for (const path of ["/oversight/", "/oversight/index.html"]) assert.equal(edgeRequestKind(`https://cityscroll.org${path}`), "asset", path);
  assert.match(await (await visit("/oversight/")).text(), /Where City contracting is worth a closer look/);
});

test("after a refresh of the bid records the page, its table, the list and llms.txt state the new figures", async () => {
  const committed = indicators.indicators.bid_competition.overview.figures;
  const one = committed.competition.single_bidder_solicitations + 1;
  const known = committed.competition.solicitations_with_a_known_bidder_list + 1;
  const sentence = `${one} of ${known} solicitations drew a single bidder`;
  const now = publishes(refreshedBids());
  const html = await (await visit("/oversight/one-bidder/", {}, now)).text();
  assert.ok(answer(html).startsWith(sentence));
  assert.ok(decode(html).includes("Files read January 4, 2027."));
  assert.ok(decode(html).includes(`Another ${committed.competition.solicitations + 2 - known} solicitations had no complete bidder list`));
  const dot = committed.by_agency.find((row) => row.agency === "DOT");
  const csv = await (await visit("/oversight/one-bidder/table.csv", {}, now)).text();
  assert.ok(csv.includes(`Transportation,${dot.solicitations_with_a_known_bidder_list + 1},${dot.single_bidder_solicitations + 1},`));
  const list = await visit("/oversight/", {}, now);
  assert.match(list.headers.get("Content-Type"), /^text\/html/);
  assert.ok(decode(await list.text()).includes(sentence));
  const llms = await visit("/llms.txt", {}, now);
  assert.equal(llms.headers.get("Content-Type"), "text/plain; charset=utf-8");
  assert.ok((await llms.text()).includes(sentence));
  assert.ok(JSON.parse(read("site/_routes.json")).include.includes("/llms.txt"));
  // The other findings are the ones built with the site.
  assert.equal(await (await visit("/oversight/repeat-renewals/", {}, now)).text(), published["repeat-renewals"].html);
});

/** What the daily reading of the City Record publishes: the notice timing entry, counted again. */
function refreshedNotices(change = () => {}) {
  const indicator = structuredClone(indicators.indicators.city_record_notice_timing);
  for (const form of ["overview", "detail"]) {
    indicator[form].figures.due_date_flags.short_window += 21;
    indicator[form].vintage = { ...indicator[form].vintage, snapshot_date: "2026-12-29" };
  }
  indicator.source_reads = { read_on: "2026-12-29", sources: [{ source: "City Record notices", read_on: "2026-12-29" }] };
  const document = { schema: "cityscroll.oversight_findings.v1", generated_at: "2026-12-29", indicators: { city_record_notice_timing: indicator } };
  change(document);
  return document;
}
const publishesBoth = (notices, bids) => async (url) => {
  const { pathname } = new URL(url);
  if (pathname === "/data/oversight-findings.json" && notices) return Response.json(notices);
  return pathname === "/data/bid-ledger/competition.json" && bids ? Response.json(bids) : notPublished();
};

test("after a reading of the City Record the notice page, its table and the lists state the new figures", async () => {
  const short = indicators.indicators.city_record_notice_timing.overview.figures.due_date_flags.short_window + 21;
  const sentence = `${short.toLocaleString("en-US")} City notices gave`;
  for (const bids of [null, refreshedBids(), { schema: "other" }]) {
    const now = publishesBoth(refreshedNotices(), bids);
    const html = decode(await (await visit("/oversight/short-deadlines/", {}, now)).text());
    assert.ok(html.includes(sentence));
    assert.ok(html.includes("December 29, 2026"));
    assert.ok((await (await visit("/oversight/short-deadlines/table.csv", {}, now)).text()).includes(`,${short},`));
    assert.ok(decode(await (await visit("/oversight/", {}, now)).text()).includes(sentence));
    assert.ok((await (await visit("/llms.txt", {}, now)).text()).includes(sentence));
  }
  const both = decode(await (await visit("/oversight/", {}, publishesBoth(refreshedNotices(), refreshedBids()))).text());
  assert.ok(both.includes(`${indicators.indicators.bid_competition.overview.figures.competition.single_bidder_solicitations + 1} of `));
  for (const bad of [{ schema: "other" }, refreshedNotices((document) => { delete document.indicators.city_record_notice_timing.source_reads; })]) {
    assert.equal(await (await visit("/oversight/short-deadlines/", {}, publishesBoth(bad))).text(), published["short-deadlines"].html);
  }
});

/** The dates a finding gives for one named source, which its job publishes with the figures. */
const READING_DATES = ["as_of", "snapshot_date", "captured_on", "pinned_on", "read_on", "contract_release_observed_on", "returns_retrieved_on"];

test("every finding page states the day of the last reading published for it", async () => {
  for (const id of Object.keys(indicators.indicators)) {
    const entry = structuredClone(indicators.indicators[id]);
    entry.source_reads = { read_on: "2027-01-04", sources: entry.source_reads.sources.map((row) => ({ ...row, read_on: "2027-01-04" })) };
    for (const { vintage } of [entry.overview, entry.detail]) {
      for (const field of READING_DATES) if (Object.hasOwn(vintage, field)) vintage[field] = "2027-01-04";
    }
    const now = publishesBoth({ schema: "cityscroll.oversight_findings.v1", indicators: { [id]: entry } });
    const path = new URL(procurementOversightPageUrl(id)).pathname;
    assert.ok(!decode(await (await visit(path)).text()).includes("January 4, 2027"), id);
    assert.ok(decode(await (await visit(path, {}, now)).text()).includes("January 4, 2027"), id);
  }
});

test("a page that dates its records gives the oldest reading behind it", () => {
  for (const [id, { source_reads: { read_on } }] of Object.entries(indicators.indicators)) {
    const page = decode(published[new URL(procurementOversightPageUrl(id)).pathname.split("/")[2]].html);
    const day = page.match(/Records read ([A-Z][a-z]+ \d+, \d{4})/)?.[1];
    if (day) assert.equal(new Date(`${day} UTC`).toISOString().slice(0, 10), read_on, id);
  }
});

test("published bid figures that cannot be read or used leave every page as it was built", async () => {
  const bad = [
    notPublished,
    async () => { throw new Error("unreachable"); },
    publishes({ schema: "other" }),
    publishes(refreshedBids((document) => { delete document.indicator.overview.headline; })),
    publishes(refreshedBids((document) => { delete document.indicator.overview.vintage.read_on; })),
    publishes(refreshedBids((document) => { delete document.indicator.detail.detail; })),
    publishes(refreshedBids((document) => { delete document.indicator.overview.figures.competition; delete document.indicator.detail.figures.competition; })),
  ];
  for (const [index, answerWith] of bad.entries()) {
    assert.equal(await (await visit("/oversight/one-bidder/", {}, answerWith)).text(), published["one-bidder"].html, `case ${index}`);
    assert.equal(await (await visit("/oversight/", {}, answerWith)).text(), read("site/oversight/index.html"), `case ${index}`);
    assert.equal(await (await visit("/llms.txt", {}, answerWith)).text(), read("site/llms.txt"), `case ${index}`);
  }
});

test("a finding that counts a closed and an open fiscal year of payments names both", () => {
  const document = structuredClone(indicators);
  const two = (id, change) => {
    for (const form of ["overview", "detail"]) change(document.indicators[id][form].vintage);
    return decode(oversightFindingPage(document, PROCUREMENT_OVERSIGHT_PAGE_SLUGS[id]).html);
  };
  const orders = two("purchase_order_threshold_bunching", (vintage) => { vintage.fiscal_years = [2026, 2027]; });
  assert.match(orders, /exactly \$20,000 in fiscal years 2026 and 2027, /);
  assert.match(orders, /Fiscal years 2026 and 2027\./);
  assert.match(two("sub_vendor_reporting", (vintage) => { vintage.spending_fiscal_years.last = 2027; }), /Payments in fiscal years 2026 and 2027; contracts from fiscal years/);
  assert.match(two("registration_retroactivity", (vintage) => { vintage.spending_window.fiscal_years = [2026, 2027]; }), /Payments in fiscal years 2026 and 2027\./);
  assert.match(answer(pageFor("purchase_order_threshold_bunching")), /exactly \$20,000 in fiscal year 2026, /);
});
