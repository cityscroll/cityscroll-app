#!/usr/bin/env node
/**
 * Inventory direct document-reading operations without importing source modules.
 * A routine owns its nested callbacks. Operations and their call counts let the
 * guard detect a new read even in a routine already on the register.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parse } from "acorn";
import { capturePipedChildSync } from "./lib/piped_child_capture.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const REGISTER = "architecture/document-reader-adoption.json";
const READER_TIERS = new Set([
  "warehouse/lib/document_reader.mjs",
  "warehouse/lib/seqra_document_extraction.mjs",
  "warehouse/lib/seqra_document_page_extract.py",
  "warehouse/lib/xlsx_cells.py",
]);

const FAMILIES = [
  "bid documents", "community board hearing documents", "community board minutes and resolutions",
  "calendars", "rule and City Record attachments", "land filings and environmental review",
  "enacted laws", "MTA plan holders", "NYCEDC projects", "other",
];

const TOOLS = "pdftotext|pdftoppm|pdfinfo|tesseract|textutil";
const SCRIPTS = "attachment_(text|tables)_extract\\.py|seqra_document_page_extract\\.py|xlsx_cells\\.py";
const BYTE_READERS = "(extract|parse|read)(?:Pdf|PDF)[A-Za-z0-9_]*FromBytes|extractPdfPagesViaPython|"
  + "extractPdfCalendarText|ocrSinglePdfPage|runSelectiveOcrOnPdf";
const HINTS = [
  ...TOOLS.split("|"), "attachment_text_extract.py", "attachment_tables_extract.py",
  "seqra_document_page_extract.py", "xlsx_cells", "extractPdf", "parsePdf", "readPdf",
  "extractPDF", "parsePDF", "readPDF",
  "ocrSinglePdfPage", "runSelectiveOcrOnPdf", "%PDF",
  "pypdf", "PyPDF2", "PdfReader", "PdfFileReader", "pdfplumber", "fitz", "pymupdf", "pdfminer",
  "openpyxl", "load_workbook", "read_excel", "word/document.xml", "xl/",
  "pdf-parse", "pdfjs-dist", "mammoth", "exceljs", ".docx", ".xlsx",
];
const xlsxQuotes = ["'xlsx", '"xlsx'];
const xlsxImport = /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*)["']xlsx(?:\/|["'])/;
const toolCommand = new RegExp(`^(?:[^\\s]*[/\\\\\\\\])?(${TOOLS}|unzip)(?=\\s|$)`);
const readerScript = new RegExp(`(?:^|[/\\\\\\\\])(${SCRIPTS})$`);
const byteReader = new RegExp(`^(?:${BYTE_READERS})$`);
const processCall = /^(?:exec(?:File)?(?:Sync)?|spawn(?:Sync)?|runPoppler|run|Popen|call|check_call|check_output|system)$/;
const versionOptions = new Set(["-v", "--version", "--help", "-h"]);
const pythonReader = /^(?:(?:pypdf\.|PyPDF2\.)?Pdf(?:File)?Reader|(?:pdfplumber|fitz|pymupdf)\.open|pdfminer(?:\.high_level)?\.extract_text|(?:openpyxl\.)?load_workbook|(?:pandas\.)?read_excel|(?:xlsx_cells\.)?(?:open_workbook|worksheet_rows)|xlsx_cells\.read_workbook)$/;
const officeReadMethods = new Set(["open", "read", "file", "entry", "getEntry", "readFile", "readAsText"]);
const scriptLibraries = /^(?:pdf-parse|pdfjs-dist|mammoth|xlsx|exceljs)(?:\/|$)/;

const testOrFixture = /(?:^|\/)(?:test|tests|testing|fixtures?|__fixtures__|__tests__|testdata|docs|examples|vendor|node_modules)(?:\/|$)|(?:^|\/)test[_-][^/]*\.|[._-](?:test|spec)\.[^/]+$/;
const sourceGlobs = ["*.mjs", "*.cjs", "*.js", "*.py", "*.sh", "*.bash", "*.html", "*.yml", "*.yaml"];
const isScript = /\.(?:mjs|cjs|js|html)$/;

function git(root, args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

function grepPaths(root, cached = []) {
  try {
    return git(root, ["grep", ...cached, "-a", "-l", "-z", "-F", "-e", [...HINTS, ...xlsxQuotes].join("\n"), "--", ...sourceGlobs])
      .split("\0").filter(Boolean);
  } catch (error) {
    if (error.status === 1) return [];
    throw error;
  }
}

function trackedSources(root) {
  const paths = new Set(grepPaths(root));
  // In a sparse checkout only, use the index for paths deliberately omitted.
  // A regular tracked path deleted in the working tree should stay deleted.
  const sparse = new Set(git(root, ["ls-files", "-t", "-z", "--", ...sourceGlobs])
    .split("\0").filter((entry) => entry.startsWith("S ")).map((entry) => entry.slice(2)));
  if (sparse.size) {
    for (const path of grepPaths(root, ["--cached"])) {
      if (sparse.has(path)) paths.add(path);
    }
  }
  return [...paths].filter((path) => !testOrFixture.test(path) && !READER_TIERS.has(path)
    && path !== "tools/document_reader_adoption.mjs").sort().map((path) => ({
    path,
    source: sparse.has(path) ? git(root, ["show", `:${path}`]) : readFileSync(join(root, path), "utf8"),
  }));
}

function walk(node, visit, parent = null, symbol = "<module>") {
  if (node.type.endsWith("FunctionDeclaration") || node.type.endsWith("FunctionExpression")) {
    const name = node.id?.name || (parent?.type === "VariableDeclarator" ? parent.id.name : null)
      || (parent?.type === "MethodDefinition" || parent?.type === "Property" ? parent.key.name : null);
    if (symbol === "<module>" && name) symbol = name;
  }
  visit(node, parent, symbol);
  for (const child of Object.values(node).flat()) if (child?.type) walk(child, visit, node, symbol);
}

function nameOf(node) {
  return node?.type === "Identifier" ? node.name : node?.property?.name || node?.property?.value;
}

function staticStrings(node, bindings, seen = new Set()) {
  if (typeof node?.value === "string") return [node.value];
  if (node?.type === "TemplateLiteral") return [node.quasis.map((part) => part.value.cooked).join(" ")];
  if (node?.type === "ArrayExpression") return node.elements.flatMap((element) => staticStrings(element, bindings, seen));
  if (node?.type === "CallExpression" && /^(?:join|resolve|basename)$/.test(nameOf(node.callee))) {
    return node.arguments.flatMap((argument) => staticStrings(argument, bindings, seen));
  }
  if (node?.type === "Identifier" && bindings.has(node.name) && !seen.has(node.name)) {
    return staticStrings(bindings.get(node.name), bindings, new Set([...seen, node.name]));
  }
  return [];
}

function observeCall(name, args, record, { zipped = false } = {}) {
  if (byteReader.test(name) || pythonReader.test(name)) record(name);
  const first = args[0] || [];
  const method = name?.split(".").at(-1);
  if (processCall.test(method)) {
    const invocation = first[0]?.trimStart().split(/\s+/) || [];
    const command = invocation[0]?.match(toolCommand)?.[1];
    if (command) observeCommand(command, [...first.slice(1), ...(args[1] || []), ...invocation.slice(1)], record);
    for (const path of new Set(args.flat().map((value) => value.match(readerScript)?.[1]).filter(Boolean))) record(path);
  }
  if (officeReadMethods.has(method)) {
    const part = first.find((value) => officeKind(value));
    if (part) record(officeKind(part));
    else if (zipped && name.endsWith(".archive.read")) record("xlsx-xml");
  }
}

function officeKind(value, archivePath = false) {
  if (value === "word/document.xml" || (archivePath && value.toLowerCase().endsWith(".docx"))) return "word-xml";
  if (value.startsWith("xl/") || (archivePath && value.toLowerCase().endsWith(".xlsx"))) return "xlsx-xml";
  return null;
}

function observeCommand(command, args, record) {
  if (args.some((word) => versionOptions.has(word))) return;
  const archive = command === "unzip" ? args.find((word) => officeKind(word, true)) : null;
  const operation = command === "unzip" ? officeKind(archive || "", true) : command;
  if (operation) record(operation);
}

function scriptBodies(path, source) {
  if (extname(path) !== ".html") return [source];
  return [...source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
    .filter(([, attributes]) => !/\bsrc\s*=/.test(attributes)
      && (!/\btype\s*=/.test(attributes) || /\btype\s*=\s*["']?(?:module|text\/javascript|application\/javascript)\b/.test(attributes)))
    .map(([, , body]) => body);
}

function observeJavaScript(path, source, record) {
  for (const body of scriptBodies(path, source)) {
    if (!HINTS.some((hint) => body.includes(hint)) && !xlsxImport.test(body)) continue;
    const ast = parse(body, { ecmaVersion: "latest", sourceType: "module", allowReturnOutsideFunction: true });
    const aliases = new Map();
    const bindings = new Map();
    walk(ast, (node, _parent, symbol) => {
      if (node.type === "ImportDeclaration") {
        const library = scriptLibraries.exec(node.source.value)?.[0].replace(/\/$/, "");
        for (const specifier of node.specifiers) {
          aliases.set(specifier.local.name, library
            ? [library, specifier.imported?.name].filter(Boolean).join(".")
            : specifier.imported?.name);
        }
      }
      if (node.type === "VariableDeclarator" && node.id.name) {
        const key = `${symbol}#${node.id.name}`;
        bindings.set(key, bindings.has(key) ? null : node.init);
        if (node.init?.callee?.name === "require") {
          const library = scriptLibraries.exec(node.init.arguments[0]?.value)?.[0].replace(/\/$/, "");
          if (library) aliases.set(node.id.name, library);
        }
      }
    });
    walk(ast, (node, parent, symbol) => {
      const hit = (operation) => record(symbol, operation);
      if (node.type === "CallExpression" || node.type === "NewExpression") {
        const name = nameOf(node.callee);
        const lookup = {
          has: (id) => bindings.has(`${symbol}#${id}`) || bindings.has(`<module>#${id}`),
          get: (id) => bindings.has(`${symbol}#${id}`) ? bindings.get(`${symbol}#${id}`) : bindings.get(`<module>#${id}`),
        };
        observeCall(aliases.get(name) || name, node.arguments.map((arg) => staticStrings(arg, lookup)), hit);
        const namespace = aliases.get(node.callee.object?.name);
        const libraryCall = namespace ? `${namespace}.${name}` : aliases.get(name);
        if (/^(?:pdf-parse(?:\.PDFParse)?|pdfjs-dist\.getDocument|mammoth\.(?:extractRawText|convertToHtml)|xlsx\.read(?:File)?)$/
          .test(libraryCall)) hit(libraryCall);
      }
      // Some callers select or inject a legacy byte reader instead of calling it by name.
      if (node.type === "Identifier" && byteReader.test(aliases.get(node.name) || node.name)
        && (parent?.value === node || parent?.alternate === node || parent?.consequent === node || parent?.init === node
          || (parent?.type === "CallExpression" && parent.arguments.includes(node)))) hit(aliases.get(node.name) || node.name);
      if (node.regex && /(?:Tj|TJ)/.test(node.regex.pattern) && body.includes("%PDF")) hit("pdf-text-operators");
    });
  }
}

// Use Python's parser so comments, strings, imported aliases, and nested calls
// are distinguished without importing a publisher module or its dependencies.
const PYTHON_OBSERVER = String.raw`
import ast, json, sys

class Observer(ast.NodeVisitor):
    def __init__(self, source):
        self.calls = []
        self.scope = []
        self.aliases = {}
        self.values = {}
        self.zipped = "ZipFile" in source and "xl/" in source

    def visit_Import(self, node):
        for name in node.names:
            if name.asname:
                self.aliases[name.asname] = name.name

    def visit_ImportFrom(self, node):
        for name in node.names:
            qualified = name.name if name.name in ("PdfReader", "PdfFileReader") else f"{node.module}.{name.name}"
            self.aliases[name.asname or name.name] = qualified

    def named_scope(self, node):
        self.scope.append(node.name)
        self.generic_visit(node)
        self.scope.pop()

    visit_ClassDef = visit_FunctionDef = visit_AsyncFunctionDef = named_scope

    def strings(self, node):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            return [node.value]
        if isinstance(node, ast.JoinedStr):
            return [" ".join(v.value if isinstance(v, ast.Constant) else "" for v in node.values)]
        if isinstance(node, (ast.List, ast.Tuple)):
            return [value for item in node.elts for value in self.strings(item)]
        if isinstance(node, ast.Name):
            return self.values.get((tuple(self.scope), node.id), self.values.get(((), node.id), []))
        if isinstance(node, ast.Call) and ast.unparse(node.func).split(".")[-1] in ("join", "resolve", "joinpath"):
            return [value for arg in node.args for value in self.strings(arg)]
        return []

    def visit_Assign(self, node):
        for target in node.targets:
            if isinstance(target, ast.Name):
                self.values[(tuple(self.scope), target.id)] = self.strings(node.value)
        self.generic_visit(node)

    def visit_Call(self, node):
        name = ast.unparse(node.func)
        lead, sep, tail = name.partition(".")
        self.calls.append([
            ".".join(self.scope) or "<module>",
            self.aliases.get(lead, lead) + sep + tail,
            [self.strings(arg) for arg in node.args],
            self.zipped,
        ])
        self.generic_visit(node)

by_path = {}
for path, source in json.load(sys.stdin).items():
    observer = Observer(source)
    observer.visit(ast.parse(source, filename=path))
    by_path[path] = observer.calls
print(json.dumps(by_path))
`;

function pythonCalls(sources) {
  if (!sources.length) return {};
  const result = capturePipedChildSync({
    command: "python3",
    args: ["-c", PYTHON_OBSERVER],
    input: JSON.stringify(Object.fromEntries(sources.map(({ path, source }) => [path, source]))),
    maxBufferBytes: 16 * 1024 * 1024,
    timeoutMs: 30_000,
  });
  if (result.status !== 0 || result.error) throw new Error(`Python source scan failed: ${result.error || result.stderr}`);
  return JSON.parse(result.stdout);
}

function observeShell(source, record) {
  const shellCommand = new RegExp(`(?:^|[;&|]|\\$\\(|^\\s*-?\\s*run:)\\s*(?:command\\s+)?`
    + `(?:[^\\s"']*/)?(${TOOLS}|unzip)(?=\\s|$)([^;&|]*)`, "gm");
  for (const line of source.split("\n")) {
    if (/^\s*#/.test(line)) continue;
    for (const [, command, args] of line.matchAll(shellCommand)) {
      observeCommand(command, args.trim().split(/\s+/).map((word) => word.replace(/^["']|["']$/g, "")),
        (operation) => record("<module>", operation));
    }
    const python = line.match(/^\s*(?:-\s*run:\s*)?(?:exec\s+)?python(?:3(?:\.\d+)?)?\s+["']?([^\s"']+)/);
    const script = python?.[1].match(readerScript);
    if (script) record("<module>", script[1]);
  }
}

const id = ({ path, symbol }) => `${path}#${symbol}`;

