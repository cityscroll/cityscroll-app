/**
 * What a document reader must do. This file is the contract; the readers are
 * implementations of it, and nothing here depends on any of them.
 *
 * A reader is an ES module that exports:
 *   - `DOCUMENT_READER_CONTRACT`, equal to the string below;
 *   - `readerIdentity`, `{ name, version }`, both non-empty strings;
 *   - `async readDocument(request)`, which returns a {@link DocumentReading};
 *   - `async readerStatus()`, which returns a {@link ReaderStatus} and does not throw for a missing tool.
 *
 * A reader throws only when the request is wrong (a `sha256` that does not match
 * the bytes). A file it cannot read is a reading that says so.
 */
import { createHash } from "node:crypto";

export const DOCUMENT_READER_CONTRACT = "cityscroll.document_reader.v1";
export const DOCUMENT_READING_SCHEMA = "cityscroll.document_reading.v1";

/**
 * @typedef {object} DocumentRequest
 * @property {Uint8Array} bytes The whole file.
 * @property {string|null} sha256 Lowercase hex SHA-256 the caller expects. A reader throws when it does not match.
 * @property {string|null} fileName A hint. The bytes decide the kind, and nothing overrides them.
 * @property {string|null} mediaType A hint, like `fileName`.
 * @property {string|null} label The publisher's title for the document. Used only with `ocr.skipLowSignalLabels`.
 * @property {string|null} cacheDir Directory the reader may keep results in, or null to keep nothing.
 *   A cached result must not depend on what was asked: a read made without OCR never stands in for one made with it.
 * @property {"layout"|"poppler_reading_order"|"pypdf_reading_order"} [pdfTextMode] Defaults to layout.
 *   A reading-order mode preserves the named engine’s original text in PDF pages' `layout_text` fields.
 *   An external reader handling a PDF with an explicit reading-order mode must confirm it in `pdf_text_mode`.
 * @property {OcrRequest} ocr
 *
 * @typedef {object} OcrRequest
 * @property {"off"|"flagged"} mode `flagged` reads pages marked `ocr_required` by OCR.
 * @property {number} [maxNewPages] Most pages to try by OCR in this call. The rest are pending. Cached pages are free.
 * @property {() => boolean} [shouldContinue] Asked before each new OCR page; false leaves the rest pending.
 * @property {boolean} [skipLowSignalLabels] Run no OCR on a document whose label names drawings, photographs,
 *   attendance sheets, vendor guides, presentations or survey reports, and set `ocr_label_skipped`.
 */

/**
 * @typedef {object} ReaderStatus What a PDF read made now would name in `reading.reader`.
 *   Callers use it to refuse to start a run and as a cache key, so it changes when an engine does.
 * @property {string} text_layer The name a text-layer PDF reading carries, or `unavailable` when no PDF can be read now.
 * @property {string|null} ocr The name a reading that used OCR carries, or null when OCR cannot run now.
 */

