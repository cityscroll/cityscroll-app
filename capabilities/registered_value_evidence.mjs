// Opt-in reproduction of one registered-value movement.
//
// deriveContractSignals still answers the generic percent question. This module
// does not change that return shape. It reads one frozen Checkbook release,
// keeps one prime and one version, and reconciles an independent action ledger
// only when the prime id and version match exactly. Amounts are integer cents.
// An unsupported subject is withheld. The caller keeps the source rows and the
// existing reader; nothing here accuses a party or fills a missing figure.

import { deriveContractSignals } from "./procurement_contract_signals.mjs";

export const REGISTERED_VALUE_EVIDENCE_SCHEMA = "cityscroll.registered_value_evidence.v1";
export const REGISTERED_VALUE_EVIDENCE_RECEIPT_SCHEMA = "cityscroll.registered_value_evidence_receipt.v1";

const IDENTITY_SEP = "@";

function text(value) {
  if (value == null) return "";
  return String(value).trim();
}

function utcDay(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text(value));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const stamp = Date.UTC(year, month - 1, day);
  const check = new Date(stamp);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return match[0];
}

/** Integer cents, or null when the figure is missing or not exact to the cent. */
export function registeredAmountCents(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isSafeInteger(Math.round(value * 100))) return null;
    const cents = Math.round(value * 100);
    if (Math.abs(value * 100 - cents) > 1e-4) return null;
    return cents;
  }
  const match = /^([+-])?(\d+)(?:\.(\d{1,2}))?$/.exec(text(value).replace(/[$,]/g, ""));
  if (!match) return null;
  const sign = match[1] === "-" ? -1 : 1;
  const dollars = Number(match[2]);
  const fraction = Number((match[3] || "").padEnd(2, "0"));
  if (!Number.isSafeInteger(dollars)) return null;
  return sign * (dollars * 100 + fraction);
}

export function centsToAmount(cents) {
  const sign = cents < 0 ? "-" : "";
  const absolute = Math.abs(cents);
  const dollars = Math.floor(absolute / 100);
  const fraction = String(absolute % 100).padStart(2, "0");
  return `${sign}${dollars}.${fraction}`;
}

function identityOf(prime, version) {
  return `${prime}${IDENTITY_SEP}${version}`;
}

function sameRelease(row, releaseId) {
  const stamped = text(row?.release_id ?? row?.releaseId);
  return stamped === "" || stamped === releaseId;
}

function rowPrime(row) {
  return text(row?.prime_contract_id ?? row?.primeContractId);
}

function rowVersion(row) {
  return text(row?.contract_version ?? row?.contractVersion);
}

function amountPair(row) {
  const original = registeredAmountCents(row?.original_registered_amount ?? row?.original_amount ?? row?.original);
  const current = registeredAmountCents(row?.current_registered_amount ?? row?.current_amount ?? row?.current);
  return { original, current };
}

function rowsAgree(left, right) {
  return left.original === right.original && left.current === right.current
    && left.original != null && left.current != null;
}

function actionIdentity(action) {
  return text(action?.action_id ?? action?.actionId);
}

function actionPrime(action) {
  return text(action?.prime_contract_id ?? action?.primeContractId);
}

function actionVersion(action) {
  return text(action?.contract_version ?? action?.contractVersion);
}

function actionKind(action) {
  return text(action?.kind).toLowerCase();
}

function snapshotRow(row) {
  return {
    prime_contract_id: rowPrime(row),
    contract_version: rowVersion(row),
    original_registered_amount: row?.original_registered_amount ?? row?.original_amount ?? row?.original ?? null,
    current_registered_amount: row?.current_registered_amount ?? row?.current_amount ?? row?.current ?? null,
    release_id: text(row?.release_id ?? row?.releaseId) || null,
  };
}

