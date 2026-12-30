// POST /subscribe — the public single-opt-in signup endpoint. The browser submits an
// already-compiled lens filter (re-sanitized here, never trusted), and the worker stores the
// subscription before sending a transactional welcome with manage + one-click unsubscribe.
// A topicless request carrying a disclosed Contracts-default intent (no_topic + an
// allowlisted source such as "contracts-intro" or the legacy "top-of-site") gets the same
// weekly NYC-contracts default; any other missing-topic request is rejected until the
// reader previews a scope on Following.
//
// FAIL CLOSED: returns 503 until TOKEN_SECRET + mail + SUBS are configured.
// Turnstile and rate limits run before any write or email send.

import committedLeads from "../../site/data/leads.json" with { type: "json" };
import { isMailConfigured } from "./lib/mail_transport.mjs";
import { prepareWatchFilter, resolveLens } from "./lib/filter.mjs";
import {
  confirmExactMatterWatch,
  resolveExactCouncilMatterWatch,
} from "./lib/council_matter_watch_activation.mjs";
import {
  TOPICLESS_SOURCE,
  isAllowedTopiclessSource,
  isValidEmail,
  buildSubscription,
  buildTopiclessIntent,
  deriveSubscriberId,
  deriveWatchId,
  isDeveloperTestEmail,
  isTopiclessIntent,
  normalizeSignupSource,
  signupChannelFromRecord,
  SIGNUP_LIFECYCLE,
  subscriptionKey,
  topiclessIntentKey,
} from "./lib/subscriptions.mjs";
import { signToken } from "optin-token";
import { htmlPage, welcomeEmailHtml, welcomeSubject } from "./lib/confirm_email.mjs";
import { corsHeaders, isAllowedRequestOrigin } from "./lib/cors.mjs";
import { overActorLimit } from "./lib/meter.mjs";
import { emitUsageEvent } from "./lib/analytics.mjs";
import { addEmailSubIndex, prefsLink } from "./prefs.mjs";
import { appendWatchLog, watchLabel } from "./lib/watchlog.mjs";
import { deliveryHoldForSend } from "./lib/recipient_suppression.mjs";
import { verifySignupTurnstile } from "./lib/signup_turnstile.mjs";
import { sendTransactionalEmail } from "./lib/transactional_mail.mjs";
import { enrollmentContainmentGate, observeAcceptedEnrollment } from "./lib/enrollment_instrumentation.mjs";
import {
  claimWelcomeDelivery,
  completeWelcomeDelivery,
  markWelcomeSuppressed,
} from "./lib/welcome_outbox.mjs";

const SUBSCRIBABLE = new Set([
  "money", "people", "land", "property", "rules", "meetings", "district", "entity", "award",
  "mandates", "obligations", "legal_code", "lead",
]);
const UNSUBSCRIBE_TTL_SECONDS = 60 * 24 * 3600;
const MAX_SUB_PER_IP_DAY = 20;
const MAX_SUB_PER_ADDR_DAY = 5;

