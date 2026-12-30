import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const i18n = read("site/i18n.js");

test("English catalog ships the citizen-entry keys", () => {
  for (const key of [
    "site_tagline",
    "topic_search_heading",
    "topic_search_intro",
    "topic_search_query_label",
    "browse_facet_label",
    "topic_search_results_aria",
    "home_cta_prompt",
    "home_cta_topics",
  ]) {
    assert.match(i18n, new RegExp(`${key}\\s*:`));
  }
});

test("A6: translated citizen-entry layout asserts Spanish lang and distinct catalog copy", () => {
  const es = read("site/i18n/lang/es.js");
  const harness = read("test/functional/citizen_entry_case.py");

  assert.match(es, /topic_search_heading:\s*"¿Qué está pasando en tu ciudad\?"/);
  assert.match(es, /browse_facet_label:\s*"Explorar por tipo"/);
  assert.match(es, /site_tagline:\s*"Explore decisiones locales, gasto público y oportunidades publicadas para participar\."/);
  assert.match(i18n, /topic_search_heading:\s*"What's happening in your city\?"/);
  assert.notEqual(
    es.match(/topic_search_heading:\s*"([^"]+)"/)?.[1],
    i18n.match(/topic_search_heading:\s*"([^"]+)"/)?.[1],
    "Spanish search heading must differ from English"
  );

  assert.match(harness, /document\.documentElement\.lang === 'es'/);
  assert.match(harness, /assert lang == "es"/);
  assert.match(harness, /Explorar por tipo/);
  assert.match(harness, /pasando en tu ciudad/);
  assert.match(harness, /oportunidades publicadas/);
  assert.doesNotMatch(
    harness,
    /Either the translated catalog applied, or English fallback remains coherent/
  );
});
