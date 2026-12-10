import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
const appCss = readFileSync(new URL("../site/app-shell.css", import.meta.url), "utf8");
const moneySource = readFileSync(new URL("../site/app/money-list.mjs", import.meta.url), "utf8");

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist`);
  let depth = 0;
  let opened = false;
  for (let i = source.indexOf("{", start); i < source.length; i += 1) {
    if (source[i] === "{") {
      depth += 1;
      opened = true;
    } else if (source[i] === "}" && opened && --depth === 0) {
      return source.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced function ${name}`);
}

const moneySection = html.slice(
  html.indexOf('<section id="tab-money"'),
  html.indexOf("<!-- ============ PEOPLE"),
);

test("Contracts intro signposts Recent Awards as the registered-contract path", () => {
  assert.match(moneySection, /id="money-intro-deck"[^>]*data-i18n="money_intro_open"/);
  assert.match(moneySection, /id="money-awards-signpost"[\s\S]*?data-i18n="money_intro_awards_cta"/);
  assert.match(moneySection, /href="\/browse\/contracts\/\?mode=award"/);
  assert.match(moneySection, /data-i18n="money_how_modes"/);
  assert.match(moneySection, /data-i18n="mode_award">Recent Awards — registered contracts/);
  assert.doesNotMatch(moneySection, /Recent Awards \(\$\)/);
});

test("Contracts follows the shared lens hierarchy with exact search and its primary facet first", () => {
  const intro = moneySection.indexOf('id="money-domain-intro"');
  const naturalLanguage = moneySection.indexOf('class="nlbox ask-cityscroll"');
  const toolbar = moneySection.indexOf('class="lens-toolbar money-toolbar"');
  const primary = moneySection.indexOf('id="money-method-primary"');
  const resultbar = moneySection.indexOf('class="lens-resultbar"');
  const results = moneySection.indexOf('class="grid"');
  assert.ok(intro >= 0 && intro < toolbar);
  assert.ok(toolbar < primary && primary < naturalLanguage);
  assert.ok(naturalLanguage < resultbar && resultbar < results);
  assert.match(moneySection, /class="lens-method money-method"[\s\S]*?class="contract-example-list"/);
});

test("Contracts keeps secondary controls in one disclosure and promotes temporal scope to a link rail", () => {
  const disclosureStart = moneySection.indexOf('id="money-more-filters"');
  const disclosureEnd = moneySection.indexOf('</details>', disclosureStart);
  const disclosure = moneySection.slice(disclosureStart, disclosureEnd);
  assert.ok(moneySection.indexOf('id="kw"') < disclosureStart);
  const toolbar = moneySection.slice(moneySection.indexOf('class="lens-toolbar money-toolbar"'), disclosureStart);
  for (const id of ["agency", "minamt"]) {
    assert.match(toolbar, new RegExp(`id="${id}"`));
    assert.doesNotMatch(disclosure, new RegExp(`id="${id}"`));
  }
  assert.match(disclosure, /id="money-location-rail"/);
  assert.ok(moneySection.indexOf('id="contracts-market-context"') < moneySection.indexOf('id="list"'));
  assert.ok(moneySection.indexOf('id="list"') < moneySection.indexOf('id="money-below-results"'));
  assert.match(moneySection, /id="money-mode-rail"[\s\S]*?data-scope-edge="money\.mode\.award"/);
  assert.match(moneySection, /id="money-location-rail"[\s\S]*?data-scope-edge="money\.location\.submission_address"/);
  assert.match(moneySection, /class="money-facet-rail" role="group" aria-labelledby="money-mode-label"[\s\S]*?id="money-mode-rail"[^>]*aria-labelledby="money-mode-label"/);
  assert.match(moneySection, /class="money-facet-rail" role="group" aria-labelledby="money-location-label"[\s\S]*?id="money-location-rail"[^>]*aria-labelledby="money-location-label"/);
  assert.match(moneySection, /id="money-temporal-rail"[\s\S]*?id="closingweek"[^>]+data-scope-edge="money\.time\.closing_week"/);
  assert.match(moneySection, /<button[^>]+id="closingweek"[^>]+class="ui-filter-chip"|<button[^>]+class="ui-filter-chip"[^>]+id="closingweek"/);
  assert.match(moneySection, /id="closingweek"[^>]+[^>]*aria-pressed="(?:true|false)"/);
  assert.doesNotMatch(moneySection, /<select[^>]+id="mode"/);
  for (const mode of ["open", "allrfp", "award"]) {
    assert.match(moneySection, new RegExp(`data-money-mode="${mode}"[^>]+data-scope-edge="money\\.mode\\.${mode}"`));
  }
  assert.doesNotMatch(moneySection, /class="money-facet-rails" aria-label=/);
  assert.doesNotMatch(disclosure, /<select[^>]+id="mode"|<select[^>]+id="moneylocationbasis"|id="closingweek"/);
  assert.doesNotMatch(disclosure, /id="sort"|id="methodfacet"/);
  assert.ok(moneySection.indexOf('id="methodfacet"') > disclosureEnd);
  assert.match(moneySection, /id="rescount"[\s\S]*?id="sort"/);
});

