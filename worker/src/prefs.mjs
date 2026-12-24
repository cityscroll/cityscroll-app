// GET|POST /prefs — preference center for an email account's watches.
//
// Auth: signed purpose token { sc: "prefs", e: email } (issued from digest footers
// and the manage link). No passwords. List / edit freq / keywords / pause / delete
// one watch, or unsubscribe all. Changes write to SUBS immediately; digests read
// SUBS on the next daily cron (~9am Eastern) — CUTOVER_COPY on every surface.
//
// GET  /prefs?token=…           HTML list + forms
// POST /prefs (form or JSON)    action=update|pause|unpause|delete|unsub_all

import { signToken, verifyToken } from "optin-token";
import { htmlPage } from "./lib/confirm_email.mjs";
import { describeFilter } from "./lib/confirm_email.mjs";
import { textQueryControlsHtml } from "../../site/watch_text_query_ui.mjs";
import { overActorLimit } from "./lib/meter.mjs";
import { normalizeEmail, redactEmail, ensureSubscriptionIdentity, emailSubIndexKey } from "./lib/subscriptions.mjs";
import { appendWatchLog, updateDetail, watchLabel, watchSnapshot } from "./lib/watchlog.mjs";
import { emailFromRequest } from "./session.mjs";
import {
  PREFS_SCOPE,
  PREFS_TOKEN_TTL_SECONDS,
  PREFS_MAX_WATCHES,
  CUTOVER_COPY,
  UNSUB_IMMEDIATE_COPY,
  HEARTBEAT_HELP_COPY,
  prefsPayload,
  isPrefsPayload,
  toPrefsWatchRow,
  applyWatchPatch,
  parsePrefsAction,
  companyAnswersView,
  withCompanyAnswerPatch,
} from "./lib/prefs.mjs";
import { cancelOwedItemsForWatch } from "./lib/digest_outbox.mjs";
import { reconcileWatchOwedMembership } from "./lib/watch_query_revision.mjs";

const MAX_PREFS_ATTEMPTS_PER_IP_DAY = 60;
const LEGACY_DOCUMENT_HOSTS = new Set(["api.cityscroll.org", "api.crol-list.org"]);

/** Issue a long-lived preference-center URL for digests / admin. */
export async function prefsLink(env, email) {
  if (!env.TOKEN_SECRET) return null;
  const token = await signToken(env.TOKEN_SECRET, prefsPayload(email), {
    ttlSeconds: PREFS_TOKEN_TTL_SECONDS,
  });
  const url = new URL("/prefs", "https://cityscroll.org");
  url.searchParams.set("token", token);
  return url.toString();
}

export async function issuePrefsCredential(env, email) {
  if (!env.TOKEN_SECRET || !email) return null;
  return signToken(env.TOKEN_SECRET, prefsPayload(email), {
    ttlSeconds: PREFS_TOKEN_TTL_SECONDS,
  });
}