export function scanTrackedSources(root = ROOT) {
  const sources = trackedSources(root);
  const python = pythonCalls(sources.filter(({ path }) => extname(path) === ".py"));
  const reads = [];
  for (const { path, source } of sources) {
    const symbols = new Map();
    const record = (symbol, operation) => {
      // Only the DOCX routine in this mixed-purpose script is a reader tier.
      if (path === "warehouse/lib/attachment_text_extract.py" && symbol === "extract_docx_bytes") return;
      const counts = symbols.get(symbol) || {};
      counts[operation] = (counts[operation] || 0) + 1;
      symbols.set(symbol, counts);
    };
    try {
      if (isScript.test(path)) observeJavaScript(path, source, record);
      else if (path in python) {
        for (const [symbol, name, args, zipped] of python[path]) {
          observeCall(name, args, (operation) => record(symbol, operation), { zipped });
        }
      } else observeShell(source, record);
    } catch (error) {
      throw new Error(`Could not scan ${path}: ${error.message}`, { cause: error });
    }
    for (const symbol of [...symbols.keys()].sort()) {
      reads.push({ path, symbol, operations: symbols.get(symbol) });
    }
  }
  return reads;
}

export function checkInventory(register, scan) {
  const expected = new Map();
  const errors = [];
  for (const entry of register.entries) {
    const key = id(entry);
    if (expected.has(key)) errors.push(`Duplicate direct read: ${key}`);
    expected.set(key, entry.operations || {});
    if (!FAMILIES.includes(entry.family) || !Number.isInteger(entry.order) || entry.order < 1
      || !entry.reads?.length || entry.reads.some((kind) => !["pdf", "word", "spreadsheet"].includes(kind))
      || !["scan", "oversized", "word"].every((kind) => entry.drops?.[kind]?.trim())
      || !(entry.status === "to_move" || (entry.status === "stays" && entry.reason?.trim()))
      || !entry.operations || !Object.keys(entry.operations).length) errors.push(`Invalid register entry: ${key}`);
  }
  for (const entry of scan) {
    const key = id(entry);
    if (!expected.has(key)) errors.push(`Unregistered direct read: ${key} ${JSON.stringify(entry.operations)}`);
    else if (!isDeepStrictEqual(expected.get(key), entry.operations)) {
      errors.push(`Direct read changed: ${key} now uses ${JSON.stringify(entry.operations)}`);
    }
    expected.delete(key);
  }
  for (const key of expected.keys()) errors.push(`Stale direct read: ${key}`);
  return errors;
}