/**
 * @typedef {object} DocumentReading Plain data that survives JSON unchanged.
 * @property {string} schema `DOCUMENT_READING_SCHEMA`.
 * @property {string} sha256 Lowercase hex SHA-256 of the bytes read.
 * @property {number} bytes Length of the bytes read.
 * @property {"pdf"|"docx"|"xlsx"|"doc"|"unknown"} kind From the byte signature. `doc` is any legacy Office file.
 * @property {"ok"|"partial"|"failed"|"unsupported"} status `partial` is usable but lacks something: an unread page,
 *   a cut sheet or cut text. `failed` could not be read. `doc` and `unknown` files, and only those, are `unsupported`.
 * @property {string|null} reason Why the reading is not complete; null when `ok`, except after a label skip.
 *   Word text that was cut is `text_truncated`.
 * @property {number} page_count Number of entries in `pages`; 0 when `failed` or `unsupported`.
 * @property {DocumentPage[]} pages Every page in order, including those with no text. A Word file is one page,
 *   a workbook one page per sheet.
 * @property {DocumentSheet[]} sheets Every sheet of a workbook, hidden ones included; empty for other kinds.
 * @property {number[]} ocr_applied_pages Exactly the pages whose `method` is `ocr`, ascending.
 * @property {number[]} ocr_pending_pages Pages OCR has not read and a later call will try, ascending.
 * @property {number[]} ocr_given_up_pages Pages OCR failed on too often to try again, ascending.
 * @property {boolean} ocr_label_skipped OCR was asked for and not run because of the label.
 * @property {object} counts
 * @property {number} counts.pages_text_layer Pages with method `text_layer` or `docx_xml`.
 * @property {number} counts.pages_ocr Pages with method `ocr`.
 * @property {number} counts.pages_without_text Pages with method `none`.
 * @property {number} counts.pages_ocr_pending Pages this call did not try.
 * @property {number} counts.pages_ocr_failed Pages this call tried and failed on; each is pending or given up.
 * @property {number} counts.sheets Entries in `sheets`.
 * @property {{ text_layer: string|null, ocr: string|null }} reader Names of the engines used. Any string.
 * @property {boolean} layout_ends_with_form_feed Whether the last page's `layout_text` was followed by a form feed.
 * @property {object} cache What came from `cacheDir`. The counters are the reader's own; callers add up `ocr_pages_run`.
 * @property {"off"|"hit"|"miss"} cache.text_layer
 * @property {number} cache.ocr_pages_reused
 * @property {number} cache.ocr_pages_run
 * @property {number} cache.files_discarded
 *
 * @typedef {object} DocumentPage A reader may add fields of its own.
 * @property {number} page_number Counts from 1 without gaps.
 * @property {string} text
 * @property {"text_layer"|"ocr"|"none"|"docx_xml"|"xlsx_cells"} method How `text` was obtained. A PDF page is
 *   `text_layer`, `ocr` or `none`; `none` may still carry a short text layer when `ocr_required` is true.
 *   Text that came from OCR is never reported as `text_layer`.
 * @property {boolean} ocr_required The page looks scanned, or its text is too short to be the whole page.
 * @property {boolean} [ocr_attempted] PDF pages: OCR returned an answer for this page.
 * @property {string} [layout_text] PDF pages: the text layer with its columns kept by spacing; "" when there is none.
 * @property {string} [text_layer_text] Pages read by OCR: the text the page had before, "" when none.
 *
 * @typedef {object} DocumentSheet
 * @property {number} index Counts from 1 without gaps.
 * @property {string} name
 * @property {boolean} hidden
 * @property {number} row_count Length of `rows`.
 * @property {number} column_count Length of the longest row.
 * @property {string[][]} rows Cells by position, as the file stores them. The page text is the same cells,
 *   joined by tabs and newlines.
 * @property {boolean} truncated The sheet was cut; the reading is then `partial`.
 */

const KINDS = ["pdf", "docx", "xlsx", "doc", "unknown"];
const UNSUPPORTED_KINDS = ["doc", "unknown"];
const STATUSES = ["ok", "partial", "failed", "unsupported"];
const CACHE_STATES = ["off", "hit", "miss"];
const PAGE_METHODS = Object.freeze({ pdf: ["text_layer", "ocr", "none"], docx: ["docx_xml"], xlsx: ["xlsx_cells"] });
const OCR_LISTS = ["ocr_applied_pages", "ocr_pending_pages", "ocr_given_up_pages"];

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isCount = (value) => Number.isInteger(value) && value >= 0;
const isFilled = (value) => typeof value === "string" && value.length > 0;
const isStringOrNull = (value) => value === null || typeof value === "string";
const isStringRow = (row) => Array.isArray(row) && row.every((cell) => typeof cell === "string");
const unless = (valid, problem) => (valid ? [] : [problem]);
const show = (value) => JSON.stringify(value) ?? String(value);
const oneOf = (name, value, allowed) => unless(allowed.includes(value), `${name} is ${show(value)}, expected one of ${allowed.join(", ")}`);

