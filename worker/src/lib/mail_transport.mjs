import { isProductionTurnstileSurface } from "./signup_turnstile.mjs";

export const RESEND_API_ORIGIN = "https://api.resend.com";
export const RESEND_TEST_RECIPIENTS = Object.freeze({
  delivered: "delivered@resend.dev",
  bounced: "bounced@resend.dev",
  complained: "complained@resend.dev",
});

let reportedProductionSink = false;

function usesSink(env, request) {
  return env?.MAIL_TRANSPORT === "sink" && !isProductionTurnstileSurface(request, env);
}

export function isMailConfigured(env, request) {
  return Boolean(env?.RESEND_API_KEY || usesSink(env, request));
}

/**
 * Submit the caller's wire payload and return a provider-shaped Response.
 * Callers own the delivery policy and how they interpret the response.
 */
export async function deliverMail(env, message, { kind, request, idempotencyKey, signal } = {}) {
  if (usesSink(env, request)) {
    const row = await env.DB.prepare(`
      INSERT INTO mail_sink (id, kind, "to", "from", reply_to, subject, html, text, headers, idempotency_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (idempotency_key) DO UPDATE SET id = mail_sink.id
      RETURNING id
    `).bind(
      crypto.randomUUID(), kind, JSON.stringify(message.to), message.from ?? null,
      message.reply_to ?? null, message.subject, message.html ?? null, message.text ?? null,
      message.headers ? JSON.stringify(message.headers) : null, idempotencyKey || null,
    ).first();
    return Response.json({ id: row.id });
  }
  if (env.MAIL_TRANSPORT === "sink" && !reportedProductionSink) {
    reportedProductionSink = true;
    console.warn("mail_transport: MAIL_TRANSPORT=sink ignored on a production surface");
  }

  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${env.RESEND_API_KEY}`,
  };
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  return fetch(`${RESEND_API_ORIGIN}/emails`, {
    method: "POST",
    headers,
    body: JSON.stringify(message),
    ...(signal ? { signal } : {}),
  });
}

function decodeMessage(row) {
  return { ...row, to: JSON.parse(row.to), headers: JSON.parse(row.headers) };
}

export async function handleMailSink(request, env, url) {
  const headers = {
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };
  const notFound = () => new Response("Not found", { status: 404, headers });
  if (request.method !== "GET" || !usesSink(env, request) || !env.DB) return notFound();

  if (url.pathname === "/__mail") {
    const { results } = await env.DB.prepare("SELECT * FROM mail_sink ORDER BY rowid DESC LIMIT 200").all();
    return Response.json(results.map(decodeMessage), { headers });
  }
  const id = /^\/__mail\/([0-9a-f-]+)$/.exec(url.pathname)?.[1];
  if (!id) return notFound();
  const row = await env.DB.prepare("SELECT * FROM mail_sink WHERE id = ?").bind(id).first();
  if (!row) return notFound();
  if (url.searchParams.get("format") === "html") {
    headers["Content-Type"] = row.html == null ? "text/plain; charset=utf-8" : "text/html; charset=utf-8";
    return new Response(row.html ?? row.text ?? "", { headers });
  }
  return Response.json(decodeMessage(row), { headers });
}