export async function handleSubscribe(req, env, { verifyTurnstile = verifySignupTurnstile } = {}) {
  const origin = req.headers.get("origin") || "";
  const cors = corsHeaders(origin, env);
  if (!isAllowedRequestOrigin(origin, env)) {
    return reply(req, { ok: false, reason: "origin" }, 403, cors);
  }
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return reply(req, { ok: false, reason: "method" }, 405, cors);

  if (!env.TOKEN_SECRET || !isMailConfigured(env, req) || !env.SUBS) {
    return reply(req, { ok: false, reason: "not-configured" }, 503, cors);
  }

  let body = {};
  const contentType = req.headers.get("content-type") || "";
  try {
    if (contentType.includes("application/json")) body = await req.json();
    else body = Object.fromEntries(new URLSearchParams(await req.text()).entries());
    if (typeof body.filter === "string") body.filter = JSON.parse(body.filter || "{}");
  } catch { return reply(req, { ok: false, reason: "bad-request" }, 400, cors); }

  const email = String(body.email || "");
  const topicless = body.no_topic === true || body.no_topic === "true";
  const requestedLens = String(body.lens || "");
  const lens = SUBSCRIBABLE.has(requestedLens) ? resolveLens(requestedLens) : null;
  if (!isValidEmail(email)) return reply(req, { ok: false, reason: "bad-email" }, 400, cors);
  // Only a disclosed Contracts-default intent may skip a chosen lens. Any other
  // missing-topic request (a different or absent source) stays rejected. Accepted
  // callers are normalized to TOPICLESS_SOURCE for storage and key stability.
  if (topicless && !isAllowedTopiclessSource(body.source)) {
    return reply(req, { ok: false, reason: "bad-intent" }, 400, cors);
  }
  if (!topicless && !lens) return reply(req, { ok: false, reason: "bad-lens" }, 400, cors);
  if ((body.channel || "email") !== "email") return reply(req, { ok: false, reason: "channel-unsupported" }, 400, cors);

  const proof = await verifyTurnstile(req, env, body);
  if (!proof.ok) return reply(req, { ok: false, reason: proof.reason }, proof.status, cors);
  const ip = req.headers.get("CF-Connecting-IP") || "";
  if (await overLimit(env, ip, email)) return reply(req, { ok: false, reason: "rate-limited" }, 429, cors);

  // Temporary per-route containment sits after the verified challenge and the
  // per-actor rate limit. It catches distributed synthetic traffic — many actors,
  // one route — that no single-actor limit would stop, and self-expires. It is a
  // bounded, retryable refusal, never an address or network ban.
  const SIGNUP_ROUTE = "subscribe";
  const actor = ip || email;
  const gate = await enrollmentContainmentGate(env, { route: SIGNUP_ROUTE, actor, challenge: "verified" });
  if (gate.contained) return reply(req, { ok: false, reason: "contained" }, 429, cors);

  const lang = typeof body.lang === "string" ? body.lang : "en";
  if (!topicless) {
    const prepared = prepareWatchFilter(lens, body.filter);
    if (!prepared.ok) {
      const reason = prepared.reason?.startsWith("judge-") ? prepared.reason : "unsupported-scope";
      return reply(req, { ok: false, reason }, 400, cors);
    }
    const resolvedMatter = resolveExactCouncilMatterWatch({ lens: prepared.lens, filter: prepared.filter });
    if (resolvedMatter.attempted && resolvedMatter.status !== "ok") {
      return reply(req, { ok: false, reason: "unsupported-scope" }, 400, cors);
    }
    const filter = prepared.filter;
    if (lens === "legal_code" && !filter.provision_id) {
      return reply(req, { ok: false, reason: "unsupported-scope" }, 400, cors);
    }
    if (lens === "lead") {
      const leadsMap = (env?.LEADS_READ_MODEL || committedLeads)?.leads || {};
      if (!filter.lead_slug || !Object.hasOwn(leadsMap, filter.lead_slug)) {
        return reply(req, { ok: false, reason: "unsupported-scope" }, 400, cors);
      }
    }
    const explicitSource = normalizeSignupSource(body.source, null, env);
    const sub = buildSubscription({
      email,
      lens: prepared.lens,
      filter,
      channel: "email",
      freq: body.freq,
      lang,
      source: explicitSource,
    });
    try {
      const enrolled = await enrollAndWelcome(env, sub, { source: explicitSource || "following", request: req });
      await observeAcceptedEnrollment(env, {
        route: SIGNUP_ROUTE, actor, challenge: "verified", welcomeOutcome: enrolled.welcome?.status,
      });
      return reply(req, {
        ok: true,
        key: enrolled.key,
        source: enrolled.record.source || explicitSource || "following",
        signup_channel: signupChannelFromRecord(enrolled.record),
      }, 200, cors);
    } catch (error) {
      const reason = error?.code === "save-failed" ? "save-failed" : "send-failed";
      return reply(req, { ok: false, reason, subscribed: error?.subscribed === true }, reason === "save-failed" ? 503 : 502, cors);
    }
  }

  const sub = buildTopiclessIntent({ email, source: TOPICLESS_SOURCE, lang });
  try {
    const enrolled = await enrollAndWelcome(env, sub, { source: TOPICLESS_SOURCE, request: req });
    await observeAcceptedEnrollment(env, {
      route: SIGNUP_ROUTE, actor, challenge: "verified", welcomeOutcome: enrolled.welcome?.status,
    });
    return reply(req, {
      ok: true,
      no_topic: true,
      created: enrolled.created,
      watch: {
        watch_id: enrolled.record.watch_id,
        lens: enrolled.record.lens,
        filter: enrolled.record.filter,
        freq: enrolled.record.freq,
        label: watchLabel(enrolled.record),
        followingUrl: "/following/",
      },
    }, 200, cors);
  } catch (error) {
    const reason = error?.code === "save-failed" ? "save-failed" : "send-failed";
    return reply(req, { ok: false, reason, subscribed: error?.subscribed === true }, reason === "save-failed" ? 503 : 502, cors);
  }
}