function methodProblems(at, page) {
  if (page.method === "none") {
    return unless(page.ocr_required === true || page.text === "", `${at}.method is none, but the page has text and ocr_required is false`);
  }
  if (page.method === "xlsx_cells") return unless(page.ocr_required === false, `${at}.ocr_required must be false for a workbook`);
  return [
    ...unless(page.text !== "", `${at}.text is empty, but its method is ${page.method}`),
    ...unless(page.method === "ocr" || page.ocr_required === false, `${at}.ocr_required must be false when the method is ${page.method}`),
    ...unless(page.method !== "ocr" || page.ocr_attempted === true, `${at}.ocr_attempted must be true when the method is ocr`),
    ...unless(page.method !== "ocr" || typeof page.text_layer_text === "string", `${at}.text_layer_text must be a string when the method is ocr`),
  ];
}

function pageProblems(page, index, kind) {
  const at = `pages[${index}]`;
  if (!isObject(page)) return [`${at} must be an object`];
  return [
    ...unless(page.page_number === index + 1, `${at}.page_number is ${show(page.page_number)}, expected ${index + 1}`),
    ...unless(typeof page.text === "string", `${at}.text must be a string`),
    ...unless(typeof page.ocr_required === "boolean", `${at}.ocr_required must be a boolean`),
    ...unless(kind !== "pdf" || typeof page.ocr_attempted === "boolean", `${at}.ocr_attempted must be a boolean`),
    ...unless(kind !== "pdf" || typeof page.layout_text === "string", `${at}.layout_text must be a string`),
    ...oneOf(`${at}.method`, page.method, PAGE_METHODS[kind] ?? []),
    ...methodProblems(at, page),
  ];
}

function sheetProblems(sheet, index, page) {
  const at = `sheets[${index}]`;
  if (!isObject(sheet)) return [`${at} must be an object`];
  const fields = [
    ...unless(sheet.index === index + 1, `${at}.index is ${show(sheet.index)}, expected ${index + 1}`),
    ...unless(typeof sheet.name === "string", `${at}.name must be a string`),
    ...unless(typeof sheet.hidden === "boolean", `${at}.hidden must be a boolean`),
    ...unless(typeof sheet.truncated === "boolean", `${at}.truncated must be a boolean`),
  ];
  if (!Array.isArray(sheet.rows) || !sheet.rows.every(isStringRow)) return [...fields, `${at}.rows must be an array of arrays of strings`];
  const columns = sheet.rows.reduce((most, row) => Math.max(most, row.length), 0);
  const text = sheet.rows.map((row) => row.join("\t")).join("\n");
  return [
    ...fields,
    ...unless(sheet.row_count === sheet.rows.length, `${at}.row_count is ${show(sheet.row_count)}, but it has ${sheet.rows.length} rows`),
    ...unless(sheet.column_count === columns, `${at}.column_count is ${show(sheet.column_count)}, but its longest row has ${columns} cells`),
    ...unless(page?.text === text, `pages[${index}].text is not the cells of ${at} joined by tabs and newlines`),
  ];
}

/** Whether a list holds page numbers of this document in ascending order. */
const isPageList = (list, pageCount) => Array.isArray(list)
  && list.every((page, index) => Number.isInteger(page) && page > (list[index - 1] ?? 0) && page <= pageCount);

