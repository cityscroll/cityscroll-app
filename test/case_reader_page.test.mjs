// Side-by-side case reader at /case/<id>: proves over a frozen 12-case public
// record fixture (6 Dates out of order including notice + corrected notice,
// 6 Amounts differ) served from 256-bucket group files that every field in
// differs is marked with visible text (and no other field is), timelines are
// strictly in date order, and unknown or withheld ids answer 404.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { resolveAnalyticsSurface } from "../site/analytics_surface_taxonomy.mjs";
import {
  ABSENCE_CAVEAT,
  CANDIDATE_NAME_CAUTION,
  NAME_MATCH_EXPLANATIONS,
  casePageUrl,
  renderCasePage,
} from "../site/case_page.mjs";
import edge, { edgeRequestKind } from "../site/pages_edge.mjs";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const leadsText = read("site/data/leads.json");
const leadsDoc = JSON.parse(leadsText);
const fixtureUrl = new URL("./fixtures/leads/case-reader-12.json", import.meta.url);
const fixture = JSON.parse(readFileSync(fixtureUrl, "utf8"));
const placeAbsenceUrl = new URL("./fixtures/leads/case-reader-place-absence-12.json", import.meta.url);
const placeAbsenceFixture = JSON.parse(readFileSync(placeAbsenceUrl, "utf8"));
const namesLimitsUrl = new URL("./fixtures/leads/case-reader-names-limits-12.json", import.meta.url);
const namesLimitsFixture = JSON.parse(readFileSync(namesLimitsUrl, "utf8"));
const BANNED_VERBS = /\b(violated|failed|suspicious)\b/i;

const groupKeyFor = (id) => createHash("sha256").update(id).digest("hex").slice(0, 2);

function buildBucketedDataPlane(cases) {
  const dir = mkdtempSync(join(tmpdir(), "case-reader-buckets-"));
  const buckets = new Map();
  for (const item of cases) {
    const key = groupKeyFor(item.id);
    if (!buckets.has(key)) buckets.set(key, { schema: "cityscroll.lead_case_group.v1", cases: {} });
    buckets.get(key).cases[item.id] = item;
  }
  for (const [key, payload] of buckets) {
    const full = join(dir, "data", "leads", "case", `${key}.json`);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, JSON.stringify(payload), "utf8");
  }
  return dir;
}

