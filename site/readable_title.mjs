/**
 * Readable headings for publisher titles.
 *
 * A publisher title is shown as published except for two repairs a reader would
 * otherwise see as defects: a control character standing where an apostrophe was
 * lost (an apostrophe in "Mayor's Office" arriving as U+001A), and a title set
 * entirely in capitals, which is recased word by word with acronyms and agency
 * initialisms kept in capitals. The verbatim title stays on the record; this only
 * changes what a card prints.
 */

import { publishedDisplayTitle } from "./display_title.mjs";
import { ACRONYMS, SMALL_WORDS, isShouting } from "./procurement_title_normalizer.mjs";

// Initialisms that appear in rulemaking and notice headings.
const HEADING_ACRONYMS = new Set([
  ...ACRONYMS,
  "CCHR", "RPTL", "CECM", "SAPO", "DCWP", "BOC", "LPC", "CPC", "BSA", "BIC", "DOP", "DYCD",
  "ULURP", "ZR", "FAR", "MIH", "LL", "OATH", "CCRB", "CB",
]);
const LOWER_WORDS = new Set([...SMALL_WORDS, "re", "per", "via", "vs"]);
const VOWEL = /[AEIOUY]/;

function isInitialism(upper) {
  return HEADING_ACRONYMS.has(upper) || (/^[A-Z]{2,5}$/.test(upper) && !VOWEL.test(upper));
}

function recaseWord(word, position, count) {
  if (!/[A-Za-z]/.test(word)) return word;
  const upper = word.toUpperCase();
  if (isInitialism(upper)) return upper;
  const lower = word.toLowerCase();
  if (LOWER_WORDS.has(lower) && position > 0 && position < count - 1) return lower;
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

function recaseHeading(text) {
  const tokens = text.split(/\s+/).filter(Boolean);
  return tokens.map((token, position) => token
    .split(/([^A-Za-z0-9’']+)/)
    .map((part) => (/^[A-Za-z0-9’']+$/.test(part) ? recaseWord(part, position, tokens.length) : part))
    .join("")).join(" ");
}

// Between a word and a trailing "S" the lost character was an apostrophe;
// anywhere else it carries no letter and is dropped.
function repairControlCharacters(text) {
  return text
    .replace(/(\p{L})\u001a([Ss])(?![\p{L}])/gu, "$1’$2")
    .replace(/\u001a/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The heading a card prints for one publisher title; "" when there is none to print. */
export function readableTitle(value) {
  const published = publishedDisplayTitle(repairControlCharacters(String(value ?? "")));
  if (!published) return "";
  return isShouting(published) ? recaseHeading(published) : published;
}
