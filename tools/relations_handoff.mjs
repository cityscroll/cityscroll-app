/**
 * Public relation evidence: cited observations a later comparison can replay.
 *
 * Passages stay at their locators. The export carries digests, publication
 * clocks, and source identity. It does not carry a private criterion or a
 * later outcome.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { boilerplateNormalizedResponseText } from "../warehouse/lib/community_board_budget_register.mjs";
import {
  COMPARISON_FAMILIES,
  PINNED_TRUCK_PRICED,
  TRUCK_OPENING_ID,
  approveSpanReference,
} from "./research_handoff.mjs";

export const EVIDENCE_SCHEMA = "cityscroll.relation_evidence_observation.v1";
export const EXPORT_SCHEMA = "cityscroll.relation_evidence_export.v1";
export const REPLAY_SCHEMA = "cityscroll.relation_evidence_replay.v1";
export const CONTRACT_REL = "contracts/relation_evidence.v1.json";

const HEARING_REL = "site/data/community_board_hearing_context.json";
const BATCH_REL = "test/fixtures/bid_tabulations/class_batch.json";
const INTENT_REL = "warehouse/fixtures/procurement-intent-radar/candidate_review.v0.json";

const FAMILY_SET = new Set(COMPARISON_FAMILIES);

function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function readJson(root, relativePath) {
  try {
    const text = readFileSync(join(root, relativePath), "utf8");
    return { ok: true, text, value: JSON.parse(text), bytes: Buffer.byteLength(text) };
  } catch (error) {
    if (error && error.code === "ENOENT") return { ok: false, reason: "absent_input" };
    return { ok: false, reason: "unreadable_input" };
  }
}

function pointerGet(value, pointer) {
  if (pointer === "" || pointer === "/") return value;
  const parts = String(pointer).split("/").slice(1).map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current = value;
  for (const part of parts) {
    if (current == null) return undefined;
    const index = Array.isArray(current) ? Number(part) : part;
    current = current[index];
  }
  return current;
}

function findTrackingPassage(node, trackingCode) {
  if (Array.isArray(node)) {
    for (const entry of node) {
      const found = findTrackingPassage(entry, trackingCode);
      if (found) return found;
    }
    return null;
  }
  if (!isPlainObject(node)) return null;
  if (node.tracking_code === trackingCode && typeof node.passage === "string") return node.passage;
  for (const value of Object.values(node)) {
    const found = findTrackingPassage(value, trackingCode);
    if (found) return found;
  }
  return null;
}

function loadContract(root) {
  const file = readJson(root, CONTRACT_REL);
  if (!file.ok) return file;
  return { ok: true, ...file, contract: file.value };
}

function quoteSpan(contract, quote, role) {
  const index = contract.approvedQuotes.findIndex((row) => row.id === quote.id);
  const text = quote.text;
  return {
    digest: sha256Hex(text),
    locator: { path: CONTRACT_REL, pointer: `/approvedQuotes/${index}/text` },
    role,
    availability: { version: contract.version, status: "retained" },
    text,
  };
}

function fileSpan(root, relativePath, pointer, role, version) {
  const file = readJson(root, relativePath);
  if (!file.ok) return { ok: false, reason: file.reason };
  const text = pointerGet(file.value, pointer);
  if (typeof text !== "string" || text.length === 0) return { ok: false, reason: "missing_locator" };
  return {
    ok: true,
    bytes: file.bytes,
    digestOfFile: sha256Hex(file.text),
    span: {
      digest: sha256Hex(text),
      locator: { path: relativePath, pointer },
      role,
      availability: { version, status: "retained" },
      text,
    },
  };
}

function clocks(publications, dates) {
  return publications.map((publication, index) => ({
    publication,
    date: dates[index],
  }));
}

function observation(partial) {
  return {
    schema: EVIDENCE_SCHEMA,
    origin: "published",
    priced_entries: null,
    substantive_change: null,
    wrapper_only: null,
    ...partial,
  };
}

function boardObservations(root, contract) {
  const hearing = readJson(root, HEARING_REL);
  if (!hearing.ok) return { ok: false, reason: hearing.reason };
  const byCode = {
    "214202702C": findTrackingPassage(hearing.value, "214202702C"),
    "214202710C": findTrackingPassage(hearing.value, "214202710C"),
    "214202711E": findTrackingPassage(hearing.value, "214202711E"),
    "214202727E": findTrackingPassage(hearing.value, "214202727E"),
  };
  for (const [code, passage] of Object.entries(byCode)) {
    if (!passage) return { ok: false, reason: "missing_locator", tracking_code: code };
  }
  const quotes = Object.fromEntries(contract.approvedQuotes.map((row) => [row.id, row]));
  const cortelyou = quotes["cb14-cortelyou-answer"];
  const earlier = quotes["cb14-bus-stop-earlier"];
  const later = quotes["cb14-bus-stop-later"];
  const wrapEarlier = quotes["cb14-wrapper-earlier"];
  const wrapLater = quotes["cb14-wrapper-later"];
  const sameMeaning = boilerplateNormalizedResponseText(wrapEarlier.text) === boilerplateNormalizedResponseText(wrapLater.text);
  const busMeaning = boilerplateNormalizedResponseText(earlier.text) !== boilerplateNormalizedResponseText(later.text);
  const rows = [
    observation({
      family: "board_answers",
      id: "brooklyn-cb-14:214202702C",
      tracking_codes: ["214202702C"],
      source_identity: {
        publisher: "Brooklyn Community Board 14",
        agency: "Brooklyn Public Library",
        board_id: "brooklyn-cb-14",
      },
      publication_clocks: clocks(["20260512", "20260630"], ["2026-05-12", "2026-06-30"]),
      spans: [
        passageSpan(byCode["214202702C"], "214202702C", contract.version),
        quoteSpan(contract, cortelyou, "answer"),
        quoteSpan(contract, cortelyou, "answer"),
      ],
      coverage: { version: contract.version, status: "retained", family: "board_answers" },
      substantive_change: false,
      wrapper_only: false,
      availability: { version: contract.version, as_of: contract.asOf },
    }),
    observation({
      family: "board_answers",
      id: "brooklyn-cb-14:214202710C",
      tracking_codes: ["214202710C"],
      source_identity: {
        publisher: "Brooklyn Community Board 14",
        agency: "Department of Transportation",
        board_id: "brooklyn-cb-14",
      },
      publication_clocks: clocks(["20260512", "20260630"], ["2026-05-12", "2026-06-30"]),
      spans: [
        passageSpan(byCode["214202710C"], "214202710C", contract.version),
        quoteSpan(contract, earlier, "answer"),
        quoteSpan(contract, later, "answer"),
      ],
      coverage: { version: contract.version, status: "retained", family: "board_answers" },
      substantive_change: busMeaning,
      wrapper_only: false,
      availability: { version: contract.version, as_of: contract.asOf },
    }),
    observation({
      family: "board_answers",
      id: "brooklyn-cb-14:214202727E",
      tracking_codes: ["214202727E"],
      source_identity: {
        publisher: "Brooklyn Community Board 14",
        agency: "Department of Youth & Community Development",
        board_id: "brooklyn-cb-14",
      },
      publication_clocks: clocks(["20260512", "20260630"], ["2026-05-12", "2026-06-30"]),
      spans: [
        passageSpan(byCode["214202727E"], "214202727E", contract.version),
        quoteSpan(contract, wrapEarlier, "answer"),
        quoteSpan(contract, wrapLater, "wrapper"),
      ],
      coverage: { version: contract.version, status: "retained", family: "board_answers" },
      substantive_change: false,
      wrapper_only: sameMeaning,
      availability: { version: contract.version, as_of: contract.asOf },
    }),
  ];
  return { ok: true, rows, passage: byCode["214202711E"], bytes: hearing.bytes, digest: sha256Hex(hearing.text) };
}

function passageSpan(text, trackingCode, version) {
  return {
    digest: sha256Hex(text),
    locator: { path: HEARING_REL, pointer: `/tracking_code/${trackingCode}/passage` },
    role: "request",
    availability: { version, status: "retained" },
    text,
  };
}

function environmentalObservation(boards, contract) {
  if (!boards.passage) return { ok: false, reason: "missing_locator" };
  return {
    ok: true,
    row: observation({
      family: "environmental_exchanges",
      id: "brooklyn-cb-14:214202711E",
      tracking_codes: ["214202711E"],
      source_identity: {
        publisher: "Brooklyn Community Board 14",
        agency: "Department of Environmental Protection",
        board_id: "brooklyn-cb-14",
      },
      publication_clocks: clocks(["20260512", "20260630"], ["2026-05-12", "2026-06-30"]),
      spans: [passageSpan(boards.passage, "214202711E", contract.version)],
      coverage: { version: contract.version, status: "retained", family: "environmental_exchanges" },
      substantive_change: null,
      wrapper_only: false,
      availability: { version: contract.version, as_of: contract.asOf },
    }),
  };
}

function priorPurchases(contract) {
  return contract.priorPurchases.map((row, index) => observation({
    family: "prior_purchases",
    id: `prior:${row.request_id}`,
    tracking_codes: [row.request_id],
    source_identity: {
      publisher: "City Record",
      agency: row.agency,
      request_id: row.request_id,
      pin: row.pin,
      vendor: row.vendor,
    },
    publication_clocks: [{ publication: row.request_id, date: row.start_date }],
    spans: [{
      digest: sha256Hex(row.title),
      locator: { path: CONTRACT_REL, pointer: `/priorPurchases/${index}/title` },
      role: "title",
      availability: { version: contract.version, status: "retained" },
      text: row.title,
    }],
    coverage: { version: contract.version, status: "retained", family: "prior_purchases" },
    substantive_change: null,
    wrapper_only: false,
    availability: { version: contract.version, as_of: contract.asOf },
  }));
}

function classEvidence(root, contract) {
  const batch = readJson(root, BATCH_REL);
  if (!batch.ok) return batch;
  const openings = Array.isArray(batch.value?.openings) ? batch.value.openings : [];
  const opening = openings.find((row) => row?.opening_id === TRUCK_OPENING_ID) || null;
  if (!opening) return { ok: false, reason: "absent_truck_opening" };
  const classes = opening.independent_tally?.classes || [];
  const priced = [];
  for (const entry of classes) {
    const rows = Array.isArray(entry?.rows) ? entry.rows : [];
    const count = rows.filter((row) => row?.kind === "priced").length;
    priced.push({ class_id: String(entry.class_id), count });
  }
  return {
    ok: true,
    bytes: batch.bytes,
    digest: sha256Hex(batch.text),
    priced,
    row: observation({
      family: "class_evidence",
      id: `opening:${TRUCK_OPENING_ID}`,
      tracking_codes: [TRUCK_OPENING_ID],
      source_identity: { publisher: "bid tabulation", opening_id: TRUCK_OPENING_ID },
      publication_clocks: [{ publication: TRUCK_OPENING_ID, date: null }],
      spans: [{
        digest: sha256Hex(batch.text),
        locator: { path: BATCH_REL, pointer: "/" },
        role: "tally",
        availability: { version: contract.version, status: "retained" },
      }],
      coverage: { version: contract.version, status: "retained", family: "class_evidence" },
      substantive_change: null,
      wrapper_only: false,
      priced_entries: priced,
      availability: { version: contract.version, as_of: contract.asOf },
    }),
  };
}

function datedIntent(root, contract) {
  const spec = contract.datedIntent;
  const located = fileSpan(root, spec.path, spec.pointer, "intent", contract.version);
  if (!located.ok) return located;
  if (spec.path !== INTENT_REL) return { ok: false, reason: "unapproved_field" };
  return {
    ok: true,
    bytes: located.bytes,
    digest: located.digestOfFile,
    row: observation({
      family: "dated_intent",
      id: spec.id,
      tracking_codes: [spec.source_record_id],
      source_identity: {
        publisher: "council testimony",
        document_id: spec.source_record_id,
      },
      publication_clocks: [{ publication: spec.id, date: spec.observed_at }],
      spans: [located.span],
      coverage: { version: contract.version, status: "retained", family: "dated_intent" },
      substantive_change: null,
      wrapper_only: false,
      availability: { version: contract.version, as_of: contract.asOf },
    }),
  };
}

function stripText(span) {
  const approved = approveSpanReference(span);
  if (!approved.ok) return approved;
  return { ok: true, span: approved.span };
}

export function buildRelationEvidence(root) {
  const loaded = loadContract(root);
  if (!loaded.ok) return { ok: false, reason: loaded.reason, observations: [] };
  const contract = loaded.contract;
  const boards = boardObservations(root, contract);
  if (!boards.ok) return { ok: false, reason: boards.reason, observations: [] };
  const environmental = environmentalObservation(boards, contract);
  if (!environmental.ok) return { ok: false, reason: environmental.reason, observations: [] };
  const classes = classEvidence(root, contract);
  if (!classes.ok) return { ok: false, reason: classes.reason, observations: [] };
  const intent = datedIntent(root, contract);
  if (!intent.ok) return { ok: false, reason: intent.reason, observations: [] };
  const observations = [
    ...boards.rows,
    environmental.row,
    ...priorPurchases(contract),
    classes.row,
    intent.row,
  ];
  return {
    ok: true,
    contract,
    observations,
    priced: classes.priced,
    inputs: [
      { path: CONTRACT_REL, sha256: sha256Hex(loaded.text), bytes: loaded.bytes },
      { path: HEARING_REL, sha256: boards.digest, bytes: boards.bytes },
      { path: BATCH_REL, sha256: classes.digest, bytes: classes.bytes },
      { path: INTENT_REL, sha256: intent.digest, bytes: intent.bytes },
    ],
  };
}

function forbiddenKey(value, forbidden, path) {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = forbiddenKey(value[index], forbidden, `${path}/${index}`);
      if (found) return found;
    }
    return null;
  }
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (forbidden.has(key)) return { key, path: `${path}/${key}` };
    const found = forbiddenKey(value[key], forbidden, `${path}/${key}`);
    if (found) return found;
  }
  return null;
}

function dayAfter(asOf, date) {
  return typeof date === "string" && date > asOf;
}

/**
 * Admit one observation. Synthetic rows, future outcomes, wrapper-only
 * changes offered as new answers, missing locators, and private fields fail.
 */