function classifyPopulation(rows, releaseId) {
  const included = [];
  const excluded = [];
  const groups = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const prime = rowPrime(row);
    const version = rowVersion(row);
    if (!prime || !version) {
      excluded.push({ identity: identityOf(prime, version), reason: "missing_identity", source_record: snapshotRow(row) });
      continue;
    }
    if (!sameRelease(row, releaseId)) {
      excluded.push({ identity: identityOf(prime, version), reason: "release_mismatch", source_record: snapshotRow(row) });
      continue;
    }
    const key = identityOf(prime, version);
    const bucket = groups.get(key) || { prime, version, rows: [] };
    bucket.rows.push(row);
    groups.set(key, bucket);
  }

  const ready = new Map();
  for (const [key, group] of groups) {
    const pairs = group.rows.map(amountPair);
    const first = pairs[0];
    if (first.original == null || first.current == null || pairs.some((pair) => pair.original == null || pair.current == null)) {
      excluded.push({ identity: key, reason: "missing_amounts", source_records: group.rows.map(snapshotRow) });
      continue;
    }
    if (pairs.some((pair) => !rowsAgree(pair, first))) {
      excluded.push({ identity: key, reason: "conflicting_values", source_records: group.rows.map(snapshotRow) });
      continue;
    }
    const duplicateDecisions = [];
    if (group.rows.length > 1) {
      duplicateDecisions.push({ identity: key, decision: "repeated_import", retained: 1, dropped: group.rows.length - 1 });
    }
    included.push(key);
    ready.set(key, {
      prime: group.prime,
      version: group.version,
      original: first.original,
      current: first.current,
      source_record: snapshotRow(group.rows[0]),
      duplicate_decisions: duplicateDecisions,
    });
  }
  included.sort();
  excluded.sort((left, right) => left.identity.localeCompare(right.identity) || left.reason.localeCompare(right.reason));
  return { included, excluded, ready };
}

function signedActionCents(action, priorById) {
  const kind = actionKind(action);
  const magnitude = registeredAmountCents(action?.amount);
  if (magnitude == null || magnitude < 0) return { ok: false, reason: "invalid_action_amount" };
  if (kind === "increase") return { ok: true, cents: magnitude, kind };
  if (kind === "reduction") return { ok: true, cents: -magnitude, kind };
  if (kind === "reversal") {
    const targetId = text(action?.reverses_action_id ?? action?.reversesActionId);
    const target = priorById.get(targetId);
    if (!targetId || !target) return { ok: false, reason: "unmatched_reversal" };
    if (magnitude !== Math.abs(target.signed_cents)) return { ok: false, reason: "conflicting_action" };
    return { ok: true, cents: -target.signed_cents, kind };
  }
  return { ok: false, reason: "invalid_action_kind" };
}

