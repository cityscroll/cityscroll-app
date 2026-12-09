// /unsubscribe?token=… — removes one watch or all watches for an email.
//
// Token shapes (optin-token):
//   { k: <KV key> }           — per-watch (digest footer List-Unsubscribe)
//   { all: 1, e: <email> }    — all watches for that account (preference center / rollup footer)
//
// GET → HTML page; POST → RFC 8058 List-Unsubscribe-Post one-click (empty 200).
// Idempotent: deleting an already-gone key is fine.

import { verifyToken } from "optin-token";
import { htmlPage } from "./lib/confirm_email.mjs";
import { normalizeEmail, emailSubIndexKey } from "./lib/subscriptions.mjs";
import { removeEmailSubIndex } from "./prefs.mjs";
import { appendWatchLog, watchLabel } from "./lib/watchlog.mjs";

export async function handleUnsubscribe(req, env) {
  const oneClick = req.method === "POST";
  if (!env.TOKEN_SECRET || !env.SUBS) {
    return oneClick ? new Response(null, { status: 503 }) : page("Unavailable", "This link isn't available right now.", 503);
  }

  const token = new URL(req.url).searchParams.get("token") || "";
  const res = await verifyToken(env.TOKEN_SECRET, token);
  if (!res.valid || !res.payload) {
    return oneClick ? new Response(null, { status: 400 }) : page("Link not valid", "This unsubscribe link is invalid or has expired.", 400);
  }

  const payload = res.payload;

  // Account-level: unsubscribe every watch for this email.
  if (payload.all === 1 || payload.all === true) {
    const email = normalizeEmail(payload.e);
    if (!email || !email.includes("@")) {
      return oneClick ? new Response(null, { status: 400 }) : page("Link not valid", "This unsubscribe link is invalid or has expired.", 400);
    }
    const n = await deleteAllForEmail(env, email);
    return oneClick
      ? new Response(null, { status: 200 })
      : page(
        "Unsubscribed",
        n
          ? `You're off all CityScroll alerts for this address (${n} watch${n === 1 ? "" : "es"} removed). This took effect immediately. You can re-subscribe any time on cityscroll.org.`
          : "No alerts were active for this address. You can re-subscribe any time on cityscroll.org.",
        200,
      );
  }

  const key = payload.k;
  if (typeof key !== "string" || !key.startsWith("sub:")) {
    return oneClick ? new Response(null, { status: 400 }) : page("Link not valid", "This unsubscribe link is invalid or has expired.", 400);
  }

  let record = null;
  try {
    const raw = await env.SUBS.get(key);
    if (raw) record = JSON.parse(raw);
  } catch { /* logging is best effort */ }
  const label = watchLabel(record) || record?.label;
  if (record) {
    try {
      const { removeExactMatterWatch } = await import("./lib/council_matter_watch_activation.mjs");
      await removeExactMatterWatch(env, record);
    } catch { /* still delete the saved watch */ }
  }
  try { await env.SUBS.delete(key); } catch { /* idempotent: ignore */ }
  if (record?.email) {
    await removeEmailSubIndex(env, record.email, key);
    await appendWatchLog(env, {
      action: "unsubscribe", email: record.email, subKey: key, lens: record.lens,
      label, freq: record.freq, source: "unsubscribe",
    });
  }

  return oneClick
    ? new Response(null, { status: 200 })
    : page("Unsubscribed", "You're off that alert. This took effect immediately. You can re-subscribe any time on cityscroll.org.", 200);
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
          lens: record?.lens, label, freq: record?.freq, source: "unsubscribe",
        });
      } catch { /* continue */ }
    }
    try {
      const idxKey = await emailSubIndexKey(want);
      await env.SUBS.put(idxKey, "[]");
    } catch { /* best-effort */ }
  } catch { /* partial */ }
  return deleted;
}

function page(title, message, status) {
  return new Response(htmlPage(title, message), { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}
