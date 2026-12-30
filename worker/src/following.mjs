import committedLeads from "../../site/data/leads.json" with { type: "json" };
import { projectLeadDetail } from "../../capabilities/leads.mjs";
import { publicDocumentCache, publicDocumentUrl } from "./lib/public_document_cache.mjs";
import suggestedTemplates from "../../site/data/following_procurement_suggestions.json" with { type: "json" };
import {
  followingCadenceLabel,
  buildFollowingViewModel,
  followingLensNeedsRedirect,
  renderFollowingDocument,
  buildFollowingGraphContext,
  followingWatchScopeLinksHtml,
  watchFromFollowingParams,
} from "../../site/following_view.mjs";
import {
  compileSub,
  ensureLandProjectCatalogRows,
  ensureProcurementDigestSnapshot,
  getProcurementDigestSnapshot,
  landProjectCatalogRows,
  rowsForCompiledQuery,
} from "./lib/compile.mjs";
import { evaluateMeetingAvailabilityRows } from "../../capabilities/meeting_availability.mjs";
import { feedItems } from "./lib/feed.mjs";
import { prepareWatchFilter, publicWatchFilter, resolveLens } from "./lib/filter.mjs";
import {
  evaluateAdmittedTextQueryWatch,
  TEXT_QUERY_EVAL_STATUS,
} from "./lib/evaluate_watch_text_query.mjs";
import { textQueryEvaluationSupported } from "../../site/watch_text_query.mjs";
import { previewQueryRevision } from "../../site/watch_text_query_ui.mjs";
import { corsHeaders } from "./lib/cors.mjs";
import { emailFromRequest } from "./session.mjs";
import { issuePrefsCredential, listWatchesForEmail } from "./prefs.mjs";
import { followingPersonalIslandHtml } from "../../site/following_personal_state.mjs";
import { landNtaWatchMatchingIds } from "../../site/land_nta_watch_scope.mjs";
import { normalizeGeographyKey } from "../../site/scope_v0.mjs";

