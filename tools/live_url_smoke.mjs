#!/usr/bin/env node
// Post-deploy live-URL smoke guard.
//
// After a worker or site deploy, curls the public apex hosts plus a deep route,
// asserts HTTP 200 with known page content, and fails the pipeline loudly on
// redirect loops, non-200s, empty bodies, or error pages. GitHub Pages / Fastly
// redirect caching can lag ~10 minutes after a bad CNAME or DNS change; the
// checker polls inside a bounded retry window before declaring failure.
//
// Field case (2026-07-30): cityscroll.org served ERR_TOO_MANY_REDIRECTS while the
// deploy workflow reported success. The missing gate is this module.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadSharedMeetingReadModelDocument } from "../site/shared_meeting_read_model_shards.mjs";
import { DEFAULT_PIN, PIN_SCHEMA, publicDataPath } from "./hydrate_meetings_release.mjs";

/** Stable markers that real CityScroll HTML carries; error shells must not. */
export const CONTENT_MARKER = /CityScroll/;

// Historical targets are fallbacks only when the deployed read model cannot be read.
// A readable model with a missing family or invalid first record must fail.
// An HTML document at the model URL is the Pages shell for a cohort the deployment
// does not upload. That is a wrong source, not an unreadable model: resolve the
// pin this build hydrated, and do not substitute retired meeting IDs.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ARTIFACT_MANIFEST_PATH = "/artifact-manifest.json";
export const ARTIFACT_MANIFEST_SCHEMA = "cityscroll.served-artifact-manifest.v1";
export const SHARED_MEETING_DATASET_ID = "shared-meeting-read-model";
// Pages reads this origin when the deployment has no bundled catalog. It is the
// edge constant, not a caller-selected host.
export const PAGES_EDGE_MEETING_ORIGIN = "https://api.cityscroll.org";
const CITY_RECORD_MEETING_ID = "meeting:city_record:20260713006";
const COMMUNITY_BOARD_MEETING_ID = "meeting:community_board:https://cbbronx.cityofnewyork.us/cb6/event/transportation-health-committees-2/";

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapeHtmlAttribute(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("'", "&#39;");
}

/** Require a route-specific title, meeting marker, and exact HTML-encoded ID. */
export function meetingDocumentMarker(meetingId, title = null) {
  const encodedId = escapeRegExp(escapeHtmlAttribute(meetingId));
  const expectedTitle = title == null
    ? "(?!CityScroll · track RFPs, rezonings, meetings<\\/title>)[^<]+"
    : escapeRegExp(escapeHtmlAttribute(title));
  return new RegExp(
    `(?=[\\s\\S]*<title>${expectedTitle} · CityScroll<\\/title>)`
      + `(?=[\\s\\S]*data-civic-object-kind="meeting")`
      + `(?=[\\s\\S]*data-meeting-id="${encodedId}")`,
  );
}

export const CANONICAL_MEETING_TARGETS = Object.freeze([
  { id: "meeting-city-record", meetingFamily: "city_record", meetingId: CITY_RECORD_MEETING_ID, meetingTitle: "DCWP NOH Rules Relating to Waitlist for GV Licenses" },
  { id: "meeting-community-board", meetingFamily: "community_board", meetingId: COMMUNITY_BOARD_MEETING_ID, meetingTitle: "Transportation & Health Committees" },
]);

function meetingTargetsForBase(base) {
  return CANONICAL_MEETING_TARGETS.map((target) => ({
    ...target,
    meetingBase: base,
    url: `${base}/meetings/${encodeURIComponent(target.meetingId)}/`,
    marker: meetingDocumentMarker(target.meetingId, target.meetingTitle),
  }));
}

export const MEETING_READ_MODEL_PATH = "/data/shared_meeting_read_model.json";

/** A 200 HTML document is the static shell, not a meeting catalog. */
export function isHtmlDocument(body, contentType = "") {
  const type = String(contentType || "").toLowerCase();
  if (type.includes("text/html") || type.includes("application/xhtml")) return true;
  const head = String(body ?? "").replace(/^\uFEFF/, "").trimStart().slice(0, 128).toLowerCase();
  return head.startsWith("<!doctype") || head.startsWith("<html");
}

function proofError(message, { deterministic }) {
  const error = new Error(message);
  error.pinned = true;
  error.deterministic = deterministic;
  return error;
}

function isMeetingIndexUrl(url) {
  try {
    return new URL(url, "https://smoke.invalid").pathname === MEETING_READ_MODEL_PATH;
  } catch {
    return false;
  }
}

function sha256Text(body) {
  return createHash("sha256").update(String(body ?? "")).digest("hex");
}

function loadMeetingPin(pin, pinPath) {
  const document = pin ?? JSON.parse(readFileSync(join(REPO_ROOT, pinPath || DEFAULT_PIN), "utf8"));
  if (document?.schema !== PIN_SCHEMA) {
    throw proofError(`unexpected meetings pin schema: ${document?.schema || "(missing)"}`, { deterministic: true });
  }
  const dataset = (document.datasets || []).find((item) => item?.dataset_id === SHARED_MEETING_DATASET_ID);
  if (!dataset?.release_id || !Array.isArray(dataset.files) || dataset.files.length === 0) {
    throw proofError(`meetings pin has no ${SHARED_MEETING_DATASET_ID} files`, { deterministic: true });
  }
  const origin = String(document.origin || "").replace(/\/+$/, "");
  if (!origin) throw proofError("meetings pin has no origin", { deterministic: true });
  return { dataset, origin };
}

