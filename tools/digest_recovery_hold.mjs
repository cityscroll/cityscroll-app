#!/usr/bin/env node
// One-command operator CLI for previewing and executing sanctioned digest
// recovery-hold releases via POST /admin/desk/recovery-hold/release.
// Zero hardcoded paths or secrets; all credentials are read from operator-supplied files.
import { createHash, randomBytes, webcrypto } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const CHOICES = Object.freeze(["no_catch_up", "short_edition", "full_drain"]);
export const RELEASE_ROUTE = "/admin/desk/recovery-hold/release";
export const RELEASE_ACTION = "recovery-hold";
export const ASSERTION_TYPE = "desk-owner-assertion+jws";
export const POLICY_SCHEMA = "desk-owner-policy.v1";
export const DEFAULT_API_ORIGIN = "https://api.cityscroll.org";
export const MAX_BATCH = 50;

const subtle = webcrypto.subtle;
const enc = new TextEncoder();
const b64url = (input) => Buffer.from(input).toString("base64url");
const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");

function normalizeOrigin(origin) {
  return String(origin || DEFAULT_API_ORIGIN).replace(/\/+$/, "");
}

function readJsonFile(filePath, label) {
  if (!filePath) throw new Error(`missing ${label}`);
  const parsed = JSON.parse(readFileSync(filePath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`invalid ${label}`);
  }
  return parsed;
}

function validatePolicy(policy) {
  if (policy.schema !== POLICY_SCHEMA) {
    throw new Error(`policy schema must be ${POLICY_SCHEMA}`);
  }
  if (!policy.issuer || !policy.audience || !policy.owner_subject || !policy.owner_inbox) {
    throw new Error("policy missing required fields");
  }
  if (!Array.isArray(policy.keys) || policy.keys.length < 1 || policy.keys.length > 4) {
    throw new Error("policy keys must have 1 to 4 entries");
  }
  for (const key of policy.keys) {
    if (!key?.jwk || typeof key.jwk !== "object" || "d" in key.jwk) {
      throw new Error("policy key must be a public JWK without private scalar");
    }
  }
  return policy;
}

export async function signDeskAssertion({
  privateJwk,
  kid,
  issuer,
  audience,
  ownerSubject,
  action = RELEASE_ACTION,
  method = "POST",
  path = RELEASE_ROUTE,
  rawBody,
  requestId,
  jti = null,
  now = () => new Date(),
}) {
  if (!privateJwk || typeof privateJwk !== "object" || !("d" in privateJwk)) {
    throw new Error("signing key must be a private EC P-256 JWK");
  }
  if (!kid || !issuer || !audience || !ownerSubject || !requestId) {
    throw new Error("missing DeskAssertion claim input");
  }
  const key = await subtle.importKey(
    "jwk",
    privateJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const clock = typeof now === "function" ? now() : now;
  const iat = Math.floor(new Date(clock).getTime() / 1000);
  const tokenJti = jti || `desk-jti-${iat}-${randomBytes(6).toString("hex")}`;
  const head = b64url(JSON.stringify({ alg: "ES256", typ: ASSERTION_TYPE, kid }));
  const payload = b64url(JSON.stringify({
    iss: issuer,
    aud: audience,
    sub: ownerSubject,
    iat,
    exp: iat + 60,
    jti: tokenJti,
    act: action,
    htm: method,
    htu: path,
    bod: sha256Hex(rawBody),
    rid: requestId,
  }));
  const sig = new Uint8Array(await subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    enc.encode(`${head}.${payload}`),
  ));
  if (sig.length !== 64) {
    throw new Error(`unexpected ES256 signature length ${sig.length}`);
  }
  return `${head}.${payload}.${b64url(sig)}`;
}

export function partitionEligibleOwed(backlog, eligibleEmails = null) {
  const rows = Array.isArray(backlog?.subscribers) ? backlog.subscribers : [];
  const hasHoldMeta = backlog?.hold_metadata_available === true;
  const emailAllow = Array.isArray(eligibleEmails) ? eligibleEmails : null;
  const eligible = [];
  let quarantinedCount = 0;
  let quarantinedOwed = 0;

  for (const row of rows) {
    if (!row || typeof row.subscriber_id !== "string") continue;
    let isEligible = true;
    if (hasHoldMeta) {
      isEligible = row.quarantined !== true;
    } else if (emailAllow) {
      const label = String(row.subscriber_label || "").trim().toLowerCase();
      isEligible = Boolean(label) && emailAllow.includes(label);
    }
    if (isEligible) {
      eligible.push(row);
    } else {
      quarantinedCount += 1;
      quarantinedOwed += Number(row.owed_count) || 0;
    }
  }
  return { eligible, quarantinedCount, quarantinedOwed };
}

