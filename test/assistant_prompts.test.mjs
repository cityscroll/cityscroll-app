import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { buildDatedBandModel } from "../capabilities/lead_history.mjs";
import { projectLeadDetail } from "../capabilities/leads.mjs";
import {
  ASSISTANT_PROMPT_RULES,
  ASSISTANT_GUIDE_HREF,
  ASSISTANT_MCP_URL,
  buildCaseAssistantPrompts,
  buildLeadAssistantPrompts,
} from "../site/assistant_prompts.mjs";
import { copyCitation, installCiteOrReproduce } from "../site/cite_or_reproduce_client.mjs";
import { renderDatedCasePage } from "../site/dated_case_page.mjs";
import { renderLeadDetailPage } from "../site/lead_page.mjs";

const leadsDoc = JSON.parse(readFileSync(new URL("../site/data/leads.json", import.meta.url), "utf8"));

function allowedNumbersFromLead(detail) {
  const allowed = new Set();
  const collect = (value) => {
    for (const m of String(value ?? "").matchAll(/\b\d[\d,]*(?:\.\d+)?\b/g)) {
      allowed.add(m[0].replaceAll(",", ""));
    }
  };
  collect(detail.title);
  collect(detail.count);
  collect(detail.out_of);
  collect(detail.out_of_label);
  for (const fig of Object.values(detail.figures || {})) collect(fig.value);
  for (const list of [detail.ordinary_explanations, detail.does_not_show, detail.would_settle_it]) {
    for (const item of list || []) collect(item);
  }
  return allowed;
}

function assertNoInventedFigures(promptText, allowed) {
  const withoutUrlsAndSlugs = promptText
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/slug "[a-z0-9-]+"/g, " ")
    .replace(/id "[A-Za-z0-9-]+"/g, " ")
    .replace(/Case: [A-Za-z0-9-]+ \(lead: [a-z0-9-]+\)/g, " ");
  for (const m of withoutUrlsAndSlugs.matchAll(/\b\d[\d,]*(?:\.\d+)?\b/g)) {
    const normalized = m[0].replaceAll(",", "");
    assert.ok(allowed.has(normalized), `Unexpected figure ${m[0]} not present in lead/case data`);
  }
}

test("three published leads render closed Continue with an assistant prompts with MCP URL, tool calls, all four rules, and zero invented figures", () => {
  for (const slug of ["comment-under-7-days", "paid-over-the-limit", "former-managers-as-principals"]) {
    const detail = projectLeadDetail(leadsDoc, slug);
    const datedUrl = `https://cityscroll.org/leads/${slug}@2026-12-29`;
    const prompts = buildLeadAssistantPrompts({ lead: detail, datedUrl });
    const allowed = allowedNumbersFromLead(detail);

    for (const text of [prompts.go_deeper, prompts.opposite_story]) {
      assert.ok(text.includes(ASSISTANT_MCP_URL), `${slug}: missing MCP URL`);
      assert.ok(text.includes(`get_lead with slug "${slug}"`), `${slug}: missing get_lead call`);
      assert.ok(text.includes(`list_leads with cross "${detail.record_kinds[0]},${detail.record_kinds[1]}"`), `${slug}: missing list_leads call`);
      assert.ok(text.includes(datedUrl), `${slug}: missing dated address`);
      for (const rule of ASSISTANT_PROMPT_RULES) {
        assert.ok(text.includes(rule), `${slug}: missing rule ${rule}`);
      }
      assertNoInventedFigures(text, allowed);
    }
    for (const q of detail.would_settle_it) {
      assert.ok(prompts.go_deeper.includes(q), `${slug}: missing would_settle_it item`);
    }
    for (const exp of detail.ordinary_explanations) {
      assert.ok(prompts.opposite_story.includes(exp), `${slug}: missing ordinary_explanation item`);
    }
    assert.match(prompts.opposite_story, /Test the opposite story/);
    assert.match(prompts.opposite_story, /what record would confirm it/);

    const html = renderLeadDetailPage(leadsDoc, slug);
    assert.match(html, /<details class="assistant-prompts" id="continue-with-assistant" data-assistant-prompts="1">/, `${slug}: details must be closed by default`);
    assert.doesNotMatch(html, /<details class="assistant-prompts"[^>]*\bopen\b/, `${slug}: details must not be open by default`);
    assert.ok(html.includes("<summary class=\"assistant-prompts-summary\">Continue with an assistant</summary>"), slug);
    assert.ok(html.includes(`href="${ASSISTANT_GUIDE_HREF}"`), `${slug}: missing connector guide link`);
    assert.ok(html.includes('data-assistant-prompt="go-deeper"'), slug);
    assert.ok(html.includes('data-assistant-prompt="opposite-story"'), slug);
  }
});

