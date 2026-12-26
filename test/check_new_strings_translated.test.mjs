import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  readAcknowledgements,
  readsAsEnglishProse,
  report,
  untranslatedStrings,
} from "../tools/check_new_strings_translated.mjs";

const dictionaries = (english, byLanguage) => ({ languages: Object.keys(byLanguage), english, byLanguage });
const kinds = (result) => result.findings.map((finding) => `${finding.kind}:${finding.key}:${finding.languages.join("+")}`);

const BASE = dictionaries(
  {
    prompt_note: "This is your optional report, not an official result.",
    old_copy: "Phases follow the city's procurement path.",
    guide_text_aaaa: "**Connected mandate** names the law behind a notice.",
  },
  {
    es: {
      prompt_note: "Este es tu informe opcional, no un resultado oficial.",
      old_copy: "Phases follow the city's procurement path.",
      guide_text_aaaa: "**Connected mandate** nombra la ley detrás de un aviso.",
    },
    fr: {
      prompt_note: "Il s’agit de votre déclaration facultative, et non d’un résultat officiel.",
      old_copy: "Les phases suivent le parcours d’achat de la ville.",
      guide_text_aaaa: "**Connected mandate** désigne la loi derrière un avis.",
    },
  },
);

function head(changes) {
  const copy = structuredClone(BASE);
  changes(copy);
  return copy;
}

test("an unchanged dictionary has nothing to report, and older copies are only counted", () => {
  const result = untranslatedStrings({ base: BASE, head: structuredClone(BASE) });
  assert.deepEqual(result.findings, []);
  assert.equal(result.untouched, 1);
  assert.match(report(result), /^new strings translated OK/);
});

test("a new string copied into a language file as English is reported for that language", () => {
  const result = untranslatedStrings({
    base: BASE,
    head: head((d) => {
      d.english.new_copy = "Share what happened if you choose.";
      d.byLanguage.es.new_copy = "Cuenta qué ocurrió si quieres.";
      d.byLanguage.fr.new_copy = "Share what happened if you choose.";
    }),
  });
  assert.deepEqual(kinds(result), ["copied:new_copy:fr"]);
  assert.match(report(result), /new_copy — is still a copy of the English in fr/);
});

test("rewriting the English without touching a translation is reported", () => {
  // The case this check exists for: an English sentence was replaced and ten
  // languages kept translating the sentence it replaced.
  const rewritten = head((d) => {
    d.english.prompt_note = "Share what happened if you choose. Your answer is added to an aggregate count.";
    d.byLanguage.es.prompt_note = "Cuenta qué ocurrió si quieres. Tu respuesta se suma a un recuento agregado.";
  });
  assert.deepEqual(kinds(untranslatedStrings({ base: BASE, head: rewritten })), ["unchanged:prompt_note:fr"]);
  const acknowledged = untranslatedStrings({
    base: BASE,
    head: rewritten,
    acknowledgements: readAcknowledgements("Fix a typo\n\nTranslation-unchanged: prompt_note\n"),
  });
  assert.deepEqual(acknowledged.findings, []);
});

test("a change in spacing alone is not a rewrite", () => {
  const result = untranslatedStrings({
    base: BASE,
    head: head((d) => {
      d.english.prompt_note = "This is your optional report,  not an official result. ";
    }),
  });
  assert.deepEqual(result.findings, []);
});

test("a new guide sentence may keep a label that language already shows in English, and no other", () => {
  const result = untranslatedStrings({
    base: BASE,
    head: head((d) => {
      d.english.guide_text_bbbb = "**Not yet connected** sits beside **Connected mandate**.";
      d.byLanguage.es.guide_text_bbbb = "**Aún no enlazado** aparece junto a **Connected mandate**.";
      d.byLanguage.fr.guide_text_bbbb = "**Not yet connected** figure à côté de **Connected mandate**.";
    }),
  });
  assert.deepEqual(kinds(result), ["label:guide_text_bbbb:fr"]);
  assert.equal(result.findings[0].label, "Not yet connected");
});

test("an official name is kept in English by saying so in a commit message", () => {
  const withName = head((d) => {
    d.english.guide_text_cccc = "Open **Racial Equity Report** from the project page.";
    d.byLanguage.es.guide_text_cccc = "Abre **Racial Equity Report** desde la página del proyecto.";
    d.byLanguage.fr.guide_text_cccc = "Ouvrez **Racial Equity Report** depuis la page du projet.";
    d.english.source_name = "the published lien list";
    d.byLanguage.es.source_name = "the published lien list";
    d.byLanguage.fr.source_name = "la liste publiée des privilèges";
  });
  assert.deepEqual(kinds(untranslatedStrings({ base: BASE, head: withName })), [
    "label:guide_text_cccc:es+fr",
    "copied:source_name:es",
  ]);
  const acknowledgements = readAcknowledgements("Keeps-English: Racial Equity Report\nkeeps-english: source_name");
  assert.deepEqual(untranslatedStrings({ base: BASE, head: withName, acknowledgements }).findings, []);
});

test("names, single words and codes are not English prose", () => {
  for (const value of ["CityScroll", "Checkbook NYC", "Save", "PDF", "{count} · {date}", "<b>NYC Open Data</b>"]) {
    assert.equal(readsAsEnglishProse(value), false, value);
  }
  for (const value of ["Vendor profile", "Back to contracts", "Not yet shown here — this lives in {source}."]) {
    assert.equal(readsAsEnglishProse(value), true, value);
  }
});

test("with no base dictionary every string is new", () => {
  const result = untranslatedStrings({ base: null, head: structuredClone(BASE) });
  assert.deepEqual(kinds(result), ["copied:old_copy:es", "label:guide_text_aaaa:es+fr"]);
});

test("the shepherd's pre-push list runs this check and the guide build check for dictionary and guide changes", () => {
  const map = JSON.parse(readFileSync(".github/convoy-quick-gates.json", "utf8"));
  const gate = (command) => map.gates.find((entry) => entry.run.join(" ") === command);
  const translated = gate("node tools/check_new_strings_translated.mjs");
  assert.ok(translated, "the translation check is in the pre-push list");
  for (const path of ["site/i18n.js", "site/i18n/lang/**", "site/guide/_articles/**"]) {
    assert.ok(translated.paths.includes(path), path);
  }
  assert.ok(gate("node tools/build_guide_documents.mjs --check"), "the guide build check is in the pre-push list");
  // Deliberately not a CI job: the point is to fix it where the string is written.
  assert.doesNotMatch(readFileSync(".github/workflows/ci.yml", "utf8"), /check_new_strings_translated/);
});
