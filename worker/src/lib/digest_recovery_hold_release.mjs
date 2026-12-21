// Owner release of one pending digest recovery hold.
//
// Live delivery stays stopped while the recovery marker is present. This route is the
// release: it names that hold's decision, records the reviewed choice and the owed-cancel
// receipt on the desk decision ledger, and only then deletes the marker. A request without
// a valid owner assertion is refused and the marker is left in place.
import { DARK_HOLD_PENDING_KEY, readPendingDarkHold } from "../digest_shadow_hold.mjs";
import {
  ASSERTION_SCHEME, MAX_BODY_BYTES, REQUEST_ID_HEADER,
  appendAudit, canonical, parseOwnerPolicy, verifyOwnerAssertion,
} from "./desk_release_authorization.mjs";
import { timingSafeEqualString } from "./secret_compare.mjs";
import { cancelOwedItems, countOwedCancelCandidates, normalizeOwedCancelScope } from "./digest_outbox.mjs";

export const RECOVERY_HOLD_RELEASE_SCHEMA = "digest-recovery-hold-release.v1";
export const RECOVERY_HOLD_RELEASE_ROUTE = "/admin/desk/recovery-hold/release";
export const RECOVERY_HOLD_RELEASE_ACTION = "recovery-hold";
export const RECOVERY_HOLD_CHOICES = Object.freeze(["no_catch_up", "short_edition", "full_drain"]);

const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{7,63}$/;
const DECISION_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
const encoder = new TextEncoder();

class Refusal extends Error {
  constructor(status, reason) {
    super(reason);
    this.status = status;
    this.reason = reason;
  }
}

function privateJson(body, status) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store" },
  });
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function scopeFromBody(owed) {
  if (!owed || typeof owed !== "object" || Array.isArray(owed)) throw new Refusal(400, "invalid-request");
  if (!Number.isInteger(owed.reviewed_matched) || owed.reviewed_matched < 0) throw new Refusal(400, "invalid-request");
  try {
    return {
      scope: normalizeOwedCancelScope(owed),
      reviewedMatched: owed.reviewed_matched,
    };
  } catch (error) {
    throw new Refusal(400, error?.code || "invalid-request");
  }
}

/**
 * POST /admin/desk/recovery-hold/release
 *
 * `no_catch_up` cancels the named owed rows before the marker is removed.
 * `short_edition` and `full_drain` leave those rows owed and record that the owner
 * reviewed them. Neither choice sends mail.
 */