function reconcileActions(actions, { releaseId, cutoff, prime, version }) {
  const applied = [];
  const excluded = [];
  const duplicateDecisions = [];
  const seen = new Map();
  const ordered = (Array.isArray(actions) ? actions : []).map((action, index) => ({ action, index }));
  ordered.sort((left, right) => {
    const leftDay = utcDay(left.action?.action_date ?? left.action?.actionDate) || "";
    const rightDay = utcDay(right.action?.action_date ?? right.action?.actionDate) || "";
    if (leftDay !== rightDay) return leftDay < rightDay ? -1 : 1;
    const idCompare = actionIdentity(left.action).localeCompare(actionIdentity(right.action));
    if (idCompare !== 0) return idCompare;
    return left.index - right.index;
  });

  const priorById = new Map();
  for (const { action } of ordered) {
    const actionId = actionIdentity(action);
    const day = utcDay(action?.action_date ?? action?.actionDate);
    const stampedRelease = text(action?.release_id ?? action?.releaseId);
    const exactPrime = actionPrime(action) === prime && actionVersion(action) === version;
    let reason = null;
    if (!actionId) reason = "missing_action_id";
    else if (!exactPrime) reason = "unmatched_prime";
    else if (stampedRelease && stampedRelease !== releaseId) reason = "release_mismatch";
    else if (!day) reason = "missing_action_date";
    else if (day > cutoff) reason = "after_ledger_cutoff";
    if (reason) {
      excluded.push({ action_id: actionId || null, reason });
      continue;
    }
    const signature = JSON.stringify({
      kind: actionKind(action),
      amount: text(action?.amount),
      day,
      reverses: text(action?.reverses_action_id ?? action?.reversesActionId),
    });
    if (seen.has(actionId)) {
      const previous = seen.get(actionId);
      if (previous.signature === signature) {
        duplicateDecisions.push({ action_id: actionId, decision: "repeated_import" });
      } else {
        previous.conflict = true;
        excluded.push({ action_id: actionId, reason: "conflicting_action" });
      }
      continue;
    }
    const signed = signedActionCents(action, priorById);
    const record = {
      action_id: actionId,
      action_date: day,
      kind: signed.ok ? signed.kind : actionKind(action),
      signed_cents: signed.ok ? signed.cents : null,
      signature,
      conflict: !signed.ok,
      reject_reason: signed.ok ? null : signed.reason,
    };
    seen.set(actionId, record);
    if (!signed.ok) {
      excluded.push({ action_id: actionId, reason: signed.reason });
      continue;
    }
    priorById.set(actionId, record);
    applied.push(record);
  }

  const dropped = new Set(excluded.filter((entry) => entry.reason === "conflicting_action").map((entry) => entry.action_id));
  const kept = applied.filter((entry) => !dropped.has(entry.action_id) && !seen.get(entry.action_id)?.conflict);
  // A conflict discovered on a later import removes the earlier copy too.
  const signedActions = [];
  for (const entry of kept) {
    if (seen.get(entry.action_id)?.conflict) continue;
    signedActions.push({
      action_id: entry.action_id,
      action_date: entry.action_date,
      kind: entry.kind,
      signed_cents: entry.signed_cents,
      signed_amount: centsToAmount(entry.signed_cents),
    });
  }
  return { signedActions, excluded, duplicateDecisions };
}

function movementOf(deltaCents) {
  if (deltaCents > 0) return "increase";
  if (deltaCents < 0) return "reduction";
  return "unchanged";
}

function unsupported(base, reasons) {
  return {
    ...base,
    supported: false,
    reader: "source_records",
    held_reasons: [...new Set(reasons)],
    fact: null,
    explanation: null,
  };
}

/**
 * Reproduce one prime's registered-value movement inside one frozen release.
 * The generic growth signal is attached unchanged and is not an explanation.
 *
 * @param {object} input
 * @param {string} input.release_id
 * @param {string} input.as_of dated receipt day, YYYY-MM-DD
 * @param {string} input.ledger_cutoff inclusive action day, YYYY-MM-DD
 * @param {string} [input.prime_contract_id] exact prime; required when the release holds more than one
 * @param {string} [input.contract_version] exact version; required when that prime has more than one
 * @param {Array<object>} input.rows verified analytical rows from the release
 * @param {Array<object>} [input.actions] independent dated action ledger
 */