export function admitRelationObservation(input, contract) {
  if (input == null) return { ok: false, reason: "absent_input", reasons: ["absent_input"] };
  if (!isPlainObject(input) || !isPlainObject(contract)) {
    return { ok: false, reason: "unreadable_input", reasons: ["unreadable_input"] };
  }
  const reasons = [];
  let field = null;
  const forbidden = new Set(contract.forbiddenFields || []);
  const hidden = forbiddenKey(input, forbidden, "");
  if (hidden) {
    reasons.push("private_criterion");
    field = hidden.key;
  }
  if (input.origin === "synthetic") reasons.push("synthetic_control");
  if (!FAMILY_SET.has(input.family)) {
    reasons.push("unapproved_field");
    field = field || "family";
  }
  const allowed = new Set(contract.observationFields || []);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key) && !forbidden.has(key)) {
      reasons.push("unapproved_field");
      field = field || key;
    }
  }
  const spans = Array.isArray(input.spans) ? input.spans : null;
  if (!spans || spans.length === 0) reasons.push("missing_locator");
  else {
    for (const span of spans) {
      const approved = approveSpanReference(span);
      if (!approved.ok) reasons.push(approved.reason);
    }
  }
  const asOf = contract.asOf;
  if (input.family === "dated_intent") {
    for (const clock of input.publication_clocks || []) {
      if (dayAfter(asOf, clock?.date)) reasons.push("future_outcome");
    }
  }
  if (input.wrapper_only === true && input.substantive_change === true) reasons.push("wrapper_only_change");
  if (reasons.length) return { ok: false, reason: reasons[0], reasons, field, id: input.id || null };
  return { ok: true, reason: null, reasons: [], id: input.id };
}

