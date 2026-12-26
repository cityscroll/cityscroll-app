import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { buildBrowseView, renderBrowseView } from "../site/browse_view.mjs";
import { readableTitle } from "../site/readable_title.mjs";

const dataset = JSON.parse(readFileSync(new URL("../site/data/rules_domain_observations.json", import.meta.url), "utf8"));
const rules = dataset.rows;
const shouted = rules.filter((row) => /^[^a-z]*$/.test(row.short_title || "") && /[A-Z]{8}/.test(row.short_title));

test("a lost apostrophe is restored and the title is recased", () => {
  assert.equal(
    readableTitle("MAYOR\u001aS OFFICE OF CITYWIDE EVENT COORDINATION AND MANAGEMENT NOTICE OF ADOPTION"),
    "Mayor’s Office of Citywide Event Coordination and Management Notice of Adoption",
  );
});

test("acronyms and initialisms keep their capitals and small words stay small", () => {
  assert.equal(readableTitle("RULES RELATING TO APPLICATIONS PURSUANT TO RPTL §485-X"), "Rules Relating to Applications Pursuant to RPTL §485-X");
  assert.equal(readableTitle("CECM-SAPO PROPOSED EXTENSION OF STREET FAIR MORATORIUM"), "CECM-SAPO Proposed Extension of Street Fair Moratorium");
  assert.match(readableTitle("CCHR NOTICE OF ADOPTION OF FINAL CERTIFIED RULE RE EMPLOYMENT DISCRIMINATION"), /^CCHR Notice of Adoption of Final Certified Rule re Employment Discrimination$/);
});

test("a title the publisher already cased is shown as published", () => {
  const published = "Notice of Public Hearing on Proposed Rules";
  assert.equal(readableTitle(published), published);
  assert.equal(readableTitle("Local Law 97 Report"), "Local Law 97 Report");
  assert.equal(readableTitle(""), "");
  assert.equal(readableTitle(null), "");
  assert.equal(readableTitle("Untitled"), "");
});

test("a stray control character is never printed", () => {
  assert.equal(readableTitle("Hearing\u001a on rules"), "Hearing on rules");
  assert.doesNotMatch(readableTitle("MAYOR\u001aS OFFICE"), /\u001a/);
});

test("every capitalised rule notice in the published rules snapshot reads as a heading", () => {
  assert.ok(shouted.length >= 3, `${shouted.length} shouted rule titles are present to exercise`);
  for (const row of shouted) {
    const shown = readableTitle(row.short_title);
    assert.doesNotMatch(shown, /\u001a/, row.request_id);
    // Every word longer than five letters is recased; only initialisms stay in capitals.
    for (const word of shown.split(/[\s-]+/)) {
      if (/^[A-Za-z]{6,}$/.test(word)) assert.notEqual(word, word.toUpperCase(), `${row.request_id}: "${word}" is still shouting`);
    }
  }
});

test("the server-rendered rules list prints the readable heading and keeps the apostrophe", () => {
  const html = renderBrowseView(buildBrowseView("rules", dataset));
  const headings = [...html.matchAll(/<h3[^>]*data-source-title="([^"]*)">/g)].map((match) => match[1]);
  assert.ok(headings.length >= 10, `${headings.length} rule headings rendered`);
  assert.ok(headings.every((heading) => !/\u001a/.test(heading)), "no control character reaches a heading");
  assert.ok(headings.some((heading) => heading.includes("Mayor’s Office")), "the Mayor's Office notice reads with its apostrophe");
  assert.ok(!headings.some((heading) => /^[^a-z]*$/.test(heading) && /[A-Z]{8}/.test(heading)), "no heading is set entirely in capitals");
});
