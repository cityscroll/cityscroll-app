#!/usr/bin/env node
/**
 * Check both halves of a relation release offline and print a JSON verdict.
 *
 *   node tools/build_relations_reads.mjs --release FILE --projection FILE [--out DIR]
 *
 * The two files go through the same admission the reads use. If they are
 * admitted, every relation is read back in both directions, on the day it
 * became known and on the day before. The exit code is 0 for a pass and 1 for
 * a refusal or a difference. With --out the verdict is also written there as
 * relations_reads_verdict.json. Nothing is fetched and nothing else is written.
 *
 * A pass says the release is complete and reads back as declared. It says
 * nothing about whether a source is right.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import {
  RELATION_FAMILIES,
  countRelations,
  emptyRelationReadState,
  readRelationProjection,
  refreshRelationReads,
} from "../site/relations_reads.mjs";
import { RESEARCH_READ_LIMITS } from "../site/research_reads.mjs";

export const VERDICT_SCHEMA = "cityscroll.relation_reads_verdict.v1";
const VERDICT_FILE = "relations_reads_verdict.json";

const dayBefore = (day) => new Date(Date.parse(day) - 86_400_000).toISOString().slice(0, 10);
const listLength = (value) => (Array.isArray(value) ? value.length : 0);

/** Every page of one cut, following the cursor. The reader bounds an entity to 200 rows. */
function readPages(state, query) {
  const pages = [readRelationProjection(state, query)];
  const mostPages = RESEARCH_READ_LIMITS.maxRowsPerEntity / query.limit;
  while (pages.at(-1).read.next_cursor && pages.length < mostPages) {
    pages.push(readRelationProjection(state, { ...query, cursor: pages.at(-1).read.next_cursor }));
  }
  return pages;
}

const rowIds = (pages) => new Set(pages.flatMap((page) => page.read.rows).map((row) => row.row_id));
const evidenceFor = (pages, token) => pages.map((page) => page.evidence.records[token]).find(Boolean);

/** Read one release row back on the day it became known, and on the day before. */
function readBack(state, row, knowledgeFrom) {
  const query = {
    family: row.family, direction: row.direction, entity_id: row.entity_id,
    effective_on: row.effective_from, limit: RESEARCH_READ_LIMITS.maxPageSize,
  };
  const known = readPages(state, { ...query, known_on: row.known_from });
  const shown = rowIds(known).has(row.row_id);
  const record = evidenceFor(known, row.value);
  const earlierDay = dayBefore(row.known_from);
  const earlier = earlierDay < knowledgeFrom ? [] : readPages(state, { ...query, known_on: earlierDay });
  const early = rowIds(earlier).has(row.row_id);
  return {
    reads: known.length + earlier.length,
    shown: shown ? { value: row.value, root_id: row.root_id } : null,
    citations: record?.citations.length ?? 0,
    differences: [
      shown ? null : { row_id: row.row_id, check: "shown_when_known" },
      shown && record?.row_ids.includes(row.row_id) !== true ? { row_id: row.row_id, check: "evidence_attached" } : null,
      early ? { row_id: row.row_id, check: "hidden_before_known" } : null,
    ].filter(Boolean),
  };
}

const total = (values) => values.reduce((sum, value) => sum + value, 0);

/** The verdict for two parsed halves. The same input always gives the same verdict. */
export function buildRelationReadsVerdict(release, projection) {
  const { state, receipt } = refreshRelationReads(emptyRelationReadState(), { release, projection });
  const admitted = receipt.status === "activated";
  const rows = admitted ? release.rows.filter((row) => RELATION_FAMILIES.includes(row.family)) : [];
  const results = rows.map((row) => readBack(state, row, release.vintage.knowledge_from));
  const differences = results.flatMap((result) => result.differences);
  const reason = receipt.reason ?? (differences.length ? "read_back_difference" : null);
  return {
    schema: VERDICT_SCHEMA,
    ok: reason === null,
    verdict: reason === null ? "pass" : "refused",
    reason,
    detail: receipt.detail,
    release_id: receipt.candidate_release_id,
    counts: {
      release_rows: listLength(release?.rows),
      evidence: listLength(projection?.evidence),
      relation_rows_read_back: rows.length,
      reads: total(results.map((result) => result.reads)),
      citations_read_back: total(results.map((result) => result.citations)),
      ...countRelations([{ rows: results.map((result) => result.shown).filter(Boolean) }]),
    },
    differences,
  };
}

function readInput(name, path) {
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch {
    return { input: { name, sha256: null, bytes: null }, reason: `${name}_file_unreadable` };
  }
  const input = { name, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
  try {
    return { input, value: JSON.parse(bytes.toString("utf8")) };
  } catch {
    return { input, reason: `${name}_file_not_json` };
  }
}

function main() {
  const { values } = parseArgs({
    options: { release: { type: "string" }, projection: { type: "string" }, out: { type: "string" } },
  });
  if (!values.release || !values.projection) {
    throw new Error("Usage: node tools/build_relations_reads.mjs --release FILE --projection FILE [--out DIR]");
  }
  const release = readInput("release", values.release);
  const projection = readInput("projection", values.projection);
  const verdict = buildRelationReadsVerdict(release.value, projection.value);
  const unreadable = release.reason ?? projection.reason;
  if (unreadable) Object.assign(verdict, { ok: false, verdict: "refused", reason: unreadable });
  const text = `${JSON.stringify({ ...verdict, inputs: [release.input, projection.input] }, null, 2)}\n`;
  if (values.out) {
    mkdirSync(values.out, { recursive: true });
    writeFileSync(join(values.out, VERDICT_FILE), text);
  }
  process.stdout.write(text);
  process.exitCode = verdict.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
