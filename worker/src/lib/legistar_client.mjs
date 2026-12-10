// Authenticated NYC Council Legistar Web API client.
//
// webapi.legistar.com/v1/nyc requires a full multi-segment API token passed as
// the `token=` query parameter (unauthenticated or truncated-first-segment → 403).
// The token reaches the Worker as the env secret LEGISTAR_API_TOKEN and is NEVER
// logged, persisted, or echoed — only stitched into the request URL in memory.
//
// Materialization is polite: one paginated Events acquisition per run, then a
// nested EventItems fetch for events the strict notice→event join matched plus
// the bounded upcoming-events discovery set, and a bounded best-effort
// roll-call vote fetch. Exact-matter refresh is a separate scheduled path over
// a roster; it never runs from a resident request. No per-user live fan-out.
//
// Person-level vote rows are retained (not only aye/nay tallies) so the official
// entity family can form votes_on edges naming the members who cast each vote.

import { summarizePersonVotes } from "../../../entity_resolution/officials/index.mjs";

export const LEGISTAR_API_BASE = "https://webapi.legistar.com/v1/nyc";
export const LEGISTAR_LOOKBACK_DAYS = 180;
export const EVENTS_PAGE_SIZE = 200;
export const EVENTS_MAX_PAGES = 4;
export const BODIES_PAGE_SIZE = 500;
export const BODIES_MAX_PAGES = 4;
export const EVENT_ITEMS_TOP = 500;
export const VOTES_TOP = 200;
// Bound the best-effort roll-call fan-out so a single materialization run stays
// polite even if many items are flagged.
export const MAX_VOTE_PROBES_PER_EVENT = 6;
export const MAX_TOTAL_VOTE_PROBES = 240;
export const MAX_EMBEDDED_ATTACHMENTS_PER_EVENT = 8;
export const MAX_TOTAL_EMBEDDED_ATTACHMENTS = 320;
export const MATTERS_PAGE_SIZE = 200;
export const MATTERS_MAX_PAGES = 20;
export const MATTER_HISTORIES_PAGE_SIZE = 100;
export const MATTER_EVENT_ITEMS_PAGE_SIZE = 100;
export const HISTORICAL_MATTER_PAGE_SIZE = 50;
export const HISTORICAL_MATTER_MAX_PAGES = 2;

