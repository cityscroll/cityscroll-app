#!/usr/bin/env node
// Build bounded daily snapshots for resident surfaces.
//
// Usage:
//   node tools/build_batch_precompute_snapshots.mjs            # write all
//   node tools/build_batch_precompute_snapshots.mjs --check     # fail if stale (CI)
//   node tools/build_batch_precompute_snapshots.mjs --fixture   # use offline fixtures
//   node tools/build_batch_precompute_snapshots.mjs --money-open-solicitations-only
//        # every open solicitation. The daily --money-only run rebuilds it too, so the
//        # public file cannot sit still while the 40-row strip is refreshed. A failed
//        # population pull keeps the last good file and still writes the strip.
//        # Each notice also carries the City commodity category joined from PASSPort
//        # Public RFx, or an explicit category-not-published reason. A failed RFx read
//        # is recorded on the artifact and does not drop the City Record rows.
//        # Each notice also says whether its own text names a work site (coverage.work_site):
//        # a street address the notice presents as the place of the work, placed in a
//        # community district from the committed address, tax-lot and boundary snapshots.
//        # A failed text read is recorded and does not drop the City Record rows.
//        # Bid-packet work sites come from the bid-document release production serves.
//        # The artifact records that release id and the manifest SHA-256. To rebuild from
//        # the same bytes pass --procurement-documents-sha256 <digest>; to read a file
//        # instead pass --procurement-documents <file>.
//        # A missing address index records a stable reason and still measures participation
//        # from the notice text. Publication never stores the missing file's machine path.
//
// Snapshots are commit-time artifacts (inline-at-build). Browser readers filter
// them locally; only this acquisition command contacts publisher sources.

import assert from "node:assert/strict";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildDataPageSnapshot,
  buildLandDefaultSnapshot,
  buildLandOutcomesSeed,
  buildMoneyAgenciesSnapshot,
  buildMoneyDefaultOpenSnapshot,
  buildMoneyOpenSolicitationsSnapshot,
  buildStaffingHiresSnapshot,
  fetchDataPageCharts,
  fetchLandDefaultProjects,
  fetchLandOutcomeSnapshots,
  fetchMoneyAgencies,
  fetchMoneyDefaultOpen,
  fetchMoneyOpenSolicitationText,
  fetchMoneyOpenSolicitations,
  fetchStaffingHires,
} from "./lib/batch_precompute_snapshots.mjs";
import { readOpenNoticeCommodity } from "./lib/open_notice_commodity_category.mjs";
import {
  PASSPORT_RFX_COMMODITY_SLICE_PATH,
  renderPassportRfxCommoditySlice,
} from "./lib/passport_rfx_commodity_slice.mjs";
import {
  createCommittedAddressGeocoder,
  loadFullBoundaryLayers,
  resolveOfflineGeographyDirs,
  sanitizePublicFailure,
  workSiteResolverSources,
} from "./lib/open_notice_work_site_resolver.mjs";
import { packetSiteDigestsFromManifest } from "./lib/open_notice_packet_pdf_site.mjs";
import { describeProcurementDocuments, readServedProcurementDocuments } from "./lib/served_procurement_documents.mjs";

// The snapshot reader classifies a missing local file. This builder publishes
// that stable reason and does not keep the runner path.
export { sanitizePublicFailure };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = path.join(ROOT, "site", "data");
const DATA_PAGE_OUT = path.join(DATA_DIR, "data_page_charts.json");
const LAND_OUT = path.join(DATA_DIR, "land_default_ulurp.json");
const LAND_OUTCOMES_SEED_OUT = path.join(DATA_DIR, "land_outcomes_seed.json");
const MONEY_OPEN_OUT = path.join(DATA_DIR, "money_default_open.json");
const MONEY_OPEN_SOLICITATIONS_OUT = path.join(DATA_DIR, "money_open_solicitations.json");
const MONEY_AGENCIES_OUT = path.join(DATA_DIR, "money_procurement_agencies.json");
const STAFFING_HIRES_OUT = path.join(DATA_DIR, "staffing_default_hires.json");
const RFX_COMMODITY_SLICE_OUT = path.join(ROOT, PASSPORT_RFX_COMMODITY_SLICE_PATH);
const FIXTURE_DIR = path.join(ROOT, "test", "fixtures", "batch-precompute");
// The bid documents are published to the data store and are not committed to Git.
// The resident refresh reads the manifest of the release production serves; the
// fixture is a small manifest bound to captured notice ids.
const PROCUREMENT_DOCUMENTS_FIXTURE = path.join(FIXTURE_DIR, "procurement_documents_subject_digests.json");