function ocrProblems(reading) {
  const malformed = OCR_LISTS.filter((name) => !isPageList(reading[name], reading.pages.length));
  if (malformed.length) return malformed.map((name) => `${name} must list page numbers of this document in ascending order`);
  const { ocr_applied_pages: applied, ocr_pending_pages: pending, ocr_given_up_pages: givenUp } = reading;
  const read = reading.pages.filter((page) => page?.method === "ocr").map((page) => page.page_number);
  const hasText = (page) => reading.pages[page - 1]?.method !== "none";
  const unread = pending.length + givenUp.length;
  const { pages_ocr_pending: untried, pages_ocr_failed: failed } = reading.counts;
  return [
    ...unless(show(applied) === show(read), `ocr_applied_pages is ${show(applied)}, but the pages with method ocr are ${show(read)}`),
    ...unless(!pending.some(hasText), "ocr_pending_pages lists a page whose method is not none"),
    ...unless(!givenUp.some(hasText), "ocr_given_up_pages lists a page whose method is not none"),
    ...unless(!givenUp.some((page) => pending.includes(page)), "ocr_given_up_pages lists a page that is also pending"),
    ...unless(!unread || reading.status === "partial", `status is ${show(reading.status)}, expected partial when OCR left pages unread`),
    ...unless(untried <= pending.length && untried + failed >= pending.length && untried + failed <= unread,
      `counts.pages_ocr_pending (${untried}) and pages_ocr_failed (${failed}) do not account for ${pending.length} pending and ${givenUp.length} given-up pages`),
    ...unless(reading.ocr_label_skipped !== true || (reading.kind === "pdf" && !applied.length && !unread),
      "ocr_label_skipped is true, but OCR pages are listed or the file is not a PDF"),
  ];
}

function countProblems(counts, pages, sheets) {
  const having = (...methods) => pages.filter((page) => methods.includes(page?.method)).length;
  const expected = {
    pages_text_layer: having("text_layer", "docx_xml"),
    pages_ocr: having("ocr"),
    pages_without_text: having("none"),
    sheets: sheets.length,
  };
  return [
    ...Object.entries(expected).flatMap(([name, count]) => unless(counts[name] === count, `counts.${name} is ${show(counts[name])}, expected ${count}`)),
    ...["pages_ocr_pending", "pages_ocr_failed"].flatMap((name) => unless(isCount(counts[name]), `counts.${name} must be a whole number of 0 or more`)),
  ];
}

function outcomeProblems({ kind, status, reason, ocr_label_skipped: labelSkipped }) {
  const unsupported = UNSUPPORTED_KINDS.includes(kind);
  const complete = status === "ok" && labelSkipped !== true;
  return [
    ...unless(unsupported === (status === "unsupported"), `status is ${show(status)}, but only doc and unknown files are unsupported, and they always are`),
    ...unless(complete ? reason === null : isFilled(reason), complete ? "reason must be null when nothing is missing" : "reason must say what is missing"),
  ];
}

function contentProblems({ kind, status, pages, sheets, page_count: pageCount }) {
  const count = unless(pageCount === pages.length, `page_count is ${show(pageCount)}, but there are ${pages.length} pages`);
  if (status === "failed" || status === "unsupported") {
    return [
      ...count,
      ...unless(!pages.length, `pages must be empty when the status is ${status}`),
      ...unless(!sheets.length, `sheets must be empty when the status is ${status}`),
    ];
  }
  const wanted = kind === "xlsx" ? pages.length : 0;
  return [
    ...count,
    ...unless(pages.length > 0 && (kind !== "docx" || pages.length === 1), `pages has ${pages.length} entries, which a readable ${kind} file cannot have`),
    ...unless(sheets.length === wanted, `sheets has ${sheets.length} entries, expected ${wanted}`),
    ...unless(status === "partial" || !sheets.some((sheet) => sheet?.truncated === true), `status is ${show(status)}, expected partial when a sheet is truncated`),
    ...pages.flatMap((page, index) => pageProblems(page, index, kind)),
    ...sheets.flatMap((sheet, index) => sheetProblems(sheet, index, pages[index])),
  ];
}

function recordProblems({ reader, cache }) {
  return [
    ...(isObject(reader)
      ? ["text_layer", "ocr"].flatMap((name) => unless(isStringOrNull(reader[name]), `reader.${name} must be a string or null`))
      : ["reader must be an object"]),
    ...(isObject(cache)
      ? [
        ...oneOf("cache.text_layer", cache.text_layer, CACHE_STATES),
        ...["ocr_pages_reused", "ocr_pages_run", "files_discarded"]
          .flatMap((name) => unless(isCount(cache[name]), `cache.${name} must be a whole number of 0 or more`)),
      ]
      : ["cache must be an object"]),
  ];
}