const BROWSER_ADAPTERS = [
  ["site/community_board_source_adapters.mjs", "extractPdfTextFromBytes"],
  ["site/community_board_source_adapters.mjs", "harvestPdfCalendarRecords"],
];

/**
 * Nothing is left to move onto the reader. A direct read may stay only with a
 * reason. The two browser-side adapters stay, because they run where a reader
 * process is unavailable. The register may not grow.
 */
export function checkSettled(register, base) {
  const errors = [];
  if (Object.hasOwn(register, "ceiling")) errors.push("drop the migration ceiling; nothing is left to move");
  const toMove = register.entries.filter((entry) => entry.status === "to_move");
  if (toMove.length) errors.push(`${toMove.map(id).join(", ")} still to_move`);
  for (const [path, symbol] of BROWSER_ADAPTERS) {
    const entry = register.entries.find((item) => item.path === path && item.symbol === symbol);
    if (!entry || entry.status !== "stays" || !entry.reason?.trim()) {
      errors.push(`browser adapter ${path}#${symbol} must stay, with its reason`);
    }
  }
  if (!base) return errors;
  const previous = new Map(base.entries.map((entry) => [id(entry), entry.operations]));
  const added = register.entries.filter((entry) => {
    const operations = previous.get(id(entry));
    return !operations || Object.entries(entry.operations).some(([name, n]) => n > (operations[name] || 0));
  });
  if (added.length) errors.push(`Direct read register grew: ${added.map(id).join(", ")}`);
  return errors;
}