/** Shared immediate-enrollment transaction for web, inbound email, and MCP surfaces. */
export async function enrollAndWelcome(env, candidate, { source = "following", request } = {}) {
  const topicless = isTopiclessIntent(candidate);
  const key = topicless ? await topiclessIntentKey(candidate.email, candidate.source) : await subscriptionKey(candidate);
  let existing = null;
  try {
    const raw = await env.SUBS.get(key);
    existing = raw ? JSON.parse(raw) : null;
  } catch { /* a write below remains authoritative */ }

  const record = {
    ...candidate,
    createdAt: existing?.createdAt || candidate.createdAt,
  };
  if (existing?.source || candidate.source) {
    record.source = existing?.source || candidate.source;
  }
  record.subscriber_id = existing?.subscriber_id || await deriveSubscriberId(record.email);
  record.watch_id = existing?.watch_id || await deriveWatchId(key);
  if (isDeveloperTestEmail(record.email)) {
    record.developer_test = true;
    record.signup_lifecycle = SIGNUP_LIFECYCLE.TEST;
    record.status = SIGNUP_LIFECYCLE.TEST;
  }
  try {
    await env.SUBS.put(key, JSON.stringify(record));
  } catch {
    const error = new Error("alert save failed");
    error.code = "save-failed";
    throw error;
  }
  await addEmailSubIndex(env, record.email, key);
  const matter = resolveExactCouncilMatterWatch({ lens: record.lens, filter: record.filter });
  if (matter.status === "ok") {
    try {
      const confirmed = await confirmExactMatterWatch(env, record);
      record.matter_watch_baseline = confirmed.baseline;
      await env.SUBS.put(key, JSON.stringify(record));
    } catch (cause) {
      try { await env.SUBS.delete(key); } catch { /* compensating delete */ }
      const error = new Error("exact matter baseline failed", { cause });
      error.code = "save-failed";
      throw error;
    }
  }

  emitUsageEvent(env, { event: "alert_confirmed", lens: record.lens, surface: source });
  await appendWatchLog(env, {
    action: "subscribe",
    email: record.email,
    subKey: key,
    lens: record.lens,
    label: watchLabel(record),
    freq: record.freq,
    source: record.source || source,
    signup_channel: signupChannelFromRecord(record),
    at: new Date().toISOString(),
  });

  const unsubscribeUrl = await unsubscribeLink(env, key);
  const manageUrl = await prefsLink(env, record.email);
  let welcome;
  try {
    welcome = await deliverWelcomeOnce(env, record.email, {
      manageUrl,
      unsubscribeUrl,
      lens: record.lens,
      filter: record.filter,
      freq: record.freq,
      lang: record.lang,
      noTopicDefault: topicless,
    }, { request });
  } catch (cause) {
    const error = new Error("welcome email send failed", { cause });
    error.code = "send-failed";
    error.subscribed = true;
    throw error;
  }
  return { key, record, created: !existing, welcome };
}

/**
 * The one welcome a recipient ever gets. The D1 claim ledger — not a KV
 * read-then-write — decides whether this attempt may send: repeats through any
 * channel find an existing row and send nothing. Known-suppressed recipients
 * are recorded and never attempted. A send failure completes the claim as
 * rejected/indeterminate so a later enrollment retries with the same provider
 * idempotency key inside the bounded retry window, then throws send-failed so
 * the caller's existing error contract is preserved.
 */
export async function deliverWelcomeOnce(env, email, template, { previewOnly = false, request } = {}) {
  const hold = await deliveryHoldForSend(env, email);
  if (hold) {
    if (!previewOnly) await markWelcomeSuppressed(env.DB, { email, reason: hold.reason, provenance: hold.provenance });
    return { status: "suppressed", holds: hold.holds };
  }
  if (previewOnly) return { status: "hold-clear", holds: [] };
  if (!env.DB?.prepare) {
    // No ledger binding (local/unconfigured deploy): legacy direct send.
    await sendWelcome(env, email, template, { request });
    return { status: "sent", authority: "none" };
  }
  const claim = await claimWelcomeDelivery(env.DB, { email });
  if (!claim.ok) return { status: "claim-unavailable" };
  if (!claim.owned) return { status: "skipped", reason: `welcome-${claim.row?.state || "claimed"}` };
  try {
    const provider = await sendWelcome(env, email, template, { idempotencyKey: claim.idempotencyKey, request });
    await completeWelcomeDelivery(env.DB, {
      email,
      claimToken: claim.claimToken,
      state: "accepted",
      providerId: provider?.id || null,
    });
    return { status: "sent", idempotencyKey: claim.idempotencyKey };
  } catch (cause) {
    await completeWelcomeDelivery(env.DB, {
      email,
      claimToken: claim.claimToken,
      state: cause?.deliveryStatus === "rejected" ? "rejected" : "indeterminate",
      errorReason: String(cause?.message || cause).slice(0, 200),
    });
    throw cause;
  }
}

