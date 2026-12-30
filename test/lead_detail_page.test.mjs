// Lead detail pages at /leads/<slug>: every figure is present in the lead file,
// the parts add up to the whole, no banned verb appears on any page, and
// unknown slugs return 404 with a link back to /leads/.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { LEAD_LABEL_MEANINGS, LEAD_MATCH_STATUSES, leadPageUrl, projectLeadDetail } from "../capabilities/leads.mjs";
import { resolveAnalyticsSurface } from "../site/analytics_surface_taxonomy.mjs";
import { leadShare } from "../site/leads_page.mjs";
import edge, { edgeRequestKind } from "../site/pages_edge.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const text = read("site/data/leads.json");
const file = JSON.parse(text);
const slugs = Object.keys(file.leads);
const BANNED_VERBS = /\b(violated|failed|suspicious)\b/i;

function site(body = text) {
  const asked = [];
  return {
    asked,
    env: {
      ASSETS: {
        fetch: async (request) => {
          asked.push(new URL(request.url).pathname);
          return body === null
            ? new Response("not found", { status: 404 })
            : new Response(body, { headers: { "content-type": "application/json" } });
        },
      },
      DATA_PLANE_FETCH: async () => new Response("not found", { status: 404 }),
    },
  };
}

const get = (path, { env } = site(), init) => edge.fetch(new Request(`https://cityscroll.org${path}`, init), env, {});

function stripMarkup(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
    .replace(/\s+/g, " ")
    .trim();
}

function allowedNumbersForLead(lead, siblingTitles) {
  const allowed = new Set(["100", "1"]);
  const collectNumbers = (value) => {
    for (const match of String(value ?? "").matchAll(/\b\d[\d,]*(?:\.\d+)?\b/g)) {
      allowed.add(match[0].replaceAll(",", ""));
    }
  };
  collectNumbers(lead.title);
  collectNumbers(lead.count);
  collectNumbers(lead.out_of);
  collectNumbers(lead.out_of_label);
  for (const fig of Object.values(lead.figures || {})) collectNumbers(fig.value);
  for (const part of lead.parts || []) {
    collectNumbers(part.value);
    collectNumbers(part.label);
    const share = leadShare(part.value, lead.out_of);
    collectNumbers(share);
  }
  if (lead.status_counts) {
    for (const val of Object.values(lead.status_counts)) collectNumbers(val);
  }
  for (const r of lead.what_was_read || []) {
    collectNumbers(r.source);
    collectNumbers(r.publisher);
    collectNumbers(r.read_on);
    const d = new Date(`${r.read_on}T00:00:00Z`);
    allowed.add(String(d.getUTCFullYear()));
    allowed.add(String(d.getUTCDate()));
  }
  if (lead.rule) {
    collectNumbers(lead.rule.citation);
    collectNumbers(lead.rule.text);
  }
  for (const list of [lead.ordinary_explanations, lead.does_not_show, lead.would_settle_it]) {
    for (const item of list || []) collectNumbers(item);
  }
  for (const t of siblingTitles) collectNumbers(t);
  return allowed;
}

test("every lead in site/data/leads.json renders cleanly, all parts add up, every number comes from the file, and no banned verb appears", async () => {
  assert.ok(slugs.length >= 30);
  const digest = createHash("sha256").update(text).digest("hex");

  for (const slug of slugs) {
    const detail = projectLeadDetail(file, slug);
    const pair = [...detail.record_kinds].sort().join("|");
    const siblingTitles = slugs
      .filter((other) => other !== slug && [...file.leads[other].record_kinds].sort().join("|") === pair)
      .map((other) => projectLeadDetail(file, other).title);

    const origin = site();
    const response = await get(`/leads/${slug}`, origin);
    assert.equal(response.status, 200, slug);
    assert.deepEqual(origin.asked, ["/data/leads.json"], slug);
    const html = await response.text();
    const mainHtml = /<main[\s\S]*?<\/main>/.exec(html)?.[0];
    assert.ok(mainHtml, `${slug}: missing <main>`);

    // Exact canonical & input digest, zero uninterpolated placeholders or JS leak words.
    assert.ok(html.includes(`<link rel="canonical" href="${leadPageUrl(slug)}">`), slug);
    assert.ok(html.includes(`<meta name="input-sha256" content="${digest}">`), slug);
    assert.doesNotMatch(mainHtml, /\bundefined\b|\bnull\b|NaN|\{[a-z_]+\}/, slug);

    // Zero banned verbs anywhere on the rendered page.
    const visibleText = stripMarkup(mainHtml);
    assert.doesNotMatch(visibleText, BANNED_VERBS, `${slug}: banned verb in page text`);

    // Parts add up to out_of, bar has no labels inside it, legend + sr-only table match parts.
    const partsSum = detail.parts.reduce((sum, part) => sum + part.value, 0);
    assert.equal(partsSum, detail.out_of, `${slug}: parts sum mismatch`);
    const barInner = /<div class="lead-stack" aria-hidden="true">([\s\S]*?)<\/div>/.exec(mainHtml)?.[1] ?? "";
    assert.equal(stripMarkup(barInner), "", `${slug}: part-of-whole bar must not print labels on the bar`);
    const legendValues = [...mainHtml.matchAll(/data-lead-part-value="(\d+)"/g)].map((m) => Number(m[1]));
    assert.deepEqual(legendValues, detail.parts.map((p) => p.value), `${slug}: legend values`);
    assert.equal(legendValues.reduce((a, b) => a + b, 0), detail.out_of, `${slug}: legend sum`);
    const srTable = /<table class="sr-only" data-lead-parts-table>([\s\S]*?)<\/table>/.exec(mainHtml)?.[1];
    assert.ok(srTable, `${slug}: missing sr-only breakdown table`);
    const tableRowCount = [...srTable.matchAll(/<tbody>([\s\S]*?)<\/tbody>/g)][0][1].match(/<tr>/g)?.length ?? 0;
    assert.equal(tableRowCount, detail.parts.length, `${slug}: sr-only table rows`);

    // Every number printed in main visible text comes from the lead file (or a valid share / sibling title).
    const allowed = allowedNumbersForLead(detail, siblingTitles);
    // Remove official source URLs from visible text before scanning numbers.
    const visibleNoUrls = visibleText.replace(/https?:\/\/\S+/g, " ");
    for (const match of visibleNoUrls.matchAll(/\b\d[\d,]*(?:\.\d+)?\b/g)) {
      const normalized = match[0].replaceAll(",", "");
      assert.ok(allowed.has(normalized), `${slug}: unexpected number ${match[0]} not traceable to lead file`);
    }

    // Where names were matched, show all four label counts with their plain sentences.
    if (detail.status_counts) {
      assert.match(mainHtml, /data-lead-labels/, slug);
      for (const status of LEAD_MATCH_STATUSES) {
        assert.match(
          mainHtml,
          new RegExp(`data-lead-status-count="${status}">${Number(detail.status_counts[status] ?? 0).toLocaleString("en-US")}<`),
          `${slug}: missing count for ${status}`,
        );
        assert.ok(visibleText.includes(LEAD_LABEL_MEANINGS[status]), `${slug}: missing meaning sentence for ${status}`);
      }
    } else {
      assert.doesNotMatch(mainHtml, /data-lead-labels/, slug);
    }

    // Cite row from cite_or_reproduce.mjs carries the plain canonical address.
    assert.match(mainHtml, /data-cite-reproduce="1"/, slug);
    assert.ok(mainHtml.includes(leadPageUrl(slug)), `${slug}: cite row missing canonical URL`);
  }
});

