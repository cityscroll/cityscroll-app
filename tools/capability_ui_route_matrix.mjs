/**
 * The Tier 1 route matrix for Capability-Driven UI views: every public route
 * the capability documents own, rendered in process through the real edge
 * worker, with no browser and no network.
 *
 * Each route is fetched from `site/pages_edge.mjs` over an asset binding that
 * reads the committed `site/` tree. The three reads that go to the Worker API
 * in production (registered contracts, vendor contracts and the vendor
 * directory, and one notice row) are answered from recorded replays; any other
 * outbound request fails the run. Unknown static paths answer with a sentinel
 * standing in for the static host's application-shell fallback, so a route that
 * silently falls through to it is caught.
 *
 * For every capability route the matrix proves, on the edge's own HTML and XML:
 * the payload budget and leak classes of `auditCapabilityHtml`, and 1:1 parity
 * between the capability payload (what the MCP tool returns for the same input),
 * the semantic XML view, and the SSR HTML. Retired fallbacks must answer with a
 * redirect or a plain not-found page, never the application shell.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";


const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SITE = resolve(ROOT, "site");
const FIXTURES = resolve(ROOT, "test/fixtures");
const ORIGIN = "https://cityscroll.org";
const READS = "https://reads.tier1.test";

/** What a static host answers for a path it has no file for. */
export const APPLICATION_SHELL_SENTINEL = "<!-- tier1: static host application-shell fallback -->";

/** The Browse directory budget the card sets, tighter than the shared 35 KB. */
export const BROWSE_DIRECTORY_MAX_BYTES = 20 * 1024;

/**
 * Routes in the retired families that deliberately keep their earlier document,
 * because content they carry has no capability to project from. Reported on
 * every run so the exception is never silent.
 */
export const RETAINED_LEGACY_ROUTES = Object.freeze([
  Object.freeze({
    route: "/now/",
    reason: "property sale and auction events, the month calendar view and place-scoped filtering have no capability to project from; the page keeps its built document",
  }),
  Object.freeze({
    route: "/vendors/<name>/?tab=",
    reason: "the forecast and deep tabs of the interactive vendor profile have no capability to project from; only ?tab= keeps it, the vendor document is a capability page",
  }),
]);

/** Paths inside the retired families that no handler answers. */
export const RETIRED_FALLBACK_PROBES = Object.freeze([
  "/browse/index.html",
  "/browse/contracts/index.html",
  "/browse/meetings/index.html",
  "/browse/property/index.html",
  "/browse/rules/index.html",
  "/browse/exams/index.html",
  "/browse/contracts/archive/",
  "/notices/",
  "/notices/20261014020/attachments/",
  "/procurements/",
  "/procurements/a/b/",
  "/vendors/a/b/",
]);

function readJsonFile(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function assetBinding({ propertyFixtures = {} } = {}) {
  const cache = new Map();
  return {
    async fetch(request) {
      let pathname;
      try { pathname = decodeURIComponent(new URL(request.url).pathname); } catch { pathname = ""; }
      const name = pathname.match(/^\/data\/([a-z_]+)\.json$/)?.[1];
      if (name && Object.hasOwn(propertyFixtures, name)) return Response.json(propertyFixtures[name]);
      const file = resolve(SITE, `.${pathname}`);
      if (file.startsWith(`${SITE}${sep}`) && existsSync(file) && statSync(file).isFile()) {
        if (!cache.has(file)) cache.set(file, readFileSync(file));
        return new Response(cache.get(file), { status: 200 });
      }
      if (pathname.startsWith("/data/")) return new Response("missing", { status: 404 });
      return new Response(`<!doctype html><title>CityScroll</title>${APPLICATION_SHELL_SENTINEL}`, { status: 200, headers: { "Content-Type": "text/html" } });
    },
  };
}

/** The evaluation instant every route shares: the committed open snapshot's own day. */
export function pinnedEvaluationInstant() {
  const open = readJsonFile(resolve(SITE, "data/money_default_open.json"));
  const instant = new Date(open.open_as_of || open.generated_at);
  if (Number.isNaN(instant.valueOf())) throw new Error("money_default_open.json carries no evaluation day");
  return instant;
}

/** Recorded replays of the three Worker API reads; anything else is refused. */
async function replayedReads(handleContractsBrowse) {
  const projection = readJsonFile(resolve(FIXTURES, "capability_ui_tier1/registered_contracts_projection.json"));
  const vendorContracts = readJsonFile(resolve(FIXTURES, "vendor_document/abm_contracts_browse.json"));
  const vendorDirectory = {
    agencies: readJsonFile(resolve(FIXTURES, "vendor_directory/agencies.json")),
    registered: readJsonFile(resolve(FIXTURES, "vendor_directory/registered.json")),
    vendors: readJsonFile(resolve(FIXTURES, "vendor_directory/vendors.json")),
  };
  const open = readJsonFile(resolve(SITE, "data/money_default_open.json"));
  const refused = [];
  const fetchImpl = async (input) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.origin === READS && url.pathname === "/contracts") {
      if (url.searchParams.get("population") === "registered") {
        return handleContractsBrowse(new Request(url), { ANALYTICAL_PROJECTION: projection });
      }
      if (url.searchParams.has("vendor")) return Response.json(vendorContracts);
    }
    if (url.origin === READS && url.pathname.endsWith("/contracts/analysis")) return Response.json(vendorDirectory.registered);
    if (url.origin === READS && url.pathname === "/people-organizations") {
      if (url.searchParams.get("kind") === "agency") return Response.json(vendorDirectory.agencies);
      if (url.searchParams.get("kind") === "vendor") return Response.json(vendorDirectory.vendors);
    }
    if (url.origin === READS && url.pathname === "/notice") {
      const row = open.notices.find((notice) => notice.request_id === url.searchParams.get("id")) || null;
      return Response.json({ row });
    }
    refused.push(url.href);
    throw new Error(`Tier 1 refuses network read ${url.href}`);
  };
  return { fetchImpl, refused, open };
}

