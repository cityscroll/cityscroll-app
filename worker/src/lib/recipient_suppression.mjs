// Recipient-level provider suppression: the durable record of addresses the mail
// provider refuses to deliver to, and the reconciliation that keeps that record
// current. Send boundaries call suppressionForRecipient() before any subscriber
// mail; reconcileRecipientSuppressions() folds a complete provider suppression
// export into recipient_suppressions with an idempotent dry-run/apply receipt.
//
// Privacy: recipient identities are sha256 hex digests of the normalized address.
// Receipts carry counts only — never addresses — so they are safe for shared logs.

import { RESEND_API_ORIGIN } from "./mail_transport.mjs";
import { isValidEmail, normalizeEmail } from "./subscriptions.mjs";
import { operatorQuarantineForRecipient } from "./operator_quarantine.mjs";

export const SUPPRESSION_PROVENANCE_PROVIDER = "provider-suppression-list";

// Declared maximum age for a successful provider-suppression reconciliation
// before the authority is treated as stale. The reconcile is an operator-run
// command, so this bounds how long the last run may stand before the freshness
// check alerts. Override with the SUPPRESSION_RECONCILE_MAX_AGE_MS env var.
export const SUPPRESSION_RECONCILE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const SELECT_ONE = `SELECT recipient_hash, reason, provenance, suppressed_at, first_seen_at,
  lifted_at, reconciliation_id FROM recipient_suppressions WHERE recipient_hash = ?`;
const SELECT_ALL_BY_PROVENANCE = `SELECT recipient_hash, reason, provenance, suppressed_at,
  first_seen_at, lifted_at, reconciliation_id FROM recipient_suppressions WHERE provenance = ?`;
const SELECT_STATE = `SELECT id, last_authority, last_reconciliation_id, applied_at
  FROM recipient_suppression_state WHERE id = 1`;

export async function recipientHash(email) {
  const data = new TextEncoder().encode(normalizeEmail(email));
  const buf = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Normalize one provider suppression entry; null when the entry is unusable. */
export function normalizeSuppressionEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const email = normalizeEmail(raw.email ?? raw.recipient ?? raw.address);
  if (!isValidEmail(email)) return null;
  const reason = String(raw.reason || raw.cause || "suppressed").trim().slice(0, 200) || "suppressed";
  const suppressedAt = Date.parse(raw.suppressed_at ?? raw.created_at ?? raw.updated_at ?? "");
  return {
    email,
    reason,
    suppressed_at: Number.isFinite(suppressedAt) ? new Date(suppressedAt).toISOString() : null,
  };
}

/**
 * The active suppression row for one address, or null. A missing binding or a
 * read failure degrades to null (send proceeds) — the caller that cannot
 * tolerate an unknown answer (the welcome claim) fails closed on its own D1
 * write and never reaches the provider.
 */
export async function suppressionForRecipient(db, email, required = false) {
  if (!db?.prepare || !email) return null;
  try {
    const row = await db.prepare(SELECT_ONE).bind(await recipientHash(email)).first();
    if (!row || row.lifted_at) return null;
    return {
      reason: row.reason,
      provenance: row.provenance,
      suppressed_at: row.suppressed_at || null,
      first_seen_at: row.first_seen_at,
    };
  } catch {
    if (required) throw new Error("Delivery hold lookup unavailable");
    return null;
  }
}

// Production delivery requires a positive read of both authorities. An outage is
// retryable and must never persist a recipient as permanently suppressed.
export async function deliveryHoldForSend(env, email) {
  const required = env.WRANGLER_ENV === "production";
  if (required && !env.DB?.prepare) throw new Error("Delivery hold lookup unavailable");
  return deliveryHoldForRecipient(env.DB, email, required);
}

async function readAuthorityState(db) {
  try {
    return await db.prepare(SELECT_STATE).bind().first();
  } catch {
    return null;
  }
}

/**
 * The combined delivery hold for one recipient: the provider suppression fact and
 * the operator incident-quarantine fact read together. Returns null only when
 * NEITHER holds; a non-null result means delivery must be refused. The two facts
 * are independent — each stored and reconciled on its own authority — so a
 * provider refresh or lift never clears a quarantine, and a quarantine never
 * touches the provider row.
 *
 * The returned shape is a superset of the legacy provider-only
 * suppressionForRecipient result (reason, provenance, suppressed_at,
 * first_seen_at), so existing send-boundary skip receipts keep their shape. When
 * both facts hold, the operator quarantine is the primary reason because it is
 * the incident-bound fact that must persist across provider authority changes.
 */
