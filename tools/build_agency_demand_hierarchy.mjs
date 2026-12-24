#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildAgencyDemandHierarchy, serializeAgencyDemandHierarchy } from "../site/agency_demand_hierarchy.mjs";
import { loadSmallPurchasesSummary } from "./lib/checkbook_award_methods.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEMAND_HIERARCHY_PATH = "site/data/agency_demand_hierarchy.json";
export const CROSSWALK_PATH = "worker/src/data/agency_crosswalk.json";
const OPEN_PATH = "site/data/money_open_solicitations.json";
const PLAN_PATH = "site/data/procurement_plan_index.json";
const HISTORY_PATH = "site/data/agency_procurement_history_by_agency.json";
const PAY_PATH = "site/data/analytics_first_payment_timing.json";
const PASSPORT_PATH = "site/data/passport_open_rfx.json";
const AWARDS_PATH = "site/data/ocp_awards_warehouse_lookup.json";
const FIXTURE_DIR = "test/fixtures/agency_demand_hierarchy";
const PAY_FIXTURE = `${FIXTURE_DIR}/analytics_first_payment_timing.json`;
const PASSPORT_FIXTURE = `${FIXTURE_DIR}/passport_open_rfx.json`;

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

function firstExisting(root, candidates) {
  for (const relative of candidates) {
    const path = join(root, relative);
    if (existsSync(path)) return { path, relative };
  }
  return null;
}

export function loadDemandHierarchyInputs(root = ROOT, options = {}) {
  const open = readJson(join(root, options.openPath || OPEN_PATH));
  const planIndex = readJson(join(root, options.planPath || PLAN_PATH));
  const agencyHistory = readJson(join(root, options.historyPath || HISTORY_PATH));
  const crosswalkDoc = readJson(join(root, options.crosswalkPath || CROSSWALK_PATH));
  const crosswalk = crosswalkDoc.entries || crosswalkDoc;

  const paySource = options.firstPaymentPath
    ? { path: resolve(root, options.firstPaymentPath), relative: options.firstPaymentPath }
    : firstExisting(root, [PAY_PATH, PAY_FIXTURE]);
  const firstPaymentTiming = paySource ? readJson(paySource.path) : null;

  const passportSource = options.passportOpenPath
    ? { path: resolve(root, options.passportOpenPath), relative: options.passportOpenPath }
    : firstExisting(root, [PASSPORT_PATH, PASSPORT_FIXTURE]);
  const passportDiscovery = passportSource ? readJson(passportSource.path) : null;

  const awardsSource = options.awardsPath
    ? { path: resolve(root, options.awardsPath), relative: options.awardsPath }
    : firstExisting(root, [AWARDS_PATH]);
  const awardNotices = awardsSource ? readJson(awardsSource.path) : null;

  const smallPurchases = loadSmallPurchasesSummary(root, {
    manifestOverride: options.contractsPath || null,
    history: agencyHistory,
    planIndex,
    crosswalk,
  });

  return {
    openSolicitations: open,
    passportDiscovery,
    planIndex,
    agencyHistory,
    firstPaymentTiming,
    awardNotices,
    smallPurchases,
    crosswalk,
    inputPaths: {
      open: options.openPath || OPEN_PATH,
      planned: options.planPath || PLAN_PATH,
      history: options.historyPath || HISTORY_PATH,
      pay: paySource?.relative || null,
      passport: passportSource?.relative || null,
      awards: awardsSource?.relative || null,
      crosswalk: options.crosswalkPath || CROSSWALK_PATH,
    },
  };
}

export function buildFromRoot(root = ROOT, options = {}) {
  const inputs = loadDemandHierarchyInputs(root, options);
  return buildAgencyDemandHierarchy({
    ...inputs,
    generatedAt: options.generatedAt || null,
  });
}

export async function fetchPassportDiscovery({
  baseUrl = "https://api.cityscroll.org/passport-discovery",
  limit = 50,
  fetchImpl = fetch,
} = {}) {
  const requests = [];
  let cursor = null;
  let first = null;
  for (let page = 0; page < 100; page += 1) {
    const url = new URL(baseUrl);
    url.searchParams.set("limit", String(limit));
    if (cursor) url.searchParams.set("cursor", cursor);
    const response = await fetchImpl(url);
    if (!response.ok) throw new Error(`passport-discovery HTTP ${response.status}`);
    const body = await response.json();
    if (body?.schema !== "cityscroll.passport_discovery.v1") {
      throw new Error("passport-discovery returned an unexpected schema");
    }
    if (!first) first = body;
    requests.push(...(Array.isArray(body.requests) ? body.requests : []));
    cursor = body.page?.next_cursor || null;
    if (!cursor) break;
  }
  return { ...first, requests };
}

export async function main(argv = process.argv.slice(2)) {
  const args = { check: false, root: ROOT, out: null, firstPaymentPath: null, passportOpenPath: null, awardsPath: null, fetchPassport: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") args.check = true;
    else if (arg === "--root") args.root = resolve(argv[++i]);
    else if (arg === "--out") args.out = resolve(argv[++i]);
    else if (arg === "--first-payment") args.firstPaymentPath = argv[++i];
    else if (arg === "--passport-open") args.passportOpenPath = argv[++i];
    else if (arg === "--awards") args.awardsPath = argv[++i];
    else if (arg === "--fetch-passport") args.fetchPassport = true;
    else {
      console.error("usage: build_agency_demand_hierarchy.mjs [--check] [--root dir] [--out file] [--first-payment file] [--passport-open file] [--awards file] [--fetch-passport]");
      return 2;
    }
  }
  const options = {};
  if (args.firstPaymentPath) options.firstPaymentPath = args.firstPaymentPath;
  if (args.passportOpenPath) options.passportOpenPath = args.passportOpenPath;
  if (args.awardsPath) options.awardsPath = args.awardsPath;
  if (args.fetchPassport) {
    options.passportDiscovery = await fetchPassportDiscovery();
  }
  const out = args.out || join(args.root, DEMAND_HIERARCHY_PATH);
  const inputs = loadDemandHierarchyInputs(args.root, options);
  const built = buildAgencyDemandHierarchy({
    ...inputs,
    passportDiscovery: options.passportDiscovery || inputs.passportDiscovery,
  });
  const rendered = serializeAgencyDemandHierarchy(built);
  if (args.check) {
    const current = existsSync(out) ? readFileSync(out, "utf8") : null;
    if (current !== rendered) {
      console.error(`agency demand hierarchy drift: ${out}`);
      return 1;
    }
    console.log(`agency demand hierarchy current: agencies=${built.totals.agencies} bytes=${Buffer.byteLength(rendered, "utf8")}`);
    return 0;
  }
  writeFileSync(out, rendered);
  console.log(`wrote ${out} agencies=${built.totals.agencies} bytes=${Buffer.byteLength(rendered, "utf8")}`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  process.exitCode = await main();
}
