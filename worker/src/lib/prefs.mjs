// Pure helpers for the preference center (magic-link watch management).
//
// Auth is a purpose-scoped optin-token: { sc: "prefs", e: <email> }.
// Edits write immediately to SUBS KV; delivery reads SUBS on the next daily cron
// (~13:00 UTC / ~9am Eastern) — document that cutover on every prefs surface.
//
// No passwords / full accounts — identity comes from the signed email link.

import { normalizeEmail, FREQS, SUPPORTED_LANGS } from "./subscriptions.mjs";
import { admitTextQuery, admitWatchJudge, publicWatchFilter, sanitize } from "./filter.mjs";
import { describeFilter } from "./confirm_email.mjs";
import { stampWatchQueryRevision } from "./watch_query_revision.mjs";
import { parseTextQueryControlParams, watchFilterFromTextQueryControls } from "../../../site/watch_text_query_ui.mjs";

export const PREFS_SCOPE = "prefs";
/** Preference-center link lifetime (~60 days — same order as unsubscribe links). */
export const PREFS_TOKEN_TTL_SECONDS = 60 * 24 * 3600;
/** Max watches listed/edited in one prefs session (denial-of-wallet / page size). */
export const PREFS_MAX_WATCHES = 40;

/** Pref edits land in SUBS immediately; digests read SUBS on the next cron. */
export const CUTOVER_COPY =
  "Changes apply to the next digest (about 9am Eastern).";

/** Unsubscribe removes watches immediately (not gated on the next digest). */
export const UNSUB_IMMEDIATE_COPY =
  "Unsubscribe takes effect immediately.";

/** Documented heartbeat contract for daily watches (not user-tunable without product OK). */
export const HEARTBEAT_HELP_COPY =
  "If a daily watch is quiet for 14 days, we send a still-watching note so silence never looks like an outage.";

export function prefsPayload(email) {
  return { e: normalizeEmail(email), sc: PREFS_SCOPE };
}

export function isPrefsPayload(payload) {
  if (!payload || typeof payload !== "object") return false;
  if (payload.sc !== PREFS_SCOPE) return false;
  const e = normalizeEmail(payload.e);
  return e.length > 0 && e.includes("@");
}

/**
 * Shape one SUBS record for the preference center (no secrets).
 * key is required for edit/delete actions.
 */
export function toPrefsWatchRow(sub, key) {
  if (!sub || typeof sub !== "object") return null;
  const k = key || sub.key || null;
  if (!k) return null;
  const lens = sub.lens || null;
  const filter = sub.filter || {};
  return {
    key: k,
    lens,
    filter: publicWatchFilter(filter),
    query: describeFilter(lens, filter),
    freq: FREQS.includes(sub.freq) ? sub.freq : "daily",
    lang: SUPPORTED_LANGS.includes(sub.lang) ? sub.lang : "en",
    paused: !!sub.paused,
    createdAt: sub.createdAt || null,
    channel: sub.channel || "email",
  };
}

/**
 * Apply a preference-center patch to a stored subscription record.
 * Returns { ok, record } or { ok:false, reason }.
 *
 * Allowed fields: freq, paused, filter (re-sanitized for the existing lens),
 * lang. Email and lens are immutable here (lens change = new watch via signup).
 */
