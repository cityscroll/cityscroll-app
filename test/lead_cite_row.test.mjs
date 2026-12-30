import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  buildLeadCitationText,
  formatSourcesCsv,
  formatSourcesJson,
  renderLeadCiteOrReproduce,
} from "../site/cite_or_reproduce.mjs";
import { copyCitation } from "../site/cite_or_reproduce_client.mjs";
import { renderLeadDetailPage } from "../site/lead_page.mjs";
import { renderDatedCasePage } from "../site/dated_case_page.mjs";
import { buildDatedBandModel } from "../capabilities/lead_history.mjs";

const leadsDoc = JSON.parse(readFileSync(new URL("../site/data/leads.json", import.meta.url), "utf8"));

test("buildLeadCitationText produces CityScroll, title, read on <date>, and dated address", () => {
  const text = buildLeadCitationText({
    title: "127 contract notices left less than seven days to comment",
    readDate: "2026-12-04",
    datedUrl: "https://cityscroll.org/leads/comment-under-7-days@2026-12-29",
  });
  assert.equal(
    text,
    "CityScroll, 127 contract notices left less than seven days to comment, read on Dec 4, 2026, https://cityscroll.org/leads/comment-under-7-days@2026-12-29",
  );
  assert.ok(text.includes("https://cityscroll.org/leads/comment-under-7-days@2026-12-29"));
});

test("formatSourcesCsv and formatSourcesJson export publisher, record, address, date read with CSV formula guard", () => {
  const sources = [
    {
      publisher: "Department of Citywide Administrative Services",
      record: "City Record Online",
      address: "https://data.cityofnewyork.us/d/dg92-zbpx",
      date_read: "2026-12-04",
    },
    {
      publisher: "=SUM(1,2)",
      record: "Record, with comma",
      address: "https://www.checkbooknyc.com/",
      date_read: "2026-12-19",
    },
  ];
  const csv = formatSourcesCsv(sources);
  assert.match(csv, /^publisher,record,address,date read\n/);
  assert.ok(csv.includes("Department of Citywide Administrative Services,City Record Online,https://data.cityofnewyork.us/d/dg92-zbpx,2026-12-04"));
  assert.ok(csv.includes(`"'=SUM(1,2)","Record, with comma",https://www.checkbooknyc.com/,2026-12-19`));

  const parsed = JSON.parse(formatSourcesJson(sources));
  assert.equal(parsed.sources.length, 2);
  assert.deepEqual(parsed.sources[0], {
    publisher: "Department of Citywide Administrative Services",
    record: "City Record Online",
    address: "https://data.cityofnewyork.us/d/dg92-zbpx",
    date_read: "2026-12-04",
  });
});

test("lead page cite row includes Copy link, Copy dated link, Copy citation (with dated address), Sources CSV/JSON, and guarantee line", () => {
  const html = renderLeadDetailPage(leadsDoc, "comment-under-7-days");
  assert.ok(html);
  const row = html.match(/<section class="cite-reproduce[^"]*" data-cite-reproduce="1"[\s\S]*?<\/section>/)?.[0];
  assert.ok(row, "cite row missing on lead page");

  const controls = [...row.matchAll(/data-cite-control="([a-z-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(controls, ["plain-link", "dated-link", "citation", "sources-csv", "sources-json", "card-svg", "card-png"]);

  const plainCopy = row.match(/data-cite-control="plain-link"[^>]*data-copy-text="([^"]+)"/)?.[1];
  const datedCopy = row.match(/data-cite-control="dated-link"[^>]*data-copy-text="([^"]+)"/)?.[1];
  const citeCopy = row.match(/data-cite-control="citation"[^>]*data-citation="([^"]+)"/)?.[1];

  assert.equal(plainCopy, "https://cityscroll.org/leads/comment-under-7-days");
  assert.match(datedCopy, /^https:\/\/cityscroll\.org\/leads\/comment-under-7-days@\d{4}-\d{2}-\d{2}$/);
  assert.ok(citeCopy.includes(datedCopy), "citation must contain the dated address");
  assert.match(citeCopy, /^CityScroll, 127 contract notices left less than seven days to comment, read on Dec 4, 2026, /);
  assert.match(row, /data-cite-guarantee="1">The dated link keeps showing this read, even after newer reads are published\.</);
  assert.match(row, /role="status" aria-live="polite" data-cite-status="1"/);

  const csvHref = row.match(/data-cite-control="sources-csv"[^>]*href="data:text\/csv;charset=utf-8,([^"]+)"/)?.[1];
  assert.ok(csvHref);
  assert.match(decodeURIComponent(csvHref), /^publisher,record,address,date read\n/);

  const jsonHref = row.match(/data-cite-control="sources-json"[^>]*href="data:application\/json;charset=utf-8,([^"]+)"/)?.[1];
  assert.ok(jsonHref);
  const jsonSources = JSON.parse(decodeURIComponent(jsonHref)).sources;
  assert.ok(jsonSources.length >= 1);
  assert.ok(jsonSources[0].publisher && jsonSources[0].record && jsonSources[0].address && jsonSources[0].date_read);
});

