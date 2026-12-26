#!/usr/bin/env node
/**
 * Before a push: every reader-facing string this change adds or rewrites is
 * translated in every shipping language.
 *
 *   node tools/check_new_strings_translated.mjs [--base <rev>] [--json]
 *
 * The comparison is with the commit this branch left the default branch at, so
 * strings that were already untranslated there are counted and never block.
 * Three things are reported for a string the change touched:
 *
 *   copied      a language entry is a word-for-word copy of the English
 *   unchanged   the English was rewritten and a language entry was left as it was
 *   label       a new guide sentence keeps a bold label in English
 *
 * Some of these are right as they stand: an official name stays in English, and
 * a corrected typo does not change a translation. Say so in a commit message of
 * the change, one item per line:
 *
 *   Keeps-English: <key, or the label exactly as written>
 *   Translation-unchanged: <key>
 *
 * This runs where the work is done (see docs/translations-at-authoring.md). It
 * is not a CI check; nothing here reads the network.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { isolatedGitEnv } from "./architecture_evidence_shards.mjs";

const DICTIONARY = "site/i18n.js";
const languagePath = (locale) => `site/i18n/lang/${locale}.js`;
const GUIDE_KEY = /^guide_text_/;
const MAX_LISTED = 12;

/** Evaluate the English dictionary and each shipping language into plain objects. */
export function readDictionaries(read) {
  const context = { window: {} };
  const english = read(DICTIONARY);
  if (english == null) return null;
  runInNewContext(english, context);
  const languages = [...(context.window.SHIPPING_LANGS || [])];
  for (const locale of languages) {
    const source = read(languagePath(locale));
    if (source != null) runInNewContext(source, context);
  }
  const strings = context.window.STRINGS || {};
  return { languages, english: strings.en || {}, byLanguage: Object.fromEntries(languages.map((locale) => [locale, strings[locale] || {}])) };
}

const visibleText = (value) => String(value).replace(/<[^>]+>/g, " ").replace(/\{[a-z_0-9]+\}/gi, " ").replace(/https?:\/\/\S+/g, " ");
const sameWording = (left, right) => String(left).replace(/\s+/g, " ").trim() === String(right).replace(/\s+/g, " ").trim();
const boldLabels = (value) => [...String(value).matchAll(/\*\*([^*]+)\*\*/g)].map((match) => match[1]);

/** Running English prose: two or more words, at least one of them an ordinary lowercase word. */
export function readsAsEnglishProse(value) {
  const words = visibleText(value).match(/[A-Za-z][A-Za-z\u0027\u2019-]*/g) || [];
  return words.length >= 2 && words.some((word) => word.length >= 3 && word === word.toLowerCase());
}

/** Read `Keeps-English:` and `Translation-unchanged:` lines from commit messages. */
export function readAcknowledgements(messages) {
  const keepsEnglish = new Set();
  const translationUnchanged = new Set();
  const take = (line, name, into) => {
    if (!line.toLowerCase().startsWith(name)) return;
    const value = line.slice(name.length).trim();
    if (value) into.add(value);
  };
  for (const raw of String(messages || "").split("\n")) {
    const line = raw.trim();
    take(line, "keeps-english:", keepsEnglish);
    take(line, "translation-unchanged:", translationUnchanged);
  }
  return { keepsEnglish, translationUnchanged };
}

/**
 * Compare the dictionaries at the branch's base with the ones being pushed.
 * `base` is null when the base has no dictionary, which makes every string new.
 */