export async function deliveryHoldForRecipient(db, email, required = false) {
  const [provider, quarantine] = await Promise.all([
    suppressionForRecipient(db, email, required),
    operatorQuarantineForRecipient(db, email, required),
  ]);
  if (!provider && !quarantine) return null;
  const holds = [];
  if (quarantine) holds.push("operator-quarantine");
  if (provider) holds.push("provider-suppression");
  const primary = quarantine || provider;
  return {
    held: true,
    holds,
    reason: primary.reason,
    provenance: primary.provenance,
    suppressed_at: provider?.suppressed_at ?? null,
    first_seen_at: primary.first_seen_at,
    quarantine: quarantine || null,
    provider: provider || null,
  };
}

/**
 * Desk classification of the same two facts deliveryHoldForRecipient reads.
 * Unknown, failed, and stale authority are never eligible. A provider row whose
 * reconciliation is stale is ambiguous: the row is not a current authority.
 * An operator hold does not depend on that reconciliation.
 */
export function classifyDeskHoldFact({
  hold = null,
  lookupFailed = false,
  freshness = null,
  now = new Date(),
} = {}) {
  const authority = {
    status: freshness?.status || "unknown",
    fresh: freshness?.fresh === true,
    age_ms: Number.isFinite(freshness?.age_ms) ? freshness.age_ms : null,
    applied_at: freshness?.applied_at || null,
    last_reconciliation_id: freshness?.last_reconciliation_id || null,
  };
  const operator = hold?.quarantine || null;
  const provider = hold?.provider || null;
  const inception = operator?.held_at || operator?.first_seen_at || provider?.suppressed_at || provider?.first_seen_at || null;
  const parsed = Date.parse(inception || "");
  const ageMs = Number.isFinite(parsed) ? Math.max(0, now.getTime() - parsed) : null;
  if (lookupFailed || authority.status === "unknown") {
    return deskHoldShape({
      classification: "unavailable",
      holds: Array.isArray(hold?.holds) ? hold.holds : [],
      reason: hold?.reason || null,
      provenance: hold?.provenance || null,
      inception,
      ageMs,
      authority,
    });
  }
  if (operator && provider && !authority.fresh) {
    return deskHoldShape({
      classification: "ambiguous",
      holds: hold.holds,
      reason: hold.reason,
      provenance: hold.provenance,
      inception,
      ageMs,
      authority,
    });
  }
  if (operator && provider) {
    return deskHoldShape({
      classification: "combined",
      holds: hold.holds,
      reason: hold.reason,
      provenance: hold.provenance,
      inception,
      ageMs,
      authority,
    });
  }
  if (operator) {
    return deskHoldShape({
      classification: "operator-hold",
      holds: hold.holds,
      reason: operator.reason,
      provenance: operator.provenance,
      inception,
      ageMs,
      authority,
    });
  }
  if (provider && !authority.fresh) {
    return deskHoldShape({
      classification: "ambiguous",
      holds: hold?.holds || ["provider-suppression"],
      reason: provider.reason,
      provenance: provider.provenance,
      inception,
      ageMs,
      authority,
    });
  }
  if (provider) {
    return deskHoldShape({
      classification: "provider-suppression",
      holds: hold.holds,
      reason: provider.reason,
      provenance: provider.provenance,
      inception,
      ageMs,
      authority,
    });
  }
  if (!authority.fresh) {
    return deskHoldShape({
      classification: "stale",
      holds: [],
      reason: null,
      provenance: null,
      inception: null,
      ageMs: null,
      authority,
    });
  }
  return deskHoldShape({
    classification: "eligible",
    holds: [],
    reason: null,
    provenance: null,
    inception: null,
    ageMs: null,
    authority,
  });
}

