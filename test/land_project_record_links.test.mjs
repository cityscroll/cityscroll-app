// Land-use application links open the project's own record page (/projects/<id>/),
// the two retired hash addresses forward there, and the page reads in the agreed order.
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { forwardLegacyFragment, landProjectForward } from "../site/legacy_hash_forward.mjs";
import { landProjectPath, legacyLandProjectHashId } from "../site/land_project_route.mjs";
import { buildLandProjectDocumentView, renderLandProjectDocument } from "../site/land_project_document.mjs";
import { buildNowSurface } from "../site/now_surface.mjs";
import { migrateLegacyUrl } from "../site/route_migration.mjs";
import edgeWorker from "../site/pages_edge.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SITE = resolve(ROOT, "site");
const readJson = (rel) => JSON.parse(readFileSync(resolve(SITE, rel), "utf8"));
// Pinned clock for every date-dependent read in this file.
const TODAY = "2026-12-26";

function siteAssets() {
  return {
    async fetch(request) {
      const pathname = decodeURIComponent(new URL(request.url).pathname);
      const file = resolve(SITE, `.${pathname}`);
      if (file.startsWith(`${SITE}${sep}`) && existsSync(file) && statSync(file).isFile()) {
        return new Response(readFileSync(file), { status: 200 });
      }
      return new Response("missing", { status: 404 });
    },
  };
}

const builtProjectIds = () => [...new Set((readJson("data/land_default_ulurp.json").projects || [])
  .map((row) => String(row.project_id || "")).filter(Boolean))].sort();

function fakeLocation(pathname, hash, search = "") {
  const replaced = [];
  return { pathname, search, hash, href: `https://cityscroll.org${pathname}${search}${hash}`, replace: (url) => replaced.push(url), replaced };
}

test("both retired hash addresses reach /projects/<id>/ for every id in the built data", async () => {
  const ids = builtProjectIds();
  assert.ok(ids.length >= 20, "built land data carries projects");
  for (const id of ids) {
    const expected = `/projects/${id}/`;
    assert.equal(landProjectPath(id), expected);
    assert.equal(legacyLandProjectHashId(`#land/${id}`), id);
    assert.equal(migrateLegacyUrl(`/#land/${id}`).target, expected, `/#land/${id}`);
    for (const [pathname, search] of [["/", ""], ["/browse/zoning/", ""], ["/browse/zoning/", "?status=all&stage=any"]]) {
      const plan = landProjectForward(fakeLocation(pathname, `#land/${id}`, search));
      assert.equal(plan?.record, expected, `${pathname}${search}#land/${id}`);
      const browser = fakeLocation(pathname, `#land/${id}`, search);
      assert.equal(forwardLegacyFragment(browser), true);
      assert.deepEqual(browser.replaced, [`${expected}?via=land-hash`]);
      // The project route serves the record at its clean address.
      const hop = await edgeWorker.fetch(new Request(`https://cityscroll.org${browser.replaced[0]}`), { ASSETS: siteAssets() });
      assert.equal(hop.status, 302);
      assert.equal(new URL(hop.headers.get("location")).pathname, expected);
      assert.equal(new URL(hop.headers.get("location")).search, "");
    }
    const head = await edgeWorker.fetch(new Request(`https://cityscroll.org${expected}`, { method: "HEAD" }), { ASSETS: siteAssets() });
    assert.equal(head.status, 200, `project page serves ${id}`);
  }
});

test("the connected-history journey's Land list address forwards to the record page", async () => {
  const { CONNECTED_HISTORY_JOURNEYS } = await import("../site/connected_history_journeys.mjs").catch(() => ({}));
  const source = readFileSync(resolve(SITE, "connected_history_journeys.mjs"), "utf8");
  const hrefs = [...source.matchAll(/"(\/browse\/zoning\/[^"]*#land\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(hrefs.length >= 1 || CONNECTED_HISTORY_JOURNEYS);
  for (const href of hrefs) {
    const url = new URL(href, "https://cityscroll.org");
    const plan = landProjectForward(fakeLocation(url.pathname, url.hash, url.search));
    assert.match(plan?.record || "", /^\/projects\/[^/]+\/$/, href);
  }
});

test("only an id the project page cannot serve falls back to the retained application", async () => {
  const forwarded = await edgeWorker.fetch(new Request("https://cityscroll.org/projects/P1900X0001/?via=land-hash"), { ASSETS: siteAssets() });
  assert.equal(forwarded.status, 302);
  assert.equal(forwarded.headers.get("location"), "https://cityscroll.org/app/#land/P1900X0001");
  // A direct visit to an unknown id stays an honest not-found page.
  const direct = await edgeWorker.fetch(new Request("https://cityscroll.org/projects/P1900X0001/"), { ASSETS: siteAssets() });
  assert.equal(direct.status, 404);
  // The Land map keeps its selection in the fragment; other documents are untouched.
  assert.equal(landProjectForward(fakeLocation("/browse/zoning/", "#land/2024M0148", "?view=map")), null);
  assert.equal(landProjectForward(fakeLocation("/app/", "#land/2024M0148")), null);
  assert.equal(landProjectForward(fakeLocation("/now/", "#land/2024M0148")), null);
});

test("a project known only from exact parcel links still opens its record page", () => {
  const crossDomain = { by_bbl: { "3070680014": { land_projects: [{ project_id: "P1988K0649", label: "Metropolitan Geriatric Center", public_status: "Completed", when: "1989-02-01T00:00:00.000", date_basis: "ZAP completed date" }] } } };
  const view = buildLandProjectDocumentView("P1988K0649", { crossDomain });
  assert.equal(view?.title, "Metropolitan Geriatric Center");
  assert.equal(view.completed_date, "Feb 1, 1989");
  assert.equal(view.parcels.length, 1);
});

function visibleText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<head[\s\S]*?<\/head>/i, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
}

