#!/usr/bin/env node

/**
 * Compute language policy gate.
 *
 * For new or expanded CPU-heavy matching, linking, indexing and bulk
 * transforms the repository prefers native Rust offline, Rust/WASM on
 * Workers, and DuckDB/SQL for relational operations. JavaScript and Python
 * control flow, I/O and thin wrappers over compiled engines remain allowed.
 *
 * The gate is diff-aware: it inspects only changed compute units (new files,
 * changed functions, renamed files and newly imported heavy helpers) and
 * grandfathers unchanged code. A changed slow-language unit must either be a
 * thin wrapper / I/O path, adopt a compiled engine, or carry a narrow
 * machine-readable exception in architecture/compute-policy-exceptions.json.
 *
 * Heaviness rule: a unit is heavy only when it shows real per-request or
 * per-build scale over data that is not a bounded small constant. Qualifying
 * scale is nested iteration, looping or bulk-transforming (map/filter/reduce/
 * sort) an input-sized collection, building an index over input-sized data,
 * or repeating regex work over input-sized text. Single calls to helpers,
 * single lookups, type checks, and constant-size regexes alone never qualify;
 * their units are ordinary glue and pass without exception paperwork. Each
 * finding reason names the specific scaled construct and its source line.
 */

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const COMPUTE_OWNER_ROOTS = Object.freeze([
  "warehouse",
  "site",
  "entity_resolution",
  "tools",
  "worker",
  "rust",
]);
export const REGISTRY_RELATIVE = "architecture/compute-policy-exceptions.json";
export const EXCEPTIONS_SCHEMA = "cityscroll.compute-policy-exceptions.v1";
export const EXCEPTION_SCHEMA = "cityscroll.compute-policy-exception.v1";
export const EVIDENCE_SCHEMA = "cityscroll.compute-policy-evidence.v1";

const CODE_EXTENSIONS = new Set([".mjs", ".js", ".cjs", ".jsx", ".ts", ".tsx", ".py", ".rs", ".sql"]);
const IGNORED_SEGMENT = /(?:^|\/)(?:node_modules|fixtures|__pycache__|dist|build|_site|\.venv|coverage)(?:\/|$)/;
const TEST_SEGMENT = /(?:^|\/)(?:test|tests)(?:\/|$)/;
// The checker's own control-plane implementation is not a civic compute owner.
const CONTROL_PLANE_PATHS = new Set(["tools/compute-policy.mjs"]);

const GIT_BINDINGS = [
  "GIT_DIR",
  "GIT_INDEX_FILE",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
];