function chunkIds(ids, size = MAX_BATCH) {
  const chunks = [];
  for (let i = 0; i < ids.length; i += size) {
    chunks.push(ids.slice(i, i + size));
  }
  return chunks;
}

function earliestFloor(rows, overrideIso = null) {
  if (overrideIso) return new Date(overrideIso).toISOString();
  let minIso = null;
  let minMs = Infinity;
  for (const row of rows) {
    const ms = Date.parse(row?.oldest_owed_at || "");
    if (Number.isFinite(ms) && ms < minMs) {
      minMs = ms;
      minIso = new Date(ms).toISOString();
    }
  }
  if (!minIso) return new Date(Date.now() - 86_400_000).toISOString();
  return minIso;
}

async function fetchJson(fetchImpl, url, { method = "GET", headers = {}, body = null } = {}) {
  const init = { method, headers: { Accept: "application/json", ...headers } };
  if (body !== null) {
    init.headers["Content-Type"] = "application/json";
    init.body = body;
  }
  const res = await fetchImpl(url, init);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { ok: res.ok, status: res.status, json, text };
}

async function fetchEligibleEmails(fetchImpl, origin, adminHeaders) {
  const emails = [];
  let cursor = null;
  for (let page = 0; page < 60; page += 1) {
    const qs = cursor ? `?limit=100&cursor=${encodeURIComponent(cursor)}` : "?limit=100";
    const res = await fetchJson(fetchImpl, `${origin}/admin/delivery-holds${qs}`, { headers: adminHeaders });
    if (!res.ok || !res.json) {
      throw new Error(`failed to read /admin/delivery-holds (${res.status})`);
    }
    const recipients = Array.isArray(res.json.recipients) ? res.json.recipients : [];
    for (const row of recipients) {
      if (row?.eligible === true && typeof row.email === "string" && row.email.trim()) {
        const clean = row.email.trim().toLowerCase();
        if (!emails.includes(clean)) emails.push(clean);
      }
    }
    const pag = res.json.pagination || {};
    if (pag.complete || !pag.next_cursor) break;
    cursor = pag.next_cursor;
  }
  return emails;
}

