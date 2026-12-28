import { isSelfOriginEmail, isValidEmail, normalizeEmail } from "./subscriptions.mjs";

export const KINDS = ["welcome", "digest"];
export const DAY_MS = 86_400_000;
export const MAIL_INBOUND_LATEST_KEY = "ops:mail:inbound:latest";
export const MAIL_OUTBOUND_LATEST_KEY = "ops:mail:outbound:latest";

export async function recordInboundEmailReceipt(env, message, now = new Date()) {
  const receipt = {
    schema: "cityscroll.mail-inbound-receipt.v1",
    observed_at: now.toISOString(),
    to: String(message?.to || "").toLowerCase(),
    disposition: "retired",
  };
  if (env?.ALERT_STATE?.put) {
    await env.ALERT_STATE.put(MAIL_INBOUND_LATEST_KEY, JSON.stringify(receipt));
  }
  return receipt;
}

export async function recordOutboundOpsSendReceipt(env, result = {}, now = new Date()) {
  const receipt = {
    schema: "cityscroll.mail-outbound-ops-receipt.v1",
    observed_at: now.toISOString(),
    accepted: result.accepted === true,
    reason: result.reason || null,
    provider_id: result.provider?.id || null,
  };
  if (env?.ALERT_STATE?.put) {
    await env.ALERT_STATE.put(MAIL_OUTBOUND_LATEST_KEY, JSON.stringify(receipt));
  }
  return receipt;
}

export function probeAddress(env) {
  const address = normalizeEmail(env?.MAIL_PROBE_ADDRESS);
  return isValidEmail(address) && isSelfOriginEmail(address) ? address : null;
}

export async function readMailProbes(env) {
  const { results } = await env.DB.prepare(`
    SELECT probe_id, kind, sent_at, received_at, transit_seconds, spf, dkim, dmarc, subject, html
    FROM mail_probes WHERE received_at IS NOT NULL ORDER BY received_at DESC, rowid DESC LIMIT 30
  `).all();
  return results;
}

export async function mailDeliverySnapshot(env, now) {
  if (!probeAddress(env)) return { status: "off", findings: [] };
  let rows;
  try {
    const { results } = await env.DB.prepare(`
      SELECT probe_id, kind, sent_at, received_at, transit_seconds, spf, dkim, dmarc
      FROM mail_probes ORDER BY sent_at DESC
    `).all();
    rows = results;
  } catch {
    // Preserve the independent operations, digest and scheduler receipts.
    return { status: "unavailable", findings: ["mail probe storage unavailable"] };
  }
  const routed = rows.some((row) => row.received_at);
  const delivery = { status: routed ? "routed" : "not routed yet", findings: [] };
  for (const kind of KINDS) {
    const probes = rows.filter((row) => row.kind === kind);
    const latest = probes[0];
    const received = probes.find((row) => row.received_at);
    // A new pending send must not hide yesterday's miss or failed sender check.
    const overdue = probes.find((row) => !row.received_at && (!received || row.sent_at > received.sent_at)
      && now.getTime() - Date.parse(row.sent_at) >= DAY_MS);
    const failed = ["spf", "dkim", "dmarc"].filter((key) =>
      ["fail", "softfail", "permerror", "temperror"].includes(received?.[key]));
    const late = overdue || received?.transit_seconds > DAY_MS / 1000;
    if (routed && late) delivery.findings.push(`mail probe ${kind} missed its 24-hour delivery deadline`);
    if (routed && failed.length) delivery.findings.push(`mail probe ${kind} failed ${failed.join(", ")}`);
    delivery[kind] = {
      sent_at: latest?.sent_at ?? null,
      overdue_sent_at: overdue?.sent_at ?? null,
      last_received: received ?? null,
      status: !routed ? "not routed yet" : late ? "late" : failed.length ? "failed check"
        : latest?.received_at ? "fresh" : "pending",
    };
  }
  return delivery;
}
