// Zero-dependency, CSS-syntax-safe minifier for versioned static stylesheets.
//
// Strips block comments (preserving license comments starting with `/*!`),
// collapses whitespace, drops redundant whitespace around structural delimiters
// and trailing semicolons before `}`, while preserving:
// - double- and single-quoted string literals (including escapes)
// - `url(...)` tokens verbatim
// - operator whitespace inside `calc(...)` / `min(...)` / `max(...)` / `clamp(...)`
// - descendant combinator whitespace before `:` (e.g. `div :hover`)
// - empty custom-property values (e.g. `--foo: ;`)

const STRUCTURAL_NO_SPACE_BEFORE = new Set(["{", "}", ";", ",", ">", "~"]);
const STRUCTURAL_NO_SPACE_AFTER = new Set(["{", "}", ";", ",", ">", "~", "("]);

function isIdentChar(code) {
  return (
    (code >= 97 && code <= 122) || // a-z
    (code >= 65 && code <= 90) || // A-Z
    (code >= 48 && code <= 57) || // 0-9
    code === 45 || // -
    code === 95 || // _
    code >= 128
  );
}

function isWhitespace(code) {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

export function minifyCss(source) {
  if (typeof source !== "string" || !source) return "";
  const len = source.length;
  const out = [];
  let i = 0;
  let pendingSpace = false;
  let lastChar = "";
  let prevTokenKind = ""; // "ident" | "colon" | "other"
  let parenDepth = 0;

  const emitRaw = (text, kind = "other") => {
    if (!text) return;
    out.push(text);
    lastChar = text[text.length - 1];
    prevTokenKind = kind;
    pendingSpace = false;
  };

  while (i < len) {
    const ch = source[i];
    const code = source.charCodeAt(i);

    // 1. Whitespace run
    if (isWhitespace(code)) {
      while (i < len && isWhitespace(source.charCodeAt(i))) i += 1;
      if (out.length > 0) pendingSpace = true;
      continue;
    }

    // 2. Comments: /* ... */ (keep /*! ... */ license comments)
    if (ch === "/" && i + 1 < len && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      const closeIdx = end === -1 ? len : end + 2;
      if (source[i + 2] === "!") {
        if (pendingSpace && lastChar && !STRUCTURAL_NO_SPACE_AFTER.has(lastChar)) {
          out.push(" ");
        }
        emitRaw(source.slice(i, closeIdx), "other");
      } else if (out.length > 0) {
        // Treat stripped comment as a token boundary (may separate two idents).
        pendingSpace = true;
      }
      i = closeIdx;
      continue;
    }

    // 3. String literals ("..." or '...')
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        const c = source[j];
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      if (pendingSpace && lastChar && !STRUCTURAL_NO_SPACE_AFTER.has(lastChar) && lastChar !== ":") {
        out.push(" ");
      }
      emitRaw(source.slice(i, j), "other");
      i = j;
      continue;
    }

    // 4. url(...) preserved verbatim (with outer whitespace trimmed inside parens)
    if (
      (ch === "u" || ch === "U") &&
      i + 3 < len &&
      source.slice(i, i + 4).toLowerCase() === "url(" &&
      (i === 0 || !isIdentChar(source.charCodeAt(i - 1)))
    ) {
      let j = i + 4;
      while (j < len && isWhitespace(source.charCodeAt(j))) j += 1;
      const startContent = j;
      if (j < len && (source[j] === '"' || source[j] === "'")) {
        const q = source[j];
        j += 1;
        while (j < len) {
          if (source[j] === "\\") {
            j += 2;
            continue;
          }
          if (source[j] === q) {
            j += 1;
            break;
          }
          j += 1;
        }
        const endContent = j;
        while (j < len && isWhitespace(source.charCodeAt(j))) j += 1;
        if (j < len && source[j] === ")") j += 1;
        if (pendingSpace && lastChar && !STRUCTURAL_NO_SPACE_AFTER.has(lastChar) && lastChar !== ":") {
          out.push(" ");
        }
        emitRaw(`url(${source.slice(startContent, endContent)})`, "other");
        i = j;
        continue;
      }
      // Unquoted url(...)
      while (j < len && source[j] !== ")") {
        if (source[j] === "\\") {
          j += 2;
          continue;
        }
        j += 1;
      }
      const rawUrl = source.slice(startContent, j).trim();
      if (j < len && source[j] === ")") j += 1;
      if (pendingSpace && lastChar && !STRUCTURAL_NO_SPACE_AFTER.has(lastChar) && lastChar !== ":") {
        out.push(" ");
      }
      emitRaw(`url(${rawUrl})`, "other");
      i = j;
      continue;
    }

    // 5. Drop redundant trailing semicolon immediately before `}`
    // (preserve empty custom-property space `--foo: }`)
    if (ch === "}") {
      if (out.length > 0 && out[out.length - 1] === ";") {
        out.pop();
      } else if (prevTokenKind === "colon" && pendingSpace) {
        out.push(" ");
      }
      emitRaw("}", "other");
      i += 1;
      continue;
    }

    // 6. Parentheses tracking (preserve calc/min/max/clamp operator spaces, trim inner edges)
    if (ch === "(") {
      parenDepth += 1;
      if (pendingSpace && lastChar && !STRUCTURAL_NO_SPACE_AFTER.has(lastChar) && lastChar !== ":") {
        // Keep space before `(` for at-rules like `@media (min-width: ...)` and `and (...)`.
        out.push(" ");
      }
      emitRaw("(", "other");
      i += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) parenDepth -= 1;
      emitRaw(")", "other");
      i += 1;
      continue;
    }

    // 7. Colon: preserve space BEFORE `:` (descendant combinator `div :hover`);
    // after `:`, we drop space unless the value is empty (`--x: ;`) handled when emitting `;`/`}`.
    if (ch === ":") {
      if (pendingSpace && lastChar && !STRUCTURAL_NO_SPACE_AFTER.has(lastChar)) {
        out.push(" ");
      }
      emitRaw(":", "colon");
      i += 1;
      continue;
    }

    // 8. Structural punctuation `{`, `;`, `,`, `>`, `~`
    if (STRUCTURAL_NO_SPACE_BEFORE.has(ch)) {
      // Preserve empty custom property `--foo: ;` when `:` was followed by whitespace then `;`
      if (ch === ";" && prevTokenKind === "colon" && pendingSpace) {
        out.push(" ");
      }
      // Inside parens (e.g. `calc(...)` or `@media`), only strip spaces around `,` and `;`
      if (parenDepth > 0 && (ch === ">" || ch === "~")) {
        if (pendingSpace && lastChar && !STRUCTURAL_NO_SPACE_AFTER.has(lastChar)) {
          out.push(" ");
        }
      }
      emitRaw(ch, "other");
      i += 1;
      continue;
    }

    // 9. Adjacent sibling combinator `+`: strip whitespace ONLY outside parens
    // (never inside `calc(100% + 1rem)`).
    if (ch === "+") {
      if (parenDepth > 0 && pendingSpace) {
        out.push(" ");
      }
      emitRaw("+", parenDepth > 0 ? "paren_op" : "other");
      i += 1;
      continue;
    }

    // 10. Regular token character
    if (pendingSpace && lastChar) {
      const suppress =
        STRUCTURAL_NO_SPACE_AFTER.has(lastChar) ||
        lastChar === ":" ||
        (lastChar === "+" && prevTokenKind !== "paren_op");
      if (!suppress) {
        out.push(" ");
      }
    }

    // Consume contiguous ident characters in one slice for speed
    if (isIdentChar(code)) {
      let j = i + 1;
      while (j < len && isIdentChar(source.charCodeAt(j))) j += 1;
      emitRaw(source.slice(i, j), "ident");
      i = j;
    } else {
      emitRaw(ch, "other");
      i += 1;
    }
  }

  return out.join("");
}
