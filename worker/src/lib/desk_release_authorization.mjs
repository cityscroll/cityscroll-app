// Owner-only review, inbox test and release decisions for one reviewed edition.
//
// Permission comes from exactly one place: a short-lived assertion signed by the trusted
// Desk service, verified here against a public key from the injected owner policy, whose
// subject equals the single configured owner subject. Nothing else confers it — not an
// operator key, not a forwarded identity header, not a cookie.
//
// What this module cannot do is the point of it:
//
//   - It has no mail transport, no edition reader and no release operation of its own.
//     All three are injected. The deployed routes inject none, so every action that would
//     read an edition or deliver anything is refused as not activated.
//   - Without an owner policy it answers "not found" and touches no store.
//   - It never stores an address, a subject, a body, an assertion or a review token. The
//     audit trail carries digests, counts, the verified actor subject and a request id.
//   - An audit event is appended before an action and again on its result. If either
//     append fails the action is refused or left unable to authorize anything further.
import { timingSafeEqualString } from "./secret_compare.mjs";

export const DESK_RELEASE_SCHEMA = "desk-release-authorization.v1";
export const OWNER_POLICY_SCHEMA = "desk-owner-policy.v1";
export const ASSERTION_TYPE = "desk-owner-assertion+jws";
export const ASSERTION_SCHEME = "DeskAssertion";
export const REQUEST_ID_HEADER = "x-desk-request-id";
export const MAX_ASSERTION_TTL_SECONDS = 120;
export const CLOCK_SKEW_SECONDS = 30;
export const REVIEW_TTL_MS = 15 * 60 * 1000;
export const ACTION_TIMEOUT_MS = 10_000;
export const MAX_AUDIENCE = 500;
export const MAX_BODY_BYTES = 16 * 1024;

export const DESK_RELEASE_ROUTES = Object.freeze({
  "/admin/desk/release/review": Object.freeze({ action: "review", method: "POST" }),
  "/admin/desk/release/test": Object.freeze({ action: "test", method: "POST" }),
  "/admin/desk/release/confirm": Object.freeze({ action: "release", method: "POST" }),
  "/admin/desk/release/audit": Object.freeze({ action: "audit-read", method: "GET" }),
});
export const DESK_RELEASE_SUMMARY_ROUTE = "/admin/desk/release/summary";

const GENESIS = "0".repeat(64);
const HEX64 = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{7,63}$/;
const TOKEN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;
const encoder = new TextEncoder();

class Refusal extends Error {
  constructor(status, reason) {
    super(reason);
    this.status = status;
    this.reason = reason;
  }
}

async function sha256Hex(value) {
  const bytes = typeof value === "string" ? encoder.encode(value) : value;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function fromBase64Url(value) {
  if (typeof value !== "string" || !B64URL.test(value)) return null;
  try {
    const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (value.length % 4)) % 4));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function toBase64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

// Key-sorted JSON, so one value always hashes to one digest.
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function plainText(value, max = 256) {
  return typeof value === "string" && value.length > 0 && value.length <= max && value === value.trim();
}

/**
 * Read the injected owner policy. Anything short of one issuer, one audience, one owner
 * subject, one owner inbox and one to four public verification keys is no policy at all.
 */
export function parseOwnerPolicy(raw) {
  let policy = raw;
  if (typeof raw === "string") {
    try { policy = JSON.parse(raw); } catch { return null; }
  }
  if (!policy || typeof policy !== "object" || Array.isArray(policy) || policy.schema !== OWNER_POLICY_SCHEMA) return null;
  const { issuer, audience, owner_subject: ownerSubject, owner_inbox: ownerInbox, keys } = policy;
  if (!plainText(issuer) || !plainText(audience) || !plainText(ownerSubject) || !plainText(ownerInbox)) return null;
  if (!/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(ownerInbox)) return null;
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 4) return null;
  const byKid = new Map();
  for (const key of keys) {
    const jwk = key?.jwk;
    if (!plainText(key?.kid, 64) || byKid.has(key.kid) || !jwk || typeof jwk !== "object") return null;
    // A private scalar has no business in a verification policy.
    if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !plainText(jwk.x, 64) || !plainText(jwk.y, 64) || "d" in jwk) return null;
    byKid.set(key.kid, { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y });
  }
  return Object.freeze({ issuer, audience, ownerSubject, ownerInbox, keys: byKid });
}

