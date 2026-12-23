/**
 * Box marks printed in a PDF text layer.
 *
 * A form prints its options with a box beside each one. These readers answer
 * only when the marks leave one possible reading; every other case is null, so
 * a caller publishes nothing. OCR does not reproduce box glyphs reliably, so no
 * caller may take a box state from an OCR page.
 */
const CHECKED = "☒☑■✔✓";
const UNCHECKED = "☐□";
// Letters some PDF fonts emit in place of a box. Their state is not known.
const UNREADABLE = "ŶƑ";
const ANY_MARK = new RegExp(`[${CHECKED}${UNCHECKED}${UNREADABLE}]`);
const MARK_RUN_BEFORE = new RegExp(`(?:[${CHECKED}${UNCHECKED}${UNREADABLE}]\\s*)+$`);
// Two marks already make a row ambiguous, so a short look back is enough.
const ROW_MARK_REACH = 16;
const STRAY_MARK = /^(?:[xX✗✘]|\[\s*[xX]?\s*\]|\(\s*[xX]?\s*\)|_+)(?=\s|$)/;
const SEPARATOR = /^[\s,/|]+/;

/** True when the page's text, or part of it, was produced by OCR. */
export function isOcrPage(page) {
  return page?.method === "ocr" || page?.ocr_used === true || page?.ocr_attempted === true;
}

/** The marks and option labels at the start of `text`, up to the first other word. */
function formTokens(text, options) {
  const tokens = [];
  let position = 0;
  while (position < text.length) {
    const rest = text.slice(position);
    const separator = SEPARATOR.exec(rest);
    if (separator) {
      position += separator[0].length;
      continue;
    }
    if (ANY_MARK.test(rest[0])) {
      tokens.push({ kind: "mark", mark: rest[0], end: position + 1 });
      position += 1;
      continue;
    }
    const stray = STRAY_MARK.exec(rest);
    if (stray) {
      position += stray[0].length;
      tokens.push({ kind: "stray", end: position });
      continue;
    }
    const option = options
      .map(({ id, label }) => ({ id, match: new RegExp(`^(?:${label})(?![\\p{L}\\p{N}-])`, "iu").exec(rest) }))
      .find(({ match }) => match);
    if (!option) break;
    position += option.match[0].length;
    tokens.push({ kind: "option", id: option.id, end: position });
  }
  return tokens;
}

function selectedToken(tokens) {
  const options = tokens.filter((token) => token.kind === "option");
  const marks = tokens.filter((token) => token.kind === "mark");
  if (options.length < 2 || marks.length !== options.length || tokens.length !== options.length * 2) return null;
  if (new Set(options.map((token) => token.id)).size !== options.length) return null;
  // One side throughout: mark-label-mark-label, or label-mark-label-mark.
  if (tokens.some((token, index) => token.kind !== tokens[index % 2].kind) || tokens[0].kind === tokens[1].kind) return null;
  const checked = marks.filter((token) => CHECKED.includes(token.mark));
  const others = new Set(marks.filter((token) => !CHECKED.includes(token.mark)).map((token) => token.mark));
  if (checked.length !== 1 || others.size !== 1 || !UNCHECKED.includes([...others][0])) return null;
  return options[marks.indexOf(checked[0])];
}

/**
 * Read the option group that starts `text`. `options` are `{ id, label }`, where
 * `label` is a regular-expression source. `marked` says a box or a stray mark was
 * printed, so a caller can tell an undecidable form from plain prose.
 */
export function readFormOptions(text, options) {
  const tokens = formTokens(String(text ?? ""), options);
  const selected = selectedToken(tokens);
  return {
    option: selected?.id ?? null,
    marked: tokens.some((token) => token.kind !== "option"),
    end: tokens.at(-1)?.end ?? 0,
  };
}

/** The id of the one checked option in a line or short span, or null. */
export function selectedFormOption(span, options) {
  const text = String(span ?? "").trim();
  const reading = readFormOptions(text, options);
  return reading.end === text.length ? reading.option : null;
}

/** State of the box printed directly before a row label: checked, unchecked, ambiguous, or null for no box. */
export function rowMarkBefore(text, labelIndex) {
  const run = MARK_RUN_BEFORE.exec(String(text ?? "").slice(Math.max(0, labelIndex - ROW_MARK_REACH), labelIndex))?.[0].replace(/\s+/g, "");
  if (!run) return null;
  if (run.length !== 1 || UNREADABLE.includes(run)) return "ambiguous";
  return CHECKED.includes(run) ? "checked" : "unchecked";
}

/**
 * First match of a clause pattern on a page that does not depend on an unusable
 * box: none from an OCR page, and for a `markedRow` rule only a row whose own
 * box is checked, or prose with no box.
 */
export function firstReadableMatch(pattern, page, { markedRow = false } = {}) {
  const text = page.normalized_text;
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  for (const match of text.matchAll(new RegExp(pattern.source, flags))) {
    if (isOcrPage(page)) {
      if (ANY_MARK.test(match[0])) continue;
      // A schedule row cites its article. Its box is not in the OCR text.
      if (markedRow && /§|\bArt(?:\.|icle\b)/i.test(match[0])) continue;
    }
    if (markedRow) {
      const labelIndex = match.index + match[0].search(/\p{L}/u);
      const state = rowMarkBefore(text, labelIndex);
      if (state && state !== "checked") continue;
    }
    return match;
  }
  return null;
}