export async function handleRecoveryHoldRelease(req, env, { now = () => new Date() } = {}) {
  const clock = typeof now === "function" ? now : () => now;
  const url = new URL(req.url);
  const policy = parseOwnerPolicy(env?.DESK_OWNER_POLICY);
  if (url.pathname !== RECOVERY_HOLD_RELEASE_ROUTE || !policy) return privateJson({ error: "not found" }, 404);
  const db = env.DB;
  if (typeof db?.prepare !== "function") return privateJson({ error: "no-store" }, 503);

  const at = new Date(clock()).toISOString();
  const supplied = req.headers.get(REQUEST_ID_HEADER) || "";
  const requestId = REQUEST_ID.test(supplied) ? supplied : `app-${crypto.randomUUID()}`;
  const context = { actor_subject: null, version_digest: null, audience_count: null, review_id: null };
  const audit = (phase, outcome, receipt = null) => appendAudit(db, {
    ...context, at: new Date(clock()).toISOString(), action: RECOVERY_HOLD_RELEASE_ACTION, phase, outcome,
    request_id: requestId, receipt,
  });

  try {
    if (req.method !== "POST") throw new Refusal(405, "method-not-allowed");
    const fetchSite = req.headers.get("sec-fetch-site");
    if (req.headers.has("origin") || req.headers.has("cookie") || (fetchSite && fetchSite !== "none")
        || [...url.searchParams.keys()].length) throw new Refusal(403, "cross-site-request");
    if (!/^application\/json\b/i.test(req.headers.get("content-type") || "")) throw new Refusal(415, "content-type");
    if (supplied !== requestId) throw new Refusal(400, "request-id");
    const raw = await req.text();
    if (encoder.encode(raw).length > MAX_BODY_BYTES) throw new Refusal(413, "request-too-large");

    const [scheme, token, ...rest] = (req.headers.get("authorization") || "").split(/\s+/);
    const verdict = await verifyOwnerAssertion({
      token: scheme === ASSERTION_SCHEME && !rest.length ? token : "",
      policy,
      now: at,
      expect: {
        action: RECOVERY_HOLD_RELEASE_ACTION,
        method: "POST",
        path: url.pathname,
        bodyDigest: await sha256Hex(raw),
        requestId,
      },
    });
    context.actor_subject = verdict.subject;
    if (!verdict.ok) throw new Refusal(401, verdict.reason);
    const fresh = await db.prepare(`INSERT INTO desk_assertion_nonces (jti, expires_at, seen_at)
      VALUES (?, ?, ?) ON CONFLICT(jti) DO NOTHING`)
      .bind(verdict.claims.jti, new Date(verdict.claims.exp * 1000).toISOString(), at).run();
    if (Number(fresh?.meta?.changes) !== 1) throw new Refusal(401, "assertion-replayed");
    if (!timingSafeEqualString(verdict.claims.sub, policy.ownerSubject)) throw new Refusal(403, "not-owner");

    let body;
    try { body = JSON.parse(raw); } catch { throw new Refusal(400, "invalid-request"); }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Refusal(400, "invalid-request");
    if (!DECISION_ID.test(String(body.decision_id ?? ""))) throw new Refusal(400, "invalid-request");
    if (!RECOVERY_HOLD_CHOICES.includes(body.choice)) throw new Refusal(400, "invalid-request");
    const { scope, reviewedMatched } = scopeFromBody(body.owed_cancel);

    const store = env.ALERT_STATE;
    if (typeof store?.get !== "function" || typeof store?.delete !== "function") {
      throw new Refusal(503, "hold-store-unavailable");
    }
    const lookup = await readPendingDarkHold(store);
    if (lookup.status !== "pending") throw new Refusal(409, "hold-not-pending");
    if (lookup.pending.decision_id !== body.decision_id) throw new Refusal(409, "decision-mismatch");

    let counted;
    try {
      counted = await countOwedCancelCandidates(db, scope);
    } catch {
      throw new Refusal(503, "owed-cancel-unavailable");
    }
    if (counted.matched !== reviewedMatched) throw new Refusal(409, "owed-cancel-stale");

    context.version_digest = await sha256Hex(canonical({
      schema: RECOVERY_HOLD_RELEASE_SCHEMA,
      decision_id: body.decision_id,
      choice: body.choice,
      scope: counted.scope,
      reviewed_matched: reviewedMatched,
    }));
    context.audience_count = counted.perSubscriber.length;
    await audit("intent", "requested");

    const applied = body.choice === "no_catch_up";
    let outcomeRows = counted;
    if (applied) {
      try {
        outcomeRows = await cancelOwedItems(db, scope);
      } catch {
        throw new Refusal(503, "owed-cancel-unavailable");
      }
    }
    const receipt = await sha256Hex(canonical({
      schema: RECOVERY_HOLD_RELEASE_SCHEMA,
      decision_id: body.decision_id,
      choice: body.choice,
      dry_run: !applied,
      matched: outcomeRows.matched,
      cancelled: outcomeRows.cancelled,
    }));
    const head = await audit("result", "released", receipt);
    await store.delete(DARK_HOLD_PENDING_KEY);
    const after = await readPendingDarkHold(store);
    if (after.status !== "absent") {
      return privateJson({
        error: "hold-clear-failed",
        decision_id: body.decision_id,
        request_id: requestId,
        audit_head: head.event_hash,
      }, 503);
    }
    return privateJson({
      schema: RECOVERY_HOLD_RELEASE_SCHEMA,
      decision_id: body.decision_id,
      choice: body.choice,
      marker: "cleared",
      owed_cancel: {
        dry_run: !applied,
        matched: outcomeRows.matched,
        cancelled: outcomeRows.cancelled,
        receipt,
      },
      audit_head: head.event_hash,
      request_id: requestId,
    }, 200);
  } catch (error) {
    if (!(error instanceof Refusal)) return privateJson({ error: "audit-or-store-unavailable", request_id: requestId }, 503);
    try {
      await audit("denial", error.reason);
    } catch {
      return privateJson({ error: "audit-or-store-unavailable", request_id: requestId }, 503);
    }
    return privateJson({ error: error.reason, request_id: requestId }, error.status);
  }
}