function deskHoldShape({ classification, holds, reason, provenance, inception, ageMs, authority }) {
  const holdSource = classification === "combined" || classification === "ambiguous" && holds.length > 1
    ? "operator-quarantine+provider-suppression"
    : classification === "operator-hold"
      ? "operator-quarantine"
      : classification === "provider-suppression" || (classification === "ambiguous" && holds.includes("provider-suppression") && !holds.includes("operator-quarantine"))
        ? "provider-suppression"
        : null;
  return {
    classification,
    eligible: classification === "eligible",
    holds,
    hold_source: holdSource,
    reason,
    provenance,
    held_at: inception,
    age_ms: ageMs,
    last_reconciliation_id: authority.last_reconciliation_id,
    authority,
  };
}

/** The effective declared maximum reconciliation age, with an env override. */
export function suppressionReconcileMaxAgeMs(env) {
  const override = Number(env?.SUPPRESSION_RECONCILE_MAX_AGE_MS);
  return Number.isFinite(override) && override > 0 ? override : SUPPRESSION_RECONCILE_MAX_AGE_MS;
}

/**
 * Freshness of the last successful provider-suppression reconciliation. A run
 * whose authority cursor is missing (never reconciled) or older than maxAgeMs is
 * NOT fresh; the caller alerts on that through the ops alert routing. This is a
 * read-only evaluation — it writes nothing and names no recipient.
 */
export async function evaluateSuppressionFreshness(db, {
  now = new Date(),
  maxAgeMs = SUPPRESSION_RECONCILE_MAX_AGE_MS,
} = {}) {
  const at = now.toISOString();
  const base = {
    schema: "cityscroll.recipient-suppression-freshness.v1",
    max_age_ms: maxAgeMs,
    at,
  };
  if (!db?.prepare) return { ...base, status: "unknown", fresh: false, reason: "db-unavailable" };
  const state = await readAuthorityState(db);
  if (!state?.applied_at || !Number.isFinite(Date.parse(state.applied_at))) {
    return { ...base, status: "never-reconciled", fresh: false, reason: "no-successful-reconciliation" };
  }
  const ageMs = now.getTime() - Date.parse(state.applied_at);
  const fresh = ageMs >= 0 && ageMs <= maxAgeMs;
  return {
    ...base,
    status: fresh ? "fresh" : "stale",
    fresh,
    age_ms: ageMs,
    applied_at: state.applied_at,
    last_authority: state.last_authority || null,
    last_reconciliation_id: state.last_reconciliation_id || null,
  };
}

async function digestHex(value) {
  const data = new TextEncoder().encode(String(value));
  const buf = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Reconcile a COMPLETE provider suppression export into recipient_suppressions.
 *
 * - providerPages: an async iterable (or array) of pages, each `{ entries: [...] }`.
 *   Iteration must cover the entire list; any page failure aborts the run with
 *   status "provider-error" and apply performs no writes (all-or-nothing).
 * - authority: the provider snapshot's monotonic token (an ISO timestamp or
 *   cursor). An authority older than the last applied one is refused as
 *   "stale-authority"; the same authority carrying different content is refused
 *   as "authority-conflict"; an identical re-run is an idempotent no-op.
 * - Existing rows from other provenance are preserved untouched; provider rows
 *   absent from the new snapshot are stamped lifted_at, never deleted.
 *
 * The receipt is deterministic for a given (authority, content) pair, so a
 * repeated reconciliation returns the same reconciliation_id.
 */
