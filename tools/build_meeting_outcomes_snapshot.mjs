#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  MEETING_OUTCOMES_SNAPSHOT_SCHEMA,
  buildMeetingOutcomesSnapshot,
} from "../site/meeting_outcomes_static.mjs";
import { unboundRollCalls } from "../ops/first-class-refresh/guard-publication.mjs";
import {
  MAX_AGE_MS,
  meetingOutcomesViewNeedsRefresh,
} from "../worker/src/lib/meeting_outcomes.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "site/data/meeting_outcomes_snapshot.json");
const RECEIPT = path.join(ROOT, ".artifacts", "meeting-outcomes-refresh-receipt.json");
const API = process.env.MEETING_OUTCOMES_API || "https://api.cityscroll.org/meeting-outcomes";

export const MEETING_OUTCOMES_REFRESH_RECEIPT_SCHEMA = "cityscroll.meeting_outcomes_refresh_receipt.v1";

const REFRESH_ERROR_CLASSES = new Set(["forbidden", "resource-limit", "timeout"]);
const RETAIN_LAST_GOOD_CODES = new Set([
  "meeting-outcomes-source-stale",
  "meeting-outcomes-source-unavailable",
  "meeting-outcomes-source-http",
  "meeting-outcomes-source-invalid",
  "meeting-outcomes-source-incoherent",
]);

function sourceError(message, code, fields = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, fields);
  return error;
}

/** Copy a served refresh-failure stamp. Unknown shapes are dropped. */
export function normalizeServedRefreshError(value) {
  if (!value || typeof value !== "object" || !REFRESH_ERROR_CLASSES.has(value.class)) return null;
  const observedAt = typeof value.observed_at === "string" && Number.isFinite(Date.parse(value.observed_at))
    ? value.observed_at
    : null;
  return {
    class: value.class,
    http_status: Number.isInteger(value.http_status) ? value.http_status : null,
    observed_at: observedAt,
  };
}

/**
 * The live Worker view must carry one real vintage. A stale view is still an
 * error for callers that would otherwise publish it as a new snapshot. The
 * site build catches that error and keeps the last verified file instead.
 */
export function assertMeetingOutcomesSourceFresh(body, { nowMs = Date.now() } = {}) {
  if (!body || typeof body !== "object") {
    throw sourceError("meeting outcomes source body is missing", "meeting-outcomes-source-invalid");
  }
  if (body.ok === false) {
    throw sourceError(
      `meeting outcomes source unavailable (${body.reason || "ok=false"})`,
      "meeting-outcomes-source-unavailable",
      { refreshError: normalizeServedRefreshError(body.refresh_error) },
    );
  }
  const generatedAt = body.generated_at;
  if (!generatedAt || !Number.isFinite(Date.parse(String(generatedAt)))) {
    throw sourceError(
      "meeting outcomes source is missing generated_at; refusing to fabricate a vintage",
      "meeting-outcomes-source-invalid",
      { refreshError: normalizeServedRefreshError(body.refresh_error) },
    );
  }
  const needsRefresh = meetingOutcomesViewNeedsRefresh(
    { generated_at: generatedAt, schema_version: body.schema_version },
    nowMs,
  );
  if (body.stale === true || needsRefresh) {
    throw sourceError(
      `meeting outcomes source is stale (generated_at=${generatedAt}, max_age_ms=${MAX_AGE_MS}); refusing to publish a non-advancing snapshot`,
      "meeting-outcomes-source-stale",
      {
        generatedAt: String(generatedAt),
        refreshError: normalizeServedRefreshError(body.refresh_error),
      },
    );
  }
  return String(generatedAt);
}

/**
 * Every pagination page must pass the freshness gate and share one source
 * generation. A fresh first page followed by a stale, unavailable, or
 * differently-vintaged later page must not be silently labeled with the
 * first-page vintage.
 */
export function assertMeetingOutcomesPageCoherent(body, expected, { nowMs = Date.now() } = {}) {
  const generatedAt = assertMeetingOutcomesSourceFresh(body, { nowMs });
  if (expected == null) {
    return {
      generatedAt,
      schemaVersion: body.schema_version == null ? null : Number(body.schema_version),
    };
  }
  if (generatedAt !== expected.generatedAt) {
    throw sourceError(
      `meeting outcomes pagination mixed source generations (page generated_at=${generatedAt}, expected=${expected.generatedAt}); refusing to publish a mixed-vintage snapshot`,
      "meeting-outcomes-source-incoherent",
    );
  }
  const schemaVersion = body.schema_version == null ? null : Number(body.schema_version);
  if (schemaVersion !== expected.schemaVersion) {
    throw sourceError(
      `meeting outcomes pagination mixed schema_version (page=${schemaVersion}, expected=${expected.schemaVersion}); refusing to publish a mixed-generation snapshot`,
      "meeting-outcomes-source-incoherent",
    );
  }
  return expected;
}