/**
 * Every way `reading` departs from the contract, in plain English; empty when it
 * is valid. With `bytes`, its hash and length must be theirs. Fields a reader
 * adds are allowed, and engine names and cache counters are checked for type only.
 *
 * @param {DocumentReading} reading
 * @param {{ bytes?: Uint8Array }} [options]
 * @returns {string[]}
 */
export function validateDocumentReading(reading, { bytes } = {}) {
  if (!isObject(reading)) return ["reading must be an object"];
  const { pages, sheets, counts } = reading;
  const digest = bytes ? createHash("sha256").update(bytes).digest("hex") : null;
  const problems = [
    ...unless(reading.schema === DOCUMENT_READING_SCHEMA, `schema is ${show(reading.schema)}, expected ${DOCUMENT_READING_SCHEMA}`),
    ...unless(typeof reading.sha256 === "string" && /^[0-9a-f]{64}$/.test(reading.sha256), "sha256 must be 64 lowercase hex digits"),
    ...unless(isCount(reading.bytes), "bytes must be a whole number of 0 or more"),
    ...unless(!bytes || reading.sha256 === digest, `sha256 is ${show(reading.sha256)}, but the bytes given have ${digest}`),
    ...unless(!bytes || reading.bytes === bytes.length, `bytes is ${show(reading.bytes)}, but ${bytes?.length} were given`),
    ...oneOf("kind", reading.kind, KINDS),
    ...oneOf("status", reading.status, STATUSES),
    ...outcomeProblems(reading),
    ...unless(typeof reading.ocr_label_skipped === "boolean", "ocr_label_skipped must be a boolean"),
    ...unless(typeof reading.layout_ends_with_form_feed === "boolean", "layout_ends_with_form_feed must be a boolean"),
    ...recordProblems(reading),
    ...unless(Array.isArray(pages), "pages must be an array"),
    ...unless(Array.isArray(sheets), "sheets must be an array"),
    ...unless(isObject(counts), "counts must be an object"),
  ];
  // The remaining checks compare these with each other, so all three must exist.
  if (!Array.isArray(pages) || !Array.isArray(sheets) || !isObject(counts)) return problems;
  return [...problems, ...contentProblems(reading), ...countProblems(counts, pages, sheets), ...ocrProblems(reading)];
}

/**
 * Every way a module falls short of being a reader; empty when it is one.
 *
 * @param {object} mod The module namespace, as `import()` returns it.
 * @returns {string[]}
 */
export function validateReaderModule(mod) {
  if (!isObject(mod)) return ["the reader must be a module"];
  const { DOCUMENT_READER_CONTRACT: contract, readerIdentity: identity, readDocument } = mod;
  return [
    ...unless(contract === DOCUMENT_READER_CONTRACT, `DOCUMENT_READER_CONTRACT must be ${DOCUMENT_READER_CONTRACT}, not ${show(contract)}`),
    ...(isObject(identity)
      ? ["name", "version"].flatMap((name) => unless(isFilled(identity[name]), `readerIdentity.${name} must be a non-empty string`))
      : ["readerIdentity must be { name, version }"]),
    ...unless(typeof readDocument === "function", "readDocument must be a function"),
    ...unless(typeof mod.readerStatus === "function", "readerStatus must be a function"),
  ];
}

/** Problems with what `readerStatus()` returned; empty when it meets the contract. */
export function validateReaderStatus(status) {
  if (!isObject(status)) return ["readerStatus() must return { text_layer, ocr }"];
  return [
    ...unless(isFilled(status.text_layer), "readerStatus().text_layer must be a non-empty string"),
    ...unless(status.ocr === null || isFilled(status.ocr), "readerStatus().ocr must be a non-empty string or null"),
  ];
}