const SITE_ORIGIN = "https://cityscroll.org";
const LEGACY_DOCUMENT_HOSTS = new Set(["api.cityscroll.org", "api.crol-list.org"]);
function esc(value) {
  return String(value ?? "").replace(/[<>&"']/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

function landGeographyKeysFromFilter(filter = {}) {
  return [...new Set(
    (Array.isArray(filter.geographies) ? filter.geographies : [filter.geography])
      .map(normalizeGeographyKey)
      .filter(Boolean),
  )].sort();
}

let landPlaceMembershipCache = null;
let landPlaceMembershipPromise = null;

/** Load the committed public place-membership index (lazy; off Worker startup). */
export async function ensureLandPlaceMembershipForPreview(override) {
  if (override !== undefined) return override;
  if (landPlaceMembershipCache) return landPlaceMembershipCache;
  if (!landPlaceMembershipPromise) {
    landPlaceMembershipPromise = import("../../site/data/land_place_membership.json", { with: { type: "json" } })
      .then((module) => {
        landPlaceMembershipCache = module.default;
        return landPlaceMembershipCache;
      })
      .catch((error) => {
        landPlaceMembershipPromise = null;
        throw error;
      });
  }
  return landPlaceMembershipPromise;
}

/** Test-only: clear the lazy membership cache so the next ensure reloads. */
export function resetLandPlaceMembershipForPreviewForTests() {
  landPlaceMembershipCache = null;
  landPlaceMembershipPromise = null;
}

/**
 * Land geography Following previews read the public place-membership index and
 * admitted project catalog. Delivery still uses the Near You activity artifact
 * and stays fail-closed when that artifact is missing.
 */
async function previewLandGeographyWatch(watch, todayISO, options = {}) {
  try {
    await ensureLandProjectCatalogRows();
    const catalogRows = landProjectCatalogRows() || [];
    const placeMembership = await ensureLandPlaceMembershipForPreview(options.placeMembership);
    const match = landNtaWatchMatchingIds({
      filter: watch.filter || {},
      catalogRows,
      placeMembership,
      source: "browse",
      today: todayISO,
    });
    if (match.status === "unavailable") {
      return {
        items: [],
        count: null,
        error: "The public data source is unavailable right now. The saved criteria are still shown.",
        status: "unavailable",
        availabilityCounts: null,
      };
    }
    if (match.status !== "ready") {
      return {
        items: [],
        count: null,
        error: "This scope cannot be previewed yet. You can still manage existing alerts below.",
        status: null,
        availabilityCounts: null,
      };
    }
    const byId = new Map(catalogRows.map((row) => [row.project_id, row]));
    const rows = match.ids.map((id) => byId.get(id)).filter(Boolean);
    return {
      items: feedItems("rezone", rows).slice(0, 5),
      count: rows.length,
      error: null,
      status: "complete",
      availabilityCounts: null,
    };
  } catch {
    return {
      items: [],
      count: null,
      error: "The public data source is unavailable right now. The saved criteria are still shown.",
      status: "unavailable",
      availabilityCounts: null,
    };
  }
}

function publicHeaders() {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=120, s-maxage=300, stale-while-revalidate=3600",
    "Content-Security-Policy": "default-src 'self'; script-src 'self' https://cityscroll.org https://challenges.cloudflare.com https://static.cloudflareinsights.com; style-src 'self' https://cityscroll.org https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' https://api.cityscroll.org https://challenges.cloudflare.com https://cloudflareinsights.com; frame-src https://challenges.cloudflare.com; base-uri 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": SITE_ORIGIN,
  };
}

function previewItemFromRow(row) {
  const evidence = row?.text_query_evidence;
  const excerpt = evidence?.groups?.find((group) => group?.field && group.field !== "title")?.passage
    || evidence?.groups?.find((group) => group?.passage)?.passage
    || null;
  return { excerpt };
}

function latestLeadReadDate(lead, fallback) {
  let latest = "";
  const readings = Array.isArray(lead?.what_was_read) ? lead.what_was_read : [];
  for (const r of readings) {
    if (typeof r?.read_on === "string" && r.read_on > latest) latest = r.read_on;
  }
  return latest || fallback;
}

async function previewFor(watch, fetchImpl, todayISO = new Date().toISOString().slice(0, 10), env = {}, options = {}) {
  if (watch?.lens === "lead") {
    const slug = String(watch?.filter?.lead_slug || "").trim();
    const leadsDoc = env?.LEADS_READ_MODEL || committedLeads;
    let lead = null;
    try {
      lead = slug ? projectLeadDetail(leadsDoc, slug) : null;
    } catch {
      lead = null;
    }
    if (!lead) {
      return {
        items: [],
        count: 0,
        error: "That lead is not published. Choose a lead from /leads/ to follow.",
        status: "not_found",
        availabilityCounts: null,
      };
    }
    const readOn = latestLeadReadDate(lead, leadsDoc.generated_at || todayISO);
    const outOf = `${Number(lead.count).toLocaleString("en-US")} of ${Number(lead.out_of).toLocaleString("en-US")} ${lead.out_of_label}`;
    return {
      items: [{
        id: `lead:${lead.slug}`,
        title: lead.title,
        url: `${SITE_ORIGIN}/leads/${lead.slug}`,
        link: `${SITE_ORIGIN}/leads/${lead.slug}`,
        agency: lead.mismatch_kind,
        date: readOn,
        summary: `${outOf}. Usually: ${lead.ordinary_explanations?.[0] || ""}`,
      }],
      count: 1,
      error: null,
      status: "complete",
      availabilityCounts: null,
    };
  }
  // Money/entity previews read the procurement digest snapshot; load it lazily on
  // first use (off the Worker startup path — error 10021) before compiling or
  // evaluating. Other lenses never trigger the ~11MB parse into the request heap.
  if (watch?.lens === "money" || watch?.lens === "entity") await ensureProcurementDigestSnapshot();
  // Land geography previews use the public place-membership index so signed-out
  // visitors see the same project identifiers as signed-in visitors. Digest
  // delivery keeps the Near You activity path and its fail-closed skip.
  if (watch?.lens === "land" && landGeographyKeysFromFilter(watch.filter).length) {
    return previewLandGeographyWatch(watch, todayISO, options);
  }
  if (watch?.filter?.text_query && textQueryEvaluationSupported(watch.lens)) {
    try {
      const evaluated = await evaluateAdmittedTextQueryWatch({
        db: env.DB || null,
        snapshot: getProcurementDigestSnapshot(),
        env,
        sub: watch,
        todayISO,
        limit: 5,
        cursor: options.cursor || null,
        clock: todayISO,
        sourceRows: options.sourceRows || null,
      });
      const revision = previewQueryRevision(watch.filter);
      if (evaluated.status === TEXT_QUERY_EVAL_STATUS.unavailable) {
        return {
          items: [],
          count: null,
          error: "The preview is not ready. Your wording is still here.",
          status: TEXT_QUERY_EVAL_STATUS.unavailable,
          continuation: null,
          excludedItems: [],
          queryRevision: revision,
        };
      }
      let evaluatedRows = evaluated.rows;
      let availabilityCounts = null;
      if (watch.lens === "meetings" && watch.filter?.availability) {
        const availability = evaluateMeetingAvailabilityRows(evaluatedRows, watch.filter.availability, { asOf: todayISO });
        evaluatedRows = availability.rows;
        availabilityCounts = availability.counts;
      }
      const kind = watch.lens === "meetings"
        ? "meetings"
        : evaluatedRows[0]?.type_of_notice_description === "Award"
          || (evaluatedRows[0]?.procurement_id && !evaluatedRows[0]?.request_id)
          ? "award"
          : "rfp";
      const items = feedItems(kind, evaluatedRows)
        .slice(0, 5)
        .map((item, index) => ({ ...item, ...previewItemFromRow(evaluatedRows[index]) }));
      return {
        items,
        count: items.length,
        error: null,
        status: evaluated.status,
        continuation: evaluated.continuation,
        excludedItems: (evaluated.excludedRows || []).map((row) => ({
          id: row.meeting_id || row.request_id || row.procurement_id,
          title: row.short_title || row.title || row.request_id,
          url: row.meeting_id
            ? `https://cityscroll.org/meetings/${encodeURIComponent(row.meeting_id)}/`
            : row.request_id
              ? `https://cityscroll.org/notices/${encodeURIComponent(row.request_id)}`
              : null,
          excerpt: row.text_query_evidence?.exclusion?.passage || null,
        })),
        availabilityCounts,
        queryRevision: revision,
      };
    } catch {
      return {
        items: [],
        count: null,
        error: "The preview is not ready. Your wording is still here.",
        status: TEXT_QUERY_EVAL_STATUS.unavailable,
        continuation: null,
        excludedItems: [],
        queryRevision: previewQueryRevision(watch.filter),
      };
    }
  }
  const query = compileSub(watch, todayISO);
  if (!query) return { items: [], error: "This scope cannot be previewed yet. You can still manage existing alerts below." };
  try {
    let rows;
    let availabilityCounts = null;
    if (watch.lens === "meetings" && watch.filter?.availability) {
      const baseWatch = { ...watch, filter: { ...watch.filter } };
      delete baseWatch.filter.availability;
      const baseQuery = compileSub(baseWatch, todayISO);
      if (!baseQuery) return { items: [], error: "This scope cannot be previewed yet. You can still manage existing alerts below." };
      const baseRows = await rowsForCompiledQuery(baseQuery, env, fetchImpl);
      const evaluated = evaluateMeetingAvailabilityRows(baseRows, watch.filter.availability, { asOf: todayISO });
      rows = evaluated.rows;
      availabilityCounts = evaluated.counts;
    } else {
      rows = await rowsForCompiledQuery(query, env, fetchImpl);
    }
    if (!Array.isArray(rows)) rows = [];
    if (query.postFilter) rows = rows.filter(query.postFilter);
    return {
      items: feedItems(query.kind, rows).slice(0, 5),
      count: rows.length,
      error: null,
      status: "complete",
      availabilityCounts,
    };
  } catch {
    return { items: [], error: "The public data source is unavailable right now. The saved criteria are still shown.", status: "unavailable", availabilityCounts: null };
  }
}

function personalHeaders(request, env) {
  const origin = request.headers.get("origin") || SITE_ORIGIN;
  return {
    ...corsHeaders(origin, env, { methods: "GET, OPTIONS", credentials: true }),
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    Vary: "Origin, Cookie",
  };
}

function hiddenCredential(token, watch) {
  return `<input type="hidden" name="token" value="${esc(token)}"><input type="hidden" name="key" value="${esc(watch.key)}">`;
}

function watchFacts(context) {
  const rows = [
    ["Topic", context.topicLabel || context.lens || "Contracts"],
    ["Place", context.placeLabel || "Citywide"],
    ["Community Board", context.communityBoardLabel || null],
    ["Keyword", context.keywordLabel || null],
    ["Agency", context.agencyLabel || null],
    ["District", context.districtLabel || null],
  ].filter(([, value]) => value);
  if (!rows.length) return "";
  return `<details class="following-watch-facts">
      <summary>Technical details</summary>
      <dl class="following-watch-fact-list">
        ${rows.map(([term, value]) => `<div class="following-watch-fact"><dt>${esc(term)}</dt><dd>${esc(value)}</dd></div>`).join("")}
      </dl>
    </details>`;
}

function personalWatchHtml(watch, credential) {
  const action = watch.paused ? "unpause" : "pause";
  const context = buildFollowingGraphContext(watch, { backToEntity: true });
  const summary = context.ruleSentence || watch.query || "Custom alert";
  const status = watch.paused ? "Paused" : "Active";
  const cadenceLabel = followingCadenceLabel(watch.freq || watch.frequency);
  return `<article class="following-watch" data-watch-key="${esc(watch.key)}" data-watch-lens="${esc(watch.lens)}" data-watch-filter="${esc(JSON.stringify(publicWatchFilter(watch.filter)))}" data-watch-freq="${esc(watch.freq || watch.frequency || "daily")}">
    <div class="following-watch-heading">
      <h3>${esc(summary)}</h3>
      <p class="watch-meta">${status} · ${esc(cadenceLabel)}</p>
    </div>
    <div class="following-watch-actions">
      ${context.currentMatchesHref ? `<a class="following-current-matches" href="${esc(context.currentMatchesHref)}">See current matches</a>` : ""}
      ${watch.lens === "money" || watch.lens === "meetings" ? `<a class="following-change-matching" data-following-change-matching href="${esc(context.followingHref)}">${esc("Change what this matches")}</a>` : ""}
      ${followingWatchScopeLinksHtml(context, { entityClass: "following-watch-entity" })}
    </div>
    ${watchFacts(context)}
    <div class="following-watch-controls">
      <form method="post" action="${SITE_ORIGIN}/prefs" data-watch-action>
        ${hiddenCredential(credential, watch)}<input type="hidden" name="action" value="update">
        <label>Cadence<select name="freq"><option value="daily"${watch.freq === "daily" ? " selected" : ""}>Daily</option><option value="weekly"${watch.freq === "weekly" ? " selected" : ""}>Weekly</option></select></label>
        <button type="submit">Save cadence</button>
      </form>
      <form method="post" action="${SITE_ORIGIN}/prefs" data-watch-action>
        ${hiddenCredential(credential, watch)}<input type="hidden" name="action" value="${action}">
        <button type="submit">${watch.paused ? "Resume" : "Pause"}</button>
      </form>
      <form method="post" action="${SITE_ORIGIN}/prefs" data-watch-action data-confirm="Stop this alert?">
        ${hiddenCredential(credential, watch)}<input type="hidden" name="action" value="delete">
        <button type="submit" class="following-watch-remove">Unsubscribe</button>
      </form>
    </div>
  </article>`;
}

function personalHtml(watches, credential, recognized) {
  if (!recognized) return followingPersonalIslandHtml("unrecognized");
  if (!watches?.length) return followingPersonalIslandHtml("empty");
  return `<div data-session-recognized="true" data-personal-state="recognized">${watches.map((watch) => personalWatchHtml(watch, credential)).join("")}</div>`;
}

async function handlePersonal(request, env) {
  const headers = personalHeaders(request, env);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { ...headers, Allow: "GET, HEAD, OPTIONS" } });
  const email = await emailFromRequest(request, env);
  const watches = email ? await listWatchesForEmail(env, email) : [];
  const credential = email ? await issuePrefsCredential(env, email) : null;
  return new Response(request.method === "HEAD" ? null : personalHtml(watches, credential, !!email), { status: 200, headers });
}