export async function fetchMeetingOutcomesRecords(fetchImpl = fetch, { nowMs = Date.now() } = {}) {
  const records = [];
  let offset = 0;
  let coherent = null;
  while (offset < 2000) {
    const response = await fetchImpl(`${API}?limit=100&offset=${offset}`, {
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      throw sourceError(
        `meeting outcomes HTTP ${response.status}`,
        "meeting-outcomes-source-http",
      );
    }
    const body = await response.json();
    // Validate every page before append — not only the first — so a later
    // stale/missing/ok=false/different-generated_at page cannot ride a fresh
    // first-page vintage into the committed snapshot.
    coherent = assertMeetingOutcomesPageCoherent(body, coherent, { nowMs });
    const page = Array.isArray(body?.records) ? body.records : [];
    records.push(...page);
    offset += page.length;
    if (!page.length || offset >= Number(body?.pagination?.total || 0)) {
      return { records, generatedAt: coherent.generatedAt };
    }
  }
  throw new Error("meeting outcomes pagination exceeded the 2,000-record safety cap");
}

function validate(snapshot) {
  assert.equal(snapshot?.schema, MEETING_OUTCOMES_SNAPSHOT_SCHEMA);
  assert.equal(snapshot?.delivery_tier, "inline-at-build");
  if (!snapshot?.generated_at || !Number.isFinite(Date.parse(String(snapshot.generated_at)))) {
    throw new Error("meeting outcomes snapshot is missing generated_at");
  }
  assert.equal(snapshot?.record_count, Object.keys(snapshot?.by_notice || {}).length);
  assert.ok(snapshot.record_count > 0, "meeting outcomes snapshot must not be empty");
  assert.equal(snapshot.record_count, snapshot.present_count + snapshot.absent_count);
  const unbound = unboundRollCalls(snapshot);
  assert.equal(
    unbound.length,
    0,
    `retained roll calls must carry exact event and agenda-item references; unbound=${unbound.length}`,
  );
}

function retainWarning(error) {
  const refreshError = normalizeServedRefreshError(error?.refreshError);
  const cause = refreshError ? `, refresh_error=${refreshError.class}` : "";
  if (error?.code === "meeting-outcomes-source-stale") {
    return `WARNING: ${error.message}${cause}; retaining the last-good snapshot`;
  }
  return `WARNING: meeting outcomes source could not refresh (${error?.message || "unknown"})${cause}; retaining the last-good snapshot`;
}

/**
 * Publish a fresh Worker view, or keep the last verified snapshot when the
 * live source is stale or unreachable. The age gate is a warning. The build
 * still fails when that snapshot is missing or does not validate.
 */
export async function resolveMeetingOutcomesPublication({
  fetchImpl = fetch,
  snapshotText = null,
  nowMs = Date.now(),
} = {}) {
  try {
    const { records, generatedAt } = await fetchMeetingOutcomesRecords(fetchImpl, { nowMs });
    const snapshot = buildMeetingOutcomesSnapshot(records, { generatedAt });
    validate(snapshot);
    return { action: "publish", snapshot, warning: null, receipt: null };
  } catch (error) {
    if (!RETAIN_LAST_GOOD_CODES.has(error?.code)) throw error;
    if (snapshotText == null) {
      throw sourceError("meeting outcomes snapshot is missing", "meeting-outcomes-snapshot-missing");
    }
    let snapshot;
    try {
      snapshot = JSON.parse(snapshotText);
    } catch {
      throw sourceError("meeting outcomes snapshot is corrupt", "meeting-outcomes-snapshot-corrupt");
    }
    try {
      validate(snapshot);
    } catch (cause) {
      throw sourceError(
        `meeting outcomes snapshot is corrupt: ${cause.message}`,
        "meeting-outcomes-snapshot-corrupt",
      );
    }
    const refreshError = normalizeServedRefreshError(error.refreshError);
    const marked = {
      ...snapshot,
      freshness: {
        state: "stale",
        max_age_ms: MAX_AGE_MS,
        refresh_error: refreshError,
      },
    };
    validate(marked);
    const warning = retainWarning(error);
    return {
      action: "retain",
      snapshot: marked,
      warning,
      receipt: {
        schema: MEETING_OUTCOMES_REFRESH_RECEIPT_SCHEMA,
        status: "retained-last-good",
        generated_at: snapshot.generated_at,
        source_generated_at: error.generatedAt || null,
        max_age_ms: MAX_AGE_MS,
        stale: true,
        refresh_error: refreshError,
        warning,
      },
    };
  }
}

/** Fold the retain receipt into the generation-output receipt for this build. */
export function mergeMeetingOutcomesRefreshReceipt(generationReceipt, receipt) {
  if (!receipt) return generationReceipt;
  return {
    ...generationReceipt,
    meeting_outcomes_refresh: receipt,
  };
}

async function main() {
  if (process.argv.includes("--check")) {
    const snapshot = JSON.parse(await readFile(OUT, "utf8"));
    validate(snapshot);
    console.log(`ok site/data/meeting_outcomes_snapshot.json records=${snapshot.record_count}`);
    return;
  }
  let snapshotText = null;
  try {
    snapshotText = await readFile(OUT, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const result = await resolveMeetingOutcomesPublication({ snapshotText });
  if (result.action === "retain") {
    console.warn(result.warning);
    await mkdir(path.dirname(RECEIPT), { recursive: true });
    await writeFile(RECEIPT, `${JSON.stringify(result.receipt, null, 2)}\n`);
  }
  await writeFile(OUT, `${JSON.stringify(result.snapshot, null, 2)}\n`);
  const snapshot = result.snapshot;
  if (result.action === "retain") {
    console.log(`retained site/data/meeting_outcomes_snapshot.json records=${snapshot.record_count} stale=true`);
    return;
  }
  console.log(`wrote site/data/meeting_outcomes_snapshot.json records=${snapshot.record_count} present=${snapshot.present_count} absent=${snapshot.absent_count}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