export function reconstructRegisteredValueMovement(input = {}) {
  const releaseId = text(input.release_id ?? input.releaseId);
  const asOf = utcDay(input.as_of ?? input.asOf);
  const cutoff = utcDay(input.ledger_cutoff ?? input.ledgerCutoff);
  const rows = Array.isArray(input.rows) ? input.rows : [];
  const actions = Array.isArray(input.actions) ? input.actions : [];
  const population = releaseId ? classifyPopulation(rows, releaseId) : { included: [], excluded: [], ready: new Map() };
  const base = {
    schema: REGISTERED_VALUE_EVIDENCE_SCHEMA,
    release_id: releaseId || null,
    as_of: asOf,
    ledger_cutoff: cutoff,
    cohort: {
      one_prime_per_identity: true,
      included_identities: population.included,
      excluded_identities: population.excluded.map(({ identity, reason }) => ({ identity, reason })),
    },
    duplicate_decisions: [],
    source_records: rows.map(snapshotRow),
    evidence_receipt: null,
  };

  const setupReasons = [];
  if (!releaseId) setupReasons.push("missing_release");
  if (!asOf) setupReasons.push("missing_as_of");
  if (!cutoff) setupReasons.push("missing_ledger_cutoff");
  if (setupReasons.length) return unsupported(base, setupReasons);

  let prime = text(input.prime_contract_id ?? input.primeContractId);
  let version = text(input.contract_version ?? input.contractVersion);
  if (!prime) {
    const primes = [...new Set(population.included.map((identity) => identity.split(IDENTITY_SEP)[0]))];
    if (primes.length !== 1) {
      return unsupported(base, [primes.length === 0 ? "missing_record" : "multiple_conflicting_primes"]);
    }
    prime = primes[0];
  }
  const versionsForPrime = (identity) => (
    identity.startsWith(`${prime}${IDENTITY_SEP}`) ? identity.slice(prime.length + IDENTITY_SEP.length) : null
  );
  const versionsInRelease = new Set(
    population.included.map(versionsForPrime).filter(Boolean),
  );
  if (versionsInRelease.size > 1) return unsupported(base, ["mixed_versions"]);
  if (!version) {
    if (versionsInRelease.size !== 1) return unsupported(base, ["missing_record"]);
    version = [...versionsInRelease][0];
  }

  const key = identityOf(prime, version);
  const subjectExclusion = population.excluded.filter((entry) => entry.identity === key);
  const subject = population.ready.get(key);
  if (!subject) {
    const reasons = subjectExclusion.map((entry) => entry.reason);
    return unsupported(base, reasons.length ? reasons : ["missing_record"]);
  }

  const deltaCents = subject.current - subject.original;
  const absoluteOnly = subject.original === 0;
  const percent = absoluteOnly ? null : (deltaCents / subject.original) * 100;
  const genericSignals = deriveContractSignals({
    valueDelta: absoluteOnly ? null : {
      original_amount: subject.original / 100,
      current_amount: subject.current / 100,
      change_percent: percent,
    },
  }).filter((signal) => signal.id === "value_change");

  const ledger = reconcileActions(actions, { releaseId, cutoff, prime, version });
  const releaseMismatchOnSubjectActions = ledger.excluded.some((entry) => entry.reason === "release_mismatch");
  const duplicateDecisions = [...subject.duplicate_decisions, ...ledger.duplicateDecisions];
  const net = ledger.signedActions.reduce((sum, entry) => sum + entry.signed_cents, 0);
  const residual = deltaCents - net;
  const fact = {
    prime_contract_id: prime,
    contract_version: version,
    original_amount_cents: subject.original,
    current_amount_cents: subject.current,
    delta_cents: deltaCents,
    original_amount: centsToAmount(subject.original),
    current_amount: centsToAmount(subject.current),
    delta_amount: centsToAmount(deltaCents),
    movement: movementOf(deltaCents),
    absolute_change_only: absoluteOnly,
    generic_value_change_signal: genericSignals[0] || null,
  };
  const explanation = {
    signed_actions: ledger.signedActions,
    excluded_actions: ledger.excluded,
    explained_cents: net,
    explained_amount: centsToAmount(net),
    residual_cents: residual,
    residual_amount: centsToAmount(residual),
    explains_observed_movement: residual === 0,
  };

  if (releaseMismatchOnSubjectActions) {
    return unsupported({
      ...base,
      duplicate_decisions: duplicateDecisions,
      source_records: [subject.source_record],
    }, ["release_mismatch"]);
  }

  return {
    ...base,
    supported: true,
    reader: "registered_value_evidence",
    held_reasons: [],
    fact,
    explanation,
    duplicate_decisions: duplicateDecisions,
    source_records: [subject.source_record],
    evidence_receipt: {
      schema: REGISTERED_VALUE_EVIDENCE_RECEIPT_SCHEMA,
      release_id: releaseId,
      as_of: asOf,
      ledger_cutoff: cutoff,
      prime_contract_id: prime,
      contract_version: version,
      observed_delta_cents: deltaCents,
      explained_cents: net,
      residual_cents: residual,
      reader: "registered_value_evidence",
    },
  };
}