test("section order matches the spec for leads with a rule and for name-match leads", async () => {
  const ruleHtml = await (await get("/leads/comment-under-7-days")).text();
  const ruleOrder = [
    "<h1>127 contract notices left less than seven days to comment</h1>",
    'class="lead-out-of"',
    'id="breakdown"',
    'id="what-was-read"',
    'id="the-rule"',
    'id="ordinary-explanation"',
    'id="does-not-show"',
    'id="would-settle-it"',
    'id="go-deeper"',
    'data-cite-reproduce="1"',
  ].map((mark) => ruleHtml.indexOf(mark));
  assert.ok(ruleOrder.every((pos) => pos > 0), JSON.stringify(ruleOrder));
  assert.deepEqual(ruleOrder, [...ruleOrder].sort((a, b) => a - b));
  assert.match(ruleHtml, /out of <b data-lead-out-of="2402">2,402<\/b> public comment notices on proposed contract awards, read on <time datetime="2026-12-04">Dec 4, 2026<\/time>/);
  assert.match(ruleHtml, /9 RCNY 2-11\(c\)\(1\)/);

  const matchHtml = await (await get("/leads/loser-then-subcontractor")).text();
  const matchOrder = [
    "<h1>10 losing bidders were later named as a subcontractor under the winner</h1>",
    'class="lead-out-of"',
    'id="breakdown"',
    'id="name-matches"',
    'id="what-was-read"',
    'id="ordinary-explanation"',
    'id="does-not-show"',
    'id="would-settle-it"',
    'id="go-deeper"',
    'data-cite-reproduce="1"',
  ].map((mark) => matchHtml.indexOf(mark));
  assert.ok(matchOrder.every((pos) => pos > 0), JSON.stringify(matchOrder));
  assert.deepEqual(matchOrder, [...matchOrder].sort((a, b) => a - b));
  assert.doesNotMatch(matchHtml, /id="the-rule"/);
});

test("unknown slug answers 404 with a link to /leads/, trailing slash redirects 301, HEAD works, and unreadable leads.json answers 503", async () => {
  const missing = await get("/leads/no-such-lead-slug");
  assert.equal(missing.status, 404);
  assert.match(missing.headers.get("x-robots-tag") || "", /noindex/);
  const missingHtml = await missing.text();
  assert.match(missingHtml, /href="\/leads\/"/);

  const invalid = await get("/leads/Bad_Slug!");
  assert.equal(invalid.status, 404);

  const slashed = await get("/leads/comment-under-7-days/");
  assert.deepEqual([slashed.status, slashed.headers.get("location")], [301, "https://cityscroll.org/leads/comment-under-7-days"]);

  const head = await get("/leads/comment-under-7-days", site(), { method: "HEAD" });
  assert.deepEqual([head.status, await head.text()], [200, ""]);

  for (const body of [null, "{", JSON.stringify({ ...file, schema: "other" })]) {
    const broken = await get("/leads/comment-under-7-days", site(body));
    assert.equal(broken.status, 503);
    assert.equal(broken.headers.get("retry-after"), "60");
  }
});

test("lead detail route is registered across edge, taxonomy, and boundary files", () => {
  assert.equal(edgeRequestKind("https://cityscroll.org/leads/comment-under-7-days"), "lead");
  assert.equal(resolveAnalyticsSurface("/leads/comment-under-7-days").surface, "lead");
  assert.ok(JSON.parse(read("site/_routes.json")).include.includes("/leads/*"));
  assert.ok(JSON.parse(read("architecture/civic-engine-boundary.json")).civic_engine.pages_routes.includes("/leads/*"));
});