export async function reconcileRecipientSuppressions(db, providerPages, {
  mode = "dry-run",
  authority = null,
  automatic = false,
  provenance = SUPPRESSION_PROVENANCE_PROVIDER,
  now = new Date(),
} = {}) {
  const at = now.toISOString();
  const receipt = {
    schema: "cityscroll.recipient-suppression-reconciliation.v1",
    reconciliation_id: null,
    mode: mode === "apply" ? "apply" : "dry-run",
    authority: authority ? String(authority) : null,
    status: "ok",
    pages_read: 0,
    fetched: 0,
    invalid: 0,
    added: 0,
    updated: 0,
    reinstated: 0,
    unchanged: 0,
    lifted: 0,
    preserved: 0,
    applied: false,
    at,
  };
  if (!db?.prepare) return { ...receipt, status: "db-unavailable" };
  if (!receipt.authority) return { ...receipt, status: "authority-required" };

  // 1. Collect the entire export first — a partial provider read never applies.
  const normalized = new Map();
  try {
    for await (const page of providerPages || []) {
      const entries = Array.isArray(page?.entries) ? page.entries : [];
      for (const raw of entries) {
        receipt.fetched += 1;
        const entry = normalizeSuppressionEntry(raw);
        if (!entry) { receipt.invalid += 1; continue; }
        normalized.set(await recipientHash(entry.email), entry);
      }
      receipt.pages_read += 1;
    }
  } catch (error) {
    return { ...receipt, status: "provider-error", error: String(error?.message || error).slice(0, 200) };
  }

  if (automatic && (receipt.invalid || !normalized.size || normalized.size !== receipt.fetched)) {
    return { ...receipt, status: "invalid-export" };
  }
  const contentHash = await digestHex(JSON.stringify({
    provenance,
    entries: [...normalized.entries()]
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([hash, entry]) => [hash, entry.reason, entry.suppressed_at]),
  }));
  receipt.reconciliation_id = `recon:${(await digestHex(`${receipt.authority}\n${contentHash}`)).slice(0, 16)}`;

  // 2. Authority ordering: refuse to regress or to reinterpret a seen epoch.
  const state = await readAuthorityState(db);
  if (automatic && !state?.last_authority) return { ...receipt, status: "authority-unavailable" };
  if (state?.last_authority) {
    if (receipt.authority < state.last_authority) {
      return { ...receipt, status: "stale-authority", last_authority: state.last_authority };
    }
    if (receipt.authority === state.last_authority
      && state.last_reconciliation_id !== receipt.reconciliation_id) {
      return { ...receipt, status: "authority-conflict", last_authority: state.last_authority };
    }
  }

  // 3. Diff against the current durable record.
  let existingRows = [];
  try {
    const result = await db.prepare(SELECT_ALL_BY_PROVENANCE).bind(provenance).all();
    if (automatic && !Array.isArray(result?.results)) return { ...receipt, status: "db-read-failed" };
    existingRows = Array.isArray(result?.results) ? result.results : [];
  } catch (error) {
    return { ...receipt, status: "db-read-failed", error: String(error?.message || error).slice(0, 200) };
  }
  const existingByHash = new Map(existingRows.map((row) => [row.recipient_hash, row]));
  let preservedRows = [];
  try {
    const result = await db.prepare(`SELECT recipient_hash, lifted_at FROM recipient_suppressions
      WHERE provenance != ?`).bind(provenance).all();
    if (!Array.isArray(result?.results)) return { ...receipt, status: "db-read-failed" };
    preservedRows = result.results;
    receipt.preserved = preservedRows.filter((row) => !row.lifted_at).length;
  } catch (error) {
    return { ...receipt, status: "db-read-failed", error: String(error?.message || error).slice(0, 200) };
  }

  const added = [];
  const updated = [];
  const reinstated = [];
  for (const [hash, entry] of normalized) {
    const existing = existingByHash.get(hash);
    if (!existing) {
      added.push([hash, entry]);
    } else if (existing.lifted_at) {
      reinstated.push([hash, entry]);
    } else if (existing.reason !== entry.reason
      || (existing.suppressed_at || null) !== entry.suppressed_at) {
      updated.push([hash, entry]);
    } else {
      receipt.unchanged += 1;
    }
  }
  const lifted = existingRows.filter((row) => !row.lifted_at && !normalized.has(row.recipient_hash));
  receipt.added = added.length;
  receipt.updated = updated.length;
  receipt.reinstated = reinstated.length;
  receipt.lifted = lifted.length;

  const idempotentReplay = state?.last_reconciliation_id === receipt.reconciliation_id
    && receipt.added === 0 && receipt.updated === 0 && receipt.reinstated === 0 && receipt.lifted === 0;
  receipt.idempotent_replay = idempotentReplay;

  if (preservedRows.some((row) => normalized.has(row.recipient_hash))) {
    return { ...receipt, status: "review-required" };
  }
  // A scheduled read never authorizes a removal. Keep the old cursor
  // until an operator has reviewed any disappearance or change of authority.
  if (automatic && (lifted.length || receipt.reinstated)) {
    return { ...receipt, status: "review-required" };
  }
  if (receipt.mode !== "apply") return receipt;

  // 4. Apply: targeted upserts and lifts, then advance the authority cursor.
  try {
    const expectedState = state?.last_authority
      ? {
          clause: `EXISTS (SELECT 1 FROM recipient_suppression_state
            WHERE id = 1 AND last_authority = ? AND last_reconciliation_id = ?)`,
          bindings: [state.last_authority, state.last_reconciliation_id],
        }
      : {
          clause: "NOT EXISTS (SELECT 1 FROM recipient_suppression_state WHERE id = 1)",
          bindings: [],
        };
    const statements = [];
    for (const [hash, entry] of [...added, ...reinstated]) {
      if (automatic) {
        statements.push(db.prepare(`INSERT INTO recipient_suppressions
          (recipient_hash, reason, provenance, suppressed_at, first_seen_at, lifted_at, reconciliation_id)
          SELECT ?, ?, ?, ?, ?, NULL, ? WHERE ${expectedState.clause}`)
          .bind(hash, entry.reason, provenance, entry.suppressed_at, at, receipt.reconciliation_id,
            ...expectedState.bindings));
        continue;
      }
      statements.push(db.prepare(`INSERT INTO recipient_suppressions
          (recipient_hash, reason, provenance, suppressed_at, first_seen_at, lifted_at, reconciliation_id)
        SELECT ?, ?, ?, ?, ?, NULL, ? WHERE ${expectedState.clause}
        ON CONFLICT(recipient_hash) DO UPDATE SET
          reason = excluded.reason, provenance = excluded.provenance,
          suppressed_at = excluded.suppressed_at, lifted_at = NULL,
          reconciliation_id = excluded.reconciliation_id`)
        .bind(hash, entry.reason, provenance, entry.suppressed_at, at, receipt.reconciliation_id,
          ...expectedState.bindings));
    }
    for (const [hash, entry] of updated) {
      statements.push(db.prepare(`UPDATE recipient_suppressions
          SET reason = ?, suppressed_at = ?, reconciliation_id = ?
        WHERE recipient_hash = ? AND lifted_at IS NULL AND ${expectedState.clause}`)
        .bind(entry.reason, entry.suppressed_at, receipt.reconciliation_id, hash,
          ...expectedState.bindings));
    }
    for (const row of lifted) {
      statements.push(db.prepare(`UPDATE recipient_suppressions
          SET lifted_at = ?, reconciliation_id = ?
        WHERE recipient_hash = ? AND lifted_at IS NULL AND ${expectedState.clause}`)
        .bind(at, receipt.reconciliation_id, row.recipient_hash, ...expectedState.bindings));
    }
    const advance = state?.last_authority
      ? db.prepare(`UPDATE recipient_suppression_state
          SET last_authority = ?, last_reconciliation_id = ?, applied_at = ?
          WHERE id = 1 AND last_authority = ? AND last_reconciliation_id = ?`)
        .bind(receipt.authority, receipt.reconciliation_id, at,
          state.last_authority, state.last_reconciliation_id)
      : db.prepare(`INSERT INTO recipient_suppression_state
          (id, last_authority, last_reconciliation_id, applied_at)
          VALUES (1, ?, ?, ?)`)
        .bind(receipt.authority, receipt.reconciliation_id, at);
    const results = await db.batch([...statements, advance]);
    const advanced = results.at(-1);
    if (advanced?.meta?.changes === 0) return { ...receipt, status: "authority-conflict" };
  } catch (error) {
    return { ...receipt, status: "db-apply-failed", error: String(error?.message || error).slice(0, 200) };
  }
  receipt.applied = true;
  return receipt;
}