function makeEnv(dataPlaneDir, { requested = [], failDataPlane = false } = {}) {
  return {
    ASSETS: {
      fetch: async (request) => {
        if (new URL(request.url).pathname === "/data/leads.json") {
          return new Response(leadsText, { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response("not found", { status: 404 });
      },
    },
    DATA_PLANE_FETCH: async (url) => {
      const pathname = new URL(url).pathname;
      requested.push(pathname);
      if (failDataPlane) return new Response("error", { status: 503 });
      const target = join(dataPlaneDir, pathname.replace(/^\/+/, ""));
      try {
        return new Response(readFileSync(target, "utf8"), { status: 200, headers: { "content-type": "application/json" } });
      } catch {
        return new Response("not found", { status: 404 });
      }
    },
  };
}

function stripMarkup(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
    .replace(/\s+/g, " ")
    .trim();
}

test("frozen 12-case fixture stays under 50 KB with 6 Dates out of order and 6 Amounts differ real cases", () => {
  assert.ok(statSync(fixtureUrl).size < 50 * 1024);
  assert.equal(fixture.cases.length, 12);
  const dates = fixture.cases.filter((c) => c.mismatch_kind === "Dates out of order");
  const amounts = fixture.cases.filter((c) => c.mismatch_kind === "Amounts differ");
  assert.equal(dates.length, 6);
  assert.equal(amounts.length, 6);
  // Includes a real notice paired with its corrected notice.
  assert.ok(dates.some((c) => c.sides.length === 2 && c.sides[1].fields.some((f) => f.value === "Corrected notice")));
});

test("all 12 cases render from 256-bucket group files, mark only published differs fields on every side, and order timelines ascending", async () => {
  const dir = buildBucketedDataPlane(fixture.cases);
  try {
    for (const item of fixture.cases) {
      const requested = [];
      const env = makeEnv(dir, { requested });
      const res = await edge.fetch(new Request(`https://cityscroll.org/case/${item.id}`), env, {});
      assert.equal(res.status, 200, item.id);
      assert.match(res.headers.get("content-type") || "", /^text\/html; charset=utf-8/i, item.id);

      // Must fetch ONLY the 256-bucket group file, never a per-case file.
      assert.deepEqual(requested, [`/data/leads/case/${groupKeyFor(item.id)}.json`], item.id);

      const html = await res.text();
      const mainHtml = /<main[\s\S]*?<\/main>/.exec(html)?.[0];
      assert.ok(mainHtml, `${item.id}: missing <main>`);
      assert.ok(html.includes(`<link rel="canonical" href="${casePageUrl(item.id)}">`), item.id);
      assert.doesNotMatch(mainHtml, /\{[a-z_]+\}|\bundefined\b|NaN/, item.id);
      assert.doesNotMatch(stripMarkup(mainHtml), BANNED_VERBS, `${item.id}: banned verb`);

      // Each side shows its kind, publisher, read date, and link to official record.
      const sideBlocks = [...mainHtml.matchAll(/<article class="case-side" data-case-side="\d+">([\s\S]*?)<\/article>/g)].map((m) => m[1]);
      assert.equal(sideBlocks.length, item.sides.length, item.id);

      const expectedDiffers = new Set(item.differs);
      let firstSideFieldOrder = null;
      for (const [index, block] of sideBlocks.entries()) {
        const side = item.sides[index];
        assert.ok(block.includes(side.record_kind), `${item.id} side ${index}: missing record_kind`);
        assert.ok(block.includes(side.publisher), `${item.id} side ${index}: missing publisher`);
        assert.ok(block.includes(`datetime="${side.read_on}"`), `${item.id} side ${index}: missing read_on`);
        assert.ok(block.includes(`href="${side.record_url}"`), `${item.id} side ${index}: missing record_url`);

        const fieldEntries = [...block.matchAll(/<div class="case-field[^"]*" data-field-name="([^"]+)" data-differs="(true|false)">([\s\S]*?)<\/div>/g)];
        const names = fieldEntries.map((m) => m[1]);
        if (firstSideFieldOrder === null) firstSideFieldOrder = names;
        else assert.deepEqual(names, firstSideFieldOrder, `${item.id}: field order must match across sides`);

        const markedNames = new Set();
        for (const [, name, diffFlag, inner] of fieldEntries) {
          const shouldDiffer = expectedDiffers.has(name);
          assert.equal(diffFlag === "true", shouldDiffer, `${item.id} field ${name}: differs flag mismatch`);
          const hasVisibleMark = inner.includes(`data-differs-mark="${name}">differs</span>`);
          assert.equal(hasVisibleMark, shouldDiffer, `${item.id} field ${name}: visible 'differs' mark mismatch`);
          if (shouldDiffer) markedNames.add(name);
        }
        assert.deepEqual([...markedNames].sort(), [...expectedDiffers].sort(), `${item.id} side ${index}: exact differs coverage`);
      }

      // Timeline is strictly in ascending date order.
      const timelineDates = [...mainHtml.matchAll(/data-timeline-date="([^"]*)"/g)].map((m) => m[1]);
      assert.equal(timelineDates.length, item.timeline.length, `${item.id}: timeline length`);
      assert.deepEqual(timelineDates, [...timelineDates].sort(), `${item.id}: timeline must be sorted by date`);
      if (item.mismatch_kind === "Dates out of order") {
        assert.match(mainHtml, /data-out-of-order="true"/, `${item.id}: out-of-order pair must be marked`);
        assert.match(mainHtml, /data-out-of-order-mark>out of order<\/span>/, `${item.id}: visible out-of-order label`);
      }

      // Ordinary explanation, What would settle it, lead link with count, sources, and cite row.
      assert.match(mainHtml, /id="ordinary-explanation"/, item.id);
      assert.match(mainHtml, /id="would-settle-it"/, item.id);
      assert.ok(mainHtml.includes(`href="/leads/${item.lead}"`), `${item.id}: missing lead link`);
      assert.match(mainHtml, new RegExp(`data-lead-count="${leadsDoc.leads[item.lead].count}"`), item.id);
      assert.match(mainHtml, /id="sources"/, item.id);
      assert.match(mainHtml, /data-cite-reproduce="1"/, item.id);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unknown id, invalid id, and withheld labels answer 404; trailing slash redirects 301; HEAD and 503 work", async () => {
  const withheld = structuredClone(fixture.cases[0]);
  withheld.id = "crol-999999901";
  withheld.label = "contradicted";
  const shared = structuredClone(fixture.cases[0]);
  shared.id = "crol-999999902";
  shared.label = "shared_name";
  const dir = buildBucketedDataPlane([fixture.cases[0], withheld, shared]);
  try {
    const env = makeEnv(dir);
    for (const badPath of ["/case/crol-000000000", "/case/not-a-valid-id", "/case/crol-999999901", "/case/crol-999999902"]) {
      const res = await edge.fetch(new Request(`https://cityscroll.org${badPath}`), env, {});
      assert.equal(res.status, 404, badPath);
      assert.match(res.headers.get("x-robots-tag") || "", /noindex/, badPath);
      assert.match(await res.text(), /href="\/leads\/"/, badPath);
    }

    const slashed = await edge.fetch(new Request(`https://cityscroll.org/case/${fixture.cases[0].id}/`), env, {});
    assert.deepEqual([slashed.status, slashed.headers.get("location")], [301, `https://cityscroll.org/case/${fixture.cases[0].id}`]);

    const head = await edge.fetch(new Request(`https://cityscroll.org/case/${fixture.cases[0].id}`, { method: "HEAD" }), env, {});
    assert.deepEqual([head.status, await head.text()], [200, ""]);

    const broken = await edge.fetch(new Request(`https://cityscroll.org/case/${fixture.cases[0].id}`), makeEnv(dir, { failDataPlane: true }), {});
    assert.equal(broken.status, 503);
    assert.equal(broken.headers.get("retry-after"), "60");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("case reader route is registered across edge, taxonomy, and boundary files", () => {
  assert.equal(edgeRequestKind("https://cityscroll.org/case/crol-20261204022"), "case");
  assert.equal(resolveAnalyticsSurface("/case/crol-20261204022").surface, "case");
  assert.ok(JSON.parse(read("site/_routes.json")).include.includes("/case/*"));
  assert.ok(JSON.parse(read("architecture/civic-engine-boundary.json")).civic_engine.pages_routes.includes("/case/*"));
});

test("frozen 12-case place & absence fixture stays under 50 KB with 6 Same place, two stories and 6 Missing where expected cases", () => {
  assert.ok(statSync(placeAbsenceUrl).size < 50 * 1024);
  assert.equal(placeAbsenceFixture.cases.length, 12);
  assert.equal(placeAbsenceFixture.cases.filter((c) => c.mismatch_kind === "Same place, two stories").length, 6);
  assert.equal(placeAbsenceFixture.cases.filter((c) => c.mismatch_kind === "Missing where expected").length, 6);
});

test("all 6 'Same place, two stories' cases render lot identifiers, parcel link, per-system columns, and exact differs marks", async () => {
  const placeCases = placeAbsenceFixture.cases.filter((c) => c.mismatch_kind === "Same place, two stories");
  const dir = buildBucketedDataPlane(placeCases);
  try {
    for (const item of placeCases) {
      const env = makeEnv(dir);
      const res = await edge.fetch(new Request(`https://cityscroll.org/case/${item.id}`), env, {});
      assert.equal(res.status, 200, item.id);
      const html = await res.text();
      const bbl = item.sides[0].fields.find((f) => f.name === "bbl").value;
      assert.match(html, /data-case-place-header/, item.id);
      assert.match(html, new RegExp(`data-case-bbl="${bbl}"`), item.id);
      assert.match(html, new RegExp(`href="/parcels/${bbl}/"`), item.id);
      assert.match(html, /data-case-place-grid/, item.id);
      assert.doesNotMatch(stripMarkup(html), BANNED_VERBS, item.id);

      const expectedDiffers = new Set(item.differs);
      const sideBlocks = [...html.matchAll(/<article class="case-side" data-case-side="\d+">([\s\S]*?)<\/article>/g)].map((m) => m[1]);
      assert.equal(sideBlocks.length, item.sides.length, item.id);
      for (const block of sideBlocks) {
        const fields = [...block.matchAll(/<div class="case-field[^"]*" data-field-name="([^"]+)" data-differs="(true|false)">([\s\S]*?)<\/div>/g)];
        for (const [, name, diffFlag, inner] of fields) {
          const shouldDiffer = expectedDiffers.has(name);
          assert.equal(diffFlag === "true", shouldDiffer, `${item.id} ${name}`);
          assert.equal(inner.includes(`data-differs-mark="${name}">differs</span>`), shouldDiffer, `${item.id} ${name}`);
        }
      }
      if (item.searched.length) {
        assert.match(html, /data-case-searched-tile="0"/, item.id);
        assert.ok(html.includes(ABSENCE_CAVEAT), item.id);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("all 6 'Missing where expected' cases show what was searched, counts, and caveat — and an empty searched list is refused at render", async () => {
  const absenceCases = placeAbsenceFixture.cases.filter((c) => c.mismatch_kind === "Missing where expected");
  const dir = buildBucketedDataPlane(absenceCases);
  try {
    for (const item of absenceCases) {
      const env = makeEnv(dir);
      const res = await edge.fetch(new Request(`https://cityscroll.org/case/${item.id}`), env, {});
      assert.equal(res.status, 200, item.id);
      const html = await res.text();
      assert.match(html, /data-case-absence-panel/, item.id);
      assert.ok(html.includes(ABSENCE_CAVEAT), `${item.id}: missing caveat`);
      assert.doesNotMatch(stripMarkup(html), BANNED_VERBS, item.id);
      for (const entry of item.searched) {
        assert.ok(html.includes(entry.statement), `${item.id}: missing searched statement`);
        assert.match(html, new RegExp(`data-searched-count="${entry.count_searched}"`), item.id);
      }
    }

    // Refuse at render when `searched` is empty or invalid.
    const emptySearched = structuredClone(absenceCases[0]);
    emptySearched.id = "bbl-3015540099";
    emptySearched.searched = [];
    assert.equal(renderCasePage({ case: emptySearched, lead: null }), null);

    const badDir = buildBucketedDataPlane([emptySearched]);
    try {
      const refused = await edge.fetch(new Request(`https://cityscroll.org/case/${emptySearched.id}`), makeEnv(badDir), {});
      assert.equal(refused.status, 503);
      assert.match(await refused.text(), /cannot be rendered/i);
    } finally {
      rmSync(badDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("frozen 12-case names & limits fixture stays under 50 KB and contains zero shared_name or contradicted labels across all fixtures", () => {
  assert.ok(statSync(namesLimitsUrl).size < 50 * 1024);
  assert.equal(namesLimitsFixture.cases.length, 12);
  assert.equal(namesLimitsFixture.cases.filter((c) => c.mismatch_kind === "Same name on both sides").length, 6);
  assert.equal(namesLimitsFixture.cases.filter((c) => c.mismatch_kind === "Bunched at a limit").length, 6);
  const allFixtureCases = [...fixture.cases, ...placeAbsenceFixture.cases, ...namesLimitsFixture.cases];
  assert.equal(allFixtureCases.length, 36);
  for (const item of allFixtureCases) {
    assert.notEqual(item.label, "shared_name", `${item.id}: shared_name must never appear in a case fixture`);
    assert.notEqual(item.label, "contradicted", `${item.id}: contradicted must never appear in a case fixture`);
  }
});

test("all 6 'Same name on both sides' cases print exact source names, plain label wording, and candidate caution above the fold", async () => {
  const nameCases = namesLimitsFixture.cases.filter((c) => c.mismatch_kind === "Same name on both sides");
  const dir = buildBucketedDataPlane(nameCases);
  try {
    for (const item of nameCases) {
      const env = makeEnv(dir);
      const res = await edge.fetch(new Request(`https://cityscroll.org/case/${item.id}`), env, {});
      assert.equal(res.status, 200, item.id);
      const html = await res.text();
      assert.doesNotMatch(stripMarkup(html), BANNED_VERBS, item.id);
      assert.ok(html.includes(NAME_MATCH_EXPLANATIONS[item.label]), `${item.id}: missing label explanation`);
      const headerHtml = /<header class="case-header">([\s\S]*?)<\/header>/.exec(html)?.[1] || "";
      if (item.label === "candidate") {
        assert.ok(headerHtml.includes(CANDIDATE_NAME_CAUTION), `${item.id}: candidate caution must appear above the fold`);
      } else {
        assert.ok(!headerHtml.includes(CANDIDATE_NAME_CAUTION), `${item.id}: accepted case should not show candidate caution`);
      }
      for (const side of item.sides) {
        const printed = side.fields.find((f) => f.name === "printed_name").value;
        assert.ok(html.includes(printed), `${item.id}: exact printed name '${printed}' missing`);
      }
    }
    // Render refuses shared_name / contradicted directly as well.
    assert.equal(renderCasePage({ case: { ...nameCases[0], label: "shared_name" }, lead: null }), null);
    assert.equal(renderCasePage({ case: { ...nameCases[0], label: "contradicted" }, lead: null }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("all 6 'Bunched at a limit' cases show the rule citation and a strip whose counts equal the table's counts with this record marked", async () => {
  const limitCases = namesLimitsFixture.cases.filter((c) => c.mismatch_kind === "Bunched at a limit");
  const dir = buildBucketedDataPlane(limitCases);
  try {
    for (const item of limitCases) {
      const env = makeEnv(dir);
      const res = await edge.fetch(new Request(`https://cityscroll.org/case/${item.id}`), env, {});
      assert.equal(res.status, 200, item.id);
      const html = await res.text();
      assert.doesNotMatch(stripMarkup(html), BANNED_VERBS, item.id);
      assert.match(html, /data-case-limit-section/, item.id);
      assert.match(html, /data-case-limit-rule/, item.id);
      assert.ok(html.includes("9 RCNY 3-08(c)(1)(ii)"), `${item.id}: missing rule citation`);

      const stripCounts = [...html.matchAll(/data-limit-strip-count="(\d+)"/g)].map((m) => Number(m[1]));
      const tableCounts = [...html.matchAll(/data-limit-table-count="(\d+)"/g)].map((m) => Number(m[1]));
      assert.ok(stripCounts.length >= 3, `${item.id}: expected >=3 limit buckets`);
      assert.deepEqual(stripCounts, tableCounts, `${item.id}: strip counts must equal table counts`);
      assert.deepEqual(stripCounts, [416, 591, 6], `${item.id}: counts must come from site/data/leads.json`);

      // Exactly one strip row and one table row marked as "this record" matching limit_bucket.
      const expectedBucket = item.sides[0].fields.find((f) => f.name === "limit_bucket").value;
      assert.match(html, new RegExp(`data-limit-bucket="${expectedBucket.replace("$", "\\$")}"[^>]*data-limit-current="true"`), item.id);
      assert.equal((html.match(/data-limit-this-record/g) || []).length, 1, item.id);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