export async function handlePrefs(req, env) {
  const url = new URL(req.url);
  if ((req.method === "GET" || req.method === "HEAD") && LEGACY_DOCUMENT_HOSTS.has(url.hostname)) {
    return Response.redirect(`https://cityscroll.org${url.pathname}${url.search}`, 301);
  }
  if (!env.TOKEN_SECRET || !env.SUBS) {
    return page("Unavailable", "This link isn't available right now.", 503);
  }

  const ip = req.headers.get("CF-Connecting-IP") || "";
  if (ip && await overActorLimit(env.SUBS, "prefs", ip, MAX_PREFS_ATTEMPTS_PER_IP_DAY)) {
    return page("Try again later", "Too many requests from this network. Please try again tomorrow.", 429);
  }

  if (req.method === "GET") {
    let credential = url.searchParams.get("token") || "";
    let email = await emailFromPrefsToken(env, credential);
    // A recognized email-link session may enter the preference center without a
    // second magic link. Mint the existing narrower prefs token into the forms;
    // POST authorization below remains prefs-token-only.
    if (!email) {
      email = normalizeEmail(await emailFromRequest(req, env));
      if (email) credential = await issuePrefsCredential(env, email);
    }
    if (!email) {
      return page("Link not valid", "This manage link is invalid or has expired. Use the link in a recent CityScroll email.", 400);
    }
    const watches = await listWatchesForEmail(env, email);
    return prefsHtmlResponse(email, watches, credential, null);
  }

  if (req.method === "POST") {
    let body = {};
    const ct = req.headers.get("content-type") || "";
    try {
      if (ct.includes("application/json")) {
        body = await req.json();
      } else if (ct.includes("application/x-www-form-urlencoded")) {
        // formData() is fine; also support raw urlencoded for test clients without FormData edge cases.
        const text = await req.text();
        body = Object.fromEntries(new URLSearchParams(text).entries());
      } else {
        try {
          const form = await req.formData();
          body = Object.fromEntries(form.entries());
        } catch {
          body = {};
        }
      }
    } catch {
      body = {};
    }
    // Token may be in query string (link + form post) or form/JSON body.
    const postToken = body.token || url.searchParams.get("token") || "";
    const email = await emailFromPrefsToken(env, postToken);
    if (!email) {
      return page("Link not valid", "This manage link is invalid or has expired.", 400);
    }

    const { action, key, patch } = parsePrefsAction(body);
    Object.assign(patch, withCompanyAnswerPatch(patch, body));
    const flash = await applyPrefsAction(env, email, action, key, patch);
    const watches = await listWatchesForEmail(env, email);
    const wantsJson = (req.headers.get("accept") || "").includes("application/json")
      || ct.includes("application/json");
    if (wantsJson) {
      return json({
        ok: !flash?.error,
        email: redactEmail(email),
        flash,
        cutover: CUTOVER_COPY,
        watches,
        submitted: flash?.submitted || null,
        watch: flash?.watch || null,
      }, flash?.error ? 400 : 200);
    }
    return prefsHtmlResponse(email, watches, postToken, flash);
  }

  return page("Method not allowed", "Use GET or POST.", 405);
}

async function emailFromPrefsToken(env, token) {
  if (!token) return null;
  const res = await verifyToken(env.TOKEN_SECRET, token);
  if (!res.valid || !isPrefsPayload(res.payload)) return null;
  return normalizeEmail(res.payload.e);
}

const KV_READ_BATCH_SIZE = 20;

