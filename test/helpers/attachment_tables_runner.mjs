/** Recover PDF tables from text-layer lines via the repository's kept table extractor. */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

import { MAX_EXTRACT_BYTES } from "../../warehouse/lib/attachment_tables.mjs";
import { pdfPageExtractorPython } from "../../warehouse/lib/seqra_document_extraction.mjs";

const TABLE_EXTRACTOR = resolve(import.meta.dirname, "../../warehouse/lib/attachment_tables_extract.py");

export function runExtractor(lines) {
  const result = spawnSync(pdfPageExtractorPython(), [TABLE_EXTRACTOR, "--kind", "pdf-lines"], {
    input: lines.join("\n"),
    encoding: "utf8",
    maxBuffer: MAX_EXTRACT_BYTES + 64_000,
  });
  if (result.status !== 0) {
    const err = result.stderr || result.error?.message || "extractor failed";
    return { status: "extract_failed", reason: err.slice(0, 200), tables: [] };
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    return { status: "extract_failed", reason: "extractor_bad_json", tables: [] };
  }
}
