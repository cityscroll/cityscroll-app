import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  DOCUMENT_READING_SCHEMA,
  detectFileKind,
  missingDocumentReaderError,
  readDocument,
  readingToExtraction,
  requireDocumentOcr,
  runWithDocumentReader,
} from "../warehouse/lib/document_reader.mjs";
import { validateDocumentReading } from "../warehouse/lib/document_reader_contract.mjs";
import {
  readerIdentity,
  readerStatus,
  readingFromPageTexts,
  withStandIn,
} from "./helpers/document_reader_stand_in.mjs";
import * as standIn from "./helpers/document_reader_stand_in.mjs";

const bytes = Buffer.from("%PDF-1.4 stand-in");
const digest = createHash("sha256").update(bytes).digest("hex");

test("a read with no reader names the variable and the contract", async () => {
  const error = missingDocumentReaderError();
  assert.match(error.message, /CITYSCROLL_DOCUMENT_READER/);
  assert.match(error.message, /docs\/document-reader-contract\.md/);
  await assert.rejects(readDocument({ bytes }), /CITYSCROLL_DOCUMENT_READER is not set/);
  await assert.rejects(requireDocumentOcr(), /CITYSCROLL_DOCUMENT_READER is not set/);
});

test("the stand-in reads a fixed page text and the entry point checks the contract", async () => {
  const reading = readingFromPageTexts({
    sha256: digest,
    bytes: bytes.length,
    pages: ["CONFORMANCE PAGE ONE ALPHA"],
    textLayer: "stand-in-text 1",
  });
  assert.equal(DOCUMENT_READING_SCHEMA, "cityscroll.document_reading.v1");
  assert.deepEqual(validateDocumentReading(reading, { bytes }), []);
  await runWithDocumentReader(standIn, () => withStandIn({ byHash: new Map([[digest, reading]]) }, async () => {
    const got = await readDocument({ bytes, fileName: "notes.docx", mediaType: "application/msword" });
    assert.equal(got.pages[0].text, "CONFORMANCE PAGE ONE ALPHA");
    assert.equal(got.kind, "pdf");
    assert.equal(got.reader.text_layer, "stand-in-text 1");
    const extraction = readingToExtraction(got);
    assert.equal(extraction.status, "ok");
    assert.equal(extraction.pdf_library, "stand-in-text 1");
    assert.equal(extraction.pages[0].text, "CONFORMANCE PAGE ONE ALPHA");
  }));
});

test("a caller that needs OCR and gets none is told the reader's name", async () => {
  await runWithDocumentReader(standIn, () => withStandIn({ ocr: null, textLayer: "stand-in-text 1" }, async () => {
    const status = await standIn.readerStatus();
    assert.equal(status.ocr, null);
    await assert.rejects(
      requireDocumentOcr(),
      new RegExp(`document reader ${readerIdentity.name} ${readerIdentity.version}`),
    );
  }));
});

test("the byte signature still names a file without reading it", () => {
  assert.equal(detectFileKind(Buffer.from("%PDF-1.7")), "pdf");
  assert.equal(detectFileKind(Buffer.from("plain words")), "unknown");
  assert.equal(detectFileKind(Buffer.from([0xd0, 0xcf, 0x11, 0xe0])), "doc");
});

test("reader status from the stand-in is the status the entry point reports", async () => {
  await runWithDocumentReader(standIn, () => withStandIn({ textLayer: "engine 2", ocr: "ocr 2" }, async () => {
    assert.deepEqual(await readerStatus(), { text_layer: "engine 2", ocr: "ocr 2" });
    const { documentReaderStatus } = await import("../warehouse/lib/document_reader.mjs");
    assert.deepEqual(await documentReaderStatus(), {
      name: "stand-in", version: "1", source: "external", text_layer: "engine 2", ocr: "ocr 2",
    });
  }));
});