/**
 * Pages does not upload the meetings cohort. Prove the catalog from the
 * deployment manifest's source commit and the pin that commit hydrated, then
 * require the edge data-plane bytes to match that pin.
 */
async function resolvePinnedDeploymentMeetings(base, {
  fetchImpl,
  requestTimeoutMs,
  cacheBust,
  now,
  deploymentCommit,
  pin,
  pinPath,
}) {
  if (!deploymentCommit) {
    throw proofError(
      `cannot prove deployment ${base} matches this checkout: source commit is missing`,
      { deterministic: true },
    );
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
  const read = async (url) => {
    let response;
    try {
      response = await fetchImpl(cacheBust ? cacheBustUrl(url, now) : url, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
        headers: {
          Accept: "application/json",
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
          "User-Agent": "cityscroll-live-url-smoke/1.0",
        },
      });
    } catch (error) {
      const message = error?.name === "AbortError" ? "request timeout" : (error?.message || String(error));
      throw proofError(`pinned meeting read failed for ${url}: ${message}`, { deterministic: false });
    }
    const body = await response.text();
    return { status: response.status, body, contentType: headerValue(response.headers, "content-type") || "", headers: response.headers };
  };
  try {
    const manifestUrl = `${base}${ARTIFACT_MANIFEST_PATH}`;
    const manifestRead = await read(manifestUrl);
    if (manifestRead.status !== 200) {
      const hardClientError = manifestRead.status >= 400 && manifestRead.status < 500
        && manifestRead.status !== 404 && manifestRead.status !== 408 && manifestRead.status !== 429;
      throw proofError(`artifact-manifest HTTP ${manifestRead.status} at ${manifestUrl}`, { deterministic: hardClientError });
    }
    if (isHtmlDocument(manifestRead.body, manifestRead.contentType)) {
      throw proofError(`artifact-manifest at ${manifestUrl} is an HTML shell; cannot prove the built deployment`, { deterministic: true });
    }
    let manifest;
    try {
      manifest = JSON.parse(manifestRead.body);
    } catch (error) {
      throw proofError(`artifact-manifest at ${manifestUrl} is not JSON (${error.message}); cannot prove the built deployment`, { deterministic: true });
    }
    if (manifest?.schema !== ARTIFACT_MANIFEST_SCHEMA || typeof manifest.source_commit_sha !== "string" || !manifest.source_commit_sha) {
      throw proofError(`artifact-manifest at ${manifestUrl} has no source commit; cannot prove the built deployment`, { deterministic: true });
    }
    if (manifest.source_commit_sha !== deploymentCommit) {
      throw proofError(
        `source commit mismatch: deployment ${manifest.source_commit_sha} does not match this build ${deploymentCommit}`,
        { deterministic: true },
      );
    }
    const { dataset, origin } = loadMeetingPin(pin, pinPath);
    const releaseName = `${dataset.dataset_id}@${dataset.release_id}`;
    const dataPlane = PAGES_EDGE_MEETING_ORIGIN;
    const bodies = new Map();
    for (const file of dataset.files) {
      const publicPath = publicDataPath(file.path);
      const expected = String(file.sha256 || "");
      if (!/^[a-f0-9]{64}$/.test(expected) || !Number.isInteger(file.bytes) || file.bytes < 0) {
        throw proofError(`invalid pin digest for ${publicPath}`, { deterministic: true });
      }
      const verify = async (url, { requireRelease }) => {
        const fetched = await read(url);
        if (fetched.status !== 200) {
          const hardClientError = fetched.status >= 400 && fetched.status < 500
            && fetched.status !== 404 && fetched.status !== 408 && fetched.status !== 429;
          throw proofError(`pinned meeting read HTTP ${fetched.status} for ${url}`, { deterministic: hardClientError });
        }
        if (isHtmlDocument(fetched.body, fetched.contentType)) {
          throw proofError(`HTML shell at ${url}`, { deterministic: true });
        }
        const digest = sha256Text(fetched.body);
        const size = Buffer.byteLength(fetched.body);
        if (digest !== expected || size !== file.bytes) {
          throw proofError(
            `model mismatch for ${url}: sha256 ${digest} (${size} bytes) does not match deployment pin ${expected} (${file.bytes} bytes) for ${releaseName}`,
            { deterministic: true },
          );
        }
        if (String(headerValue(fetched.headers, "x-cityscroll-data-plane") || "").toLowerCase() !== "r2") {
          throw proofError(`meetings path ${url} was not served by the data plane`, { deterministic: true });
        }
        if (requireRelease) {
          const release = headerValue(fetched.headers, "x-cityscroll-data-release") || "";
          if (!release.startsWith(releaseName)) {
            throw proofError(
              `model mismatch for ${url}: release ${release || "(missing)"} does not match pin ${releaseName}`,
              { deterministic: true },
            );
          }
        }
        return fetched.body;
      };
      await verify(`${origin}/data/objects/${expected}`, { requireRelease: false });
      const channelBody = await verify(`${dataPlane}${publicPath}`, { requireRelease: true });
      bodies.set(publicPath, channelBody);
    }
    const model = await loadSharedMeetingReadModelDocument(MEETING_READ_MODEL_PATH, async (url) => {
      const path = new URL(url, "https://pin.invalid").pathname;
      const body = bodies.get(path);
      if (!body) throw proofError(`meetings pin does not include ${path}`, { deterministic: true });
      return JSON.parse(body);
    });
    if (model?.schema !== "cityscroll.shared_meeting_read_model.v1" || !Array.isArray(model.rows)) {
      throw proofError("pinned shared meeting read model is invalid", { deterministic: true });
    }
    let targets;
    try {
      targets = publishedMeetingTargets(model, base);
    } catch (error) {
      error.pinned = true;
      error.deterministic = true;
      throw error;
    }
    return targets.map((target) => ({
      ...target,
      resolutionProof: `${releaseName} commit ${deploymentCommit}`,
    }));
  } finally {
    clearTimeout(timer);
  }
}