export function parseRetryAfter(header, now = new Date()) {
  if (header == null || header === "") return null;
  const trimmed = String(header).trim();
  if (/^\d+$/.test(trimmed)) {
    return new Date(now.getTime() + Number(trimmed) * 1000).toISOString();
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/**
 * One bounded Legistar page with explicit failure kinds. Callers must not log
 * the authed URL. Resident reads must not call this.
 */
export async function fetchLegistarPage({
  path,
  token,
  fetchImpl = fetch,
  params = {},
  skip = 0,
  top = 100,
  filter,
  orderby,
  timeoutMs = 15000,
  now = new Date(),
} = {}) {
  if (!token) {
    return { ok: false, kind: "token-absent", status: 0, rows: [], retryAfter: null, complete: false };
  }
  const url = authedUrl(path, token, {
    $top: String(top),
    $skip: String(skip),
    ...(orderby ? { $orderby: orderby } : {}),
    ...(filter ? { $filter: filter } : {}),
    ...params,
  });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      signal: ctl.signal,
      headers: { Accept: "application/json", "User-Agent": "cityscroll-legistar/1.0" },
    });
    if (res.status === 429) {
      return {
        ok: false,
        kind: "rate-limited",
        status: 429,
        rows: [],
        retryAfter: parseRetryAfter(res.headers?.get?.("Retry-After"), now),
        complete: false,
      };
    }
    if (res.status === 403) {
      return { ok: false, kind: "forbidden", status: 403, rows: [], retryAfter: null, complete: false };
    }
    if (!res.ok) {
      return { ok: false, kind: "http", status: res.status, rows: [], retryAfter: null, complete: false };
    }
    let body;
    try {
      body = await res.json();
    } catch {
      return { ok: false, kind: "malformed", status: res.status, rows: [], retryAfter: null, complete: false };
    }
    const rows = Array.isArray(body)
      ? body
      : Array.isArray(body?.value)
        ? body.value
        : Array.isArray(body?.d)
          ? body.d
          : (body && typeof body === "object")
            ? [body]
            : null;
    if (!rows) {
      return { ok: false, kind: "malformed", status: res.status, rows: [], retryAfter: null, complete: false };
    }
    return {
      ok: true,
      kind: "ok",
      status: res.status,
      rows,
      retryAfter: null,
      complete: rows.length < Number(top),
    };
  } catch (error) {
    if (error?.name === "AbortError" || /abort/i.test(String(error?.message || error))) {
      return { ok: false, kind: "timeout", status: 0, rows: [], retryAfter: null, complete: false };
    }
    return {
      ok: false,
      kind: "network",
      status: 0,
      rows: [],
      retryAfter: null,
      complete: false,
      message: String(error?.message || error),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchLegistarMatterHistoriesPage({
  matterId,
  token,
  fetchImpl = fetch,
  skip = 0,
  top = MATTER_HISTORIES_PAGE_SIZE,
  timeoutMs = 15000,
  now = new Date(),
} = {}) {
  if (!matterId) {
    return { ok: false, kind: "malformed", status: 0, rows: [], retryAfter: null, complete: false };
  }
  return fetchLegistarPage({
    path: `Matters/${encodeURIComponent(matterId)}/Histories`,
    token,
    fetchImpl,
    skip,
    top,
    orderby: "MatterHistoryActionDate asc,MatterHistoryId asc",
    timeoutMs,
    now,
  });
}

export async function fetchLegistarEventItemsByMatterPage({
  matterId,
  token,
  fetchImpl = fetch,
  skip = 0,
  top = MATTER_EVENT_ITEMS_PAGE_SIZE,
  timeoutMs = 15000,
  now = new Date(),
} = {}) {
  if (!matterId) {
    return { ok: false, kind: "malformed", status: 0, rows: [], retryAfter: null, complete: false };
  }
  return fetchLegistarPage({
    path: "EventItems",
    token,
    fetchImpl,
    skip,
    top,
    filter: `EventItemMatterId eq ${Number(matterId)}`,
    orderby: "EventItemId asc",
    timeoutMs,
    now,
  });
}

export async function fetchLegistarEventById({
  eventId,
  token,
  fetchImpl = fetch,
  timeoutMs = 15000,
  now = new Date(),
} = {}) {
  if (!eventId) {
    return { ok: false, kind: "malformed", status: 0, rows: [], retryAfter: null, complete: false };
  }
  return fetchLegistarPage({
    path: `Events/${encodeURIComponent(eventId)}`,
    token,
    fetchImpl,
    skip: 0,
    top: 1,
    timeoutMs,
    now,
  });
}

/**
 * Stitch the token into a URL without ever materializing it in a log line.
 * Returns the full URL string; callers must not log it.
 */
function authedUrl(path, token, params = {}) {
  const url = new URL(`${LEGISTAR_API_BASE}/${path}`);
  url.searchParams.set("token", String(token || ""));
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  return url.toString();
}

async function fetchJson(fetchImpl, url, timeoutMs = 15000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      signal: ctl.signal,
      headers: { Accept: "application/json", "User-Agent": "cityscroll-legistar/1.0" },
    });
    if (!res.ok) {
      const err = new Error(`legistar-http-${res.status}`);
      err.status = res.status;
      throw err;
    }
    const body = await res.json();
    if (Array.isArray(body)) return body;
    if (Array.isArray(body?.value)) return body.value;
    if (Array.isArray(body?.d)) return body.d;
    return body;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch publisher-issued governing-body identities. BodyId is the stable key;
 * names are descriptive and must not be promoted to an identity on their own.
 */
export async function fetchLegistarBodies({ token, fetchImpl = fetch } = {}) {
  if (!token) return [];
  const rows = [];
  for (let page = 0; page < BODIES_MAX_PAGES; page += 1) {
    const batch = await fetchJson(
      fetchImpl,
      authedUrl("Bodies", token, {
        $top: String(BODIES_PAGE_SIZE),
        $skip: String(page * BODIES_PAGE_SIZE),
        $orderby: "BodyName asc",
      }),
    );
    if (!batch.length) break;
    rows.push(...batch);
    if (batch.length < BODIES_PAGE_SIZE) break;
  }
  return rows;
}

/**
 * Fetch the publisher's complete office-record history for one Legistar person.
 * OfficeRecordPersonId and OfficeRecordBodyId are the only identity keys used
 * by committee graph materialization; BodyName is descriptive only.
 */
export async function fetchLegistarPersonOfficeRecords({
  personId,
  token,
  fetchImpl = fetch,
} = {}) {
  if (!token || !personId) return [];
  return fetchJson(
    fetchImpl,
    authedUrl(`persons/${encodeURIComponent(personId)}/officerecords`, token),
  );
}

/**
 * Fetch enacted Introductions in a bounded date range. The API's Matter rows
 * include MatterText1..MatterText5 and report URLs; callers can fetch the
 * nested matter attachments separately when the text fields are empty.
 */
export async function fetchLegistarMatters({
  token,
  fetchImpl = fetch,
  startYear = 2014,
  endYear = new Date().getUTCFullYear(),
  limit = null,
} = {}) {
  if (!token) return [];
  const start = `${Number(startYear)}-01-01T00:00:00Z`;
  const end = `${Number(endYear) + 1}-01-01T00:00:00Z`;
  const filter = [
    "MatterTypeName eq 'Introduction'",
    "MatterStatusName eq 'Enacted'",
    `MatterEnactmentDate ge datetime'${start}'`,
    `MatterEnactmentDate lt datetime'${end}'`,
  ].join(" and ");
  const rows = [];
  for (let page = 0; page < MATTERS_MAX_PAGES; page += 1) {
    const remaining = limit == null ? MATTERS_PAGE_SIZE : Math.max(0, Number(limit) - rows.length);
    if (!remaining) break;
    const batch = await fetchJson(fetchImpl, authedUrl("Matters", token, {
      $top: String(Math.min(MATTERS_PAGE_SIZE, remaining)),
      $skip: String(page * MATTERS_PAGE_SIZE),
      $orderby: "MatterEnactmentDate asc,MatterId asc",
      $filter: filter,
    }));
    if (!batch.length) break;
    rows.push(...batch);
    if (batch.length < Math.min(MATTERS_PAGE_SIZE, remaining)) break;
  }
  return limit == null ? rows : rows.slice(0, Number(limit));
}

/** Fetch one complete Matter row, including the inline MatterText fields. */
export async function fetchLegistarMatter({ matterId, token, fetchImpl = fetch } = {}) {
  if (!token || !matterId) return null;
  return fetchJson(fetchImpl, authedUrl(`Matters/${encodeURIComponent(matterId)}`, token));
}

/**
 * Fetch a bounded set of publisher matters by their exact MatterFile values.
 * This is an acquisition primitive for retained historical context; callers
 * must still reject responses that do not contain exactly the requested key.
 */
export async function fetchLegistarMattersByFiles({
  matterFiles = [],
  token,
  fetchImpl = fetch,
  pageSize = HISTORICAL_MATTER_PAGE_SIZE,
  maxPages = HISTORICAL_MATTER_MAX_PAGES,
  timeoutMs = 15000,
  now = new Date(),
} = {}) {
  const files = [...new Set((Array.isArray(matterFiles) ? matterFiles : [])
    .map((file) => String(file ?? "").trim()).filter(Boolean))];
  if (!token) return { ok: false, kind: "token-absent", status: 0, rows: [], files, complete: false, retryAfter: null };
  const rows = [];
  for (const matterFile of files) {
    const result = await fetchLegistarPage({
      path: "Matters",
      token,
      fetchImpl,
      top: Math.max(1, Math.min(100, Number(pageSize) || HISTORICAL_MATTER_PAGE_SIZE)),
      skip: 0,
      filter: `MatterFile eq '${matterFile.replaceAll("'", "''")}'`,
      orderby: "MatterId asc",
      timeoutMs,
      now,
    });
    if (!result.ok) return { ...result, files, rows: [], complete: false };
    rows.push(...result.rows);
    if (result.rows.length >= (Number(pageSize) || HISTORICAL_MATTER_PAGE_SIZE)) {
      // A full page is deliberately not treated as a complete exact match.
      // The normalizer will reject ambiguity; maxPages documents the bound.
      for (let page = 1; page < Math.max(1, Math.min(4, Number(maxPages) || HISTORICAL_MATTER_MAX_PAGES)); page += 1) {
        const next = await fetchLegistarPage({
          path: "Matters",
          token,
          fetchImpl,
          top: Math.max(1, Math.min(100, Number(pageSize) || HISTORICAL_MATTER_PAGE_SIZE)),
          skip: page * (Number(pageSize) || HISTORICAL_MATTER_PAGE_SIZE),
          filter: `MatterFile eq '${matterFile.replaceAll("'", "''")}'`,
          orderby: "MatterId asc",
          timeoutMs,
          now,
        });
        if (!next.ok) return { ...next, files, rows: [], complete: false };
        rows.push(...next.rows);
        if (next.rows.length < (Number(pageSize) || HISTORICAL_MATTER_PAGE_SIZE)) break;
      }
    }
  }
  return { ok: true, kind: "ok", status: 200, rows, files, complete: true, retryAfter: null };
}

/** Fetch the available-for-web matter attachments for one enacted law. */
export async function fetchLegistarMatterAttachments({ matterId, token, fetchImpl = fetch } = {}) {
  if (!token || !matterId) return [];
  return fetchJson(fetchImpl, authedUrl(`Matters/${encodeURIComponent(matterId)}/Attachments`, token, { $top: "100" }));
}

/**
 * Fetch Legistar Events whose EventDate falls in the look-back window, newest
 * first, with explicit failure kinds and pagination completeness. One page per
 * authenticated request ($top/$skip, $orderby EventDate desc) up to maxPages.
 *
 * Returns { ok, kind, status, rows, pages, complete, retryAfter }. `complete`
 * is true only when the publisher ran out of rows inside the page budget;
 * a false `complete` means the row set is truncated by the page budget, not
 * that the window is empty. `kind` reuses the fetchLegistarPage failure kinds
 * (token-absent, rate-limited, forbidden, http, malformed, timeout, network).
 */
export async function fetchLegistarEventsWindow({
  token,
  fetchImpl = fetch,
  now = new Date(),
  lookbackDays = LEGISTAR_LOOKBACK_DAYS,
  startDate = null,
  endDate = null,
  pageSize = EVENTS_PAGE_SIZE,
  maxPages = EVENTS_MAX_PAGES,
  timeoutMs = 15000,
  onPage = null,
} = {}) {
  if (!token) {
    return { ok: false, kind: "token-absent", status: 0, rows: [], pages: 0, complete: false, retryAfter: null };
  }
  const since = startDate
    ? new Date(startDate).toISOString().replace(/\.\d{3}Z$/, "Z")
    : new Date(now.getTime() - lookbackDays * 86_400_000)
      .toISOString().replace(/\.\d{3}Z$/, "Z");
  const until = endDate
    ? new Date(endDate).toISOString().replace(/\.\d{3}Z$/, "Z")
    : null;
  // Pass the raw OData filter; URLSearchParams encodes once (do not pre-encode).
  const filter = [
    `EventDate ge datetime'${since}'`,
    until ? `EventDate lt datetime'${until}'` : null,
  ].filter(Boolean).join(" and ");
  const boundedPageSize = Math.max(1, Math.min(1_000, Number(pageSize) || EVENTS_PAGE_SIZE));
  const boundedMaxPages = Math.max(1, Math.min(100, Number(maxPages) || EVENTS_MAX_PAGES));
  const rows = [];
  let pages = 0;
  let complete = false;
  let failure = null;
  for (let page = 0; page < boundedMaxPages; page += 1) {
    const result = await fetchLegistarPage({
      path: "Events",
      token,
      fetchImpl,
      skip: page * boundedPageSize,
      top: boundedPageSize,
      orderby: "EventDate desc",
      filter,
      timeoutMs,
      now,
    });
    if (!result.ok) {
      failure = result;
      break;
    }
    pages += 1;
    // Let the caller release unused publisher fields before the next page
    // arrives, so a multi-page window does not accumulate whole payloads.
    if (typeof onPage === "function") await onPage(result.rows);
    rows.push(...result.rows);
    if (result.complete) {
      complete = true;
      break;
    }
  }
  if (failure) {
    return {
      ok: false,
      kind: failure.kind,
      status: failure.status,
      rows: [],
      pages,
      complete: false,
      retryAfter: failure.retryAfter ?? null,
      message: failure.message || "",
    };
  }
  return { ok: true, kind: "ok", status: 200, rows, pages, complete, retryAfter: null };
}

/**
 * Fetch Legistar Events whose EventDate falls in the look-back window, newest first.
 * Paginates with $top/$skip up to EVENTS_MAX_PAGES. Returns raw Legistar event rows.
 * Failures throw (callers retain last-known-good state); failure kinds live on
 * fetchLegistarEventsWindow.
 */
export async function fetchLegistarEvents({
  token,
  fetchImpl = fetch,
  now = new Date(),
  lookbackDays = LEGISTAR_LOOKBACK_DAYS,
  startDate = null,
  endDate = null,
  pageSize = EVENTS_PAGE_SIZE,
  maxPages = EVENTS_MAX_PAGES,
} = {}) {
  const result = await fetchLegistarEventsWindow({
    token,
    fetchImpl,
    now,
    lookbackDays,
    startDate,
    endDate,
    pageSize,
    maxPages,
  });
  if (!result.ok) {
    // Preserve the long-standing wrapper contract: a missing token yields an
    // empty row set (callers degrade to unauthenticated operation); any real
    // acquisition failure throws so callers retain last-known-good state.
    if (result.kind === "token-absent") return [];
    const suffix = result.status ? `-${result.kind}-${result.status}` : `-${result.kind}`;
    throw new Error(`legistar-events${suffix}`);
  }
  return result.rows;
}

/**
 * Fetch EventItems for one event (nested route). Returns raw Legistar item rows,
 * which carry inline matter linkage (EventItemMatterFile/Name/Status) and the
 * action outcome (EventItemActionName / EventItemPassedFlagName). The optional
 * attachment expansion stays disabled because its schema permits base64
 * document bodies; unexpected embedded metadata is sanitized below.
 */
export async function fetchLegistarEventItems({
  eventId,
  token,
  fetchImpl = fetch,
  top = EVENT_ITEMS_TOP,
}) {
  if (!token || !eventId) return [];
  const boundedTop = Math.max(1, Math.min(EVENT_ITEMS_TOP, Number(top) || EVENT_ITEMS_TOP));
  const rows = await fetchJson(
    fetchImpl,
    // Attachments defaults to 0. Enabling it can embed base64 document bodies;
    // leave that optional capability off so the EventItems response retains a
    // count-bounded metadata shape rather than an unbounded byte payload.
    authedUrl(`Events/${encodeURIComponent(eventId)}/EventItems`, token, { $top: String(boundedTop) }),
  );
  if (!Array.isArray(rows)) return rows;

  // Drop embedded document bodies before any other copy of these rows is made.
  // A publisher that ignores the request default can put a large base64 body
  // on every attachment; six of those responses must not stay live together.
  for (const row of rows) {
    const attachments = row?.EventItemMatterAttachments;
    if (!Array.isArray(attachments)) continue;
    for (const attachment of attachments) {
      if (attachment && typeof attachment === "object") delete attachment.MatterAttachmentBinary;
    }
  }

  // Defensive boundary for a publisher or fixture that includes attachment
  // metadata despite the request default. Retain only the public metadata
  // fields and the former per-event attachment cap.
  let remainingAttachments = MAX_EMBEDDED_ATTACHMENTS_PER_EVENT;
  return rows.map((row) => {
    if (!row || typeof row !== "object") return row;
    const { EventItemMatterAttachments, ...withoutAttachments } = row;
    if (!Array.isArray(EventItemMatterAttachments) || remainingAttachments <= 0) {
      return withoutAttachments;
    }
    const attachments = EventItemMatterAttachments
      .slice(0, remainingAttachments)
      .map((attachment) => {
        if (!attachment || typeof attachment !== "object") return null;
        return {
          MatterAttachmentId: attachment.MatterAttachmentId ?? null,
          MatterAttachmentMatterId: attachment.MatterAttachmentMatterId ?? null,
          MatterAttachmentName: attachment.MatterAttachmentName ?? null,
          MatterAttachmentHyperlink: attachment.MatterAttachmentHyperlink ?? null,
          MatterAttachmentIsSupportingDocument:
            attachment.MatterAttachmentIsSupportingDocument ?? null,
          MatterAttachmentLastModifiedUtc: attachment.MatterAttachmentLastModifiedUtc ?? null,
        };
      })
      .filter(Boolean);
    remainingAttachments -= attachments.length;
    return attachments.length
      ? { ...withoutAttachments, EventItemMatterAttachments: attachments }
      : withoutAttachments;
  });
}

/**
 * Pure roll-call summarizer shared by the live client and characterization tests.
 * Retains person-level identity when Legistar publishes VotePersonId /
 * VotePersonName (live) or PersonId / PersonName (fixtures / aliases).
 *
 * @param {Array<object>} rows
 * @param {{ matterId?: string|null, agendaItemId?: string|null, eventItemId?: string|null, eventId?: string|null }} [target]
 */
export function summarizeLegistarVotes(rows, target = {}) {
  return summarizePersonVotes(rows, {
    matterId: target.matterId ?? null,
    agendaItemId: target.agendaItemId ?? target.eventItemId ?? null,
    eventItemId: target.eventItemId ?? null,
    eventId: target.eventId ?? null,
  });
}

/**
 * Raw roll-call vote rows for one agenda item (publisher payload, no summarization).
 * Used for immutable source_records dual-write and by fetchLegistarItemVotes.
 */
export async function fetchLegistarItemVoteRows({
  itemId,
  token,
  fetchImpl = fetch,
} = {}) {
  if (!token || !itemId) return [];
  return fetchJson(
    fetchImpl,
    authedUrl(`EventItems/${encodeURIComponent(itemId)}/Votes`, token, { $top: String(VOTES_TOP) }),
    10000,
  );
}

/**
 * Best-effort roll-call vote fetch for one agenda item. Returns an aggregated
 * summary with retained per-person rows (official objects + votes_on edges)
 * when the endpoint has recorded votes; null when empty.
 */
export async function fetchLegistarItemVotes({
  itemId,
  token,
  fetchImpl = fetch,
  matterId = null,
  agendaItemId = null,
  eventId = null,
} = {}) {
  if (!token || !itemId) return null;
  const rows = await fetchLegistarItemVoteRows({ itemId, token, fetchImpl });
  if (!rows.length) return null;
  return summarizeLegistarVotes(rows, {
    matterId,
    agendaItemId: agendaItemId ?? itemId,
    eventItemId: itemId,
    eventId,
  });
}

/**
 * Project raw Legistar attachment rows into public document cards.
 * Prefer MatterAttachment* fields when present.
 */
export function projectLegistarAttachmentDocuments(rows = []) {
  const out = [];
  for (const row of rows) {
    const url = row.MatterAttachmentHyperlink
      || row.AttachmentUrl
      || row.FileUrl
      || row.Url
      || null;
    if (!url) continue;
    out.push({
      url: String(url),
      name: String(row.MatterAttachmentName || row.Name || row.FileName || "Attachment").trim() || "Attachment",
      category: String(row.MatterAttachmentIsSupportingDocument != null
        ? (row.MatterAttachmentIsSupportingDocument ? "Supporting" : "Primary")
        : (row.Category || "Attachment")),
    });
  }
  return out;
}

/**
 * Run a list of async producers with a bounded concurrency cap, preserving order.
 * Used to keep EventItems / vote fan-out polite without serializing everything.
 */
export async function boundedMap(items, producer, concurrency = 6) {
  const out = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const i = cursor;
      cursor += 1;
      out[i] = await producer(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return out;
}