async function readEmailSubIndex(env, email) {
  if (!env?.SUBS) return null;
  try {
    const idxKey = await emailSubIndexKey(email);
    const raw = await env.SUBS.get(idxKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return { idxKey, keys: [...new Set(parsed.filter((k) => typeof k === "string" && k.startsWith("sub:")))] };
  } catch {
    return null;
  }
}

/**
 * Append a new `sub:*` key to an existing per-email index.
 * If the index has not been materialized yet, leave it absent so the first read
 * scans all pre-existing watches and builds a complete index rather than a partial one.
 */
export async function addEmailSubIndex(env, email, subKey) {
  if (!env?.SUBS || !email || !subKey) return;
  try {
    const existing = await readEmailSubIndex(env, email);
    if (!existing) return;
    if (existing.keys.includes(subKey)) return;
    await env.SUBS.put(existing.idxKey, JSON.stringify([...existing.keys, subKey]));
  } catch { /* best-effort acceleration index */ }
}

export async function removeEmailSubIndex(env, email, subKey) {
  if (!env?.SUBS || !email || !subKey) return;
  try {
    const existing = await readEmailSubIndex(env, email);
    if (!existing) return;
    const next = existing.keys.filter((k) => k !== subKey);
    if (next.length === existing.keys.length) return;
    await env.SUBS.put(existing.idxKey, JSON.stringify(next));
  } catch { /* best-effort acceleration index */ }
}

async function clearEmailSubIndex(env, email) {
  if (!env?.SUBS || !email) return;
  try {
    const idxKey = await emailSubIndexKey(email);
    await env.SUBS.put(idxKey, "[]");
  } catch { /* best-effort */ }
}

async function hydrateWatchRow(env, keyName, want) {
  try {
    const raw = await env.SUBS.get(keyName);
    if (!raw) return { keyName, row: null, stale: true };
    const parsed = JSON.parse(raw);
    if (!parsed || normalizeEmail(parsed.email) !== want) {
      return { keyName, row: null, stale: true };
    }
    const { record, changed } = await ensureSubscriptionIdentity(parsed, keyName);
    if (changed) {
      try { await env.SUBS.put(keyName, JSON.stringify(record)); } catch { /* read remains compatible with minimal KV fixtures */ }
    }
    return { keyName, row: toPrefsWatchRow(record, keyName), stale: false };
  } catch {
    return { keyName, row: null, stale: false };
  }
}

export async function listWatchesForEmail(env, email) {
  const want = normalizeEmail(email);
  const out = [];
  if (!want || !env?.SUBS) return out;

  // Fast path: O(1) index lookup + parallel fetch of only this subscriber's watches.
  const indexed = await readEmailSubIndex(env, want);
  if (indexed) {
    const validKeys = [];
    let needsPrune = false;
    for (let i = 0; i < indexed.keys.length && out.length < PREFS_MAX_WATCHES; i += KV_READ_BATCH_SIZE) {
      const batch = indexed.keys.slice(i, i + KV_READ_BATCH_SIZE);
      const results = await Promise.all(batch.map((keyName) => hydrateWatchRow(env, keyName, want)));
      for (const item of results) {
        if (item.stale) {
          needsPrune = true;
          continue;
        }
        validKeys.push(item.keyName);
        if (item.row && out.length < PREFS_MAX_WATCHES) out.push(item.row);
      }
    }
    if (needsPrune) {
      try { await env.SUBS.put(indexed.idxKey, JSON.stringify(validKeys)); } catch { /* best-effort */ }
    }
    out.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
    return out;
  }

  // Cold path (pre-migration email): scan in parallel batches and persist the complete index.
  const discoveredKeys = [];
  let cursor;
  let scanComplete = false;
  try {
    do {
      const res = await env.SUBS.list({ prefix: "sub:", cursor });
      const keyNames = (res.keys || []).map((k) => k.name);
      for (let i = 0; i < keyNames.length; i += KV_READ_BATCH_SIZE) {
        const batch = keyNames.slice(i, i + KV_READ_BATCH_SIZE);
        const results = await Promise.all(batch.map((keyName) => hydrateWatchRow(env, keyName, want)));
        for (const item of results) {
          if (item.row) {
            discoveredKeys.push(item.keyName);
            if (out.length < PREFS_MAX_WATCHES) out.push(item.row);
          }
        }
      }
      cursor = res.list_complete ? null : res.cursor;
    } while (cursor);
    scanComplete = true;
  } catch {
    return out;
  }
  if (scanComplete) {
    try {
      const idxKey = await emailSubIndexKey(want);
      await env.SUBS.put(idxKey, JSON.stringify(discoveredKeys));
    } catch { /* minimal read-only KV fixtures may not implement put */ }
  }
  out.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
  return out;
}

async function applyPrefsAction(env, email, action, key, patch) {
  const want = normalizeEmail(email);

  if (action === "list" || action === "") {
    return { message: "Your watches." };
  }

  if (action === "unsub_all") {
    const deleted = await deleteAllForEmail(env, want);
    return {
      message: deleted
        ? `Removed ${deleted} watch${deleted === 1 ? "" : "es"}. Unsubscribe took effect immediately — you will get no further digests for this address.`
        : "No watches found for this address.",
    };
  }

  if (!key) return { error: "Missing watch key." };

  // Ownership: load and verify email match before any mutation.
  let raw;
  try { raw = await env.SUBS.get(key); } catch { raw = null; }
  if (!raw) {
    if (action === "delete") return { message: "That watch was already removed." };
    return { error: "Watch not found." };
  }
  let record;
  try { record = JSON.parse(raw); } catch { return { error: "Watch record is unreadable." }; }
  if (normalizeEmail(record.email) !== want) {
    return { error: "That watch does not belong to this address." };
  }
  // Backfill before any preference mutation so a legacy record cannot acquire an
  // identity that changes when its mutable filter is edited.
  record = (await ensureSubscriptionIdentity(record, key)).record;

  if (action === "delete") {
    const label = watchLabel(record) || record.label;
    try {
      const { removeExactMatterWatch } = await import("./lib/council_matter_watch_activation.mjs");
      await removeExactMatterWatch(env, record);
    } catch { /* removal still deletes the saved watch */ }
    if (env.DB && record.watch_id) {
      try {
        await cancelOwedItemsForWatch(env.DB, { watchId: record.watch_id, reason: "cancelled:watch-removed" });
      } catch { /* SUBS delete still proceeds */ }
    }
    try { await env.SUBS.delete(key); } catch { /* idempotent */ }
    await removeEmailSubIndex(env, record.email, key);
    await appendWatchLog(env, {
      action, email: record.email, subKey: key, lens: record.lens,
      label, freq: record.freq, source: "prefs",
    });
    return { message: `Watch removed. ${UNSUB_IMMEDIATE_COPY}` };
  }

  if (action === "pause") {
    const applied = applyWatchPatch(record, { paused: true });
    if (!applied.ok) return { error: applied.reason };
    await env.SUBS.put(key, JSON.stringify(applied.record));
    await appendWatchLog(env, {
      action, email: record.email, subKey: key, lens: record.lens,
      label: watchLabel(record) || record.label, freq: record.freq, source: "prefs",
    });
    return { message: `Watch paused. No matches from it until you unpause. ${CUTOVER_COPY}` };
  }

  if (action === "unpause") {
    const applied = applyWatchPatch(record, { paused: false });
    if (!applied.ok) return { error: applied.reason };
    await env.SUBS.put(key, JSON.stringify(applied.record));
    await appendWatchLog(env, {
      action, email: record.email, subKey: key, lens: record.lens,
      label: watchLabel(record) || record.label, freq: record.freq, source: "prefs",
    });
    return { message: `Watch active again. ${CUTOVER_COPY}` };
  }

  if (action === "update") {
    const applied = applyWatchPatch(record, patch);
    if (!applied.ok) {
      return {
        error: applied.reason || "Invalid update.",
        submitted: patch,
        watch: toPrefsWatchRow(record, key),
        key,
      };
    }
    const before = watchSnapshot(record);
    const after = watchSnapshot(applied.record);
    try {
      await env.SUBS.put(key, JSON.stringify(applied.record));
    } catch {
      return {
        error: "Could not save. Your edit is still here — try again.",
        submitted: patch,
        watch: toPrefsWatchRow(record, key),
        key,
      };
    }
    if (applied.queryRevisionChanged && env.DB && applied.record.watch_id) {
      try {
        await reconcileWatchOwedMembership(env.DB, {
          watch: applied.record,
          now: new Date().toISOString(),
        });
      } catch { /* next digest cutoff still re-reads the saved expression */ }
    }
    await appendWatchLog(env, {
      action, email: record.email, subKey: key, lens: applied.record.lens,
      label: watchLabel(applied.record) || applied.record.label,
      freq: applied.record.freq,
      detail: updateDetail(record, applied.record),
      before,
      after,
      source: "prefs",
    });
    return {
      message: `Updated: ${describeFilter(applied.record.lens, applied.record.filter)} · ${applied.record.freq}. ${CUTOVER_COPY}`,
    };
  }

  return { error: `Unknown action: ${action}` };
}

async function deleteAllForEmail(env, email) {
  const want = normalizeEmail(email);
  let deleted = 0;
  let cursor;
  const keys = [];
  try {
    do {
      const res = await env.SUBS.list({ prefix: "sub:", cursor });
      for (const k of res.keys) {
        try {
          const v = JSON.parse(await env.SUBS.get(k.name));
          if (v && normalizeEmail(v.email) === want) keys.push(k.name);
        } catch { /* skip */ }
      }
      cursor = res.list_complete ? null : res.cursor;
    } while (cursor);
    for (const k of keys) {
      try {
        const raw = await env.SUBS.get(k);
        const record = raw ? JSON.parse(raw) : null;
        const label = watchLabel(record) || record?.label;
        await env.SUBS.delete(k);
        deleted++;
        await appendWatchLog(env, {
          action: "unsub_all", email: record?.email || want, subKey: k,
          lens: record?.lens, label, freq: record?.freq, source: "prefs",
        });
      } catch { /* continue */ }
    }
    await clearEmailSubIndex(env, want);
  } catch { /* partial */ }
  return deleted;
}

function companyAnswersSection(watch, token, esc) {
  const view = companyAnswersView(watch.companyAnswers);
  if (!view) return "";
  const profile = view.canonical.profile;
  const certification = profile.certification == null ? "" : profile.certification;
  const selected = (value) => view.canonical.floor === value ? " selected" : "";
  const certSelected = (value) => certification === value ? " selected" : "";
  const item = (pair) => `<li style="margin:0 0 4px"><b>${esc(pair[0])}:</b> ${esc(pair[1])}</li>`;
  const lines = `${item(view.lines[0])}${item(view.lines[1])}${item(view.lines[2])}${item(view.lines[3])}${item(view.lines[4])}${item(view.lines[5])}`;
  return `
      <section data-company-answers="stored" style="margin:0 0 12px;padding:10px 12px;border:1px solid #dde1e7;border-radius:8px;background:#f6f7f9;max-width:100%;overflow-wrap:anywhere">
    <p style="margin:0 0 6px;font-weight:bold">${esc(view.fitLine)}</p>
    <ul style="margin:0 0 10px;padding-left:18px">${lines}</ul>
    <form method="POST" action="" style="margin:0 0 8px">
      <input type="hidden" name="token" value="${esc(token)}" />
      <input type="hidden" name="key" value="${esc(watch.key)}" />
      <input type="hidden" name="action" value="update" />
      <p style="margin:0 0 8px;font-size:13px;color:#5b6470">Change the company answers kept with this watch.</p>
      <label style="display:block;font-size:13px;color:#5b6470;margin-bottom:4px">Fits to send</label>
      <select name="ca_floor" style="max-width:100%;padding:8px;margin-bottom:8px;border:1px solid #dde1e7;border-radius:6px;font:15px system-ui">
        <option value="possible"${selected("possible")}>Possible fits and Strong fits</option>
        <option value="strong"${selected("strong")}>Strong fits</option>
      </select>
      <label style="display:block;font-size:13px;color:#5b6470;margin-bottom:4px">Work</label>
      <input name="ca_work" value="${esc(profile.work)}" style="width:100%;box-sizing:border-box;padding:8px;margin-bottom:8px;border:1px solid #dde1e7;border-radius:6px;font:15px system-ui" />
      <label style="display:block;font-size:13px;color:#5b6470;margin-bottom:4px">Places (comma-separated)</label>
      <input name="ca_places" value="${esc(profile.places.join(", "))}" style="width:100%;box-sizing:border-box;padding:8px;margin-bottom:8px;border:1px solid #dde1e7;border-radius:6px;font:15px system-ui" />
      <label style="display:block;font-size:13px;color:#5b6470;margin-bottom:4px">Response days</label>
      <input name="ca_days" inputmode="numeric" value="${esc(profile.days)}" style="width:100%;box-sizing:border-box;padding:8px;margin-bottom:8px;border:1px solid #dde1e7;border-radius:6px;font:15px system-ui" />
      <label style="display:block;font-size:13px;color:#5b6470;margin-bottom:4px">Priority: work</label>
      <input name="ca_priority_work" inputmode="numeric" value="${esc(profile.priorities.work)}" style="width:100%;box-sizing:border-box;padding:8px;margin-bottom:8px;border:1px solid #dde1e7;border-radius:6px;font:15px system-ui" />
      <label style="display:block;font-size:13px;color:#5b6470;margin-bottom:4px">Priority: response time</label>
      <input name="ca_priority_response" inputmode="numeric" value="${esc(profile.priorities.response)}" style="width:100%;box-sizing:border-box;padding:8px;margin-bottom:8px;border:1px solid #dde1e7;border-radius:6px;font:15px system-ui" />
      <label style="display:block;font-size:13px;color:#5b6470;margin-bottom:4px">Priority: location</label>
      <input name="ca_priority_location" inputmode="numeric" value="${esc(profile.priorities.location)}" style="width:100%;box-sizing:border-box;padding:8px;margin-bottom:8px;border:1px solid #dde1e7;border-radius:6px;font:15px system-ui" />
      <label style="display:block;font-size:13px;color:#5b6470;margin-bottom:4px">Priority: M/WBE certification</label>
      <input name="ca_priority_mwbe" inputmode="numeric" value="${esc(profile.priorities.mwbe)}" style="width:100%;box-sizing:border-box;padding:8px;margin-bottom:8px;border:1px solid #dde1e7;border-radius:6px;font:15px system-ui" />
      <label style="display:block;font-size:13px;color:#5b6470;margin-bottom:4px">Certification</label>
      <select name="ca_certification" style="max-width:100%;padding:8px;margin-bottom:8px;border:1px solid #dde1e7;border-radius:6px;font:15px system-ui">
        <option value=""${certSelected("")}>Not stated</option>
        <option value="yes"${certSelected("yes")}>Certified</option>
        <option value="applying"${certSelected("applying")}>Applying</option>
        <option value="no"${certSelected("no")}>Not certified</option>
      </select>
      <label style="display:block;font-size:13px;color:#5b6470;margin-bottom:4px">City categories (comma-separated codes)</label>
      <input name="ca_categories" value="${esc(profile.categories.join(", "))}" style="width:100%;box-sizing:border-box;padding:8px;margin-bottom:8px;border:1px solid #dde1e7;border-radius:6px;font:15px system-ui" />
      <button type="submit" style="font:600 14px system-ui;background:#1a44e0;color:#fff;border:0;border-radius:6px;padding:8px 14px;cursor:pointer">Save company answers</button>
    </form>
    <form method="POST" action="" style="margin:0">
      <input type="hidden" name="token" value="${esc(token)}" />
      <input type="hidden" name="key" value="${esc(watch.key)}" />
      <input type="hidden" name="action" value="update" />
      <input type="hidden" name="company_answers" value="all" />
      <button type="submit" style="font:600 13px system-ui;background:#f6f7f9;border:1px solid #dde1e7;border-radius:6px;padding:6px 12px;cursor:pointer">Send all search matches</button>
    </form>
  </section>`;
}

function prefsHtmlResponse(email, watches, token, flash) {
  const esc = (s) => String(s == null ? "" : s).replace(/[<>&"]/g, (c) =>
    ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]));
  const flashHtml = flash
    ? `<p style="padding:10px 12px;border-radius:8px;background:${flash.error ? "#fdeaec" : "#e7f4ec"};color:#12181f">${esc(flash.error || flash.message)}</p>`
    : "";
  const rows = (watches || []).map((w) => {
    const submitted = flash?.key === w.key ? flash.submitted : null;
    const submittedKeywords = submitted?.keywords
      ? (Array.isArray(submitted.keywords) ? submitted.keywords.join(", ") : String(submitted.keywords))
      : (typeof submitted?.filter?.keywords === "string" ? submitted.filter.keywords : (
        Array.isArray(submitted?.filter?.keywords) ? submitted.filter.keywords.join(", ") : null
      ));
    const kw = submittedKeywords != null
      ? submittedKeywords
      : (Array.isArray(w.filter?.keywords) ? w.filter.keywords.join(", ") : "");
    const status = w.paused
      ? `<span style="color:#a42;font-weight:bold">paused</span>`
      : `<span style="color:#2a6">active</span>`;
    return `<div style="border:1px solid #dde1e7;border-radius:10px;padding:14px 16px;margin:0 0 14px;background:#ffffff;text-align:left">
      <div style="font-family:system-ui;font-size:13px;color:#5b6470;margin-bottom:4px">${esc(w.lens || "?")} · ${status} · ${esc(w.freq)}</div>
      <div style="font-weight:bold;margin-bottom:10px">${esc(w.query)}</div>${companyAnswersSection(w, token, esc)}
      <form method="POST" action="" style="margin:0 0 8px">
        <input type="hidden" name="token" value="${esc(token)}" />
        <input type="hidden" name="key" value="${esc(w.key)}" />
        <input type="hidden" name="action" value="update" />
        <label style="display:block;font-size:13px;color:#5b6470;margin-bottom:4px">Keywords (comma-separated)</label>
        <input name="keywords" value="${esc(w.filter?.text_query ? "" : kw)}" style="width:100%;box-sizing:border-box;padding:8px;margin-bottom:8px;border:1px solid #dde1e7;border-radius:6px;font:15px system-ui" />
        ${textQueryControlsHtml({ lens: w.lens, filter: w.filter || {}, open: Boolean(w.filter?.text_query) })}
        <label style="display:block;font-size:13px;color:#5b6470;margin-bottom:4px">Frequency</label>
        <select name="freq" style="padding:8px;margin-bottom:10px;border:1px solid #dde1e7;border-radius:6px;font:15px system-ui">
          <option value="daily"${w.freq === "daily" ? " selected" : ""}>daily</option>
          <option value="weekly"${w.freq === "weekly" ? " selected" : ""}>weekly</option>
        </select>
        <div>
          <button type="submit" style="font:600 14px system-ui;background:#1a44e0;color:#fff;border:0;border-radius:6px;padding:8px 14px;cursor:pointer">Save</button>
        </div>
      </form>
      <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:6px">
        <form method="POST" action="" style="margin:0">
          <input type="hidden" name="token" value="${esc(token)}" />
          <input type="hidden" name="key" value="${esc(w.key)}" />
          <input type="hidden" name="action" value="${w.paused ? "unpause" : "pause"}" />
          <button type="submit" style="font:600 13px system-ui;background:#f6f7f9;border:1px solid #dde1e7;border-radius:6px;padding:6px 12px;cursor:pointer">${w.paused ? "Unpause" : "Pause"}</button>
        </form>
        <form method="POST" action="" style="margin:0" onsubmit="return confirm('Remove this watch?');">
          <input type="hidden" name="token" value="${esc(token)}" />
          <input type="hidden" name="key" value="${esc(w.key)}" />
          <input type="hidden" name="action" value="delete" />
          <button type="submit" style="font:600 13px system-ui;background:#f6f7f9;border:1px solid #dde1e7;border-radius:6px;padding:6px 12px;cursor:pointer;color:#1a44e0">Delete watch</button>
        </form>
      </div>
    </div>`;
  }).join("");

  const empty = !(watches && watches.length)
    ? `<p style="color:#5b6470">No active watches for this address. Subscribe again on <a href="https://cityscroll.org">cityscroll.org</a>.</p>`
    : "";

  const body = `
    ${flashHtml}
    <p style="color:#5b6470;font-size:14px;text-align:left">${esc(CUTOVER_COPY)}</p>
    <p style="color:#5b6470;font-size:13px;text-align:left">${esc(UNSUB_IMMEDIATE_COPY)}</p>
    <p style="color:#5b6470;font-size:13px;text-align:left">${esc(HEARTBEAT_HELP_COPY)}</p>
    <p style="color:#5b6470;font-size:13px;text-align:left">Account: <b>${esc(redactEmail(email))}</b> · ${watches.length} watch${watches.length === 1 ? "" : "es"}</p>
    ${empty}
    ${rows}
    ${watches.length ? `
    <form method="POST" action="" style="margin-top:20px;padding-top:16px;border-top:1px solid #dde1e7" onsubmit="return confirm('Unsubscribe ALL watches for this address?');">
      <input type="hidden" name="token" value="${esc(token)}" />
      <input type="hidden" name="action" value="unsub_all" />
      <button type="submit" style="font:600 14px system-ui;background:transparent;border:1px solid #1a44e0;color:#1a44e0;border-radius:6px;padding:8px 14px;cursor:pointer">Unsubscribe all watches</button>
      <p style="color:#5b6470;font-size:12px;margin:8px 0 0">${esc(UNSUB_IMMEDIATE_COPY)}</p>
    </form>` : ""}
  `;

  return new Response(htmlPage("Manage your watches", body), {
    status: flash?.error?.startsWith("judge-") ? 400 : 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function page(title, message, status) {
  return new Response(htmlPage(title, message), {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function json(obj, status) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// Re-export for tests / digest footers.
export { PREFS_SCOPE, CUTOVER_COPY, UNSUB_IMMEDIATE_COPY, HEARTBEAT_HELP_COPY, prefsPayload, isPrefsPayload };