export async function handleFollowing(request, env = {}, ctx = {}, options = {}) {
  const url = new URL(request.url);
  const documentOptions = {
    assetPrefix: `${SITE_ORIGIN}/`,
    siteBase: SITE_ORIGIN,
    i18nAssetVersion: env.GIT_COMMIT_SHA,
    env,
  };
  if (url.pathname === "/following/personal") return handlePersonal(request, env);
  if (url.pathname !== "/following" && url.pathname !== "/following/") return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain" } });
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { "Content-Type": "text/plain", Allow: "GET, HEAD" } });
  if (LEGACY_DOCUMENT_HOSTS.has(url.hostname)) {
    return Response.redirect(`${SITE_ORIGIN}${url.pathname}${url.search}`, 301);
  }

  // Only the anonymous shell is interchangeable. Never store previews,
  // edit links, personal routes or a response generated with test overrides.
  const publicUrl = publicDocumentUrl(request);
  const edgeCache = !publicUrl.search && !Object.keys(options).length
    ? publicDocumentCache(request, publicUrl) : null;
  const hit = await edgeCache?.read();
  if (hit) return hit;

  // Product lens is mandates; obligations is a legacy alias that must still resolve.
  const rawLens = url.searchParams.get("lens");
  if (followingLensNeedsRedirect(rawLens)) {
    const next = new URL(url);
    next.searchParams.set("lens", resolveLens(rawLens));
    return Response.redirect(next.toString(), 302);
  }

  const parsed = watchFromFollowingParams(url.searchParams);
  if (parsed.scopeStatus === "unrecognized_scope") {
    const view = buildFollowingViewModel({
      ...parsed,
      previewItems: [],
      previewError: null,
    }, suggestedTemplates);
    const html = renderFollowingDocument(view, documentOptions);
    return new Response(request.method === "HEAD" ? null : html, { status: 200, headers: publicHeaders() });
  }
  const prepared = prepareWatchFilter(parsed.lens, parsed.filter);
  if (!prepared.ok) {
    const view = buildFollowingViewModel({
      ...parsed,
      lens: null,
      filter: {},
      previewItems: [],
      previewError: prepared.reason,
      scopeStatus: "unrecognized_scope",
    }, suggestedTemplates);
    const html = renderFollowingDocument(view, documentOptions);
    return new Response(request.method === "HEAD" ? null : html, { status: 200, headers: publicHeaders() });
  }
  const watch = { lens: prepared.lens, filter: prepared.filter };
  let cursor = null;
  const continueRaw = url.searchParams.get("preview_continue");
  if (continueRaw) {
    try {
      const parsedCursor = JSON.parse(continueRaw);
      if (parsedCursor && Number.isInteger(parsedCursor.offset)) cursor = parsedCursor;
    } catch { cursor = null; }
  }
  const preview = parsed.requested
    ? await previewFor(watch, options.fetchImpl || fetch, options.todayISO, env, {
      cursor,
      sourceRows: options.sourceRows || null,
      placeMembership: Object.prototype.hasOwnProperty.call(options, "placeMembership")
        ? options.placeMembership
        : undefined,
    })
    : { items: [], count: null, error: null, status: null, excludedItems: [] };
  const view = buildFollowingViewModel({
    ...parsed,
    ...watch,
    matchCount: parsed.matchCount ?? preview.count,
    previewItems: preview.items,
    previewError: preview.error,
    previewStatus: preview.status || null,
    availabilityCounts: preview.availabilityCounts || null,
    previewContinuation: preview.continuation || null,
    previewSeq: url.searchParams.get("preview_seq"),
    excludedItems: preview.excludedItems || [],
    editKey: url.searchParams.get("edit"),
  }, suggestedTemplates);
  const html = renderFollowingDocument(view, documentOptions);
  const response = new Response(request.method === "HEAD" ? null : html, { status: 200, headers: publicHeaders() });
  if (!preview.error) await edgeCache?.write(response, ctx);
  return response;
}