export function readBaseRegister(root = ROOT) {
  let base;
  try {
    base = git(root, ["merge-base", "HEAD", "origin/main"]).trim();
  } catch (error) {
    // A standalone checkout may not have the upstream branch.
    if (error.status === 1 || error.status === 128 && /Not a valid object name origin\/main/.test(error.stderr)) return null;
    throw error;
  }
  if (!git(root, ["ls-tree", "--name-only", base, REGISTER]).trim()) return null;
  return JSON.parse(git(root, ["show", `${base}:${REGISTER}`]));
}

function printReport(register) {
  for (const family of FAMILIES) {
    const entries = register.entries.filter((entry) => entry.family === family);
    const stays = entries.filter((entry) => entry.status === "stays").length;
    console.log(`${family}: ${entries.length} (${stays} stays)`);
    for (const entry of entries) console.log(`  ${entry.status} ${id(entry)}`);
  }
  console.log(`Total: ${register.entries.length} entries, none to move`);
}

function main([mode, ...rest]) {
  if (rest.length || !["--check", "--report"].includes(mode)) {
    throw new Error("Usage: document_reader_adoption.mjs --check | --report");
  }
  const register = JSON.parse(readFileSync(join(ROOT, REGISTER), "utf8"));
  if (mode === "--report") {
    printReport(register);
    return;
  }
  const errors = checkInventory(register, scanTrackedSources());
  if (!errors.length) errors.push(...checkSettled(register, readBaseRegister()));
  if (errors.length) throw new Error(errors.join("\n"));
  console.log("document reader adoption check passed");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