/** Select the first published row of each family, without probing for a working page. */
export function publishedMeetingTargets(model, base) {
  if (model?.schema !== "cityscroll.shared_meeting_read_model.v1" || !Array.isArray(model.rows)) {
    throw new Error("invalid shared meeting read model");
  }
  return meetingTargetsForBase(base).map((target) => {
    const row = model.rows.find((item) => item?.source_system === target.meetingFamily);
    if (!row) throw new Error(`no published ${target.meetingFamily} meeting in ${base}${MEETING_READ_MODEL_PATH}`);
    const meetingId = row.meeting_id;
    const meetingTitle = typeof row.title === "string" ? row.title.trim() : "";
    if (typeof meetingId !== "string" || !meetingId.startsWith(`meeting:${target.meetingFamily}:`)
        || !meetingId.slice(`meeting:${target.meetingFamily}:`.length).trim() || !meetingTitle) {
      throw new Error(`invalid first published ${target.meetingFamily} meeting: id=${JSON.stringify(meetingId ?? null)}, title=${JSON.stringify(row.title ?? null)}`);
    }
    return {
      ...target,
      meetingId,
      meetingTitle,
      url: `${base}/meetings/${encodeURIComponent(meetingId)}/`,
      marker: meetingDocumentMarker(meetingId, meetingTitle),
    };
  });
}

