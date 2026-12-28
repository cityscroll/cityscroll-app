// 06:00 ET digest shadow run: execute the real account builders inline with delivery and
// state advancement disabled, persist rendered previews in D1, and publish structured redlines.

import { describeCollapse, emptyFunnel, mergeFunnels, normalizeFunnel } from "./lib/digest_funnel.mjs";
import { dayLogBuiltItemTotal, isCatchUpDayLogEntry } from "./lib/digest_ops.mjs";
import {
  DIGEST_SHADOW_DEGRADED_UPSTREAM,
  UPSTREAM_UNAVAILABLE,
  classifyDigestResultError,
} from "./lib/upstream_failure.mjs";

const ONTOLOGY_DELTA_SHADOW_CONTRACT = "ontology-delta-shadow.v1";

export const DIGEST_SHADOW_CONTRACT = "digest-shadow.v1";
export const DIGEST_SHADOW_READY = "READY";
export const DIGEST_SHADOW_ATTENTION = "NEEDS_ATTENTION";
// Written at the top of the 10:00 UTC window before advisory freshness. A killed isolate that
// never finalizes still leaves this same-day row, so hold/monitor read STARTED_NOT_FINISHED
// instead of MISSING_RUN.
export const DIGEST_SHADOW_STARTED = "STARTED";
// A third outcome, between the other two. The rehearsal ran and found nothing wrong with what we
// build; a source it reads did not answer. That is a real degradation and it is reported as one,
// but it is not a redline against our digest and it never holds a subscriber's mail.
export { DIGEST_SHADOW_DEGRADED_UPSTREAM };
// Advisory notice ingest/prewarm share one hard budget well under the ~900s scheduled-isolate
// wall. Exhaustion stops freshness and records DEGRADED_UPSTREAM; the rehearsal still runs.
export const DIGEST_SHADOW_FRESHNESS_BUDGET_MS = 90_000;
export const DIGEST_SHADOW_FRESHNESS_SUBREQUEST_BUDGET = 40;
const HISTORY_DAYS = 30;
const TRAILING_DAYS = 7;
const COLLAPSE_RATIO = 0.25;
const EXPLOSION_RATIO = 4;
const MIN_TRAILING_AVERAGE = 4;
// A watermark that already holds every candidate is the quiet inbox the digest
// is designed to send. Paging it as aggregate_count_collapse treats a Monday
// backlog still sitting in a 7-day mean as an outage. Distinguish by the
// funnel's collapsing stage, never by item count alone.
export const QUIET_WATERMARK_CANDIDATE_FLOOR = 1;
export const WATERMARK_BACKLOG_FLUSH_CLASSIFICATION = "watermark exhaustion after backlog flush";
export const EXPECTED_CATCH_UP_EXPLOSION_CLASSIFICATION = "expected catch-up after owed backlog drain";
export const DESIGNED_EMPTY_CHECK_IN_CLASSIFICATION = "designed empty check-in digest";
// A watch whose own history already includes a genuine zero-match day is bursty by its own
// record, not newly broken. Reporting every repeat of that same pattern as a fresh regression
// re-files the same non-defect on each lull; the redline is reserved for a watch that has never
// gone quiet before.
export const BURSTY_WATCH_HISTORY_CLASSIFICATION = "watch's own history already includes a zero-match day";
// Mirrors the default HEARTBEAT_DAYS in alerts.mjs: the quiet span a daily check-in covers.
const DEFAULT_HEARTBEAT_DAYS = 14;
const WEEKLY_EMPTY_CADENCE_DAYS = 7;
const WEEKDAY_MATCH_MIN_SAMPLES = 2;
const WEEKDAY_MATCH_WEEKS = 4;

