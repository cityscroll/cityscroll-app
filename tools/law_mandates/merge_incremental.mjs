#!/usr/bin/env node
/**
 * Add the laws extracted by an incremental run to a retained mandate payload.
 *
 * A full backfill re-extracts every enacted law. When only newly enacted laws
 * need extraction, the retained payload stays the record of everything already
 * extracted and an incremental payload carries just the new laws. This merge is
 * append-only: a law whose matter id is already in the base payload is left
 * exactly as it is (and reported, never overwritten), and a mandate or quote
 * receipt already in the base is never duplicated. The merged payload takes the
 * increment's generation time, because that is when the newest extraction ran;
 * the date is never chosen by the merge.
 *
 *   node tools/law_mandates/merge_incremental.mjs \
 *     --base tools/law_mandates/output/our.json \
 *     --increment <incremental output dir>/our.json \
 *     --out tools/law_mandates/output/our.json
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SCHEMA = "cityscroll-mandates-backfill-v1";

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function validInstant(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function receiptCount(receipt, key, fallback) {
  const value = Number(receipt?.[key]);
  return Number.isFinite(value) ? value : fallback;
}

/**
 * @param {object} base Retained payload; its laws, mandates, receipts and notes are kept as they are.
 * @param {object} increment Payload of newly extracted laws.
 * @returns {{payload: object, added_matter_ids: string[], skipped_existing_matter_ids: string[], added_mandate_count: number}}
 */
export function mergeMandatePayloads(base, increment) {
  if (!base || !Array.isArray(base.laws) || !Array.isArray(base.mandates)) {
    throw new Error("merge_base_payload_invalid: laws and mandates arrays are required");
  }
  if (!increment || !Array.isArray(increment.laws) || !Array.isArray(increment.mandates)) {
    throw new Error("merge_increment_payload_invalid: laws and mandates arrays are required");
  }
  if (!validInstant(increment.generated_at)) {
    throw new Error("merge_increment_generated_at_missing: the new extraction must carry its own time");
  }
  if (!validInstant(base.generated_at)) {
    throw new Error("merge_base_generated_at_missing: the retained payload must carry its own time");
  }
  if (increment.schema_version && base.schema_version && increment.schema_version !== base.schema_version) {
    throw new Error(`merge_schema_mismatch: ${base.schema_version} vs ${increment.schema_version}`);
  }

  const haveMatters = new Set(base.laws.map((law) => String(law.matter_id)));
  const haveMandates = new Set(base.mandates.map((row) => String(row.mandate_id)));
  const haveReceipts = new Set(asArray(base.quote_receipts).map((row) => String(row.mandate_id)));

  const addedLaws = [];
  const addedMatterIds = [];
  const skippedExisting = [];
  for (const law of increment.laws) {
    const matterId = String(law.matter_id);
    if (haveMatters.has(matterId)) {
      skippedExisting.push(matterId);
      continue;
    }
    haveMatters.add(matterId);
    addedMatterIds.push(matterId);
    addedLaws.push(law);
  }

  const added = new Set(addedMatterIds);
  const addedMandates = [];
  for (const row of increment.mandates) {
    if (!added.has(String(row.matter_id))) continue;
    const id = String(row.mandate_id);
    if (haveMandates.has(id)) continue;
    haveMandates.add(id);
    addedMandates.push(row);
  }
  const addedReceipts = [];
  for (const row of asArray(increment.quote_receipts)) {
    if (!added.has(String(row.matter_id))) continue;
    const id = String(row.mandate_id);
    if (haveReceipts.has(id)) continue;
    haveReceipts.add(id);
    addedReceipts.push(row);
  }

  const baseReceipt = base.receipt || {};
  const receipt = {
    ...baseReceipt,
    law_count: receiptCount(baseReceipt, "law_count", base.laws.length) + addedLaws.length,
    mandate_count: receiptCount(baseReceipt, "mandate_count", base.mandates.length) + addedMandates.length,
    verified_count: receiptCount(baseReceipt, "verified_count", 0) + addedMandates.filter((row) => row.quote_verified).length,
    candidate_count: receiptCount(baseReceipt, "candidate_count", 0) + addedMandates.filter((row) => row.status === "candidate").length,
    quote_receipt_count: receiptCount(baseReceipt, "quote_receipt_count", asArray(base.quote_receipts).length) + addedReceipts.length,
  };

  const extractions = [...asArray(base.incremental_extractions)];
  if (addedLaws.length) {
    extractions.push({
      generated_at: increment.generated_at,
      model: increment.model || null,
      prompt_version: increment.prompt_version || null,
      law_count: addedLaws.length,
      mandate_count: addedMandates.length,
    });
  }

  const payload = {
    ...base,
    schema_version: base.schema_version || increment.schema_version || SCHEMA,
    // An increment that adds nothing leaves the retained payload, and its time, as they were.
    generated_at: addedLaws.length ? increment.generated_at : base.generated_at,
    laws: [...base.laws, ...addedLaws],
    mandates: [...base.mandates, ...addedMandates],
    quote_receipts: [...asArray(base.quote_receipts), ...addedReceipts],
    receipt,
    ...(extractions.length ? { incremental_extractions: extractions } : {}),
  };
  if (addedLaws.length && Date.parse(increment.generated_at) < Date.parse(base.generated_at)) {
    throw new Error("merge_increment_older_than_base: the new extraction cannot predate the retained payload");
  }

  return {
    payload,
    added_matter_ids: addedMatterIds,
    skipped_existing_matter_ids: skippedExisting,
    added_mandate_count: addedMandates.length,
  };
}

function parseArgs(argv) {
  const args = {};
  for (let index = 2; index < argv.length; index += 1) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!["--base", "--increment", "--out"].includes(key) || !value || value.startsWith("--")) {
      throw new Error(`usage: merge_incremental.mjs --base <our.json> --increment <our.json> --out <our.json> (got ${key})`);
    }
    args[key.slice(2)] = resolve(value);
    index += 1;
  }
  if (!args.base || !args.increment || !args.out) throw new Error("usage: merge_incremental.mjs --base --increment --out are all required");
  return args;
}

function main() {
  const args = parseArgs(process.argv);
  const base = JSON.parse(readFileSync(args.base, "utf8"));
  const increment = JSON.parse(readFileSync(args.increment, "utf8"));
  const merged = mergeMandatePayloads(base, increment);
  const temp = `${args.out}.tmp-${process.pid}`;
  writeFileSync(temp, `${JSON.stringify(merged.payload, null, 2)}\n`, "utf8");
  renameSync(temp, args.out);
  console.log(
    `merged laws=${merged.added_matter_ids.length} mandates=${merged.added_mandate_count} `
    + `already_present=${merged.skipped_existing_matter_ids.length} generated_at=${merged.payload.generated_at}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
