import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

import {
  INVESTIGATE_PATH,
  buildInvestigateView,
  formatFigure,
  renderInvestigatePage,
} from "../tools/lib/investigate_page.mjs";
import { detectNodePageCruft } from "../site/civic_document_chrome.mjs";
import { renderBrowseLanding } from "../site/browse_view.mjs";
import { renderBrowseCapabilityPage } from "../site/browse_capability_page.mjs";

const at = (path) => new URL(`../site/${path}`, import.meta.url);
const read = (path) => readFileSync(at(path), "utf8");
const dataText = read("data/investigate_questions.json");
const data = JSON.parse(dataText);
const built = read("investigate/index.html");
const entries = [...data.questions, ...data.set_aside];
const textOf = (html) => html.replace(/<(script|style)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ")
  .replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ");
const sectionOf = (id) => {
  const match = built.match(new RegExp(`<article[^>]*data-question="${id}"[\\s\\S]*?</article>`));
  assert.ok(match, `no entry on the page for ${id}`);
  return textOf(match[0]);
};

test("the committed page is the render of the committed data file", () => {
  assert.equal(built, renderInvestigatePage(data));
  assert.equal(INVESTIGATE_PATH, "/investigate/");
  assert.match(built, /<link rel="canonical" href="https:\/\/cityscroll\.org\/investigate\/">/);
  // "is not published yet" is the plain fact about a list, not page filler.
  assert.deepEqual(detectNodePageCruft(built.replaceAll("is not published yet.", "")), []);
});

test("the page renders one entry per question, once each", () => {
  assert.ok(data.questions.length > 0 && data.set_aside.length > 0);
  assert.equal(new Set(entries.map((entry) => entry.id)).size, entries.length);
  assert.deepEqual([...built.matchAll(/data-question="([^"]+)"/g)].map((match) => match[1]), entries.map((entry) => entry.id));
  for (const entry of entries) assert.ok(sectionOf(entry.id).includes(entry.question));
});

test("every figure in the data file appears in its own entry", () => {
  for (const entry of entries) {
    const section = sectionOf(entry.id);
    assert.ok(Object.keys(entry.figures).length, `${entry.id} has no figure`);
    for (const [key, figure] of Object.entries(entry.figures)) {
      const shown = formatFigure(figure).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      assert.match(section, new RegExp(`(?<![\\d,.])${shown}(?![\\d%]|,\\d|\\.\\d)`), `${entry.id}.${key}`);
    }
  }
});

test("prose takes its numbers from the figures, so none can drift", () => {
  for (const entry of entries) {
    for (const field of ["read", "found", "usual_explanation", "does_not_show"]) {
      const bare = String(entry[field] || "").replace(/\{[^}]+\}/g, "").replace(/fiscal (?:years? )?\d{4}(?: (?:to|through) \d{4})?/g, "");
      assert.doesNotMatch(bare, /\d/, `${entry.id}.${field} types a number by hand`);
    }
  }
  const [question] = data.questions;
  assert.throws(() => buildInvestigateView({ ...data, questions: [{ ...question, found: "{no_such_figure}" }] }), /no_such_figure/);
  assert.throws(() => buildInvestigateView({ ...data, questions: [{ ...question, figures: { ...question.figures, spare: { value: 1 } } }] }), /spare/);
});

test("each entry explains itself and says what the count does not show", () => {
  for (const entry of data.questions) {
    for (const field of ["read", "found", "usual_explanation", "does_not_show"]) assert.ok(entry[field]?.length > 20, `${entry.id}.${field}`);
    const section = sectionOf(entry.id);
    assert.match(section, /Usual explanation/);
    assert.match(section, /What this does not show/);
  }
  for (const entry of data.set_aside) {
    assert.ok(entry.does_not_show?.length > 20, entry.id);
    assert.match(sectionOf(entry.id), /What this does not show/);
  }
});

test("every entry names a dated public source", () => {
  for (const entry of entries) {
    assert.ok(entry.sources.length, entry.id);
    for (const source of entry.sources) {
      assert.match(data.sources[source.id]?.url || "", /^https:\/\/[a-z0-9.-]*(?:nyc\.gov|checkbooknyc\.com|cityofnewyork\.us)\//);
      assert.match(source.read_on, /^2026-\d{2}-\d{2}$/);
    }
  }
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
  for (const word of new Set(text.toLowerCase().match(/[a-z]+/g))) {
    for (const [length] of WITHHELD_TERMS) {
      for (let start = 0; start + length <= word.length; start += 1) windows.add(word.slice(start, start + length));
    }
  }
  const withheld = new Set(WITHHELD_TERMS.map(([, value]) => value));
  return [...windows].filter((term) => withheld.has(digest(term)));
}

// Joined here so that the strings themselves appear nowhere in the repository.
const WITHHELD_STRINGS = [
  ["cityscroll-", "internal"], ["cityscroll-", "data"], ["cityscroll-", "product"], ["cityscroll-", "desk"],
  ["cityscroll-", "frontdoor"], ["way", "point-v"], ["minimum-", "necessary"], ["M", "NP"],
].map((halves) => halves.join(""));

test("nothing internal reaches the page or the data file", () => {
  assert.equal(withheldTermsIn("Commission on Human Rights").length, 1, "the check sees a listed word");
  for (const text of [built, dataText]) {
    assert.deepEqual(withheldTermsIn(text), []);
    assert.deepEqual(WITHHELD_STRINGS.filter((term) => text.includes(term)), []);
    assert.doesNotMatch(text, /\/Users\/|localhost|file:\/\//);
  }
});

test("a finding is worded as a count, never as a charge", () => {
  assert.doesNotMatch(textOf(built), /\b(?:late|inflated|overrun|fraud|improper|suspicious|abuse|waste|violat\w+|illegal|anomal\w+|red flags?)\b/i);
});

test("no list of records is offered, and each entry says so", () => {
  assert.equal(existsSync(at("data/investigate")), false);
  assert.doesNotMatch(built, /\.csv|\bdownload\b/i);
  for (const entry of data.questions) {
    assert.equal(entry.list, undefined, entry.id);
    assert.match(sectionOf(entry.id), /The list is not published yet/, entry.id);
  }
});

test("a named example is one contract with a link to the official record", () => {
  for (const entry of data.questions.filter((candidate) => candidate.example)) {
    assert.match(entry.example.contract_id, /^(?:CT|MA|MMA|CTA)\d+$/);
    assert.ok(entry.example.agency && entry.example.vendor);
    assert.ok(built.includes(`https://www.checkbooknyc.com/smart_search/citywide?search_term=${entry.example.contract_id}`));
  }
  assert.ok(data.set_aside.every((entry) => !entry.example));
});

test("the page uses the shared header and footer, one h1 and ordered headings", () => {
  assert.equal((built.match(/<h1\b/g) || []).length, 1);
  const levels = [...built.matchAll(/<h([1-6])\b/g)].map((match) => Number(match[1]));
  levels.reduce((previous, level) => { assert.ok(level <= previous + 1); return level; }, 0);
  assert.match(built, /class="document-mast/);
  assert.match(built, /class="node-footer/);
  assert.match(built, /href="https:\/\/cityscroll\.org\/about\.html#contact"/);
  assert.match(built, /a place to start asking, not a finding/);
  assert.doesNotMatch(built, /<table\b/);
  assert.doesNotMatch(textOf(built), /\d{4}-\d{2}-\d{2}/, "a date is printed as a machine date");
});

test("Browse links to the page once, and the sitemap lists it", () => {
  const landing = renderBrowseLanding({ cards: [] });
  assert.equal((landing.match(/href="\/investigate\/"/g) || []).length, 1);
  assert.match(read("sitemap.xml"), /<loc>https:\/\/cityscroll\.org\/investigate\/<\/loc>/);
});

test("the Browse page the site serves links to the page once", () => {
  const served = renderBrowseCapabilityPage({ items: [], search: { action: "/search/", parameter: "q", capability: "search.federated@1" } });
  assert.equal((served.match(/href="\/investigate\/"/g) || []).length, 1);
});