export async function runRecoveryHoldCli({
  apiOrigin = DEFAULT_API_ORIGIN,
  adminKeyFile = null,
  adminKey = null,
  signingKeyFile = null,
  signingKeyDoc = null,
  policyFile = null,
  policyDoc = null,
  choice = "no_catch_up",
  apply = false,
  confirm = null,
  firstOwedFrom = null,
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
} = {}) {
  if (!CHOICES.includes(choice)) {
    return { ok: false, status: "refused", code: "invalid_choice", choices: [...CHOICES] };
  }
  const origin = normalizeOrigin(apiOrigin);
  const key = adminKey || (adminKeyFile ? readFileSync(adminKeyFile, "utf8").trim() : "");
  if (!key) {
    return { ok: false, status: "refused", code: "missing_admin_key" };
  }
  const adminHeaders = {
    Authorization: `Bearer ${key}`,
    "X-Admin-Key": key,
    "User-Agent": "cityscroll-recovery-hold-cli/1.0",
  };

  // 1. Read pending hold state
  const shadow = await fetchJson(fetchImpl, `${origin}/admin/digest-shadow`, { headers: adminHeaders });
  if (!shadow.json) {
    return { ok: false, status: "refused", code: "shadow_unavailable", http_status: shadow.status };
  }
  const hold = shadow.json.hold || {};
  const pendingStatus = hold.pending_catch_up_status || "absent";
  const decisionId = hold.recovery_of?.decision_id || null;
  if (pendingStatus !== "pending" || !decisionId) {
    return {
      ok: true,
      status: "no_pending_hold",
      pending_catch_up_status: pendingStatus,
      delivery_policy: hold.delivery_policy || null,
      source_status: hold.source_status || null,
      http_status: shadow.status,
    };
  }

  if (apply && !confirm) {
    return {
      ok: false,
      status: "refused",
      code: "missing_confirm",
      decision_id: decisionId,
      detail: `pass --confirm ${decisionId} with --apply`,
    };
  }
  if (apply && confirm !== decisionId) {
    return {
      ok: false,
      status: "refused",
      code: "decision_mismatch",
      expected_decision_id: decisionId,
      provided_decision_id: confirm,
    };
  }

  // 2. Read owed backlog and isolate genuine eligible subscribers
  const backlogRes = await fetchJson(fetchImpl, `${origin}/admin/owed-backlog`, { headers: adminHeaders });
  if (!backlogRes.ok || !backlogRes.json) {
    return { ok: false, status: "refused", code: "backlog_unavailable", http_status: backlogRes.status };
  }
  const backlog = backlogRes.json;
  let eligibleEmails = null;
  if (backlog.hold_metadata_available !== true) {
    eligibleEmails = await fetchEligibleEmails(fetchImpl, origin, adminHeaders);
  }
  const { eligible, quarantinedCount, quarantinedOwed } = partitionEligibleOwed(backlog, eligibleEmails);
  const eligibleOwedRows = eligible.filter((row) => (Number(row.owed_count) || 0) > 0);
  const owedIds = eligibleOwedRows.map((row) => row.subscriber_id);
  const floorIso = earliestFloor(eligibleOwedRows, firstOwedFrom);

  // 3. Dry-run count per chunk of <= 50
  const chunks = owedIds.length ? chunkIds(owedIds, MAX_BATCH) : [];
  let totalMatched = 0;
  for (const batch of chunks) {
    const dryRes = await fetchJson(fetchImpl, `${origin}/admin/owed-cancel`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ dryRun: true, subscriberIds: batch, firstOwedAtFrom: floorIso }),
    });
    if (!dryRes.ok || !dryRes.json) {
      return { ok: false, status: "refused", code: "owed_cancel_dry_run_failed", http_status: dryRes.status };
    }
    totalMatched += Number(dryRes.json.matched) || 0;
  }

  if (!apply) {
    return {
      ok: true,
      status: "dry_run",
      decision_id: decisionId,
      choice,
      eligible_owed_subscribers: owedIds.length,
      eligible_owed_matched: totalMatched,
      quarantined_subscribers_excluded: quarantinedCount,
      quarantined_owed_excluded: quarantinedOwed,
      first_owed_at_from: floorIso,
      chunks: chunks.length,
      next_command: `cityscroll-release-hold --choice ${choice} --apply --confirm ${decisionId}`,
    };
  }

  // 4. Validate signing key & owner policy before mutating anything
  const signingDoc = signingKeyDoc || readJsonFile(signingKeyFile, "signing key file");
  const policy = validatePolicy(policyDoc || readJsonFile(policyFile, "policy file"));
  if (!signingDoc?.kid || !signingDoc?.jwk) {
    return { ok: false, status: "refused", code: "invalid_signing_key" };
  }

  // 5. If no_catch_up and > 50 owed subscribers, clear earlier chunks via /admin/owed-cancel
  let preCancelled = 0;
  let releaseIds = chunks.length ? chunks[chunks.length - 1] : [];
  let releaseMatched = 0;
  if (choice === "no_catch_up" && chunks.length > 1) {
    for (let i = 0; i < chunks.length - 1; i += 1) {
      const cancelRes = await fetchJson(fetchImpl, `${origin}/admin/owed-cancel`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ dryRun: false, subscriberIds: chunks[i], firstOwedAtFrom: floorIso }),
      });
      if (!cancelRes.ok || !cancelRes.json) {
        return { ok: false, status: "refused", code: "owed_cancel_batch_failed", batch: i, http_status: cancelRes.status };
      }
      preCancelled += Number(cancelRes.json.cancelled) || 0;
    }
  }

  // Re-count the exact final chunk that goes into the signed release body
  if (releaseIds.length) {
    const finalDry = await fetchJson(fetchImpl, `${origin}/admin/owed-cancel`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ dryRun: true, subscriberIds: releaseIds, firstOwedAtFrom: floorIso }),
    });
    if (!finalDry.ok || !finalDry.json) {
      return { ok: false, status: "refused", code: "owed_cancel_dry_run_failed", http_status: finalDry.status };
    }
    releaseMatched = Number(finalDry.json.matched) || 0;
  } else {
    const fallbackId = eligible[0]?.subscriber_id || "subscriber:none";
    releaseIds = [fallbackId];
    releaseMatched = 0;
  }

  // 6. Sign DeskAssertion and execute POST /admin/desk/recovery-hold/release
  const releaseBodyObj = {
    decision_id: decisionId,
    choice,
    owed_cancel: {
      subscriberIds: releaseIds,
      firstOwedAtFrom: floorIso,
      reviewed_matched: releaseMatched,
    },
  };
  const rawBody = JSON.stringify(releaseBodyObj);
  const requestId = `desk-rel-${Math.floor(new Date(now()).getTime() / 1000)}-${randomBytes(4).toString("hex")}`;
  const token = await signDeskAssertion({
    privateJwk: signingDoc.jwk,
    kid: signingDoc.kid,
    issuer: policy.issuer,
    audience: policy.audience,
    ownerSubject: policy.owner_subject,
    action: RELEASE_ACTION,
    method: "POST",
    path: RELEASE_ROUTE,
    rawBody,
    requestId,
    now,
  });

  const relRes = await fetchJson(fetchImpl, `${origin}${RELEASE_ROUTE}`, {
    method: "POST",
    headers: {
      "X-Desk-Request-Id": requestId,
      Authorization: `DeskAssertion ${token}`,
      "User-Agent": "cityscroll-recovery-hold-cli/1.0",
    },
    body: rawBody,
  });
  if (!relRes.ok || relRes.json?.marker !== "cleared") {
    return {
      ok: false,
      status: "refused",
      code: relRes.json?.error || "release_failed",
      http_status: relRes.status,
      request_id: requestId,
    };
  }

  // 7. Post-verify shadow & append-only audit chain
  const afterShadow = await fetchJson(fetchImpl, `${origin}/admin/digest-shadow`, { headers: adminHeaders });
  const afterSummary = await fetchJson(fetchImpl, `${origin}/admin/desk/release/summary`, { headers: adminHeaders });
  return {
    ok: afterShadow.ok && afterShadow.json?.hold?.pending_catch_up_status === "absent" && afterSummary.json?.chain_intact === true,
    status: "released",
    decision_id: decisionId,
    choice,
    marker: relRes.json.marker,
    pre_cancelled: preCancelled,
    release_cancelled: Number(relRes.json.owed_cancel?.cancelled) || 0,
    total_cancelled: preCancelled + (Number(relRes.json.owed_cancel?.cancelled) || 0),
    quarantined_subscribers_excluded: quarantinedCount,
    receipt: relRes.json.owed_cancel?.receipt || null,
    audit_head: relRes.json.audit_head || null,
    request_id: relRes.json.request_id || requestId,
    after_shadow_status: afterShadow.status,
    after_pending_status: afterShadow.json?.hold?.pending_catch_up_status || null,
    audit_chain_intact: afterSummary.json?.chain_intact ?? null,
  };
}

