/**
 * Publish open concession offers and Parks concession permits whose term
 * ends within 12 months.
 *
 *   node tools/build_concession_signals.mjs
 *   node tools/build_concession_signals.mjs --check
 *
 * Offers come from the frozen title fixture. Permits are read from NYC Open
 * Data 53m8-jdtg unless --permits points at a saved array.
 */

import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONCESSION_SIGNALS_SCHEMA,
  addMonths,
  concessionTitleVerdict,
  openConcessionOffers,
  permitCensus,
  permitsEndingWithin,
  permitsInForce,
} from "./lib/concession_signals.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = join(ROOT, "test/fixtures/concession_titles_2023_2026.json");
const OUT = join(ROOT, "site/data/concession_signals.json");
const SOURCES = join(ROOT, "site/data/data_sources.json");
const CAPTURE = "2026-12-22";
const PARKS_URL = "https://data.cityofnewyork.us/resource/53m8-jdtg.json";
const PARKS_PAGE = "https://data.cityofnewyork.us/City-Government/Parks-Concessions/53m8-jdtg";

function parseArgs(argv) {
  const out = { check: false, permits: null };
  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--check") out.check = true;
    else if (token === "--permits") out.permits = resolve(argv[++i] || "");
    else throw new Error(`unknown argument ${token}`);
  }
  return out;
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function fetchPermits(capture) {
  const select = [
    "unittype",
    "permitorlicensestartdate",
    "permitorlicenseenddate",
    "permitnumber",
    "addressline1",
    "addressline2",
    "concessioncity",
  ].join(",");
  const where = `permitorlicensestartdate <= '${capture}' AND permitorlicenseenddate >= '${capture}'`;
  const rows = [];
  for (let offset = 0; offset < 20000; offset += 5000) {
    const order = "unittype,permitorlicenseenddate DESC,permitnumber";
    const url = `${PARKS_URL}?$select=${encodeURIComponent(select)}&$where=${encodeURIComponent(where)}&$order=${encodeURIComponent(order)}&$limit=5000&$offset=${offset}`;
    const response = await fetch(url, {
      headers: {
        accept: "application/json",
        "user-agent": "cityscroll-research/1.0 (concession-signals)",
      },
    });
    if (!response.ok) throw new Error(`parks concessions HTTP ${response.status}`);
    const chunk = await response.json();
    if (!Array.isArray(chunk)) throw new Error("parks concessions response is not an array");
    rows.push(...chunk);
    if (chunk.length < 5000) break;
  }
  return rows;
}

function buildPublication(fixture, permitRows) {
  const through = addMonths(CAPTURE, 12);
  const offers = openConcessionOffers(fixture.rows, CAPTURE);
  const inForce = permitsInForce(permitRows, CAPTURE);
  const ending = permitsEndingWithin(permitRows, CAPTURE, through);
  return {
    schema: CONCESSION_SIGNALS_SCHEMA,
    capture_date: CAPTURE,
    generated_at: "2026-12-24T22:50:00.000Z",
    source_dates: {
      city_record: fixture.source_dates.city_record,
      parks_concessions: "2026-12-06",
    },
    data_sources: [
      {
        id: "city-record",
        name: "City Record Online",
        url: "https://a856-cityrecord.nyc.gov/",
      },
      {
        id: "nyc-open-data-53m8-jdtg",
        name: "Parks Concessions",
        url: PARKS_PAGE,
      },
    ],
    open_offers: offers,
    permits_ending_within_12_months: {
      as_of: CAPTURE,
      through,
      ...ending,
    },
    parks_permit_census: permitCensus(inForce),
  };
}

function dataSourceEntry(publication) {
  return {
    generated_at: publication.generated_at,
    id: "concession-signals",
    path: "/data/concession_signals.json",
    schema: publication.schema,
    used_for: "Open concession offers on Find NYC bids, and Parks concession permits whose term ends in the next 12 months, by type and place.",
  };
}

function assertPublication(publication, sources) {
  if (publication.schema !== CONCESSION_SIGNALS_SCHEMA) throw new Error("schema");
  if (!publication.source_dates?.city_record || !publication.source_dates?.parks_concessions) {
    throw new Error("source dates");
  }
  const ids = new Set((publication.open_offers || []).map((row) => row.request_id));
  if (!ids.has("20261123019") || !ids.has("20261211023")) {
    throw new Error("open concessions missing for the capture date");
  }
  if (!publication.permits_ending_within_12_months?.count) throw new Error("permits");
  const listed = sources.sources || [];
  if (!listed.some((row) => row.id === "concession-signals")) throw new Error("data_sources entry missing");
}

async function writeSources(publication) {
  const existing = await readJson(SOURCES);
  const prior = existing.sources || [];
  const sources = prior.filter((row) => row.id !== "concession-signals");
  sources.push(dataSourceEntry(publication));
  await writeFile(SOURCES, `${JSON.stringify({ schema: existing.schema || "cityscroll.data_sources.v1", sources })}\n`);
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.check) {
    const publication = await readJson(OUT);
    const sources = await readJson(SOURCES);
    assertPublication(publication, sources);
    console.log(`concession signals ok (${publication.open_offers.length} open offers, ${publication.permits_ending_within_12_months.count} permits ending)`);
    return;
  }
  const fixture = await readJson(FIXTURE);
  for (const row of fixture.rows) {
    const verdict = concessionTitleVerdict(row);
    if (verdict.names_concession !== row.verdict.names_concession
      || verdict.food !== row.verdict.food
      || verdict.solicitation !== row.verdict.solicitation) {
      throw new Error(`fixture verdict drifted for ${row.request_id}`);
    }
  }
  const permitRows = args.permits ? await readJson(args.permits) : await fetchPermits(CAPTURE);
  const publication = buildPublication(fixture, permitRows);
  await writeFile(OUT, `${JSON.stringify(publication, null, 2)}\n`);
  await writeSources(publication);
  const sources = await readJson(SOURCES);
  assertPublication(publication, sources);
  const censusNote = publication.parks_permit_census;
  console.log(`wrote ${publication.open_offers.length} open offers; ${censusNote.active_permits} active permits; ${publication.permits_ending_within_12_months.count} ending within 12 months`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
