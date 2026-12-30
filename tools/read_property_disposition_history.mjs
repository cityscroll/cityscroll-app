#!/usr/bin/env node
/**
 * Read the City Record's Property Disposition notices again, with each notice's
 * stage and place worked out by the same code the site uses. The property pages
 * and the disposition-timing pattern both read the file this writes.
 *
 *   node tools/read_property_disposition_history.mjs
 *   node tools/build_property_disposition_timing.mjs
 *
 * Bodies are read to find the stage and the place, and are not kept.
 */
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { propertyLocationFromRow } from "../site/property_location.mjs";
import { STAGE_AUCTION_OR_RFP, STAGE_AWARD_OR_CONVEYANCE, STAGE_HEARING, classifyDispositionStage } from "../site/property_disposition_stage.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HISTORY = join(ROOT, "site/data/property_sources/property_disposition_history.json");
const SOURCE = "https://data.cityofnewyork.us/resource/dg92-zbpx.json";
const FILTER = "section_name='Property Disposition'";
const PAGE_ROWS = 1000;
const PAUSE_MS = 1500;
const KEPT = [
  "request_id", "start_date", "end_date", "agency_name", "type_of_notice_description", "short_title", "section_name", "event_date",
];

/** Readers work the stage out again from the stored title, so a stage found only in the body leaves its words there. */
const STAGE_WORDS = Object.freeze({
  [STAGE_HEARING]: " public hearing",
  [STAGE_AUCTION_OR_RFP]: " public auction",
  [STAGE_AWARD_OR_CONVEYANCE]: " (winning bidder / sold)",
});

/** One stored notice: the City's own fields, then the stage and place of the whole notice. */
export function historyNotice(row) {
  const stage = classifyDispositionStage(row);
  const kept = Object.fromEntries(KEPT.filter((field) => row[field] !== undefined).map((field) => [field, row[field]]));
  const title = String(row.short_title ?? "").replace(/\s+/g, " ").trim();
  const found = classifyDispositionStage({ ...kept, short_title: title });
  return {
    ...kept,
    short_title: found === stage ? title : `${title}${STAGE_WORDS[stage] ?? ""}`,
    disposition_stage: stage,
    property_location: propertyLocationFromRow(row),
  };
}

async function ask(query, fetchImpl) {
  const response = await fetchImpl(`${SOURCE}?${new URLSearchParams(query)}`, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`the City Record answered ${response.status}`);
  return response.json();
}

/** Every notice of the section, refused unless it holds the City's own count. */
export async function readHistory({ fetchImpl = fetch, pauseMs = PAUSE_MS, now = new Date() } = {}) {
  const [{ n } = {}] = await ask({ $select: "count(*) as n", $where: FILTER }, fetchImpl);
  const wanted = Number(n);
  if (!Number.isInteger(wanted) || wanted <= 0) throw new Error("the City Record gave no count");
  const rows = [];
  for (let offset = 0; offset < wanted; offset += PAGE_ROWS) {
    await new Promise((done) => setTimeout(done, pauseMs));
    const page = await ask({ $where: FILTER, $order: "start_date,request_id", $limit: String(PAGE_ROWS), $offset: String(offset) }, fetchImpl);
    rows.push(...page);
  }
  const held = new Set(rows.map((row) => row.request_id)).size;
  if (held !== wanted) throw new Error(`read ${held} notices and the City Record counts ${wanted}`);
  return {
    schema_version: 1,
    source_id: "city-record",
    source_dataset: "dg92-zbpx",
    filter: FILTER,
    // The day in New York. In the evening there it is already the next day in UTC.
    observed_at: new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(now),
    count: held,
    note: "City Record Online Property Disposition section. Bodies omitted (stage + location precomputed). Used for disposition-timing ECDFs and civic-time adapter fixtures.",
    notices: rows.map(historyNotice),
  };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const held = JSON.parse(readFileSync(HISTORY, "utf8"));
  const history = await readHistory();
  writeFileSync(HISTORY, JSON.stringify(history));
  console.log(JSON.stringify({ observed_at: history.observed_at, notices: history.count, held: held.count }));
}