export function validateRelationEvidence(vector, contract) {
  const observations = vector?.observations;
  if (!Array.isArray(observations)) return { ok: false, reason: "absent_input", rejected: [] };
  const rejected = [];
  for (const row of observations) {
    const admitted = admitRelationObservation(row, contract);
    if (!admitted.ok) {
      for (const reason of admitted.reasons) rejected.push({ id: row?.id || null, reason, field: admitted.field || null });
    }
  }
  const families = new Set(observations.map((row) => row?.family));
  for (const family of COMPARISON_FAMILIES) {
    if (!families.has(family)) rejected.push({ id: null, reason: "missing_coverage", field: family });
  }
  return { ok: rejected.length === 0, reason: rejected.length ? "rejected" : null, rejected };
}

/** Offline adapter payload. Locators stay inside this repository. */
export function exportRelationEvidence(built) {
  const observations = (built.observations || []).map((row) => {
    const spans = [];
    for (const span of row.spans || []) {
      const stripped = stripText(span);
      if (!stripped.ok) return null;
      spans.push(stripped.span);
    }
    return { ...row, spans };
  });
  if (observations.some((row) => row == null)) return { ok: false, reason: "missing_locator", export: null };
  return {
    ok: true,
    export: {
      schema: EXPORT_SCHEMA,
      contract: CONTRACT_REL,
      contractVersion: built.contract?.version || null,
      asOf: built.contract?.asOf || null,
      observations,
      coverage: COMPARISON_FAMILIES.map((family) => ({
        family,
        version: built.contract?.version || null,
        included: observations.filter((row) => row.family === family).length,
      })),
    },
  };
}

