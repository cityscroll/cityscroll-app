import PostalMime from "postal-mime";
import { subDigestHtml } from "./alerts.mjs";
import { welcomeEmailHtml, welcomeSubject } from "./lib/confirm_email.mjs";
import { deliverMail, isMailConfigured } from "./lib/mail_transport.mjs";
import { normalizeEmail } from "./lib/subscriptions.mjs";
import { DAY_MS, KINDS, probeAddress } from "./lib/mail_probe_state.mjs";

const HEADER = "X-Mail-Probe-Id";
const NOTICE = {
  request_id: "mail-probe",
  short_title: "Sample library renovation",
  agency_name: "Example agency",
};

// Render the real templates without signing a link or constructing a subscription.
function probeMessage(env, to, kind, id) {
  const welcome = kind === "welcome";
  const html = welcome
    ? welcomeEmailHtml({ lens: "money", filter: {}, manageUrl: "#manage", unsubscribeUrl: "#unsubscribe" })
    : subDigestHtml("Sample notices", "money", [NOTICE], "#unsubscribe", null);
  return {
    from: env.ALERTS_FROM || env.ALERTS_REPLY_TO,
    to,
    subject: `[probe] ${welcome ? welcomeSubject() : "CityScroll — Sample notices"}`,
    headers: { [HEADER]: id },
    html: `${html}<p>Delivery probe ${id}</p>`,
  };
}

export async function sendDailyMailProbes(env, scheduledTime, signal, now = new Date()) {
  const to = probeAddress(env);
  if (!to || env.ALERTS_LIVE !== "true") return;
  if (!isMailConfigured(env)) throw new Error("Mail transport unavailable");
  const day = new Date(scheduledTime ?? now).toISOString().slice(0, 10);
  // Commit the id before sending so even an immediate reply can match it.
  // Settle both sends before the scheduled deadline controller closes.
  const results = await Promise.allSettled(KINDS.map(async (kind) => {
    const id = crypto.randomUUID();
    const claim = await env.DB.prepare(`
      INSERT INTO mail_probes (probe_id, scheduled_day, kind, sent_at)
      VALUES (?, ?, ?, ?) ON CONFLICT (scheduled_day, kind) DO NOTHING RETURNING probe_id
    `).bind(id, day, kind, now.toISOString()).first();
    if (!claim) return;
    const response = await deliverMail(env, probeMessage(env, to, kind, id), {
      kind: `probe-${kind}`, idempotencyKey: `mail-probe-${day}-${kind}`, signal,
    });
    if (!response.ok) throw new Error("Probe rejected");
  }));
  const failed = KINDS.filter((_, i) => results[i].status === "rejected");
  if (failed.length) throw new Error(`Mail probe send failed for ${failed.join(", ")}`);
}

// Use the receiving hop's first Authentication-Results field. Ignore properties
// such as header.dkim and keep missing checks unknown.
function senderChecks(headers) {
  const value = headers.find(({ key }) => key === "authentication-results")?.value || "";
  const checks = { spf: null, dkim: null, dmarc: null };
  for (const clause of value.toLowerCase().split(";")) {
    const match = /^\s*(spf|dkim|dmarc)\s*=\s*([a-z]+)\b/.exec(clause);
    if (match) checks[match[1]] ??= match[2];
  }
  return checks;
}

export async function receiveMailProbe(env, message, now = new Date()) {
  const to = probeAddress(env);
  if (!to || normalizeEmail(message.to) !== to) return false;
  const id = message.headers?.get(HEADER);
  if (!id || !/^[0-9a-f-]{36}$/.test(id)) return false;
  const probe = await env.DB.prepare(
    "SELECT sent_at FROM mail_probes WHERE probe_id = ? AND received_at IS NULL",
  ).bind(id).first();
  if (!probe) return false;
  const elapsed = now.getTime() - Date.parse(probe.sent_at);
  if (elapsed < 0 || elapsed > 2 * DAY_MS) return false;

  const parsed = await PostalMime.parse(message.raw);
  const { spf, dkim, dmarc } = senderChecks(parsed.headers);
  const receipt = await env.DB.prepare(`
    UPDATE mail_probes SET received_at = ?, transit_seconds = ?, spf = ?, dkim = ?, dmarc = ?,
      subject = ?, html = ? WHERE probe_id = ? AND received_at IS NULL RETURNING probe_id
  `).bind(now.toISOString(), elapsed / 1000, spf, dkim, dmarc,
    parsed.subject ?? null, parsed.html ?? null, id).first();
  return Boolean(receipt);
}