test("the edge-rendered project page uses the shared header, reads in order and shows no ISO date", async () => {
  const positions = readJson("data/community_board_land_positions.json");
  const hearings = readJson("data/land_upcoming_hearings.json");
  const ids = new Set(builtProjectIds());
  const withPosition = Object.values(positions.boards || {}).flatMap((b) => b.positions || []).map((p) => p.project_id).find((id) => ids.has(id));
  const withHearing = (hearings.hearings || []).map((h) => h.project_id).find((id) => ids.has(id));
  const checked = [...new Set([withPosition, withHearing, ...ids])].filter(Boolean);
  for (const id of checked) {
    const response = await edgeWorker.fetch(new Request(`https://cityscroll.org/projects/${id}/`), { ASSETS: siteAssets() });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.equal((html.match(/<header class="document-mast[\s"]/g) || []).length, 1, "one shared hub header");
    assert.equal((html.match(/<h1[\s>]/g) || []).length, 1, "one h1");
    const text = visibleText(html);
    assert.doesNotMatch(text, /\b\d{4}-\d{2}-\d{2}\b/, `no ISO date in visible text (${id})`);
    const order = ["project-standing", "project-overview", "project-linked", "project-council-matters"]
      .map((anchor) => html.indexOf(`id="${anchor}"`)).filter((at) => at >= 0);
    assert.ok(html.indexOf('id="project-standing"') > 0 && html.indexOf('id="project-overview"') > 0);
    assert.deepEqual(order, [...order].sort((a, b) => a - b), `section order (${id})`);
    assert.doesNotMatch(html, /href="[^"]*\/app\//, "no link into the retained application");
    assert.doesNotMatch(html, /href="(?![^"]*view=map)[^"]*#land\//, "no retired hash link");
    if (html.includes('data-land-same-applicant="1"')) {
      assert.match(text, /does not establish shared ownership/);
    }
  }
});

test("the Now surface links land hearings to the project record page", () => {
  const hearings = readJson("data/land_upcoming_hearings.json");
  const first = (hearings.hearings || []).find((h) => h.project_id && (h.hearing_date || h.hearing_at));
  assert.ok(first, "built hearings exist");
  const day = String(first.hearing_at || first.hearing_date).slice(0, 10);
  const surface = buildNowSurface({ land: { ...hearings, status: "available" } }, { today: day < TODAY ? day : TODAY, eventHorizonDays: 4000 });
  const routes = JSON.stringify(surface).match(/"route":"[^"]*"/g) || [];
  const land = routes.filter((r) => r.includes("/projects/"));
  assert.ok(land.length >= 1, "land hearings appear with a record link");
  assert.ok(!routes.some((r) => /#land\/|\/app\//.test(r)), "no Now route uses the retired hash or the old app");
});

test("no hub-page module emits the retired #land/<id> form or an /app/ link", () => {
  const files = execFileSync("git", ["ls-files", "site/*.mjs", "site/*.js", "worker/src/*.mjs", "worker/src/**/*.mjs"], { cwd: ROOT, encoding: "utf8" })
    .split("\n").filter(Boolean)
    // The retained application itself, the modules that read the retired form,
    // the Land map's own selection state (a map view keeps its selection in the
    // fragment), and the connected-history journeys, whose bytes are pinned by
    // retained browser evidence (their one Land list address forwards, checked below).
    // Parcel scope keeps the hash route until the parcel biography renderer links
    // same-origin paths; until then a `/projects/<id>/` href there renders as text.
    .filter((file) => !file.startsWith("site/app/") && !/site\/(land_project_route|legacy_hash_forward|spa_hash_routes|place_navigation_continuity|connected_history_journeys|parcel_scope)\.mjs$/.test(file));
  const offenders = [];
  for (const file of files) {
    const lines = readFileSync(resolve(ROOT, file), "utf8").split("\n");
    lines.forEach((line, index) => {
      const code = line.replace(/\/\/.*$/, "");
      // Validators and the project route's one fallback redirect are not links.
      if (/^\s*(\*|\/\*)/.test(line) || /\.startsWith\(|Response\.redirect\(/.test(code)) return;
      if (/[`"']\/?(?:browse\/zoning\/)?(?:\?[^`"'#]*)?#land\//.test(code) && !/view=map#land\//.test(code)) {
        offenders.push(`${file}:${index + 1}`);
      }
      if (/[`"']\/app\/#land/.test(code)) offenders.push(`${file}:${index + 1}`);
    });
  }
  assert.deepEqual(offenders, []);
});