test("dated case page cite row carries plain link, dated link, dated citation, and Sources CSV/JSON", () => {
  const item = {
    id: "crol-20261204022",
    lead: "comment-under-7-days",
    label: "candidate",
    statement: "Printed on {printed_on} with {days} days to comment.",
    sides: [{
      source: "City Record Online",
      record_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20261204022",
      read_on: "2026-12-28",
      fields: [
        { name: "printed_on", label: "Printed on", value: "2026-12-16" },
        { name: "days", label: "Days", value: 0 },
      ],
    }],
    differs: [],
    timeline: [],
    ordinary_explanation: "A corrected date.",
    would_settle_it: "Check Checkbook NYC.",
    sources: [{ source: "City Record Online", publisher: "DCAS", url: "https://a856-cityrecord.nyc.gov/", read_on: "2026-12-28" }],
  };
  const band = buildDatedBandModel({
    requestedDay: "2026-12-28",
    resolvedDay: "2026-12-28",
    exact: true,
    latestDay: "2026-12-30",
    latestTitle: "Latest title",
    plainHref: "/case/crol-20261204022",
    countThen: 119,
    countNow: 127,
  });
  const html = renderDatedCasePage(item, { band, leadTitle: "Comment under 7 days" });
  const row = html.match(/<section class="cite-reproduce[^"]*" data-cite-reproduce="1"[\s\S]*?<\/section>/)?.[0];
  assert.ok(row);
  assert.ok(row.includes('data-copy-text="https://cityscroll.org/case/crol-20261204022"'));
  assert.ok(row.includes('data-copy-text="https://cityscroll.org/case/crol-20261204022@2026-12-28"'));
  assert.ok(row.includes("https://cityscroll.org/case/crol-20261204022@2026-12-28"));
  assert.ok(row.includes('download="crol-20261204022-sources.csv"'));
  assert.ok(row.includes('download="crol-20261204022-sources.json"'));
});

test("copyCitation announces what was copied for Copy link, Copy dated link, and Copy citation", async () => {
  for (const [attr, text, announcement] of [
    ["data-copy-text", "https://cityscroll.org/leads/comment-under-7-days", "Link copied"],
    ["data-copy-text", "https://cityscroll.org/leads/comment-under-7-days@2026-12-29", "Dated link copied"],
    ["data-citation", "CityScroll, 127 notices, read on Dec 4, 2026, https://cityscroll.org/leads/comment-under-7-days@2026-12-29", "Citation copied"],
  ]) {
    let copied = null;
    const status = { textContent: "" };
    const button = {
      getAttribute: (name) => (name === attr ? text : name === "data-cite-copied" ? announcement : null),
      closest: () => ({ querySelector: () => status }),
    };
    const ok = await copyCitation(button, { copy: async (val) => { copied = val; return true; } });
    assert.equal(ok, true);
    assert.equal(copied, text);
    assert.equal(status.textContent, announcement);
  }
  assert.ok(renderLeadCiteOrReproduce({ title: "Test", plainUrl: "/leads/x", datedUrl: "/leads/x@2026-12-29" }).includes("data-cite-guarantee"));
});
