import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { projectLeadDetail } from "../capabilities/leads.mjs";
import {
  LEAD_QUESTIONS_ALL_PATH,
  LEAD_QUESTIONS_ALL_URL,
  LEAD_QUESTIONS_PATH,
  LEAD_QUESTIONS_URL,
  MAX_SHORT_WORDS,
  THREE_RECORDS_HEADING,
  TWO_RECORDS_HEADING,
  buildInvestigateView,
  buildLeadQuestionsView,
  formatFigure,
  questionsForLead,
  renderLeadQuestionsPage,
} from "../site/lead_questions_page.mjs";
import { renderLeadDetailPage } from "../site/lead_page.mjs";
import { detectNodePageCruft, renderCivicDocumentMast } from "../site/civic_document_chrome.mjs";
import { renderBrowseLanding } from "../site/browse_view.mjs";
import { renderBrowseCapabilityPage } from "../site/browse_capability_page.mjs";
import edge, { edgeRequestKind } from "../site/pages_edge.mjs";
import { resolveAnalyticsSurface } from "../site/analytics_surface_taxonomy.mjs";
import { leadsRoute } from "../site/leads_page.mjs";
import {
  INPUT_PATHS,
  RECEIPT_PATH,
  RECEIPT_SCHEMA,
  compareFigures,
  compareIndexFigures,
  indexRows,
  pageItems,
  replayQuestionPages,
} from "../tools/replay_lead_question_pages.mjs";
import {
  FIXTURE_PATH as THIRD_RECORD_FIXTURE_PATH,
  RECEIPT_PATH as THIRD_RECORD_RECEIPT_PATH,
  applyFixture,
  replayThirdRecord,
} from "../tools/replay_question_third_record.mjs";

const at = (path) => new URL(`../site/${path}`, import.meta.url);
const read = (path) => readFileSync(at(path), "utf8");
const questionsText = read("data/lead_questions.json");
const questionsDoc = JSON.parse(questionsText);
const leadsText = read("data/leads.json");
const leadsDoc = JSON.parse(leadsText);
const investigateText = read("data/investigate_questions.json");
const investigateDoc = JSON.parse(investigateText);
const built = read("leads/questions/index.html");
const builtAll = read("leads/questions/all/index.html");
const foldedEntries = [...investigateDoc.questions, ...investigateDoc.set_aside];