export function applyWatchPatch(record, patch = {}) {
  if (!record || typeof record !== "object") return { ok: false, reason: "missing" };
  const next = { ...record };
  if (patch.freq != null) {
    if (!FREQS.includes(patch.freq)) return { ok: false, reason: "bad-freq" };
    next.freq = patch.freq;
  }
  if (patch.paused != null) {
    next.paused = !!patch.paused;
  }
  if (patch.lang != null) {
    next.lang = SUPPORTED_LANGS.includes(patch.lang) ? patch.lang : "en";
  }
  if (patch.filter != null && typeof patch.filter === "object") {
    const lens = next.lens;
    if (!lens) return { ok: false, reason: "bad-lens" };
    // Merge into existing filter so partial keyword edits work, then sanitize.
    // A merge that produces a text_query (new or carried over from the saved
    // watch) must pass admission first: rejecting the patch keeps the prior
    // persisted watch instead of silently dropping the expression — sanitize
    // alone would convert a precise watch into an unfiltered one.
    const merged = { ...(next.filter || {}), ...patch.filter };
    const judge = admitWatchJudge(lens, merged);
    if (!judge.ok) return judge;
    const admission = admitTextQuery(lens, merged);
    if (!admission.ok) return { ok: false, reason: `text-query-${admission.code}` };
    next.filter = sanitize(lens, merged);
    if (admission.canonical) next.filter.text_query = admission.canonical;
    else delete next.filter.text_query;
  }
  // Keyword-only convenience: { keywords: [...] } without full filter object.
  if (Array.isArray(patch.keywords) && next.lens) {
    const merged = { ...(next.filter || {}), keywords: patch.keywords };
    const admission = admitTextQuery(next.lens, merged);
    if (!admission.ok) return { ok: false, reason: `text-query-${admission.code}` };
    next.filter = sanitize(next.lens, merged);
    if (admission.canonical) next.filter.text_query = admission.canonical;
    else delete next.filter.text_query;
  }
  let queryRevisionChanged = false;
  if (patch.filter != null || Array.isArray(patch.keywords)) {
    const stamped = stampWatchQueryRevision(next);
    Object.assign(next, { query_revision: stamped.record.query_revision });
    if (!stamped.record.query_revision) delete next.query_revision;
    queryRevisionChanged = stamped.changed;
  }
  return { ok: true, record: next, queryRevisionChanged };
}

/**
 * Parse a preference-center form/JSON action body.
 * action: list | update | pause | unpause | delete | unsub_all
 */
export function parsePrefsAction(body = {}) {
  const action = String(body.action || "list").toLowerCase();
  const key = typeof body.key === "string" && body.key.startsWith("sub:") ? body.key : null;
  const patch = {};
  if (body.freq != null) patch.freq = body.freq;
  if (body.paused != null) patch.paused = body.paused === true || body.paused === "true" || body.paused === "1";
  if (body.lang != null) patch.lang = body.lang;
  if (body.filter != null) {
    if (typeof body.filter === "object") patch.filter = body.filter;
    else if (typeof body.filter === "string") {
      try { patch.filter = JSON.parse(body.filter); } catch { /* keep keywords-only */ }
    }
  }
  if (body.text_query != null) {
    let expression = body.text_query;
    if (typeof expression === "string") {
      try { expression = JSON.parse(expression); } catch { expression = null; }
    }
    if (expression && typeof expression === "object") {
      patch.filter = { ...(patch.filter || {}), text_query: expression };
    }
  }
  const tqKeys = Object.keys(body || {}).filter((key) => String(key).startsWith("tq_"));
  if (tqKeys.length) {
    const params = new URLSearchParams();
    for (const key of tqKeys) params.set(key, String(body[key] ?? ""));
    const built = watchFilterFromTextQueryControls({
      lens: "money",
      filter: patch.filter || {},
      keyword: typeof body.keywords === "string" ? body.keywords.split(/[,/]/)[0] : "",
      controls: parseTextQueryControlParams(params),
      structuredScope: true,
    });
    if (built.usedTextQuery && built.textQuery) {
      patch.filter = { ...(patch.filter || {}), ...built.filter };
      delete patch.keywords;
    }
  }
  if (body.keywords != null) {
    // Accept comma-separated string or array.
    if (typeof body.keywords === "string") {
      patch.keywords = body.keywords.split(/[,/]/).map((s) => s.trim()).filter(Boolean);
    } else if (Array.isArray(body.keywords)) {
      patch.keywords = body.keywords;
    }
  }
  return { action, key, patch };
}
