// Socrata → D1 ingest for the notices mirror (ported from Dev Doshi's crol-alert ingest.ts).
//
// Dataset: City Record Online, dg92-zbpx (DCAS). Socrata stays the SOURCE OF TRUTH —
// D1 is a cache the daily cron refreshes; the raw row is stored per notice so a field
// rename upstream is recoverable (re-verify with:
//   curl 'https://data.cityofnewyork.us/api/views/dg92-zbpx/columns.json').
//
// Fail-soft by design: no D1 binding → skipped; any error is the caller's to log,
// never to let block the alerts run. Cursor (max ingested start_date) lives in the
// ingest_state table; first run backfills 30 days.
//
// Each run makes two passes. The first reads notices from the newest start date on.
// The second reads the notices the publisher has changed, or added late, since the
// last one it reached, in the order of the publisher's own update time.

import { shadowWriteExactStemAutoLinks } from "./lib/entity_link.mjs";
import { extractNoticeFacts, noticeFactsFallbacks } from "./lib/notice_facts.mjs";
import { INGEST_LAST_SUCCESS_KEY } from "./lib/notices_last_read.mjs";
import {
  computeSourceRecordHash,
  SOURCE_RECORD_INSERT_SQL,
  sourceRecordDualWriteEnabled,
} from "./lib/source_records.mjs";

const PAGE = 1000;
const MAX_PAGES = 20; // safety cap per run
const CORRECTION_PAGES = 10; // per run; a longer list of changes continues in the next run
const CORRECTION_START_MS = 40_000; // no further page of changes is begun this long into a run
const CORRECTIONS_CURSOR_KEY = "ingest_corrections_cursor";
const ROLLING_YEAR = 2090; // due dates >= this are rolling placeholders, not real deadlines
const AMOUNT_CAP = 1e10;   // EDA: 3 rows >= $10B are data-entry errors (max legit ≈ $6.68B)
const SOURCE_RECORD_SYSTEM = "city_record";
const SOURCE_RECORD_DUAL_WRITE_FLAG = "CITY_RECORD_SOURCE_RECORD_DUAL_WRITE";
const ENTITY_LINK_DUAL_WRITE_FLAG = "ENTITY_LINK_DUAL_WRITE";

export function pick(row, keys) {
  for (const k of keys) {
    const v = row[k];
    if (v !== undefined && v !== null && String(v).trim() !== "") return String(v);
  }
  return null;
}

export function toDateISO(v) {
  if (!v) return null;
  if (v.includes("T")) return v.slice(0, 10); // ISO floating timestamp
  const m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); // MM/DD/YYYY
  if (m) return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  return null;
}

