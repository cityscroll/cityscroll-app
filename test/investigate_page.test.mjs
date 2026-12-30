import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { projectLeadDetail } from "../capabilities/leads.mjs";
import {
  LEAD_QUESTIONS_PATH,
  LEAD_QUESTIONS_URL,
  buildInvestigateView,
  buildLeadQuestionsView,
  formatFigure,
  questionsForLead,
  renderLeadQuestionsPage,
} from "../site/lead_questions_page.mjs";
import { renderLeadDetailPage } from "../site/lead_page.mjs";
import { detectNodePageCruft } from "../site/civic_document_chrome.mjs";
import { renderBrowseLanding } from "../site/browse_view.mjs";
import { renderBrowseCapabilityPage } from "../site/browse_capability_page.mjs";
import edge, { edgeRequestKind } from "../site/pages_edge.mjs";
import { resolveAnalyticsSurface } from "../site/analytics_surface_taxonomy.mjs";

const at = (path) => new URL(`../site/${path}`, import.meta.url);
const read = (path) => readFileSync(at(path), "utf8");
const questionsText = read("data/lead_questions.json");
const questionsDoc = JSON.parse(questionsText);
const leadsText = read("data/leads.json");
const leadsDoc = JSON.parse(leadsText);
const investigateText = read("data/investigate_questions.json");
const investigateDoc = JSON.parse(investigateText);
const built = read("leads/questions/index.html");
const foldedEntries = [...investigateDoc.questions, ...investigateDoc.set_aside];

