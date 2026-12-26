/**
 * The published guide is reachable from shared chrome and from the product
 * surfaces where a reader is most likely to need it, without a second help
 * system or private credentials in the URL.
 *
 *   node --test test/guide_contextual_access.test.mjs
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

import {
  GUIDE_HELP,
  GUIDE_HOME_HREF,
  renderGuideHelpLink,
} from "../site/guide_contextual_links.mjs";
import { renderCivicDocumentMast, renderNodeFooter } from "../site/civic_document_chrome.mjs";
import { scopeFromRouteHash } from "../site/scope_v0.mjs";
import { renderFollowingDocument, buildFollowingViewModel } from "../site/following_view.mjs";
import { renderCalendarSubscriptionHandoff } from "../site/calendar_subscription.mjs";
import { renderEdgeProvenanceInspector } from "../site/graph_edge_provenance.mjs";
import { renderCivicTimeLedgerPanel } from "../site/civic_time_ledger.mjs";
import { renderGuideHome } from "../site/guide_view.mjs";
import { loadGuide } from "../tools/build_guide_documents.mjs";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const home = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
const search = readFileSync(new URL("../site/search/index.html", import.meta.url), "utf8");
const i18n = readFileSync(new URL("../site/i18n.js", import.meta.url), "utf8");
const workspace = readFileSync(new URL("../site/app/workspace.mjs", import.meta.url), "utf8");

function helpCount(html, topic) {
  const { href } = GUIDE_HELP[topic];
  return [...html.matchAll(new RegExp(href.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))].length;
}

function primaryNavHrefs(html) {
  const nav = html.match(/<nav class="document-nav" aria-label="Primary"[^>]*>([\s\S]*?)<\/nav>/)?.[1] || "";
  return [...nav.matchAll(/href="([^"]+)"/g)].map((match) => match[1]);
}

test("each named control group has exactly one static guide article", () => {
  assert.deepEqual(Object.keys(GUIDE_HELP), [
    "following",
    "calendar",
    "connection",
    "asOf",
    "emptyCollection",
  ]);
  for (const item of Object.values(GUIDE_HELP)) {
    assert.equal(new URL(item.href, "https://cityscroll.org").pathname, item.href);
    assert.equal(item.href.includes("?"), false);
    assert.doesNotMatch(item.href, /token|session|watch_id|email=/i);
  }
});

test("an unknown help topic fails closed rather than inventing a destination", () => {
  assert.throws(() => renderGuideHelpLink("not-a-topic"), /unknown guide help topic/);
});

test("shared document mast stays timeline-and-action focused while footer carries Guide and Ask with AI", () => {
  const mast = renderCivicDocumentMast({ current: "browse" });
  assert.deepEqual(primaryNavHrefs(mast), [
    "/now/",
    "/near-you/",
    "/following/",
    "/browse/",
    "/search/",
  ]);
  assert.match(mast, /<a aria-current="page" href="\/browse\/"[^>]*>Browse<\/a>/);
  assert.doesNotMatch(mast, /href="\/guide\/"/);
  assert.doesNotMatch(mast, /href="\/use-with-ai\/"/);

  const footer = renderNodeFooter();
  assert.match(footer, /<a href="\/guide\/">Guide<\/a>/);
  assert.match(footer, /<a class="ask-with-ai-link" href="\/use-with-ai\/">Ask with AI<\/a>/);
  assert.match(footer, /<a href="\/about.html">About the data<\/a>/);
  assert.doesNotMatch(footer, /changelog/i);
});

test("Near You place query carries across timeline-and-action primary routes without adding Guide", () => {
  const mast = renderCivicDocumentMast({
    current: "near-you",
    scope: scopeFromRouteHash("#map?level=community_district&id=M03&parent=Manhattan&lens=meetings"),
  });
  assert.match(mast, /href="\/browse\/\?boro=Manhattan&amp;cd=M03"/);
  assert.doesNotMatch(mast, /href="\/guide\/"/);
});

test("the homepage and search document expose Guide without a second primary-nav pill on Search", () => {
  assert.match(home, /<nav class="now-entry-row" aria-label="Primary">[\s\S]*href="\/guide\/"/);
  assert.match(home, /href="\/guide\/"[^>]*data-i18n="footer_guide">Guide<\/a>/);
  assert.doesNotMatch(home, /footer_changelog">Changelog/);
  assert.doesNotMatch(search, /now-entry-row/);
  assert.match(search, /<footer class="node-footer[^"]*">[\s\S]*<a href="\/guide\/">Guide<\/a>/);
  assert.doesNotMatch(search, /footer_changelog">Changelog/);
  assert.match(i18n, /footer_guide:\s*"Guide"/);
  assert.match(i18n, /nav_guide:\s*"Guide"/);
});

test("Following offers one help link for creating a watch, with no watch credentials in it", () => {
  const html = renderFollowingDocument(buildFollowingViewModel({}));
  assert.equal(helpCount(html, "following"), 1);
  assert.match(html, /How to follow a search/);
  assert.equal(primaryNavHrefs(html).includes(GUIDE_HOME_HREF), false);
  assert.match(html, /<a href="\/guide\/">Guide<\/a>/);
  assert.doesNotMatch(html, /\/guide\/[^"]*\?(?:[^"]*(?:token|session|email)=)/i);
});

test("calendar handoff, connection evidence, as-of, and empty collections each get one help link", () => {
  const calendar = renderCalendarSubscriptionHandoff({
    feedUrl: "https://api.cityscroll.org/calendar.ics?lens=meetings",
    webcalUrl: "webcal://api.cityscroll.org/calendar.ics?lens=meetings",
    scopeLabel: "Hearings and meetings",
  });
  assert.equal(helpCount(calendar, "calendar"), 1);
  assert.match(calendar, /How to put dates in your calendar/);
  assert.doesNotMatch(calendar, /persistent overlay|tooltip/i);

  const inspector = renderEdgeProvenanceInspector({
    claim_id: "claim-1",
    label: "Related record",
    how: { warrant_class: "exact" },
    confidence: { identity_stance: "same" },
  }, { open: true });
  assert.equal(helpCount(inspector, "connection"), 1);

  const asOf = renderCivicTimeLedgerPanel({ path: "/agencies/parks-and-recreation/" });
  assert.equal(helpCount(asOf, "asOf"), 1);
  assert.match(asOf, /How as-of works/);

  assert.match(workspace, /invEmptyGuideHtml/);
  assert.match(workspace, /renderGuideHelpLink\("emptyCollection"\)/);
  assert.equal(helpCount(renderGuideHelpLink("emptyCollection"), "emptyCollection"), 1);
});

test("guide documents keep timeline-and-action primary nav and link Guide, Ask with AI, and About in footer", () => {
  const { home: homeSource, articles } = loadGuide();
  const html = renderGuideHome(homeSource, articles);
  assert.deepEqual(primaryNavHrefs(html), ["/now/", "/near-you/", "/following/", "/browse/", "/search/"]);
  assert.match(html, /<a href="\/about.html">About the data<\/a>/);
  assert.match(html, /<a href="\/guide\/">Guide<\/a>/);
  assert.match(html, /class="ask-with-ai-link"/);
});

test("the flags guide keeps the sections organization pages link to", () => {
  const destinations = ["what-each-note-counts", "patterns-from-past-records", "eligible-list-timing",
    "property-sale-timing", "tax-lien-progression", "zoning-case-history", "applicant-history"];
  const guide = readFileSync(new URL("../site/guide/understand/flags-and-historical-patterns/index.html", import.meta.url), "utf8");
  for (const target of destinations) {
    assert.ok(guide.includes(`id="${target}"`));
  }
  assert.match(guide, /10 days or fewer/);
  assert.match(guide, /saved source snapshots/);
});

test("README stays an entry point and sends walkthroughs to the guide", () => {
  assert.match(readme, /https:\/\/cityscroll\.org\//);
  assert.match(readme, /https:\/\/cityscroll\.org\/guide\//);
  assert.match(readme, /https:\/\/cityscroll\.org\/about\.html/);
  assert.match(readme, /github\.com\/cityscroll\/cityscroll-app/);
  assert.match(readme, /AGENTS\.md/);
  assert.doesNotMatch(readme, /ontology\/registry\.v0\.json/);
  assert.doesNotMatch(readme, /changelog\.html/);
});
import { guideNavigationHref } from "../site/guide_navigation.mjs";

test("guide step links preserve language and authored task scope without forwarding credentials", () => {
  const current = "https://cityscroll.org/guide/how-to/look-at-records-as-of-a-day/?lang=es&email=private&token=secret&q=unrelated";
  assert.equal(guideNavigationHref("/agencies/parks-and-recreation/?as_of=2024-06-01#civic-time-ledger", current),
    "/agencies/parks-and-recreation/?as_of=2024-06-01&lang=es#civic-time-ledger");
  assert.equal(guideNavigationHref("/search/?q=housing", current), "/search/?q=housing&lang=es");
  assert.equal(guideNavigationHref("/search/?q=housing", "https://cityscroll.org/guide/", "zh-Hans"), "/search/?q=housing&lang=zh-Hans");
  assert.equal(guideNavigationHref("/search/", "https://cityscroll.org/guide/?lang=en", "es"), "/search/?lang=en");
  assert.equal(guideNavigationHref("/search/", "https://cityscroll.org/guide/?lang=invalid", "invalid"), "/search/");
  for (const href of ["https://example.org/", "//example.org/", "#step-2", "/media/guide/example/crop.png"]) {
    assert.equal(guideNavigationHref(href, current), href);
  }
});

test('guide locale routes preserve scope, explicit English and RTL choices', async () => {
  const {guideDocumentHref,guideLocaleRedirect,guideNavigationHref} = await import('../site/guide_navigation.mjs');
  assert.equal(guideDocumentHref('/guide/es/understand/how-records-are-connected/?lang=es#source', 'ar'), '/guide/ar/understand/how-records-are-connected/#source');
  assert.equal(guideLocaleRedirect('https://cityscroll.org/guide/how-to/follow-a-search/?lang=zh-Hans'), '/guide/zh-Hans/how-to/follow-a-search/');
  assert.equal(guideLocaleRedirect('https://cityscroll.org/guide/ar/?lang=en', 'ar'), '/guide/?lang=en');
  assert.equal(guideLocaleRedirect('https://cityscroll.org/guide/ar/', 'es'), null);
  assert.equal(guideNavigationHref('/following/?lens=meetings#watch', 'https://cityscroll.org/guide/es/how-to/follow-a-search/'), '/following/?lens=meetings&lang=es#watch');
  assert.equal(guideNavigationHref('/guide/?section=one#start', 'https://cityscroll.org/guide/?lang=en', 'ar'), '/guide/?section=one&lang=en#start');
});

test('Pages redirects guide query language before serving static no-script documents', async () => {
  const {default: edge} = await import('../site/pages_edge.mjs');
  const response = await edge.fetch(new Request('https://cityscroll.org/guide/how-to/follow-a-search/?lang=ar'), {}, {});
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), 'https://cityscroll.org/guide/ar/how-to/follow-a-search/');
  const routes = JSON.parse(readFileSync(new URL('../site/_routes.json', import.meta.url)));
  assert.ok(routes.include.includes('/guide/*'));
});

test('home Guide links carry the selected language through the existing runtime and Pages redirect', async () => {
  const { guideLocaleRedirect } = await import('../site/guide_navigation.mjs');
  const anchors = [...home.matchAll(/<a\b([^>]*href="\/guide\/"[^>]*)>/g)].map(match => ({
    href: '/guide/', attributes: match[1],
    getAttribute() { return this.href; },
    setAttribute(key, value) { if (key === 'href') this.href = value; },
  }));
  assert.equal(anchors.length, 2, 'both home entries retain a static no-script fallback');
  const document = {
    querySelectorAll(selector) {
      // Match the real home anchors against the guide-link selectors used by the runtime.
      return anchors.filter(anchor => selector.split(',').some(part => {
        const rule = part.trim();
        return rule === 'a[href]' || rule === 'a[href^="/guide/"]' ||
          (rule === 'a[data-i18n="footer_guide"]' && anchor.attributes.includes('data-i18n="footer_guide"'));
      }));
    },
    getElementById() { return null; },
    documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } },
  };
  const context = { window: {}, document, URL, location: { href: 'https://cityscroll.org/?lang=es&token=example' } };
  runInNewContext(i18n, context);
  for (const locale of ['es', 'zh-Hans', 'ar', 'en']) {
    context.window.LANG = locale;
    context.window.applyStrings();
    for (const anchor of anchors) {
      assert.equal(anchor.href, `/guide/?lang=${locale}`);
      assert.equal(guideLocaleRedirect(new URL(anchor.href, context.location.href).href),
        locale === 'en' ? null : `/guide/${locale}/`);
      assert.ok(!anchor.href.includes('token='));
    }
  }
});

test('investigation links retain language despite the document root base URL', () => {
  assert.match(home, /href="#investigation"[^>]*data-i18n="footer_investigation"/);
  const links = ['#investigation', '/#investigation/shared/example'].map((href, index) => ({
    href,
    getAttribute(key) { return key === 'data-i18n' ? (index === 0 ? 'footer_investigation' : null) : this.href; },
    setAttribute(_key, value) { this.href = value; },
  }));
  const document = {
    baseURI: 'https://cityscroll.org/',
    querySelectorAll(selector) { return selector === 'a[href]' || selector === 'a[href*="#investigation"]' ? links : []; },
    getElementById() { return null; },
    documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } },
  };
  const context = { window: {}, document, URL, location: { href: 'https://cityscroll.org/vendors/example/?lang=es&token=example' } };
  runInNewContext(i18n, context);
  for (const locale of [undefined, 'en', 'es', 'zh-Hans', 'ar', 'en']) {
    context.window.LANG = locale;
    const selected = locale || 'en';
    context.location.href = selected === 'en'
      ? 'https://cityscroll.org/vendors/example/'
      : `https://cityscroll.org/vendors/example/?lang=${selected}&token=example`;
    context.window.applyStrings();
    if (selected === 'en') assert.equal(links[0].href, '#investigation');
    const fragment = new URL(links[0].href, context.location.href);
    assert.equal(fragment.searchParams.get('lang'), selected === 'en' ? null : selected);
    assert.equal(fragment.pathname, '/vendors/example/');
    assert.equal(fragment.hash, '#investigation');
    const documentLink = new URL(links[1].href, document.baseURI);
    assert.equal(documentLink.searchParams.get('lang'), selected === 'en' ? null : selected);
    assert.equal(documentLink.pathname, '/');
    assert.equal(documentLink.hash, '#investigation/shared/example');
    assert.ok(!documentLink.searchParams.has('token'));
  }
});

test("the guide's footer select opens the picked translation and lets a keyboard reader pass the others", async () => {
  const { bindGuideLanguageSelect, guideLanguageChoiceHref } = await import("../site/guide_navigation.mjs");
  assert.equal(guideLanguageChoiceHref("/guide/es/how-to/follow-a-search/", "ar"), "/guide/ar/how-to/follow-a-search/");
  assert.equal(guideLanguageChoiceHref("/guide/es/how-to/follow-a-search/", "en"), "/guide/how-to/follow-a-search/?lang=en");

  const previous = globalThis.addEventListener;
  globalThis.addEventListener = () => {};
  try {
    const make = (saveFails = false) => {
      const select = new EventTarget();
      select.value = "en";
      const opened = [];
      const saved = [];
      bindGuideLanguageSelect(select, {
        pathname: "/guide/",
        open: (href) => opened.push(href),
        save: (language) => { if (saveFails) throw new Error("storage denied"); saved.push(language); },
      });
      const fire = (type, key) => select.dispatchEvent(Object.assign(new Event(type), { key }));
      return { select, opened, saved, fire };
    };

    const pointer = make();
    pointer.select.value = "es";
    pointer.fire("change");
    pointer.fire("blur");
    assert.deepEqual(pointer.opened, ["/guide/es/"], "one navigation for one pick");
    assert.deepEqual(pointer.saved, ["es"]);

    const keyboard = make();
    for (const language of ["es", "zh-Hans", "ru"]) {
      keyboard.fire("keydown", "ArrowDown");
      keyboard.select.value = language;
      keyboard.fire("change");
    }
    assert.deepEqual(keyboard.opened, [], "stepping past a language does not open it");
    keyboard.fire("keydown", "Enter");
    assert.deepEqual(keyboard.opened, ["/guide/ru/"]);

    const denied = make(true);
    denied.select.value = "ar";
    denied.fire("change");
    assert.deepEqual(denied.opened, ["/guide/ar/"], "a browser that refuses storage still changes language");
  } finally {
    globalThis.addEventListener = previous;
  }
});

test("without script the guide footer lists each translation as a link", () => {
  const html = readFileSync(new URL("../site/guide/how-to/follow-a-search/index.html", import.meta.url), "utf8");
  const footer = html.slice(html.lastIndexOf("<footer"));
  const links = [...footer.match(/<noscript>([\s\S]*?)<\/noscript>/)[1].matchAll(/<a href="([^"]+)" lang="([^"]+)"/g)];
  assert.equal(links.length, 11);
  assert.ok(links.some(([, href, lang]) => lang === "ur" && href === "/guide/ur/how-to/follow-a-search/"));
  assert.doesNotMatch(html.slice(0, html.lastIndexOf("<footer")), /data-guide-language/);
});