/**
 * Verify one Desk assertion against the policy and the request it claims to authorize.
 * `subject` is set only after the signature, issuer, audience and lifetime all hold, so a
 * caller can record who was authenticated even when the request is then refused.
 */
export async function verifyOwnerAssertion({ token, policy, now, expect }) {
  const refuse = (reason, subject = null) => ({ ok: false, reason, subject, claims: null });
  if (!token) return refuse("assertion-missing");
  const parts = String(token).split(".");
  if (parts.length !== 3) return refuse("assertion-malformed");
  let header;
  let claims;
  try {
    header = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1])));
  } catch {
    return refuse("assertion-malformed");
  }
  const signature = fromBase64Url(parts[2]);
  if (!header || !claims || typeof header !== "object" || typeof claims !== "object" || !signature) {
    return refuse("assertion-malformed");
  }
  if (header.alg !== "ES256" || header.typ !== ASSERTION_TYPE || signature.length !== 64) {
    return refuse("assertion-algorithm");
  }
  const jwk = policy.keys.get(header.kid);
  if (!jwk) return refuse("assertion-key-unknown");
  let verified = false;
  try {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" }, key, signature, encoder.encode(`${parts[0]}.${parts[1]}`),
    );
  } catch {
    verified = false;
  }
  if (!verified) return refuse("assertion-signature");
  if (!timingSafeEqualString(claims.iss, policy.issuer)) return refuse("assertion-issuer");
  if (!timingSafeEqualString(claims.aud, policy.audience)) return refuse("assertion-audience");
  const seconds = Math.floor(new Date(now).getTime() / 1000);
  const { iat, exp } = claims;
  if (!Number.isInteger(iat) || !Number.isInteger(exp) || exp <= iat || exp - iat > MAX_ASSERTION_TTL_SECONDS) {
    return refuse("assertion-lifetime");
  }
  if (iat > seconds + CLOCK_SKEW_SECONDS) return refuse("assertion-not-yet-valid");
  if (exp <= seconds) return refuse("assertion-expired");
  if (!plainText(claims.sub)) return refuse("assertion-malformed");

  // From here the caller is an authenticated Desk subject, whatever is refused next.
  const subject = claims.sub;
  if (!plainText(claims.jti, 128) || !ID.test(claims.jti)) return refuse("assertion-malformed", subject);
  if (claims.act !== expect.action) return refuse("assertion-action", subject);
  if (claims.htm !== expect.method || claims.htu !== expect.path
      || claims.bod !== expect.bodyDigest || claims.rid !== expect.requestId) {
    return refuse("assertion-binding", subject);
  }
  return { ok: true, reason: null, subject, claims };
}