function parseArgs(argv) {
  const opts = {
    apiOrigin: process.env.CITYSCROLL_API_ORIGIN || DEFAULT_API_ORIGIN,
    adminKeyFile: process.env.CITYSCROLL_ADMIN_KEY_FILE || null,
    signingKeyFile: process.env.CITYSCROLL_DESK_SIGNING_KEY_FILE || null,
    policyFile: process.env.CITYSCROLL_DESK_POLICY_FILE || null,
    choice: "no_catch_up",
    apply: false,
    confirm: null,
    firstOwedFrom: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") opts.apply = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--choice") opts.choice = argv[++i];
    else if (arg === "--confirm") opts.confirm = argv[++i];
    else if (arg === "--api-origin") opts.apiOrigin = argv[++i];
    else if (arg === "--admin-key-file") opts.adminKeyFile = argv[++i];
    else if (arg === "--signing-key-file") opts.signingKeyFile = argv[++i];
    else if (arg === "--policy-file") opts.policyFile = argv[++i];
    else if (arg === "--first-owed-from") opts.firstOwedFrom = argv[++i];
    else throw new Error(`unknown argument ${arg}`);
  }
  return opts;
}

function isEntrypoint(metaUrl, argv1) {
  if (!argv1) return false;
  try {
    return metaUrl === pathToFileURL(realpathSync(argv1)).href;
  } catch {
    return metaUrl === pathToFileURL(resolve(argv1)).href;
  }
}

if (isEntrypoint(import.meta.url, process.argv[1])) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const result = await runRecoveryHoldCli(opts);
    if (opts.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    } else if (result.status === "no_pending_hold") {
      process.stdout.write(`No pending recovery hold (shadow ${result.http_status}, delivery_policy=${result.delivery_policy}).\n`);
    } else if (result.status === "dry_run") {
      process.stdout.write(
        `Dry-run for ${result.decision_id} (${result.choice}):\n`
        + `  Eligible owed subscribers: ${result.eligible_owed_subscribers} (${result.eligible_owed_matched} items)\n`
        + `  Quarantined excluded:      ${result.quarantined_subscribers_excluded} (${result.quarantined_owed_excluded} items)\n`
        + `  Floor:                     ${result.first_owed_at_from}\n`
        + `  To apply: ${result.next_command}\n`,
      );
    } else if (result.status === "released") {
      process.stdout.write(
        `Released ${result.decision_id} (${result.choice}): marker=${result.marker}, `
        + `cancelled=${result.total_cancelled}, shadow=${result.after_shadow_status}/${result.after_pending_status}, `
        + `chain_intact=${result.audit_chain_intact}, audit_head=${result.audit_head}\n`,
      );
    } else {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    }
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, status: "error", detail: error.message }) + "\n");
    process.exitCode = 1;
  }
}