function optionValue(argv, name) {
  const index = argv.indexOf(name);
  if (index === -1) return null;
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
  return value;
}

function parseArgs(argv) {
  return {
    check: argv.includes("--check"),
    fixture: argv.includes("--fixture"),
    dataOnly: argv.includes("--data-only"),
    landOnly: argv.includes("--land-only"),
    moneyOnly: argv.includes("--money-only"),
    moneyOpenSolicitationsOnly: argv.includes("--money-open-solicitations-only"),
    staffingOnly: argv.includes("--staffing-only"),
    procurementDocumentsPath: optionValue(argv, "--procurement-documents"),
    procurementDocumentsSha256: optionValue(argv, "--procurement-documents-sha256"),
  };
}

async function loadFixture(name) {
  return JSON.parse(await readFile(path.join(FIXTURE_DIR, name), "utf8"));
}

/**
 * Read packet work-site digests from a named local procurement document manifest.
 * Never fetches: an absent or unreadable manifest becomes a stated unavailable reason.
 */
export async function readPacketSiteDigests(filePath) {
  let bytes;
  try {
    bytes = await readFile(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") return packetSiteDigestsFromManifest(null);
    return { subjectDigests: null, generatedAt: null, unavailableReason: "procurement_documents_unreadable" };
  }
  const read = describeProcurementDocuments(bytes);
  if (read.unavailableReason) return packetSiteDigestsFromManifest({});
  return { ...packetSiteDigestsFromManifest(read.manifest), release: read.release };
}

/**
 * Packet work-site digests for one build. A fixture build and a named file read
 * locally. Every other build reads the release production serves, or the recorded
 * bytes of an earlier build when `pinnedSha256` names them. A read that fails
 * returns its reason, and the notice-text projection publishes without the packet.
 */
export async function resolvePacketSiteDigests({
  fixture = false,
  procurementDocumentsPath = null,
  pinnedSha256 = null,
  fetchImpl = fetch,
} = {}) {
  if (procurementDocumentsPath) return readPacketSiteDigests(procurementDocumentsPath);
  if (fixture) return readPacketSiteDigests(PROCUREMENT_DOCUMENTS_FIXTURE);
  const served = await readServedProcurementDocuments({ fetchImpl, sha256: pinnedSha256 });
  if (served.unavailableReason) {
    return { subjectDigests: null, generatedAt: null, unavailableReason: served.unavailableReason };
  }
  return { ...packetSiteDigestsFromManifest(served.manifest), release: served.release };
}

function stableStringify(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function writeOrCheck(filePath, payload, check) {
  const rendered = stableStringify(payload);
  if (check) {
    let existing = null;
    try {
      existing = await readFile(filePath, "utf8");
    } catch {
      existing = null;
    }
    assert.equal(
      existing,
      rendered,
      `${path.relative(ROOT, filePath)} is stale; rebuild with node tools/build_batch_precompute_snapshots.mjs`,
    );
    return { path: filePath, status: "ok" };
  }
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, rendered);
  return { path: filePath, status: "wrote", bytes: Buffer.byteLength(rendered) };
}

export const MONEY_OPEN_SOLICITATIONS_MAX_AGE_HOURS = 36;

/** The committed public file is rebuilt daily. Older than 36 hours, the check fails. */
export function assertMoneyOpenSolicitationsFresh(payload, now = new Date()) {
  const generatedMs = Date.parse(payload?.generated_at);
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(generatedMs) || !Number.isFinite(nowMs)) {
    throw new Error("money open solicitations: generated_at is missing");
  }
  const ageHours = (nowMs - generatedMs) / 3_600_000;
  if (ageHours > MONEY_OPEN_SOLICITATIONS_MAX_AGE_HOURS) {
    throw new Error(`money open solicitations: generated_at is ${ageHours.toFixed(1)} hours old; maximum is 36`);
  }
}

function wants(args, key) {
  const only =
    args.dataOnly || args.landOnly || args.moneyOnly || args.staffingOnly || args.moneyOpenSolicitationsOnly;
  if (!only) return true;
  // The daily money run is --money-only. The full open list has to ride that run;
  // a separate flag was skipped for days while the 40-row strip was rewritten.
  if (key === "money_open_solicitations") return args.moneyOpenSolicitationsOnly || args.moneyOnly;
  if (key === "data") return args.dataOnly;
  if (key === "land") return args.landOnly;
  if (key === "money") return args.moneyOnly;
  if (key === "staffing") return args.staffingOnly;
  return false;
}