const textOf = (html) => html.replace(/<(script|style)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ")
  .replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ");
const sectionOf = (id) => {
  const match = builtAll.match(new RegExp(`<article[^>]*data-question="${id}"[\\s\\S]*?</article>`));
  assert.ok(match, `no folded entry on the page for ${id}`);
  return textOf(match[0]);
};
const suggestedCardOf = (id) => {
  const match = builtAll.match(new RegExp(`<article[^>]*data-suggested-question="${id}"[\\s\\S]*?</article>`));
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

test("eighteen suggested questions render, every one ready, each saying what was read already and leaving a reader one to three steps", () => {
  const view = buildLeadQuestionsView(questionsDoc, leadsDoc, investigateDoc);
  assert.equal(view.questions.length, 18);
  assert.ok(view.questions.every((item) => item.state === "ready" && item.leads.length >= 1));
  assert.doesNotMatch(built, /One join away|data-question-gap/);
  assert.doesNotMatch(builtAll, /One join away|data-question-gap/);
  assert.match(builtAll, /All 18 are ready to open now\./);

  const ids = [...builtAll.matchAll(/data-suggested-question="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(ids, questionsDoc.questions.map((entry) => entry.id));
  assert.deepEqual([...built.matchAll(/data-question-row="([^"]+)"/g)].map((match) => match[1]), ids);

  for (const entry of view.questions) {
    const card = suggestedCardOf(entry.id);
    assert.ok(textOf(card).includes(entry.question), entry.id);
    assert.ok(entry.steps.length >= 1 && entry.steps.length <= 3, `${entry.id}: expected one to three steps`);
    for (const step of entry.steps) assert.ok(textOf(card).includes(step), `${entry.id}: missing step`);
    assert.ok(entry.read_already.length >= 1, `${entry.id}: says nothing was read already`);
    assert.match(card, /Already read together[\s\S]*Left for a reader/, entry.id);
  }
});

test("every number in an Already read together sentence is a figure of the lead it cites", () => {
  let figuresShown = 0;
  for (const entry of questionsDoc.questions) {
    const card = suggestedCardOf(entry.id);
    const items = [...card.matchAll(/<li data-read-lead="([^"]+)">([\s\S]*?)<\/li>/g)];
    assert.deepEqual(items.map((item) => item[1]), entry.read_already.map((item) => item.lead), entry.id);
    items.forEach(([, slug, html], index) => {
      assert.ok(entry.leads.includes(slug), `${entry.id}: reads a lead the card does not list`);
      const figures = leadsDoc.leads[slug].figures;
      const named = [...entry.read_already[index].text.matchAll(/\{([a-z0-9_]+)\}/g)].map((match) => match[1]);
      const shown = [...html.matchAll(/<b data-read-figure="([^"]+)" data-read-value="([^"]+)">([^<]*)<\/b>/g)];
      assert.deepEqual(shown.map((match) => match[1]), named, `${entry.id}.${slug}`);
      for (const [, name, value, text] of shown) {
        assert.equal(Number(value), figures[name].value, `${entry.id}.${slug}.${name}`);
        assert.equal(text, figures[name].value.toLocaleString("en-US"), `${entry.id}.${slug}.${name}`);
        figuresShown += 1;
      }
      // Outside the figures the sentence holds no digit.
      assert.doesNotMatch(html.replace(/<b data-read-figure[\s\S]*?<\/b>/g, "").replace(/&#?[a-z0-9]+;/g, ""), /[0-9]/, `${entry.id}.${slug}`);
    });
  }
  assert.ok(figuresShown >= 40, `${figuresShown} figures shown`);
});

test("a typed number, an unknown figure or a lead the card does not list fails the build of a read-already sentence", () => {
  const withRead = (read) => ({
    ...questionsDoc,
    questions: [{ ...questionsDoc.questions[0], read_already: [read] }, ...questionsDoc.questions.slice(1)],
  });
  const slug = questionsDoc.questions[0].leads[0];
  assert.throws(() => buildLeadQuestionsView(withRead({ lead: slug, text: "Found 12 of {out_of}." }), leadsDoc, investigateDoc), /a number must be a \{figure\} of lead/);
  assert.throws(() => buildLeadQuestionsView(withRead({ lead: slug, text: "Found {no_such_figure}." }), leadsDoc, investigateDoc), /has no figure named no_such_figure/);
  assert.throws(() => buildLeadQuestionsView(withRead({ lead: "one-bidder", text: "Found {count}." }), leadsDoc, investigateDoc), /cites a lead the question does not list/);
  assert.throws(() => buildLeadQuestionsView({
    ...questionsDoc,
    questions: [{ ...questionsDoc.questions[0], steps: ["One.", "Two.", "Three.", "Four."] }, ...questionsDoc.questions.slice(1)],
  }, leadsDoc, investigateDoc), /must include one to 3 steps left for a reader/);
});

test("a question that is one join away still renders its gap note, and cannot claim anything was read already", () => {
  const first = questionsDoc.questions[0];
  const { read_already: read, ...bare } = first;
  const oneJoin = { ...bare, leads: [], state: "one join away", not_yet_read_together: "The two files are held and have not been read together yet." };
  const doc = { ...questionsDoc, questions: [oneJoin, ...questionsDoc.questions.slice(1)] };
  const view = buildLeadQuestionsView(doc, leadsDoc, investigateDoc);
  assert.equal(view.questions[0].state, "one join away");
  const html = renderLeadQuestionsPage({ questionsDoc: doc, leadsDoc, investigateDoc });
  assert.match(html, /data-question-gap><b>Not yet read together:<\/b> The two files are held/);
  assert.match(html, /<span aria-hidden="true">·<\/span> One join away<\/span><\/div>/);
  assert.match(html, /<h4>First steps<\/h4>/);
  const long = renderLeadQuestionsPage({ questionsDoc: doc, leadsDoc, investigateDoc, allOnOnePage: true });
  assert.match(long, /data-question-gap><b>Not yet read together:<\/b> The two files are held/);
  assert.match(long, /17 are ready to open now/);
  assert.throws(() => buildLeadQuestionsView({ ...doc, questions: [{ ...oneJoin, leads: first.leads, read_already: read }, ...doc.questions.slice(1)] }, leadsDoc, investigateDoc),
    /one join away cannot list what was already read together/);
  assert.throws(() => buildLeadQuestionsView({ ...doc, questions: [{ ...oneJoin, not_yet_read_together: "" }, ...doc.questions.slice(1)] }, leadsDoc, investigateDoc),
    /must explain what is not yet read together/);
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

test("/leads/questions/all/ is the same renderer's page: every question open, anchored by its id, canonical to itself", () => {
  assert.equal(LEAD_QUESTIONS_ALL_PATH, "/leads/questions/all/");
  assert.equal(builtAll, renderLeadQuestionsPage({ questionsDoc, leadsDoc, investigateDoc, allOnOnePage: true }));
  assert.equal((builtAll.match(/<link rel="canonical"/g) || []).length, 1);
  assert.ok(builtAll.includes(`<link rel="canonical" href="${LEAD_QUESTIONS_ALL_URL}">`));
  assert.ok(builtAll.includes(`<meta property="og:url" content="${LEAD_QUESTIONS_ALL_URL}">`));
  assert.match(builtAll, /<title>Suggested questions, all on one page · Leads · CityScroll<\/title>/);
  assert.match(builtAll, /<a href="\/leads\/questions\/">Suggested questions<\/a>[\s\S]*?<span aria-current="page">All on one page<\/span>/);
  assert.deepEqual(detectNodePageCruft(builtAll.replaceAll("is not published yet.", "")), []);

  // Every question and every earlier entry, and the earlier entries byte for byte as the question page folds them.
  const items = pageItems(built);
  const allItems = pageItems(builtAll);
  assert.equal(allItems.size, 18 + 8 + 15);
  assert.equal(items.size, 8 + 15);
  for (const [key, html] of items) assert.equal(allItems.get(key), html, key);

  // Every question keeps its id as an anchor, once, and none is folded shut.
  for (const entry of questionsDoc.questions) {
    assert.equal(builtAll.split(` id="${entry.id}"`).length - 1, 1, entry.id);
  }
  assert.doesNotMatch(builtAll, /<details\b(?![^>]*\bopen\b)/);
  assert.doesNotMatch(builtAll, /<script\b/, "the long text must not need a script");
});

test("the question page links the long text once as 'All on one page'; the site menu and the long text do not", () => {
  assert.equal((built.match(/<a href="\/leads\/questions\/all\/"[^>]*>All on one page<\/a>/g) || []).length, 1);
  assert.equal((built.match(/href="\/leads\/questions\/all\/"/g) || []).length, 1);
  // On the long text the address appears only as its own canonical and share address.
  assert.doesNotMatch(builtAll, /href="\/leads\/questions\/all\/"/);
  assert.doesNotMatch(renderBrowseLanding({ cards: [] }), /\/leads\/questions\/all/);
  assert.doesNotMatch(renderCivicDocumentMast({ current: "leads" }), /\/leads\/questions\/all/);
});

test("every lead figure on both question pages equals site/data/leads.json", () => {
  for (const [address, html, compare] of [[LEAD_QUESTIONS_PATH, built, compareIndexFigures], [LEAD_QUESTIONS_ALL_PATH, builtAll, compareFigures]]) {
    const { compared, differences } = compare(html, leadsDoc);
    assert.deepEqual(differences, [], address);
    assert.ok(compared >= 100, `${address}: ${compared} figures compared`);
  }
  // A figure that drifts from the lead file is reported, not passed over.
  const first = questionsDoc.questions[0].leads[0];
  const drifted = structuredClone(leadsDoc);
  drifted.leads[first].count += 1;
  assert.ok(compareFigures(builtAll, drifted).differences.some((item) => item.lead === first && item.figure === "count"));
});

test("edge serves /leads/questions/all/ with the long text and sends the address without a slash to it", async () => {
  assert.deepEqual(leadsRoute("/leads/questions/all/"), { kind: "questions", all: true, slash: true });
  assert.deepEqual(leadsRoute("/leads/questions/all"), { kind: "questions", all: true, slash: false });
  const env = makeEnv();
  const noSlash = await edge.fetch(new Request("https://cityscroll.org/leads/questions/all"), env, {});
  assert.deepEqual([noSlash.status, noSlash.headers.get("location")], [301, "https://cityscroll.org/leads/questions/all/"]);

  const ok = await edge.fetch(new Request("https://cityscroll.org/leads/questions/all/"), env, {});
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("content-type"), /^text\/html/);
  const served = await ok.text();
  assert.match(served, /data-lead-questions-all="1"/);
  assert.ok(served.includes(`<link rel="canonical" href="${LEAD_QUESTIONS_ALL_URL}">`));
  assert.equal(served.replace(/\n<meta name="input-sha256" content="[0-9a-f]{64}">/, ""), builtAll);

  const head = await edge.fetch(new Request("https://cityscroll.org/leads/questions/all/", { method: "HEAD" }), env, {});
  assert.deepEqual([head.status, await head.text()], [200, ""]);
  const broken = await edge.fetch(new Request("https://cityscroll.org/leads/questions/all/"), makeEnv({ "/data/leads.json": null }), {});
  assert.equal(broken.status, 503);

  assert.equal(edgeRequestKind("https://cityscroll.org/leads/questions/all/"), "lead-questions");
  assert.equal(resolveAnalyticsSurface("/leads/questions/all/").surface, "lead-questions");
});

test("a lead page's Go deeper link lands on its question on the question page", () => {
  const slug = questionsDoc.questions[0].leads[0];
  const goDeeper = /<section[^>]*id="go-deeper"[\s\S]*?<\/section>/.exec(renderLeadDetailPage(leadsDoc, slug))?.[0] || "";
  const targets = [...goDeeper.matchAll(/href="\/leads\/questions\/#([^"]+)"/g)].map((match) => match[1]);
  assert.ok(targets.length >= 1);
  for (const id of targets) {
    assert.equal(built.split(` id="${id}"`).length - 1, 1, `${id} on the question page`);
    assert.equal(builtAll.split(` id="${id}"`).length - 1, 1, `${id} on the long text`);
  }
});

test("the replay of both question pages passes on the committed data and its receipt names its frozen inputs", () => {
  const result = replayQuestionPages({ questionsText, leadsText, investigateText, basePage: builtAll });
  assert.deepEqual(result.failures, []);
  assert.equal(result.verdict, "pass");
  assert.equal(result.items_compared, 41);

  const receipt = JSON.parse(readFileSync(new URL(`../${RECEIPT_PATH}`, import.meta.url), "utf8"));
  assert.equal(receipt.schema, RECEIPT_SCHEMA);
  assert.equal(receipt.verdict, "pass");
  assert.match(receipt.base_revision, /^[0-9a-f]{40}$/);
  assert.deepEqual(receipt.inputs.data.map((input) => input.path), [...INPUT_PATHS]);
  for (const input of [receipt.inputs.base_page, ...receipt.inputs.data]) {
    assert.match(input.sha256, /^[0-9a-f]{64}$/);
    assert.ok(input.bytes > 0);
  }
  assert.equal(receipt.items_compared, 41);
  assert.ok(receipt.not_established.length >= 1 && Number.isFinite(receipt.run_time_ms));
  assert.deepEqual(receipt.pages[LEAD_QUESTIONS_ALL_PATH].items_against_base_page.differences, []);
  assert.deepEqual(receipt.pages[LEAD_QUESTIONS_PATH].rows_against_base_page.differences, []);
  assert.ok(receipt.pages[LEAD_QUESTIONS_PATH].rows_against_base_page.lead_lines_compared >= 35);
  for (const page of Object.values(receipt.pages)) assert.deepEqual(page.figures_against_lead_file.differences, []);
  // A page that loses a question fails the replay.
  const short = JSON.stringify({ ...questionsDoc, questions: questionsDoc.questions.slice(1) });
  assert.equal(replayQuestionPages({ questionsText: short, leadsText, investigateText, basePage: builtAll }).verdict, "fail");
});

test("the question page is an index: one row per question that opens in place, the first one open", () => {
  const rows = indexRows(built);
  assert.deepEqual([...rows.keys()], questionsDoc.questions.map((entry) => entry.id));
  const view = buildLeadQuestionsView(questionsDoc, leadsDoc, investigateDoc);
  view.questions.forEach((entry, position) => {
    const row = rows.get(entry.id);
    assert.equal(row.split(` id="${entry.id}"`).length - 1, 1, entry.id);
    assert.equal(/<details open>/.test(row), position === 0, `${entry.id}: only the first row is open`);
    // The question and its figure sit beside the control; the control is named by the question and holds no visible words.
    const summary = /<div class="question-row-head">([\s\S]*?)<\/div>/.exec(row)[1];
    assert.ok(textOf(summary).includes(entry.question), entry.id);
    assert.doesNotMatch(summary, /<a\b/, `${entry.id}: a closed row holds no link`);
    assert.ok(row.includes(`<h3 class="question-row-title" id="${entry.id}-question">`) && row.includes(`<summary aria-labelledby="${entry.id}-question"><span class="sr-only">Open</span></summary>`), `${entry.id}: the control is named by the question`);
    for (const kind of entry.record_kinds) assert.ok(row.includes(`data-kinds="${[...new Set(entry.record_kinds)].join("|")}"`) && textOf(summary).includes(kind), entry.id);
    // One line per answering lead: the sentence is the link, the figures sit beside it.
    const lines = [...row.matchAll(/<li data-lead-ref="([^"]+)">([\s\S]*?)<\/li>/g)];
    assert.deepEqual(lines.map((line) => line[1]), entry.leads.map((lead) => lead.slug), entry.id);
    for (const [, slug, html] of lines) {
      assert.equal((html.match(/<a\b/g) || []).length, 1, `${entry.id}.${slug}`);
      assert.ok(html.includes(`<a href="/leads/${slug}"`), `${entry.id}.${slug}`);
      assert.match(html, /out of <span data-lead-out-of=[\s\S]* · read <time datetime="\d{4}-\d{2}-\d{2}">/, `${entry.id}.${slug}`);
    }
    assert.match(row, /<h4>Left for a reader<\/h4>/, entry.id);
    for (const step of entry.steps) assert.ok(textOf(row).includes(step), `${entry.id}: missing step`);
    assert.doesNotMatch(textOf(row), /[{}]/, `${entry.id}: a placeholder is shown`);
  });
  // The caution sentence, the correction link and 'All on one page' come before the list.
  const list = built.indexOf('id="questions"');
  for (const marker of ["a place to start asking, not a finding", 'href="https://cityscroll.org/about.html#contact"', "data-lead-questions-all-link"]) {
    const at = built.indexOf(marker);
    assert.ok(at !== -1 && at < list, marker);
  }
  // Chips and 'Open all' are added by the script, so none is in the document itself.
  assert.doesNotMatch(built.replace(/<script>[\s\S]*?<\/script>/g, ""), /<button\b/);
  assert.match(built, /<div class="question-pick" id="question-pick" data-record-kinds="[^"]+" hidden>/);
  assert.doesNotMatch(built, /position:\s*(?:sticky|fixed)/);
  // The earlier checks are folded shut and keep their ids.
  for (const id of ["to-check", "set-aside", ...foldedEntries.map((entry) => entry.id)]) assert.equal(built.split(` id="${id}"`).length - 1, 1, id);
});

test("the index shows each read-already entry's short sentence and the long text keeps the long one", () => {
  const rows = indexRows(built);
  const plain = (html) => textOf(html.replace(/<\/?(?:span|b)\b[^>]*>/g, ""));
  for (const entry of questionsDoc.questions) {
    for (const item of entry.read_already) {
      const figures = leadsDoc.leads[item.lead].figures;
      const filled = (template) => template.replace(/\{([a-z0-9_]+)\}/g, (_, name) => formatFigure(figures[name]));
      assert.ok(filled(item.short).split(/\s+/).length <= MAX_SHORT_WORDS, `${entry.id}.${item.lead}`);
      assert.ok(plain(rows.get(entry.id)).includes(filled(item.short)), `${entry.id}.${item.lead}: short sentence on the index`);
      assert.ok(!plain(rows.get(entry.id)).includes(filled(item.text)), `${entry.id}.${item.lead}: long text on the index`);
      assert.ok(plain(suggestedCardOf(entry.id)).includes(filled(item.text)), `${entry.id}.${item.lead}: long text on one page`);
    }
  }
  const [first] = questionsDoc.questions;
  const withShort = (short) => ({ ...questionsDoc, questions: [{ ...first, read_already: [{ ...first.read_already[0], short }, ...first.read_already.slice(1)] }, ...questionsDoc.questions.slice(1)] });
  const build = (short) => () => buildLeadQuestionsView(withShort(short), leadsDoc, investigateDoc);
  assert.throws(build("{count} " + "word ".repeat(MAX_SHORT_WORDS).trim()), /at most 20 allowed/);
  assert.doesNotThrow(build("{count} " + "word ".repeat(MAX_SHORT_WORDS - 1).trim()));
  assert.throws(build("{count} notices left {no_such_figure} days"), /no figure named no_such_figure/);
  assert.throws(build("{count} notices left {minimum_days days"), /placeholder is not filled/);
  assert.throws(build("{count} notices left } days"), /placeholder is not filled/);
  assert.throws(build("127 notices"), /not typed/);
  assert.throws(build(""), /no short sentence/);
});

test("a row's headline is the first answering lead's count, what it is out of and the lead file's unit, unless the question turns it off", () => {
  const view = buildLeadQuestionsView(questionsDoc, leadsDoc, investigateDoc);
  const rows = indexRows(built);
  const off = questionsDoc.questions.filter((entry) => entry.headline === false).map((entry) => entry.id);
  assert.deepEqual(off, ["comment-after-work-started", "bidding-together-then-subcontracting"]);
  for (const entry of view.questions) {
    const lead = leadsDoc.leads[entry.leads[0].slug];
    const shown = /<b data-headline-lead="([^"]+)" data-headline-count="(\d+)" data-headline-out-of="(\d+)">([^<]*)<\/b>/.exec(rows.get(entry.id));
    if (off.includes(entry.id) || lead.count === lead.out_of) {
      assert.equal(shown, null, `${entry.id}: no headline`);
      assert.equal(entry.headline, null, entry.id);
      continue;
    }
    assert.ok(shown, `${entry.id}: headline`);
    assert.deepEqual([shown[1], Number(shown[2]), Number(shown[3])], [lead.slug, lead.count, lead.out_of], entry.id);
    assert.equal(shown[4], `${lead.count.toLocaleString("en-US")} of ${lead.out_of.toLocaleString("en-US")} ${lead.figures.out_of.unit}`, entry.id);
  }
  assert.ok(rows.get("comment-time-and-early-signing").includes(">127 of 2,402 notices</b>") || leadsDoc.leads["comment-under-7-days"].count !== 127);
  // A count equal to what it is out of is never a headline, even when the question does not turn it off.
  const full = structuredClone(leadsDoc);
  const fullLead = full.leads[questionsDoc.questions[0].leads[0]];
  fullLead.count = fullLead.out_of;
  fullLead.figures.count.value = fullLead.out_of;
  assert.equal(buildLeadQuestionsView(questionsDoc, full, investigateDoc).questions[0].headline, null);
  const wrong = { ...questionsDoc, questions: [{ ...questionsDoc.questions[0], headline: true }, ...questionsDoc.questions.slice(1)] };
  assert.throws(() => buildLeadQuestionsView(wrong, leadsDoc, investigateDoc), /headline may only be set to false/);
});

const thirdFixtureText = readFileSync(new URL(`../${THIRD_RECORD_FIXTURE_PATH}`, import.meta.url), "utf8");
const thirdFixture = JSON.parse(thirdFixtureText);
const withFixtureLeads = { ...leadsDoc, leads: { ...leadsDoc.leads, ...thirdFixture.leads } };
const madeUpDoc = (question = thirdFixture.question) => ({ ...questionsDoc, questions: [question] });

test("a third record is one more row inside its question: one extra line while closed, the last line when opened", () => {
  assert.ok(Buffer.byteLength(thirdFixtureText) < 50_000, "the fixture stays small");
  const { question } = thirdFixture;
  const third = question.third_record;
  const lead = thirdFixture.leads[third.lead];
  const page = renderLeadQuestionsPage({ questionsDoc: madeUpDoc(), leadsDoc: withFixtureLeads, investigateDoc });
  const rows = indexRows(page);
  assert.deepEqual([...rows.keys()], [question.id], "one question stays one row");
  const row = rows.get(question.id);
  const head = row.slice(0, row.indexOf("<details"));
  assert.equal(textOf(head.slice(head.indexOf('<span class="question-row-third"'))).trim(), "+ Payments: 12 of 41 made-up pairs also appear in a made-up third register");
  assert.doesNotMatch(head, /<a\b/, "a closed row holds no link");
  const lines = [...row.matchAll(/<li data-lead-ref="([^"]+)"([^>]*)>([\s\S]*?)<\/li>/g)];
  assert.deepEqual(lines.map((line) => line[1]), [...question.leads, third.lead], "the third record follows the answering leads");
  const [, , marks, html] = lines.at(-1);
  assert.ok(marks.includes('data-third-record="Payments"'));
  const shown = textOf(html);
  assert.ok(shown.includes("Third record: Payments"));
  assert.ok(html.includes(`data-lead-count="${lead.count}">12<`) && html.includes(`data-lead-out-of="${lead.out_of}">41<`));
  assert.ok(shown.includes(`out of 41 ${lead.out_of_label} · read Jan 3, 2026`));
  assert.ok(shown.includes(`Usual explanation: ${lead.ordinary_explanations[0]}`));
  assert.ok(!shown.includes(lead.ordinary_explanations[1]), "only the first usual explanation is shown");
  assert.equal((html.match(/<a\b/g) || []).length, 1);
  assert.doesNotMatch(textOf(row), /[{}]/);
  // The long text keeps the third record inside the same card.
  const all = renderLeadQuestionsPage({ questionsDoc: madeUpDoc(), leadsDoc: withFixtureLeads, investigateDoc, allOnOnePage: true });
  const cards = [...pageItems(all).keys()].filter((key) => key.startsWith("question:"));
  assert.deepEqual(cards, [`question:${question.id}`]);
  assert.ok(textOf(pageItems(all).get(cards[0])).includes("Third record: Payments"));
  assert.deepEqual(compareIndexFigures(page, withFixtureLeads).differences, []);
  assert.deepEqual(compareFigures(all, withFixtureLeads).differences, []);
  // The lead that carries the third record links back to the question it deepens.
  assert.deepEqual(questionsForLead(madeUpDoc(), third.lead).map((item) => item.id), [question.id]);
});

test("questions read against a third record form the first group; with none the page has no group heading", () => {
  for (const page of [built, builtAll]) {
    assert.doesNotMatch(page, /records read together|data-third-record|data-third-lead|data-question-group|question-row-third/);
  }
  assert.equal(questionsDoc.questions.filter((entry) => entry.third_record !== undefined).length, 0, "the first published third record needs the replay receipt rewritten");
  const laid = applyFixture(questionsDoc, leadsDoc, thirdFixture);
  const page = renderLeadQuestionsPage({ ...laid, investigateDoc });
  const ids = laid.questionsDoc.questions.filter((entry) => entry.third_record).map((entry) => entry.id);
  assert.equal(ids.length, 3);
  const three = page.indexOf(`>${THREE_RECORDS_HEADING} <span class="question-group-count">3</span></h2>`);
  const two = page.indexOf(`>${TWO_RECORDS_HEADING} <span class="question-group-count">15</span></h2>`);
  assert.ok(three !== -1 && two > three, "three records above two");
  assert.equal(page.split("records read together").length - 1, 2);
  assert.doesNotMatch(page, /Eighteen questions to take further/);
  const rows = [...indexRows(page).keys()];
  assert.deepEqual(rows.slice(0, 3), ids, "the three-record rows come first, in file order");
  assert.deepEqual(rows.slice(3), questionsDoc.questions.map((entry) => entry.id).filter((id) => !ids.includes(id)));
  for (const id of ids) assert.ok(page.indexOf(` id="${id}"`) > three && page.indexOf(` id="${id}"`) < two, id);
  assert.equal([...indexRows(page).values()].filter((row) => row.includes("<details open>")).length, 1);
  assert.ok(indexRows(page).get(ids[0]).includes("<details open>"), "the first row of the page is the open one");
  assert.equal(page.split('id="questions"').length - 1, 1);
  assert.doesNotMatch(page.replace(/<script>[\s\S]*?<\/script>/g, ""), /<button\b/);
  assert.doesNotMatch(page, /position:\s*(?:sticky|fixed)/);
});

test("a third record whose lead is not published, a fourth record or a malformed third record fails the build", () => {
  const { question } = thirdFixture;
  const build = (change, leads = withFixtureLeads) => () => buildLeadQuestionsView(madeUpDoc({ ...question, ...change }), leads, investigateDoc);
  const third = (change) => ({ third_record: { ...question.third_record, ...change } });
  assert.doesNotThrow(build({}));
  assert.throws(build({}, leadsDoc), /unknown lead slug|not in the published lead file/);
  assert.throws(build({ leads: Object.keys(leadsDoc.leads).slice(0, 1), read_already: [] }, leadsDoc), /third_record: lead "fixture-third-record-a" is not in the published lead file/);
  assert.throws(build({ fourth_record: question.third_record }), /a fourth is refused/);
  assert.throws(build({ third_record: [question.third_record, question.third_record] }), /a fourth is refused/);
  assert.throws(build({ third_record: [question.third_record] }), /must be one object/);
  assert.throws(build({ third_record: null }), /must be one object/);
  assert.throws(build(third({ record_kind: "Award method" })), /unknown record kind "Award method"/);
  assert.throws(build(third({ lead: question.leads[0] })), /already answers the question/);
  assert.throws(build(third({ also: "more" })), /unknown field: also/);
  assert.throws(build(third({ short: "" })), /no short sentence/);
  assert.throws(build(third({ short: "12 made-up pairs" })), /not typed/);
  assert.throws(build(third({ short: "{out_of} made-up pairs" })), /must state the lead's \{count\}/);
  assert.throws(build(third({ short: "{count} made-up {no_such_figure}" })), /no figure named no_such_figure/);
  assert.throws(build(third({ short: `{count} ${"word ".repeat(MAX_SHORT_WORDS).trim()}` })), /at most 20 allowed/);
  assert.doesNotThrow(build(third({ short: `{count} ${"word ".repeat(MAX_SHORT_WORDS - 1).trim()}` })));
});

test("the third-record replay leaves both published pages byte for byte and its receipt names its frozen inputs", () => {
  const result = replayThirdRecord({
    questionsText,
    leadsText,
    investigateText,
    basePages: { [LEAD_QUESTIONS_PATH]: built, [LEAD_QUESTIONS_ALL_PATH]: builtAll },
    fixtureText: thirdFixtureText,
  });
  assert.deepEqual(result.failures, []);
  assert.equal(result.verdict, "pass");
  assert.equal(result.items_compared, 82);
  for (const page of Object.values(result.pages)) assert.ok(page.byte_identical && page.lines.count === 0);
  assert.equal(result.with_synthetic_fixture.rows_in_three_record_group, 3);
  assert.equal(result.with_synthetic_fixture.rows, questionsDoc.questions.length);

  const receipt = JSON.parse(readFileSync(new URL(`../${THIRD_RECORD_RECEIPT_PATH}`, import.meta.url), "utf8"));
  assert.equal(receipt.schema, RECEIPT_SCHEMA);
  assert.equal(receipt.verdict, "pass");
  assert.match(receipt.base_revision, /^[0-9a-f]{40}$/);
  assert.match(receipt.command, /^node tools\/replay_question_third_record\.mjs --check$/);
  assert.deepEqual(receipt.inputs.data.map((input) => input.path), [...INPUT_PATHS]);
  for (const input of [...receipt.inputs.base_pages, ...receipt.inputs.data, receipt.with_synthetic_fixture.fixture]) {
    assert.match(input.sha256, /^[0-9a-f]{64}$/);
    assert.ok(input.bytes > 0);
  }
  assert.equal(receipt.items_compared, 82);
  assert.deepEqual(receipt.failures, []);
  assert.ok(receipt.not_established.length >= 1 && Number.isFinite(receipt.run_time_ms));
  // A published page that changed fails the replay.
  const changed = replayThirdRecord({
    questionsText,
    leadsText,
    investigateText,
    basePages: { [LEAD_QUESTIONS_PATH]: built.replace("Suggested questions", "Other questions"), [LEAD_QUESTIONS_ALL_PATH]: builtAll },
    fixtureText: thirdFixtureText,
  });
  assert.equal(changed.verdict, "fail");
});
