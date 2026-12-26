// /prefs and /prefs/ route: the "Your alerts" page for a reader without a
// working manage link, in front of the existing preference center.
//
// A valid prefs token or a recognized email session goes straight to
// handlePrefs, unchanged. Without one:
//
// GET                          "Your alerts" page: one email field, "Send link".
//                              An expired or unreadable token adds one sentence.
// POST action=send_link        existing signup bot check and rate limits, then
//                              the existing manage link by the existing mail
//                              path when the address has watches. The answer
//                              is identical either way.
// POST with an expired token   the same page with the expired sentence (400).

import { verifyToken } from "optin-token";
import { handlePrefs, listWatchesForEmail, prefsLink } from "./prefs.mjs";
import { isPrefsPayload } from "./lib/prefs.mjs";
import { htmlPage } from "./lib/confirm_email.mjs";
import { overActorLimit } from "./lib/meter.mjs";
import { isValidEmail, normalizeEmail } from "./lib/subscriptions.mjs";
import { emailFromRequest } from "./session.mjs";
import { renderPrefsRequestPage, prefsLinkEmailHtml } from "./lib/prefs_request_page.mjs";
import { verifySignupTurnstile } from "./lib/signup_turnstile.mjs";
import { isMailConfigured } from "./lib/mail_transport.mjs";
import { sendTransactionalEmail } from "./lib/transactional_mail.mjs";
import { deliveryHoldForSend } from "./lib/recipient_suppression.mjs";

// The preference center's own per-network ceiling (worker/src/prefs.mjs).
const MAX_PREFS_ATTEMPTS_PER_IP_DAY = 60;
// Same per-address ceiling the signup route applies before it sends mail.
const MAX_PREFS_LINKS_PER_ADDR_DAY = 5;

export async function handlePrefsRoute(req, env = {}, {
  ctx = null,
  verifyTurnstile = verifySignupTurnstile,
  sendLink = sendPrefsLinkMail,
} = {}) {
  const url = new URL(req.url);
  // A reader document opened on an API host, an unconfigured deploy and an
  // unsupported method keep the preference center's existing answers (it
  // redirects API-host documents to the canonical host).
  const apiHostDocument = url.hostname.startsWith("api.") && (req.method === "GET" || req.method === "HEAD");
  if (apiHostDocument || !env.TOKEN_SECRET || !env.SUBS) return handlePrefs(req, env);
  if (req.method !== "GET" && req.method !== "POST") return handlePrefs(req, env);

  if (req.method === "GET") {
    const token = url.searchParams.get("token") || "";
    if (await validPrefsToken(env, token)) return handlePrefs(req, env);
    if (normalizeEmail(await emailFromRequest(req, env))) return handlePrefs(req, env);
    if (await overNetworkLimit(req, env)) return tooMany();
    return requestPage(env, { notice: url.searchParams.has("token") ? "expired" : null });
  }

  const body = await readBody(req.clone());
  if (body.action === "send_link") {
    if (await overNetworkLimit(req, env)) return tooMany();
    return handleSendLink(req, env, body, { ctx, verifyTurnstile, sendLink });
  }
  const postToken = body.token || url.searchParams.get("token") || "";
  if (await validPrefsToken(env, postToken)) return handlePrefs(req, env);
  if (await overNetworkLimit(req, env)) return tooMany();
  return requestPage(env, { notice: "expired", status: 400 });
}

async function validPrefsToken(env, token) {
  if (!token) return false;
  try {
    const res = await verifyToken(env.TOKEN_SECRET, token);
    return Boolean(res.valid && isPrefsPayload(res.payload) && normalizeEmail(res.payload.e));
  } catch {
    return false;
  }
}

async function readBody(req) {
  const ct = req.headers.get("content-type") || "";
  try {
    if (ct.includes("application/json")) return (await req.json()) || {};
    if (ct.includes("application/x-www-form-urlencoded")) {
      return Object.fromEntries(new URLSearchParams(await req.text()).entries());
    }
    return Object.fromEntries((await req.formData()).entries());
  } catch {
    return {};
  }
}

async function overNetworkLimit(req, env) {
  const ip = req.headers.get("CF-Connecting-IP") || "";
  return Boolean(ip) && await overActorLimit(env.SUBS, "prefs", ip, MAX_PREFS_ATTEMPTS_PER_IP_DAY);
}

function tooMany() {
  return new Response(htmlPage("Try again later", "Too many requests from this network. Please try again tomorrow."), {
    status: 429,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function requestPage(env, { notice = null, status = 200 } = {}) {
  return new Response(renderPrefsRequestPage({ notice, i18nAssetVersion: env.GIT_COMMIT_SHA }), {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

/**
 * Whether the address has watches, is over its daily limit, is held, or the
 * send fails, the reader sees the same page with the same status. The lookup
 * and send run after the response when the runtime allows it, so timing does
 * not tell either.
 */
async function handleSendLink(req, env, body, { ctx, verifyTurnstile, sendLink }) {
  const email = normalizeEmail(body.email);
  if (!isValidEmail(email)) return requestPage(env, { notice: "bad-email", status: 400 });
  const proof = await verifyTurnstile(req, env, body);
  if (!proof.ok) return requestPage(env, { notice: "retry", status: proof.status || 403 });
  if (!isMailConfigured(env, req)) return requestPage(env, { notice: "retry", status: 503 });

  const work = (async () => {
    try {
      if (await overActorLimit(env.SUBS, "prefs-link-addr", email, MAX_PREFS_LINKS_PER_ADDR_DAY)) return;
      const watches = await listWatchesForEmail(env, email);
      if (!watches.length) return;
      if (await deliveryHoldForSend(env, email)) return;
      const manageUrl = await prefsLink(env, email);
      if (manageUrl) await sendLink(env, email, manageUrl, req);
    } catch (error) {
      console.error("prefs send_link failed", String(error?.message || error).slice(0, 200));
    }
  })();
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(work);
  else await work;
  return requestPage(env, { notice: "sent" });
}

export async function sendPrefsLinkMail(env, email, manageUrl, request) {
  return sendTransactionalEmail(env, {
    to: email,
    subject: "Your CityScroll alerts link",
    html: prefsLinkEmailHtml(manageUrl),
  }, { kind: "prefs-link", request });
}
