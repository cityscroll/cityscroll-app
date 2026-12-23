import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";

import { readDocument } from "../warehouse/lib/document_reader.mjs";
import { DOCUMENT_READER_CONTRACT } from "../warehouse/lib/document_reader_contract.mjs";
import { activeDocumentReader, resolveDocumentReader } from "../warehouse/lib/document_reader_provider.mjs";
import { textDocx } from "./helpers/office_files.mjs";

const VARIABLE = "CITYSCROLL_DOCUMENT_READER";
const READER = pathToFileURL(path.join(import.meta.dirname, "../warehouse/lib/document_reader.mjs")).href;
const BYTES = Buffer.from("plain words");
const SHA = createHash("sha256").update(BYTES).digest("hex");

const dir = mkdtempSync(path.join(os.tmpdir(), "document-reader-provider-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Source of a reader that reports every file as unsupported and keeps the requests it was given. */
const stub = ({
  contract = DOCUMENT_READER_CONTRACT, identity = '{ name: "stub-reader", version: "2.1" }', change = "",
  status = 'export const readerStatus = async () => ({ text_layer: "stub-text 7", ocr: null });',
} = {}) => `
import { createHash } from "node:crypto";
export const DOCUMENT_READER_CONTRACT = ${JSON.stringify(contract)};
export const readerIdentity = ${identity};
${status}
export const requests = [];
export async function readDocument(request) {
  requests.push(request);
  const reading = {
    schema: "cityscroll.document_reading.v1",
    sha256: createHash("sha256").update(request.bytes).digest("hex"),
    bytes: request.bytes.length,
    kind: "unknown", status: "unsupported", reason: "stub_reads_nothing",
    page_count: 0, pages: [], sheets: [],
    ocr_applied_pages: [], ocr_pending_pages: [], ocr_given_up_pages: [], ocr_label_skipped: false,
    counts: { pages_text_layer: 0, pages_ocr: 0, pages_without_text: 0, pages_ocr_pending: 0, pages_ocr_failed: 0, sheets: 0 },
    reader: { text_layer: null, ocr: null },
    layout_ends_with_form_feed: false,
    cache: { text_layer: "off", ocr_pages_reused: 0, ocr_pages_run: 0, files_discarded: 0 },
  };
  ${change}
  return reading;
}
`;

let written = 0;
function moduleFile(source) {
  written += 1;
  const file = path.join(dir, `reader-${written}.mjs`);
  writeFileSync(file, source);
  return file;
}

async function withReader(value, run) {
  const before = process.env[VARIABLE];
  process.env[VARIABLE] = value;
  try {
    return await run();
  } finally {
    if (before === undefined) delete process.env[VARIABLE];
    else process.env[VARIABLE] = before;
  }
}

test("with the variable unset or empty there is no external reader", async () => {
  for (const env of [{}, { [VARIABLE]: "" }]) {
    assert.equal(await resolveDocumentReader({ env }), null);
    const active = await activeDocumentReader({ env });
    assert.equal(active.source, "built-in");
    assert.ok(active.name && active.version);
  }
});

test("a valid module is imported once and named as the active reader", async () => {
  const env = { [VARIABLE]: moduleFile(`globalThis.readerImports = (globalThis.readerImports ?? 0) + 1;\n${stub()}`) };
  const [first, second] = await Promise.all([resolveDocumentReader({ env }), resolveDocumentReader({ env })]);
  assert.equal(first, second);
  assert.equal(globalThis.readerImports, 1);
  assert.deepEqual(await activeDocumentReader({ env }), { name: "stub-reader", version: "2.1", source: "external" });
});

test("a variable that names no usable reader is an error that says so, never the built-in reader", async () => {
  const cases = [
    ["./reader.mjs", /absolute path/],
    [path.join(dir, "missing.mjs"), /no file/],
    [dir, /no file/],
    [moduleFile(stub({ contract: "cityscroll.document_reader.v9" })), /DOCUMENT_READER_CONTRACT.*v9/],
    [moduleFile(stub({ identity: "undefined" })), /readerIdentity/],
    [moduleFile(stub({ status: "" })), /readerStatus must be a function/],
    [moduleFile("export const nothing = 1;"), /readDocument/],
    [moduleFile("export const broken = ;"), /could not be imported/],
    [moduleFile('import "./not-there.mjs";'), /could not be imported/],
  ];
  for (const [value, expected] of cases) {
    const says = (error) => error.message.includes(VARIABLE) && error.message.includes(value) && expected.test(error.message);
    await assert.rejects(resolveDocumentReader({ env: { [VARIABLE]: value } }), says, value);
    await assert.rejects(activeDocumentReader({ env: { [VARIABLE]: value } }), says, value);
    await withReader(value, () => assert.rejects(readDocument({ bytes: BYTES }), says, value));
  }
});

test("an external reader is given the seven contract arguments and its reading comes back frozen", async () => {
  const file = moduleFile(stub());
  await withReader(file, async () => {
    const { requests } = await resolveDocumentReader();
    const shouldContinue = () => true;
    const reading = await readDocument({
      bytes: new Uint8Array(BYTES), sha256: SHA.toUpperCase(), fileName: "a.txt", mediaType: "text/plain", label: "Notes", cacheDir: dir,
      ocr: { mode: "flagged", maxNewPages: 3, shouldContinue, skipLowSignalLabels: true }, unknownArgument: 1,
    });
    assert.equal(reading.reason, "stub_reads_nothing");
    assert.ok(Object.isFrozen(reading) && Object.isFrozen(reading.counts) && Object.isFrozen(reading.pages));
    assert.deepEqual(requests, [{
      bytes: BYTES, sha256: SHA, fileName: "a.txt", mediaType: "text/plain", label: "Notes", cacheDir: dir,
      ocr: { mode: "flagged", maxNewPages: 3, shouldContinue, skipLowSignalLabels: true },
    }]);
    await readDocument({ bytes: BYTES, ocr: null });
    assert.deepEqual(requests[1], { bytes: BYTES, sha256: SHA, fileName: null, mediaType: null, label: null, cacheDir: null, ocr: { mode: "off" } });
  });
});

test("arguments are checked before an external reader sees them", async () => {
  await withReader(moduleFile(stub()), async () => {
    const { requests } = await resolveDocumentReader();
    await assert.rejects(readDocument({ bytes: "text" }), /Uint8Array/);
    await assert.rejects(readDocument({ bytes: BYTES, sha256: "0".repeat(64) }), /sha256 does not match/);
    await assert.rejects(readDocument({ bytes: BYTES, ocr: { mode: "all" } }), /unknown ocr\.mode/);
    assert.equal(requests.length, 0);
  });
});

test("a reading that breaks the contract is thrown away with its problems and the reader's name", async () => {
  await withReader(moduleFile(stub({ change: 'reading.sha256 = "0".repeat(64); reading.page_count = 4;' })), () => (
    assert.rejects(readDocument({ bytes: BYTES }), (error) => (
      /stub-reader 2\.1/.test(error.message) && /sha256 /.test(error.message) && /page_count /.test(error.message)
    ))
  ));
  await withReader(moduleFile(stub({ change: "return undefined;" })), () => (
    assert.rejects(readDocument({ bytes: BYTES }), /stub-reader 2\.1.*reading must be an object/s)
  ));
  await withReader(moduleFile(stub({ change: 'throw new Error("engine stopped");' })), () => (
    assert.rejects(readDocument({ bytes: BYTES }), /engine stopped/)
  ));
});

test("any test injection argument keeps the built-in reader", async () => {
  await withReader(moduleFile(stub()), async () => {
    const { requests } = await resolveDocumentReader();
    const unused = () => { throw new Error("should not run"); };
    for (const injected of [
      { extractPdfImpl: unused }, { ocrPageImpl: unused }, { extractXlsxImpl: unused }, { pdfLibraryVersion: "library 1.0" },
    ]) {
      assert.equal((await readDocument({ bytes: BYTES, ...injected })).reason, "unknown_signature");
    }
    const word = await readDocument({ bytes: textDocx(["Body"]), extractDocxImpl: () => ({ status: "ok", text: "Injected." }) });
    assert.equal(word.pages[0].text, "Injected.");
    assert.equal(requests.length, 0);
    await readDocument({ bytes: BYTES, extractPdfImpl: undefined });
    assert.equal(requests.length, 1);
  });
});

test("a process names its external reader once on stderr, and says nothing for the built-in one", () => {
  const script = `import { readDocument } from ${JSON.stringify(READER)};
    for (let i = 0; i < 3; i += 1) console.log((await readDocument({ bytes: Buffer.from("plain words") })).reason);`;
  const run = (value) => {
    const env = { ...process.env };
    delete env[VARIABLE];
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8", env: value ? { ...env, [VARIABLE]: value } : env,
    });
    assert.equal(result.status, 0, result.stderr);
    return [result.stdout, result.stderr];
  };
  assert.deepEqual(run(moduleFile(stub())), ["stub_reads_nothing\n".repeat(3), "document reader: stub-reader 2.1\n"]);
  assert.deepEqual(run(null), ["unknown_signature\n".repeat(3), ""]);
});

test("the status of the reader in use names its engines, and a status that breaks the contract is an error", async () => {
  const { documentReaderStatus } = await import("../warehouse/lib/document_reader.mjs");
  await withReader(moduleFile(stub()), async () => {
    assert.deepEqual(await documentReaderStatus(), {
      name: "stub-reader", version: "2.1", source: "external", text_layer: "stub-text 7", ocr: null,
    });
  });
  const broken = moduleFile(stub({ status: 'export const readerStatus = async () => ({ text_layer: "", ocr: 3 });' }));
  await withReader(broken, async () => {
    await assert.rejects(documentReaderStatus(), /stub-reader 2\.1 broke the contract: .*text_layer.*ocr/);
  });
  await withReader("", async () => {
    const builtIn = await documentReaderStatus({
      builtInStatus: () => ({ text_layer: "library 1.2", ocr: null }),
    });
    assert.deepEqual(builtIn, { name: "built-in", version: "1", source: "built-in", text_layer: "library 1.2", ocr: null });
  });
});
