import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
const appCss = readFileSync(new URL("../site/app-shell.css", import.meta.url), "utf8");
const meetingsCardFactsSource = readFileSync(new URL("../site/meetings_card_facts.mjs", import.meta.url), "utf8");
const i18nSource = readFileSync(new URL("../site/i18n.js", import.meta.url), "utf8");

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist`);
  let depth = 0;
  let opened = false;
  for (let index = source.indexOf("{", start); index < source.length; index += 1) {
    if (source[index] === "{") {
      depth += 1;
      opened = true;
    } else if (source[index] === "}" && opened && --depth === 0) {
      return source.slice(start, index + 1);
    }
  }
  throw new Error(`unbalanced function ${name}`);
}

const meetingsSection = html.slice(
  html.indexOf('<section id="tab-meetings"'),
  html.indexOf("<!-- ============ ALERTS", html.indexOf('<section id="tab-meetings"')),
);

test("Meetings follows the shared lens hierarchy with meeting stage as the primary answer", () => {
  const intro = meetingsSection.indexOf('id="meetings-domain-intro"');
  const toolbar = meetingsSection.indexOf('id="meetings-toolbar"');
  const primary = meetingsSection.indexOf('id="meetingsprocessrail"');
  const resultbar = meetingsSection.indexOf('id="meetings-resultbar"');
  const results = meetingsSection.indexOf('id="meetingsfeed"');
  assert.ok(intro >= 0 && intro < toolbar);
  assert.ok(toolbar < primary && primary < resultbar && resultbar < results);
  assert.match(meetingsSection, /class="lens-method meetings-method"/);
});

test("Meetings labels its exclusive facet as Current stage and keeps progress off the list", () => {
  assert.match(meetingsSection, /id="meetings-process-label"[^>]*>Current stage</);
  assert.match(meetingsSection, /id="meetingsprocessrail"[^>]*aria-labelledby="meetings-process-label"/);
  assert.doesNotMatch(meetingsSection, /meetings-domain-stepper|lc-step-arrow/);
  assert.match(meetingsSection, /class="lens-method meetings-method"/);
});

test("Meetings keeps search and stage visible while secondary controls stay in one disclosure", () => {
  const disclosureStart = meetingsSection.indexOf('id="meetings-more-filters"');
  const disclosureEnd = meetingsSection.indexOf("</details>", disclosureStart);
  const disclosure = meetingsSection.slice(disclosureStart, disclosureEnd);
  assert.ok(meetingsSection.indexOf('id="meetingskw"') < disclosureStart);
  for (const id of [
    "meetingswhen",
    "meetingsboro",
    "meetingsneighborhood",
    "meetingslocation",
    "meetingsagency",
    "meetingsplacegrouprail",
  ]) {
    assert.match(disclosure, new RegExp(`id="${id}"`));
  }
  assert.doesNotMatch(disclosure, /id="meetingsprocessrail"/);
  assert.match(meetingsSection, /id="meetings-filter-badge" hidden/);
});






test("Meeting affected-area board links open the board records surface", () => {
  const area = extractFunction(meetingsCardFactsSource, "hearingAreaHTML");
  assert.match(area, /const href=communityBoardPageHref\(value\)/);
  assert.doesNotMatch(area, /communityBoardPlaceHref\(value\)/);
});




test("Meetings lens chrome consumes the shared design-language tokens", () => {
  const start = appCss.indexOf("/* Meetings lens template */");
  const end = appCss.indexOf("/* Map exploration", start);
  const css = appCss.slice(start, end);
  assert.match(css, /var\(--color-action\)/);
  assert.match(css, /var\(--color-surface\)/);
  assert.match(css, /var\(--space-3\)/);
  assert.match(css, /var\(--radius-md\)/);
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(/i);
});
