/**
 * WH-04: batch entity-resolution over warehouse rows.
 *
 * Reuses CityScroll `entity_resolution/` (vendorStem, token_v0 candidates,
 * conventional matcher) and the pure exact-stem auto-link builder from
 * `worker/src/lib/entity_link.mjs`. Does not reinvent matchers in SQL.
 *
 * Pipeline (link-not-merge):
 *   1. Shape warehouse OCP (and optional second-table) rows as observations
 *   2. Exact vendor-stem auto_link → canonical vendor entities
 *   3. Agency alias normalize → canonical agency entities
 *   4. token_v0 candidates + scorePair for same/unresolved pair receipts
 *   5. Emit entity_link / canonical_entity / resolution_run records for parquet
 *
 * DuckDB SQL then joins once keys exist (see sql/examples/er_entity_links_verify.sql).
 */

import {
  buildExactStemAutoCase,
  canonicalVendorIdForStem,
  DECISION,
  EXACT_STEM_AUTO_CONFIDENCE,
} from "../../worker/src/lib/entity_link.mjs";
import {
  CANDIDATE_GENERATION_VERSION,
  generateCandidates,
  MATCHERS_VERSION,
  scorePair,
  vendorStem,
  VENDOR_STEM_METHOD,
  VENDOR_STEM_VERSION,
  canonicalAgency,
  agencyCanonicalId,
  FEATURES_VERSION,
  POLICIES_VERSION,
  conventionalV2Scorer,
  normalizeErEngine,
} from "../../entity_resolution/index.mjs";
import { sharedBlockKeys } from "../../entity_resolution/eval/blockers/token_v0.mjs";
import {
  buildLinkSupersessions,
  annotateLinkSupersession,
  buildResolutionRunProvenance,
} from "../../entity_resolution/provenance.mjs";

export const ER_BATCH_VERSION = "wh04_er_batch_v1";
export const OCP_SOURCE_SYSTEM = "ocp-recent-contract-awards";
export const DOING_BUSINESS_SOURCE_SYSTEM = "doing-business-entities";
export const AGENCY_METHOD = "agency_canonical_v1";
export const AGENCY_MATCHER_VERSION = "1";
export const PAIR_METHOD = "conventional_pair_v1";
export const ER_PROVENANCE_POLICY_VERSION = POLICIES_VERSION;
export const MAX_LIVE_OCP_ROWS = 200;
export const OCP_BULK_PROOF_RELATIVE =
  "warehouse/receipts/proof/ocp-recent-contract-awards_bulk_latest.json";
export const IDENTITY_EVIDENCE_MATCHES = Object.freeze([
  "exact_stem",
  "agency_canonical",
  "pair_same",
]);
export const ER_BATCH_STAGE_FILES = Object.freeze([
  "entity_link.jsonl",
  "canonical_entity.jsonl",
  "resolution_run.jsonl",
  "pair_receipt.jsonl",
  "entity_link_supersession.jsonl",
  "metrics.json",
]);

/**
 * Deterministic warehouse slice used by WH-04 replay.
 * Newest award first, then request_id, so a pinned snapshot + limit is resumable.
 */
export function sqlWarehouseOcpSlice(table, limit) {
  const n = Math.max(1, Math.floor(Number(limit)));
  const cols = [
    "request_id",
    "start_date",
    "agency_name",
    "type_of_notice_description",
    "pin",
    "contract_amount",
    "vendor_name",
    "short_title",
  ].join(", ");
  return (
    `SELECT ${cols} FROM ${table} ` +
    `WHERE vendor_name IS NOT NULL AND CAST(vendor_name AS VARCHAR) <> '' ` +
    `ORDER BY start_date DESC NULLS LAST, CAST(request_id AS VARCHAR) DESC ` +
    `LIMIT ${n}`
  );
}

/**
 * Pin an ER batch to a WH-02 OCP receipt (bulk or bounded fetch).
 * @param {object} receipt
 * @param {string} sourceReceiptPath repo-relative receipt path
 */
export function pinnedOcpSnapshotFromReceipt(receipt, sourceReceiptPath) {
  const raw = receipt && typeof receipt === "object" ? receipt.raw || {} : {};
  const hash = String(raw.sha256 || "").trim().toLowerCase();
  const rows = Number(raw.row_count);
  if (!/^[0-9a-f]{64}$/.test(hash) || !Number.isInteger(rows) || rows < 1) {
    throw new Error(
      "OCP snapshot receipt lacks a valid raw source checksum and row count"
    );
  }
  const parquetRows = Number((receipt.parquet || {}).row_count);
  if (Number.isInteger(parquetRows) && parquetRows !== rows) {
    throw new Error(
      `OCP raw/Parquet row-count mismatch: ${rows} vs ${parquetRows}`
    );
  }
  return {
    source_snapshot_hash: hash,
    source_row_count: rows,
    snapshot_date: receipt.snapshot_date || null,
    source_receipt: sourceReceiptPath || null,
    socrata_dataset_id: receipt.socrata_dataset_id || null,
    source_contract_id: receipt.source_contract_id || OCP_SOURCE_SYSTEM,
    mode: raw.mode || null,
  };
}

export function batchReportFromMetrics(metrics, runtimeMs) {
  const m = metrics && typeof metrics === "object" ? metrics : {};
  return {
    candidates: Number(m.pair_candidates) || 0,
    accepted: Number(m.pair_same) || 0,
    unresolved: Number(m.pair_unresolved) || 0,
    rejected: Number(m.pair_different) || 0,
    runtime_ms: runtimeMs,
  };
}