async function withPinnedRuntime(instant, fetchImpl, run) {
  const RealDate = globalThis.Date;
  const realFetch = globalThis.fetch;
  // determinism-lint: allow clock the matrix pins the edge's evaluation instant to the committed snapshot day so every run reads the same day.
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [instant.valueOf()])); }
    static now() { return instant.valueOf(); }
  };
  globalThis.fetch = fetchImpl;
  try {
    return await run();
  } finally {
    globalThis.Date = RealDate;
    globalThis.fetch = realFetch;
  }
}

function isApplicationShell(body) {
  return body.includes(APPLICATION_SHELL_SENTINEL) || /id="tab-money"|data-primary-context="home"/.test(body);
}

/**
 * Run the whole matrix. Returns `{ ok, elapsed_ms, routes, retained }`; each
 * route entry lists its own failures.
 */
export async function verifyAllCapabilityRoutes(checks = null) {
  const started = performance.now();
  // The verifier passes its own checks in; it is the entry module, so importing it back would wait on itself.
  const { assertCapabilityParity, auditCapabilityHtml, DEFAULT_MAX_HTML_BYTES, RECORD_CARD_LIST_MAX_HTML_BYTES = DEFAULT_MAX_HTML_BYTES } = checks || await import("./verify_capability_ui_tier1.mjs");
  const [{ default: edge }, { handleContractsBrowse }, pages] = await Promise.all([
    import("../site/pages_edge.mjs"),
    import("../worker/src/contracts.mjs"),
    Promise.all([
      import("../site/browse_capability_page.mjs"),
      import("../site/contracts_capability_page.mjs"),
      import("../site/meetings_capability_page.mjs"),
      import("../site/rules_capability_page.mjs"),
      import("../site/exams_capability_page.mjs"),
      import("../site/people_capability_page.mjs"),
      import("../site/land_capability_page.mjs"),
      import("../site/vendor_capability_page.mjs"),
      import("../site/vendor_document.mjs"),
      import("../site/shared_meeting_edge_load.mjs"),
      import("../site/property_capability_page.mjs"),
    ]),
  ]);
  const [browse, contracts, meetings, rules, exams, people, land, vendorPage, vendorDocument, meetingLoad, property] = pages;
  const instant = pinnedEvaluationInstant();
  const { fetchImpl, refused, open } = await replayedReads(handleContractsBrowse);
  const ASSETS = assetBinding();
  const env = {
    ASSETS,
    CONTRACTS_READ_MODEL: `${READS}/contracts`,
    PEOPLE_ORGANIZATIONS_READ_MODEL: `${READS}/people-organizations`,
    NOTICE_READ_MODEL: `${READS}/notice`,
  };
  const readAsset = (path) => ASSETS.fetch(new Request(`${ORIGIN}${path}`));
  const meetingsModel = async () => {
    let model = await meetingLoad.loadSharedMeetingReadModelFromAssets((bindingEnv, request, path) => bindingEnv.ASSETS.fetch(new Request(`${ORIGIN}${path}`)), env, new Request(`${ORIGIN}/`));
    const bsa = await readAsset("/data/bsa_calendar.json");
    if (bsa.ok) model = meetings.withBsaSessions(model, await bsa.json());
    return model;
  };
  const shardRows = readJsonFile(resolve(SITE, "data/shared_procurement_read_model/shard-000.json")).rows || [];
  const procurementId = shardRows.find((row) => row?.procurement_id)?.procurement_id;
  const noticeId = open.notices.find((notice) => notice?.request_id)?.request_id;

  // The capability payload each route projects, read directly for the same input.
  const contractsPayload = async (search) => {
    const state = contracts.parseContractsQuery(search);
    return (await contracts.loadContractsPage(state, { env, readAsset, clock: new Date(), fetchImpl })).result;
  };
  const propertyAssets = assetBinding({
    propertyFixtures: readJsonFile(resolve(FIXTURES, "capability_ui_tier1/property_read_assets.json")),
  });
  const propertyEnv = { ...env, ASSETS: propertyAssets };
  const propertyPayload = async (search) => (await property.loadPropertyPage(property.parsePropertyQuery(new URLSearchParams(search)), {
    readAsset: (path) => propertyAssets.fetch(new Request(`${ORIGIN}${path}`)),
  })).result;
  const matrix = [
    {
      route: "/browse/",
      capability: "search.federated@1",
      maxBytes: BROWSE_DIRECTORY_MAX_BYTES,
      payload: () => browse.loadBrowseDirectory({ env, readAsset, clock: new Date(), loadMeetingsModel: meetingsModel }),
    },
    { route: "/browse/contracts/", capability: "contracts.browse@1", maxBytes: RECORD_CARD_LIST_MAX_HTML_BYTES, payload: () => contractsPayload("") },
    { route: "/browse/contracts/?mode=award", capability: "contracts.browse@1", maxBytes: RECORD_CARD_LIST_MAX_HTML_BYTES, payload: () => contractsPayload("mode=award") },
    {
      route: "/browse/meetings/",
      capability: "meetings.browse@1",
      maxBytes: RECORD_CARD_LIST_MAX_HTML_BYTES,
      payload: async () => {
        const model = await meetingsModel();
        const today = meetings.meetingsCurrentNycDay(new Date());
        return meetings.meetingsViewPayload(meetings.buildMeetingsResult(model, meetings.parseMeetingsQuery(""), { today }).result);
      },
    },
    {
      route: "/browse/meetings/?when=past",
      capability: "meetings.browse@1",
      maxBytes: RECORD_CARD_LIST_MAX_HTML_BYTES,
      payload: async () => {
        const model = await meetingsModel();
        const today = meetings.meetingsCurrentNycDay(new Date());
        return meetings.meetingsViewPayload(meetings.buildMeetingsResult(model, meetings.parseMeetingsQuery("when=past"), { today }).result);
      },
    },
    { route: "/browse/property/", capability: "property.browse@1", env: propertyEnv, payload: () => propertyPayload("") },
    {
      route: "/browse/property/?borough=Manhattan&q=South+Street&process=cofo",
      capability: "property.browse@1",
      env: propertyEnv,
      payload: () => propertyPayload("borough=Manhattan&q=South+Street&process=cofo"),
    },
    { route: "/browse/rules/", capability: "rules.browse@1", maxBytes: RECORD_CARD_LIST_MAX_HTML_BYTES, payload: async () => (await rules.loadRulesPage(rules.parseRulesQuery(""), { readAsset })).result },
    { route: "/browse/rules/?stage=adoption", capability: "rules.browse@1", maxBytes: RECORD_CARD_LIST_MAX_HTML_BYTES, payload: async () => (await rules.loadRulesPage(rules.parseRulesQuery("stage=adoption"), { readAsset })).result },
    { route: "/browse/exams/", capability: "exams.browse@1", maxBytes: RECORD_CARD_LIST_MAX_HTML_BYTES, payload: async () => (await exams.loadExamsPage(exams.parseExamsQuery(""), { readAsset, clock: new Date() })).result },
    {
      route: "/vendors/",
      capability: "organizations.browse@1",
      payload: async () => vendorPage.vendorDirectoryXmlPayload(vendorPage.buildVendorDirectoryView({}, await vendorPage.readVendorDirectory(env, {}))),
    },
    {
      route: "/vendors/ABM%20INDUSTRY%20GROUPS/",
      capability: "contracts.browse@1",
      payload: async () => vendorPage.vendorPageXmlPayload(vendorDocument.buildVendorDocumentView("ABM INDUSTRY GROUPS", await vendorDocument.readVendorContracts(env, "ABM INDUSTRY GROUPS"))),
    },
    ...(noticeId ? [{ route: `/notices/${noticeId}`, capability: null }] : []),
    ...(procurementId ? [{ route: `/procurements/${encodeURIComponent(procurementId)}`, capability: null }] : []),
  ];

  const routes = await withPinnedRuntime(instant, fetchImpl, async () => {
    const out = [];
    for (const entry of matrix) {
      const failures = [];
      const routeEnv = entry.env || env;
      const response = await edge.fetch(new Request(`${ORIGIN}${entry.route}`), routeEnv);
      const html = await response.text();
      if (response.status !== 200) failures.push(`[${entry.route}] HTTP ${response.status}`);
      if (isApplicationShell(html)) failures.push(`[${entry.route}] served the application shell`);
      const maxBytes = entry.maxBytes || DEFAULT_MAX_HTML_BYTES;
      const audit = auditCapabilityHtml(html, {
        route: entry.route,
        maxBytes,
        requireShellMarker: Boolean(entry.capability),
      });
      failures.push(...audit.failures);
      if (entry.capability) {
        if (!html.includes(`data-capability-ref="${entry.capability}"`)) failures.push(`[${entry.route}] missing data-capability-ref="${entry.capability}"`);
        const xmlRequest = new Request(`${ORIGIN}${entry.route}`, { headers: { Accept: "application/xml" } });
        const xmlResponse = await edge.fetch(xmlRequest, routeEnv);
        const xml = await xmlResponse.text();
        if (!/application\/xml/.test(xmlResponse.headers.get("content-type") || "")) failures.push(`[${entry.route}] XML view is not served as XML`);
        if (!xml.includes(`capability="${entry.capability}"`)) failures.push(`[${entry.route}] XML view names another capability`);
        const payload = await entry.payload();
        failures.push(...assertCapabilityParity({ route: entry.route, capabilityRef: entry.capability, capabilityPayload: payload, html, xml }).failures);
        if (entry.route === "/browse/") failures.push(...(await directoryCountParity(payload, html, xml, entry.route)));
      }
      out.push({ route: entry.route, capability: entry.capability, status: response.status, bytes: Buffer.byteLength(html), max_bytes: maxBytes, ok: failures.length === 0, failures });
    }
    for (const probe of RETIRED_FALLBACK_PROBES) {
      const failures = [];
      const response = await edge.fetch(new Request(`${ORIGIN}${probe}`), env);
      const body = await response.text();
      const location = response.headers.get("location") || "";
      if (![301, 302, 308, 404].includes(response.status)) failures.push(`[${probe}] answered ${response.status}; a retired fallback must redirect or be not found`);
      if (isApplicationShell(body)) failures.push(`[${probe}] fell through to the application shell`);
      if (location && /index\.html?$/i.test(new URL(location, ORIGIN).pathname)) failures.push(`[${probe}] redirects to another file address`);
      out.push({ route: probe, capability: null, status: response.status, bytes: Buffer.byteLength(body), ok: failures.length === 0, failures });
    }
    return out;
  });

  if (refused.length) routes.push({ route: "(network)", capability: null, status: 0, bytes: 0, ok: false, failures: refused.map((href) => `refused network read ${href}`) });

  /**
   * The directory's count for each family equals the count its own collection
   * route reports for the default view, and appears in both the HTML and the XML.
   */
  async function directoryCountParity(directory, html, xml, route) {
    const failures = [];
    const totals = {
      "contracts.browse@1": (await contractsPayload("")).total_matches,
      "organizations.browse@1": (await people.loadPeoplePage(people.parsePeopleQuery(""), { readAsset })).result.total_matches,
      "land.projects.browse@1": (await land.loadLandPage(land.parseLandQuery(""), { readAsset })).result.total_matches,
      "rules.browse@1": (await rules.loadRulesPage(rules.parseRulesQuery(""), { readAsset })).result.total_matches,
      "exams.browse@1": (await exams.loadExamsPage(exams.parseExamsQuery(""), { readAsset, clock: new Date() })).result.total_matches,
      "meetings.browse@1": meetings.buildMeetingsResult(await meetingsModel(), meetings.parseMeetingsQuery("")).result.total_matches,
    };
    for (const item of directory.items.filter((entry) => entry.capability)) {
      if (item.total_count !== totals[item.capability]) failures.push(`[${route}] ${item.id} count ${item.total_count} differs from ${item.capability} total ${totals[item.capability]}`);
      if (!Number.isInteger(item.total_count)) continue;
      if (!html.includes(item.total_count.toLocaleString("en-US"))) failures.push(`[${route}] HTML missing ${item.id} count ${item.total_count}`);
      if (!xml.includes(`<total_count type="number">${item.total_count}</total_count>`)) failures.push(`[${route}] XML missing ${item.id} count ${item.total_count}`);
    }
    return failures;
  }

  return {
    ok: routes.every((route) => route.ok),
    elapsed_ms: Math.round(performance.now() - started),
    evaluated_at: instant.toISOString(),
    routes,
    retained: RETAINED_LEGACY_ROUTES,
  };
}
