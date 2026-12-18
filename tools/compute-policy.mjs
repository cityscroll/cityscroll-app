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
    const brace = stripped.indexOf("{", match.index + match[0].length);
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

function findJsLoops(text) {
  const loops = [];
  const addBlockLoop = (startIndex, headerEnd) => {
    let cursor = headerEnd;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
    if (text[cursor] === "{") {
      const close = matchDelimiter(text, cursor, "{", "}") ?? text.length - 1;
      loops.push({ start: startIndex, end: close + 1, bodyStart: cursor, bodyEnd: close + 1 });
    } else {
      const newline = text.indexOf("\n", cursor);
      const end = newline < 0 ? text.length : newline;
      loops.push({ start: startIndex, end, bodyStart: cursor, bodyEnd: end });
    }
  };
  for (const match of text.matchAll(/\bfor\s*(?:await\s*)?\(/g)) {
    const openParen = text.indexOf("(", match.index);
    const closeParen = matchDelimiter(text, openParen, "(", ")") ?? match.index + match[0].length - 1;
    addBlockLoop(match.index, closeParen + 1);
  }
  for (const match of text.matchAll(/\bwhile\s*\(/g)) {
    const openParen = text.indexOf("(", match.index);
    const closeParen = matchDelimiter(text, openParen, "(", ")") ?? match.index + match[0].length - 1;
    addBlockLoop(match.index, closeParen + 1);
  }
  for (const match of text.matchAll(/\bdo\s*\{/g)) {
    const brace = match.index + match[0].lastIndexOf("{");
    const close = matchDelimiter(text, brace, "{", "}") ?? text.length - 1;
    loops.push({ start: match.index, end: close + 1, bodyStart: brace, bodyEnd: close + 1 });
  }
  for (const match of text.matchAll(/\.(?:forEach|map|filter|reduce|reduceRight|some|every|flatMap|find|findIndex)\s*\(/g)) {
    const openParen = match.index + match[0].length - 1;
    const close = matchDelimiter(text, openParen, "(", ")") ?? text.length - 1;
    loops.push({ start: match.index, end: close + 1, bodyStart: openParen + 1, bodyEnd: close });
  }
  for (const loop of loops) {
    loop.body = text.slice(loop.bodyStart, loop.bodyEnd);
    loop.nested = loops.some((other) => (
      other !== loop
      && other.start >= loop.bodyStart
      && other.start < loop.bodyEnd
      && other.end <= loop.bodyEnd
    ));
  }
  return loops;
}

function findPythonLoops(text) {
  const lines = text.split("\n");
  const loops = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^(\s*)(?:for|while)\b.*:\s*$/);
    if (match) {
      const indent = match[1].length;
      const bodyLines = [];
      let cursor = index + 1;
      let lastBody = index;
      while (cursor < lines.length) {
        const line = lines[cursor];
        if (!line.trim()) {
          cursor += 1;
          continue;
        }
        const lineIndent = line.match(/^\s*/)[0].length;
        if (lineIndent <= indent) break;
        bodyLines.push(line);
        lastBody = cursor;
        cursor += 1;
      }
      const body = bodyLines.join("\n");
      loops.push({
        startLine: index,
        endLine: lastBody,
        body,
        nested: bodyLines.some((line) => /^\s*(?:for|while)\b.*:\s*$/.test(line))
          || /(?:\[|\{|\().*\bfor\b.*\bfor\b/.test(body),
      });
      index = lastBody;
      continue;
    }
    const inlineFor = (lines[index].match(/\bfor\b/g) || []).length;
    if (inlineFor > 0 && /(?:\[|\{|\().*\bfor\b/.test(lines[index])) {
      loops.push({
        startLine: index,
        endLine: index,
        body: lines[index],
        nested: inlineFor >= 2,
      });
    }
  }
  return loops;
}

const JS_HEAVY_SIGNALS = [
  ["collection_search", /\.(?:find|findIndex|filter|some|every|includes|indexOf|lastIndexOf)\s*\(/],
  ["regex_or_match", /\.(?:match|matchAll|exec|replace|replaceAll|test)\s*\(|\bnew\s+RegExp\b|\bRegExp\s*\(/],
  ["string_normalize", /\.(?:normalize|toLowerCase|toUpperCase|localeCompare)\s*\(/],
  ["scoring_or_similarity", /\b(?:score|similar\w*|jaccard|cosine|levenshtein|editDistance|trigram|ngram|tokeni[sz]e|stem\w*|hash|digest|fingerprint)\w*\s*\(|\.(?:score|similarity|distance)\b/i],
  ["sorting", /\.sort\s*\(/],
  ["index_build", /\.(?:set|add)\s*\(|\bnew\s+(?:Map|Set|WeakMap|WeakSet)\s*\(/],
  ["bulk_transform", /\bJSON\.(?:parse|stringify)\s*\(|\bstructuredClone\s*\(|\bObject\.(?:entries|keys|values|assign)\s*\(|\bArray\.from\s*\(/],
  ["math_compute", /\bMath\.(?:sqrt|log|log2|log10|exp|sin|cos|tan|pow|hypot|atan2|cbrt|random)\s*\(/],
];

const PY_HEAVY_SIGNALS = [
  ["collection_search", /\.(?:index|count)\s*\(/],
  ["regex_or_match", /\bre\.(?:compile|search|match|fullmatch|findall|finditer|sub|subn|split)\s*\(|\bfnmatch\.|\bdifflib\.|\bSequenceMatcher\b|\bfuzzy\w*\s*\(|\bLevenshtein\b/],
  ["string_normalize", /\.(?:lower|upper|casefold|normalize)\s*\(/],
  ["scoring_or_similarity", /\b(?:score|similar\w*|jaccard|cosine|levenshtein|edit_distance|trigram|ngram|tokeni[sz]e|stem\w*|hash|digest|fingerprint)\w*\s*\(/i],
  ["sorting", /\bsorted\s*\(|\.sort\s*\(/],
  ["index_build", /\.(?:setdefault|add)\s*\(/],
  ["bulk_transform", /\bjson\.(?:loads|dumps)\s*\(|\bcopy\.deepcopy\s*\(|\.extend\s*\(|\.update\s*\(/],
  ["math_compute", /\bmath\.(?:sqrt|log|log2|log10|exp|sin|cos|tan|pow|hypot|atan2)\s*\(/],
];

const KEYWORDS = new Set([
  "if", "elif", "else", "for", "while", "switch", "case", "do", "try", "catch", "finally",
  "with", "return", "function", "async", "await", "new", "typeof", "instanceof", "in", "of",
  "lambda", "def", "class", "import", "from", "as", "not", "and", "or", "is", "yield",
  "throw", "delete", "void", "super", "this",
]);

const ALLOWED_CALLS = new Set([
  "String", "Number", "Boolean", "BigInt", "Symbol", "Object", "Array", "Map", "Set",
  "WeakMap", "WeakSet", "Date", "RegExp", "JSON", "Math", "Promise", "Error", "TypeError",
  "RangeError", "URL", "URLSearchParams", "Buffer", "TextEncoder", "TextDecoder",
  "Uint8Array", "Int32Array", "Float64Array", "ArrayBuffer", "DataView", "parseInt",
  "parseFloat", "isNaN", "isFinite", "encodeURIComponent", "decodeURIComponent", "encodeURI",
  "decodeURI", "console", "log", "warn", "error", "info", "debug", "trace", "assert",
  "setTimeout", "clearTimeout", "setInterval", "clearInterval", "queueMicrotask", "require",
  "push", "unshift", "pop", "shift", "slice", "splice", "concat", "join", "reverse", "flat",
  "flatMap", "map", "filter", "reduce", "reduceRight", "forEach", "some", "every", "find",
  "findIndex", "includes", "indexOf", "lastIndexOf", "at", "keys", "values", "entries", "has",
  "get", "set", "add", "delete", "clear", "toString", "valueOf", "toJSON", "toFixed",
  "toPrecision", "startsWith", "endsWith", "padStart", "padEnd", "repeat", "charAt",
  "charCodeAt", "codePointAt", "fromCharCode", "substring", "substr", "trim", "trimStart",
  "trimEnd", "split", "replace", "replaceAll", "match", "matchAll", "search", "test", "exec",
  "toLowerCase", "toUpperCase", "normalize", "localeCompare", "readFile", "readFileSync",
  "writeFile", "writeFileSync", "appendFile", "appendFileSync", "createReadStream",
  "createWriteStream", "readdir", "readdirSync", "stat", "statSync", "lstat", "lstatSync",
  "existsSync", "mkdir", "mkdirSync", "rm", "rmSync", "unlink", "unlinkSync", "rename",
  "renameSync", "copyFile", "copyFileSync", "open", "openSync", "close", "closeSync", "read",
  "readSync", "write", "writeSync", "resolve", "join", "dirname", "basename", "extname",
  "relative", "isAbsolute", "fetch", "text", "blob", "arrayBuffer", "formData", "redirect",
  "headers", "post", "put", "all", "first", "run", "bind", "prepare", "batch", "dump",
  "load", "query", "execute", "cwd", "exit", "nextTick", "hrtime", "structuredClone",
  "copyFile", "renameSync", "rmSync", "mkdirSync", "readText", "writeText", "Path",
  "print", "len", "range", "enumerate", "zip", "str", "int", "float", "bool", "list", "dict",
  "tuple", "frozenset", "bytes", "bytearray", "type", "isinstance", "issubclass", "hasattr",
  "getattr", "setattr", "any", "min", "max", "sum", "abs", "round", "repr", "format",
  "sorted", "reversed", "iter", "next", "items", "append", "extend", "insert", "remove",
  "copy", "update", "discard", "union", "intersection", "difference", "lower", "upper",
  "strip", "lstrip", "rstrip", "casefold", "rsplit", "splitlines", "startswith", "endswith",
  "rfind", "encode", "decode", "readline", "readlines", "writelines", "flush", "seek",
  "exists", "is_file", "is_dir", "joinpath", "glob", "rglob", "loads", "dumps", "connect",
  "cursor", "executemany", "fetchone", "fetchall", "fetchmany", "commit", "rollback",
  "duckdb", "wasmtime", "subprocess", "check_call", "check_output", "sleep", "monotonic",
  "perf_counter", "open", "copyfile", "copytree", "rmtree", "read_text", "write_text",
  "read_bytes", "write_bytes", "rename", "replace", "stat", "lstat", "listdir", "walk",
  "scandir", "makedirs", "remove", "rmdir", "get", "post",
]);

function isCompiledEngineName(name) {
  return /wasm|duckdb|sqlite|webassembly|rust/i.test(name);
}

function hasCompiledEngineCall(text) {
  return /\b(?:WebAssembly|wasmtime|duckdb|DuckDB|sqlite3?|child_process|subprocess)\b|\b[A-Za-z_$]*[Ww]asm[A-Za-z_$]*\b/.test(text);
}

function nonIoCallNames(body) {
  const names = new Set();
  for (const match of body.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) {
    const name = match[1];
    if (KEYWORDS.has(name) || ALLOWED_CALLS.has(name) || isCompiledEngineName(name)) continue;
    names.add(name);
  }
  return names;
}

function evaluateLoopBody(body, language, nested, compiledContext = { names: new Set(), fileCompiled: false }) {
  const reasons = new Set();
  if (nested) reasons.add("nested_iteration");
  const signals = language === "javascript" ? JS_HEAVY_SIGNALS : PY_HEAVY_SIGNALS;
  for (const [name, pattern] of signals) {
    if (pattern.test(body)) reasons.add(name);
  }
  if (language === "javascript") {
    if (/\.(?:push|unshift)\s*\(/.test(body)
      && (/\.\.\./.test(body) || /[+*/%]|===?|!==?|<=?|>=?/.test(body))) {
      reasons.add("bulk_transform");
    }
  } else {
    const withoutNestedFor = body.replace(/\bfor\s+[^:\n]*\bin\b[^:\n]*:/g, " ");
    if (/\b(?:if|elif|while|return|and|or)\b[^\n:]*\bin\b\s+[A-Za-z_][\w.\[\]'"]*/.test(withoutNestedFor)) {
      reasons.add("collection_search");
    }
    if (/\.append\s*\(/.test(body) && (/\.\.\./.test(body) || /[+*/%]|==|!=|<=|>=/.test(body))) {
      reasons.add("bulk_transform");
    }
    if (/(?:^|\n)\s*[A-Za-z_]\w*\s*\[[^\]\n]+\]\s*[+\-*/]?=/.test(body) && /[+*/%]|==|!=|<=|>=/.test(body)) {
      reasons.add("bulk_transform");
    }
  }
  for (const name of nonIoCallNames(body)) {
    reasons.add(`non_io_call:${name}`);
  }
  const names = compiledContext.names instanceof Set ? [...compiledContext.names] : [];
  const compiled = hasCompiledEngineCall(body)
    || Boolean(compiledContext.fileCompiled)
    || names.some((name) => new RegExp(`\\b${escapeRegExp(name)}\\b`).test(body));
  const isEngineName = (name) => isCompiledEngineName(name) || names.includes(name);
  return [...reasons].filter((reason) => {
    if (!compiled) return true;
    if (reason === "nested_iteration") return false;
    const call = reason.match(/^non_io_call:(.*)$/);
    if (call && isEngineName(call[1])) return false;
    if (reason === "scoring_or_similarity") {
      const scoringNames = [...body.matchAll(/\b((?:score|similar\w*|jaccard|cosine|levenshtein|editDistance|trigram|ngram|tokeni[sz]e|stem\w*|hash|digest|fingerprint)\w*)\s*\(/gi)]
        .map((match) => match[1]);
      if (scoringNames.length && scoringNames.every((name) => isEngineName(name))) return false;
    }
    return true;
  });
}

function evaluateUnitHeaviness(unit, compiledContext = { names: new Set(), fileCompiled: false }) {
  const loops = unit.language === "javascript" ? findJsLoops(unit.stripped) : findPythonLoops(unit.stripped);
  const reasons = new Set();
  for (const loop of loops) {
    for (const reason of evaluateLoopBody(loop.body || "", unit.language, loop.nested, compiledContext)) reasons.add(reason);
  }
  const ordered = [...reasons].sort();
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
  for (const unit of units) evaluateUnitHeaviness(unit, context);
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
    if (!unit.heavyReasons.length) {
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