export function promotionDecision({
  limit,
  liveCap = MAX_LIVE_OCP_ROWS,
  precisionReviewBeyondCap = false,
} = {}) {
  const cap = Number(liveCap);
  const requested = Number(limit);
  if (requested > cap && precisionReviewBeyondCap) {
    return {
      allowed: true,
      live_ocp_cap: cap,
      reason:
        "A measured precision review beyond the 200-row proof authorized this expansion.",
    };
  }
  return {
    allowed: false,
    live_ocp_cap: cap,
    reason:
      "The 200-row reviewed slice is not a full-corpus precision measurement. Wider replay stays blocked until a separate precision review covers that expansion.",
  };
}

export function publicationGate() {
  return {
    identity_decisions: ["auto_link"],
    unresolved_published_as_identity: false,
    rejected_published_as_identity: false,
    accepted_same_requires_evidence: true,
  };
}

function linkEvidence(link) {
  if (link && link.evidence && typeof link.evidence === "object") return link.evidence;
  if (link && link.evidence_json) {
    try {
      return JSON.parse(link.evidence_json);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Fail-closed identity publication: unresolved/different pairs never become
 * canonical identity, and every accepted auto_link keeps evidence.
 */
export function identityPublicationFindings(batch = {}) {
  const findings = [];
  const links = Array.isArray(batch.entity_links) ? batch.entity_links : [];
  const pairs = Array.isArray(batch.pair_receipts) ? batch.pair_receipts : [];
  const sameKeys = new Set();
  for (const pair of pairs) {
    if (pair.decision === "same") {
      sameKeys.add(`${pair.left_source_record_id}|${pair.right_source_record_id}`);
    }
  }
  for (const link of links) {
    if (link.decision !== DECISION.AUTO_LINK) {
      findings.push(
        `non-identity decision published as a link: ${link.decision || "(missing)"}`
      );
      continue;
    }
    const evidence = linkEvidence(link);
    if (!evidence || !evidence.match) {
      findings.push(
        `accepted link ${link.id || link.source_record_id} is missing evidence`
      );
      continue;
    }
    if (!IDENTITY_EVIDENCE_MATCHES.includes(evidence.match)) {
      findings.push(
        `accepted link ${link.id || link.source_record_id} uses unpublished evidence match ${evidence.match}`
      );
    }
    if (evidence.match === "pair_same") {
      const key = `${evidence.left_source_record_id}|${evidence.right_source_record_id}`;
      const reversed = `${evidence.right_source_record_id}|${evidence.left_source_record_id}`;
      if (!sameKeys.has(key) && !sameKeys.has(reversed)) {
        findings.push(
          "a pair_same identity link is not backed by an accepted same pair"
        );
      }
    }
  }
  return findings;
}

export function buildErBatchCheckpoint({
  snapshot,
  limit,
  metrics,
  query,
  created_at,
} = {}) {
  return {
    schema_version: 1,
    phase: "WH-04",
    er_batch_version: ER_BATCH_VERSION,
    resumable: true,
    source_snapshot_hash: snapshot?.source_snapshot_hash || null,
    snapshot_date: snapshot?.snapshot_date || null,
    limit,
    query: query || null,
    metrics: {
      pair_candidates: metrics?.pair_candidates ?? null,
      pair_same: metrics?.pair_same ?? null,
      pair_unresolved: metrics?.pair_unresolved ?? null,
      pair_different: metrics?.pair_different ?? null,
    },
    stage_files: [...ER_BATCH_STAGE_FILES],
    created_at: created_at || null,
  };
}

export function erBatchCheckpointFindings(
  checkpoint,
  { snapshot, limit, missingFiles = [] } = {}
) {
  if (!checkpoint || typeof checkpoint !== "object") {
    return ["checkpoint missing"];
  }
  const errors = [];
  if (checkpoint.er_batch_version !== ER_BATCH_VERSION) {
    errors.push("checkpoint ER version changed");
  }
  if (
    checkpoint.source_snapshot_hash !== snapshot?.source_snapshot_hash
  ) {
    errors.push("checkpoint source snapshot hash changed");
  }
  if (Number(checkpoint.limit) !== Number(limit)) {
    errors.push("checkpoint limit changed");
  }
  for (const file of missingFiles) {
    errors.push(`checkpoint stage file missing: ${file}`);
  }
  return errors;
}

/** FNV-1a 32-bit opaque id (same shape as entity_link.mjs). */
export function opaqueId(prefix, parts) {
  const raw = parts.map((p) => String(p ?? "")).join("|");
  let h = 0x811c9dc5;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const hex = (h >>> 0).toString(16).padStart(8, "0");
  return `${prefix}_${hex}_${raw.length.toString(16)}`;
}

/**
 * Stable source_record id for a warehouse row (publisher grain, not a merge).
 * @param {string} sourceSystem
 * @param {string|number|null|undefined} nativeKey
 */
export function sourceRecordId(sourceSystem, nativeKey) {
  const sys = String(sourceSystem || "").trim();
  const key = String(nativeKey ?? "").trim();
  if (!sys || !key) return "";
  return `${sys}:${key}`;
}

/**
 * Shape an OCP awards warehouse/SODA row into an ER observation.
 * @param {object} row
 * @param {{ sourceSystem?: string }} [opts]
 */
export function observationFromOcpRow(row, opts = {}) {
  if (!row || typeof row !== "object") return null;
  const sourceSystem = opts.sourceSystem || OCP_SOURCE_SYSTEM;
  const requestId =
    row.request_id != null && String(row.request_id).trim()
      ? String(row.request_id).trim()
      : null;
  const pin =
    row.pin != null && String(row.pin).trim() ? String(row.pin).trim() : null;
  const nativeKey = requestId || (pin ? `pin:${pin}` : null);
  if (!nativeKey) return null;

  const vendorName =
    row.vendor_name != null ? String(row.vendor_name).replace(/\s+/g, " ").trim() : "";
  const agencyName =
    row.agency_name != null ? String(row.agency_name).replace(/\s+/g, " ").trim() : "";

  return {
    source_record_id: sourceRecordId(sourceSystem, nativeKey),
    source_system: sourceSystem,
    native_key: nativeKey,
    request_id: requestId,
    pin,
    vendor_name: vendorName,
    agency_name: agencyName,
    display_name: vendorName,
    entity_type: "vendor",
    contract_amount:
      row.contract_amount != null && row.contract_amount !== ""
        ? String(row.contract_amount)
        : null,
    start_date: row.start_date != null ? String(row.start_date) : null,
  };
}

/**
 * Shape a Doing Business Search Entities row (organization_name grain).
 * @param {object} row
 * @param {{ sourceSystem?: string, index?: number }} [opts]
 */
export function observationFromDoingBusinessRow(row, opts = {}) {
  if (!row || typeof row !== "object") return null;
  const sourceSystem = opts.sourceSystem || DOING_BUSINESS_SOURCE_SYSTEM;
  const org =
    row.organization_name != null
      ? String(row.organization_name).replace(/\s+/g, " ").trim()
      : "";
  if (!org) return null;
  // Dataset has no stable public id column — use stem + ordinal for batch grain.
  const stem = vendorStem(org);
  const nativeKey = stem
    ? `stem:${stem}:${opts.index ?? 0}`
    : `name:${org.slice(0, 64)}:${opts.index ?? 0}`;
  return {
    source_record_id: sourceRecordId(sourceSystem, nativeKey),
    source_system: sourceSystem,
    native_key: nativeKey,
    vendor_name: org,
    organization_name: org,
    display_name: org,
    entity_type: "vendor",
    ownership_structure_code:
      row.ownership_structure_code != null
        ? String(row.ownership_structure_code)
        : null,
  };
}

/**
 * Exact-stem vendor auto_link cases (reuses worker pure builder).
 * @param {Array<object>} observations
 */
export function buildVendorStemLinks(observations) {
  const list = Array.isArray(observations) ? observations : [];
  const links = [];
  for (const obs of list) {
    const c = buildExactStemAutoCase(obs);
    if (!c) continue;
    links.push({
      ...c,
      source_system: obs.source_system || OCP_SOURCE_SYSTEM,
      native_key: obs.native_key || null,
      pin: obs.pin || null,
      request_id: obs.request_id || null,
    });
  }
  return links;
}

/**
 * Agency alias auto_link cases via entity_resolution agency normalizer.
 * @param {Array<object>} observations
 */
export function buildAgencyLinks(observations) {
  const list = Array.isArray(observations) ? observations : [];
  const links = [];
  for (const obs of list) {
    const agencyName = obs.agency_name;
    if (!agencyName) continue;
    const sourceRecordId = String(obs.source_record_id || "").trim();
    if (!sourceRecordId) continue;
    const { canonical_id, canonical_name } = canonicalAgency(agencyName);
    if (!canonical_id) continue;
    const canonicalEntityId = `agency:id:${canonical_id}`;
    links.push({
      source_record_id: sourceRecordId,
      source_system: obs.source_system || OCP_SOURCE_SYSTEM,
      native_key: obs.native_key || null,
      canonical_entity_id: canonicalEntityId,
      decision: DECISION.AUTO_LINK,
      confidence: EXACT_STEM_AUTO_CONFIDENCE,
      method: AGENCY_METHOD,
      matcher_version: AGENCY_MATCHER_VERSION,
      entity_type: "agency",
      display_name: canonical_name || agencyName,
      stem: canonical_id,
      evidence: {
        match: "agency_canonical",
        input_agency_name: agencyName,
        canonical_id,
        canonical_name,
        method: AGENCY_METHOD,
        matcher_version: AGENCY_MATCHER_VERSION,
      },
    });
  }
  return links;
}

/** Exact scoring inputs used by the original JS pair oracle. */
function scoringInputs(left, right) {
  return {
    left: {
      display_name: left.display_name || left.vendor_name,
      vendor_name: left.vendor_name,
      entity_type: left.entity_type || "vendor",
      attrs: { pin: left.pin },
    },
    right: {
      display_name: right.display_name || right.vendor_name,
      vendor_name: right.vendor_name,
      entity_type: right.entity_type || "vendor",
      attrs: { pin: right.pin },
    },
  };
}

function pairReceiptFromScore({ left, right, shared_keys, blocker, score }) {
  return {
    left_source_record_id: left.source_record_id || null,
    right_source_record_id: right.source_record_id || null,
    left_vendor_name: left.vendor_name || left.display_name || null,
    right_vendor_name: right.vendor_name || right.display_name || null,
    left_stem: vendorStem(left.vendor_name || left.display_name),
    right_stem: vendorStem(right.vendor_name || right.display_name),
    shared_keys: shared_keys || [],
    blocker: blocker || "token_v0",
    decision: score.decision,
    confidence: score.confidence,
    method: score.method,
    matcher_version: score.matcher_version || MATCHERS_VERSION,
  };
}

/** Synchronous JS oracle retained for rollback and WASM score verification. */
function legacyScoreObservationPairs(observations, opts = {}) {
  const list = Array.isArray(observations) ? observations : [];
  const candidates = generateCandidates(list, {
    blocker: "token_v0",
    entityType: opts.entityType || "vendor",
  });
  const pairs = [];
  for (const cand of candidates) {
    const left = cand.left || {};
    const right = cand.right || {};
    const inputs = scoringInputs(left, right);
    const scored = scorePair(inputs.left, inputs.right);
    pairs.push(
      pairReceiptFromScore({
        left,
        right,
        shared_keys: cand.shared_keys,
        blocker: cand.blocker,
        score: scored,
      })
    );
  }
  return pairs;
}

/** Synchronous JS pair scorer (explicit rollback surface). */
export function scoreObservationPairsWithJs(observations, opts = {}) {
  return legacyScoreObservationPairs(observations, opts);
}

function wasmEligible(observations, entityType) {
  if (entityType !== "vendor") return false;
  for (const obs of observations) {
    const et = obs && typeof obs === "object" ? obs.entity_type : null;
    if (et != null && String(et) !== "" && String(et) !== "vendor") {
      return false;
    }
  }
  return true;
}

function resolveObservationAt(list, row, side) {
  const sideObject = row ? row[side] : null;
  const index = row ? row[`${side}_index`] : undefined;
  if (Number.isInteger(index) && index >= 0 && index < list.length) {
    const obs = list[index];
    if (sideObject != null && sideObject !== obs) {
      const expectedId = obs?.source_record_id || "";
      const gotId = sideObject?.source_record_id || "";
      if (!expectedId || gotId !== expectedId) {
        throw new Error(`wasm pair ${side} source id does not match index ${index}`);
      }
    }
    return index;
  }
  if (!sideObject || typeof sideObject !== "object") {
    throw new Error(`wasm pair is missing its ${side} record`);
  }
  const byRef = list.indexOf(sideObject);
  if (byRef >= 0) return byRef;
  const sourceId = sideObject.source_record_id;
  if (sourceId) {
    const byId = list.findIndex((obs) => obs?.source_record_id === sourceId);
    if (byId >= 0) return byId;
  }
  throw new Error(`wasm pair ${side} record is not part of the batch`);
}

/**
 * Cross-check every WASM pair against the synchronous JS scorer oracle.
 * Any shape, ordering, blocking-key or score discrepancy rejects the WASM
 * result so the caller falls back to the deterministic JS batch.
 */
function validateWasmPairs(rows, observations, entityType) {
  if (!Array.isArray(rows)) {
    throw new Error("wasm blocker returned a non-array result");
  }
  const validated = [];
  let oracleChecked = 0;
  let previousLeft = -1;
  let previousRight = -1;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row || typeof row !== "object") {
      throw new Error(`wasm pair ${i} is not an object`);
    }
    const leftIndex = resolveObservationAt(observations, row, "left");
    const rightIndex = resolveObservationAt(observations, row, "right");
    if (leftIndex >= rightIndex) {
      throw new Error(`wasm pair ${i} is not ordered left < right`);
    }
    if (
      leftIndex < previousLeft ||
      (leftIndex === previousLeft && rightIndex <= previousRight)
    ) {
      throw new Error(`wasm pair ${i} is out of deterministic order`);
    }
    previousLeft = leftIndex;
    previousRight = rightIndex;

    const left = observations[leftIndex];
    const right = observations[rightIndex];
    if (!Array.isArray(row.shared_keys)) {
      throw new Error(`wasm pair ${i} is missing blocked shared keys`);
    }
    const keys = row.shared_keys;
    for (let k = 0; k < keys.length; k++) {
      if (typeof keys[k] !== "string" || !keys[k]) {
        throw new Error(`wasm pair ${i} has an invalid shared key`);
      }
      if (k > 0 && keys[k - 1] >= keys[k]) {
        throw new Error(`wasm pair ${i} shared keys are not sorted and unique`);
      }
    }
    const expectedKeys = sharedBlockKeys(left, right, entityType);
    if (
      keys.length !== expectedKeys.length ||
      keys.some((key, idx) => key !== expectedKeys[idx])
    ) {
      throw new Error(`wasm pair ${i} shared keys differ from token_v0`);
    }

    const score = row.score;
    if (!score || typeof score !== "object") {
      throw new Error(`wasm pair ${i} is missing its score`);
    }
    if (!["same", "unresolved", "different"].includes(score.decision)) {
      throw new Error(`wasm pair ${i} score has an invalid decision`);
    }
    if (
      typeof score.confidence !== "number" ||
      !Number.isFinite(score.confidence) ||
      score.confidence < 0 ||
      score.confidence > 1
    ) {
      throw new Error(`wasm pair ${i} score has an invalid confidence`);
    }
    if (typeof score.method !== "string" || !score.method) {
      throw new Error(`wasm pair ${i} score has an invalid method`);
    }
    if (score.matcher_version !== MATCHERS_VERSION) {
      throw new Error(`wasm pair ${i} score has an unexpected matcher version`);
    }

    const decisionBearing =
      score.decision !== "unresolved" ||
      keys.some((key) => key.startsWith("stem:") || key.startsWith("pin:"));
    if (!decisionBearing) {
      if (!/_similarity_v0$/.test(score.method)) {
        throw new Error(`wasm pair ${i} unresolved score has an invalid method`);
      }
    } else {
      const inputs = scoringInputs(left, right);
      const expected = scorePair(inputs.left, inputs.right);
      if (
        expected.decision !== score.decision ||
        expected.confidence !== score.confidence ||
        expected.method !== score.method ||
        (expected.matcher_version || MATCHERS_VERSION) !==
          (score.matcher_version || MATCHERS_VERSION)
      ) {
        throw new Error(
          `wasm pair ${i} differs from the JS oracle: ` +
            `expected ${expected.decision}/${expected.confidence}/${expected.method}, ` +
            `got ${score.decision}/${score.confidence}/${score.method}`
        );
      }
      oracleChecked += 1;
    }

    validated.push(
      pairReceiptFromScore({
        left,
        right,
        shared_keys: keys,
        blocker: row.blocker || "token_v0",
        score,
      })
    );
  }
  return { pairs: validated, oracleChecked };
}

function emptyEngineReport(requested, adapter) {
  return {
    requested,
    used: "js",
    fallback: false,
    fallback_count: 0,
    fallback_stage: null,
    fallback_reason: null,
    pairs: 0,
    js_pairs: 0,
    wasm_pairs: 0,
    oracle_checked_pairs: 0,
    shadow_mismatches: 0,
    adapter_version: adapter?.version || null,
  };
}

/**
 * Score observation pairs through the injected Rust/WASM adapter when the
 * workload is an eligible vendor batch. Every returned WASM score is verified
 * against the synchronous JS oracle; any load, eligibility, shape or parity
 * problem deterministically falls back to the legacy JS batch.
 */
export function scoreObservationPairsWithEngine(observations, opts = {}) {
  const list = Array.isArray(observations) ? observations : [];
  const entityType = opts.entityType || "vendor";
  const onTelemetry =
    typeof opts.onTelemetry === "function" ? opts.onTelemetry : null;
  const adapter = opts.adapter || null;
  const requested =
    opts.engine != null
      ? normalizeErEngine(opts.engine, "js")
      : adapter
        ? "wasm"
        : "js";
  const report = emptyEngineReport(requested, adapter);

  const finishWithJs = ({
    fallback = false,
    stage = null,
    reason = null,
  } = {}) => {
    const pairs = legacyScoreObservationPairs(list, { entityType });
    report.used = "js";
    report.fallback = fallback;
    report.fallback_count = fallback ? 1 : 0;
    report.fallback_stage = stage;
    report.fallback_reason = reason;
    report.pairs = pairs.length;
    report.js_pairs = pairs.length;
    return { pairs, engine: { ...report } };
  };

  if (requested === "js") {
    return finishWithJs();
  }

  if (requested === "shadow") {
    const jsPairs = legacyScoreObservationPairs(list, { entityType });
    report.used = "js";
    report.pairs = jsPairs.length;
    report.js_pairs = jsPairs.length;
    if (adapter) {
      try {
        const rows = adapter.blockAndScore(list, { entityType });
        const checked = validateWasmPairs(rows, list, entityType);
        const wasmPairs = checked.pairs;
        report.oracle_checked_pairs = checked.oracleChecked;
        let mismatches = wasmPairs.length === jsPairs.length ? 0 : 1;
        if (mismatches === 0) {
          for (let i = 0; i < jsPairs.length; i++) {
            const a = jsPairs[i];
            const b = wasmPairs[i];
            if (
              a.left_source_record_id !== b.left_source_record_id ||
              a.right_source_record_id !== b.right_source_record_id ||
              a.decision !== b.decision ||
              a.confidence !== b.confidence ||
              a.method !== b.method ||
              a.matcher_version !== b.matcher_version
            ) {
              mismatches += 1;
            }
          }
        }
        report.shadow_mismatches = mismatches;
        onTelemetry?.({
          event: "er_shadow",
          engine: "shadow",
          match: mismatches === 0,
          js_pairs: jsPairs.length,
          wasm_pairs: wasmPairs.length,
          mismatches,
        });
      } catch (err) {
        onTelemetry?.({
          event: "er_shadow_error",
          engine: "shadow",
          error: err?.message || String(err),
        });
      }
    }
    return { pairs: jsPairs, engine: { ...report } };
  }

  // requested === "wasm"
  if (!adapter) {
    const reason = opts.engineLoadError
      ? `load: ${opts.engineLoadError}`
      : "adapter unavailable";
    onTelemetry?.({
      event: "er_wasm_fallback",
      engine: "wasm",
      stage: "load",
      error: reason,
    });
    return finishWithJs({ fallback: true, stage: "load", reason });
  }

  if (!wasmEligible(list, entityType)) {
    const reason = `unsupported entity type for WASM batch: ${entityType}`;
    onTelemetry?.({
      event: "er_wasm_fallback",
      engine: "wasm",
      stage: "eligibility",
      error: reason,
    });
    return finishWithJs({ fallback: true, stage: "eligibility", reason });
  }

  if (typeof adapter.blockAndScore !== "function") {
    const reason = "adapter does not expose blockAndScore";
    onTelemetry?.({
      event: "er_wasm_fallback",
      engine: "wasm",
      stage: "load",
      error: reason,
    });
    return finishWithJs({ fallback: true, stage: "load", reason });
  }

  try {
    const rows = adapter.blockAndScore(list, { entityType });
    const checked = validateWasmPairs(rows, list, entityType);
    const pairs = checked.pairs;
    report.used = "wasm";
    report.pairs = pairs.length;
    report.wasm_pairs = pairs.length;
    report.oracle_checked_pairs = checked.oracleChecked;
    onTelemetry?.({
      event: "er_wasm",
      engine: "wasm",
      records: list.length,
      pairs: pairs.length,
      oracle_checked_pairs: checked.oracleChecked,
      adapter_version: report.adapter_version,
    });
    return { pairs, engine: { ...report } };
  } catch (err) {
    const reason = err?.message || String(err);
    onTelemetry?.({
      event: "er_wasm_fallback",
      engine: "wasm",
      stage: "exec",
      error: reason,
    });
    return finishWithJs({ fallback: true, stage: "exec", reason });
  }
}

/**
 * Run token_v0 candidates + conventional scorePair over observations.
 * Emits pair receipts (not all become entity_link rows).
 * @param {Array<object>} observations
 * @param {{ entityType?: string, adapter?: object, engine?: string }} [opts]
 */
export function scoreObservationPairs(observations, opts = {}) {
  return scoreObservationPairsWithEngine(observations, opts).pairs;
}

/**
 * Collapse auto_link cases into unique canonical_entity rows.
 * @param {Array<object>} linkCases
 */
export function canonicalEntitiesFromLinks(linkCases) {
  const byId = new Map();
  for (const c of linkCases) {
    const id = c.canonical_entity_id;
    if (!id) continue;
    const prev = byId.get(id);
    const display = c.display_name || c.stem || id;
    if (!prev) {
      byId.set(id, {
        id,
        entity_type: c.entity_type || "vendor",
        display_name: display,
        attrs_json: JSON.stringify(
          c.entity_type === "agency"
            ? { canonical_id: c.stem }
            : { stem: c.stem }
        ),
      });
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Map pair "same" decisions onto entity_link rows that share a stem target
 * when both sides already have a stem (link-not-merge: both point at same
 * canonical; we do not invent a third merge id).
 * @param {Array<object>} pairs
 * @param {Map<string, object>} stemBySourceId
 */
export function pairSameToLinks(pairs, stemBySourceId) {
  const links = [];
  for (const p of pairs) {
    if (p.decision !== "same") continue;
    const leftStem = p.left_stem || stemBySourceId.get(p.left_source_record_id)?.stem;
    const rightStem =
      p.right_stem || stemBySourceId.get(p.right_source_record_id)?.stem;
    // Prefer agreeing stems; otherwise skip (ambiguous pair same without shared stem).
    const stem =
      leftStem && rightStem && leftStem === rightStem
        ? leftStem
        : leftStem && rightStem
          ? null
          : leftStem || rightStem;
    if (!stem) continue;
    const canonicalId = canonicalVendorIdForStem(stem);
    if (!canonicalId) continue;
    for (const sid of [p.left_source_record_id, p.right_source_record_id]) {
      if (!sid) continue;
      links.push({
        source_record_id: sid,
        source_system: String(sid).split(":")[0] || OCP_SOURCE_SYSTEM,
        native_key: null,
        canonical_entity_id: canonicalId,
        decision: DECISION.AUTO_LINK,
        confidence: p.confidence,
        method: PAIR_METHOD,
        matcher_version: p.matcher_version || MATCHERS_VERSION,
        entity_type: "vendor",
        display_name: stem,
        stem,
        evidence: {
          match: "pair_same",
          pair_method: p.method,
          left_source_record_id: p.left_source_record_id,
          right_source_record_id: p.right_source_record_id,
          shared_keys: p.shared_keys,
          stem,
        },
      });
    }
  }
  return links;
}

/**
 * Deduplicate link cases by (source_record_id, method, matcher_version, decision, canonical).
 * Prefer exact-stem / agency methods over pair method when colliding on same target.
 */
export function dedupeLinkCases(cases) {
  const methodRank = {
    [VENDOR_STEM_METHOD]: 3,
    [AGENCY_METHOD]: 3,
    [PAIR_METHOD]: 1,
  };
  const byKey = new Map();
  for (const c of cases) {
    const key = [
      c.source_record_id,
      c.method,
      c.matcher_version,
      c.decision,
      c.canonical_entity_id,
    ].join("|");
    if (!byKey.has(key)) byKey.set(key, c);
  }
  // Also collapse vendor targets: one vendor link per source preferred by rank.
  const vendorBest = new Map();
  const agencyAndOther = [];
  for (const c of byKey.values()) {
    if (c.entity_type === "vendor" && c.decision === DECISION.AUTO_LINK) {
      const k = c.source_record_id;
      const prev = vendorBest.get(k);
      const rank = methodRank[c.method] || 0;
      const prevRank = prev ? methodRank[prev.method] || 0 : -1;
      if (!prev || rank > prevRank) vendorBest.set(k, c);
    } else {
      agencyAndOther.push(c);
    }
  }
  return [...vendorBest.values(), ...agencyAndOther];
}

/**
 * Full batch: observations → links + entities + pair receipts + metrics.
 *
 * @param {object} input
 * @param {Array<object>} input.ocpRows - OCP award rows
 * @param {Array<object>} [input.doingBusinessRows] - optional second table
 * @param {number} [input.limit] - cap OCP rows (default no extra cap beyond array)
 * @param {string} [input.now] - ISO timestamp
 * @param {string} [input.scopeNote]
 * @param {Array<object>} [input.priorEntityLinks] - prior links for lineage
 */
export function runErBatch(input = {}) {
  const now = input.now || new Date().toISOString();
  const limit =
    input.limit != null && Number.isFinite(Number(input.limit))
      ? Math.max(0, Number(input.limit))
      : null;

  let ocpRows = Array.isArray(input.ocpRows) ? input.ocpRows : [];
  if (limit != null) ocpRows = ocpRows.slice(0, limit);

  const ocpObs = [];
  for (const row of ocpRows) {
    const obs = observationFromOcpRow(row);
    if (obs) ocpObs.push(obs);
  }

  const dbObs = [];
  const dbRows = Array.isArray(input.doingBusinessRows)
    ? input.doingBusinessRows
    : [];
  dbRows.forEach((row, index) => {
    const obs = observationFromDoingBusinessRow(row, { index });
    if (obs) dbObs.push(obs);
  });

  const vendorObs = [...ocpObs, ...dbObs];
  const vendorStemCases = buildVendorStemLinks(vendorObs);
  const agencyCases = buildAgencyLinks(ocpObs);
  const scoring = scoreObservationPairsWithEngine(vendorObs, {
    entityType: "vendor",
    adapter: input.adapter,
    engine: input.engine,
    engineLoadError: input.engineLoadError,
    onTelemetry: input.onTelemetry,
  });
  const pairs = scoring.pairs;

  const stemBySource = new Map();
  for (const c of vendorStemCases) {
    stemBySource.set(c.source_record_id, c);
  }
  const pairLinks = pairSameToLinks(pairs, stemBySource);

  const allCases = dedupeLinkCases([
    ...vendorStemCases,
    ...agencyCases,
    ...pairLinks,
  ]);

  const entities = canonicalEntitiesFromLinks(allCases);

  const runId = opaqueId("run", [
    ER_BATCH_VERSION,
    VENDOR_STEM_METHOD,
    VENDOR_STEM_VERSION,
    now,
    vendorObs.length,
    input.scopeNote || "",
  ]);

  const samePairs = pairs.filter((p) => p.decision === "same");
  const unresolvedPairs = pairs.filter((p) => p.decision === "unresolved");
  const differentPairs = pairs.filter((p) => p.decision === "different");

  const vendorLinks = allCases.filter((c) => c.entity_type === "vendor");
  const agencyLinks = allCases.filter((c) => c.entity_type === "agency");
  const uniqueVendorEntities = new Set(
    vendorLinks.map((c) => c.canonical_entity_id)
  ).size;
  const uniqueAgencyEntities = new Set(
    agencyLinks.map((c) => c.canonical_entity_id)
  ).size;

  // Cross-source stem overlaps (OCP ↔ Doing Business) when both present.
  const ocpStems = new Set(
    ocpObs.map((o) => vendorStem(o.vendor_name)).filter(Boolean)
  );
  const dbStems = new Set(
    dbObs.map((o) => vendorStem(o.vendor_name)).filter(Boolean)
  );
  let crossSourceStemHits = 0;
  if (dbStems.size) {
    for (const s of ocpStems) {
      if (dbStems.has(s)) crossSourceStemHits += 1;
    }
  }

  const metrics = {
    er_batch_version: ER_BATCH_VERSION,
    ocp_rows_in: ocpRows.length,
    ocp_observations: ocpObs.length,
    doing_business_observations: dbObs.length,
    vendor_observations: vendorObs.length,
    vendor_stem_links: vendorStemCases.length,
    agency_links: agencyCases.length,
    pair_candidates: pairs.length,
    pair_same: samePairs.length,
    pair_unresolved: unresolvedPairs.length,
    pair_different: differentPairs.length,
    candidates: pairs.length,
    accepted: samePairs.length,
    unresolved: unresolvedPairs.length,
    rejected: differentPairs.length,
    entity_link_rows: allCases.length,
    canonical_entities: entities.length,
    unique_vendor_entities: uniqueVendorEntities,
    unique_agency_entities: uniqueAgencyEntities,
    cross_source_stem_hits: crossSourceStemHits,
    blocker: CANDIDATE_GENERATION_VERSION,
    vendor_method: VENDOR_STEM_METHOD,
    vendor_matcher_version: VENDOR_STEM_VERSION,
    agency_method: AGENCY_METHOD,
    matchers_version: MATCHERS_VERSION,
    engine: scoring.engine.used,
    engine_requested: scoring.engine.requested,
    engine_used: scoring.engine.used,
    engine_fallback: scoring.engine.fallback,
    engine_fallback_count: scoring.engine.fallback_count,
    engine_fallback_stage: scoring.engine.fallback_stage,
    engine_fallback_reason: scoring.engine.fallback_reason,
    engine_pairs: scoring.engine.pairs,
    engine_js_pairs: scoring.engine.js_pairs,
    engine_wasm_pairs: scoring.engine.wasm_pairs,
    engine_oracle_checked_pairs: scoring.engine.oracle_checked_pairs,
    engine_shadow_mismatches: scoring.engine.shadow_mismatches,
    engine_adapter_version: scoring.engine.adapter_version,
  };

  const entityLinkRows = allCases.map((c) => {
    const linkId = opaqueId("link", [
      c.source_record_id,
      c.method,
      c.matcher_version,
      c.decision,
      c.canonical_entity_id,
    ]);
    return {
      id: linkId,
      source_record_id: c.source_record_id,
      source_system: c.source_system || null,
      native_key: c.native_key || null,
      canonical_entity_id: c.canonical_entity_id,
      decision: c.decision,
      confidence: c.confidence,
      method: c.method,
      matcher_version: c.matcher_version,
      entity_type: c.entity_type || null,
      evidence_json: JSON.stringify(c.evidence || {}),
      resolution_run_id: runId,
      review_status: null,
      created_at: now,
    };
  });

  const supersessions = buildLinkSupersessions(
    entityLinkRows,
    input.priorEntityLinks,
  );
  const annotatedEntityLinkRows = annotateLinkSupersession(entityLinkRows, supersessions);

  const canonicalRows = entities.map((e) => ({
    id: e.id,
    entity_type: e.entity_type,
    display_name: e.display_name,
    attrs_json: e.attrs_json,
    created_at: now,
    updated_at: now,
  }));

  const runRow = {
    id: runId,
    method: VENDOR_STEM_METHOD,
    matcher_version: VENDOR_STEM_VERSION,
    config_hash: opaqueId("cfg", [ER_BATCH_VERSION, limit ?? "all"]),
    entity_type: "vendor+agency",
    scope_note:
      input.scopeNote ||
      `WH-04 batch ER over ${OCP_SOURCE_SYSTEM}` +
        (dbObs.length ? ` + ${DOING_BUSINESS_SOURCE_SYSTEM}` : ""),
    started_at: now,
    finished_at: now,
    metrics_json: JSON.stringify(metrics),
    status: "completed",
  };

  const provenance = buildResolutionRunProvenance({
    model_artifact_hash:
      input.modelArtifactHash || input.model_artifact_hash || conventionalV2Scorer.artifact_hash,
    gold_version: input.goldVersion || input.gold_version,
    feature_version: input.featureVersion || input.feature_version || FEATURES_VERSION,
    blocking_version:
      input.blockingVersion || input.blocking_version || CANDIDATE_GENERATION_VERSION,
    policy_version: input.policyVersion || input.policy_version || POLICIES_VERSION,
    watermarks: input.watermarks,
  });
  Object.assign(runRow, {
    model_artifact_hash: provenance.model_artifact_hash,
    gold_version: provenance.gold_version,
    feature_version: provenance.feature_version,
    blocking_version: provenance.blocking_version,
    policy_version: provenance.policy_version,
    watermarks_json: JSON.stringify(provenance.watermarks),
    provenance_json: JSON.stringify(provenance),
  });

  const supersessionRows = supersessions.map((lineage, index) => ({
    id: opaqueId("sup", [
      lineage.superseding_link_id,
      lineage.superseded_link_id,
      lineage.reason,
      index,
    ]),
    ...lineage,
    resolution_run_id: runId,
    created_at: now,
  }));
  metrics.link_supersessions = supersessionRows.length;
  runRow.metrics_json = JSON.stringify(metrics);

  const pairRows = pairs.map((p, i) => ({
    id: opaqueId("pair", [
      p.left_source_record_id,
      p.right_source_record_id,
      p.method,
      i,
    ]),
    resolution_run_id: runId,
    left_source_record_id: p.left_source_record_id,
    right_source_record_id: p.right_source_record_id,
    left_vendor_name: p.left_vendor_name,
    right_vendor_name: p.right_vendor_name,
    left_stem: p.left_stem,
    right_stem: p.right_stem,
    shared_keys_json: JSON.stringify(p.shared_keys || []),
    decision: p.decision,
    confidence: p.confidence,
    method: p.method,
    matcher_version: p.matcher_version,
    created_at: now,
  }));

  const published = {
    resolution_run: runRow,
    entity_links: annotatedEntityLinkRows,
    canonical_entities: canonicalRows,
    pair_receipts: pairRows,
    entity_link_supersessions: supersessionRows,
    provenance,
    metrics,
    scoring_engine: scoring.engine,
    observations: vendorObs,
  };
  const publicationFindings = identityPublicationFindings(published);
  if (publicationFindings.length) {
    throw new Error(
      `WH-04 identity publication gate failed: ${publicationFindings.join("; ")}`
    );
  }
  return published;
}

/**
 * SQL join sketch: awards → vendor entity via entity_link (for docs/tests).
 */
export function sqlVerifyVendorResolution({
  awardsTable = "ocp_recent_contract_awards",
  linksTable = "er_entity_link",
  entitiesTable = "er_canonical_entity",
  limit = 20,
} = {}) {
  return `
SELECT
  a.request_id,
  a.vendor_name,
  l.canonical_entity_id,
  e.display_name AS entity_display_name,
  l.method,
  l.confidence,
  l.decision
FROM ${awardsTable} a
JOIN ${linksTable} l
  ON l.source_record_id = 'ocp-recent-contract-awards:' || CAST(a.request_id AS VARCHAR)
 AND l.entity_type = 'vendor'
 AND l.decision = 'auto_link'
LEFT JOIN ${entitiesTable} e
  ON e.id = l.canonical_entity_id
ORDER BY l.canonical_entity_id, a.request_id
LIMIT ${Number(limit) || 20}
`.trim();
}

export {
  vendorStem,
  canonicalVendorIdForStem,
  agencyCanonicalId,
  DECISION,
  EXACT_STEM_AUTO_CONFIDENCE,
  VENDOR_STEM_METHOD,
  VENDOR_STEM_VERSION,
  CANDIDATE_GENERATION_VERSION,
  MATCHERS_VERSION,
};