test("two cases render closed Continue with an assistant prompts with get_case, get_lead, list_leads, all four rules, and zero invented figures", () => {
  const leadDetail = projectLeadDetail(leadsDoc, "comment-under-7-days");
  const cases = [
    {
      id: "crol-20261204022",
      lead: "comment-under-7-days",
      label: "candidate",
      statement: "Printed on {printed_on} with {days} days to comment.",
      sides: [{ source: "City Record Online", record_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20261204022", read_on: "2026-12-28", fields: [{ name: "printed_on", label: "Printed", value: "2026-12-16" }, { name: "days", label: "Days", value: 0 }] }],
      differs: ["printed_on"],
      timeline: [],
      ordinary_explanation: "A clerical date error that the agency reprinted six days later.",
      would_settle_it: "Check Checkbook NYC for whether registration occurred before comments closed.",
      sources: [{ source: "City Record Online", publisher: "DCAS", url: "https://a856-cityrecord.nyc.gov/", read_on: "2026-12-28" }],
    },
    {
      id: "bbl-2029620048",
      lead: "leased-and-vacant",
      label: "accepted",
      statement: "Leased lot {bbl} is marked vacant in MapPLUTO.",
      sides: [{ source: "DCAS COLP", record_url: "https://data.cityofnewyork.us/d/fn4k-qyk2", read_on: "2026-12-28", fields: [{ name: "bbl", label: "BBL", value: "2029620048" }] }],
      differs: [],
      timeline: [],
      ordinary_explanation: "The lot may be used for parking, staging, or an annex whose building sits on a neighboring lot.",
      would_settle_it: "Compare COLP agency use codes with active Checkbook NYC rent vouchers.",
      sources: [{ source: "DCAS COLP", publisher: "DCAS", url: "https://data.cityofnewyork.us/d/fn4k-qyk2", read_on: "2026-12-28" }],
    },
  ];
  for (const item of cases) {
    const parentLead = projectLeadDetail(leadsDoc, item.lead);
    const datedUrl = `https://cityscroll.org/case/${item.id}@2026-12-28`;
    const prompts = buildCaseAssistantPrompts({ item, lead: parentLead, datedUrl });
    const allowed = allowedNumbersFromLead(parentLead);

    for (const text of [prompts.go_deeper, prompts.opposite_story]) {
      assert.ok(text.includes(ASSISTANT_MCP_URL));
      assert.ok(text.includes(`get_case with id "${item.id}"`));
      assert.ok(text.includes(`get_lead with slug "${item.lead}"`));
      assert.ok(text.includes(datedUrl));
      for (const rule of ASSISTANT_PROMPT_RULES) assert.ok(text.includes(rule));
      assertNoInventedFigures(text, allowed);
    }
    assert.ok(prompts.go_deeper.includes(item.would_settle_it));
    assert.ok(prompts.opposite_story.includes(item.ordinary_explanation));

    const band = buildDatedBandModel({
      requestedDay: "2026-12-28",
      resolvedDay: "2026-12-28",
      exact: true,
      latestDay: "2026-12-30",
      latestTitle: "Latest",
      plainHref: `/case/${item.id}`,
      countThen: parentLead.count,
      countNow: parentLead.count,
    });
    const html = renderDatedCasePage(item, { band, leadTitle: parentLead.title, leadDetail: parentLead });
    assert.match(html, /<details class="assistant-prompts" id="continue-with-assistant" data-assistant-prompts="1">/);
    assert.ok(html.includes("Continue with an assistant"));
  }
  assert.ok(leadDetail.slug === "comment-under-7-days");
});

test("a lead or case with no ordinary explanation throws instead of emitting an empty prompt, and copyCitation copies prompt text", async () => {
  const detail = projectLeadDetail(leadsDoc, "comment-under-7-days");
  assert.throws(
    () => buildLeadAssistantPrompts({ lead: { ...detail, ordinary_explanations: [] }, datedUrl: "https://cityscroll.org/leads/comment-under-7-days@2026-12-29" }),
    /no ordinary explanations/i,
  );
  assert.throws(
    () => buildLeadAssistantPrompts({ lead: { ...detail, would_settle_it: [] }, datedUrl: "https://cityscroll.org/leads/comment-under-7-days@2026-12-29" }),
    /no 'what would settle it'/i,
  );
  assert.throws(
    () => buildCaseAssistantPrompts({ item: { id: "crol-1", lead: "comment-under-7-days", would_settle_it: "Check it.", ordinary_explanation: "" }, datedUrl: "https://cityscroll.org/case/crol-1@2026-12-28" }),
    /no ordinary explanation/i,
  );

  let copied = null;
  const status = { textContent: "" };
  const button = {
    getAttribute: (name) => (name === "data-copy-text" ? "Use the CityScroll connector" : name === "data-cite-copied" ? "Go deeper prompt copied" : null),
    closest: () => ({ querySelector: () => status }),
  };
  assert.equal(await copyCitation(button, { copy: async (t) => { copied = t; return true; } }), true);
  assert.equal(copied, "Use the CityScroll connector");
  assert.equal(status.textContent, "Go deeper prompt copied");
});

// A minimal element tree whose closest() follows selector-list semantics (comma lists,
// descendant combinators, attribute tests), so the delegated listener is exercised the
// way a browser resolves it rather than through a stub that accepts any selector.
function fakeElement(attrs = {}, parent = null) {
  const matchesCompound = (node, compound) => {
    const tests = [...compound.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)];
    assert.equal(tests.map((m) => m[0]).join(""), compound, `unsupported selector ${compound}`);
    return tests.every(([, name, value]) => name in node.attrs && (value === undefined || node.attrs[name] === value));
  };
  const matchesComplex = (node, complex) => {
    const compounds = complex.trim().split(/\s+/);
    if (!matchesCompound(node, compounds.at(-1))) return false;
    let ancestor = node.parent;
    for (let index = compounds.length - 2; index >= 0; index -= 1) {
      while (ancestor && !matchesCompound(ancestor, compounds[index])) ancestor = ancestor.parent;
      if (!ancestor) return false;
      ancestor = ancestor.parent;
    }
    return true;
  };
  const node = {
    attrs,
    parent,
    children: [],
    textContent: "",
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    closest(selector) {
      const list = selector.split(",");
      for (let current = node; current; current = current.parent) {
        if (list.some((complex) => matchesComplex(current, complex))) return current;
      }
      return null;
    },
    querySelector(selector) {
      for (const child of node.children) {
        if (matchesCompound(child, selector)) return child;
        const nested = child.querySelector(selector);
        if (nested) return nested;
      }
      return null;
    },
  };
  parent?.children.push(node);
  return node;
}

test("the delegated listener routes each click to the control that was pressed, in the cite row and the assistant block", async () => {
  const body = fakeElement();
  const citeRow = fakeElement({ "data-cite-reproduce": "1" }, body);
  const citeStatus = fakeElement({ "data-cite-status": "1" }, citeRow);
  const citation = fakeElement({ "data-cite-control": "citation", "data-citation": "CityScroll citation", "data-cite-copied": "Citation copied" }, citeRow);
  const datedLink = fakeElement({ "data-cite-control": "dated-link", "data-copy-text": "https://cityscroll.org/leads/a@2026-12-29", "data-cite-copied": "Dated link copied" }, citeRow);
  const sourcesCsv = fakeElement({ "data-cite-control": "sources-csv" }, citeRow);
  const cardPng = fakeElement({ "data-cite-control": "card-png", "data-card-svg-href": "/leads/a/card.svg" }, citeRow);
  const assistant = fakeElement({ "data-assistant-prompts": "1" }, body);
  const promptCard = fakeElement({}, assistant);
  const promptText = fakeElement({ "data-assistant-prompt": "go-deeper" }, promptCard);
  const promptButton = fakeElement({ "data-cite-control": "assistant-prompt", "data-copy-text": "Use the CityScroll connector", "data-cite-copied": "Go deeper prompt copied" }, promptCard);
  const assistantStatus = fakeElement({ "data-cite-status": "1" }, assistant);
  const stray = fakeElement({ "data-cite-control": "assistant-prompt", "data-copy-text": "outside any row" }, body);

  const copied = [];
  const fetched = [];
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const savedFetch = globalThis.fetch;
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  // The card download needs a document before it fetches; the failed fetch below ends it there.
  Object.defineProperty(globalThis, "document", { configurable: true, value: {} });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: async (text) => { copied.push(text); } } },
  });
  globalThis.fetch = async (href) => { fetched.push(href); return { ok: false }; };
  try {
    let listener = null;
    const doc = { addEventListener: (type, handler) => { if (type === "click") listener = handler; } };
    assert.equal(installCiteOrReproduce(doc), true);
    const click = async (target) => {
      listener({ target });
      await new Promise((resolve) => setImmediate(resolve));
    };

    await click(citation);
    assert.deepEqual(copied, ["CityScroll citation"]);
    assert.equal(citeStatus.textContent, "Citation copied");

    await click(datedLink);
    assert.deepEqual(copied, ["CityScroll citation", "https://cityscroll.org/leads/a@2026-12-29"]);
    assert.equal(citeStatus.textContent, "Dated link copied");

    await click(cardPng);
    assert.deepEqual(fetched, ["/leads/a/card.svg"], "the card button downloads; it must not be read as a copy");
    assert.equal(copied.length, 2);

    await click(promptButton);
    assert.equal(copied.at(-1), "Use the CityScroll connector");
    assert.equal(assistantStatus.textContent, "Go deeper prompt copied");
    assert.equal(citeStatus.textContent, "Dated link copied", "the cite row status is left alone");

    for (const inert of [sourcesCsv, citeRow, promptText, assistant, stray, body]) await click(inert);
    assert.equal(copied.length, 3, "plain downloads, row background, prompt text and controls outside a row copy nothing");
    assert.equal(fetched.length, 1);
  } finally {
    globalThis.fetch = savedFetch;
    if (savedDocument) Object.defineProperty(globalThis, "document", savedDocument);
    else delete globalThis.document;
    if (savedNavigator) Object.defineProperty(globalThis, "navigator", savedNavigator);
    else delete globalThis.navigator;
  }
});
