// Read-only Checked & Clean and Official Data & Arithmetic Audits sections on /leads/.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  CHECKED_AND_CLEAN_SCHEMA,
  OFFICIAL_CLAIM_AUDITS_SCHEMA,
  renderCheckedAndCleanSection,
  renderOfficialClaimAuditsSection,
} from "../site/leads_audit_sections.mjs";
import { renderLeadsFrontPage } from "../site/leads_page.mjs";
import edge from "../site/pages_edge.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const committedLeadsText = read("site/data/leads.json");
const committedLeads = JSON.parse(committedLeadsText);

const SAMPLE_CHECKED = {
  schema: CHECKED_AND_CLEAN_SCHEMA,
  scope: "Synthetic null-result screen sample.",
  results: [
    {
      id: "corporate_family_cobidding",
      kind: "null_result",
      title: "No solicitation drew bids from two members of one accepted corporate family",
      finding: "Every evaluated solicitation was checked for two or more bidders from the same accepted corporate family. None was found.",
      result: { value: 0, unit: "solicitations", label: "solicitations with an accepted corporate-family co-bid" },
      rate: "0/1517",
      denominators: [
        { value: 1517, unit: "solicitations", label: "solicitations evaluated" },
        { value: 63, unit: "corporate_families", label: "distinct accepted corporate families" },
      ],
      sources: [{ label: "NYC Open Data Bid Tabulations", url: "https://data.cityofnewyork.us/d/9k82-ys7w" }],
      does_not_establish: [
        { text: "That affiliated entities never bid on related contracts outside the evaluated solicitations." },
      ],
    },
  ],
  does_not_establish: [
    { text: "A clean screen states what was checked and does not prove absence outside the records read." },
  ],
};

const SAMPLE_AUDITS = {
  schema: OFFICIAL_CLAIM_AUDITS_SCHEMA,
  scope: "Synthetic official-publication arithmetic audit sample.",
  audits: [
    {
      id: "mwbe_printed_arithmetic_identities",
      title: "Printed M/WBE tables whose own totals and percentages do not add up",
      publication: {
        publisher: "City of New York",
        name: "M/WBE utilization plans and compliance reports",
        form: "published PDF tables",
        url: "https://www.nyc.gov/site/mwbe/index.page",
      },
      check: "Each printed total and percentage was recomputed from the other printed figures on the same page.",
      finding: "124 printed arithmetic identities did not equal the other figures printed on the page.",
      result: { value: 124, unit: "printed_identities", label: "printed arithmetic identities that do not hold" },
      rate: "124/57356",
      denominators: [
        { value: 57356, unit: "printed_identities", label: "printed arithmetic identities checked" },
      ],
      does_not_establish: [
        { text: "Why a printed figure differed from the sum of its parts, or that anyone acted improperly." },
      ],
    },
  ],
  does_not_establish: [
    { text: "An arithmetic discrepancy shows that published figures disagree with each other, not why." },
  ],
};

test("Checked & Clean and Official Data & Arithmetic Audits render denominators, primary-source links, and does_not_establish limits", () => {
  const checkedHtml = renderCheckedAndCleanSection(SAMPLE_CHECKED);
  assert.match(checkedHtml, /id="checked-and-clean"/);
  assert.match(checkedHtml, /Checked &amp; Clean/);
  assert.match(checkedHtml, /data-checked-clean-id="corporate_family_cobidding"/);
  assert.match(checkedHtml, /0\/1517/);
  assert.match(checkedHtml, /1,517<\/b> solicitations evaluated/);
  assert.match(checkedHtml, /https:\/\/data\.cityofnewyork\.us\/d\/9k82-ys7w/);
  assert.match(checkedHtml, /What this does not establish/);
  assert.match(checkedHtml, /outside the evaluated solicitations/);

  const auditsHtml = renderOfficialClaimAuditsSection(SAMPLE_AUDITS);
  assert.match(auditsHtml, /id="official-claim-audits"/);
  assert.match(auditsHtml, /Official Data &amp; Arithmetic Audits/);
  assert.match(auditsHtml, /data-official-audit-id="mwbe_printed_arithmetic_identities"/);
  assert.match(auditsHtml, /124\/57356/);
  assert.match(auditsHtml, /57,356<\/b> printed arithmetic identities checked/);
  assert.match(auditsHtml, /https:\/\/www\.nyc\.gov\/site\/mwbe\/index\.page/);
  assert.match(auditsHtml, /acted improperly/);

  // Invalid or absent documents render empty string cleanly.
  assert.equal(renderCheckedAndCleanSection(null), "");
  assert.equal(renderCheckedAndCleanSection({ schema: "wrong", results: [] }), "");
  assert.equal(renderOfficialClaimAuditsSection(null), "");
  assert.equal(renderOfficialClaimAuditsSection({ schema: "wrong", audits: [] }), "");
});

test("/leads/ front page renders both sections from data plane and degrades cleanly when absent", async () => {
  const html = renderLeadsFrontPage(committedLeads, {
    checkedAndClean: SAMPLE_CHECKED,
    officialClaimAudits: SAMPLE_AUDITS,
  });
  assert.match(html, /data-leads-checked-and-clean/);
  assert.match(html, /data-leads-official-audits/);
  assert.doesNotMatch(html.replace(/<script>[\s\S]*?<\/script>/, ""), /\bundefined\b|\bnull\b|NaN/);

  // Edge fetch with both files published on data plane.
  const envWithBoth = {
    ASSETS: { fetch: async () => new Response(committedLeadsText, { status: 200, headers: { "Content-Type": "application/json" } }) },
    DATA_PLANE_FETCH: async (url) => {
      const path = new URL(url).pathname;
      if (path === "/data/leads/checked-and-clean.json") return new Response(JSON.stringify(SAMPLE_CHECKED), { status: 200 });
      if (path === "/data/leads/official-claim-audits.json") return new Response(JSON.stringify(SAMPLE_AUDITS), { status: 200 });
      return new Response("not found", { status: 404 });
    },
  };
  const res = await edge.fetch(new Request("https://cityscroll.org/leads/"), envWithBoth, {});
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /data-leads-checked-and-clean/);
  assert.match(body, /data-leads-official-audits/);

  // Edge fetch when both files are missing still returns 200 cleanly without either section.
  const envMissing = {
    ASSETS: { fetch: async () => new Response(committedLeadsText, { status: 200, headers: { "Content-Type": "application/json" } }) },
    DATA_PLANE_FETCH: async () => new Response("not found", { status: 404 }),
  };
  const missingRes = await edge.fetch(new Request("https://cityscroll.org/leads/"), envMissing, {});
  assert.equal(missingRes.status, 200);
  const missingBody = await missingRes.text();
  assert.doesNotMatch(missingBody, /data-leads-checked-and-clean/);
  assert.doesNotMatch(missingBody, /data-leads-official-audits/);
});
