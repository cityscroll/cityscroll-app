// Pure helpers for the preference center (magic-link watch management).
//
// Auth is a purpose-scoped optin-token: { sc: "prefs", e: <email> }.
// Edits write immediately to SUBS KV; delivery reads SUBS on the next daily cron
// (~13:00 UTC / ~9am Eastern) — document that cutover on every prefs surface.
//
// No passwords / full accounts — identity comes from the signed email link.

import { normalizeEmail, redactEmail, FREQS, SUPPORTED_LANGS } from "./subscriptions.mjs";
import { admitTextQuery, admitWatchJudge, publicWatchFilter, sanitize } from "./filter.mjs";
import { describeFilter, htmlPage } from "./confirm_email.mjs";
import { stampWatchQueryRevision } from "./watch_query_revision.mjs";
import { canonicalWatchJudge } from "./watch_row_judge.mjs";
import { parseTextQueryControlParams, watchFilterFromTextQueryControls, textQueryControlsHtml } from "../../../site/watch_text_query_ui.mjs";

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
function wholeNumber(value) {
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return value;
}

function pushTrimmed(parts, index, out) {
  if (index >= parts.length) return;
  const trimmed = String(parts[index] ?? "").trim();
  if (trimmed) out.push(trimmed);
}

function commaList(value) {
  if (Array.isArray(value)) return value;
  const parts = String(value ?? "").split(",");
  const out = [];
  pushTrimmed(parts, 0, out);
  pushTrimmed(parts, 1, out);
  pushTrimmed(parts, 2, out);
  pushTrimmed(parts, 3, out);
  pushTrimmed(parts, 4, out);
  pushTrimmed(parts, 5, out);
  pushTrimmed(parts, 6, out);
  pushTrimmed(parts, 7, out);
  pushTrimmed(parts, 8, out);
  pushTrimmed(parts, 9, out);
  pushTrimmed(parts, 10, out);
  pushTrimmed(parts, 11, out);
  pushTrimmed(parts, 12, out);
  pushTrimmed(parts, 13, out);
  pushTrimmed(parts, 14, out);
  pushTrimmed(parts, 15, out);
  pushTrimmed(parts, 16, out);
  pushTrimmed(parts, 17, out);
  pushTrimmed(parts, 18, out);
  pushTrimmed(parts, 19, out);
  return out;
}

/** Fold company-answer form fields into a preference patch. */
export function withCompanyAnswerPatch(patch, body = {}) {
  const next = { ...patch, filter: patch.filter ? { ...patch.filter } : patch.filter };
  if (body.company_answers === "all") {
    next.omitCompanyAnswers = true;
    return next;
  }
  if (body.ca_floor != null || body.ca_work != null || body.ca_places != null || body.ca_days != null
    || body.ca_priority_work != null || body.ca_priority_response != null || body.ca_priority_location != null
    || body.ca_priority_mwbe != null || body.ca_certification != null || body.ca_categories != null) {
    next.filter = { ...(next.filter || {}), judge: companyAnswersFromForm(body) };
  }
  return next;
}

/** Plain-language view of stored company answers. Null when the watch has none. */
export function companyAnswersView(judge) {
  const canonical = canonicalWatchJudge(judge);
  if (!canonical) return null;
  const { floor, profile } = canonical;
  const certification = profile.certification == null
    ? "Not stated"
    : profile.certification === "yes"
      ? "Certified"
      : profile.certification === "applying"
        ? "Applying"
        : "Not certified";
  return {
    canonical,
    fitLine: floor === "strong"
      ? "Sends Strong fits."
      : "Sends Possible fits and Strong fits.",
    lines: [
      ["Work", profile.work || "None"],
      ["Places", profile.places.length ? profile.places.join(", ") : "None"],
      ["Response days", String(profile.days)],
      ["Priorities", `Work ${profile.priorities.work}, Response time ${profile.priorities.response}, Location ${profile.priorities.location}, M/WBE certification ${profile.priorities.mwbe}`],
      ["Certification", certification],
      ["City categories", profile.categories.length ? profile.categories.join(", ") : "None"],
    ],
  };
}

export function companyAnswersFromForm(body = {}) {
  const certification = body.ca_certification == null || body.ca_certification === "" || body.ca_certification === "none"
    ? null
    : body.ca_certification;
  return {
    floor: body.ca_floor,
    profile: {
      work: typeof body.ca_work === "string" ? body.ca_work : "",
      places: commaList(body.ca_places),
      days: wholeNumber(body.ca_days),
      priorities: {
        work: wholeNumber(body.ca_priority_work),
        response: wholeNumber(body.ca_priority_response),
        location: wholeNumber(body.ca_priority_location),
        mwbe: wholeNumber(body.ca_priority_mwbe),
      },
      certification,
      categories: commaList(body.ca_categories),
    },
  };
}

export function toPrefsWatchRow(sub, key) {
  if (!sub || typeof sub !== "object") return null;
  const k = key || sub.key || null;
  if (!k) return null;
  const lens = sub.lens || null;
  const filter = sub.filter || {};
  const companyAnswers = canonicalWatchJudge(filter.judge);
  const row = {
    key: k,
    lens,
    filter: publicWatchFilter(filter),
    query: describeFilter(lens, publicWatchFilter(filter)),
    freq: FREQS.includes(sub.freq) ? sub.freq : "daily",
    lang: SUPPORTED_LANGS.includes(sub.lang) ? sub.lang : "en",
    paused: !!sub.paused,
    createdAt: sub.createdAt || null,
    channel: sub.channel || "email",
  };
  if (companyAnswers) row.companyAnswers = companyAnswers;
  return row;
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
  const omitCompanyAnswers = patch.omitCompanyAnswers === true;
  if ((patch.filter != null && typeof patch.filter === "object") || omitCompanyAnswers) {
    const lens = next.lens;
    if (!lens) return { ok: false, reason: "bad-lens" };
    // Merge into existing filter so partial keyword edits work, then sanitize.
    // A merge that produces a text_query (new or carried over from the saved
    // watch) must pass admission first: rejecting the patch keeps the prior
    // persisted watch instead of silently dropping the expression — sanitize
    // alone would convert a precise watch into an unfiltered one.
    // Switching a watch to all search matches removes the stored company answers.
    const merged = { ...(next.filter || {}), ...(patch.filter || {}) };
    if (omitCompanyAnswers) delete merged.judge;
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
  if (patch.filter != null || omitCompanyAnswers || Array.isArray(patch.keywords)) {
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

/**
 * Stored company answers block for one watch row on the manage page. Kept in
 * this dependency-free module so browser journeys can render the page without
 * the optin-token package (imported only by the request handler).
 */
export function companyAnswersSection(watch, token, esc) {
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

/** Rendered manage page: watch cards (incl. company answers) + unsubscribe-all. */
export function prefsHtmlResponse(email, watches, token, flash) {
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