export async function buildAll({
  fetchImpl = fetch,
  now = new Date(),
  fixture = false,
  dataOnly = false,
  landOnly = false,
  moneyOnly = false,
  staffingOnly = false,
  moneyOpenSolicitationsOnly = false,
  log = null,
  createGeocoder = createCommittedAddressGeocoder,
  procurementDocumentsPath = null,
  procurementDocumentsSha256 = null,
} = {}) {
  const args = { dataOnly, landOnly, moneyOnly, staffingOnly, moneyOpenSolicitationsOnly };
  const results = {};
  if (wants(args, "data")) {
    let raw;
    if (fixture) {
      raw = await loadFixture("data_page_charts_raw.json");
    } else {
      raw = await fetchDataPageCharts(fetchImpl, now);
    }
    results.data_page = buildDataPageSnapshot(raw, { now });
  }
  if (wants(args, "land")) {
    let projects;
    let outcomesByProject;
    if (fixture) {
      projects = await loadFixture("land_default_projects.json");
      outcomesByProject = Object.fromEntries(projects.map((project, index) => [
        project.project_id,
        {
          project_id: project.project_id,
          public_status: project.public_status,
          portal_url: `https://zap.planning.nyc.gov/projects/${project.project_id}`,
          join: index === 0
            ? { matched: true, method: "exact_project_id" }
            : { matched: false, reason: "No published outcome joined." },
          filled: index === 0,
          approved_actions: index === 0 ? [{ status: "Approved", action: "ZM" }] : [],
          dispositions: [],
          documents: index === 0
            ? [{ name: "Decision", url: "https://example.invalid/decision.pdf" }]
            : [],
          n_documents: index === 0 ? 1 : 0,
          spine: { events: [] },
        },
      ]));
    } else {
      projects = await fetchLandDefaultProjects(fetchImpl);
      outcomesByProject = await fetchLandOutcomeSnapshots(projects, fetchImpl);
    }
    results.land_default = buildLandDefaultSnapshot(projects, { now, outcomesByProject });
    results.land_outcomes_seed = buildLandOutcomesSeed(outcomesByProject, {
      now,
      projectIds: (projects || []).map((row) => row?.project_id).filter(Boolean),
    });
  }
  if (wants(args, "money")) {
    let openRows;
    let agencyRows;
    if (fixture) {
      openRows = await loadFixture("money_default_open_raw.json");
      agencyRows = await loadFixture("money_procurement_agencies_raw.json");
    } else {
      [openRows, agencyRows] = await Promise.all([
        fetchMoneyDefaultOpen(fetchImpl, now),
        fetchMoneyAgencies(fetchImpl, { now }),
      ]);
    }
    results.money_default_open = buildMoneyDefaultOpenSnapshot(openRows, { now });
    results.money_agencies = buildMoneyAgenciesSnapshot(agencyRows, {
      now,
      acquisition: agencyRows?.acquisition,
    });
  }
  if (wants(args, "money_open_solicitations")) {
    try {
    const population = fixture
      ? {
        rows: await loadFixture("money_open_solicitations_raw.json"),
        sourceCount: Number((await loadFixture("money_open_solicitations_count.json"))[0].n),
      }
      : await fetchMoneyOpenSolicitations(fetchImpl, now);
    let commodity;
    if (fixture) {
      commodity = {
        rfxRows: await loadFixture("open_notice_commodity_rfx.json"),
        observedAt: now.toISOString(),
      };
    } else {
      // PASSPort refuses the hosted runners; a refused read joins against the committed slice.
      commodity = await readOpenNoticeCommodity({
        fetchImpl,
        now,
        loadSlice: async () => JSON.parse(await readFile(RFX_COMMODITY_SLICE_OUT, "utf8")),
      });
      if (commodity.slice) results.passport_rfx_commodity_slice = commodity.slice;
    }
    let workSite;
    const observedAt = now.toISOString();
    let textRows = null;
    let textFailure = null;
    try {
      textRows = fixture
        ? await loadFixture("open_notice_text.json")
        : await fetchMoneyOpenSolicitationText(fetchImpl, now);
    } catch (error) {
      textFailure = sanitizePublicFailure(error);
    }
    if (textFailure) {
      workSite = openNoticeWorkSiteInput({ textFailure, observedAt });
    } else {
      try {
        const geographyDirs = resolveOfflineGeographyDirs({ root: ROOT });
        const geocode = createGeocoder({
          root: ROOT,
          ...geographyDirs,
          useFixtureFallback: Boolean(fixture),
        });
        const layerData = loadFullBoundaryLayers();
        workSite = openNoticeWorkSiteInput({
          textRows,
          observedAt,
          geocode,
          layerData,
          resolverSources: workSiteResolverSources({ geocode, layerData }),
        });
      } catch (error) {
        const geoFailure = sanitizePublicFailure(error);
        const emit = log || ((line) => console.error(line));
        emit(`[batch-precompute] open-notice work-site resolver unavailable reason=${geoFailure}`);
        workSite = openNoticeWorkSiteInput({
          textRows,
          observedAt,
          geoFailure,
        });
      }
    }
    const packetSites = await resolvePacketSiteDigests({
      fixture,
      procurementDocumentsPath,
      pinnedSha256: procurementDocumentsSha256,
      fetchImpl,
    });
    results.money_open_solicitations = buildMoneyOpenSolicitationsSnapshot(
      { ...population, commodity, workSite, packetSites },
      { now },
    );
    } catch (error) {
      if (!(args.moneyOnly && !args.moneyOpenSolicitationsOnly)) throw error;
      const emit = log || ((line) => console.error(line));
      emit(`[batch-precompute] open solicitations kept previous file: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (wants(args, "staffing")) {
    let hires;
    if (fixture) {
      hires = await loadFixture("staffing_default_hires_raw.json");
    } else {
      hires = await fetchStaffingHires(fetchImpl);
    }
    results.staffing_hires = buildStaffingHiresSnapshot(hires, { now });
  }
  return results;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const now = new Date();
  const built = await buildAll({
    now,
    fixture: args.fixture,
    dataOnly: args.dataOnly,
    landOnly: args.landOnly,
    moneyOnly: args.moneyOnly,
    staffingOnly: args.staffingOnly,
    moneyOpenSolicitationsOnly: args.moneyOpenSolicitationsOnly,
    procurementDocumentsPath: args.procurementDocumentsPath,
    procurementDocumentsSha256: args.procurementDocumentsSha256,
  });
  if (args.check && wants(args, "money_open_solicitations")) {
    let existing = null;
    try {
      existing = JSON.parse(await readFile(MONEY_OPEN_SOLICITATIONS_OUT, "utf8"));
    } catch {
      existing = null;
    }
    assertMoneyOpenSolicitationsFresh(existing, now);
  }
  const out = [];
  if (built.data_page) {
    out.push(await writeOrCheck(DATA_PAGE_OUT, built.data_page, args.check));
  }
  if (built.land_default) {
    out.push(await writeOrCheck(LAND_OUT, built.land_default, args.check));
  }
  if (built.land_outcomes_seed) {
    out.push(await writeOrCheck(LAND_OUTCOMES_SEED_OUT, built.land_outcomes_seed, args.check));
  }
  if (built.money_default_open) {
    out.push(await writeOrCheck(MONEY_OPEN_OUT, built.money_default_open, args.check));
  }
  if (built.money_open_solicitations) {
    out.push(await writeOrCheck(MONEY_OPEN_SOLICITATIONS_OUT, built.money_open_solicitations, args.check));
  }
  if (built.passport_rfx_commodity_slice && !args.check) {
    const rendered = renderPassportRfxCommoditySlice(built.passport_rfx_commodity_slice);
    await mkdir(path.dirname(RFX_COMMODITY_SLICE_OUT), { recursive: true });
    await writeFile(RFX_COMMODITY_SLICE_OUT, rendered);
    out.push({ path: RFX_COMMODITY_SLICE_OUT, status: "wrote", bytes: Buffer.byteLength(rendered) });
  }
  if (built.money_agencies) {
    out.push(await writeOrCheck(MONEY_AGENCIES_OUT, built.money_agencies, args.check));
  }
  if (built.staffing_hires) {
    out.push(await writeOrCheck(STAFFING_HIRES_OUT, built.staffing_hires, args.check));
  }
  for (const row of out) {
    console.log(
      args.check
        ? `ok ${path.relative(ROOT, row.path)}`
        : `wrote ${path.relative(ROOT, row.path)} (${row.bytes} bytes)`,
    );
  }
}

// Text failure withholds both work-site placement and participation. A geocoder
// failure still keeps the notice text, and placement says why it could not run.
export function openNoticeWorkSiteInput({
  textRows = null,
  textFailure = null,
  geocode = null,
  layerData = null,
  geoFailure = null,
  observedAt = null,
  resolverSources = null,
} = {}) {
  if (textFailure) return { textUnavailable: textFailure, observedAt };
  if (geoFailure) {
    return {
      textRows,
      observedAt,
      geocode: () => ({ status: "unknown", reason: geoFailure }),
      layerData: [],
      geocodeUnavailableReason: geoFailure,
      resolverSources: { state: "unavailable", reason: geoFailure },
    };
  }
  return { textRows, observedAt, geocode, layerData, resolverSources };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