test("Contracts reserves token-based space only for its asynchronous primary facet", () => {
  assert.match(moneySection, /class="nlbox ask-cityscroll"/);
  assert.match(moneySection, /class="money-method-slot"[\s\S]*?id="money-method-primary"/);
  assert.match(
    appCss,
    /\.ask-cityscroll\{padding:0;box-shadow:none\}[\s\S]*?\.money-method-slot\{min-height:calc\(var\(--space-8\) \+ var\(--space-5\) \+ var\(--space-1\)\)\}/,
  );
  assert.doesNotMatch(appCss, /\.money-nlbox\{/);
});

test("Contracts initial and zero-result detail states stay quiet", () => {
  assert.match(moneySection, /<div class="detail" id="detail" translate="no"><\/div>/);
  assert.doesNotMatch(moneySection, /pick_notice_empty/);
  const renderList = extractFunction(moneySource, "renderList");
  assert.match(renderList, /#detail/);
  assert.match(renderList, /selectedRFP=null/);
});

test("shared lens chrome consumes design-language tokens", () => {
  const start = appCss.indexOf(".lens-intro{");
  const end = appCss.indexOf("/* Small-multiples collapse", start);
  const css = appCss.slice(start, end);
  assert.match(css, /var\(--color-action\)/);
  assert.match(css, /var\(--color-surface\)/);
  assert.match(css, /var\(--space-3\)/);
  assert.match(css, /var\(--radius-md\)/);
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(/i);
});

const { partitionMoneyRows } = new Function(
  `${extractFunction(moneySource, "moneyRowIsClosed")}
   ${extractFunction(moneySource, "partitionMoneyRows")}
   return { partitionMoneyRows };`,
)();

test("All RFPs keeps current deadlines first and preserves every counted row", () => {
  const rows = [
    { request_id: "closed-new", due_date: "2026-07-01" },
    { request_id: "later", due_date: "2026-09-10" },
    { request_id: "soon", due_date: "2026-08-05" },
    { request_id: "closed-old", due_date: "2025-12-01" },
  ];
  const sections = partitionMoneyRows(rows, "2026-08-03");
  assert.deepEqual(sections.current.map((item) => item.row.request_id), ["soon", "later"]);
  assert.deepEqual(sections.closed.map((item) => item.row.request_id), ["closed-new", "closed-old"]);
  assert.equal(sections.current.length + sections.closed.length, rows.length);
  assert.deepEqual(
    [...sections.current, ...sections.closed].map((item) => item.index).sort((a, b) => a - b),
    [0, 1, 2, 3],
  );
});

test("award mode groups PIN-family siblings before same-except clustering", () => {
  assert.match(moneySource, /groupPinSiblingRows/);
  assert.match(moneySource, /data-pin-sibling="related_instrument"/);
  assert.match(moneySource, /pin_sibling_candidate/);
  assert.match(moneySource, /function enhanceMoneyAwardList/);
});

test("secondary-filter badge names active state and hides at the default", () => {
  const update = extractFunction(moneySource, "updateMoneyMoreFiltersState");
  assert.match(update, /closingWeek/);
  assert.match(update, /property_filters_active/);
  assert.match(update, /badge\.hidden=active===0/);
});