function dayOffset(day, delta) {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function finiteCount(value) {
  return Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
}

function weekdayUtc(day) {
  if (!day) return null;
  const parsed = new Date(`${day}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) ? null : parsed.getUTCDay();
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function historyItemTotal(log) {
  const built = dayLogBuiltItemTotal(log);
  const total = built == null ? Number(log?.totalNotices) : built;
  return Number.isFinite(total) ? total : null;
}

/** True when the funnel emptied at the per-watch seen watermark with candidates still present. */
export function isQuietWatermarkCollapse(funnel, collapse = describeCollapse(funnel)) {
  const normalized = normalizeFunnel(funnel);
  return collapse?.stage === "watermark_fresh"
    && normalized.source_candidates >= QUIET_WATERMARK_CANDIDATE_FLOOR
    && normalized.items === 0;
}

/**
 * True when a zero-item digest is the scheduled check-in itself rather than a recall drop.
 * digestDecision() sends heartbeat/weekly-empty digests with zero items on purpose: the email's
 * whole content is "still nothing since your last digest." That zero is the message, so it earns
 * the explanation only when its own facts agree — the run recorded a matched-row count of exactly
 * zero (an unread count never manufactures an all-clear) and the quiet span the check-in reports
 * covers the watch's last item delivery. A watch that delivered items inside the current cadence
 * window and now matches nothing at all remains a historical_watch_zero redline.
 */
export function isDesignedEmptyCheckIn(watch, previous, day, { heartbeatDays = DEFAULT_HEARTBEAT_DAYS } = {}) {
  const cadenceDays = watch?.digest_action === "heartbeat"
    ? heartbeatDays
    : watch?.digest_action === "weekly-empty"
      ? WEEKLY_EMPTY_CADENCE_DAYS
      : null;
  if (cadenceDays == null) return false;
  if (watch.matched_row_count !== 0) return false;
  if (!previous?.day) return false;
  const age = (Date.parse(`${String(day).slice(0, 10)}T00:00:00Z`) - Date.parse(`${String(previous.day).slice(0, 10)}T00:00:00Z`)) / 86400000;
  return Number.isFinite(age) && age >= cadenceDays;
}

/** True when an aggregate spike is explained by the owed backlog recovery path. */
export function isExpectedCatchUpExplosion(funnel, previews = []) {
  const normalized = normalizeFunnel(funnel);
  const owedDrainDominates = normalized.owed_drained > normalized.content_deduped * EXPLOSION_RATIO;
  const hasCatchUpSubject = (Array.isArray(previews) ? previews : [])
    .some((preview) => /\bcatching up\b[\s\S]*\bnew\b[\s\S]*\bsince your last digest\b/i.test(String(preview?.subject || "")));
  return owedDrainDominates || hasCatchUpSubject;
}

/** Find a recorded recovery send in the trailing comparison window. */
export function documentedBacklogFlush(history = [], day, windowDays = TRAILING_DAYS) {
  const current = new Date(`${day}T00:00:00.000Z`).getTime();
  if (!Number.isFinite(current)) return null;
  for (const log of Array.isArray(history) ? history : []) {
    const logDay = typeof log?.day === "string" ? log.day.slice(0, 10) : "";
    const logTime = new Date(`${logDay}T00:00:00.000Z`).getTime();
    const age = (current - logTime) / 86400000;
    if (!Number.isFinite(logTime) || age < 0 || age >= windowDays) continue;
    const entry = (Array.isArray(log.entries) ? log.entries : [])
      .find((candidate) => candidate?.sent === true && isCatchUpDayLogEntry(candidate, log));
    if (entry) {
      return {
        day: logDay,
        sent_count: Number(log.sentCount) || 0,
        item_count: dayLogBuiltItemTotal(log),
      };
    }
  }
  return null;
}

/**
 * Spike-robust comparison baseline. Prefer the median of the same weekday over
 * recent weeks so a one-day backlog cannot dominate ordinary weekdays; fall
 * back to the median of the last seven days when that weekday has too few samples.
 */
export function trailingItemBaseline(history = [], day) {
  const rows = (Array.isArray(history) ? history : [])
    .map((log) => ({ day: log?.day || null, total: historyItemTotal(log) }))
    .filter((row) => row.total != null);
  const want = weekdayUtc(day);
  const sameWeekday = rows
    .filter((row) => want != null && weekdayUtc(row.day) === want)
    .slice(0, WEEKDAY_MATCH_WEEKS)
    .map((row) => row.total);
  if (sameWeekday.length >= WEEKDAY_MATCH_MIN_SAMPLES) {
    return {
      value: median(sameWeekday),
      method: "weekday_matched_median",
      history_days: sameWeekday.length,
    };
  }
  const window = rows.slice(0, TRAILING_DAYS).map((row) => row.total);
  return {
    value: median(window),
    method: "median",
    history_days: window.length,
  };
}

function markerCount(html) {
  return (String(html || "").match(/\bdata-digest-item=(?:"1"|'1')/g) || []).length;
}

export function extractHrefValues(html) {
  const values = [];
  const re = /\bhref\s*=\s*(["'])(.*?)\1/gi;
  let match;
  while ((match = re.exec(String(html || "")))) values.push(match[2].replaceAll("&amp;", "&"));
  return values;
}

function isSameDocumentFragmentHref(href) {
  if (typeof href !== "string" || !href.startsWith("#")) return false;
  const id = href.slice(1);
  return id.length > 0 && !/[\s#]/.test(id);
}

function htmlDeclaresElementId(html, id) {
  const source = String(html || "");
  return source.includes(`id="${id}"`) || source.includes(`id='${id}'`);
}

function linkProblems(preview) {
  const hrefs = extractHrefValues(preview.html);
  const invalid = [];
  for (const href of hrefs) {
    if (!href || href === "#") {
      invalid.push(href || "(empty)");
      continue;
    }
    // Rollup TOC jump links are valid in-email anchors (href="#watch-N-slug").
    // new URL("#fragment") throws, which previously false-redlined every
    // multi-watch digest and named-held those accounts at 13:00.
    if (isSameDocumentFragmentHref(href)) {
      const id = href.slice(1);
      if (!htmlDeclaresElementId(preview.html, id)) invalid.push(href);
      continue;
    }
    if (/^(mailto:|tel:)/i.test(href) || href.startsWith("/")) continue;
    try {
      const url = new URL(href);
      if (!new Set(["http:", "https:"]).has(url.protocol)) invalid.push(href);
    } catch {
      invalid.push(href);
    }
  }
  const unsubscribe = hrefs.some((href) => /\/unsubscribe\?|^mailto:alerts@/i.test(href));
  const context = finiteCount(preview.item_count) === 0 || hrefs.some((href) =>
    /^https?:\/\//i.test(href) && !/\/unsubscribe\?|\/prefs\?/i.test(href));
  return { hrefs, invalid, unsubscribe, context };
}

// A zero-item digest has two very different causes, and only one of them is a fault.
// `matched_row_count` (the watch's own `found`: every row the query returned this run, seen or
// not) is what separates them. Rows still matching with none of them new is the quiet inbox the
// digest decision deliberately sends a heartbeat for; no rows matching at all, on a watch that
// used to match, is a recall drop worth stopping for.
function evaluationState(entity) {
  if (entity.skipped) return "skipped";
  if (entity.error) return "errored";
  const matched = Number(entity.found);
  const items = finiteCount(entity.new) + finiteCount(entity.forecasts);
  if (items === 0 && Number.isFinite(matched) && matched > 0) return "quiet";
  return "evaluated";
}

function watchCount(result, entity, { digestId, watchId }) {
  const matched = Number(entity.found);
  return {
    digest_id: digestId,
    watch_id: watchId,
    historical_id: entity.sub || entity.watch || entity.queryLabel || "unknown",
    lens: entity.lens || null,
    item_count: finiteCount(entity.new) + finiteCount(entity.forecasts),
    evaluation_state: evaluationState(entity),
    skip_reason: entity.skipped || null,
    matched_row_count: Number.isFinite(matched) ? matched : null,
    digest_action: entity.action || result.action || null,
    ...(entity.selection_funnel?.judge_rejected ? { judge_rejected: entity.selection_funnel.judge_rejected } : {}),
  };
}

function currentWatchCounts(results) {
  const counts = [];
  for (const result of results || []) {
    if (!result?.preview) continue;
    const digestId = result.previewId || result.sub || result.watch || "unknown";
    if (Array.isArray(result.sections) && result.sections.length) {
      for (const section of result.sections) {
        counts.push(watchCount(result, section, {
          digestId,
          watchId: section.previewId || section.sub || section.watch || section.queryLabel || "unknown",
        }));
      }
    } else {
      counts.push(watchCount(result, result, { digestId, watchId: digestId }));
    }
  }
  return counts;
}

// The stored day log and the rehearsal must be read in the same unit, or the comparison measures
// the difference between the two records rather than a change in the corpus. A day-log entry
// records new notices and forecasts in separate fields, and its rollup sections spell the count
// `noticeCount` where a live section spells it `new`; both spellings are read here.
function historicalItemCount(entity) {
  const declared = entity?.noticeCount ?? entity?.new;
  return finiteCount(declared) + finiteCount(entity?.forecasts);
}

// Tracks, per watch id, the trailing-history maximum item count alongside whether that same
// history already contains a prior zero-match day. Errored evaluations never contribute a
// zero-match day — a failed read says nothing about the watch's own traffic.
function historicalWatchMaximum(logs) {
  const maxima = new Map();
  const observe = (id, count, day, errored) => {
    if (!id) return;
    const previous = maxima.get(id) || { count: 0, day: null, hadZeroMatchDay: false };
    const hadZeroMatchDay = previous.hadZeroMatchDay || (!errored && count === 0);
    if (previous.count >= count) {
      maxima.set(id, { ...previous, hadZeroMatchDay });
      return;
    }
    maxima.set(id, { count, day: day || null, hadZeroMatchDay });
  };
  for (const log of logs || []) {
    for (const entry of log?.entries || []) {
      observe(entry.id, historicalItemCount(entry), entry.day || log.day, !!entry.error);
      for (const section of entry.sections || []) {
        observe(
          section.id || section.sub || section.watch || section.queryLabel,
          historicalItemCount(section),
          entry.day || log.day,
          !!section.error,
        );
      }
    }
  }
  return maxima;
}

function redline(code, digestId, reason, evidence, watchId = null) {
  return {
    code,
    digest_id: digestId || "run",
    watch_id: watchId,
    reason,
    evidence,
  };
}

function lastGoodPreview(store, digestId) {
  if (!store || !digestId) return null;
  const row = typeof store.get === "function" ? store.get(digestId) : store[digestId];
  if (!row || !row.run_day) return null;
  return { run_day: String(row.run_day), item_count: finiteCount(row.item_count) };
}

// Shared rendered-content detector. The checkpointed reader invokes this while
// one real preview body is resident, then retains only these bounded findings.
export function validateDigestRenderedContent(preview) {
  const redlines = [];
  const rendered = markerCount(preview.html);
  if (rendered !== preview.item_count) {
    redlines.push(redline(
      "count_list_mismatch",
      preview.digest_id,
      "The declared item count does not equal the rendered item list.",
      { declared_item_count: preview.item_count, rendered_item_count: rendered },
    ));
  }
  const links = linkProblems(preview);
  if (links.invalid.length || !links.unsubscribe || !links.context) {
    redlines.push(redline(
      "broken_digest_link",
      preview.digest_id,
      "The rendered digest has a missing or malformed unsubscribe/context link.",
      {
        invalid_hrefs: links.invalid.slice(0, 10),
        unsubscribe_present: links.unsubscribe,
        context_present: links.context,
      },
    ));
  }

  return redlines;
}

export function compactDigestShadowResult(result) {
  if (!result) return { result, contentRedlines: [] };
  const contentRedlines = result.preview ? validateDigestRenderedContent({
    digest_id: result.previewId || result.sub || result.watch || "unknown",
    html: result.preview.html || "",
    item_count: finiteCount(result.new) + finiteCount(result.forecasts),
  }) : [];
  const compact = { ...result };
  if (result.preview) compact.preview = { subject: result.preview.subject || "" };
  if (Array.isArray(result.sections)) compact.sections = result.sections.map((section) => {
    const { preview, ...metadata } = section;
    return metadata;
  });
  return { result: compact, contentRedlines };
}

function unavailableJudges(results) {
  return results.flatMap((result) => result.sections || [result])
    .filter((watch) => watch.skipped === "judge-unavailable" && watch.previewId)
    .map((watch) => ({ id: watch.previewId, interval: watch.freq === "weekly" ? 7 : 1 }));
}

async function readJudgeHistory(db, results, day) {
  if (!db || !unavailableJudges(results).length) return [];
  try {
    const { results: rows } = await db.prepare(`SELECT run_day AS day,
        json_extract(summary_json, '$.judge_unavailable_watch_ids') AS unavailable
      FROM digest_shadow_runs WHERE run_day IN (?, ?, ?, ?) AND status <> 'STARTED'`)
      .bind(...[1, 2, 7, 14].map((offset) => dayOffset(day, -offset))).all();
    return rows.map((row) => ({ day: row.day, unavailable: JSON.parse(row.unavailable || "[]") }));
  } catch {
    return [];
  }
}

/** Pure detector + contract builder. */
export function buildDigestShadowSummary({
  run,
  history = [],
  judgeHistory = [],
  now = new Date(),
  ontologyDelta = null,
  validationScope = "full",
  renderedContentRedlines = null,
  // digest_id -> the most recent previously rendered preview for that id, used to say what a
  // reader is served while a source is unavailable. Read-only; nothing here is re-rendered.
  lastGoodPreviews = null,
  // The daily check-in cadence (HEARTBEAT_DAYS) the send decision used, so a designed-empty
  // heartbeat is judged against the same quiet span that scheduled it.
  heartbeatDays = DEFAULT_HEARTBEAT_DAYS,
} = {}) {
  const ranAt = new Date(now).toISOString();
  const day = ranAt.slice(0, 10);
  const results = Array.isArray(run?.results) ? run.results : [];
  const previews = results.filter((result) => result?.preview).map((result) => ({
    digest_id: result.previewId || result.sub || result.watch || "unknown",
    recipient: result.email || null,
    recipient_redacted: result.email || result.emailRedacted || null,
    subject: result.preview.subject || "",
    html: result.preview.html || "",
    list_unsubscribe: result.preview.listUnsubscribe || null,
    item_count: finiteCount(result.new) + finiteCount(result.forecasts),
    watch_counts: Array.isArray(result.sections)
      ? result.sections.map((section) => ({
        watch_id: section.previewId || section.sub || section.watch || section.queryLabel || "unknown",
        lens: section.lens || null,
        item_count: finiteCount(section.new) + finiteCount(section.forecasts),
        evaluation_state: evaluationState(section),
        skip_reason: section.skipped || null,
      }))
      : [{
        watch_id: result.previewId || result.sub || result.watch || "unknown",
        lens: result.lens || null,
        item_count: finiteCount(result.new) + finiteCount(result.forecasts),
        evaluation_state: evaluationState(result),
        skip_reason: result.skipped || null,
      }],
  }));
  const totalItems = previews.reduce((sum, preview) => sum + preview.item_count, 0);
  const redlines = [];

  const unavailable = unavailableJudges(results);
  const unavailableByDay = new Map(judgeHistory.map((entry) => [entry.day, new Set(entry.unavailable)]));
  const persistentlyUnavailable = unavailable.filter(({ id, interval }) =>
    [interval, interval * 2].every((offset) => unavailableByDay.get(dayOffset(day, -offset))?.has(id)));
  if (persistentlyUnavailable.length) {
    redlines.push(redline(
      "judge-unavailable", "run", "The row judge was unavailable on three consecutive watch runs.",
      { watch_count: persistentlyUnavailable.length },
    ));
  }

  const upstreamIncidents = [];
  for (const result of results) {
    if (!result?.error) continue;
    const digestId = result.previewId || result.sub || result.watch;
    const finding = classifyDigestResultError(result);
    if (finding?.class === UPSTREAM_UNAVAILABLE) {
      // Not a redline. The build path did what it was asked; the source did not answer it.
      const lastGood = lastGoodPreview(lastGoodPreviews, digestId);
      upstreamIncidents.push({
        code: "upstream_source_unavailable",
        digest_id: digestId || "run",
        watch_id: null,
        reason: "A source the digest reads did not answer within its retry budget.",
        evidence: {
          error: String(result.error),
          source: finding.source,
          http_status: finding.http_status,
          attempts: finding.attempts,
        },
        // What a reader of this digest is served while the source is away. Naming the day it was
        // rendered is the whole point: a reused digest that does not say so is a lie about vintage.
        degraded_output: lastGood
          ? { mode: "last_good_digest", served_from_run_day: lastGood.run_day, item_count: lastGood.item_count }
          : { mode: "none", reason: "no previously rendered digest is stored for this id" },
      });
      continue;
    }
    redlines.push(redline(
      "render_error",
      digestId,
      "The digest build path returned an error.",
      { error: String(result.error) },
    ));
  }

  if (renderedContentRedlines == null) {
    for (const preview of previews) redlines.push(...validateDigestRenderedContent(preview));
  } else {
    redlines.push(...renderedContentRedlines);
  }

  const watchCounts = currentWatchCounts(results);
  const historicMax = historicalWatchMaximum(history);
  // The classification must be backed by both sides of the explanation: the funnel says the
  // candidates were consumed by the seen watermark, and the day log records the recovery send
  // that legitimately populated that watermark during the trailing window.
  const selectionFunnel = mergeFunnels(results.map((result) => result?.selection_funnel).filter(Boolean));
  const collapse = describeCollapse(selectionFunnel);
  const backlogFlush = documentedBacklogFlush(history, day);
  const quietWatermark = isQuietWatermarkCollapse(selectionFunnel, collapse) && !!backlogFlush;
  const expectedCatchUpExplosion = isExpectedCatchUpExplosion(selectionFunnel, previews);
  const observations = [];
  for (const watch of watchCounts) {
    const previous = historicMax.get(watch.historical_id) || { count: 0, day: null, hadZeroMatchDay: false };
    if (watch.evaluation_state === "evaluated" && watch.item_count === 0 && previous.count > 0
        && !quietWatermark && !(watch.judge_rejected && watch.matched_row_count === 0)) {
      const evidence = {
        current_item_count: 0,
        // The query returned nothing at all: this is the number that makes the finding a
        // recall drop rather than a quiet day, so it travels with it.
        matched_row_count: watch.matched_row_count,
        digest_action: watch.digest_action,
        trailing_max_item_count: previous.count,
        trailing_max_day: previous.day,
        history_days: HISTORY_DAYS,
      };
      if (isDesignedEmptyCheckIn(watch, previous, day, { heartbeatDays })) {
        // Informational: the check-in digest reports the quiet span it was designed to
        // report. Not a redline and it holds no one's mail; the matched-row count stays on
        // the receipt so a later reader can audit the explanation.
        observations.push({
          code: "designed_empty_check_in",
          severity: "info",
          classification: DESIGNED_EMPTY_CHECK_IN_CLASSIFICATION,
          digest_id: watch.digest_id,
          watch_id: watch.watch_id,
          reason: DESIGNED_EMPTY_CHECK_IN_CLASSIFICATION,
          evidence,
        });
        continue;
      }
      if (previous.hadZeroMatchDay) {
        // Informational: this watch's own history already contains a genuine zero-match day,
        // so today's zero is consistent with its bursty pattern rather than a new regression.
        // The redline stays reserved for a watch that has been consistently non-zero.
        observations.push({
          code: "historical_watch_zero",
          severity: "info",
          classification: BURSTY_WATCH_HISTORY_CLASSIFICATION,
          digest_id: watch.digest_id,
          watch_id: watch.watch_id,
          reason: BURSTY_WATCH_HISTORY_CLASSIFICATION,
          evidence,
        });
        continue;
      }
      redlines.push(redline(
        "historical_watch_zero",
        watch.digest_id,
        "A watch with prior items is receiving a zero-item digest.",
        evidence,
        watch.watch_id,
      ));
    }
  }

  // Selection funnel: how many candidates survived each narrowing step this run.
  // A bare "0 items" cannot distinguish an empty source read from a watermark that
  // has already absorbed the whole candidate window; these counts can.
  // Like for like. The rehearsal totals every item it built, delivered or not, new notices and
  // forecasts together. `totalNotices` totals new notices on delivered entries only, so a day
  // with holds, caps or a rejecting provider records fewer items than it built — and comparing
  // this run against that number measures the delivery decision, not the corpus. Worse, it is
  // self-amplifying: a redline holds digests, the holds lower the average, and the lowered
  // average manufactures the next explosion. The day log's own entries are read instead, and
  // only a log with no entries to read falls back to the delivered figure.
  const historicalTotals = history.slice(0, TRAILING_DAYS)
    .map(historyItemTotal)
    .filter((total) => total != null);
  const trailingAverage = historicalTotals.length
    ? historicalTotals.reduce((sum, count) => sum + count, 0) / historicalTotals.length
    : null;
  const baseline = trailingItemBaseline(history, day);
  const trailingBaseline = baseline.value;
  // A source that did not answer is already reported, and is a sufficient explanation for a day
  // that built fewer items than usual. Raising a second, differently-worded finding for the same
  // outage would only put a name on it that points at us.
  const aggregateComparable = upstreamIncidents.length === 0 && !selectionFunnel.judge_unavailable
    && !(selectionFunnel.judge_rejected > 0 && selectionFunnel.judge_rejected === selectionFunnel.source_candidates);
  if (validationScope === "full" && quietWatermark) {
    // Informational: candidates were present and the seen watermark already held them.
    // This is not an attention redline and it does not hold anyone's mail.
    observations.push({
      code: "quiet_watermark",
      severity: "info",
      classification: WATERMARK_BACKLOG_FLUSH_CLASSIFICATION,
      stage: collapse.stage,
      reason: WATERMARK_BACKLOG_FLUSH_CLASSIFICATION,
      evidence: {
        source_candidates: selectionFunnel.source_candidates,
        watermark_fresh: selectionFunnel.watermark_fresh,
        current_item_count: totalItems,
        trailing_average: trailingAverage,
        trailing_baseline: trailingBaseline,
        trailing_baseline_method: baseline.method,
        backlog_flush: backlogFlush,
      },
    });
  } else if (validationScope === "full"
    && trailingBaseline != null && trailingBaseline >= MIN_TRAILING_AVERAGE && aggregateComparable) {
    const ratio = totalItems / trailingBaseline;
    if (ratio < COLLAPSE_RATIO) {
      redlines.push(redline(
        "aggregate_count_collapse",
        "run",
        "Aggregate digest items collapsed against the trailing average.",
        // evaluated_count separates a corpus with nothing new for anyone from a
        // run that selected nobody at all. Both land as zero items, and only
        // one of them is a broken selection. collapse_stage goes further and
        // names the narrowing step the candidates did not survive.
        {
          current_item_count: totalItems,
          evaluated_count: results.length,
          trailing_average: trailingAverage,
          trailing_baseline: trailingBaseline,
          trailing_baseline_method: baseline.method,
          ratio,
          history_days: baseline.history_days,
          collapse_stage: collapse?.stage || null,
        },
      ));
      // Name the narrowing step that consumed the candidates, so the receipt carries
      // its own cause instead of only the aggregate ratio. Raised alongside the
      // aggregate redline, never on an ordinarily quiet day.
      if (collapse) {
        redlines.push(redline(
          "selection_stage_collapse",
          "run",
          `Digest selection collapsed at ${collapse.stage}: ${collapse.reason}.`,
          {
            stage: collapse.stage,
            entering_count: collapse.entering_count,
            surviving_count: collapse.surviving_count,
            funnel: collapse.funnel,
          },
        ));
      }
    } else if (ratio > EXPLOSION_RATIO) {
      const evidence = {
        current_item_count: totalItems,
        trailing_average: trailingAverage,
        trailing_baseline: trailingBaseline,
        trailing_baseline_method: baseline.method,
        ratio,
        history_days: baseline.history_days,
      };
      if (expectedCatchUpExplosion) {
        const catchUpSubjects = previews
          .map((preview) => preview.subject)
          .filter((subject) => /\bcatching up\b[\s\S]*\bnew\b[\s\S]*\bsince your last digest\b/i.test(String(subject || "")));
        observations.push({
          code: "expected_catch_up_explosion",
          severity: "info",
          classification: EXPECTED_CATCH_UP_EXPLOSION_CLASSIFICATION,
          reason: EXPECTED_CATCH_UP_EXPLOSION_CLASSIFICATION,
          evidence: {
            ...evidence,
            selection_funnel: selectionFunnel,
            catch_up_subjects: catchUpSubjects,
          },
        });
      } else {
        redlines.push(redline(
          "aggregate_count_explosion",
          "run",
          "Aggregate digest items exploded against the trailing average.",
          evidence,
        ));
      }
    }
  }

  const yesterday = history.find((log) => log?.day === dayOffset(day, -1)) || null;
  const metadata = previews.map((preview) => ({
    digest_id: preview.digest_id,
    recipient: preview.recipient || preview.recipient_redacted || null,
    recipient_redacted: preview.recipient_redacted,
    subject: preview.subject,
    item_count: preview.item_count,
    watch_counts: preview.watch_counts,
  }));
  const owedDrainChecks = results
    .filter((result) => Number(result?.owed_drain_check?.owed_count) > 0)
    .map((result) => ({
      digest_id: result.previewId || result.sub || result.watch || "unknown",
      ...result.owed_drain_check,
    }));
  for (const check of owedDrainChecks) {
    if (check.ok) continue;
    redlines.push(redline(
      "owed_backlog_unaccounted",
      check.digest_id,
      "The owed backlog contains rows that were neither attached nor given a refusal reason.",
      {
        owed_count: check.owed_count,
        attached_count: check.attached_count,
        unattached_count: check.unattached_count,
        accounted_count: check.accounted_count,
      },
    ));
  }
  const affectedDigestIds = [...new Set(redlines
    .map((item) => item.digest_id)
    .filter((id) => id && id !== "run"))];
  const status = redlines.length
    ? DIGEST_SHADOW_ATTENTION
    : upstreamIncidents.length
      ? DIGEST_SHADOW_DEGRADED_UPSTREAM
      : DIGEST_SHADOW_READY;
  return {
    contract: DIGEST_SHADOW_CONTRACT,
    run_day: day,
    ran_at: ranAt,
    ok: redlines.length === 0,
    status,
    digest_count: previews.length,
    // Every result that rendered nothing is dropped from previews, so the run
    // count is recorded separately; without it a zero-item day cannot be told
    // apart from a run that evaluated nothing.
    evaluated_count: results.length,
    total_items: totalItems,
    per_watch_item_counts: watchCounts.map(({ historical_id: _historicalId, ...watch }) => watch),
    delta_vs_yesterday_send: {
      digest_count: previews.length - finiteCount(yesterday?.sentCount),
      item_count: totalItems - finiteCount(yesterday?.totalNotices),
      yesterday_present: !!yesterday,
    },
    trailing_average: trailingAverage,
    // The population the average was taken over, so a later reader never has to guess whether
    // this run was compared against items built or items delivered.
    trailing_average_basis: "built_digest_items",
    trailing_average_comparable: aggregateComparable,
    // The number the collapse/explosion ratio actually uses. Median (weekday-matched
    // when enough samples exist) so a one-day backlog cannot dominate ordinary weekdays.
    trailing_baseline: trailingBaseline,
    trailing_baseline_method: baseline.method,
    selection_funnel: selectionFunnel,
    ...(unavailable.length ? { judge_unavailable_watch_ids: [...new Set(unavailable.map(({ id }) => id))] } : {}),
    owed_drain_checks: owedDrainChecks,
    collapse_stage: collapse?.stage || null,
    observations,
    redlines,
    // Kept apart from redlines on purpose. These say a source was away; they never say our
    // digest is wrong, and they never name a digest into the delivery hold.
    upstream_incidents: upstreamIncidents,
    upstream_sources_unavailable: [...new Set(upstreamIncidents
      .map((incident) => incident.evidence.source)
      .filter(Boolean))].sort(),
    affected_digest_ids: affectedDigestIds,
    repair: {
      state: redlines.length ? "dispatch_required" : "none",
      affected_digest_ids: affectedDigestIds,
      rerun_method: "POST /admin/digest-shadow",
      rerun_scope: "full_build_path",
    },
    ontology_delta: ontologyDelta ? {
      contract: ontologyDelta.contract,
      observed_at: ontologyDelta.observed_at,
      candidate_count: ontologyDelta.candidate_count,
      emitted_count: ontologyDelta.emitted_count,
      events: ontologyDelta.emitted,
      receipts: ontologyDelta.receipts,
    } : {
      contract: ONTOLOGY_DELTA_SHADOW_CONTRACT,
      observed_at: ranAt,
      candidate_count: 0,
      emitted_count: 0,
      events: [],
      receipts: [],
    },
    previews: metadata,
    _rendered_previews: previews,
  };
}

/**
 * The most recent previously rendered preview for each named digest id, before `day`.
 * Only read for digests whose build could not reach a source this run: it is what an operator is
 * shown in place of a digest that could not be rebuilt, and it is always dated.
 */
export async function readLastGoodPreviews(db, digestIds, day) {
  const found = new Map();
  const ids = [...new Set((digestIds || []).filter(Boolean).map(String))];
  if (!db || !ids.length || !day) return found;
  for (const digestId of ids) {
    try {
      const row = await db.prepare(`SELECT run_day, item_count FROM digest_shadow_previews
        WHERE digest_id = ? AND run_day < ? ORDER BY run_day DESC LIMIT 1`)
        .bind(digestId, day).first();
      if (row?.run_day) found.set(digestId, { run_day: row.run_day, item_count: row.item_count });
    } catch {
      // A store that cannot answer leaves the incident saying so, which is still honest.
    }
  }
  return found;
}

async function readHistory(env, day, count = HISTORY_DAYS) {
  const logs = [];
  if (!env.ALERT_STATE) return logs;
  for (let i = 1; i <= count; i++) {
    const historyDay = dayOffset(day, -i);
    try {
      const raw = await env.ALERT_STATE.get(`digest:daylog:${historyDay}`);
      if (raw) logs.push(JSON.parse(raw));
    } catch {
      // Missing history reduces detector confidence but must not abort the shadow run.
    }
  }
  return logs;
}

export async function validateDigestShadowRun(env, run, {
  now = new Date(),
  ontologyDeltaCandidates = null,
  renderedContentRedlines = null,
} = {}) {
  const ontology = await import("./lib/ontology_delta_alert.mjs");
  const at = new Date(now);
  const day = at.toISOString().slice(0, 10);
  const history = await readHistory(env, day);
  const candidates = ontologyDeltaCandidates == null
    ? await ontology.buildDefaultOntologyDeltaCandidates(env.DB)
    : ontologyDeltaCandidates;
  const ontologyDelta = await ontology.reconcileOntologyDeltaCandidates(env.DB, candidates, {
    observedAt: at,
  });
  const failedDigestIds = (Array.isArray(run?.results) ? run.results : [])
    .filter((result) => result?.error)
    .map((result) => result.previewId || result.sub || result.watch);
  const lastGoodPreviews = await readLastGoodPreviews(env.DB, failedDigestIds, day);
  const heartbeatDays = Number(env?.HEARTBEAT_DAYS) || DEFAULT_HEARTBEAT_DAYS;
  const judgeHistory = await readJudgeHistory(env.DB, run?.results || [], day);
  return buildDigestShadowSummary({ run, history, judgeHistory, now: at, ontologyDelta, lastGoodPreviews, renderedContentRedlines, heartbeatDays });
}

export async function validateDigestShadowTargets(env, results, { now = new Date(), renderedContentRedlines = null } = {}) {
  const at = new Date(now);
  const day = at.toISOString().slice(0, 10);
  const history = await readHistory(env, day);
  const judgeHistory = await readJudgeHistory(env.DB, results || [], day);
  const heartbeatDays = Number(env?.HEARTBEAT_DAYS) || DEFAULT_HEARTBEAT_DAYS;
  return (results || []).map((result) => buildDigestShadowSummary({
    run: { results: [result] },
    history,
    judgeHistory,
    now: at,
    validationScope: "digest",
    heartbeatDays,
    renderedContentRedlines: renderedContentRedlines?.filter((finding) => finding.digest_id === (result.previewId || result.sub || result.watch || "unknown")),
  }));
}

export async function persistDigestShadow(db, summary, { invocationId, mode } = {}) {
  if (!db) throw new Error("digest shadow requires DB");
  if (!invocationId || !new Set(["claim", "finalize"]).has(mode)) {
    throw new Error("digest shadow owned write required");
  }
  const publicSummary = {
    ...summary,
    ...(invocationId ? { invocation_id: invocationId } : {}),
  };
  delete publicSummary._rendered_previews;
  const publicSummaryJson = JSON.stringify(publicSummary);
  const write = mode === "claim"
    ? db.prepare(`INSERT INTO digest_shadow_runs
      (run_day, ran_at, status, digest_count, total_items, summary_json)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_day) DO UPDATE SET
        ran_at = excluded.ran_at,
        status = excluded.status,
        digest_count = excluded.digest_count,
        total_items = excluded.total_items,
        summary_json = excluded.summary_json
      WHERE digest_shadow_runs.status = 'STARTED'`)
      .bind(
        summary.run_day,
        summary.ran_at,
        summary.status,
        summary.digest_count,
        summary.total_items,
        publicSummaryJson,
      )
    : db.prepare(`UPDATE digest_shadow_runs SET ran_at = ?, status = ?, digest_count = ?,
        total_items = ?, summary_json = ?
      WHERE run_day = ? AND status = 'STARTED'
      AND json_extract(summary_json, '$.invocation_id') = ?`)
      .bind(summary.ran_at, summary.status, summary.digest_count, summary.total_items,
        publicSummaryJson, summary.run_day, invocationId);
  const statements = [write];
  statements.push(db.prepare(`DELETE FROM digest_shadow_previews WHERE run_day = ?
    AND EXISTS (SELECT 1 FROM digest_shadow_runs WHERE run_day = ? AND summary_json = ?)`)
    .bind(summary.run_day, summary.run_day, publicSummaryJson));
  for (const preview of summary._rendered_previews || []) {
    statements.push(db.prepare(`INSERT INTO digest_shadow_previews
        (run_day, digest_id, recipient_redacted, subject, html, item_count, watch_counts_json)
      SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (
        SELECT 1 FROM digest_shadow_runs WHERE run_day = ? AND summary_json = ?)`)
      .bind(summary.run_day, preview.digest_id, preview.recipient_redacted, preview.subject,
        preview.html, preview.item_count, JSON.stringify(preview.watch_counts),
        summary.run_day, publicSummaryJson));
  }
  await db.batch(statements);
  const row = await db.prepare("SELECT status, summary_json FROM digest_shadow_runs WHERE run_day = ?")
    .bind(summary.run_day).first();
  const stored = row?.summary_json ? JSON.parse(row.summary_json) : null;
  const sameOwner = stored?.invocation_id === invocationId;
  const accepted = sameOwner && (row?.status === summary.status
    || row?.status !== DIGEST_SHADOW_STARTED);
  return { accepted, summary: sameOwner ? stored : null };
}

function emptyShadowSkeleton(now, status) {
  const ranAt = new Date(now).toISOString();
  const day = ranAt.slice(0, 10);
  return {
    contract: DIGEST_SHADOW_CONTRACT,
    run_day: day,
    ran_at: ranAt,
    ok: status === DIGEST_SHADOW_READY || status === DIGEST_SHADOW_STARTED || status === DIGEST_SHADOW_DEGRADED_UPSTREAM,
    status,
    digest_count: 0,
    evaluated_count: 0,
    total_items: 0,
    per_watch_item_counts: [],
    delta_vs_yesterday_send: {
      digest_count: 0,
      item_count: 0,
      yesterday_present: false,
    },
    trailing_average: 0,
    trailing_average_basis: "built_digest_items",
    trailing_average_comparable: false,
    trailing_baseline: 0,
    trailing_baseline_method: "unavailable",
    selection_funnel: emptyFunnel(),
    owed_drain_checks: [],
    collapse_stage: null,
    observations: [],
    redlines: [],
    upstream_incidents: [],
    upstream_sources_unavailable: [],
    affected_digest_ids: [],
    repair: {
      state: "none",
      affected_digest_ids: [],
      rerun_method: "POST /admin/digest-shadow",
      rerun_scope: "full_build_path",
    },
    ontology_delta: {
      contract: ONTOLOGY_DELTA_SHADOW_CONTRACT,
      observed_at: ranAt,
      candidate_count: 0,
      emitted_count: 0,
      events: [],
      receipts: [],
    },
    previews: [],
  };
}

/** Same-day placeholder written before advisory freshness so a killed cron is never MISSING_RUN. */
export function buildDigestShadowStartedSummary(now = new Date()) {
  const summary = emptyShadowSkeleton(now, DIGEST_SHADOW_STARTED);
  summary.phase = "started";
  summary.complete = false;
  return summary;
}

/**
 * Explicit failure summary for a rehearsal that threw before it could finish.
 * Uses a run-level redline so hold policy stays fail-open (ALL_DIGESTS_ELIGIBLE)
 * while still leaving a same-day D1 row the monitor can read instead of MISSING_RUN.
 */
export function buildDigestShadowFailureSummary(error, now = new Date()) {
  const summary = emptyShadowSkeleton(now, DIGEST_SHADOW_ATTENTION);
  const message = String(error?.message || error || "digest shadow failed");
  summary.ok = false;
  summary.phase = "failed";
  summary.complete = false;
  summary.redlines = [redline(
    "render_error",
    "run",
    "The digest shadow rehearsal failed before it could finish.",
    { error: message },
  )];
  summary.repair = {
    state: "dispatch_required",
    affected_digest_ids: [],
    rerun_method: "POST /admin/digest-shadow",
    rerun_scope: "full_build_path",
  };
  summary.failure = { error: message };
  return summary;
}

async function updateOwnedShadowSummary(db, summary, invocationId) {
  const publicSummary = { ...summary, invocation_id: invocationId };
  delete publicSummary._rendered_previews;
  await db.prepare(`UPDATE digest_shadow_runs SET summary_json = ? WHERE run_day = ? AND status = ?
    AND json_extract(summary_json, '$.invocation_id') = ?
    AND json_extract(summary_json, '$.result_revision') = ?`)
    .bind(JSON.stringify(publicSummary), summary.run_day, summary.status, invocationId,
      summary.result_revision).run();
  const row = await db.prepare("SELECT status, summary_json FROM digest_shadow_runs WHERE run_day = ?")
    .bind(summary.run_day).first();
  const stored = row?.summary_json ? JSON.parse(row.summary_json) : null;
  return row?.status === summary.status && stored?.invocation_id === invocationId
    && stored?.result_revision === summary.result_revision;
}

export const DIGEST_SHADOW_LEDGER_PREFIX = "ops:digest:shadow:";
export const DIGEST_SHADOW_REASON_CODE_LIMIT = 3;

function trimmedReceiptText(value, limit = 200) {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? text.slice(0, limit) : "";
}

function shadowReceiptDay(value) {
  return new Date(value).toISOString().slice(0, 10);
}

function shadowReceiptOwner(summary) {
  return summary?.rebuild_finalization_id || summary?.invocation_id || null;
}

function shadowReceiptRevision(summary) {
  return summary?.result_revision || shadowReceiptOwner(summary);
}

export async function recordDigestShadowReceipt(env, summary, now = new Date(), error = null) {
  const redlines = Array.isArray(summary?.redlines) ? summary.redlines : [];
  const codes = [...new Set(redlines.map((item) => trimmedReceiptText(item?.code, 60)).filter(Boolean))];
  const complete = summary?.rebuild_complete !== false;
  const failed = error != null;
  const started = !failed && (summary?.status === "STARTED" || summary?.phase === "started");
  const status = failed
    ? "FAILED"
    : started
      ? "STARTED"
      : !complete
        ? "PARTIAL"
        : (summary?.ok === true && summary?.status !== "DEGRADED_UPSTREAM" ? "READY" : "DEGRADED");
  const wallClock = new Date().toISOString();
  const day = shadowReceiptDay(now);
  const receipt = {
    schema: "cityscroll.digest-shadow-ready-receipt.v1",
    day,
    observed_at: now.toISOString(),
    ...(failed || started ? {} : { finalized_at: wallClock }),
    status,
    complete: failed || started ? false : complete,
    redlines: redlines.length,
    redline_codes: codes.slice(0, DIGEST_SHADOW_REASON_CODE_LIMIT),
    reason: trimmedReceiptText(redlines[0]?.reason, 200)
      || (failed ? trimmedReceiptText(String(error?.message || error), 200) : null)
      || (started ? "rehearsal started; final status pending" : null),
    digest_count: Number(summary?.digest_count) || 0,
    evaluated_count: Number(summary?.evaluated_count) || 0,
    total_items: Number(summary?.total_items) || 0,
    collapse_stage: summary?.collapse_stage || null,
    selection_funnel: summary?.selection_funnel || null,
    error: failed ? String(error?.message || error) : null,
    ...(summary?.rebuild_run_id ? { rebuild_run_id: summary.rebuild_run_id } : {}),
    ...(shadowReceiptOwner(summary) ? { owner: shadowReceiptOwner(summary) } : {}),
    ...(shadowReceiptRevision(summary) ? { result_revision: shadowReceiptRevision(summary) } : {}),
  };
  const revision = shadowReceiptRevision(summary);
  if (env?.ALERT_STATE?.put) {
    if (revision) await env.ALERT_STATE.put(`${DIGEST_SHADOW_LEDGER_PREFIX}${day}:${revision}`, JSON.stringify(receipt));
    await env.ALERT_STATE.put(`${DIGEST_SHADOW_LEDGER_PREFIX}${day}`, JSON.stringify(receipt));
  }
  return receipt;
}

async function persistShadowState(env, summary, {
  now = new Date(),
  error = null,
  invocationId,
  mode,
  recordHoldFn = null,
  recordReceiptFn = null,
} = {}) {
  if (!env?.DB) throw new Error("digest shadow requires DB");
  if (!invocationId) throw new Error("digest shadow invocation id required");
  const at = new Date(now);
  const { recordDigestShadowHoldState } = await import("./digest_shadow_hold.mjs");
  const ownedSummary = {
    ...summary,
    invocation_id: invocationId,
    result_revision: summary.result_revision
      || (mode === "claim" ? `${invocationId}:started` : crypto.randomUUID()),
  };
  const persisted = await persistDigestShadow(env.DB, ownedSummary, { invocationId, mode });
  if (!persisted.accepted) return { ...ownedSummary, write_accepted: false };
  const effectiveSummary = { ...persisted.summary };
  effectiveSummary.hold = await (recordHoldFn || recordDigestShadowHoldState)(env.DB, effectiveSummary, {
    now: at,
    receiptStore: env.ALERT_STATE,
  });
  if (effectiveSummary.hold?.write_accepted === false) {
    return { ...effectiveSummary, write_accepted: false };
  }
  if (!(await updateOwnedShadowSummary(env.DB, effectiveSummary, invocationId))) {
    return { ...effectiveSummary, write_accepted: false };
  }
  const receiptError = effectiveSummary.phase === "failed"
    ? (error || effectiveSummary.failure?.error || "digest shadow failed")
    : null;
  effectiveSummary.receipt = await (recordReceiptFn || recordDigestShadowReceipt)(
    env, effectiveSummary, at, receiptError,
  );
  const out = { ...effectiveSummary, write_accepted: true };
  delete out._rendered_previews;
  return out;
}

/** Persist the run-day STARTED row and ledger receipt before advisory freshness. */
export async function persistDigestShadowStarted(env, {
  now = new Date(),
  invocationId = crypto.randomUUID(),
} = {}) {
  return persistShadowState(env, buildDigestShadowStartedSummary(now), {
    now,
    invocationId,
    mode: "claim",
  });
}

/**
 * Persist a same-day failure row, hold decision, and FAILED ledger receipt
 * so a thrown rehearsal never reads as MISSING_RUN / rehearsal-stale.
 */
export async function persistDigestShadowFailure(env, error, {
  now = new Date(),
  invocationId,
  recordHoldFn = null,
  recordReceiptFn = null,
} = {}) {
  return persistShadowState(env, buildDigestShadowFailureSummary(error, now), {
    now,
    error,
    invocationId,
    mode: "finalize",
    recordHoldFn,
    recordReceiptFn,
  });
}

/** Finalize an invocation-owned D1 row, hold decision, and ledger receipt. */
export async function finalizeDigestShadowRun(env, summary, {
  now = new Date(),
  error = null,
  invocationId,
  recordHoldFn = null,
  recordReceiptFn = null,
} = {}) {
  return persistShadowState(env, {
    ...summary,
    phase: "finalized",
    complete: true,
  }, {
    now,
    error,
    invocationId,
    mode: "finalize",
    recordHoldFn,
    recordReceiptFn,
  });
}

function freshnessIncident(reason, evidence = {}) {
  return {
    code: UPSTREAM_UNAVAILABLE,
    digest_id: "watch:notices-freshness",
    watch_id: null,
    reason: "A source the digest reads did not answer within its retry budget.",
    evidence: {
      error: String(reason || "notice freshness degraded"),
      source: "soda",
      ...evidence,
    },
    degraded_output: {
      mode: "none",
      reason: "advisory notice freshness stopped before the rehearsal",
    },
  };
}

/**
 * When advisory freshness hits its hard budget or throws, keep every digest eligible and
 * record DEGRADED_UPSTREAM on an otherwise READY rehearsal.
 */
export function applyFreshnessDegradation(summary, freshness) {
  if (!summary || !freshness?.degraded) return summary;
  const incident = freshnessIncident(freshness.reason, {
    http_status: freshness.http_status ?? null,
    attempts: freshness.attempts ?? 1,
    budget_ms: freshness.budget_ms ?? DIGEST_SHADOW_FRESHNESS_BUDGET_MS,
    subrequest_budget: freshness.subrequest_budget ?? DIGEST_SHADOW_FRESHNESS_SUBREQUEST_BUDGET,
    subrequests: freshness.subrequests ?? null,
    elapsed_ms: freshness.elapsed_ms ?? null,
  });
  const upstreamIncidents = [...(Array.isArray(summary.upstream_incidents) ? summary.upstream_incidents : []), incident];
  const sources = [...new Set([
    ...(Array.isArray(summary.upstream_sources_unavailable) ? summary.upstream_sources_unavailable : []),
    "soda",
  ])].sort();
  const status = summary.status === DIGEST_SHADOW_ATTENTION
    ? DIGEST_SHADOW_ATTENTION
    : DIGEST_SHADOW_DEGRADED_UPSTREAM;
  return {
    ...summary,
    status,
    ok: summary.redlines?.length ? false : true,
    upstream_incidents: upstreamIncidents,
    upstream_sources_unavailable: sources,
    freshness: {
      degraded: true,
      reason: String(freshness.reason || "notice freshness degraded"),
      attempts: freshness.attempts ?? 1,
    },
  };
}

/**
 * Run notice ingest + prewarm under a hard wall-time and subrequest budget.
 * Exhaustion or throw returns degraded=true; callers still run the rehearsal.
 */
export async function runBudgetedNoticeFreshness(env, {
  budgetMs = DIGEST_SHADOW_FRESHNESS_BUDGET_MS,
  maxSubrequests = DIGEST_SHADOW_FRESHNESS_SUBREQUEST_BUDGET,
  ingestFn,
  prewarmFn,
  acquisitionFn = null,
  runId = null,
  now = Date.now(),
  fetchImpl = globalThis.fetch,
} = {}) {
  const startedAt = Number(now) || Date.now();
  const budget = {
    budget_ms: budgetMs,
    subrequest_budget: maxSubrequests,
    subrequests: 0,
    elapsed_ms: 0,
  };
  const controller = new AbortController();
  let pageAttempts = 1;
  const countingFetch = (...args) => {
    budget.subrequests += 1;
    if (budget.subrequests > maxSubrequests) {
      const error = new Error(
        `digest shadow freshness subrequest budget exhausted (${maxSubrequests})`,
      );
      error.code = "FRESHNESS_SUBREQUEST_BUDGET";
      return Promise.reject(error);
    }
    const [input, init = {}] = args;
    return fetchImpl(input, { ...init, signal: controller.signal });
  };
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`digest shadow freshness time budget exhausted (${budgetMs}ms)`);
      error.code = "FRESHNESS_TIME_BUDGET";
      controller.abort(error);
      reject(error);
    }, budgetMs);
    // The timer must stay scheduled. Dropping it lets a hung read hold the
    // isolate until the platform kills it, which never returns this budget.
  });
  const work = async () => {
    const ingest = ingestFn || (await import("./ingest.mjs")).ingestNotices;
    const prewarm = prewarmFn || (await import("./notice.mjs")).prewarmNotices;
    // A gateway can recover between two reads. Both attempts consume the same
    // subrequest allowance and share the original abort deadline.
    const fetchNoticePage = async (url, init) => {
      pageAttempts = 1;
      const response = await countingFetch(url, init);
      if (![502, 503, 504, 524].includes(response.status) || budget.subrequests >= maxSubrequests) return response;
      await response.body?.cancel();
      controller.signal.throwIfAborted();
      pageAttempts = 2;
      return countingFetch(url, init);
    };
    const ingestOptions = { fetchFn: fetchNoticePage, signal: controller.signal };
    const ingestWork = async () => {
      const result = await ingest(env, ingestOptions);
      controller.signal.throwIfAborted();
      return result;
    };
    const result = acquisitionFn
      ? await acquisitionFn(env, "city-record", runId, ingestWork, { signal: controller.signal })
      : await ingestWork();
    controller.signal.throwIfAborted();
    const prewarmResult = await prewarm(env, result?.noticeRequestIds, {
      signal: controller.signal,
    });
    controller.signal.throwIfAborted();
    return { result, prewarm: prewarmResult };
  };
  try {
    const result = await Promise.race([work(), timeout]);
    budget.elapsed_ms = Date.now() - startedAt;
    return { ok: true, degraded: false, ...budget, ...result };
  } catch (error) {
    budget.elapsed_ms = Date.now() - startedAt;
    return {
      ok: false,
      degraded: true,
      reason: String(error?.message || error),
      code: error?.code || null,
      attempts: pageAttempts,
      ...budget,
    };
  } finally {
    clearTimeout(timer);
  }
}

// Update only an in-flight marker. Never replace a completed summary or its previews.
// Progress contains stage/count/time only, so it is safe for operator diagnostics.
export async function recordDigestShadowProgress(db, day, progress, now = new Date(), invocationId = null) {
  await db.prepare(`UPDATE digest_shadow_runs SET summary_json = json_set(summary_json,
    '$.phase', ?, '$.evaluated_count', ?, '$.progress_at', ?)
    WHERE run_day = ? AND status = 'STARTED'
    AND (? IS NULL OR json_extract(summary_json, '$.invocation_id') = ?)
    AND COALESCE(json_extract(summary_json, '$.evaluated_count'), 0) <= ?`)
    .bind(progress.phase, progress.evaluated_count, new Date(now).toISOString(), day,
      invocationId, invocationId, progress.evaluated_count).run();
}

/**
 * After STARTED, stamp the in-flight row with the checkpointed rebuild run id so
 * operators see queue handoff instead of a silent inline stall. Advisory freshness
 * may still be running; it is attached later and must not block this stamp.
 * Keeps status STARTED until the rebuild finalizes the day.
 */
export async function markDigestShadowRebuildQueued(env, {
  day,
  rebuildRunId,
  invocationId,
  now = new Date(),
  freshness = null,
} = {}) {
  if (!env?.DB?.prepare || !day || !rebuildRunId || !invocationId) {
    throw new Error("digest shadow rebuild queue stamp requires DB, day, rebuildRunId, and invocationId");
  }
  const row = await env.DB.prepare(
    "SELECT summary_json FROM digest_shadow_runs WHERE run_day = ? AND status = 'STARTED'",
  ).bind(day).first();
  if (!row?.summary_json) return { write_accepted: false, reason: "started-row-absent" };
  let summary;
  try {
    summary = JSON.parse(row.summary_json);
  } catch {
    return { write_accepted: false, reason: "started-row-unreadable" };
  }
  if (summary.invocation_id && summary.invocation_id !== invocationId) {
    return { write_accepted: false, reason: "invocation-mismatch" };
  }
  let next = {
    ...summary,
    status: DIGEST_SHADOW_STARTED,
    phase: "rebuild_queued",
    progress_at: new Date(now).toISOString(),
    rebuild_run_id: rebuildRunId,
    rebuild_complete: false,
    repair: {
      ...(summary.repair || {}),
      state: "rebuild_queued",
      affected_digest_ids: summary.repair?.affected_digest_ids || [],
      rerun_method: "POST /admin/digest-shadow",
      rerun_scope: "checkpointed_digest_queue",
      rebuild_run_id: rebuildRunId,
    },
  };
  // Attach advisory freshness for the later rebuild merge, but keep STARTED so
  // hold/monitor still see an in-flight handoff rather than a terminal status.
  if (freshness?.degraded) {
    const degraded = applyFreshnessDegradation(next, freshness);
    next = {
      ...degraded,
      status: DIGEST_SHADOW_STARTED,
    };
  }
  const write = await env.DB.prepare(`UPDATE digest_shadow_runs SET summary_json = ?
    WHERE run_day = ? AND status = 'STARTED'
    AND json_extract(summary_json, '$.invocation_id') = ?`)
    .bind(JSON.stringify(next), day, invocationId).run();
  return {
    write_accepted: Number(write?.meta?.changes) > 0,
    summary: next,
  };
}

/**
 * Record advisory freshness on a row that is already handed to the rebuild queue.
 *
 * The compare-and-set refuses when the row changes between the read and the
 * write, or when the row is no longer STARTED. Phase and rebuild progress
 * already on the row are kept. Status stays STARTED so the queue can still finalize.
 */
export async function recordDigestShadowQueuedFreshness(env, {
  day,
  rebuildRunId,
  invocationId,
  freshness,
} = {}) {
  if (!env?.DB?.prepare || !day || !rebuildRunId || !freshness?.degraded) {
    return { write_accepted: false, reason: "not-degraded" };
  }
  const row = await env.DB.prepare(
    "SELECT summary_json FROM digest_shadow_runs WHERE run_day = ? AND status = 'STARTED'",
  ).bind(day).first();
  if (!row?.summary_json) return { write_accepted: false, reason: "started-row-absent" };
  let summary;
  try {
    summary = JSON.parse(row.summary_json);
  } catch {
    return { write_accepted: false, reason: "started-row-unreadable" };
  }
  if (summary.rebuild_run_id !== rebuildRunId) {
    return { write_accepted: false, reason: "rebuild-mismatch" };
  }
  if (summary.invocation_id && invocationId && summary.invocation_id !== invocationId) {
    return { write_accepted: false, reason: "invocation-mismatch" };
  }
  const degraded = applyFreshnessDegradation(summary, freshness);
  const next = {
    ...degraded,
    status: DIGEST_SHADOW_STARTED,
    phase: summary.phase || "rebuild_queued",
    rebuild_run_id: summary.rebuild_run_id,
    rebuild_complete: summary.rebuild_complete === true,
  };
  const write = await env.DB.prepare(`UPDATE digest_shadow_runs SET summary_json = ?
    WHERE run_day = ? AND status = 'STARTED'
    AND summary_json = ?`)
    .bind(JSON.stringify(next), day, row.summary_json).run();
  return {
    write_accepted: Number(write?.meta?.changes) > 0,
    summary: next,
  };
}

/** Run the real digest builders with delivery, queue fan-out, and state advancement disabled. */
export async function runDigestShadow(env, {
  now = new Date(),
  runAlertsFn = null,
  ontologyDeltaCandidates = null,
  suppressPersonalizedLogs = true,
  invocationId = null,
} = {}) {
  if (!env.DB) throw new Error("digest shadow requires DB");
  const { runAlerts } = runAlertsFn
    ? { runAlerts: runAlertsFn }
    : await import("./alerts.mjs");
  const at = new Date(now);
  const day = at.toISOString().slice(0, 10);
  const onProgress = (progress) => recordDigestShadowProgress(env.DB, day, progress, new Date(), invocationId);
  const shadowEnv = { ...env, ALERTS_LIVE: "false", QUEUE_DIGESTS: "false" };
  const run = await runAlerts(shadowEnv, undefined, {
    now: at,
    live: false,
    forceInline: true,
    queueCapSemantics: env.QUEUE_DIGESTS === "true" && !!env.DIGEST_QUEUE,
    capturePreviews: true,
    previewOnly: true,
    advanceState: false,
    persist: false,
    simulateDryRunCounters: true,
    // A rehearsal consumes the same materialized forecasts as delivery; acquisition is a
    // separate job and must not stall validation or mutate forecast caches during a preview.
    skipForecastingPipelines: true,
    onProgress,
    suppressDryRunLogs: suppressPersonalizedLogs,
  });
  await onProgress({ phase: "history_and_ontology", evaluated_count: run?.results?.length || 0 });
  return validateDigestShadowRun(env, run, { now: at, ontologyDeltaCandidates });
}

export async function readDigestShadow(db, { day = null, digestId = null } = {}) {
  if (!db) return null;
  const runRow = day
    ? await db.prepare("SELECT summary_json FROM digest_shadow_runs WHERE run_day = ?").bind(day).first()
    : await db.prepare("SELECT summary_json FROM digest_shadow_runs ORDER BY run_day DESC LIMIT 1").first();
  if (!runRow?.summary_json) return null;
  const summary = JSON.parse(runRow.summary_json);
  if (!digestId) return { summary };
  const preview = await db.prepare(`SELECT run_day, digest_id, recipient_redacted, subject, html,
      item_count, watch_counts_json
      FROM digest_shadow_previews WHERE run_day = ? AND digest_id = ?`)
    .bind(summary.run_day, digestId).first();
  if (preview) return { summary, preview: shapePreview(preview, { runDay: summary.run_day }) };
  // Nothing was rendered for this id today. When the reason is a source that did not answer, the
  // last digest we did render is served instead of an empty response — labelled with the day it
  // was built and the outage that is standing in its place, never presented as today's.
  const incident = (summary.upstream_incidents || []).find((item) => item.digest_id === digestId);
  if (!incident) return { summary, preview: null };
  const stale = await db.prepare(`SELECT run_day, digest_id, recipient_redacted, subject, html,
      item_count, watch_counts_json
      FROM digest_shadow_previews WHERE digest_id = ? AND run_day < ? ORDER BY run_day DESC LIMIT 1`)
    .bind(digestId, summary.run_day).first();
  if (!stale) return { summary, preview: null, upstream_incident: incident };
  return {
    summary,
    upstream_incident: incident,
    preview: {
      ...shapePreview(stale, { runDay: summary.run_day }),
      source_status: "upstream_unavailable",
      served_from_run_day: stale.run_day,
      current_for_run_day: false,
    },
  };
}

function shapePreview(row, { runDay }) {
  return {
    run_day: row.run_day,
    digest_id: row.digest_id,
    recipient: row.recipient_redacted || null,
    recipient_redacted: row.recipient_redacted,
    subject: row.subject,
    html: row.html,
    item_count: row.item_count,
    watch_counts: JSON.parse(row.watch_counts_json || "[]"),
    source_status: "current",
    served_from_run_day: row.run_day,
    current_for_run_day: row.run_day === runDay,
  };
}