export function untranslatedStrings({ base, head, acknowledgements = readAcknowledgements("") }) {
  const findings = [];
  let untouched = 0;
  // Bold labels a language already showed in English at the base: official
  // names, and controls the screen itself shows in English.
  const establishedLabels = (locale) => {
    const labels = new Set();
    const entries = base?.byLanguage[locale] || {};
    for (const key of Object.keys(entries)) {
      if (!GUIDE_KEY.test(key) || typeof entries[key] !== "string" || typeof base.english[key] !== "string") continue;
      const english = new Set(boldLabels(base.english[key]));
      for (const label of boldLabels(entries[key])) if (english.has(label)) labels.add(label);
    }
    return labels;
  };
  const established = Object.fromEntries(head.languages.map((locale) => [locale, establishedLabels(locale)]));
  for (const [key, english] of Object.entries(head.english)) {
    if (typeof english !== "string" || !english.trim()) continue;
    const before = base?.english[key];
    const isNew = typeof before !== "string";
    const rewritten = !isNew && !sameWording(before, english);
    const prose = readsAsEnglishProse(english);
    const copied = [];
    const unchanged = [];
    const labels = new Map();
    for (const locale of head.languages) {
      const value = head.byLanguage[locale]?.[key];
      const valueBefore = base?.byLanguage[locale]?.[key];
      if (typeof value !== "string") continue; // a missing key is the key-parity check's finding
      if (value === english) {
        if (!prose) continue;
        if (isNew || rewritten || value !== valueBefore) copied.push(locale);
        else untouched += 1;
        continue;
      }
      if (rewritten && typeof valueBefore === "string" && value === valueBefore) unchanged.push(locale);
      if (isNew && GUIDE_KEY.test(key)) {
        const source = new Set(boldLabels(english));
        for (const label of boldLabels(value)) {
          if (!source.has(label) || !/[A-Za-z]{2}/.test(visibleText(label))) continue;
          if (established[locale].has(label) || acknowledgements.keepsEnglish.has(label)) continue;
          labels.set(label, [...(labels.get(label) || []), locale]);
        }
      }
    }
    if (copied.length && !acknowledgements.keepsEnglish.has(key)) findings.push({ kind: "copied", key, english, languages: copied });
    if (unchanged.length && !acknowledgements.translationUnchanged.has(key)) findings.push({ kind: "unchanged", key, english, languages: unchanged });
    for (const [label, languages] of labels) findings.push({ kind: "label", key, english, label, languages });
  }
  return { findings, untouched };
}

const KIND_TEXT = {
  copied: "is still a copy of the English",
  unchanged: "English was rewritten; translation was left as it was",
  label: "keeps a bold label in English",
};

export function report({ findings, untouched }) {
  const lines = [];
  if (!findings.length) {
    lines.push(`new strings translated OK — nothing this change added or rewrote is left in English (${untouched} older entries still copy the English; they do not block)`);
    return lines.join("\n");
  }
  lines.push(`${findings.length} string(s) this change added or rewrote are not translated:`);
  for (const finding of findings.slice(0, MAX_LISTED)) {
    const text = finding.kind === "label" ? `label "${finding.label}"` : `"${finding.english.length > 90 ? `${finding.english.slice(0, 87)}…` : finding.english}"`;
    lines.push(`  ${finding.key} — ${KIND_TEXT[finding.kind]} in ${finding.languages.join(", ")}: ${text}`);
  }
  if (findings.length > MAX_LISTED) lines.push(`  … and ${findings.length - MAX_LISTED} more (run with --json for all)`);
  lines.push("Fix in this change, before pushing:");
  lines.push("  - Write the translation in site/i18n/lang/<language>.js for each language named.");
  lines.push("  - For a guide sentence, then run: node tools/build_guide_documents.mjs");
  lines.push("  - If the English is right as it stands (an official name, or a label the screen shows in English),");
  lines.push("    add to a commit message:  Keeps-English: <key or label>");
  lines.push("  - If a rewrite did not change the meaning (a typo), add:  Translation-unchanged: <key>");
  return lines.join("\n");
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: isolatedGitEnv(), maxBuffer: 256 * 1024 * 1024 });
}

function comparisonBase(explicit) {
  if (explicit) return git(["rev-parse", explicit]).trim();
  for (const ref of ["origin/main", "main"]) {
    try {
      return git(["merge-base", "HEAD", ref]).trim();
    } catch {
      // Try the next conventional default-branch ref.
    }
  }
  return null;
}

function main(argv) {
  const base = comparisonBase(argv.includes("--base") ? argv[argv.indexOf("--base") + 1] : null);
  const head = readDictionaries((path) => readFileSync(path, "utf8"));
  const atBase = (path) => {
    try {
      return git(["show", `${base}:${path}`]);
    } catch {
      return null;
    }
  };
  const result = untranslatedStrings({
    base: base ? readDictionaries(atBase) : null,
    head,
    acknowledgements: readAcknowledgements(base ? git(["log", "--format=%B", `${base}..HEAD`]) : ""),
  });
  if (argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
  else console.log(report(result));
  return result.findings.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)));
}