export function recoverSpanText(root, span) {
  const approved = approveSpanReference(span);
  if (!approved.ok) return approved;
  const file = readJson(root, span.locator.path);
  if (!file.ok) return { ok: false, reason: file.reason, text: null };
  let text;
  if (span.locator.pointer.startsWith("/tracking_code/")) {
    const code = span.locator.pointer.split("/")[2];
    text = findTrackingPassage(file.value, code);
  } else if (span.locator.pointer === "/") {
    text = file.text;
  } else {
    text = pointerGet(file.value, span.locator.pointer);
  }
  if (typeof text !== "string") return { ok: false, reason: "missing_locator", text: null };
  const digest = sha256Hex(text);
  if (digest !== span.digest) return { ok: false, reason: "digest_mismatch", text: null };
  return { ok: true, reason: null, text, digest };
}

export function replayRelationHandoff(root, options = {}) {
  const started = performance.now();
  const built = buildRelationEvidence(root);
  const differences = [];
  if (!built.ok) {
    differences.push({ check: "build", reason: built.reason });
  }
  const contract = built.contract || loadContract(root).contract || {};
  let observations = built.observations || [];
  if (options.broken) {
    observations = observations.concat([{
      schema: EVIDENCE_SCHEMA,
      family: "dated_intent",
      id: "broken-future-outcome",
      origin: "synthetic",
      tracking_codes: ["broken"],
      source_identity: { publisher: "fixture" },
      publication_clocks: [{ publication: "future", date: "2027-02-17" }],
      spans: [{ digest: "0".repeat(64), locator: { path: CONTRACT_REL, pointer: "/version" } }],
      coverage: { version: "v1", status: "retained", family: "dated_intent" },
      substantive_change: true,
      wrapper_only: true,
      priced_entries: null,
      availability: { version: "v1", as_of: "2026-09-07" },
      private_criterion: "hidden",
    }]);
  }
  const vector = { observations };
  const validated = built.contract ? validateRelationEvidence(vector, options.broken ? contract : built.contract) : { ok: false, rejected: [] };
  if (!options.broken && !validated.ok) {
    for (const row of validated.rejected) differences.push({ check: "admit", ...row });
  }
  if (options.broken && validated.ok) differences.push({ check: "broken_case", reason: "admitted" });
  if (options.broken && validated.ok === false) {
    const reasons = new Set(validated.rejected.map((row) => row.reason));
    for (const reason of ["synthetic_control", "private_criterion", "future_outcome", "wrapper_only_change"]) {
      if (!reasons.has(reason)) differences.push({ check: "broken_missing", reason });
    }
  }

  if (built.ok && !options.broken) {
    const codes = observations.filter((row) => row.family === "board_answers").map((row) => row.tracking_codes[0]);
    if (codes.join(",") !== "214202702C,214202710C,214202727E") {
      differences.push({ check: "tracking_codes", actual: codes });
    }
    const cortelyou = observations.find((row) => row.id === "brooklyn-cb-14:214202702C");
    const bus = observations.find((row) => row.id === "brooklyn-cb-14:214202710C");
    if (!cortelyou || cortelyou.substantive_change !== false || cortelyou.publication_clocks.map((row) => row.date).join(",") !== "2026-05-12,2026-06-30") {
      differences.push({ check: "cortelyou" });
    }
    if (!bus || bus.substantive_change !== true) differences.push({ check: "bus_stop" });
    const answerDigests = (bus?.spans || []).filter((span) => span.role === "answer").map((span) => span.digest);
    if (answerDigests.length !== 2 || answerDigests[0] === answerDigests[1]) {
      differences.push({ check: "bus_stop_spans" });
    }
    const purchases = observations.filter((row) => row.family === "prior_purchases");
    if (purchases.length !== 2) differences.push({ check: "prior_purchases", actual: purchases.length });
    const titles = purchases.map((row) => row.spans[0]?.digest);
    if (titles[0] && titles[0] === titles[1]) differences.push({ check: "hpd_retitle" });
    const priced = built.priced || [];
    const first = priced.find((row) => row.class_id === "1")?.count;
    const second = priced.find((row) => row.class_id === "2")?.count;
    if (first !== PINNED_TRUCK_PRICED[1] || second !== PINNED_TRUCK_PRICED[2]) {
      differences.push({ check: "priced_entries", expected: PINNED_TRUCK_PRICED, actual: { 1: first, 2: second } });
    }
    const exported = exportRelationEvidence(built);
    if (!exported.ok) differences.push({ check: "export", reason: exported.reason });
    else {
      for (const row of exported.export.observations) {
        for (const span of row.spans) {
          if (Object.hasOwn(span, "text")) differences.push({ check: "export_copied_text", id: row.id });
          const recovered = recoverSpanText(root, span);
          if (!recovered.ok) differences.push({ check: "recover", id: row.id, reason: recovered.reason, pointer: span.locator.pointer });
        }
      }
    }
  }

  const elapsedMs = Math.round((performance.now() - started) * 1000) / 1000;
  const intact = differences.length === 0 && built.ok === true;
  const ok = options.broken ? false : intact;
  return {
    schema: REPLAY_SCHEMA,
    ok,
    verdict: options.broken ? "fail" : intact ? "pass" : "fail",
    reason: options.broken ? "broken_handoff" : intact ? null : "handoff_difference",
    command: options.command || "node --test test/relations-handoff.test.mjs",
    rowsCompared: observations.length,
    differences,
    rejected: validated.rejected || [],
    elapsedMs,
    inputs: built.inputs || [],
    coverage: COMPARISON_FAMILIES,
    priced: built.priced || [],
  };
}

function repoRootFromHere() {
  return join(import.meta.dirname, "..");
}

function main() {
  const root = process.env.RELATIONS_HANDOFF_ROOT || repoRootFromHere();
  const broken = process.argv.includes("--broken");
  const result = replayRelationHandoff(root, {
    broken,
    command: broken ? "node tools/relations_handoff.mjs --broken" : "node tools/relations_handoff.mjs",
  });
  process.stdout.write(`${JSON.stringify({
    schema: result.schema,
    ok: result.ok,
    verdict: result.verdict,
    reason: result.reason,
    rowsCompared: result.rowsCompared,
    differences: result.differences,
    rejected: result.rejected,
    elapsedMs: result.elapsedMs,
    inputs: result.inputs,
    priced: result.priced,
    coverage: result.coverage,
  })}\n`);
  process.exit(result.ok ? 0 : 1);
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) main();
