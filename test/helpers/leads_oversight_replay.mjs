// Pinned replay: the oversight answers before and after leads are served, and
// every figure the lead file and the oversight read model both publish.
//
//   node --require ./tools/test_network.cjs test/helpers/leads_oversight_replay.mjs
//
// The inputs are committed files, each frozen by size and SHA-256 in
// test/fixtures/leads/oversight-replay-receipt.json. Nothing is fetched.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  PROCUREMENT_OVERSIGHT_INDICATORS,
  PROCUREMENT_OVERSIGHT_LIMITS,
  executeProcurementOversight,
  procurementOversightProvider,
} from "../../capabilities/procurement_oversight.mjs";

const root = new URL("../../", import.meta.url);
export const RECEIPT_PATH = "test/fixtures/leads/oversight-replay-receipt.json";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function readPinned({ path, bytes, sha256: digest }) {
  const input = readFileSync(new URL(path, root));
  assert.equal(input.length, bytes, `Pinned input size differs: ${path}`);
  assert.equal(sha256(input), digest, `Pinned input digest differs: ${path}`);
  return JSON.parse(input);
}

/** Whether the committed files are still the ones the receipt froze. A later refresh of either file moves on from them. */
export function pinnedInputsHeld(receipt) {
  return Object.values(receipt.inputs).every(({ path, bytes, sha256: digest }) => {
    const input = readFileSync(new URL(path, root));
    return input.length === bytes && sha256(input) === digest;
  });
}

/** Read `a.b[key=value].c` under `value`. A selector that matches no row, or more than one, reads nothing. */
export function readField(value, path) {
  let current = value;
  for (const [, name, selector] of path.matchAll(/([^.[\]]+)|\[([^\]]+)\]/gu)) {
    if (current === null || current === undefined) return undefined;
    if (name !== undefined) current = current[name];
    else if (/^\d+$/u.test(selector)) current = current[Number(selector)];
    else {
      const [field, wanted] = selector.split("=");
      const rows = Array.isArray(current) ? current.filter((row) => String(row?.[field]) === wanted) : [];
      current = rows.length === 1 ? rows[0] : undefined;
    }
  }
  return current;
}

/** The oversight questions a caller can ask without an agency: every page of headlines and each indicator in full. */
const HEADLINE_PAGES = Math.ceil(PROCUREMENT_OVERSIGHT_INDICATORS.length / PROCUREMENT_OVERSIGHT_LIMITS.maximumIndicators);
export const OVERSIGHT_QUESTIONS = Object.freeze([
  ...Array.from({ length: HEADLINE_PAGES }, (_, page) => (page ? { offset: page * PROCUREMENT_OVERSIGHT_LIMITS.maximumIndicators } : {})),
  ...PROCUREMENT_OVERSIGHT_INDICATORS.map((indicator) => ({ indicator })),
]);

/** The SHA-256 of each oversight answer over the committed read model alone. */
export async function oversightAnswerDigests(model) {
  const provider = procurementOversightProvider(async () => model);
  const digests = {};
  for (const question of OVERSIGHT_QUESTIONS) {
    digests[JSON.stringify(question)] = sha256(JSON.stringify(await executeProcurementOversight(provider, question)));
  }
  return digests;
}

/** Every figure both files publish, compared. */
export function compareFigures(leads, oversight, figures) {
  const differences = [];
  const examples = [];
  for (const { lead, lead_field: leadField, indicator, oversight_field: oversightField } of figures) {
    const ours = readField(leads.leads[lead], leadField);
    const theirs = readField(oversight.indicators[indicator]?.detail, oversightField);
    if (typeof ours !== "number" || ours !== theirs) differences.push({ lead, lead_field: leadField, lead_value: ours ?? null, indicator, oversight_field: oversightField, oversight_value: theirs ?? null });
    else if (examples.length < 3 && !examples.some((example) => example.lead === lead)) examples.push({ lead, lead_field: leadField, indicator, oversight_field: oversightField, value: ours });
  }
  return { differences, examples };
}

export async function replay(receipt = JSON.parse(readFileSync(new URL(RECEIPT_PATH, root)))) {
  const start = performance.now();
  const leads = readPinned(receipt.inputs.leads);
  const oversight = readPinned(receipt.inputs.oversight);
  const { figures } = readPinned(receipt.inputs.figures);

  const after = await oversightAnswerDigests(oversight);
  const answerDifferences = Object.entries(receipt.oversight_answers_before).filter(([question, digest]) => after[question] !== digest)
    .map(([question, digest]) => ({ question, before: digest, after: after[question] ?? null }));
  const { differences: figureDifferences, examples } = compareFigures(leads, oversight, figures);
  const continued = Object.values(leads.leads).filter((lead) => lead.oversight_indicator);
  const uncompared = continued.filter((lead) => !figures.some((figure) => figure.lead === lead.slug && figure.indicator === lead.oversight_indicator)).map(({ slug }) => slug);
  const differences = [...answerDifferences, ...figureDifferences, ...uncompared.map((lead) => ({ lead, what: "continues an oversight indicator and compares no figure with it" }))];
  return {
    items_compared: {
      oversight_answers: Object.keys(receipt.oversight_answers_before).length,
      figures: figures.length,
      leads: new Set(figures.map(({ lead }) => lead)).size,
      indicators: new Set(figures.map(({ indicator }) => indicator)).size,
      leads_that_continue_an_indicator: continued.length,
    },
    differences,
    examples,
    oversight_answers_after: after,
    elapsed_ms: Number((performance.now() - start).toFixed(1)),
    verdict: differences.length ? "fail" : "pass",
  };
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], "file://").href) {
  const { oversight_answers_after: _after, ...result } = await replay();
  console.log(JSON.stringify(result, null, 2));
  assert.deepEqual(result.differences, []);
}
