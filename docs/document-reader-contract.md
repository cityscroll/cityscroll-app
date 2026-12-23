# Document reader contract

Reading a document is a contract term. This repository says what a reader of PDF, Word and
spreadsheet files must do; any implementation that does it can be plugged in. The built-in reader
is one implementation, and it may be removed.

The contract is [`warehouse/lib/document_reader_contract.mjs`](../warehouse/lib/document_reader_contract.mjs).
It describes every argument and field and checks a reading against them. What matters most:

- The bytes decide what a file is. Its name and media type are hints.
- Every page is reported, including one with no text, and each says how its text was obtained.
  Text read by OCR is never reported as a text layer.
- A file that cannot be read is a reading with a status and a reason, not an exception and not an
  empty document.

## Naming a reader

Set `CITYSCROLL_DOCUMENT_READER` to the absolute path of an ES module that exports:

| Export | Value |
| --- | --- |
| `DOCUMENT_READER_CONTRACT` | `"cityscroll.document_reader.v1"` |
| `readerIdentity` | `{ name, version }`, both non-empty strings |
| `readDocument` | An async function that takes a request and returns a reading |
| `readerStatus` | An async function that returns `{ text_layer, ocr }`: the engine names a PDF read made now would carry. `text_layer` is `unavailable` when no PDF can be read, and `ocr` is null when OCR cannot run. It does not throw for a missing tool |

Without the variable the built-in reader is used. A variable that names no usable reader stops the
run; the built-in reader does not take over. Each reading from an external reader is checked, and
one that breaks the contract is an error. The process names the external reader once on stderr.

A caller that passes one of the built-in reader's own arguments (`extractPdfImpl`, `ocrPageImpl`,
`extractDocxImpl`, `extractXlsxImpl` or `pdfLibraryVersion`) always gets the built-in reader.

A caller asks `documentReaderStatus()` whether the reader in use can read PDFs and run OCR, and
uses its `text_layer` as a cache key, instead of looking for tools itself. The bid-document refresh
does this: with an external reader it passes only the request, counts the whole of a read that ran
OCR against its OCR time allowance, and names the reader in its summary as `document_reader`.

## Request

| Argument | Meaning |
| --- | --- |
| `bytes` | The whole file |
| `sha256` | The expected hash; the reader throws when it does not match |
| `fileName`, `mediaType` | Hints |
| `label` | The publisher's title, used only to skip OCR on low-signal documents |
| `cacheDir` | Where results may be kept, or null |
| `pdfTextMode` | Optional. The default is `layout`. For retained readings that depend on a specific page order, use `poppler_reading_order` or `pypdf_reading_order` |
| `ocr` | `mode` (`off` or `flagged`), and optionally `maxNewPages`, `shouldContinue`, `skipLowSignalLabels` |

## Reading

| Field | Meaning |
| --- | --- |
| `schema`, `sha256`, `bytes` | The reading's schema, and the hash and length of the file |
| `kind` | `pdf`, `docx`, `xlsx`, `doc` or `unknown` |
| `status`, `reason` | `ok`, `partial`, `failed` or `unsupported`, and why |
| `page_count`, `pages` | Each page's number, text, method and OCR state; a PDF page also has its text with columns kept |
| `pdf_text_mode` | For an explicit PDF reading-order request, confirms the mode used. The original decoded text is in each page’s `layout_text`. These modes have separate text-layer cache entries |
| `tables` | Native tables recovered during the Word read. Other file types can return an empty array |
| `sheets` | Each worksheet's name, visibility, size and cells |
| `ocr_applied_pages`, `ocr_pending_pages`, `ocr_given_up_pages`, `ocr_label_skipped` | What OCR read, has still to read, stopped trying, or skipped |
| `counts` | Pages by method, OCR pages not read, and sheets |
| `layout_ends_with_form_feed` | Whether the last page's layout text ended with a form feed |
| `reader`, `cache` | The engines used, and what came from the cache |

## Checking a reader

```sh
node tools/document_reader_conformance.mjs --reader ./my-reader.mjs --require-ocr
```

Without `--reader` it checks the configured reader, or the built-in one. OCR cases are skipped when
`pdftoppm` or `tesseract` is missing, and `--require-ocr` makes that a failure. To check a reader
from another repository, copy the command, the contract module and
`test/fixtures/document-reader-conformance/`, keeping their relative paths.
[`tools/make_document_reader_conformance_fixtures.py`](../tools/make_document_reader_conformance_fixtures.py)
writes the documents, all of them synthetic.