export function toDateTimeISO(v) {
  if (!v) return { iso: null, year: null };
  const normalized = v.match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?))?/);
  if (normalized) {
    const time = (normalized[2] || "00:00:00").padEnd(8, ":00");
    return { iso: `${normalized[1]} ${time}`, year: Number(normalized[1].slice(0, 4)) };
  }
  if (v.includes("T")) {
    const iso = v.replace("T", " ").slice(0, 19);
    return { iso, year: Number(iso.slice(0, 4)) };
  }
  const m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(.*))?/);
  if (m) {
    const date = `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
    return { iso: `${date} 00:00:00`, year: Number(m[3]) };
  }
  return { iso: null, year: null };
}

export function cleanAmount(v) {
  if (!v) return { amount: null, valid: 0 };
  const n = Number(String(v).replace(/[$,]/g, "").trim());
  if (!isFinite(n)) return { amount: null, valid: 0 };
  return { amount: n, valid: n > 0 && n < AMOUNT_CAP ? 1 : 0 };
}

export function docUrls(v) {
  if (!v) return [];
  return v
    .replace(/&amp;/g, "&")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.startsWith("http"));
}

// Socrata field names verified against the live API metadata (2026-06, crol-alert).
// Note: event-location fields have NO event_ prefix in the source.
export function mapRow(row) {
  const description = pick(row, ["additional_description_1"]);
  const otherInfo = pick(row, ["other_info_1"]);
  const printout = pick(row, ["printout_1"]);
  const agency = pick(row, ["agency_name"]);
  const shortTitle = pick(row, ["short_title"]);
  const structuredFacts = extractNoticeFacts(row);
  const fallbacks = noticeFactsFallbacks(structuredFacts);
  const due = toDateTimeISO(pick(row, ["due_date"]) || fallbacks.due_date);
  const amt = cleanAmount(pick(row, ["contract_amount"]));
  const docs = docUrls(pick(row, ["document_links"]));
  const haystack = [shortTitle, description, printout, otherInfo, agency]
    .filter(Boolean)
    .join(" ¦ ")
    .toLowerCase();

  return {
    request_id: pick(row, ["request_id"]),
    section: pick(row, ["section_name"]),
    agency,
    type_of_notice: pick(row, ["type_of_notice_description"]),
    category: pick(row, ["category_description"]),
    short_title: shortTitle,
    selection_method: pick(row, ["selection_method_description"]),
    special_case_reason: pick(row, ["special_case_reason_description"]),
    pin: pick(row, ["pin"]) || fallbacks.pin,
    vendor_name: pick(row, ["vendor_name"]),
    description,
    other_info: otherInfo,
    printout,
    contract_amount: amt.amount,
    contract_amount_valid: amt.valid,
    start_date: toDateISO(pick(row, ["start_date"])),
    due_date: due.iso,
    due_year: due.year,
    event_date: toDateTimeISO(pick(row, ["event_date"])).iso,
    event_building: pick(row, ["building_name"]),
    event_addr1: pick(row, ["street_address_1"]),
    event_city: pick(row, ["city"]),
    event_state: pick(row, ["state"]),
    event_zip: pick(row, ["zip_code"]),
    document_urls: JSON.stringify(docs),
    n_documents: docs.length,
    structured_facts: JSON.stringify(structuredFacts),
    haystack,
    raw: JSON.stringify(row),
  };
}

export { computeSourceRecordHash };

function dualWriteEnabled(env) {
  return sourceRecordDualWriteEnabled(env, SOURCE_RECORD_DUAL_WRITE_FLAG);
}

function pickSourceSystemId(mapped) {
  return mapped.request_id;
}

async function stateGet(db, k) {
  const r = await db.prepare("SELECT v FROM ingest_state WHERE k = ?").bind(k).first();
  return r ? r.v : null;
}
async function stateSet(db, k, v) {
  await db.prepare("INSERT OR REPLACE INTO ingest_state (k, v) VALUES (?, ?)").bind(k, v).run();
}

export async function ingestNotices(env, {
  fetchFn = fetch,
  signal,
  computeHashFn = computeSourceRecordHash,
  correctionPages = CORRECTION_PAGES,
} = {}) {
  if (!env.DB) return { skipped: "no-d1-binding" };
  const dataset = env.SOCRATA_DATASET || "dg92-zbpx";

  let cursor = await stateGet(env.DB, "ingest_cursor");
  if (!cursor) cursor = new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);

  const base = `https://data.cityofnewyork.us/resource/${dataset}.json`;
  let fetched = 0;
  let upserted = 0;
  let maxStart = cursor;
  // request_ids of freshly-ingested Award notices, so the cron can pre-warm their prior-cycle
  // match sets (prior_cycle.mjs) without a full-corpus scan. Bounded by AWARD_IDS_CAP so a large
  // catch-up run can't return an unbounded array.
  const awardRequestIds = [];
  const AWARD_IDS_CAP = 200;
  // request_ids of freshly-ingested NYCHA solicitations (agency "Housing Authority"), so the cron
  // can pre-warm their exact-PIN Checkbook award matches (external_award.mjs). NYCHA files awards
  // outside the City Record, so these Solicitations never become City Record Award notices.
  const nychaRequestIds = [];
  const NYCHA_IDS_CAP = 200;
  // Fresh notice ids feed the edge prewarm after the durable D1 upsert. The cap keeps a
  // large catch-up run bounded; uncached rows remain available from the same read model.
  const noticeRequestIds = [];
  const NOTICE_IDS_CAP = 200;

  const upsertSql =
    `INSERT INTO notices
       (request_id, section, agency, type_of_notice, category, short_title,
        selection_method, special_case_reason, pin, vendor_name, description,
        other_info, printout, contract_amount, contract_amount_valid, start_date,
        due_date, due_year, event_date, event_building, event_addr1, event_city,
        event_state, event_zip, document_urls, n_documents, structured_facts,
        haystack, raw, ingested_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(request_id) DO UPDATE SET
       section=excluded.section, agency=excluded.agency,
       type_of_notice=excluded.type_of_notice, category=excluded.category,
       short_title=excluded.short_title, selection_method=excluded.selection_method,
       special_case_reason=excluded.special_case_reason, pin=excluded.pin,
       vendor_name=excluded.vendor_name, description=excluded.description,
       other_info=excluded.other_info, printout=excluded.printout,
       contract_amount=excluded.contract_amount,
       contract_amount_valid=excluded.contract_amount_valid,
       start_date=excluded.start_date, due_date=excluded.due_date,
       due_year=excluded.due_year, event_date=excluded.event_date,
       event_building=excluded.event_building, event_addr1=excluded.event_addr1,
       event_city=excluded.event_city, event_state=excluded.event_state,
       event_zip=excluded.event_zip, document_urls=excluded.document_urls,
       n_documents=excluded.n_documents, structured_facts=excluded.structured_facts,
       haystack=excluded.haystack, raw=excluded.raw, ingested_at=excluded.ingested_at`;
  const insert = env.DB.prepare(upsertSql);
  const sourceRecordInsert = dualWriteEnabled(env)
    ? env.DB.prepare(SOURCE_RECORD_INSERT_SQL)
    : null;
  const startedAt = Date.now();
  const nowISO = new Date(startedAt).toISOString();

  async function readRows(query) {
    signal?.throwIfAborted();
    const r = await fetchFn(`${base}?${query}`, { signal });
    signal?.throwIfAborted();
    if (!r.ok) {
      const detail = await r.text();
      signal?.throwIfAborted();
      throw new Error(`SODA ${r.status}: ${detail}`);
    }
    const rows = await r.json();
    signal?.throwIfAborted();
    fetched += rows.length;
    return rows;
  }

  /** Write one page of publisher rows. With onlyChanged, a row we already hold word for word is left alone. */
  async function storeRows(rows, statement, { onlyChanged = false } = {}) {
    const linkEntities = String(env?.[ENTITY_LINK_DUAL_WRITE_FLAG] || "").toLowerCase() === "true";
    let pageRows = [];
    for (const row of rows) {
      signal?.throwIfAborted();
      const m = mapRow(row);
      if (!m.request_id) continue;
      pageRows.push({ m, hash: sourceRecordInsert || linkEntities ? await computeHashFn(row) : null });
    }
    signal?.throwIfAborted();
    if (!pageRows.length) return 0;
    const written = await env.DB.batch(pageRows.map(({ m }) => statement.bind(
      m.request_id, m.section, m.agency, m.type_of_notice, m.category, m.short_title,
      m.selection_method, m.special_case_reason, m.pin, m.vendor_name, m.description,
      m.other_info, m.printout, m.contract_amount, m.contract_amount_valid, m.start_date,
      m.due_date, m.due_year, m.event_date, m.event_building, m.event_addr1, m.event_city,
      m.event_state, m.event_zip, m.document_urls, m.n_documents, m.structured_facts,
      m.haystack, m.raw, nowISO,
    )));
    if (onlyChanged) pageRows = pageRows.filter((_row, index) => written?.[index]?.meta?.changes !== 0);

    const sourceStmts = [];
    const entityObservations = [];
    for (const { m, hash } of pageRows) {
      if (noticeRequestIds.length < NOTICE_IDS_CAP) noticeRequestIds.push(m.request_id);
      if (m.type_of_notice === "Award" && awardRequestIds.length < AWARD_IDS_CAP) {
        awardRequestIds.push(m.request_id);
      }
      if (m.agency === "Housing Authority" && m.type_of_notice === "Solicitation"
          && nychaRequestIds.length < NYCHA_IDS_CAP) {
        nychaRequestIds.push(m.request_id);
      }
      if (sourceRecordInsert) {
        sourceStmts.push(sourceRecordInsert.bind(
          SOURCE_RECORD_SYSTEM,
          pickSourceSystemId(m),
          hash,
          m.raw,
          JSON.stringify(m),
          nowISO,
        ));
      }
      if (linkEntities) {
        entityObservations.push({
          source_record_id: `${SOURCE_RECORD_SYSTEM}:${m.request_id}:${hash}`,
          vendor_name: m.vendor_name,
        });
      }
    }
    signal?.throwIfAborted();
    if (sourceStmts.length) {
      try {
        await env.DB.batch(sourceStmts);
      } catch {
        // Dual-write failures must not stop the notices mirror from being refreshed.
      }
    }
    signal?.throwIfAborted();
    if (entityObservations.length) {
      try {
        const entityResult = await shadowWriteExactStemAutoLinks(env, entityObservations, {
          scope_note: "city-record ingest",
          watermarks: {
            [SOURCE_RECORD_SYSTEM]: {
              cursor_start: cursor,
              page_high_watermark: maxStart,
              observed_at: nowISO,
            },
          },
        });
        console.log("entity-link shadow:", JSON.stringify(entityResult));
      } catch {
        // Entity-resolution shadow writes must never stop the notices mirror.
      }
    }
    signal?.throwIfAborted();
    upserted += pageRows.length;
    return pageRows.length;
  }

  for (let page = 0; page < MAX_PAGES; page++) {
    const where = encodeURIComponent(`start_date >= '${cursor}T00:00:00'`);
    const rows = await readRows(`$where=${where}&$order=start_date&$limit=${PAGE}&$offset=${page * PAGE}`);
    if (rows.length === 0) break;
    for (const row of rows) {
      const start = toDateISO(pick(row, ["start_date"]));
      if (start && start > maxStart) maxStart = start;
    }
    await storeRows(rows, insert);
    if (rows.length < PAGE) break;
  }

  signal?.throwIfAborted();
  await stateSet(env.DB, "ingest_cursor", maxStart);

  // The publisher changes notices after they appear, and adds some weeks after their
  // start date. Neither is reachable by start date, so follow its update time instead.
  async function readCorrections() {
    const floor = (await env.DB.prepare("SELECT MIN(start_date) AS v FROM notices").first())?.v || cursor;
    let [updatedAt, requestId] = String(await stateGet(env.DB, CORRECTIONS_CURSOR_KEY) || `${floor}T00:00:00.000Z|0`).split("|");
    const onlyChanged = env.DB.prepare(`${upsertSql} WHERE notices.raw IS NOT excluded.raw`);
    const result = { read: 0, changed: 0, complete: false };
    for (let page = 0; page < correctionPages && Date.now() - startedAt < CORRECTION_START_MS; page++) {
      const where = encodeURIComponent(
        `(:updated_at > '${updatedAt}' OR (:updated_at = '${updatedAt}' AND request_id > ${requestId})) AND start_date >= '${floor}T00:00:00'`,
      );
      const read = await readRows(`$select=${encodeURIComponent("*,:updated_at")}&$where=${where}&$order=${encodeURIComponent(":updated_at,request_id")}&$limit=${PAGE}`);
      const last = read.at(-1);
      if (last && !/^\d+$/.test(String(last.request_id || ""))) throw new Error("City Record change list has no request number to continue from");
      result.read += read.length;
      // The update time is the publisher's bookkeeping, not part of the notice.
      result.changed += await storeRows(read.map(({ ":updated_at": _updatedAt, ...row }) => row), onlyChanged, { onlyChanged: true });
      if (last?.[":updated_at"]) {
        [updatedAt, requestId] = [last[":updated_at"], last.request_id];
        await stateSet(env.DB, CORRECTIONS_CURSOR_KEY, `${updatedAt}|${requestId}`);
      }
      if (read.length < PAGE) { result.complete = true; break; }
    }
    return result;
  }

  let corrections;
  try {
    corrections = await readCorrections();
    // Written only here: a run that read less than both lists is not a successful read.
    if (corrections.complete) await stateSet(env.DB, INGEST_LAST_SUCCESS_KEY, nowISO);
  } catch (error) {
    signal?.throwIfAborted();
    // The new notices are already stored, so the rest of the day's work can use them.
    corrections = { error: String(error?.message || error).slice(0, 200) };
    console.error("notices corrections:", corrections.error);
  }
  return { fetched, upserted, cursor: maxStart, corrections, noticeRequestIds, awardRequestIds, nychaRequestIds };
}
