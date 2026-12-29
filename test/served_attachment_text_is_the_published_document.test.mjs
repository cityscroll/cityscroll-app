import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const FIXTURE = new URL("../warehouse/fixtures/attachment_binaries/37470-cannonsville.docx", import.meta.url);
const NOTICE = "20240515016";
// Lines written for the reader's test document. The City's document has none of them.
const TEST_DOCUMENT_ONLY = ["Stand summary by unit", "White Ash / Red Oak", "Sealed bids must be received by the date stated"];

test("the attachment text on a notice page is the City's document, never the reader's test document", () => {
  for (const path of ["site/data/attachment_metadata_lookup.json", "worker/src/data/attachment_metadata_lookup.json"]) {
    const text = read(path);
    for (const line of TEST_DOCUMENT_ONLY) assert.ok(!text.includes(line), `${path} serves "${line}"`);
    const [attachment] = JSON.parse(text).notices[NOTICE];
    assert.notEqual(attachment.bytes, statSync(FIXTURE).size, `${path} describes the test document`);
  }
});