export async function sendWelcome(env, to, template, { idempotencyKey = null, request } = {}) {
  return sendTransactionalEmail(env, {
    to,
    subject: welcomeSubject(template.lang),
    html: welcomeEmailHtml(template),
    idempotencyKey,
    headers: {
      "List-Unsubscribe": `<${template.unsubscribeUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  }, { kind: "welcome", request });
}

async function unsubscribeLink(env, subKey) {
  const token = await signToken(env.TOKEN_SECRET, { k: subKey }, { ttlSeconds: UNSUBSCRIBE_TTL_SECONDS });
  const base = env.CONFIRM_BASE || "https://api.cityscroll.org";
  return `${base}/unsubscribe?token=${encodeURIComponent(token)}`;
}

async function overLimit(env, ip, email) {
  const ipOver = ip ? await overActorLimit(env.SUBS, "ip", ip, MAX_SUB_PER_IP_DAY) : false;
  const addrOver = await overActorLimit(env.SUBS, "addr", email, MAX_SUB_PER_ADDR_DAY);
  return ipOver || addrOver;
}

function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json" } });
}

function reply(req, obj, status, cors) {
  const accepts = req.headers.get("accept") || "";
  const contentType = req.headers.get("content-type") || "";
  const wantsHtml = accepts.includes("text/html") || contentType.includes("application/x-www-form-urlencoded");
  if (!wantsHtml) return json(obj, status, cors);
  const copy = {
    origin: ["Request not accepted", "Open the form from cityscroll.org and try again."],
    method: ["Request not accepted", "Use the Following form to create an alert."],
    "not-configured": ["Temporarily unavailable", "Alert signup is not available right now. Please try again later."],
    "bad-request": ["Check the form", "The saved scope could not be read. Return to Following and preview it again."],
    "bad-email": ["Check the email address", "Enter a complete email address and try again."],
    "topic-required": ["Choose a topic", "Return to Following, preview a topic, and submit the alert when the sentence looks right."],
    "bad-intent": ["Check the form", "That signup source is not recognized."],
    "bad-lens": ["Check the saved scope", "That topic cannot be followed. Return to Following and choose another topic."],
    "unsupported-scope": ["Check the saved scope", "That Administrative Code provision cannot be followed exactly. Return to the provision page and try again."],
    "channel-unsupported": ["Email only", "CityScroll currently sends alerts by email."],
    "rate-limited": ["Try again tomorrow", "Too many signup requests were made for this address or network."],
    "contained": ["Try again shortly", "Signups are briefly paused after an unusual volume of requests. Please try again a little later."],
    "bot-check": ["Security check needed", "Enable JavaScript and submit the form again so we can verify this signup."],
    "bot-check-unavailable": ["Security check unavailable", "We couldn't complete the signup security check. Please try again shortly."],
    "send-failed": obj.subscribed
      ? ["You're subscribed", "Your alert is active, but the welcome email could not be sent. Try again to receive a manage link."]
      : ["Welcome not sent", "The welcome email could not be sent. Please try again shortly."],
    "save-failed": ["Temporarily unavailable", "We couldn't save your alert. Please try again shortly."],
  };
  const topicLink = obj.no_topic
    ? '<br><br>You are subscribed to the weekly NYC contracts digest. <a href="https://cityscroll.org/following/">Manage or choose another topic in Following</a>.'
    : "";
  const [title, message] = obj.ok
    ? ["You're subscribed", `We'll email you. Manage or unsubscribe anytime.${topicLink}`]
    : (copy[obj.reason] || ["Something went wrong", "Return to Following and try again."]);
  return new Response(htmlPage(title, `${message}<br><br><a href="https://cityscroll.org/following/">Return to Following</a>`), {
    status,
    headers: { ...cors, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}