function normalizePath(value) {
  return String(value || "").trim().split("\\").join("/").replace(/^\.\//, "");
}

export function sha256Text(value) {
  return createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

export function sha256Bytes(value) {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function median(values) {
  const sorted = values.map(Number).sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function toleranceFor(value) {
  return Math.max(1e-6, Math.abs(value) * 1e-6);
}

export function isComputePath(inputPath) {
  const path = normalizePath(inputPath);
  if (!path || isAbsolute(path) || path.startsWith("../") || path.includes("/../")) return false;
  if (CONTROL_PLANE_PATHS.has(path)) return false;
  if (!COMPUTE_OWNER_ROOTS.some((root) => path === root || path.startsWith(`${root}/`))) return false;
  if (IGNORED_SEGMENT.test(path) || TEST_SEGMENT.test(path)) return false;
  if (/\.(?:test|spec)\.[^.]+$/.test(path)) return false;
  return CODE_EXTENSIONS.has(extname(path).toLowerCase());
}

function countMatches(text, pattern) {
  let count = 0;
  for (const _ of text.matchAll(pattern)) count += 1;
  return count;
}

/**
 * Classify by source content, never by extension alone. A JavaScript loop
 * copied into a .rs file is still JavaScript; a thin .mjs wrapper over a
 * compiled engine is still a wrapper.
 */
export function detectLanguage(filePath, source) {
  const text = String(source || "");
  const trimmed = text.trimStart();
  if (!trimmed) return "unknown";
  if (/^#!.*\b(?:sh|bash|zsh)\b/.test(trimmed)) return "shell";
  const extension = extname(filePath).toLowerCase();
  if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && !/^(?:import|export|const|let|var|function|def|fn|pub)\b/.test(trimmed)) {
    try {
      JSON.parse(text);
      return "data";
    } catch {
      // Not JSON data.
    }
  }
  const rustScore = countMatches(trimmed, /\bfn\s+[A-Za-z_]\w*\s*(?:<[^>{}]*>)?\s*\(/g) * 4
    + countMatches(trimmed, /\b(?:pub|impl|struct|enum|trait|mod|use)\s+/g) * 2
    + countMatches(trimmed, /\blet\s+(?:mut\s+)?[A-Za-z_]\w*\s*(?::|=)/g) * 2
    + countMatches(trimmed, /#\[(?:derive|cfg|test|allow)/g) * 2;
  const jsScore = countMatches(trimmed, /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=/g) * 2
    + countMatches(trimmed, /\bfunction\s*\*?\s*[A-Za-z_$]?[\w$]*\s*\(/g) * 2
    + countMatches(trimmed, /=>/g) * 2
    + countMatches(trimmed, /\bexport\s+(?:default|async|function|const|let|class)\b/g) * 2
    + countMatches(trimmed, /\bimport\s+[\s\S]*?\s+from\s+["'][^"']+["']/g) * 2
    + countMatches(trimmed, /\bimport\s+["'][^"']+["']/g) * 2
    + countMatches(trimmed, /\brequire\s*\(/g) * 2
    + countMatches(trimmed, /\bmodule\.exports\b/g) * 2
    + countMatches(trimmed, /\bfor\s*\(\s*(?:const|let|var)\b/g) * 2
    + countMatches(trimmed, /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s+of\s+/g) * 2
    + countMatches(trimmed, /\.(?:forEach|map|filter|reduce|push)\s*\(/g);
  const pyScore = countMatches(trimmed, /^\s*(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(/gm) * 4
    + countMatches(trimmed, /^\s*(?:from\s+[\w.]+\s+import|import\s+[A-Za-z_][\w.,\s]*$)/gm) * 2
    + countMatches(trimmed, /^\s*(?:class|if|elif|else|for|while|try|except|finally|with)\b[^\n]*:\s*$/gm) * 2
    + countMatches(trimmed, /\.append\s*\(|\.extend\s*\(/g)
    + countMatches(trimmed, /\b(?:None|True|False)\b/g);
  const ordered = [
    ["javascript", jsScore],
    ["python", pyScore],
    ["rust", rustScore],
  ].sort((left, right) => right[1] - left[1]);
  const [topName, topScore] = ordered[0];
  const [, secondScore] = ordered[1];
  if (topScore === 0) {
    if (extension === ".sql" && /\b(?:SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|WITH|JOIN|FROM|WHERE)\b/i.test(trimmed)) {
      return "sql";
    }
    return "unknown";
  }
  if (topScore === secondScore && topScore > 0) {
    if (extension === ".py" && ordered.some(([name, score]) => name === "python" && score === topScore)) return "python";
    if (extension === ".rs" && ordered.some(([name, score]) => name === "rust" && score === topScore)) return "rust";
  }
  return topName;
}

function blankRange(chars, start, end) {
  for (let index = start; index < end && index < chars.length; index += 1) {
    if (chars[index] !== "\n") chars[index] = " ";
  }
}

export function stripJsSource(source) {
  const chars = String(source || "").split("");
  const length = chars.length;
  let index = 0;
  while (index < length) {
    const current = chars[index];
    const next = chars[index + 1];
    if (current === "/" && next === "/") {
      let cursor = index + 2;
      while (cursor < length && chars[cursor] !== "\n") cursor += 1;
      blankRange(chars, index, cursor);
      index = cursor;
      continue;
    }
    if (current === "/" && next === "*") {
      let cursor = index + 2;
      while (cursor < length && !(chars[cursor] === "*" && chars[cursor + 1] === "/")) cursor += 1;
      blankRange(chars, index, Math.min(length, cursor + 2));
      index = Math.min(length, cursor + 2);
      continue;
    }
    if (current === "'" || current === "\"" || current === "`") {
      const quote = current;
      let cursor = index + 1;
      while (cursor < length) {
        if (chars[cursor] === "\\") {
          cursor += 2;
          continue;
        }
        if (chars[cursor] === quote) {
          cursor += 1;
          break;
        }
        cursor += 1;
      }
      blankRange(chars, index + 1, Math.max(index + 1, cursor - 1));
      index = cursor;
      continue;
    }
    index += 1;
  }
  return chars.join("");
}

export function stripPythonSource(source) {
  const chars = String(source || "").split("");
  const length = chars.length;
  let index = 0;
  while (index < length) {
    const current = chars[index];
    if (current === "#") {
      let cursor = index + 1;
      while (cursor < length && chars[cursor] !== "\n") cursor += 1;
      blankRange(chars, index, cursor);
      index = cursor;
      continue;
    }
    if (current === "'" || current === "\"") {
      const triple = chars[index] === current && chars[index + 1] === current && chars[index + 2] === current;
      const quote = triple ? current.repeat(3) : current;
      let cursor = index + quote.length;
      while (cursor < length) {
        if (chars[cursor] === "\\") {
          cursor += 2;
          continue;
        }
        if (triple) {
          if (chars[cursor] === quote[0] && chars[cursor + 1] === quote[0] && chars[cursor + 2] === quote[0]) {
            cursor += 3;
            break;
          }
        } else if (chars[cursor] === quote || chars[cursor] === "\n") {
          cursor += 1;
          break;
        }
        cursor += 1;
      }
      blankRange(chars, index + quote.length, Math.max(index + quote.length, cursor - quote.length));
      index = cursor;
      continue;
    }
    index += 1;
  }
  return chars.join("");
}

function stripCommentsKeepStrings(source, language) {
  const chars = String(source || "").split("");
  const length = chars.length;
  let index = 0;
  while (index < length) {
    const current = chars[index];
    const next = chars[index + 1];
    if (language === "javascript" && current === "/" && next === "/") {
      let cursor = index + 2;
      while (cursor < length && chars[cursor] !== "\n") cursor += 1;
      blankRange(chars, index, cursor);
      index = cursor;
      continue;
    }
    if (language === "javascript" && current === "/" && next === "*") {
      let cursor = index + 2;
      while (cursor < length && !(chars[cursor] === "*" && chars[cursor + 1] === "/")) cursor += 1;
      blankRange(chars, index, Math.min(length, cursor + 2));
      index = Math.min(length, cursor + 2);
      continue;
    }
    if (language === "python" && current === "#") {
      let cursor = index + 1;
      while (cursor < length && chars[cursor] !== "\n") cursor += 1;
      blankRange(chars, index, cursor);
      index = cursor;
      continue;
    }
    if (current === "'" || current === "\"" || (language === "javascript" && current === "`")) {
      const quote = current;
      let cursor = index + 1;
      while (cursor < length) {
        if (chars[cursor] === "\\") {
          cursor += 2;
          continue;
        }
        if (chars[cursor] === quote) {
          cursor += 1;
          break;
        }
        cursor += 1;
      }
      index = cursor;
      continue;
    }
    index += 1;
  }
  return chars.join("");
}

function lineStartsFor(text) {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\n") starts.push(index + 1);
  }
  return starts;
}

function offsetToLine(starts, offset) {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (starts[middle] <= offset) low = middle;
    else high = middle - 1;
  }
  return low + 1;
}

function matchDelimiter(text, openIndex, openChar, closeChar) {
  if (openIndex < 0 || text[openIndex] !== openChar) return null;
  let depth = 0;
  for (let index = openIndex; index < text.length; index += 1) {
    if (text[index] === openChar) depth += 1;
    else if (text[index] === closeChar) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return text.length - 1;
}

const JS_RESERVED = new Set([
  "if", "for", "while", "switch", "catch", "function", "with", "else", "do", "try",
  "return", "new", "typeof", "delete", "void", "throw", "case", "await", "yield",
  "import", "export", "default", "class",
]);

function collectJsUnits(relPath, source, stripped) {
  const raw = [];
  const lineStarts = lineStartsFor(stripped);
  const originalLines = source.split("\n");
  const strippedLines = stripped.split("\n");
  const seen = new Set();

  function add(symbol, startOffset, endOffset) {
    const startLine = offsetToLine(lineStarts, startOffset);
    const endLine = Math.max(startLine, offsetToLine(lineStarts, Math.max(startOffset, endOffset - 1)));
    const key = `${symbol}:${startLine}:${endLine}`;
    if (seen.has(key)) return;
    seen.add(key);
    const lineNumbers = [];
    for (let line = startLine; line <= endLine; line += 1) lineNumbers.push(line);
    raw.push({
      path: relPath,
      symbol: symbol || "<anonymous>",
      language: "javascript",
      startLine,
      endLine,
      lineNumbers,
      source: originalLines.slice(startLine - 1, endLine).join("\n"),
      stripped: strippedLines.slice(startLine - 1, endLine).join("\n"),
    });
  }

  for (const match of stripped.matchAll(/\b(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)?\s*\(/g)) {
    const openParen = match.index + match[0].lastIndexOf("(");
    const closeParen = matchDelimiter(stripped, openParen, "(", ")");
    if (closeParen == null) continue;
    const brace = stripped.indexOf("{", closeParen + 1);
    if (brace < 0) continue;
    const close = matchDelimiter(stripped, brace, "{", "}");
    if (close == null) continue;
    add(match[1] || "<anonymous>", match.index, close + 1);
  }

  for (const match of stripped.matchAll(/\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{/g)) {
    const brace = match.index + match[0].lastIndexOf("{");
    const close = matchDelimiter(stripped, brace, "{", "}");
    if (close == null) continue;
    add(match[1], match.index, close + 1);
  }

  for (const match of stripped.matchAll(/\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b[^{};]*\{/g)) {
    const brace = match.index + match[0].lastIndexOf("{");
    const close = matchDelimiter(stripped, brace, "{", "}");
    if (close == null) continue;
    add(match[1], match.index, close + 1);
  }

  for (const match of stripped.matchAll(/(?:^|\n)([ \t]*)(?:static\s+)?(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^(){}]*\)\s*\{/g)) {
    const name = match[2];
    if (!name || JS_RESERVED.has(name)) continue;
    const brace = match.index + match[0].lastIndexOf("{");
    const close = matchDelimiter(stripped, brace, "{", "}");
    if (close == null) continue;
    const offset = (match[0].startsWith("\n") ? 1 : 0) + match[1].length;
    add(name, match.index + offset, close + 1);
  }

  const sorted = raw.sort((left, right) => left.startLine - right.startLine || right.endLine - left.endLine);
  const units = [];
  for (const unit of sorted) {
    const contained = units.some((kept) => (
      unit.startLine >= kept.startLine
      && unit.endLine <= kept.endLine
      && (unit.startLine > kept.startLine || unit.endLine < kept.endLine)
    ));
    if (!contained) units.push(unit);
  }

  const covered = new Set();
  for (const unit of units) {
    for (const line of unit.lineNumbers) covered.add(line);
  }
  const topLines = [];
  for (let line = 1; line <= originalLines.length; line += 1) {
    if (!covered.has(line)) topLines.push(line);
  }
  if (topLines.some((line) => strippedLines[line - 1]?.trim())) {
    units.push({
      path: relPath,
      symbol: "<module>",
      language: "javascript",
      startLine: topLines[0],
      endLine: topLines[topLines.length - 1],
      lineNumbers: topLines,
      source: topLines.map((line) => originalLines[line - 1]).join("\n"),
      stripped: topLines.map((line) => strippedLines[line - 1]).join("\n"),
    });
  }
  return units;
}

function collectPythonUnits(relPath, source, stripped) {
  const originalLines = source.split("\n");
  const strippedLines = stripped.split("\n");
  const raw = [];
  for (let index = 0; index < strippedLines.length; index += 1) {
    const match = strippedLines[index].match(/^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
    if (!match) continue;
    const indent = match[1].length;
    let cursor = index + 1;
    let lastBody = index;
    while (cursor < strippedLines.length) {
      const line = strippedLines[cursor];
      if (!line.trim()) {
        cursor += 1;
        continue;
      }
      const lineIndent = line.match(/^\s*/)[0].length;
      if (lineIndent <= indent) break;
      lastBody = cursor;
      cursor += 1;
    }
    const startLine = index + 1;
    const endLine = lastBody + 1;
    const lineNumbers = [];
    for (let line = startLine; line <= endLine; line += 1) lineNumbers.push(line);
    raw.push({
      path: relPath,
      symbol: match[2],
      language: "python",
      startLine,
      endLine,
      lineNumbers,
      source: originalLines.slice(startLine - 1, endLine).join("\n"),
      stripped: strippedLines.slice(startLine - 1, endLine).join("\n"),
    });
    index = lastBody;
  }
  const sorted = raw.sort((left, right) => left.startLine - right.startLine || right.endLine - left.endLine);
  const units = [];
  for (const unit of sorted) {
    const contained = units.some((kept) => (
      unit.startLine >= kept.startLine
      && unit.endLine <= kept.endLine
      && (unit.startLine > kept.startLine || unit.endLine < kept.endLine)
    ));
    if (!contained) units.push(unit);
  }
  const covered = new Set();
  for (const unit of units) {
    for (const line of unit.lineNumbers) covered.add(line);
  }
  const topLines = [];
  for (let line = 1; line <= originalLines.length; line += 1) {
    if (!covered.has(line)) topLines.push(line);
  }
  if (topLines.some((line) => strippedLines[line - 1]?.trim())) {
    units.push({
      path: relPath,
      symbol: "<module>",
      language: "python",
      startLine: topLines[0],
      endLine: topLines[topLines.length - 1],
      lineNumbers: topLines,
      source: topLines.map((line) => originalLines[line - 1]).join("\n"),
      stripped: topLines.map((line) => strippedLines[line - 1]).join("\n"),
    });
  }
  return units;
}

const KEYWORDS = new Set([
  "if", "elif", "else", "for", "while", "switch", "case", "do", "try", "catch", "finally",
  "with", "return", "function", "async", "await", "new", "typeof", "instanceof", "in", "of",
  "lambda", "def", "class", "import", "from", "as", "not", "and", "or", "is", "yield",
  "throw", "delete", "void", "super", "this",
]);

function isCompiledEngineName(name) {
  return /wasm|duckdb|sqlite|webassembly|rust/i.test(name);
}

function hasCompiledEngineCall(text) {
  return /\b(?:WebAssembly|wasmtime|duckdb|DuckDB|sqlite3?|child_process|subprocess)\b|\b[A-Za-z_$]*[Ww]asm[A-Za-z_$]*\b/.test(text);
}

// Collections at or below this literal size are bounded constants; iterations
// over them are bounded work, not input-sized scale.
const SMALL_CONSTANT_MAX_ITEMS = 16;
const JS_REGEX_METHOD = /\.\s*(?:match|matchAll|exec|replace|replaceAll|test)\s*\(|\bnew\s+RegExp\b|\bRegExp\s*\(/g;
const JS_SCORING_CALL = /\b(?:score|similar\w*|jaccard|cosine|levenshtein|editDistance|trigram|ngram|tokeni[sz]e|stem\w*|hash|digest|fingerprint)\w*\s*\(|\.(?:score|similarity|distance)\b/gi;
const PY_REGEX_CALL = /\bre\.(?:compile|search|match|fullmatch|findall|finditer|sub|subn|split)\s*\(|\bfnmatch\.|\bSequenceMatcher\b/g;
const PY_SCORING_CALL = /\b(?:score|similar\w*|jaccard|cosine|levenshtein|edit_distance|trigram|ngram|tokeni[sz]e|stem\w*|hash|digest|fingerprint)\w*\s*\(|\bfuzzy\w*\s*\(|\bLevenshtein\b/gi;

function unwrapParens(text) {
  let value = String(text || "").trim();
  while (value.startsWith("(") && value.endsWith(")")) {
    let depth = 0;
    let closesAtEnd = false;
    for (let index = 0; index < value.length; index += 1) {
      if (value[index] === "(") depth += 1;
      else if (value[index] === ")") {
        depth -= 1;
        if (depth === 0) {
          closesAtEnd = index === value.length - 1;
          break;
        }
      }
    }
    if (!closesAtEnd) break;
    value = value.slice(1, -1).trim();
  }
  return value;
}

function balancedClosingIndex(text, openIndex, openChar, closeChar) {
  if (openIndex < 0 || text[openIndex] !== openChar) return -1;
  let depth = 0;
  for (let index = openIndex; index < text.length; index += 1) {
    if (text[index] === openChar) depth += 1;
    else if (text[index] === closeChar) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function topLevelItems(text) {
  let depth = 0;
  let count = 0;
  let hasContent = false;
  let sawSpread = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    if (depth === 0) {
      if (ch === ",") {
        if (hasContent) count += 1;
        hasContent = false;
        continue;
      }
      if (!/\s/.test(ch)) {
        hasContent = true;
        if (ch === "." && text.slice(index, index + 3) === "...") sawSpread = true;
      }
    } else if (!/\s/.test(ch)) {
      hasContent = true;
    }
  }
  if (hasContent) count += 1;
  return { count, sawSpread };
}

function isSmallLiteral(text) {
  const value = unwrapParens(text);
  if (!value) return false;
  const freezeMatch = value.match(/^(?:Object\.(?:freeze|seal))\s*\(/);
  if (freezeMatch) {
    const open = freezeMatch[0].length - 1;
    const close = balancedClosingIndex(value, open, "(", ")");
    return close === value.length - 1 && isSmallLiteral(value.slice(open + 1, close));
  }
  const collectionMatch = value.match(/^new\s+(?:Set|Map)\s*\(/);
  if (collectionMatch) {
    const open = collectionMatch[0].length - 1;
    const close = balancedClosingIndex(value, open, "(", ")");
    if (close !== value.length - 1) return false;
    const inner = value.slice(open + 1, close).trim();
    return !inner || isSmallLiteral(inner);
  }
  if (value.startsWith("[")) {
    const close = balancedClosingIndex(value, 0, "[", "]");
    if (close < 0) return false;
    if (close === value.length - 1) {
      const { count, sawSpread } = topLevelItems(value.slice(1, close));
      return !sawSpread && count <= SMALL_CONSTANT_MAX_ITEMS;
    }
    const rest = value.slice(close + 1).trim();
    if (!/^\.\s*[A-Za-z_$][\w$]*\s*\(/.test(rest)) return false;
    if (!isSmallLiteral(value.slice(0, close + 1))) return false;
    return /^(?:\.\s*(?:map|filter|slice|concat|sort|reverse)\s*\([\s\S]*\))+$/.test(rest)
      && !/\.\s*(?:flatMap|reduce)\s*\(/.test(rest);
  }
  if (value.startsWith("{")) {
    const close = balancedClosingIndex(value, 0, "{", "}");
    if (close !== value.length - 1) return false;
    const { count, sawSpread } = topLevelItems(value.slice(1, close));
    return !sawSpread && count <= SMALL_CONSTANT_MAX_ITEMS;
  }
  if (/^(?:true|false|null|undefined)$/.test(value)) return true;
  if (/^[-+]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) return true;
  if (/^(["'`])[^"'`]*\1$/.test(value)) return true;
  return false;
}

function readJsInitializer(text, start) {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let index = start;
  while (index < text.length) {
    const ch = text[index];
    if (ch === "(") paren += 1;
    else if (ch === ")") {
      if (paren === 0) break;
      paren -= 1;
    } else if (ch === "[") bracket += 1;
    else if (ch === "]") {
      if (bracket === 0) break;
      bracket -= 1;
    } else if (ch === "{") brace += 1;
    else if (ch === "}") {
      if (brace === 0) break;
      brace -= 1;
    }
    if (paren === 0 && bracket === 0 && brace === 0 && (ch === ";" || ch === "\n" || ch === ",")) break;
    index += 1;
  }
  return text.slice(start, index).trim();
}

function isSmallPythonLiteral(text) {
  let value = unwrapParens(text);
  if (!value) return false;
  if (value.startsWith("[") && value.endsWith("]")) {
    const { count, sawSpread } = topLevelItems(value.slice(1, -1));
    if (sawSpread || /(?:^|,)\s*\*/.test(value.slice(1, -1))) return false;
    return count <= SMALL_CONSTANT_MAX_ITEMS;
  }
  if (value.startsWith("{") && value.endsWith("}")) {
    const { count, sawSpread } = topLevelItems(value.slice(1, -1));
    if (sawSpread || /(?:^|,)\s*\*/.test(value.slice(1, -1))) return false;
    return count <= SMALL_CONSTANT_MAX_ITEMS;
  }
  if (value.startsWith("(") && value.endsWith(")")) {
    const { count, sawSpread } = topLevelItems(value.slice(1, -1));
    if (sawSpread || /(?:^|,)\s*\*/.test(value.slice(1, -1))) return false;
    return count <= SMALL_CONSTANT_MAX_ITEMS;
  }
  if (/^(?:True|False|None)$/.test(value)) return true;
  if (/^[-+]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) return true;
  if (/^(["'])[^"']*\1$/.test(value)) return true;
  const frozen = value.match(/^(?:frozenset|tuple|list|dict|set)\s*\(/);
  if (frozen) {
    const open = frozen[0].length - 1;
    const close = balancedClosingIndex(value, open, "(", ")");
    if (close !== value.length - 1) return false;
    const inner = value.slice(open + 1, close).trim();
    return !inner || isSmallPythonLiteral(inner);
  }
  return false;
}

function collectSmallConstants(stripped, language) {
  const names = new Set();
  if (language === "javascript") {
    for (const match of stripped.matchAll(/\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=/g)) {
      const init = readJsInitializer(stripped, match.index + match[0].length);
      if (isSmallLiteral(init)) names.add(match[1]);
    }
    return names;
  }
  for (const line of stripped.split("\n")) {
    const match = line.match(/^([A-Za-z_]\w*)\s*=\s*(.+)$/);
    if (match && isSmallPythonLiteral(match[2])) names.add(match[1]);
  }
  return names;
}

function expressionBeforeDot(text, dotIndex) {
  let index = dotIndex - 1;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  while (index >= 0) {
    const ch = text[index];
    if (ch === ")") paren += 1;
    else if (ch === "(") {
      if (paren > 0) paren -= 1;
      else break;
    } else if (ch === "]") bracket += 1;
    else if (ch === "[") {
      if (bracket > 0) bracket -= 1;
      else break;
    } else if (ch === "}") brace += 1;
    else if (ch === "{") {
      if (brace > 0) brace -= 1;
      else break;
    } else if (paren === 0 && bracket === 0 && brace === 0) {
      if (";\n=,+*/%&|!<>:-".includes(ch)) break;
    }
    index -= 1;
  }
  return text.slice(index + 1, dotIndex).trim();
}

function referencedIdentifiers(expression) {
  const names = new Set();
  for (const match of String(expression || "").matchAll(/[A-Za-z_$][\w$]*/g)) {
    const before = match.index > 0 ? expression[match.index - 1] : "";
    const after = expression[match.index + match[0].length] || "";
    if (before === "." || after === ":") continue;
    names.add(match[0]);
  }
  return names;
}

function referencesAnyName(expression, names) {
  if (!names || !names.size) return false;
  for (const name of referencedIdentifiers(expression)) {
    if (names.has(name)) return true;
  }
  return false;
}

function isBoundedCollectionExpression(expression, state) {
  const raw = unwrapParens(expression);
  if (!raw) return false;
  if (isSmallLiteral(raw)) return true;
  const wrapMatch = raw.match(/^new\s+(?:Set|Map)\s*\(/);
  if (wrapMatch) {
    const open = wrapMatch[0].length - 1;
    const close = balancedClosingIndex(raw, open, "(", ")");
    if (close === raw.length - 1) {
      const inner = raw.slice(open + 1, close).trim();
      return !inner || isBoundedCollectionExpression(inner, state);
    }
    return false;
  }
  if (/^[A-Za-z_$][\w$]*$/.test(raw)) return state.small.has(raw) && !state.tainted.has(raw);
  const tokens = referencedIdentifiers(raw);
  if (!tokens.size) return false;
  for (const token of tokens) {
    if (state.tainted.has(token)) return false;
    if (!state.small.has(token) && !["Boolean", "Number", "String", "Object", "Array"].includes(token)) return false;
  }
  return true;
}

function extractJsParameterNames(unitText, unit) {
  if (unit && unit.symbol === "<module>") return [];
  const text = String(unitText || "");
  const arrowIndex = text.indexOf("=>");
  const openParen = text.indexOf("(");
  let paramText = null;
  if (arrowIndex >= 0 && (openParen < 0 || arrowIndex < openParen)) {
    const single = text.slice(0, arrowIndex).match(/=\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*$/);
    if (single) paramText = single[1];
  }
  if (paramText == null && openParen >= 0) {
    const closeParen = balancedClosingIndex(text, openParen, "(", ")");
    if (closeParen > openParen) paramText = text.slice(openParen + 1, closeParen);
  }
  if (paramText == null) return [];
  const ignored = new Set([...KEYWORDS, "true", "false", "null", "undefined", "async", "await", "const", "let", "var", "function"]);
  const names = [];
  for (const match of paramText.matchAll(/[A-Za-z_$][\w$]*/g)) {
    if (!ignored.has(match[0]) && !names.includes(match[0])) names.push(match[0]);
  }
  return names;
}

function findTopLevelWord(text, word) {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === "(") paren += 1;
    else if (ch === ")") paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket -= 1;
    else if (ch === "{") brace += 1;
    else if (ch === "}") brace -= 1;
    if (paren !== 0 || bracket !== 0 || brace !== 0) continue;
    if (text.slice(index, index + word.length) === word) {
      const before = index > 0 ? text[index - 1] : " ";
      const after = text[index + word.length] || " ";
      if (!/[A-Za-z0-9_$]/.test(before) && !/[A-Za-z0-9_$]/.test(after)) return index;
    }
  }
  return -1;
}

function bindingNames(text) {
  const names = [];
  for (const match of text.matchAll(/[A-Za-z_$][\w$]*/g)) {
    const name = match[0];
    if (KEYWORDS.has(name) || ["const", "let", "var", "await", "of", "in"].includes(name)) continue;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

function callbackParameterNames(text, openParen, closeParen) {
  const inside = text.slice(openParen + 1, closeParen);
  const match = inside.match(/^\s*(?:async\s*)?(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*=>/);
  if (!match) return [];
  return bindingNames(match[1] || match[2] || "");
}

function findJsLoopConstructs(text) {
  const loops = [];
  const addBlockLoop = (kind, startIndex, openParen, closeParen, collection, loopVars) => {
    let cursor = closeParen + 1;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
    let bodyStart;
    let bodyEnd;
    let end;
    if (text[cursor] === "{") {
      const close = matchDelimiter(text, cursor, "{", "}") ?? text.length - 1;
      bodyStart = cursor;
      bodyEnd = close + 1;
      end = close + 1;
    } else {
      const newline = text.indexOf("\n", cursor);
      const stop = newline < 0 ? text.length : newline;
      bodyStart = cursor;
      bodyEnd = stop;
      end = stop;
    }
    let condition = "";
    if (kind === "while") condition = text.slice(openParen + 1, closeParen);
    loops.push({
      kind,
      start: startIndex,
      headerStart: openParen + 1,
      headerEnd: closeParen,
      bodyStart,
      bodyEnd,
      end,
      collection,
      loopVars,
      condition,
    });
  };
  for (const match of text.matchAll(/\bfor\s*(?:await\s*)?\(/g)) {
    const openParen = text.indexOf("(", match.index);
    const closeParen = matchDelimiter(text, openParen, "(", ")") ?? match.index + match[0].length - 1;
    const header = text.slice(openParen + 1, closeParen);
    const ofIndex = findTopLevelWord(header, "of");
    const inIndex = ofIndex < 0 ? findTopLevelWord(header, "in") : -1;
    if (ofIndex >= 0 || inIndex >= 0) {
      const split = ofIndex >= 0 ? ofIndex : inIndex;
      const left = header.slice(0, split);
      const right = header.slice(split + 2).trim();
      addBlockLoop("for-of", match.index, openParen, closeParen, right, bindingNames(left));
      continue;
    }
    const parts = [];
    let depth = 0;
    let partStart = 0;
    for (let index = 0; index < header.length; index += 1) {
      const ch = header[index];
      if ("([{".includes(ch)) depth += 1;
      else if (")]}".includes(ch)) depth -= 1;
      else if (ch === ";" && depth === 0) {
        parts.push(header.slice(partStart, index));
        partStart = index + 1;
      }
    }
    parts.push(header.slice(partStart));
    const condition = parts[1] || "";
    const lengthMatch = condition.match(/([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*)\s*\.\s*(?:length|count|size)\b/);
    let collection = lengthMatch ? lengthMatch[1] : condition;
    let smallNumericBound = false;
    if (!lengthMatch) {
      const bound = condition.match(/[<>]=?\s*(\d+)\b/);
      if (bound && Number(bound[1]) <= SMALL_CONSTANT_MAX_ITEMS) smallNumericBound = true;
      else {
        const ids = [...referencedIdentifiers(condition)];
        collection = ids.join(" ");
      }
    }
    addBlockLoop("for-classic", match.index, openParen, closeParen, collection, bindingNames(parts[0] || ""));
    loops[loops.length - 1].smallNumericBound = smallNumericBound;
  }
  for (const match of text.matchAll(/\bwhile\s*\(/g)) {
    const openParen = text.indexOf("(", match.index);
    const closeParen = matchDelimiter(text, openParen, "(", ")") ?? match.index + match[0].length - 1;
    addBlockLoop("while", match.index, openParen, closeParen, "", []);
  }
  for (const match of text.matchAll(/\bdo\s*\{/g)) {
    const brace = match.index + match[0].lastIndexOf("{");
    const close = matchDelimiter(text, brace, "{", "}") ?? text.length - 1;
    loops.push({
      kind: "do",
      start: match.index,
      headerStart: match.index,
      headerEnd: match.index + 2,
      bodyStart: brace,
      bodyEnd: close + 1,
      end: close + 1,
      collection: "",
      loopVars: [],
      condition: "",
    });
  }
  for (const match of text.matchAll(/\.(?:forEach|map|filter|reduce|reduceRight|some|every|flatMap|find|findIndex)\s*\(/g)) {
    const openParen = match.index + match[0].length - 1;
    const closeParen = matchDelimiter(text, openParen, "(", ")") ?? text.length - 1;
    const collection = expressionBeforeDot(text, match.index);
    const loopVars = callbackParameterNames(text, openParen, closeParen);
    const methodName = match[0].match(/\.([A-Za-z]+)/);
    loops.push({
      kind: "method",
      method: methodName ? methodName[1] : "",
      start: match.index,
      headerStart: openParen + 1,
      headerEnd: closeParen,
      bodyStart: openParen + 1,
      bodyEnd: closeParen,
      end: closeParen + 1,
      collection,
      loopVars,
      condition: "",
    });
  }
  return loops.sort((left, right) => left.start - right.start);
}

function classifyJsLoopScaled(loop, state) {
  if (loop.kind === "do") return true;
  if (loop.kind === "while") {
    if (/^[\s\d<>!=&|()]+$/.test(loop.condition || "")) {
      const bound = loop.condition.match(/\d+/);
      if (bound && Number(bound[0]) <= SMALL_CONSTANT_MAX_ITEMS) return false;
    }
    return true;
  }
  if (loop.kind === "for-classic" && loop.smallNumericBound) return false;
  return !isBoundedCollectionExpression(loop.collection || "", state);
}

function isContainerInitializer(text) {
  const value = unwrapParens(text);
  return value === "[]"
    || value === "{}"
    || /^new\s+(?:Map|Set|WeakMap|WeakSet)\s*\(\s*\)$/.test(value)
    || /^(?:\[\s*\]|\{\s*\})$/.test(value);
}

function computeJsScaleState(text, unit, fileSmallConstants, loops) {
  const params = new Set(extractJsParameterNames(text, unit));
  const state = {
    params,
    tainted: new Set(params),
    small: new Set(fileSmallConstants),
    containers: new Set(),
  };
  const declarations = [];
  for (const match of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)) {
    declarations.push({
      name: match[1],
      init: readJsInitializer(text, match.index + match[0].length),
    });
  }
  for (const declaration of declarations) {
    const init = declaration.init.trim();
    const name = declaration.name;
    if (isContainerInitializer(init)) {
      state.containers.add(name);
      state.small.add(name);
      continue;
    }
    if (isSmallLiteral(init)) {
      state.small.add(name);
      continue;
    }
    if (/^[A-Za-z_$][\w$]*$/.test(init)) {
      if (state.tainted.has(init)) {
        state.tainted.add(name);
        state.small.delete(name);
      } else if (state.small.has(init)) state.small.add(name);
      continue;
    }
    if (referencesAnyName(init, state.tainted)) {
      state.tainted.add(name);
      state.small.delete(name);
    }
  }
  for (let pass = 0; pass < 6; pass += 1) {
    let changed = false;
    for (const loop of loops) {
      loop.scaled = classifyJsLoopScaled(loop, state);
      if (!loop.scaled) continue;
      for (const name of loop.loopVars) {
        if (!state.tainted.has(name)) {
          state.tainted.add(name);
          state.small.delete(name);
          changed = true;
        }
      }
      const body = text.slice(loop.bodyStart, loop.bodyEnd);
      for (const match of body.matchAll(/([A-Za-z_$][\w$]*)\s*\.\s*(?:push|unshift|set|add)\s*\(/g)) {
        const name = match[1];
        if (!state.tainted.has(name)) {
          state.tainted.add(name);
          state.small.delete(name);
          changed = true;
        }
      }
      for (const match of body.matchAll(/([A-Za-z_$][\w$]*)\s*\[(?:[^[\]\n]|\[[^\]\n]*\])+\]\s*=(?!=)/g)) {
        const name = match[1];
        if (!state.tainted.has(name)) {
          state.tainted.add(name);
          state.small.delete(name);
          changed = true;
        }
      }
    }
    for (const declaration of declarations) {
      const init = declaration.init.trim();
      const name = declaration.name;
      if (isContainerInitializer(init) || isSmallLiteral(init)) continue;
      if (!state.tainted.has(name) && referencesAnyName(init, state.tainted)) {
        state.tainted.add(name);
        state.small.delete(name);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return state;
}

function jsIdentifierUsedAfter(text, name, offset) {
  const pattern = new RegExp(`\\b${escapeRegExp(name)}\\b`, "g");
  for (const match of text.matchAll(pattern)) {
    if (match.index >= offset) return true;
  }
  return false;
}

function jsIndexTargetEscapes(text, loop, target, state) {
  if (state.params.has(target)) return true;
  if (jsIdentifierUsedAfter(text, target, loop.end)) return true;
  return (loop.method === "reduce" || loop.method === "reduceRight") && loop.loopVars.includes(target);
}

function loopBodyIsCompiled(body, compiledContext) {
  if (hasCompiledEngineCall(body)) return true;
  if (compiledContext && compiledContext.fileCompiled) return true;
  const names = compiledContext && compiledContext.names instanceof Set ? [...compiledContext.names] : [];
  return names.some((name) => new RegExp(`\\b${escapeRegExp(name)}\\b`).test(body));
}

function scoringCallIsCompiled(matchText, compiledContext) {
  const names = compiledContext && compiledContext.names instanceof Set ? [...compiledContext.names] : [];
  const isEngineName = (name) => isCompiledEngineName(name) || names.includes(name);
  const call = matchText.match(/^([A-Za-z_$][\w$]*)\s*\(/);
  return Boolean(call && isEngineName(call[1]));
}

function evaluateJsUnit(unit, compiledContext, fileSmallConstants) {
  const text = unit.stripped;
  const lineStarts = lineStartsFor(text);
  const lineForOffset = (offset) => unit.startLine + offsetToLine(lineStarts, offset) - 1;
  const loops = findJsLoopConstructs(text);
  const state = computeJsScaleState(text, unit, fileSmallConstants, loops);
  const reasons = new Set();
  const addReason = (value) => reasons.add(value);

  for (const loop of loops) {
    loop.scaled = classifyJsLoopScaled(loop, state);
    if (!loop.scaled) continue;
    const body = text.slice(loop.bodyStart, loop.bodyEnd);
    const compiled = loopBodyIsCompiled(body, compiledContext);

    const hasScaledParent = loops.some((other) => (
      other !== loop
      && other.scaled
      && other.bodyStart <= loop.start
      && loop.end <= other.bodyEnd
    ));
    if (hasScaledParent && !compiled) {
      addReason(`nested_iteration at line ${lineForOffset(loop.start)}`);
    }

    for (const match of body.matchAll(/([A-Za-z_$][\w$]*)\s*\.\s*(?:set|add)\s*\(/g)) {
      const target = match[1];
      if (target === "console" || state.small.has(target) && !state.tainted.has(target)) continue;
      if (!jsIndexTargetEscapes(text, loop, target, state)) continue;
      addReason(`index_build at line ${lineForOffset(loop.bodyStart + match.index)}`);
    }
    for (const match of body.matchAll(/([A-Za-z_$][\w$]*)\s*\[(?:[^[\]\n]|\[[^\]\n]*\])+\]\s*=(?!=)/g)) {
      const target = match[1];
      if (state.small.has(target) && !state.tainted.has(target)) continue;
      if (!jsIndexTargetEscapes(text, loop, target, state)) continue;
      addReason(`index_build at line ${lineForOffset(loop.bodyStart + match.index)}`);
    }

    const scanText = text.slice(loop.start, loop.bodyEnd);
    for (const match of scanText.matchAll(JS_REGEX_METHOD)) {
      addReason(`repeated_regex at line ${lineForOffset(loop.start + match.index)}`);
    }
    for (const match of scanText.matchAll(JS_SCORING_CALL)) {
      if (!compiled && !scoringCallIsCompiled(match[0], compiledContext)) {
        addReason(`scoring_or_similarity at line ${lineForOffset(loop.start + match.index)}`);
      }
    }
  }

  for (const match of text.matchAll(/\.\s*sort\s*\(/g)) {
    const receiver = expressionBeforeDot(text, match.index);
    if (!isBoundedCollectionExpression(receiver, state)) {
      addReason(`sort_over_input at line ${lineForOffset(match.index)}`);
    }
  }

  return [...reasons].sort();
}

function findPythonLoops(text) {
  const lines = text.split("\n");
  const loops = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const match = line.match(/^(\s*)(for|while)\b(.*):\s*$/);
    if (match) {
      const indent = match[1].length;
      const kind = match[2];
      const rest = match[3];
      let collection = "";
      let loopVars = [];
      if (kind === "for") {
        const forMatch = rest.match(/^\s+(.+?)\s+in\s+(.+)$/);
        if (forMatch) {
          loopVars = bindingNames(forMatch[1]);
          collection = forMatch[2].trim();
        }
      } else {
        collection = rest.trim();
      }
      let cursor = index + 1;
      let lastBody = index;
      while (cursor < lines.length) {
        const bodyLine = lines[cursor];
        if (!bodyLine.trim()) {
          cursor += 1;
          continue;
        }
        const lineIndent = bodyLine.match(/^\s*/)[0].length;
        if (lineIndent <= indent) break;
        lastBody = cursor;
        cursor += 1;
      }
      loops.push({
        kind,
        startLine: index,
        endLine: lastBody,
        indent,
        collection,
        loopVars,
        condition: kind === "while" ? rest.trim() : "",
        bodyText: lines.slice(index + 1, lastBody + 1).join("\n"),
        nested: false,
        scaled: false,
      });
      continue;
    }
    const inlineMatches = [...line.matchAll(/\bfor\s+([A-Za-z_]\w*)\s+in\s+([^:\]\n]+)/g)];
    if (inlineMatches.length && /[[{(]/.test(line)) {
      for (const inline of inlineMatches) {
        loops.push({
          kind: "comprehension",
          startLine: index,
          endLine: index,
          indent: line.match(/^\s*/)[0].length,
          collection: inline[2].trim(),
          loopVars: [inline[1]],
          condition: "",
          bodyText: line,
          nested: inlineMatches.length > 1,
          scaled: false,
        });
      }
    }
  }
  return loops;
}

function pythonLineOffset(unit, lineIndex) {
  return unit.startLine + lineIndex;
}

function computePythonScaleState(text, unit, fileSmallConstants, loops) {
  const params = new Set();
  const defMatch = String(unit.symbol) === "<module>" ? null : text.match(/^\s*(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(([^)]*)\)/);
  if (defMatch) {
    for (const token of defMatch[1].matchAll(/[A-Za-z_]\w*/g)) {
      if (!["self", "cls", "True", "False", "None"].includes(token[0])) params.add(token[0]);
    }
  }
  const state = {
    params,
    tainted: new Set(params),
    small: new Set(fileSmallConstants),
    containers: new Set(),
  };
  const declarations = [];
  for (const line of text.split("\n")) {
    const match = line.match(/^(\s*)([A-Za-z_]\w*)\s*=\s*(.+)$/);
    if (!match) continue;
    const rhs = match[3].replace(/\s+#.*$/, "").trim();
    declarations.push({ name: match[2], init: rhs });
    if (/^(?:\[\s*\]|\{\s*\}|set\(\)|dict\(\)|list\(\)|deque\(\))$/.test(rhs)) state.containers.add(match[2]);
    if (isSmallPythonLiteral(rhs)) state.small.add(match[2]);
    else if (referencesAnyName(rhs, state.tainted)) {
      state.tainted.add(match[2]);
      state.small.delete(match[2]);
    }
  }
  for (let pass = 0; pass < 6; pass += 1) {
    let changed = false;
    for (const loop of loops) {
      if (loop.kind === "while") loop.scaled = !/^(?:True|False|\d+)$/.test(loop.condition || "");
      else loop.scaled = !isBoundedCollectionExpression(loop.collection || "", state);
      if (!loop.scaled) continue;
      for (const name of loop.loopVars) {
        if (!state.tainted.has(name)) {
          state.tainted.add(name);
          state.small.delete(name);
          changed = true;
        }
      }
      for (const match of loop.bodyText.matchAll(/([A-Za-z_]\w*)\s*\.\s*(?:append|extend|add|setdefault|update)\s*\(/g)) {
        const name = match[1];
        if (!state.tainted.has(name)) {
          state.tainted.add(name);
          state.small.delete(name);
          changed = true;
        }
      }
      for (const match of loop.bodyText.matchAll(/([A-Za-z_]\w*)\s*\[(?:[^[\]\n]|\[[^\]\n]*\])+\]\s*=(?!=)/g)) {
        const name = match[1];
        if (!state.tainted.has(name)) {
          state.tainted.add(name);
          state.small.delete(name);
          changed = true;
        }
      }
    }
    for (const declaration of declarations) {
      if (isSmallPythonLiteral(declaration.init)) continue;
      if (/^(?:\[\s*\]|\{\s*\}|set\(\)|dict\(\)|list\(\))$/.test(declaration.init)) continue;
      if (!state.tainted.has(declaration.name) && referencesAnyName(declaration.init, state.tainted)) {
        state.tainted.add(declaration.name);
        state.small.delete(declaration.name);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return state;
}

function pythonIdentifierUsedAfter(lines, name, endLine) {
  const pattern = new RegExp(`\\b${escapeRegExp(name)}\\b`);
  for (let index = endLine + 1; index < lines.length; index += 1) {
    if (pattern.test(lines[index])) return true;
  }
  return false;
}

function evaluatePythonUnit(unit, compiledContext, fileSmallConstants) {
  const text = unit.stripped;
  const lines = text.split("\n");
  const loops = findPythonLoops(text);
  const state = computePythonScaleState(text, unit, fileSmallConstants, loops);
  const reasons = new Set();
  const addReason = (value) => reasons.add(value);
  const compiledFile = Boolean(compiledContext && compiledContext.fileCompiled);
  const compiledNames = compiledContext && compiledContext.names instanceof Set ? [...compiledContext.names] : [];

  for (const loop of loops) {
    if (loop.kind === "while") loop.scaled = !/^(?:True|False|\d+)$/.test(loop.condition || "");
    else loop.scaled = !isBoundedCollectionExpression(loop.collection || "", state);
    if (!loop.scaled) continue;
    const loopText = lines.slice(loop.startLine, loop.endLine + 1).join("\n");
    const compiled = compiledFile || hasCompiledEngineCall(loopText)
      || compiledNames.some((name) => new RegExp(`\\b${escapeRegExp(name)}\\b`).test(loopText));

    const hasScaledParent = loops.some((other) => (
      other !== loop
      && other.scaled
      && other.startLine < loop.startLine
      && loop.endLine <= other.endLine
      && other.indent < loop.indent
    )) || loop.nested;
    if (hasScaledParent && !compiled) {
      addReason(`nested_iteration at line ${pythonLineOffset(unit, loop.startLine)}`);
    }

    const bodyStartLine = loop.startLine + 1;
    for (const match of loop.bodyText.matchAll(/([A-Za-z_]\w*)\s*\.\s*(?:setdefault|add)\s*\(/g)) {
      const target = match[1];
      if (!pythonIdentifierUsedAfter(lines, target, loop.endLine) && !state.params.has(target)) continue;
      const relativeLine = loop.bodyText.slice(0, match.index).split("\n").length - 1;
      addReason(`index_build at line ${pythonLineOffset(unit, bodyStartLine + relativeLine)}`);
    }
    for (const match of loop.bodyText.matchAll(/([A-Za-z_]\w*)\s*\[(?:[^[\]\n]|\[[^\]\n]*\])+\]\s*=(?!=)/g)) {
      const target = match[1];
      if (!pythonIdentifierUsedAfter(lines, target, loop.endLine) && !state.params.has(target)) continue;
      const relativeLine = loop.bodyText.slice(0, match.index).split("\n").length - 1;
      addReason(`index_build at line ${pythonLineOffset(unit, bodyStartLine + relativeLine)}`);
    }
    for (const match of loopText.matchAll(PY_REGEX_CALL)) {
      const relativeLine = loopText.slice(0, match.index).split("\n").length - 1;
      addReason(`repeated_regex at line ${pythonLineOffset(unit, loop.startLine + relativeLine)}`);
    }
    for (const match of loopText.matchAll(PY_SCORING_CALL)) {
      if (!compiled) {
        const relativeLine = loopText.slice(0, match.index).split("\n").length - 1;
        addReason(`scoring_or_similarity at line ${pythonLineOffset(unit, loop.startLine + relativeLine)}`);
      }
    }
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const sortMatch = line.match(/([A-Za-z_][\w.]*)\s*\.\s*sort\s*\(/);
    if (sortMatch && !isBoundedCollectionExpression(sortMatch[1], state)) {
      addReason(`sort_over_input at line ${pythonLineOffset(unit, index)}`);
    }
    for (const match of line.matchAll(/\bsorted\s*\(/g)) {
      const open = line.indexOf("(", match.index);
      const close = balancedClosingIndex(line, open, "(", ")");
      if (close < 0) continue;
      const argument = line.slice(open + 1, close).split(",")[0].trim();
      if (argument && !isBoundedCollectionExpression(argument, state)) {
        addReason(`sort_over_input at line ${pythonLineOffset(unit, index)}`);
      }
    }
  }

  return [...reasons].sort();
}

function evaluateUnitHeaviness(unit, compiledContext = { names: new Set(), fileCompiled: false }, fileSmallConstants = new Set()) {
  const ordered = unit.language === "javascript"
    ? evaluateJsUnit(unit, compiledContext, fileSmallConstants)
    : evaluatePythonUnit(unit, compiledContext, fileSmallConstants);
  unit.heavyReasons = ordered;
  return ordered;
}

function resolveLocalModule(root, fromPath, specifier) {
  const spec = String(specifier || "");
  if (!spec.startsWith(".")) return null;
  const base = normalize(join(dirname(fromPath), spec)).split("\\").join("/");
  if (base.startsWith("..") || isAbsolute(base)) return null;
  const candidates = [
    base,
    `${base}.mjs`,
    `${base}.js`,
    `${base}.cjs`,
    `${base}/index.mjs`,
    `${base}/index.js`,
  ];
  for (const candidate of candidates) {
    const absolute = join(root, candidate);
    try {
      if (existsSync(absolute) && statSync(absolute).isFile()) return candidate;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

function parseImportClause(clause) {
  const imports = [];
  let rest = clause.trim();
  if (!rest.startsWith("{") && !rest.startsWith("*")) {
    const defaultMatch = rest.match(/^([A-Za-z_$][\w$]*)/);
    if (defaultMatch) {
      imports.push({ local: defaultMatch[1], imported: "default" });
      rest = rest.slice(defaultMatch[0].length).replace(/^\s*,\s*/, "");
    }
  }
  if (rest.startsWith("*")) {
    const namespace = rest.match(/^\*\s+as\s+([A-Za-z_$][\w$]*)/);
    if (namespace) imports.push({ local: namespace[1], imported: "*", namespace: true });
  } else if (rest.startsWith("{")) {
    const inner = rest.slice(1, rest.indexOf("}"));
    for (const part of inner.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const asMatch = trimmed.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      if (asMatch) imports.push({ local: asMatch[2], imported: asMatch[1] });
      else if (/^[A-Za-z_$][\w$]*$/.test(trimmed)) imports.push({ local: trimmed, imported: trimmed });
    }
  }
  return imports;
}

function resolvePythonModule(root, fromPath, specifier) {
  const spec = String(specifier || "");
  if (!spec) return null;
  let base;
  if (spec.startsWith(".")) {
    const dots = spec.match(/^\.+/)[0].length;
    const rest = spec.slice(dots).split(".").filter(Boolean).join("/");
    let directory = dirname(fromPath);
    for (let count = 1; count < dots; count += 1) directory = dirname(directory);
    base = normalize(join(directory, rest)).split("\\").join("/");
  } else {
    base = spec.split(".").filter(Boolean).join("/");
  }
  if (base.startsWith("..") || isAbsolute(base)) return null;
  const candidates = [`${base}.py`, `${base}/__init__.py`];
  for (const candidate of candidates) {
    const absolute = join(root, candidate);
    try {
      if (existsSync(absolute) && statSync(absolute).isFile()) return candidate;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

function extractImports(root, relPath, source, language) {
  const bindings = [];
  const targets = new Set();
  const cleaned = stripCommentsKeepStrings(source, language);
  if (language === "javascript") {
    for (const match of cleaned.matchAll(/\b(?:import|export)\s+([\s\S]*?)\s+from\s+["']([^"']+)["']/g)) {
      const target = resolveLocalModule(root, relPath, match[2]);
      if (!target) continue;
      targets.add(target);
      for (const binding of parseImportClause(match[1])) bindings.push({ ...binding, target });
    }
    for (const match of cleaned.matchAll(/\bimport\s+["']([^"']+)["']/g)) {
      const target = resolveLocalModule(root, relPath, match[1]);
      if (target) targets.add(target);
    }
    for (const match of cleaned.matchAll(/\b(?:const|let|var)\s+([^=\n]+?)\s*=\s*require\s*\(\s*["']([^"']+)["']\s*\)/g)) {
      const target = resolveLocalModule(root, relPath, match[2]);
      if (!target) continue;
      targets.add(target);
      const left = match[1].trim();
      if (left.startsWith("{")) {
        const inner = left.slice(1, left.indexOf("}"));
        for (const part of inner.split(",")) {
          const trimmed = part.trim();
          if (!trimmed) continue;
          const asMatch = trimmed.match(/^([A-Za-z_$][\w$]*)\s*:\s*([A-Za-z_$][\w$]*)$/);
          if (asMatch) bindings.push({ local: asMatch[2], imported: asMatch[1], target });
          else if (/^[A-Za-z_$][\w$]*$/.test(trimmed)) bindings.push({ local: trimmed, imported: trimmed, target });
        }
      } else if (/^[A-Za-z_$][\w$]*$/.test(left)) {
        bindings.push({ local: left, imported: "default", target });
      }
    }
  } else if (language === "python") {
    for (const match of cleaned.matchAll(/^\s*from\s+([.\w]+)\s+import\s+([^\n]+)$/gm)) {
      const target = resolvePythonModule(root, relPath, match[1]);
      if (!target) continue;
      targets.add(target);
      for (const part of match[2].replace(/[()]/g, "").split(",")) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const asMatch = trimmed.match(/^([A-Za-z_]\w*)\s+as\s+([A-Za-z_]\w*)$/);
        if (asMatch) bindings.push({ local: asMatch[2], imported: asMatch[1], target });
        else if (/^[A-Za-z_]\w*$/.test(trimmed)) bindings.push({ local: trimmed, imported: trimmed, target });
      }
    }
    for (const match of cleaned.matchAll(/^\s*import\s+([.\w]+)(?:\s+as\s+([A-Za-z_]\w*))?/gm)) {
      const target = resolvePythonModule(root, relPath, match[1]);
      if (!target) continue;
      targets.add(target);
      const local = match[2] || match[1].split(".").pop();
      bindings.push({ local, imported: "*", namespace: true, target });
    }
  }
  return { bindings, targets: [...targets].sort() };
}

function dependencyDigests(root, targets) {
  const out = [];
  for (const target of targets) {
    const extension = extname(target).toLowerCase();
    if (!CODE_EXTENSIONS.has(extension) && extension !== ".wasm") continue;
    if (IGNORED_SEGMENT.test(target)) continue;
    const absolute = join(root, target);
    try {
      if (existsSync(absolute) && statSync(absolute).isFile()) {
        out.push({ path: target, sha256: sha256Bytes(readFileSync(absolute)) });
      }
    } catch {
      // An unreadable dependency cannot contribute to the digest.
    }
  }
  return out.sort((left, right) => left.path.localeCompare(right.path));
}

function compiledEngineContext(root, source, bindings) {
  const names = new Set();
  const fileCompiled = /WebAssembly|\.wasm|wasm_bindgen|wasm-bindgen/.test(source);
  for (const binding of bindings) {
    if (/(?:wasm|duckdb|sqlite|rust)/i.test(binding.target || "")
      || /(?:wasm|duckdb|sqlite|rust)/i.test(binding.imported || "")
      || /wasm/i.test(binding.local || "")) {
      names.add(binding.local);
      continue;
    }
    const target = binding.target ? join(root, binding.target) : null;
    try {
      if (target && existsSync(target) && statSync(target).isFile()
        && /WebAssembly|\.wasm|wasm_bindgen|wasm-bindgen/.test(readFileSync(target, "utf8"))) {
        names.add(binding.local);
      }
    } catch {
      // An unreadable module cannot prove a compiled engine binding.
    }
  }
  return { names, fileCompiled };
}

function buildFileAnalysis(root, relPath, source, language) {
  const stripped = language === "javascript" ? stripJsSource(source) : stripPythonSource(source);
  const units = language === "javascript"
    ? collectJsUnits(relPath, source, stripped)
    : collectPythonUnits(relPath, source, stripped);
  const imports = extractImports(root, relPath, source, language);
  const context = compiledEngineContext(root, source, imports.bindings);
  const smallConstants = collectSmallConstants(stripped, language);
  for (const unit of units) evaluateUnitHeaviness(unit, context, smallConstants);
  const dependencies = dependencyDigests(root, imports.targets);
  return { path: relPath, source, language, stripped, units, bindings: imports.bindings, dependencies };
}

function getFileAnalysis(root, relPath, { cache = null, source = null } = {}) {
  if (cache && cache.has(relPath)) return cache.get(relPath);
  let text = source;
  if (text == null) {
    const absolute = join(root, relPath);
    try {
      if (!existsSync(absolute) || !statSync(absolute).isFile()) {
        if (cache) cache.set(relPath, null);
        return null;
      }
      text = readFileSync(absolute, "utf8");
    } catch {
      if (cache) cache.set(relPath, null);
      return null;
    }
  }
  const language = detectLanguage(relPath, text);
  if (!["javascript", "python"].includes(language)) {
    const analysis = { path: relPath, source: text, language, stripped: "", units: [], bindings: [], dependencies: [] };
    if (cache) cache.set(relPath, analysis);
    return analysis;
  }
  const analysis = buildFileAnalysis(root, relPath, text, language);
  if (cache) cache.set(relPath, analysis);
  return analysis;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function withoutImportLines(text) {
  return String(text || "").split("\n").map((line) => line.trim()).filter((line) => {
    if (!line) return false;
    if (/^(?:import|export)\b[^\n]*\bfrom\s*['"]/.test(line)) return false;
    if (/^import\s*['"]/.test(line)) return false;
    if (/^from\s+\S+\s+import\b/.test(line)) return false;
    if (/^import\s+[A-Za-z_][\w.,\s]*$/.test(line)) return false;
    return true;
  }).join("\n");
}

function importedHeavyReasons(root, callText, bindings, cache) {
  if (!callText.trim()) return [];
  const reasons = new Set();
  for (const binding of bindings) {
    if (!binding.target) continue;
    const targetAnalysis = getFileAnalysis(root, binding.target, { cache });
    if (!targetAnalysis || !["javascript", "python"].includes(targetAnalysis.language)) continue;
    const heavyUnits = targetAnalysis.units.filter((unit) => unit.heavyReasons.length > 0);
    if (!heavyUnits.length) continue;
    if (binding.namespace) {
      for (const unit of heavyUnits) {
        const pattern = new RegExp(`\\b${escapeRegExp(binding.local)}\\s*\\.\\s*${escapeRegExp(unit.symbol)}\\b`);
        if (pattern.test(callText)) reasons.add(`imported_heavy_helper:${binding.target}#${unit.symbol}`);
      }
    } else {
      let matches = heavyUnits.filter((unit) => unit.symbol === binding.imported);
      if (!matches.length && binding.imported === "default") matches = heavyUnits.slice(0, 1);
      for (const unit of matches) {
        const pattern = new RegExp(`\\b${escapeRegExp(binding.local)}\\b`);
        if (pattern.test(callText)) reasons.add(`imported_heavy_helper:${binding.target}#${unit.symbol}`);
      }
    }
  }
  return [...reasons].sort();
}

export function computeUnitDigest({ path, symbol, unitSource, fileSource, dependencies = [] }) {
  const depText = [...dependencies]
    .sort((left, right) => left.path.localeCompare(right.path))
    .map((dependency) => `${dependency.path}:${dependency.sha256}`)
    .join("\n");
  return sha256Text([
    "cityscroll.compute-policy.unit.v1",
    normalizePath(path),
    String(symbol),
    String(unitSource || "").replace(/\r\n/g, "\n"),
    `file:${sha256Text(String(fileSource || "").replace(/\r\n/g, "\n"))}`,
    `deps:\n${depText}`,
  ].join("\n"));
}

export function unitCodeDigest(root, relPath, symbol) {
  const normalizedRoot = resolve(root);
  const path = normalizePath(relPath);
  const analysis = getFileAnalysis(normalizedRoot, path, { cache: new Map() });
  if (!analysis) throw new Error(`compute source not found: ${path}`);
  if (!["javascript", "python"].includes(analysis.language)) {
    throw new Error(`${path} is detected as ${analysis.language}, not a slower-language compute unit`);
  }
  const unit = analysis.units.find((candidate) => candidate.symbol === symbol);
  if (!unit) {
    throw new Error(`${path} has no unit ${symbol}; available: ${analysis.units.map((item) => item.symbol).join(", ")}`);
  }
  return {
    path,
    symbol,
    language: analysis.language,
    code_digest: computeUnitDigest({
      path,
      symbol,
      unitSource: unit.source,
      fileSource: analysis.source,
      dependencies: analysis.dependencies,
    }),
    heavy_reasons: unit.heavyReasons,
  };
}

function gitEnv() {
  const env = { ...process.env };
  for (const key of GIT_BINDINGS) delete env[key];
  return env;
}

function gitRun(root, args, { allowFail = false } = {}) {
  const result = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    env: gitEnv(),
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.status !== 0) {
    if (allowFail) return null;
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function comparisonBase(root, explicit) {
  if (explicit) {
    const mergeBase = gitRun(root, ["merge-base", "HEAD", explicit], { allowFail: true });
    if (mergeBase && mergeBase.trim()) return mergeBase.trim();
    return explicit;
  }
  const candidates = [];
  if (process.env.COMPUTE_POLICY_BASE) candidates.push(process.env.COMPUTE_POLICY_BASE);
  if (process.env.CITYSCROLL_COMPUTE_BASE) candidates.push(process.env.CITYSCROLL_COMPUTE_BASE);
  candidates.push("origin/main", "main");
  if (process.env.GITHUB_BASE_REF) {
    candidates.push(`origin/${process.env.GITHUB_BASE_REF}`, process.env.GITHUB_BASE_REF);
  }
  let best = null;
  for (const ref of candidates) {
    const mergeBase = gitRun(root, ["merge-base", "HEAD", ref], { allowFail: true });
    if (!mergeBase || !mergeBase.trim()) continue;
    const candidate = mergeBase.trim();
    if (!best) {
      best = candidate;
      continue;
    }
    if (candidate === best) continue;
    const ancestor = gitRun(root, ["merge-base", "--is-ancestor", best, candidate], { allowFail: true });
    if (ancestor !== null) best = candidate;
  }
  if (best) return best;
  const previous = gitRun(root, ["rev-parse", "HEAD^"], { allowFail: true });
  if (previous && previous.trim()) return previous.trim();
  const head = gitRun(root, ["rev-parse", "HEAD"], { allowFail: true });
  return head && head.trim() ? head.trim() : "HEAD";
}

function parseNameStatus(output) {
  const tokens = String(output || "").split("\0");
  const changes = new Map();
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (!token) {
      index += 1;
      continue;
    }
    index += 1;
    const status = token[0];
    if (status === "R" || status === "C") {
      const oldPath = normalizePath(tokens[index++]);
      const newPath = normalizePath(tokens[index++]);
      changes.set(newPath, { status, oldPath, path: newPath, newPath, full: true, addedLines: new Set() });
    } else if (status === "A") {
      const path = normalizePath(tokens[index++]);
      changes.set(path, { status, path, full: true, addedLines: new Set() });
    } else if (status === "M") {
      const path = normalizePath(tokens[index++]);
      changes.set(path, { status, path, full: false, addedLines: new Set() });
    } else if (status === "D") {
      const path = normalizePath(tokens[index++]);
      changes.set(path, { status, path, deleted: true, full: false, addedLines: new Set() });
    } else {
      const path = normalizePath(tokens[index++]);
      changes.set(path, { status, path, full: status === "A", addedLines: new Set() });
    }
  }
  return changes;
}

function parseUnifiedAdded(output) {
  const added = new Map();
  let path = null;
  let newLine = 0;
  for (const line of String(output || "").split("\n")) {
    if (line.startsWith("+++ ")) {
      let candidate = line.slice(4).trim();
      if (candidate.startsWith("\"") && candidate.endsWith("\"")) candidate = candidate.slice(1, -1);
      if (candidate.startsWith("b/")) candidate = candidate.slice(2);
      path = normalizePath(candidate);
      if (path && !added.has(path)) added.set(path, new Set());
      continue;
    }
    if (line.startsWith("--- ")) continue;
    if (line.startsWith("diff --git ")) {
      path = null;
      continue;
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (!path) continue;
    if (line.startsWith("+")) {
      added.get(path).add(newLine);
      newLine += 1;
    } else if (line.startsWith("-")) {
      // Removed lines do not advance the new-file counter.
    } else if (line.startsWith(" ")) {
      newLine += 1;
    }
  }
  return added;
}

function collectChanges(root, base, includeUntracked) {
  const roots = COMPUTE_OWNER_ROOTS.filter((owner) => existsSync(join(root, owner)));
  const pathspec = roots.length ? ["--", ...roots] : ["--", "."];
  const statusOutput = gitRun(root, ["diff", "--name-status", "-z", "-M", "--no-color", base, ...pathspec], { allowFail: true }) || "";
  const changes = parseNameStatus(statusOutput);
  const unified = gitRun(root, ["diff", "--unified=0", "--no-color", "--no-ext-diff", "-M", base, ...pathspec], { allowFail: true }) || "";
  for (const [path, lines] of parseUnifiedAdded(unified)) {
    if (!changes.has(path)) changes.set(path, { status: "M", path, full: false, addedLines: new Set() });
    changes.get(path).addedLines = lines;
  }
  if (includeUntracked) {
    const untracked = gitRun(root, ["ls-files", "--others", "--exclude-standard", "-z", ...pathspec], { allowFail: true }) || "";
    for (const token of untracked.split("\0")) {
      const path = normalizePath(token);
      if (!path) continue;
      changes.set(path, { status: "A", path, full: true, addedLines: new Set() });
    }
  }
  return changes;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isHex64(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveNumber(value) {
  return isFiniteNumber(value) && value > 0;
}

function isNonNegativeNumber(value) {
  return isFiniteNumber(value) && value >= 0;
}

function validateOwner(owner, errors) {
  if (!isNonEmptyString(owner)) {
    errors.push("owner is required");
    return;
  }
  const value = owner.trim();
  if (value.length < 2) errors.push("owner must name a responsible owner");
  if (/[*?[\]{}]/.test(value) || /^(?:any|anyone|all|everyone|team|unknown|tbd|n\/a|none|nobody|root)$/i.test(value)) {
    errors.push("owner must be a narrow accountable owner, not a broad placeholder");
  }
}

function validateInputScale(scale, errors) {
  if (!isPlainObject(scale)) {
    errors.push("input_scale must be an object with a numeric bound and unit");
    return;
  }
  if (!isNonEmptyString(scale.unit)) errors.push("input_scale.unit is required");
  const bounds = Object.entries(scale).filter(([key, value]) => (
    key !== "unit"
    && (key === "max" || key === "limit" || key.startsWith("max_"))
    && isFiniteNumber(value)
  ));
  if (!bounds.some(([, value]) => value > 0)) {
    errors.push("input_scale must declare a positive numeric bound (max or max_* and unit)");
  }
  if (bounds.some(([, value]) => value <= 0)) errors.push("input_scale bound must be positive");
  if (Object.values(scale).some((value) => value === Infinity || value === null)) {
    errors.push("input_scale must be finite and bounded");
  }
  if (isNonEmptyString(scale.unit) && /(?:unbounded|infinite|any size|all rows|\*)/i.test(scale.unit)) {
    errors.push("input_scale unit must be narrow and bounded");
  }
}

function validateBudget(budget, errors) {
  if (!isPlainObject(budget)) {
    errors.push("budget must be an object with numeric value and unit");
    return;
  }
  if (!isPositiveNumber(budget.value)) errors.push("budget.value must be a positive number");
  if (!isNonEmptyString(budget.unit)) errors.push("budget.unit is required");
  else if (/(?:unbounded|infinite|any)/i.test(budget.unit)) errors.push("budget.unit must be a concrete unit");
}

function validateRationale(rationale, errors) {
  if (!isNonEmptyString(rationale) || rationale.trim().length < 12) {
    errors.push("rationale must explain the bounded choice in at least a short sentence");
    return;
  }
  if (/^(?:todo|tbd|n\/a|none|fixme|\.+)$/i.test(rationale.trim())) {
    errors.push("rationale is a placeholder");
  }
}

function validRevisions(value) {
  if (isNonEmptyString(value)) return true;
  if (isPlainObject(value)) {
    const values = Object.values(value);
    return values.length > 0 && values.every((entry) => isNonEmptyString(entry) || isFiniteNumber(entry));
  }
  if (Array.isArray(value)) return value.length > 0 && value.every(isNonEmptyString);
  return false;
}

function validEngineCounts(value) {
  if (!isPlainObject(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 && entries.every(([key, count]) => isNonEmptyString(key) && isNonNegativeNumber(count));
}

function validErrors(value) {
  if (isFiniteNumber(value)) return value === 0;
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

function validPeakMemory(value) {
  if (isNonNegativeNumber(value)) return true;
  if (isPlainObject(value) && isNonNegativeNumber(value.value) && isNonEmptyString(value.unit)) return true;
  return false;
}

function validateRunRecord(record, label, errors, { samplesOverride = null } = {}) {
  if (!isPlainObject(record)) {
    errors.push(`${label} must be an object`);
    return { median: null, samples: [] };
  }
  const samples = samplesOverride ?? record.samples;
  if (!Array.isArray(samples) || samples.length < 5) {
    errors.push(`${label} must retain at least five individual sample values`);
  } else if (!samples.every(isNonNegativeNumber)) {
    errors.push(`${label} samples must be non-negative numbers`);
  }
  if (!isNonNegativeNumber(record.median)) {
    errors.push(`${label}.median must be a non-negative number`);
  } else if (Array.isArray(samples) && samples.length && samples.every(isNonNegativeNumber)) {
    const computed = median(samples);
    if (Math.abs(computed - record.median) > toleranceFor(computed)) {
      errors.push(`${label}.median does not match its retained samples`);
    }
  }
  if (samplesOverride && record.samples !== undefined) {
    if (!Array.isArray(record.samples) || !record.samples.every(isNonNegativeNumber)) {
      errors.push(`${label}.samples must be non-negative numbers when present`);
    }
  }
  if (!validPeakMemory(record.peak_memory)) errors.push(`${label}.peak_memory must retain a non-negative peak memory value`);
  if (!isHex64(record.input_digest)) errors.push(`${label}.input_digest must be a sha256 hex digest`);
  if (!validRevisions(record.revisions)) errors.push(`${label}.revisions must name at least one revision`);
  if (!validEngineCounts(record.engine_counts)) errors.push(`${label}.engine_counts must map at least one engine to a non-negative count`);
  if (!validErrors(record.errors)) errors.push(`${label}.errors must be zero or empty`);
  return { median: isNonNegativeNumber(record.median) ? record.median : null, samples: Array.isArray(samples) ? samples : [] };
}

function validateMeasurement(measurement, budget, errors) {
  if (!isPlainObject(measurement)) {
    errors.push("measurement must be an object");
    return { observedMedian: null, unit: null };
  }
  if (!["within_budget", "pinned_comparison"].includes(measurement.method)) {
    errors.push("measurement.method must be within_budget or pinned_comparison");
  }
  if (!isNonEmptyString(measurement.unit)) errors.push("measurement.unit is required");
  else if (budget && isNonEmptyString(budget.unit) && measurement.unit !== budget.unit) {
    errors.push(`measurement.unit must equal budget.unit (${budget.unit})`);
  }
  if (!isHex64(measurement.input_digest)) errors.push("measurement.input_digest must be a sha256 hex digest");
  let observed = null;
  if (measurement.method === "within_budget") {
    observed = validateRunRecord(measurement, "measurement", errors).median;
  } else if (measurement.method === "pinned_comparison") {
    if (!(isNonEmptyString(measurement.pinned_inputs)
      || (isPlainObject(measurement.pinned_inputs) && Object.keys(measurement.pinned_inputs).length > 0))) {
      errors.push("measurement.pinned_inputs must pin representative inputs");
    }
    const samples = { incumbent: [], candidate: [] };
    if (!Array.isArray(measurement.runs) || measurement.runs.length < 10) {
      errors.push("measurement.runs must include at least five alternating runs per path");
    } else {
      let previous = null;
      for (const [index, run] of measurement.runs.entries()) {
        if (!isPlainObject(run) || !["incumbent", "candidate"].includes(run.path) || !isNonNegativeNumber(run.value)) {
          errors.push(`measurement.runs[${index}] must name incumbent or candidate and retain a non-negative value`);
          continue;
        }
        if (previous && run.path === previous) {
          errors.push("measurement.runs must alternate between incumbent and candidate");
        }
        previous = run.path;
        samples[run.path].push(run.value);
      }
      if (samples.incumbent.length < 5 || samples.candidate.length < 5) {
        errors.push("measurement.runs must pair at least five runs per path");
      }
    }
    const incumbent = validateRunRecord(measurement.incumbent, "measurement.incumbent", errors, {
      samplesOverride: samples.incumbent.length >= 5 ? samples.incumbent : null,
    });
    const candidate = validateRunRecord(measurement.candidate, "measurement.candidate", errors, {
      samplesOverride: samples.candidate.length >= 5 ? samples.candidate : null,
    });
    if (isPlainObject(measurement.incumbent) && !isHex64(measurement.incumbent.input_digest)) {
      errors.push("measurement.incumbent.input_digest must be a sha256 hex digest");
    }
    if (isPlainObject(measurement.candidate) && !isHex64(measurement.candidate.input_digest)) {
      errors.push("measurement.candidate.input_digest must be a sha256 hex digest");
    }
    observed = candidate.median;
    void incumbent;
  }
  if (observed != null && budget && isPositiveNumber(budget.value) && isNonNegativeNumber(observed)) {
    if (observed > budget.value + toleranceFor(budget.value)) {
      errors.push(`measurement median ${observed} exceeds budget ${budget.value} ${isNonEmptyString(budget.unit) ? budget.unit : ""}`.trim());
    }
  }
  return { observedMedian: observed, unit: measurement.unit };
}

function validateRecheckTrigger(trigger, errors) {
  if (isPlainObject(trigger)) {
    if (!isNonEmptyString(trigger.metric)) errors.push("recheck_trigger.metric is required");
    const threshold = trigger.threshold ?? trigger.value ?? trigger.limit;
    if (!isFiniteNumber(threshold)) errors.push("recheck_trigger.threshold must be numeric");
    if (!isNonEmptyString(trigger.action)
      && !isNonEmptyString(trigger.condition)
      && !isNonEmptyString(trigger.description)
      && !isNonEmptyString(trigger.check)) {
      errors.push("recheck_trigger must state an objective action or condition");
    }
    return;
  }
  if (typeof trigger === "string") {
    const value = trigger.trim();
    if (value.length < 12
      || !/\d/.test(value)
      || !/(?:>=|<=|>|<|rows|items|bytes|ms|seconds|requests|days|count|rerun|re-run|recheck|re-evaluate|reevaluate)/i.test(value)) {
      errors.push("recheck_trigger string must state an objective numeric threshold and action");
    }
    return;
  }
  errors.push("recheck_trigger must be an object or an objective string");
}

function validateExpiry(expiresAt, nowMs, errors) {
  if (!isNonEmptyString(expiresAt)) {
    errors.push("expires_at must be an ISO date or timestamp");
    return;
  }
  const value = expiresAt.trim();
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const iso = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(value);
  if (!iso) {
    errors.push("expires_at must be an ISO date or timestamp");
    return;
  }
  const parsed = Date.parse(dateOnly ? `${value}T23:59:59.999Z` : value);
  if (!Number.isFinite(parsed)) {
    errors.push("expires_at is not a valid date");
    return;
  }
  if (parsed <= nowMs) errors.push(`exception expired at ${value}`);
}

function validateEvidence(entry, root, budget, errors) {
  let payload = null;
  let actualDigest = null;
  const hasPath = isNonEmptyString(entry.evidence_path);
  const hasInline = entry.evidence !== undefined && entry.evidence !== null;
  if (hasPath && hasInline) {
    errors.push("declare evidence_path or inline evidence, not both");
  }
  if (!hasPath && !hasInline) errors.push("evidence_path or inline evidence is required");
  if (hasPath) {
    const relativePath = normalizePath(entry.evidence_path);
    if (isAbsolute(relativePath) || relativePath.startsWith("../") || relativePath.includes("/../")) {
      errors.push("evidence_path must be repository-relative");
    } else {
      const absolute = join(root, relativePath);
      try {
        if (!existsSync(absolute) || !statSync(absolute).isFile()) {
          errors.push(`evidence_path does not exist: ${relativePath}`);
        } else {
          const bytes = readFileSync(absolute);
          actualDigest = sha256Bytes(bytes);
          try {
            const parsed = JSON.parse(bytes.toString("utf8"));
            if (!isPlainObject(parsed)) errors.push("evidence file must contain a JSON object");
            else payload = parsed;
          } catch {
            errors.push(`evidence_path is not valid JSON: ${relativePath}`);
          }
        }
      } catch {
        errors.push(`evidence_path is unreadable: ${relativePath}`);
      }
    }
  }
  if (!hasPath && hasInline) {
    if (!isPlainObject(entry.evidence)) errors.push("inline evidence must be an object");
    else {
      payload = entry.evidence;
      actualDigest = sha256Text(canonicalJson(entry.evidence));
    }
  }
  if (!isHex64(entry.evidence_digest)) errors.push("evidence_digest must be a sha256 hex digest");
  else if (actualDigest && actualDigest !== entry.evidence_digest) {
    errors.push("evidence_digest does not match the evidence payload");
  }
  if (payload) {
    if (payload.schema !== undefined && payload.schema !== EVIDENCE_SCHEMA) {
      errors.push(`evidence schema must be ${EVIDENCE_SCHEMA}`);
    }
    const measurement = payload.measurement ?? payload;
    return validateMeasurement(measurement, budget, errors);
  }
  return { observedMedian: null, unit: null };
}

export function validateExceptionEntry(entry, { root = ROOT, nowMs = null } = {}) {
  const errors = [];
  if (!isPlainObject(entry)) {
    return { errors: ["exception entry must be an object"], path: null, symbol: null, entry };
  }
  if (entry.schema !== undefined && entry.schema !== EXCEPTION_SCHEMA) {
    errors.push(`exception schema must be ${EXCEPTION_SCHEMA}`);
  }
  let path = null;
  if (!isNonEmptyString(entry.path)) {
    errors.push("path is required");
  } else {
    path = normalizePath(entry.path);
    if (isAbsolute(path) || path.startsWith("../") || path.includes("/../")) {
      errors.push("path must be a repository-relative source path");
    } else if (/[*?[\]{}]/.test(path) || path.endsWith("/")) {
      errors.push("exception path must name one exact source file, not a glob or directory");
    } else if (!isComputePath(path)) {
      errors.push("exception path must be a compute owner source path");
    }
  }
  let symbol = null;
  if (!isNonEmptyString(entry.symbol)) {
    errors.push("symbol is required");
  } else {
    symbol = entry.symbol.trim();
    if (/[*?[\]{}]/.test(symbol) || /^(?:all|any|everything|everyone)$/i.test(symbol)) {
      errors.push("symbol must name one exact function or module, not a broad selector");
    }
  }
  for (const key of ["paths", "path_pattern", "patterns", "globs"]) {
    if (Object.prototype.hasOwnProperty.call(entry, key)) {
      errors.push(`exception must bind one exact caller; ${key} is not allowed`);
    }
  }
  validateOwner(entry.owner, errors);
  validateInputScale(entry.input_scale, errors);
  validateBudget(entry.budget, errors);
  validateRationale(entry.rationale, errors);
  const resolvedNow = nowMs == null
    // determinism-lint: allow clock exception expiry is evaluated against the current date; tests inject --now
    ? new Date().getTime()
    : nowMs;
  validateEvidence(entry, root, isPlainObject(entry.budget) ? entry.budget : null, errors);
  const hasExpiry = entry.expires_at !== undefined && entry.expires_at !== null && entry.expires_at !== "";
  const hasTrigger = entry.recheck_trigger !== undefined && entry.recheck_trigger !== null && entry.recheck_trigger !== "";
  if (!hasExpiry && !hasTrigger) errors.push("exception requires expires_at or recheck_trigger");
  if (hasExpiry) validateExpiry(entry.expires_at, resolvedNow, errors);
  if (hasTrigger) validateRecheckTrigger(entry.recheck_trigger, errors);
  if (!isHex64(entry.code_digest)) errors.push("code_digest must be a sha256 hex digest");
  return { errors, path, symbol, entry };
}

export function loadExceptionRegistry({ root = ROOT, registryPath = REGISTRY_RELATIVE } = {}) {
  const absolute = join(root, registryPath);
  if (!existsSync(absolute)) {
    return { exists: false, path: registryPath, schema: null, exceptions: [], errors: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(absolute, "utf8"));
  } catch (error) {
    return { exists: true, path: registryPath, schema: null, exceptions: [], errors: [`exception registry is not valid JSON: ${error.message}`] };
  }
  const errors = [];
  if (!isPlainObject(parsed)) {
    return { exists: true, path: registryPath, schema: null, exceptions: [], errors: ["exception registry must be a JSON object"] };
  }
  if (parsed.schema !== EXCEPTIONS_SCHEMA) errors.push(`exception registry schema must be ${EXCEPTIONS_SCHEMA}`);
  if (!Array.isArray(parsed.exceptions)) errors.push("exception registry must contain an exceptions array");
  return {
    exists: true,
    path: registryPath,
    schema: parsed.schema ?? null,
    exceptions: Array.isArray(parsed.exceptions) ? parsed.exceptions : [],
    errors,
  };
}

function findingKey(path, symbol) {
  return `${path}#${symbol}`;
}

function currentDate() {
  // determinism-lint: allow clock exception expiry is evaluated against the current date; tests inject --now
  return new Date();
}

export function auditComputePolicy({
  root = ROOT,
  base = null,
  now = null,
  includeUntracked = true,
  registryPath = REGISTRY_RELATIVE,
} = {}) {
  const normalizedRoot = resolve(root);
  const nowValue = now == null ? currentDate() : now;
  const nowMs = nowValue instanceof Date ? nowValue.getTime() : Date.parse(String(nowValue));
  if (!Number.isFinite(nowMs)) throw new Error("invalid now value for compute policy");
  const baseRef = comparisonBase(normalizedRoot, base);
  const changes = collectChanges(normalizedRoot, baseRef, includeUntracked);
  const cache = new Map();
  const findings = [];
  for (const path of [...changes.keys()].sort()) {
    if (!isComputePath(path)) continue;
    const change = changes.get(path);
    if (change.deleted) continue;
    const absolute = join(normalizedRoot, path);
    try {
      if (!existsSync(absolute) || !statSync(absolute).isFile()) continue;
    } catch {
      continue;
    }
    const source = readFileSync(absolute, "utf8");
    const language = detectLanguage(path, source);
    if (!["javascript", "python"].includes(language)) continue;
    const analysis = getFileAnalysis(normalizedRoot, path, { cache, source });
    if (!analysis) continue;
    const strippedLines = analysis.stripped.split("\n");
    const changedLines = change.full
      ? new Set(Array.from({ length: Math.max(1, source.split("\n").length) }, (_, index) => index + 1))
      : change.addedLines;
    for (const unit of analysis.units) {
      const unitChanged = change.full || unit.lineNumbers.some((line) => changedLines.has(line));
      if (!unitChanged) continue;
      const reasons = new Set(unit.heavyReasons);
      const addedText = change.full
        ? unit.stripped
        : unit.lineNumbers
          .filter((line) => changedLines.has(line))
          .map((line) => strippedLines[line - 1] || "")
          .join("\n");
      const callText = withoutImportLines(addedText);
      for (const reason of importedHeavyReasons(normalizedRoot, callText, analysis.bindings, cache)) {
        reasons.add(reason);
      }
      if (!reasons.size) continue;
      const codeDigest = computeUnitDigest({
        path,
        symbol: unit.symbol,
        unitSource: unit.source,
        fileSource: source,
        dependencies: analysis.dependencies,
      });
      findings.push({
        path,
        symbol: unit.symbol,
        language,
        line: unit.startLine,
        reasons: [...reasons].sort(),
        code_digest: codeDigest,
      });
    }
  }

  const registry = loadExceptionRegistry({ root: normalizedRoot, registryPath });
  const violations = [];
  for (const error of registry.errors) violations.push({ kind: "registry", message: error });
  const validatedExceptions = [];
  const exceptionKeys = new Set();
  for (const [index, entry] of registry.exceptions.entries()) {
    const result = validateExceptionEntry(entry, { root: normalizedRoot, nowMs });
    const label = `exceptions[${index}]`;
    const key = result.path && result.symbol ? findingKey(result.path, result.symbol) : null;
    if (key) {
      if (exceptionKeys.has(key)) {
        violations.push({
          kind: "broad",
          message: `${label} duplicates exception for ${key}; exceptions must bind one narrow caller`,
          path: result.path,
          symbol: result.symbol,
        });
      }
      exceptionKeys.add(key);
    }
    for (const error of result.errors) {
      violations.push({
        kind: "exception",
        message: `${label}${key ? ` (${key})` : ""}: ${error}`,
        path: result.path,
        symbol: result.symbol,
      });
    }
    validatedExceptions.push({ ...result, key, label, index });
  }

  const exceptedFindings = new Set();
  for (const validated of validatedExceptions) {
    if (validated.errors.length) continue;
    if (!validated.path || !validated.symbol) continue;
    const key = validated.key;
    const matchingFindings = findings.filter((finding) => findingKey(finding.path, finding.symbol) === key);
    if (matchingFindings.length) {
      const matched = matchingFindings.find((finding) => finding.code_digest === validated.entry.code_digest);
      if (!matched) {
        violations.push({
          kind: "stale",
          message: `${validated.label} (${key}): code_digest does not match the current changed caller; renew the exception after code changes`,
          path: validated.path,
          symbol: validated.symbol,
        });
        continue;
      }
      exceptedFindings.add(key);
      continue;
    }
    const analysis = getFileAnalysis(normalizedRoot, validated.path, { cache });
    if (!analysis) {
      violations.push({
        kind: "stale",
        message: `${validated.label} (${key}): caller file no longer exists or is not a compute source`,
        path: validated.path,
        symbol: validated.symbol,
      });
      continue;
    }
    if (!["javascript", "python"].includes(analysis.language)) {
      violations.push({
        kind: "stale",
        message: `${validated.label} (${key}): caller is not a slower-language compute unit`,
        path: validated.path,
        symbol: validated.symbol,
      });
      continue;
    }
    const unit = analysis.units.find((candidate) => candidate.symbol === validated.symbol);
    if (!unit) {
      violations.push({
        kind: "stale",
        message: `${validated.label} (${key}): caller symbol no longer exists (stale exception)`,
        path: validated.path,
        symbol: validated.symbol,
      });
      continue;
    }
    const importedReasons = importedHeavyReasons(
      normalizedRoot,
      withoutImportLines(unit.stripped),
      analysis.bindings,
      cache,
    );
    if (!unit.heavyReasons.length && !importedReasons.length) {
      violations.push({
        kind: "stale",
        message: `${validated.label} (${key}): caller no longer contains a heavy slow-language construct (stale exception)`,
        path: validated.path,
        symbol: validated.symbol,
      });
      continue;
    }
    const currentDigest = computeUnitDigest({
      path: validated.path,
      symbol: validated.symbol,
      unitSource: unit.source,
      fileSource: analysis.source,
      dependencies: analysis.dependencies,
    });
    if (currentDigest !== validated.entry.code_digest) {
      violations.push({
        kind: "stale",
        message: `${validated.label} (${key}): code_digest does not match the current caller (exception invalidated by code change)`,
        path: validated.path,
        symbol: validated.symbol,
      });
      continue;
    }
  }

  for (const finding of findings) {
    if (exceptedFindings.has(findingKey(finding.path, finding.symbol))) continue;
    violations.push({
      kind: "missing",
      message: `${finding.path}#${finding.symbol} (line ${finding.line}): heavy ${finding.language} compute requires Rust/WASM or a measured exception; found ${finding.reasons.join(", ")}`,
      path: finding.path,
      symbol: finding.symbol,
      reasons: finding.reasons,
    });
  }

  return {
    ok: violations.length === 0,
    root: normalizedRoot,
    base: baseRef,
    changed_paths: [...changes.keys()].sort(),
    findings,
    exceptions_checked: validatedExceptions.length,
    violations,
  };
}

function parseArgs(argv) {
  const args = {
    check: false,
    json: false,
    help: false,
    root: ROOT,
    base: null,
    now: null,
    includeUntracked: true,
    digest: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--check") args.check = true;
    else if (token === "--json") args.json = true;
    else if (token === "--no-untracked") args.includeUntracked = false;
    else if (token === "--help" || token === "-h") args.help = true;
    else if (token === "--root") args.root = argv[++index];
    else if (token === "--base") args.base = argv[++index];
    else if (token === "--now") args.now = argv[++index];
    else if (token === "--digest") args.digest = argv[++index];
    else throw new Error(`unknown argument: ${token}`);
  }
  return args;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    console.log("usage: node tools/compute-policy.mjs --check [--root DIR] [--base REF] [--now ISO] [--json]");
    console.log("       node tools/compute-policy.mjs --digest <path#symbol> [--root DIR]");
    return;
  }
  if (args.digest) {
    const separator = args.digest.indexOf("#");
    if (separator <= 0 || separator === args.digest.length - 1) {
      console.error("usage: --digest <path#symbol>");
      process.exitCode = 2;
      return;
    }
    try {
      const result = unitCodeDigest(
        resolve(args.root),
        normalizePath(args.digest.slice(0, separator)),
        args.digest.slice(separator + 1),
      );
      console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
    return;
  }
  if (!args.check) {
    console.error("usage: node tools/compute-policy.mjs --check [--root DIR] [--base REF] [--now ISO] [--json]");
    process.exitCode = 2;
    return;
  }
  try {
    const report = auditComputePolicy({
      root: args.root,
      base: args.base,
      now: args.now,
      includeUntracked: args.includeUntracked,
    });
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    }
    if (!report.ok) {
      for (const violation of report.violations) console.error(`COMPUTE POLICY: ${violation.message}`);
      console.error(`compute policy failed with ${report.violations.length} violation${report.violations.length === 1 ? "" : "s"} across ${report.changed_paths.length} changed path(s)`);
      process.exitCode = 1;
      return;
    }
    if (!args.json) {
      console.log(`compute policy passed: ${report.changed_paths.length} changed path(s), ${report.findings.length} heavy unit(s), ${report.exceptions_checked} exception(s) checked`);
    }
  } catch (error) {
    console.error(`compute policy error: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main();