/** Only an unreadable model permits the documented historical fallbacks. */
export async function resolvePublishedMeetingTargets(base, {
  fetchImpl = globalThis.fetch,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  cacheBust = true,
  now = Date.now(),
  deploymentCommit = null,
  pin = null,
  pinPath = null,
} = {}) {
  const modelUrl = `${base}${MEETING_READ_MODEL_PATH}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
  let model;
  let htmlShell = false;
  try {
    model = await loadSharedMeetingReadModelDocument(modelUrl, async (url) => {
      const response = await fetchImpl(cacheBust ? cacheBustUrl(url, now) : url, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
        headers: { "Cache-Control": "no-cache", Pragma: "no-cache", "User-Agent": "cityscroll-live-url-smoke/1.0" },
      });
      if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
      const body = await response.text();
      if (isHtmlDocument(body, headerValue(response.headers, "content-type"))) {
        const error = new Error(`HTML shell at ${url}`);
        if (isMeetingIndexUrl(url)) error.htmlShell = true;
        throw error;
      }
      try {
        return JSON.parse(body);
      } catch (error) {
        throw new Error(error.message);
      }
    });
    if (model?.schema !== "cityscroll.shared_meeting_read_model.v1" || !Array.isArray(model.rows)) {
      throw new Error("invalid shared meeting read model");
    }
  } catch (error) {
    htmlShell = Boolean(error?.htmlShell);
    if (!htmlShell) {
      return meetingTargetsForBase(base).map((target) => ({
        ...target,
        resolutionWarning: `meeting resolution unavailable at ${modelUrl}: ${error.message}; using historical fallback ${target.meetingId}`,
      }));
    }
  } finally {
    clearTimeout(timer);
  }
  if (htmlShell) {
    return resolvePinnedDeploymentMeetings(base, {
      fetchImpl,
      requestTimeoutMs,
      cacheBust,
      now,
      deploymentCommit,
      pin,
      pinPath,
    });
  }
  // Keep publication errors outside the fallback catch: a missing family or
  // malformed first record is a broken published contract, not content churn.
  return publishedMeetingTargets(model, base);
}

/** API Worker health body marker (not HTML). */
export const API_HEALTH_MARKER = /cityscroll-worker ok/;

/** Bodies that look like an error shell even when status is 200. */
export const ERROR_BODY_PATTERNS = [
  /ERR_TOO_MANY_REDIRECTS/i,
  /too many redirects/i,
  /redirect(?:ed)? (?:you )?(?:too many times|loop)/i,
  /<title>\s*404\b/i,
  /<title>\s*5\d\d\b/i,
  /Page not found/i,
  /There isn't a GitHub Pages site here/i,
  /Error\s*100[0-9]/i, // Cloudflare error codes
  /cf-error-details/i,
  /Bad gateway/i,
  /Gateway time-?out/i,
  /Service Unavailable/i,
  /Internal Server Error/i,
];

/**
 * Build-time tokens that must never ship on a live page.
 * Field case (2026-07-30): homepage served i18n.js?v=__I18N_ASSET_VERSION__ after the
 * site-root restructure broke the stamped-artifact failover path.
 * Matches ALL-CAPS __TOKEN__ placeholders (not markdown __emphasis__).
 */
export const UNSUBSTITUTED_PLACEHOLDER_RE = /__[A-Z][A-Z0-9_]{2,}__/;

/**
 * Default post-deploy smoke for the Pages-primary public hostnames.
 * Includes www so a split-brain apex/www outage cannot go green.
 * Does not change what hosts serve production traffic.
 */
export const DEFAULT_TARGETS = Object.freeze([
  {
    id: "cityscroll-apex",
    url: "https://cityscroll.org/",
    marker: CONTENT_MARKER,
  },
  {
    id: "cityscroll-www",
    url: "https://www.cityscroll.org/",
    marker: CONTENT_MARKER,
  },
  {
    id: "crol-list-apex",
    url: "https://crol-list.org/",
    marker: CONTENT_MARKER,
  },
  {
    id: "cityscroll-about",
    url: "https://cityscroll.org/about.html",
    marker: CONTENT_MARKER,
  },
  {
    id: "cityscroll-apex-procurement-group-closed",
    url: "https://cityscroll.org/data/releases/procurement/head.json",
    expectedStatus: 404,
    marker: /"error"\s*:\s*"group_reads_disabled"/,
  },
  ...meetingTargetsForBase("https://cityscroll.org"),
]);

/**
 * Direct Cloudflare Pages hostname only. Safe to run any time; does not change DNS.
 * Select with --set pages-dev (workflows already pass --base-url for the same host).
 */
export const PAGES_DEV_TARGETS = Object.freeze([
  {
    id: "pages-dev-apex",
    url: "https://cityscroll.pages.dev/",
    marker: CONTENT_MARKER,
  },
]);

/**
 * Pages-primary operational matrix. It remains opt-in because it adds the named
 * Worker and human-path checks below; the scheduled hosting monitor has its own
 * focused production matrix in tools/cutover_regression.mjs.
 *
 * URL probes below plus named operational checks in tools/post_flip_checks.mjs
 * (EMAIL HEALTH, STATS SANITY, COVERAGE VINTAGE, COVERAGE SANITY, WORKER ACCESS,
 * HUMAN-PATH JOURNEY), each annotated
 * with the incident class it descends from.
 *
 * Optional header checks (no GitHub Pages request id on apex/www) assert the
 * Pages-primary edge only when this set is used.
 */
export const POST_FLIP_TARGETS = Object.freeze([
  {
    id: "post-flip-cityscroll-apex",
    url: "https://cityscroll.org/",
    marker: CONTENT_MARKER,
    requireAbsentHeaders: Object.freeze(["x-github-request-id"]),
  },
  {
    id: "post-flip-cityscroll-www",
    url: "https://www.cityscroll.org/",
    marker: CONTENT_MARKER,
    requireAbsentHeaders: Object.freeze(["x-github-request-id"]),
  },
  {
    id: "post-flip-cityscroll-about",
    url: "https://cityscroll.org/about.html",
    marker: CONTENT_MARKER,
  },
  {
    id: "post-flip-crol-list-apex",
    url: "https://crol-list.org/",
    marker: CONTENT_MARKER,
  },
  {
    id: "post-flip-api-health",
    url: "https://api.cityscroll.org/health",
    marker: API_HEALTH_MARKER,
  },
  {
    id: "post-flip-api-stats",
    url: "https://api.cityscroll.org/stats",
    // Stable versioned public coverage contract; product-use fields are private.
    marker: /"schema"\s*:\s*"public-stats\.v4"/,
  },
  {
    id: "post-flip-pages-dev",
    url: "https://cityscroll.pages.dev/",
    marker: CONTENT_MARKER,
  },
]);

/** Named target sets. Deploy pipelines keep using `default` unless overridden. */
export const TARGET_SETS = Object.freeze({
  default: DEFAULT_TARGETS,
  "pages-dev": PAGES_DEV_TARGETS,
  "post-flip": POST_FLIP_TARGETS,
});

export const TARGET_SET_NAMES = Object.freeze(Object.keys(TARGET_SETS));

/**
 * Resolve a named smoke target set.
 * @param {string} [name]
 * @returns {readonly object[]}
 */
export function resolveTargetSet(name = "default") {
  const key = String(name || "default").trim().toLowerCase();
  const targets = TARGET_SETS[key];
  if (!targets) {
    const known = TARGET_SET_NAMES.join(", ");
    throw new Error(`unknown smoke target set "${name}" (known: ${known})`);
  }
  return targets;
}

export const DEFAULT_MAX_REDIRECTS = 8;
export const DEFAULT_TIMEOUT_MS = 720_000; // 12 min covers ~10 min cache lag + margin
export const DEFAULT_INTERVAL_MS = 20_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
export const BODY_SNIPPET_CHARS = 240;

/**
 * Append a cache-busting query so intermediate caches cannot serve a stale
 * redirect or error shell as a false green.
 */
export function cacheBustUrl(url, now = Date.now()) {
  const parsed = new URL(url);
  parsed.searchParams.set("_smoke", String(now));
  return parsed.toString();
}

export function bodySnippet(body, limit = BODY_SNIPPET_CHARS) {
  const text = String(body ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "(empty body)";
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

export function formatStatusChain(chain) {
  if (!chain?.length) return "(no responses)";
  return chain
    .map((hop) => {
      const loc = hop.location ? ` → ${hop.location}` : "";
      return `${hop.status}${loc}`;
    })
    .join(" | ");
}

export function looksLikeErrorBody(body) {
  const text = String(body ?? "");
  if (!text.trim()) return true;
  return ERROR_BODY_PATTERNS.some((re) => re.test(text));
}

/**
 * Classify a finished probe. Pure — fixtures feed this directly.
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function classifyProbe({
  statusChain,
  finalStatus,
  body,
  marker = CONTENT_MARKER,
  expectedStatus = 200,
  finalHeaders = null,
  requireAbsentHeaders = null,
}) {
  if (!statusChain?.length) {
    return { ok: false, reason: "no HTTP response received" };
  }

  const redirectHops = statusChain.filter((h) => h.status >= 300 && h.status < 400);
  if (redirectHops.length >= DEFAULT_MAX_REDIRECTS) {
    return {
      ok: false,
      reason: `redirect loop or redirect budget exceeded (${redirectHops.length} hops)`,
    };
  }

  // A cycle in the Location chain is the 2026-07-30 field shape.
  const seen = new Set();
  for (const hop of statusChain) {
    if (hop.url && seen.has(hop.url) && hop.status >= 300 && hop.status < 400) {
      return { ok: false, reason: `redirect loop involving ${hop.url}` };
    }
    if (hop.url) seen.add(hop.url);
  }

  if (finalStatus !== expectedStatus) {
    return { ok: false, reason: `final status ${finalStatus}, expected ${expectedStatus}` };
  }

  const text = String(body ?? "");
  if (expectedStatus !== 200) {
    if (marker && !marker.test(text)) {
      return {
        ok: false,
        reason: `body missing expected marker ${marker}`,
      };
    }
    if (requireAbsentHeaders?.length) {
      for (const name of requireAbsentHeaders) {
        const value = headerValue(finalHeaders, name);
        if (value) {
          return {
            ok: false,
            reason: `expected absent response header ${name} (got ${value})`,
          };
        }
      }
    }
    return { ok: true };
  }

  if (!text.trim()) {
    return { ok: false, reason: "empty body" };
  }

  if (looksLikeErrorBody(text) && !marker.test(text)) {
    return { ok: false, reason: "error-page body (status 200 but no real content marker)" };
  }

  if (!marker.test(text)) {
    return {
      ok: false,
      reason: `body missing content marker ${marker}`,
    };
  }

  // Cheap class check: unsubstituted build placeholders on live HTML.
  const placeholder = text.match(UNSUBSTITUTED_PLACEHOLDER_RE);
  if (placeholder) {
    return {
      ok: false,
      reason: `unsubstituted build placeholder ${placeholder[0]}`,
    };
  }

  if (requireAbsentHeaders?.length) {
    for (const name of requireAbsentHeaders) {
      const value = headerValue(finalHeaders, name);
      if (value) {
        return {
          ok: false,
          reason: `expected absent response header ${name} (got ${value})`,
        };
      }
    }
  }

  // Real pages can mention error strings in docs; the content marker is authoritative.
  return { ok: true };
}

/** Read a header value from a Headers-like object or plain map (case-insensitive). */
export function headerValue(headers, name) {
  if (!headers || !name) return null;
  if (typeof headers.get === "function") {
    return headers.get(name) ?? headers.get(String(name).toLowerCase()) ?? null;
  }
  const want = String(name).toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === want) return v;
  }
  return null;
}

/**
 * Format a failure line naming URL, status chain, and body snippet.
 */
export function formatFailure({ url, statusChain, body, reason }) {
  return [
    `LIVE URL SMOKE FAIL: ${url}`,
    `  reason: ${reason}`,
    `  status chain: ${formatStatusChain(statusChain)}`,
    `  body snippet: ${bodySnippet(body)}`,
  ].join("\n");
}

async function readBody(response) {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

/**
 * Follow redirects manually so a loop is observed as a chain, not a browser opaque error.
 *
 * @param {string} url
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   maxRedirects?: number,
 *   requestTimeoutMs?: number,
 *   cacheBust?: boolean,
 *   now?: number,
 * }} [opts]
 */
const APEX_PROCUREMENT_GROUP_HEAD = "https://cityscroll.org/data/releases/procurement/head.json";

export async function probeUrl(url, opts = {}) {
  // runSmoke stays untouched: it already forwards target.marker, and this URL
  // is the one deploy probe that must answer 404 instead of 200. Resolving the
  // status here keeps the heavy retry loop out of the compute-policy diff.
  const bareUrl = stripSmokeParam(String(url));
  if (opts.expectedStatus == null && bareUrl === APEX_PROCUREMENT_GROUP_HEAD) {
    opts = { ...opts, expectedStatus: 404 };
  }
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const cacheBust = opts.cacheBust !== false;
  const now = opts.now ?? Date.now();

  const statusChain = [];
  let current = cacheBust ? cacheBustUrl(url, now) : url;
  // Cycle detection ignores the cache-bust query so a 301 loop between hosts is
  // still seen when only the first hop was stamped.
  const visited = new Set();

  for (let i = 0; i <= maxRedirects; i++) {
    const visitKey = stripSmokeParam(current);
    if (visited.has(visitKey)) {
      statusChain.push({ url: current, status: 0, location: null, note: "cycle" });
      return {
        url,
        finalUrl: current,
        finalStatus: 0,
        statusChain,
        body: "",
        classification: {
          ok: false,
          reason: `redirect loop involving ${visitKey}`,
        },
      };
    }
    visited.add(visitKey);

    let response;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
      try {
        response = await fetchImpl(current, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            "Cache-Control": "no-cache",
            Pragma: "no-cache",
            "User-Agent": "cityscroll-live-url-smoke/1.0",
          },
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      const message = err?.name === "AbortError" ? "request timeout" : (err?.message || String(err));
      statusChain.push({ url: current, status: 0, location: null, note: message });
      return {
        url,
        finalUrl: current,
        finalStatus: 0,
        statusChain,
        body: "",
        classification: {
          ok: false,
          reason: `fetch error: ${message}`,
        },
      };
    }

    const location = response.headers?.get?.("location") ?? response.headers?.get?.("Location") ?? null;
    statusChain.push({
      url: current,
      status: response.status,
      location,
    });

    if (response.status >= 300 && response.status < 400 && location) {
      current = new URL(location, current).toString();
      continue;
    }

    const body = await readBody(response);
    const finalHeaders = response.headers ?? null;
    const expectedStatus = opts.expectedStatus ?? 200;
    const classification = classifyProbe({
      statusChain,
      finalStatus: response.status,
      body,
      marker: opts.marker === undefined ? (expectedStatus === 200 ? CONTENT_MARKER : null) : opts.marker,
      expectedStatus,
      finalHeaders,
      requireAbsentHeaders: opts.requireAbsentHeaders ?? null,
    });
    return {
      url,
      finalUrl: current,
      finalStatus: response.status,
      statusChain,
      body,
      finalHeaders,
      classification,
    };
  }

  // Exhausted redirect budget without a terminal response.
  return {
    url,
    finalUrl: current,
    finalStatus: statusChain.at(-1)?.status ?? 0,
    statusChain,
    body: "",
    finalHeaders: null,
    classification: classifyProbe({
      statusChain,
      finalStatus: statusChain.at(-1)?.status ?? 0,
      body: "",
      marker: opts.marker ?? CONTENT_MARKER,
      requireAbsentHeaders: opts.requireAbsentHeaders ?? null,
    }),
  };
}

/**
 * Build a fetch mock from recorded hop fixtures.
 * Each entry is either a terminal body response or a redirect hop.
 *
 * Fixture shape (array of hops for one URL's chain):
 *   { status, location?, body?, headers? }
 * Or a map of absolute URL → hop (for multi-host loops).
 */
export function createFixtureFetch(fixture) {
  if (Array.isArray(fixture)) {
    let index = 0;
    return async function fixtureFetch() {
      const hop = fixture[Math.min(index, fixture.length - 1)];
      index += 1;
      return fixtureResponse(hop);
    };
  }

  // URL-keyed map (strip cache-bust query for lookup).
  return async function fixtureFetch(url) {
    const key = stripSmokeParam(String(url));
    const hop = fixture[key] ?? fixture[String(url)];
    if (!hop) {
      return fixtureResponse({ status: 404, body: "fixture miss" });
    }
    // Support one-shot queue per URL for sequences on the same host.
    if (Array.isArray(hop)) {
      const next = hop.shift();
      hop.push(next); // cycle for loops
      return fixtureResponse(next);
    }
    return fixtureResponse(hop);
  };
}

function stripSmokeParam(url) {
  try {
    const parsed = new URL(url);
    parsed.searchParams.delete("_smoke");
    // Normalize trailing slash variants for fixture keys.
    return parsed.toString();
  } catch {
    return url;
  }
}

function fixtureResponse(hop) {
  const headers = new Map(Object.entries(hop.headers || {}));
  if (hop.location) headers.set("location", hop.location);
  return {
    status: hop.status,
    statusText: hop.statusText || "",
    headers: {
      get(name) {
        const lower = String(name).toLowerCase();
        for (const [k, v] of headers) {
          if (k.toLowerCase() === lower) return v;
        }
        return null;
      },
    },
    text: async () => hop.body ?? "",
  };
}

// The live-check request budget (tools/test_network.cjs) refuses every request
// after the limit, so each later probe would only repeat this message.
const REQUEST_BUDGET_EXHAUSTED = /exceeded its budget of \d+ external requests/;

/** A stable key for "this target failed this way" across attempts. */
function serverErrorKey(result) {
  return result.meetingId && result.finalStatus === 500 ? `${result.id}|${result.meetingId}` : null;
}

/**
 * Poll targets until all pass or the retry window elapses.
 *
 * Two outcomes end the window early, because waiting cannot change them:
 *  - a meeting resolved from the deployment's own published catalog answers
 *    HTTP 500 on two attempts in a row. The page exists and the deployed code
 *    throws while rendering it; propagation does not fix that.
 *  - the live-check request budget is spent. The failures reported are the
 *    ones observed before the budget ran out, not the budget message alone.
 *
 * @returns {Promise<{ ok: boolean, results: object[], attempts: number, failures: string[], budgetExhausted?: boolean }>}
 */
export async function runSmoke({
  targets = DEFAULT_TARGETS,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  intervalMs = DEFAULT_INTERVAL_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  maxRedirects = DEFAULT_MAX_REDIRECTS,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
  cacheBust = true,
  deploymentCommit = null,
  pin = null,
  pinPath = null,
} = {}) {
  const deadline = now() + timeoutMs;
  let attempts = 0;
  let lastResults = [];
  let lastFailures = [];
  let previousServerErrors = new Set();

  while (true) {
    attempts += 1;
    const stamp = now();
    const results = [];
    const meetingSets = new Map();
    let deterministicFailure = false;
    for (const requestedTarget of targets) {
      let target = requestedTarget;
      if (target.meetingFamily) {
        const base = target.meetingBase;
        if (!meetingSets.has(base)) {
          try {
            meetingSets.set(base, { targets: await resolvePublishedMeetingTargets(base, {
              fetchImpl, requestTimeoutMs, cacheBust, now: stamp, deploymentCommit, pin, pinPath,
            }) });
          } catch (error) {
            meetingSets.set(base, { error });
          }
        }
        const resolution = meetingSets.get(base);
        if (resolution.error) {
          if (resolution.error.deterministic) deterministicFailure = true;
          results.push({
            id: target.id,
            url: `${base}${MEETING_READ_MODEL_PATH}`,
            finalStatus: 0,
            statusChain: [],
            body: "",
            classification: { ok: false, reason: resolution.error.message, deterministic: Boolean(resolution.error.deterministic) },
          });
          continue;
        }
        target = resolution.targets.find((item) => item.meetingFamily === target.meetingFamily);
      }
      const probe = await probeUrl(target.url, {
        fetchImpl,
        maxRedirects,
        requestTimeoutMs,
        cacheBust,
        now: stamp,
        marker: target.marker ?? CONTENT_MARKER,
        requireAbsentHeaders: target.requireAbsentHeaders ?? null,
      });
      results.push({ ...probe, id: target.id, meetingId: target.meetingId,
        meetingTitle: target.meetingTitle, resolutionWarning: target.resolutionWarning,
        resolutionProof: target.resolutionProof });
    }
    const serverErrors = new Set(results.map(serverErrorKey).filter(Boolean));
    const repeatedServerErrors = new Set([...serverErrors].filter((key) => previousServerErrors.has(key)));
    previousServerErrors = serverErrors;
    const describe = (r) => formatFailure({
      url: r.url,
      statusChain: r.statusChain,
      body: r.body,
      reason: (r.meetingId
        ? `meeting ${r.meetingId}, expected title ${JSON.stringify(r.meetingTitle)}: ${r.classification.reason}`
        : r.classification.reason)
        + (repeatedServerErrors.has(serverErrorKey(r))
          ? " on two attempts in a row; the published meeting exists and the deployed code fails to render it, so the smoke stopped without waiting out the window"
          : ""),
    });
    const failed = results.filter((r) => !r.classification.ok);
    const spent = failed.filter((r) => REQUEST_BUDGET_EXHAUSTED.test(r.classification.reason || ""));
    if (spent.length) {
      // Report what was actually wrong: this attempt's failures that are not
      // the budget itself, or else the last attempt that ran in full.
      const observed = failed.filter((r) => !spent.includes(r)).map(describe);
      const carried = observed.length ? observed : lastFailures;
      const budgetReason = spent[0].classification.reason.match(REQUEST_BUDGET_EXHAUSTED)[0];
      return {
        ok: false,
        results: observed.length || !lastResults.length ? results : lastResults,
        attempts,
        budgetExhausted: true,
        failures: [
          ...carried,
          `LIVE URL SMOKE STOPPED: request budget ${budgetReason} on attempt ${attempts}`
            + (carried.length
              ? "; the failures above are the ones observed before it ran out"
              : "; no target had answered before it ran out"),
        ],
      };
    }
    lastResults = results;
    lastFailures = failed.map(describe);

    if (lastFailures.length === 0) {
      return { ok: true, results, attempts, failures: [] };
    }
    // A wrong source or a pin mismatch will not change inside the propagation window.
    if (deterministicFailure) break;
    // Neither will a published meeting the deployed code cannot render.
    if (repeatedServerErrors.size) break;

    const remaining = deadline - now();
    if (remaining <= 0) break;
    await sleep(Math.min(intervalMs, Math.max(0, remaining)));
    if (now() > deadline) break;
  }

  return { ok: false, results: lastResults, attempts, failures: lastFailures };
}

/**
 * Build smoke targets from CLI options.
 * Precedence: --url (repeatable) > --base-url > --set > default set.
 * Named sets (pages-dev, post-flip) stay opt-in; the default set is the compact
 * Pages-primary post-deploy gate.
 */
export function targetsFromCli(opts) {
  if (opts.urls?.length) {
    return opts.urls.map((url, index) => ({
      id: `url-${index + 1}`,
      url,
      marker: CONTENT_MARKER,
    }));
  }
  if (opts.baseUrl) {
    const base = String(opts.baseUrl).replace(/\/+$/, "");
    // Organization pages are served outside this repository. A deployment
    // hostname only proves the files this build uploaded.
    const baseTargets = [
      { id: "base-apex", url: `${base}/`, marker: CONTENT_MARKER },
    ];
    if (opts.skipMeetings) return baseTargets;
    return [
      ...baseTargets,
      ...meetingTargetsForBase(base),
    ];
  }
  return resolveTargetSet(opts.targetSet || "default");
}

function parseArgs(argv) {
  const opts = {
    timeoutMs: DEFAULT_TIMEOUT_MS,
    intervalMs: DEFAULT_INTERVAL_MS,
    requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    urls: [],
    baseUrl: null,
    targetSet: "default",
    withJourney: true,
    namedChecksOnly: false,
    skipMeetings: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--timeout-ms") opts.timeoutMs = Number(argv[++i]);
    else if (arg === "--interval-ms") opts.intervalMs = Number(argv[++i]);
    else if (arg === "--request-timeout-ms") opts.requestTimeoutMs = Number(argv[++i]);
    else if (arg === "--url") opts.urls.push(argv[++i]);
    else if (arg === "--base-url") opts.baseUrl = argv[++i];
    else if (arg === "--set") opts.targetSet = argv[++i];
    else if (arg === "--with-journey") opts.withJourney = true;
    else if (arg === "--skip-journey") opts.withJourney = false;
    else if (arg === "--skip-meetings") opts.skipMeetings = true;
    else if (arg === "--named-checks-only") opts.namedChecksOnly = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
  }
  return opts;
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(`Usage: node tools/live_url_smoke.mjs [options]

Options:
  --timeout-ms N
  --interval-ms N
  --request-timeout-ms N
  --set NAME                      Named target set: ${TARGET_SET_NAMES.join(", ")}
  --base-url https://host.example Probe / on one host
  --url https://host.example/path Probe an explicit URL (repeatable)
  --with-journey / --skip-journey Post-flip HUMAN-PATH JOURNEY (default: on for post-flip)
  --named-checks-only             Run only post-flip named operational checks (no URL matrix)

Default set probes: ${DEFAULT_TARGETS.map((t) => t.meetingFamily ? `first published ${t.meetingFamily} meeting` : t.url).join(", ")}
Meeting targets resolve from the deployed shared meeting read model and require its exact title and ID.
Unreadable models use documented historical fallbacks with a warning; missing families fail.
An HTML shell at the model URL is resolved from the deployment manifest and the pinned meetings release. A pin or commit mismatch fails on the first attempt.
The source commit compared with the deployment manifest is GITHUB_SHA when that variable is set.
Named sets (opt-in; not used by deploy jobs unless selected):
  pages-dev  ${PAGES_DEV_TARGETS.map((t) => t.url).join(", ")}
  post-flip  URL matrix + named incident checks (EMAIL HEALTH, STATS SANITY,
             COVERAGE VINTAGE, COVERAGE SANITY, WORKER ACCESS, HUMAN-PATH JOURNEY)
Each HTML target must return HTTP 200 with a CityScroll content marker, or the retry window ends.
API health uses the worker health marker. The post-flip set also asserts apex/www lack a
GitHub Pages request-id header once Pages is the public origin.
CITYSCROLL_ADMIN_KEY authenticates the EMAIL HEALTH and STATS SANITY desk checks.
`);
    return 0;
  }

  const isPostFlip = String(opts.targetSet || "").toLowerCase() === "post-flip";
  let urlFailed = false;

  if (!opts.namedChecksOnly) {
    let targets;
    try {
      targets = targetsFromCli(opts);
    } catch (err) {
      console.error(err?.message || String(err));
      return 2;
    }
    console.log(
      `live-url smoke: probing ${targets.length} URLs `
      + `(timeout ${opts.timeoutMs}ms, interval ${opts.intervalMs}ms)`,
    );

    const result = await runSmoke({
      targets,
      timeoutMs: opts.timeoutMs,
      intervalMs: opts.intervalMs,
      requestTimeoutMs: opts.requestTimeoutMs,
      deploymentCommit: process.env.GITHUB_SHA || null,
    });

    for (const r of result.results) {
      if (r.resolutionWarning) console.warn(`WARN ${r.resolutionWarning}`);
    }
    if (result.ok) {
      for (const r of result.results) {
        console.log(`OK ${r.id || r.url}${r.meetingId ? ` meeting=${r.meetingId}` : ""}${r.resolutionProof ? ` proof=${r.resolutionProof}` : ""} → ${r.finalStatus} (${r.finalUrl}) chain=${formatStatusChain(r.statusChain)}`);
      }
      console.log(`live-url smoke green after ${result.attempts} attempt(s)`);
    } else {
      urlFailed = true;
      console.error(`live-url smoke FAILED after ${result.attempts} attempt(s)`);
      for (const line of result.failures) {
        console.error(line);
      }
    }
  }

  // Named operational checks only for post-flip (or explicit --named-checks-only).
  if (isPostFlip || opts.namedChecksOnly) {
    const { runPostFlipNamedChecks } = await import("./post_flip_checks.mjs");
    console.log("post-flip named checks: EMAIL HEALTH, STATS SANITY, COVERAGE VINTAGE, COVERAGE SANITY, WORKER ACCESS, HUMAN-PATH JOURNEY");
    const named = await runPostFlipNamedChecks({
      runJourney: opts.withJourney,
    });
    for (const r of named.results) {
      const tag = r.ok ? "OK" : "FAIL";
      console.log(
        `${tag} ${r.name} [${r.id}] incident=${r.incident.class}`
        + (r.reason ? ` — ${r.reason}` : ""),
      );
    }
    if (!named.ok) {
      for (const line of named.failures) console.error(line);
      return 1;
    }
    console.log("post-flip named checks green");
  }

  return urlFailed ? 1 : 0;
}

const isDirect = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirect) await import("./test_network.cjs");
if (isDirect) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