const textOf = (html) => html.replace(/<(script|style)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ")
  .replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ");
const sectionOf = (id) => {
  const match = built.match(new RegExp(`<article[^>]*data-question="${id}"[\\s\\S]*?</article>`));
  assert.ok(match, `no folded entry on the page for ${id}`);
  return textOf(match[0]);
};
const suggestedCardOf = (id) => {
  const match = built.match(new RegExp(`<article[^>]*data-suggested-question="${id}"[\\s\\S]*?</article>`));
  assert.ok(match, `no suggested question card on the page for ${id}`);
  return match[0];
};

function makeEnv(overrides = {}) {
  const files = {
    "/data/lead_questions.json": questionsText,
    "/data/leads.json": leadsText,
    "/data/investigate_questions.json": investigateText,
    ...overrides,
  };
  return {
    ASSETS: {
      async fetch(req) {
        const pathname = new URL(typeof req === "string" ? req : req.url).pathname;
        if (Object.hasOwn(files, pathname) && files[pathname] !== null) {
          return new Response(files[pathname], { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response("Not found", { status: 404 });
      },
    },
  };
}

test("the committed /leads/questions/ page is the exact render of the committed data files", () => {
  assert.equal(built, renderLeadQuestionsPage({ questionsDoc, leadsDoc, investigateDoc }));
  assert.equal(LEAD_QUESTIONS_PATH, "/leads/questions/");
  assert.equal(existsSync(at("investigate/index.html")), false, "static site/investigate/index.html should be removed");
  assert.match(built, new RegExp(`<link rel="canonical" href="${LEAD_QUESTIONS_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}">`));
  assert.deepEqual(detectNodePageCruft(built.replaceAll("is not published yet.", "")), []);
});

test("eighteen suggested questions render with 15 ready, 3 one join away, valid record kinds, and three steps each", () => {
  const view = buildLeadQuestionsView(questionsDoc, leadsDoc, investigateDoc);
  assert.equal(view.questions.length, 18);
  const ready = view.questions.slice(0, 15);
  const oneJoin = view.questions.slice(15);
  assert.ok(ready.every((item) => item.state === "ready" && item.leads.length >= 1));
  assert.equal(oneJoin.length, 3);
  assert.ok(oneJoin.every((item) => item.state === "one join away" && item.not_yet_read_together.length > 20));

  const ids = [...built.matchAll(/data-suggested-question="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(ids, questionsDoc.questions.map((entry) => entry.id));

  for (const entry of view.questions) {
    const card = suggestedCardOf(entry.id);
    assert.ok(textOf(card).includes(entry.question), entry.id);
    assert.equal(entry.steps.length, 3, `${entry.id}: expected 3 steps`);
    for (const step of entry.steps) assert.ok(textOf(card).includes(step), `${entry.id}: missing step`);
    if (entry.state === "one join away") {
      assert.match(card, /data-question-gap/);
      assert.ok(textOf(card).includes(entry.not_yet_read_together), `${entry.id}: missing gap note`);
    }
  }
});

test("every lead figure on /leads/questions/ equals site/data/leads.json and an unknown lead slug fails the build", () => {
  for (const entry of questionsDoc.questions) {
    const card = suggestedCardOf(entry.id);
    for (const slug of entry.leads) {
      const detail = projectLeadDetail(leadsDoc, slug);
      assert.ok(card.includes(`href="/leads/${slug}"`), `${entry.id}: missing link to /leads/${slug}`);
      assert.ok(card.includes(`data-lead-count="${detail.count}">${detail.count.toLocaleString("en-US")}<`), `${entry.id}.${slug}: count mismatch`);
      assert.ok(card.includes(`data-lead-out-of="${detail.out_of}">${detail.out_of.toLocaleString("en-US")}<`), `${entry.id}.${slug}: out_of mismatch`);
      assert.ok(textOf(card).includes(detail.title), `${entry.id}.${slug}: title mismatch`);
    }
  }

  // Naming an unknown lead slug fails loudly.
  const broken = {
    ...questionsDoc,
    questions: [
      { ...questionsDoc.questions[0], leads: ["no-such-lead-slug"] },
      ...questionsDoc.questions.slice(1),
    ],
  };
  assert.throws(() => buildLeadQuestionsView(broken, leadsDoc, investigateDoc), /unknown lead slug/i);
});

test("each lead page's Go deeper section lists the suggested questions referencing that lead", () => {
  const referencedSlugs = new Set(questionsDoc.questions.flatMap((entry) => entry.leads));
  assert.ok(referencedSlugs.size >= 25);
  for (const slug of referencedSlugs) {
    const expected = questionsForLead(questionsDoc, slug);
    assert.ok(expected.length >= 1, `${slug}: expected at least one question`);
    const html = renderLeadDetailPage(leadsDoc, slug);
    assert.ok(html, `${slug}: failed to render lead page`);
    const goDeeper = /<section[^>]*id="go-deeper"[\s\S]*?<\/section>/.exec(html)?.[0] || "";
    assert.ok(goDeeper, `${slug}: missing go-deeper section`);
    for (const question of expected) {
      assert.ok(goDeeper.includes(`href="/leads/questions/#${question.id}"`), `${slug}: missing link to ${question.id}`);
      assert.ok(textOf(goDeeper).includes(question.question), `${slug}: missing question text ${question.id}`);
    }
  }
});

test("edge serves /leads/questions/, 301-redirects /investigate/ and /leads/questions, and fails closed on missing data", async () => {
  const env = makeEnv();
  for (const oldPath of ["/investigate", "/investigate/", "/investigate/index.html", "/investigate/?ref=nav"]) {
    const res = await edge.fetch(new Request(`https://cityscroll.org${oldPath}`), env, {});
    assert.equal(res.status, 301, oldPath);
    const expectedLocation = oldPath.includes("?ref=nav")
      ? "https://cityscroll.org/leads/questions/?ref=nav"
      : "https://cityscroll.org/leads/questions/";
    assert.equal(res.headers.get("location"), expectedLocation, oldPath);
  }

  const noSlash = await edge.fetch(new Request("https://cityscroll.org/leads/questions"), env, {});
  assert.deepEqual([noSlash.status, noSlash.headers.get("location")], [301, "https://cityscroll.org/leads/questions/"]);

  const ok = await edge.fetch(new Request("https://cityscroll.org/leads/questions/"), env, {});
  assert.equal(ok.status, 200);
  const servedHtml = await ok.text();
  assert.match(servedHtml, /data-lead-questions-page="1"/);
  assert.match(servedHtml, /<meta name="input-sha256" content="[0-9a-f]{64}">/);

  const head = await edge.fetch(new Request("https://cityscroll.org/leads/questions/", { method: "HEAD" }), env, {});
  assert.deepEqual([head.status, await head.text()], [200, ""]);

  const broken = await edge.fetch(new Request("https://cityscroll.org/leads/questions/"), makeEnv({ "/data/lead_questions.json": null }), {});
  assert.equal(broken.status, 503);
  assert.equal(broken.headers.get("retry-after"), "60");

  assert.equal(edgeRequestKind("https://cityscroll.org/leads/questions/"), "lead-questions");
  assert.equal(edgeRequestKind("https://cityscroll.org/investigate/"), "lead-questions");
  assert.equal(resolveAnalyticsSurface("/leads/questions/").surface, "lead-questions");
  assert.equal(resolveAnalyticsSurface("/investigate/").surface, "lead-questions");
});

test("all eight earlier investigate questions and fifteen set-aside entries are folded in intact", () => {
  assert.equal(investigateDoc.questions.length, 8);
  assert.equal(investigateDoc.set_aside.length, 15);
  assert.equal(new Set(foldedEntries.map((entry) => entry.id)).size, foldedEntries.length);
  assert.deepEqual([...built.matchAll(/data-question="([^"]+)"/g)].map((match) => match[1]), foldedEntries.map((entry) => entry.id));

  for (const entry of foldedEntries) {
    const section = sectionOf(entry.id);
    assert.ok(section.includes(entry.question), entry.id);
    assert.ok(Object.keys(entry.figures).length, `${entry.id} has no figure`);
    for (const [key, figure] of Object.entries(entry.figures)) {
      const shown = formatFigure(figure).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      assert.match(section, new RegExp(`(?<![\\d,.])${shown}(?![\\d%]|,\\d|\\.\\d)`), `${entry.id}.${key}`);
    }
  }
  for (const entry of investigateDoc.questions) {
    const section = sectionOf(entry.id);
    assert.match(section, /Usual explanation/);
    assert.match(section, /What this does not show/);
  }
  for (const entry of investigateDoc.set_aside) {
    assert.match(sectionOf(entry.id), /What this does not show/);
  }
  const [question] = investigateDoc.questions;
  assert.throws(() => buildInvestigateView({ ...investigateDoc, questions: [{ ...question, found: "{no_such_figure}" }] }), /no_such_figure/);
  assert.throws(() => buildInvestigateView({ ...investigateDoc, questions: [{ ...question, figures: { ...question.figures, spare: { value: 1 } } }] }), /spare/);
});

// Terms that must never be published, kept as [length, digest] so that this
// public file does not publish them either.
const WITHHELD_TERMS = [
  [4, "4b125ec99a744705"],
  [5, "4a9909a9516d02fd"],
  [6, "b83c245bca83df00"],
  [6, "a4990bfdb3196fae"],
  [6, "c64a77871513eadd"],
  [9, "d2504e52b8b07484"],
  [9, "b34563e2ebeb7717"],
  [10, "22c2ada68577df8a"],
  [10, "57e49472979c2d0f"],
];
const digest = (term) => createHash("sha256").update(term).digest("hex").slice(0, 16);
function withheldTermsIn(text) {
  const windows = new Set();
  for (const word of new Set(text.toLowerCase().match(/[a-z]+/g) || [])) {
    for (const [length] of WITHHELD_TERMS) {
      for (let start = 0; start + length <= word.length; start += 1) windows.add(word.slice(start, start + length));
    }
  }
  const withheld = new Set(WITHHELD_TERMS.map(([, value]) => value));
  return [...windows].filter((term) => withheld.has(digest(term)));
}

const WITHHELD_STRINGS = [
  ["cityscroll-", "internal"], ["cityscroll-", "data"], ["cityscroll-", "product"], ["cityscroll-", "desk"],
  ["cityscroll-", "frontdoor"], ["way", "point-v"], ["minimum-", "necessary"], ["M", "NP"],
].map((halves) => halves.join(""));

test("nothing internal reaches the page or data files, and prose stays neutral", () => {
  assert.equal(withheldTermsIn("Commission on Human Rights").length, 1, "the check sees a listed word");
  for (const text of [built, questionsText, investigateText]) {
    assert.deepEqual(withheldTermsIn(text), []);
    assert.deepEqual(WITHHELD_STRINGS.filter((term) => text.includes(term)), []);
    assert.doesNotMatch(text, /\/Users\/|localhost|file:\/\//);
  }
  // Suggested questions JSON prose itself never uses accusatory verbs or charges.
  assert.doesNotMatch(questionsText, /\b(?:late|inflated|overrun|fraud|improper|suspicious|abuse|waste|illegal|anomal\w+|red flags?)\b/i);
});

test("the page uses the shared header and footer, one h1 and ordered headings", () => {
  assert.equal((built.match(/<h1\b/g) || []).length, 1);
  const levels = [...built.matchAll(/<h([1-6])\b/g)].map((match) => Number(match[1]));
  levels.reduce((previous, level) => { assert.ok(level <= previous + 1); return level; }, 0);
  assert.match(built, /class="document-mast/);
  assert.match(built, /class="node-footer/);
  assert.match(built, /href="https:\/\/cityscroll\.org\/about\.html#contact"/);
  assert.match(built, /a place to start asking, not a finding/);
  assert.doesNotMatch(textOf(built), /\d{4}-\d{2}-\d{2}/, "a date is printed as a machine date");
});

test("Browse and sitemap link to /leads/questions/", () => {
  const landing = renderBrowseLanding({ cards: [] });
  assert.equal((landing.match(/href="\/leads\/questions\/"/g) || []).length, 1);
  assert.match(read("sitemap.xml"), /<loc>https:\/\/cityscroll\.org\/leads\/questions\/<\/loc>/);
  const served = renderBrowseCapabilityPage({ items: [], search: { action: "/search/", parameter: "q", capability: "search.federated@1" } });
  assert.equal((served.match(/href="\/leads\/questions\/"/g) || []).length, 1);
});