const RESEND_SUPPRESSIONS_URL = `${RESEND_API_ORIGIN}/suppressions`;
const RESEND_PAGE_LIMIT = 100;

/**
 * Page the provider's current suppression export for reconciliation.
 * Yields `{ entries: [...] }` pages. Never logs addresses.
 * `origin` is the provider's suppression cause (manual / bounce / complaint).
 */
export async function* fetchProviderSuppressionPages(env, {
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!env?.RESEND_API_KEY) throw new Error("resend-not-configured");
  const cursors = new Set();
  const recordIds = new Set();
  let after = null;
  for (;;) {
    const url = new URL(RESEND_SUPPRESSIONS_URL);
    url.searchParams.set("limit", String(RESEND_PAGE_LIMIT));
    if (after) url.searchParams.set("after", after);
    const response = await fetchImpl(url, {
      headers: {
        authorization: `Bearer ${env.RESEND_API_KEY}`,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) {
      throw new Error(`provider-suppressions-http-${response.status}`);
    }
    const body = await response.json();
    if (!Array.isArray(body?.data) || typeof body.has_more !== "boolean" ||
        (body.has_more && !body.data.length)) {
      throw new Error("provider-suppressions-invalid-page");
    }
    const rows = body.data;
    const entries = rows.map((row) => {
      const id = typeof row?.id === "string" ? row.id.trim() : "";
      const reason = row?.origin;
      const createdAt = row?.created_at;
      // Accept the provider's UTC database representation and ISO UTC.
      // Date.parse alone normalizes impossible days and accepts dates without times.
      const clock = typeof createdAt === "string" &&
        /^(\d{4}-\d{2}-\d{2})[ T]([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|\+00(?::?00)?)$/.exec(createdAt);
      const millis = clock && Date.parse(createdAt.replace(" ", "T").replace(/\+00$/, "Z"));
      if (!id || recordIds.has(id) || !["bounce", "complaint", "manual"].includes(reason) ||
          !clock || !Number.isFinite(millis) || new Date(millis).toISOString().slice(0, 10) !== clock[1]) {
        throw new Error("provider-suppressions-invalid-entry");
      }
      recordIds.add(id);
      return { email: row?.email, reason, suppressed_at: createdAt };
    });
    yield { entries };
    if (!body?.has_more || rows.length === 0) return;
    const lastId = rows[rows.length - 1]?.id;
    if (!lastId || cursors.has(lastId)) {
      throw new Error("provider-suppressions-pagination-stuck");
    }
    cursors.add(lastId);
    after = lastId;
  }
}

/** ISO authority token for a live provider pull (monotonic wall clock). */
export function providerSuppressionAuthority(now = new Date()) {
  return new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Operator-facing reconcile: pull the provider export, then dry-run or apply.
 * Returns the count-only receipt. Throws only for fetch/config failures that
 * happen before reconciliation starts; those become status "provider-error"
 * when the admin handler catches them.
 */
export async function runProviderSuppressionReconcile(env, {
  mode = "dry-run",
  authority = null,
  fetchImpl = globalThis.fetch,
  now = new Date(),
} = {}) {
  if (!env?.DB?.prepare) {
    return {
      schema: "cityscroll.recipient-suppression-reconciliation.v1",
      mode: mode === "apply" ? "apply" : "dry-run",
      authority: authority || null,
      status: "db-unavailable",
      applied: false,
      at: new Date(now).toISOString(),
    };
  }
  if (!env.RESEND_API_KEY) {
    return {
      schema: "cityscroll.recipient-suppression-reconciliation.v1",
      mode: mode === "apply" ? "apply" : "dry-run",
      authority: authority || null,
      status: "resend-not-configured",
      applied: false,
      at: new Date(now).toISOString(),
    };
  }
  const resolvedAuthority = authority || providerSuppressionAuthority(now);
  return reconcileRecipientSuppressions(
    env.DB,
    fetchProviderSuppressionPages(env, { fetchImpl }),
    { mode: mode === "apply" ? "apply" : "dry-run", authority: resolvedAuthority, now },
  );
}

/** Production maintenance. Deliberately separate from operator-authorized lifts. */
export async function refreshProviderSuppressions(env, {
  fetchImpl = globalThis.fetch, now = new Date(),
} = {}) {
  if (env.ANALYTICS_ENVIRONMENT !== "production") return { status: "disabled" };
  const receipt = await reconcileRecipientSuppressions(
    env.DB, fetchProviderSuppressionPages(env, { fetchImpl }),
    { mode: "apply", automatic: true, authority: providerSuppressionAuthority(now), now },
  );
  if (!receipt.applied) throw new Error("provider refresh refused: " + receipt.status);
  return { added: receipt.added, updated: receipt.updated, unchanged: receipt.unchanged };
}