/** Append one event to the hash chain. Throws when the event cannot be made durable. */
export async function appendAudit(db, event) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const head = await db.prepare("SELECT seq, event_hash FROM desk_release_audit ORDER BY seq DESC LIMIT 1").first();
    const row = {
      seq: head ? Number(head.seq) + 1 : 1,
      prev_hash: head ? head.event_hash : GENESIS,
      at: event.at,
      action: event.action,
      phase: event.phase,
      outcome: event.outcome,
      actor_subject: event.actor_subject ?? null,
      version_digest: event.version_digest ?? null,
      audience_count: event.audience_count ?? null,
      request_id: event.request_id,
      receipt: event.receipt ?? null,
      review_id: event.review_id ?? null,
    };
    const eventHash = await sha256Hex(canonical(row));
    const written = await db.prepare(`INSERT INTO desk_release_audit
        (seq, prev_hash, event_hash, at, action, phase, outcome, actor_subject, version_digest,
         audience_count, request_id, receipt, review_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
      .bind(row.seq, row.prev_hash, eventHash, row.at, row.action, row.phase, row.outcome, row.actor_subject,
        row.version_digest, row.audience_count, row.request_id, row.receipt, row.review_id).run();
    if (Number(written?.meta?.changes) === 1) return { seq: row.seq, event_hash: eventHash };
  }
  throw new Error("desk release audit append failed");
}

/** Recompute the chain. Any edited, removed or reordered event breaks it. */
export async function verifyAuditChain(db) {
  const rows = (await db.prepare("SELECT * FROM desk_release_audit ORDER BY seq").all()).results || [];
  let prev = GENESIS;
  let expected = 1;
  for (const stored of rows) {
    const { event_hash: eventHash, ...row } = stored;
    if (Number(row.seq) !== expected || row.prev_hash !== prev || eventHash !== await sha256Hex(canonical(row))) {
      return { ok: false, count: rows.length, head: null, broken_at: Number(row.seq) };
    }
    prev = eventHash;
    expected += 1;
  }
  return { ok: true, count: rows.length, head: rows.length ? prev : null, broken_at: null };
}

/**
 * Reduce an edition snapshot to the digests a review is bound to. The snapshot must be
 * complete and currently sendable: nothing outstanding, and every audience member present
 * in the consent and hold reading as confirmed and not held.
 */
export async function describeEdition(snapshot, policy) {
  const bad = (reason) => { throw new Refusal(409, reason); };
  const s = snapshot;
  if (!s || typeof s !== "object") bad("edition-invalid");
  if (!ID.test(String(s.edition_ref ?? "")) || !plainText(s.sender) || !plainText(s.subject, 998)
      || typeof s.html !== "string" || !s.html || typeof s.text !== "string" || !s.text
      || !["daily", "weekly"].includes(s.cadence) || !Number.isFinite(Date.parse(s.edition_time))) bad("edition-invalid");
  const itemIds = Array.isArray(s.item_ids) ? s.item_ids : [];
  if (!itemIds.length || itemIds.some((id) => !ID.test(String(id))) || new Set(itemIds).size !== itemIds.length) bad("edition-invalid");
  const audience = Array.isArray(s.audience) ? [...s.audience].sort() : [];
  if (!audience.length || audience.length > MAX_AUDIENCE || audience.some((h) => typeof h !== "string" || !HEX64.test(h))
      || new Set(audience).size !== audience.length) bad("audience-invalid");
  const reading = new Map();
  for (const row of Array.isArray(s.consent_hold) ? s.consent_hold : []) {
    if (!row || !HEX64.test(String(row.recipient_hash)) || !TOKEN.test(String(row.consent))
        || !TOKEN.test(String(row.hold)) || reading.has(row.recipient_hash)) bad("consent-hold-invalid");
    reading.set(row.recipient_hash, { recipient_hash: row.recipient_hash, consent: row.consent, hold: row.hold });
  }
  // Never send as the owner: the sender is the product's, and the owner inbox only receives.
  if (s.sender.toLowerCase().includes(policy.ownerInbox.toLowerCase())) bad("sender-is-owner");
  if (!Number.isInteger(s.outstanding) || s.outstanding !== 0) bad("outstanding-delivery");
  for (const hash of audience) {
    const row = reading.get(hash);
    if (!row || row.consent !== "confirmed" || row.hold !== "none") bad("audience-ineligible");
  }
  const messageDigest = await sha256Hex(canonical({
    sender: s.sender,
    subject: s.subject,
    html_sha256: await sha256Hex(s.html),
    text_sha256: await sha256Hex(s.text),
    item_ids: itemIds.map(String),
    cadence: s.cadence,
    edition_time: new Date(Date.parse(s.edition_time)).toISOString(),
  }));
  const audienceDigest = await sha256Hex(audience.join("\n"));
  const consentHoldDigest = await sha256Hex(canonical(
    [...reading.values()].sort((a, b) => a.recipient_hash.localeCompare(b.recipient_hash)),
  ));
  const versionDigest = await sha256Hex(canonical({
    schema: DESK_RELEASE_SCHEMA,
    edition_ref: s.edition_ref,
    message_digest: messageDigest,
    audience_digest: audienceDigest,
    audience_count: audience.length,
    consent_hold_digest: consentHoldDigest,
  }));
  return {
    edition_ref: s.edition_ref, version_digest: versionDigest, message_digest: messageDigest,
    audience_digest: audienceDigest, consent_hold_digest: consentHoldDigest, audience_count: audience.length,
  };
}

function privateJson(body, status) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store" },
  });
}

async function bounded(run, timeoutMs) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(() => run(controller.signal)),
      new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error("timeout")); }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// A delivery either reports an accepted id, reports a refusal, or leaves no answer. Only
// the first is success; a thrown error or a timeout is uncertain and is never retried here.
async function attempt(run, timeoutMs) {
  try {
    const result = await bounded(run, timeoutMs);
    if (result?.ok === true && plainText(String(result.id ?? ""), 200)) return { outcome: "accepted", id: String(result.id) };
    return { outcome: "failed", id: null };
  } catch {
    return { outcome: "uncertain", id: null };
  }
}

async function claim(db, reviewId, from, to, at) {
  const moved = await db.prepare(`UPDATE desk_release_reviews SET state = ?, updated_at = ?
    WHERE review_id = ? AND state = ? AND expires_at > ?`).bind(to, at, reviewId, from, at).run();
  return Number(moved?.meta?.changes) === 1;
}

async function currentEdition(deps, editionRef, policy) {
  let snapshot;
  try {
    snapshot = await deps.loadEdition(editionRef);
  } catch {
    throw new Refusal(503, "edition-unavailable");
  }
  const described = await describeEdition(snapshot, policy);
  if (described.edition_ref !== editionRef) throw new Refusal(409, "edition-invalid");
  return { snapshot, described };
}

function requireUnchanged(review, described) {
  if (described.message_digest !== review.message_digest) throw new Refusal(409, "message-changed");
  if (described.audience_digest !== review.audience_digest) throw new Refusal(409, "audience-changed");
  if (described.consent_hold_digest !== review.consent_hold_digest) throw new Refusal(409, "suppression-drift");
  if (described.version_digest !== review.version_digest) throw new Refusal(409, "version-changed");
}

// A subscriber delivery whose result is unknown blocks the edition until it is reconciled
// by hand. An inbox test still in flight blocks only until its review expires.
async function requireNothingOutstanding(db, editionRef, at, exceptReviewId = null) {
  const rows = (await db.prepare(`SELECT review_id, state, expires_at FROM desk_release_reviews
    WHERE edition_ref = ?`).bind(editionRef).all()).results || [];
  for (const row of rows) {
    if (row.review_id === exceptReviewId) continue;
    if (row.state === "released") throw new Refusal(409, "already-released");
    if (row.state === "releasing" || row.state === "release_uncertain") throw new Refusal(409, "outstanding-delivery");
    if (row.state === "testing" && row.expires_at > at) throw new Refusal(409, "outstanding-delivery");
  }
}

async function readReview(db, body, context) {
  if (!ID.test(String(body.review_id ?? ""))) throw new Refusal(400, "invalid-request");
  const review = await db.prepare("SELECT * FROM desk_release_reviews WHERE review_id = ?").bind(body.review_id).first();
  if (!review) throw new Refusal(404, "review-unknown");
  context.review_id = review.review_id;
  context.version_digest = review.version_digest;
  context.audience_count = Number(review.audience_count);
  return review;
}

async function openReview({ db, deps, policy, body, at, context, audit }) {
  if (typeof deps.loadEdition !== "function") throw new Refusal(409, "not-activated");
  if (!ID.test(String(body.edition_ref ?? ""))) throw new Refusal(400, "invalid-request");
  const { described } = await currentEdition(deps, body.edition_ref, policy);
  context.version_digest = described.version_digest;
  context.audience_count = described.audience_count;
  await requireNothingOutstanding(db, described.edition_ref, at);

  const reviewId = crypto.randomUUID();
  context.review_id = reviewId;
  await audit("intent", "requested");
  const token = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const expiresAt = new Date(Date.parse(at) + REVIEW_TTL_MS).toISOString();
  await db.prepare(`INSERT INTO desk_release_reviews
      (review_id, edition_ref, version_digest, message_digest, audience_digest, consent_hold_digest,
       audience_count, token_hash, state, created_at, expires_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`)
    .bind(reviewId, described.edition_ref, described.version_digest, described.message_digest,
      described.audience_digest, described.consent_hold_digest, described.audience_count,
      await sha256Hex(token), at, expiresAt, at).run();
  const head = await audit("result", "issued");
  return {
    review_id: reviewId, review_token: token, version_digest: described.version_digest,
    audience_count: described.audience_count, expires_at: expiresAt, audit_head: head.event_hash,
  };
}

async function runTest({ db, deps, policy, body, at, context, audit, timeoutMs }) {
  if (typeof deps.loadEdition !== "function" || typeof deps.sendTest !== "function") throw new Refusal(409, "not-activated");
  const review = await readReview(db, body, context);
  if (!timingSafeEqualString(await sha256Hex(String(body.review_token ?? "")), review.token_hash)) {
    throw new Refusal(403, "review-token");
  }
  if (review.state !== "open") throw new Refusal(409, "review-claimed");
  if (review.expires_at <= at) throw new Refusal(409, "review-expired");
  const { snapshot, described } = await currentEdition(deps, review.edition_ref, policy);
  requireUnchanged(review, described);
  await requireNothingOutstanding(db, review.edition_ref, at, review.review_id);

  await audit("intent", "requested");
  if (!await claim(db, review.review_id, "open", "testing", at)) throw new Refusal(409, "review-claimed");
  // The only recipient is the configured owner inbox. The request cannot name another.
  const sent = await attempt((signal) => deps.sendTest({
    from: snapshot.sender, to: [policy.ownerInbox], subject: snapshot.subject, html: snapshot.html, text: snapshot.text,
  }, { idempotencyKey: `desk-test:${review.review_id}`, signal }), timeoutMs);
  const receipt = sent.outcome === "accepted"
    ? await sha256Hex(`desk-test-receipt.v1\n${review.review_id}\n${review.version_digest}\n${sent.id}`) : null;
  const state = { accepted: "tested", failed: "test_failed", uncertain: "test_uncertain" }[sent.outcome];
  let head;
  try {
    head = await audit("result", state, receipt);
  } catch (error) {
    // An unrecorded test proves nothing. Leave the review unable to authorize a release.
    await db.prepare("UPDATE desk_release_reviews SET state = 'test_uncertain', updated_at = ? WHERE review_id = ? AND state = 'testing'")
      .bind(at, review.review_id).run().catch(() => {});
    throw error;
  }
  await db.prepare(`UPDATE desk_release_reviews SET state = ?, test_receipt = ?, tested_at = ?, updated_at = ?
    WHERE review_id = ? AND state = 'testing'`).bind(state, receipt, at, at, review.review_id).run();
  return {
    review_id: review.review_id, outcome: state, version_digest: review.version_digest,
    audience_count: Number(review.audience_count), test_receipt: receipt, authorizes_release: false,
    audit_head: head.event_hash,
  };
}

async function runRelease({ db, deps, policy, body, at, context, audit, timeoutMs, claims }) {
  if (typeof deps.loadEdition !== "function" || typeof deps.releaseEdition !== "function") throw new Refusal(409, "not-activated");
  const review = await readReview(db, body, context);
  if (review.state === "open") throw new Refusal(409, "test-required");
  if (review.state === "released") throw new Refusal(409, "already-released");
  if (review.state === "releasing" || review.state === "release_uncertain") throw new Refusal(409, "outstanding-delivery");
  if (review.state === "release_failed") throw new Refusal(409, "review-claimed");
  if (review.state !== "tested" || !review.test_receipt || !review.tested_at) throw new Refusal(409, "test-not-successful");
  if (review.expires_at <= at) throw new Refusal(409, "review-expired");
  // The confirmation is its own signed statement, made after the test, naming this proof.
  const confirm = claims.confirm;
  if (!confirm || typeof confirm !== "object"
      || !timingSafeEqualString(confirm.version, review.version_digest)
      || !timingSafeEqualString(confirm.receipt, review.test_receipt)
      || confirm.audience_count !== Number(review.audience_count)) throw new Refusal(403, "confirmation-mismatch");
  if (claims.iat < Math.floor(Date.parse(review.tested_at) / 1000)) throw new Refusal(403, "confirmation-stale");
  const { snapshot, described } = await currentEdition(deps, review.edition_ref, policy);
  requireUnchanged(review, described);
  await requireNothingOutstanding(db, review.edition_ref, at, review.review_id);

  await audit("intent", "requested", review.test_receipt);
  if (!await claim(db, review.review_id, "tested", "releasing", at)) throw new Refusal(409, "review-claimed");
  const released = await attempt((signal) => deps.releaseEdition({
    review_id: review.review_id, version_digest: review.version_digest, snapshot,
  }, { idempotencyKey: `desk-release:${review.version_digest}`, signal }), timeoutMs);
  const receipt = released.outcome === "accepted"
    ? await sha256Hex(`desk-release-receipt.v1\n${review.review_id}\n${review.version_digest}\n${released.id}`) : null;
  const state = { accepted: "released", failed: "release_failed", uncertain: "release_uncertain" }[released.outcome];
  let head;
  try {
    head = await audit("result", state, receipt);
  } catch (error) {
    await db.prepare("UPDATE desk_release_reviews SET state = 'release_uncertain', updated_at = ? WHERE review_id = ? AND state = 'releasing'")
      .bind(at, review.review_id).run().catch(() => {});
    throw error;
  }
  await db.prepare(`UPDATE desk_release_reviews SET state = ?, release_receipt = ?, updated_at = ?
    WHERE review_id = ? AND state = 'releasing'`).bind(state, receipt, at, review.review_id).run();
  return {
    review_id: review.review_id, outcome: state, version_digest: review.version_digest,
    audience_count: Number(review.audience_count), release_receipt: receipt, audit_head: head.event_hash,
  };
}

async function readAudit({ db, audit }) {
  await audit("result", "read");
  const events = (await db.prepare("SELECT * FROM desk_release_audit ORDER BY seq DESC LIMIT 200").all()).results || [];
  return { schema: DESK_RELEASE_SCHEMA, chain: await verifyAuditChain(db), events: events.reverse() };
}

const ACTIONS = { review: openReview, test: runTest, release: runRelease, "audit-read": readAudit };

/**
 * The owner routes. `deps` carries the injected edition reader, test transport and release
 * operation; the deployed Worker passes none.
 */
export async function handleDeskReleaseOwnerRoute(req, env, { now = () => new Date(), deps = {}, timeoutMs = ACTION_TIMEOUT_MS } = {}) {
  const clock = typeof now === "function" ? now : () => now;
  const url = new URL(req.url);
  const route = DESK_RELEASE_ROUTES[url.pathname];
  const policy = parseOwnerPolicy(env?.DESK_OWNER_POLICY);
  // Default deny. With no policy there is no feature, no store access and no audit row.
  if (!route || !policy) return privateJson({ error: "not found" }, 404);
  const db = env.DB;
  if (typeof db?.prepare !== "function") return privateJson({ error: "no-store" }, 503);

  const at = new Date(clock()).toISOString();
  const supplied = req.headers.get(REQUEST_ID_HEADER) || "";
  const requestId = REQUEST_ID.test(supplied) ? supplied : `app-${crypto.randomUUID()}`;
  const context = { actor_subject: null, version_digest: null, audience_count: null, review_id: null };
  const audit = (phase, outcome, receipt = null) => appendAudit(db, {
    ...context, at: new Date(clock()).toISOString(), action: route.action, phase, outcome,
    request_id: requestId, receipt,
  });

  try {
    if (req.method !== route.method) throw new Refusal(405, "method-not-allowed");
    // Service-to-service only. A browser-originated or ambient-credential request is refused
    // before its assertion is even read, and no credential is accepted in the query string.
    const fetchSite = req.headers.get("sec-fetch-site");
    if (req.headers.has("origin") || req.headers.has("cookie") || (fetchSite && fetchSite !== "none")
        || [...url.searchParams.keys()].length) throw new Refusal(403, "cross-site-request");
    if (route.method === "POST" && !/^application\/json\b/i.test(req.headers.get("content-type") || "")) {
      throw new Refusal(415, "content-type");
    }
    if (supplied !== requestId) throw new Refusal(400, "request-id");
    const raw = route.method === "POST" ? await req.text() : "";
    if (encoder.encode(raw).length > MAX_BODY_BYTES) throw new Refusal(413, "request-too-large");

    const [scheme, token, ...rest] = (req.headers.get("authorization") || "").split(/\s+/);
    const verdict = await verifyOwnerAssertion({
      token: scheme === ASSERTION_SCHEME && !rest.length ? token : "",
      policy,
      now: at,
      expect: { action: route.action, method: route.method, path: url.pathname, bodyDigest: await sha256Hex(raw), requestId },
    });
    context.actor_subject = verdict.subject;
    if (!verdict.ok) throw new Refusal(401, verdict.reason);
    const { claims } = verdict;
    const fresh = await db.prepare(`INSERT INTO desk_assertion_nonces (jti, expires_at, seen_at)
      VALUES (?, ?, ?) ON CONFLICT(jti) DO NOTHING`)
      .bind(claims.jti, new Date(claims.exp * 1000).toISOString(), at).run();
    if (Number(fresh?.meta?.changes) !== 1) throw new Refusal(401, "assertion-replayed");
    if (!timingSafeEqualString(claims.sub, policy.ownerSubject)) throw new Refusal(403, "not-owner");

    let body = {};
    if (route.method === "POST") {
      try { body = JSON.parse(raw); } catch { throw new Refusal(400, "invalid-request"); }
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Refusal(400, "invalid-request");
    }
    const result = await ACTIONS[route.action]({ db, deps, policy, body, at, context, audit, timeoutMs, claims });
    return privateJson({ ...result, request_id: requestId }, 200);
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

/**
 * Record that a legacy operator route was asked to deliver and refused. Best effort: the
 * refusal stands whether or not the trail is reachable.
 */
export async function recordLegacyTestDenial(db, { now = new Date() } = {}) {
  if (typeof db?.prepare !== "function") return false;
  try {
    await appendAudit(db, {
      at: new Date(now).toISOString(), action: "legacy-test", phase: "denial",
      outcome: "owner-authorization-required", request_id: `app-${crypto.randomUUID()}`,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * The team view: counts only. No actor, request id, receipt, version or review id leaves
 * through here, so it can sit behind the ordinary operator gate.
 */
export async function readDeskReleaseTeamSummary(db) {
  const decisions = (await db.prepare(`SELECT action, phase, outcome, COUNT(*) AS count, MAX(at) AS last_at
    FROM desk_release_audit GROUP BY action, phase, outcome ORDER BY action, phase, outcome`).all()).results || [];
  const reviews = (await db.prepare(`SELECT state, COUNT(*) AS count FROM desk_release_reviews
    GROUP BY state ORDER BY state`).all()).results || [];
  const chain = await verifyAuditChain(db);
  return {
    schema: DESK_RELEASE_SCHEMA,
    view: "team-summary",
    chain_intact: chain.ok,
    event_count: chain.count,
    decisions: decisions.map((row) => ({
      action: row.action, phase: row.phase, outcome: row.outcome, count: Number(row.count), last_at: row.last_at,
    })),
    reviews: reviews.map((row) => ({ state: row.state, count: Number(row.count) })),
  };
}
