import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  buildLobbyingAwardsIndex,
  checkLobbyingAwardsIndexDir,
  OUTLIER_THRESHOLD_DOLLARS,
  writeLobbyingAwardsIndex,
} from "../tools/build_lobbying_awards_index.mjs";
import {
  LOBBYING_AWARDS_MANIFEST_PATH,
  LOBBYING_AWARDS_ROUTE,
  lobbyingAwardsHref,
  parseLobbyingAwardsQuery,
  queryLobbyingAwards,
  renderLobbyingAwardsCsv,
  renderLobbyingAwardsPage,
} from "../site/lobbying_awards_view.mjs";
import { BROWSE_GROUPS, BROWSE_OBJECTS } from "../site/browse_view.mjs";
import edgeWorker, { browseRoute, edgeRequestKind } from "../site/pages_edge.mjs";
import { renderVendorCouncilFunding, renderVendorLobbyingFilings } from "../site/vendor_document.mjs";
import { renderAgencyLobbyingFundingSection } from "../site/agency_constellation_sections/lobbying_funding.mjs";

const AS_OF = {
  lobbying: "2026-12-22",
  awards: "2026-12-20",
  council_funding: "2026-12-18",
};

function fixtureInputs() {
  return {
    organizations: {
      "ACME CIVIC": [
        {
          client_name: "Acme Civic Services Inc",
          client_industry: "Human Services",
          report_year: "2024",
          compensation_total: "60000",
          lobbyist_name: "Harbor Strategies LLC",
          lobbyist_typed_targets: [{ kind: "agency", agency: { canonical_id: "parks", canonical_name: "Department of Parks and Recreation" } }],
          periodic_typed_targets: [],
          lobbyist_subjects: [{ key: "budget" }, { key: "procurement" }],
          periodic_subjects: [],
        },
        {
          client_name: "Acme Civic Services Inc",
          client_industry: "Human Services",
          report_year: "2025",
          compensation_total: "90000",
          lobbyist_name: "Borough Advisors",
          lobbyist_typed_targets: [{ kind: "agency", agency: { canonical_id: "parks", canonical_name: "Department of Parks and Recreation" } }],
          periodic_typed_targets: [],
          lobbyist_subjects: [{ key: "procurement" }],
          periodic_subjects: [],
        },
      ],
      "BEACON BUILDERS": [
        {
          client_name: "Beacon Builders Corp",
          client_industry: "Construction",
          report_year: "2023",
          compensation_total: "25000",
          lobbyist_name: "Apex Lobbying",
          lobbyist_typed_targets: [{ kind: "agency", agency: { canonical_id: "transportation", canonical_name: "Department of Transportation" } }],
          periodic_typed_targets: [],
          lobbyist_subjects: [{ key: "rule" }],
          periodic_subjects: [],
        },
      ],
      "CITIZEN ALLIANCE": [
        {
          client_name: "Citizen Alliance",
          client_industry: "Advocacy",
          report_year: "2025",
          compensation_total: "12000",
          lobbyist_name: "Civic Voice Group",
          lobbyist_typed_targets: [{ kind: "agency", agency: { canonical_id: "youth-and-community-development", canonical_name: "Department of Youth and Community Development" } }],
          periodic_typed_targets: [],
          lobbyist_subjects: [{ key: "budget" }],
          periodic_subjects: [],
        },
      ],
    },
    links: [
      { org_key: "ACME CIVIC", vendor_stem: "ACME CIVIC SERVICES", method: "vendor_stem_v1" },
      { org_key: "BEACON BUILDERS", vendor_stem: "BEACON BUILDERS", method: "org_name_key_v1" },
    ],
    awards: [
      {
        request_id: "20240101001",
        type_of_notice_description: "Award",
        vendor_name: "Acme Civic Services Inc",
        agency_name: "Department of Parks and Recreation",
        start_date: "2024-06-15",
        category_description: "Human Services/Client Services",
        contract_amount: "1200000",
      },
      {
        request_id: "20250101002",
        type_of_notice_description: "Award",
        vendor_name: "Acme Civic Services Inc",
        agency_name: "Department of Parks and Recreation",
        start_date: "2025-03-10",
        category_description: "Human Services/Client Services",
        contract_amount: "800000",
      },
      {
        request_id: "20250101003",
        type_of_notice_description: "Award",
        vendor_name: "Acme Civic Services Inc",
        agency_name: "Department of Parks and Recreation",
        start_date: "2025-04-01",
        category_description: "Human Services/Client Services",
        // Data-entry error above $20B must be excluded from dollar totals and listed in manifest.
        contract_amount: "25000000001",
      },
      {
        request_id: "20230101004",
        type_of_notice_description: "Award",
        vendor_name: "Beacon Builders Corp",
        agency_name: "Department of Transportation",
        start_date: "2023-09-01",
        category_description: "Construction/Construction Services",
        contract_amount: "5000000",
      },
      {
        request_id: "20240101005",
        type_of_notice_description: "Award",
        vendor_name: "Unlinked Outlier Vendor LLC",
        agency_name: "Department of Transportation",
        start_date: "2024-02-01",
        category_description: "Construction/Construction Services",
        contract_amount: "99999999999",
      },
    ],
    councilRows: [
      {
        org_key: "ACME CIVIC",
        legal_name: "Acme Civic Services Inc",
        fiscal_year: 2025,
        amount: 75000,
        agency_id: "youth-and-community-development",
        agency_name: "Department of Youth and Community Development",
        source_row: 11,
      },
      {
        org_key: "CITIZEN ALLIANCE",
        legal_name: "Citizen Alliance",
        fiscal_year: 2025,
        amount: 40000,
        agency_id: "youth-and-community-development",
        agency_name: "Department of Youth and Community Development",
        source_row: 12,
      },
    ],
    asOf: AS_OF,
  };
}

function parseCsvRows(csv) {
  assert.ok(csv.startsWith("\uFEFF"), "CSV must start with UTF-8 BOM");
  assert.ok(!/(?<!\r)\n/.test(csv), "CSV must use CRLF line endings");
  const lines = csv.slice(1).split("\r\n");
  return lines.map((line) => {
    const cells = [];
    let current = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          current += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        cells.push(current);
        current = "";
      } else {
        current += ch;
      }
    }
    cells.push(current);
    return cells;
  });
}

test("builder enforces the >$20B outlier rule, lists outliers in manifest, and shards under the file size limit", () => {
  const built = buildLobbyingAwardsIndex(fixtureInputs());
  assert.equal(built.manifest.organization_count, 3);
  assert.equal(built.manifest.outlier_threshold_dollars, OUTLIER_THRESHOLD_DOLLARS);
  assert.equal(built.manifest.excluded_award_outliers.length, 2);
  assert.deepEqual(
    built.manifest.excluded_award_outliers.map((item) => item.request_id),
    ["20240101005", "20250101003"],
  );

  const acme = built.rows.find((row) => row.org_key === "ACME CIVIC");
  assert.ok(acme);
  assert.equal(acme.display_name, "Acme Civic Services Inc");
  assert.equal(acme.industry, "Human Services");
  assert.deepEqual(acme.compensation_by_year, { "2024": 60000, "2025": 90000 });
  assert.deepEqual(acme.firms, ["Borough Advisors", "Harbor Strategies LLC"]);
  assert.deepEqual(acme.agencies, ["parks"]);
  assert.deepEqual(acme.subjects, ["budget", "procurement"]);
  assert.deepEqual(acme.vendor_stems, ["ACME CIVIC SERVICES"]);
  assert.equal(acme.link_method, "vendor_stem_v1");
  // Three notices for Acme, with the $25B outlier excluded from dollar totals ($1.2M + $0.8M = $2.0M).
  assert.equal(acme.awards.notices, 3);
  assert.equal(acme.awards.dollars, 2000000);
  assert.equal(acme.awards.by_year["2025"].notices, 2);
  assert.equal(acme.awards.by_year["2025"].dollars, 800000);
  assert.equal(acme.council_funding.awards, 1);
  assert.equal(acme.council_funding.dollars, 75000);

  // Sharding under a tight byte limit splits parts and passes directory check.
  const manyOrgs = { ...fixtureInputs().organizations };
  for (let i = 0; i < 12; i += 1) {
    manyOrgs[`ORG ${String(i).padStart(2, "0")}`] = [
      {
        client_name: `Organization Number ${i} Community Coalition Inc`,
        client_industry: "Community Services",
        report_year: "2025",
        compensation_total: "15000",
        lobbyist_name: `Lobbying Firm ${i} LLC`,
        lobbyist_typed_targets: [],
        periodic_typed_targets: [],
        lobbyist_subjects: [{ key: "budget" }],
        periodic_subjects: [],
      },
    ];
  }
  const sharded = buildLobbyingAwardsIndex({ ...fixtureInputs(), organizations: manyOrgs, maxFileBytes: 4200 });
  assert.ok(sharded.manifest.parts.length >= 2, "tight byte limit must produce multiple parts");
  const tempRoot = mkdtempSync(join(tmpdir(), "lobbying-awards-index-"));
  try {
    const outDir = join(tempRoot, "lobbying_awards_index");
    writeLobbyingAwardsIndex(outDir, sharded.files);
    assert.deepEqual(checkLobbyingAwardsIndexDir(outDir, 4200), []);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("filters, sorting across every column, and address-bar round trip stay consistent", () => {
  const indexDoc = buildLobbyingAwardsIndex(fixtureInputs());

  // Default sort leads with award notice count descending.
  const defaultResult = queryLobbyingAwards(indexDoc, "");
  assert.deepEqual(
    defaultResult.rows.map((row) => row.org_key),
    ["ACME CIVIC", "BEACON BUILDERS", "CITIZEN ALLIANCE"],
  );

  // Report-year range filter narrows orgs and re-sums compensation, awards, and Council funding.
  const yearFiltered = queryLobbyingAwards(indexDoc, "from_year=2025&to_year=2025");
  assert.deepEqual(yearFiltered.rows.map((row) => row.org_key), ["ACME CIVIC", "CITIZEN ALLIANCE"]);
  assert.equal(yearFiltered.rows[0].compensation, 90000);
  assert.equal(yearFiltered.rows[0].award_notices, 2);
  assert.equal(yearFiltered.rows[0].award_dollars, 800000);

  // Award category filter keeps only organizations with awards in that category.
  const catFiltered = queryLobbyingAwards(indexDoc, "category=Construction%2FConstruction+Services");
  assert.deepEqual(catFiltered.rows.map((row) => row.org_key), ["BEACON BUILDERS"]);
  assert.equal(catFiltered.rows[0].award_dollars, 5000000);

  // Managing agency filter matches lobbying target, award agency, or Council managing agency.
  const dycdFiltered = queryLobbyingAwards(indexDoc, "agency=youth-and-community-development");
  assert.deepEqual(dycdFiltered.rows.map((row) => row.org_key), ["ACME CIVIC", "CITIZEN ALLIANCE"]);
  assert.equal(dycdFiltered.selected_agency?.href, "/agencies/youth-and-community-development/");

  // Subject filter.
  const ruleFiltered = queryLobbyingAwards(indexDoc, "subject=rule");
  assert.deepEqual(ruleFiltered.rows.map((row) => row.org_key), ["BEACON BUILDERS"]);

  // Sort by every column.
  assert.deepEqual(
    queryLobbyingAwards(indexDoc, "sort=organization&dir=asc").rows.map((r) => r.org_key),
    ["ACME CIVIC", "BEACON BUILDERS", "CITIZEN ALLIANCE"],
  );
  assert.deepEqual(
    queryLobbyingAwards(indexDoc, "sort=organization&dir=desc").rows.map((r) => r.org_key),
    ["CITIZEN ALLIANCE", "BEACON BUILDERS", "ACME CIVIC"],
  );
  assert.deepEqual(
    queryLobbyingAwards(indexDoc, "sort=compensation&dir=desc").rows.map((r) => r.org_key),
    ["ACME CIVIC", "BEACON BUILDERS", "CITIZEN ALLIANCE"],
  );
  assert.deepEqual(
    queryLobbyingAwards(indexDoc, "sort=firms&dir=asc").rows.map((r) => r.org_key),
    ["BEACON BUILDERS", "ACME CIVIC", "CITIZEN ALLIANCE"],
  );
  assert.deepEqual(
    queryLobbyingAwards(indexDoc, "sort=award_dollars&dir=desc").rows.map((r) => r.org_key),
    ["BEACON BUILDERS", "ACME CIVIC", "CITIZEN ALLIANCE"],
  );
  assert.deepEqual(
    queryLobbyingAwards(indexDoc, "sort=council_funding&dir=desc").rows.map((r) => r.org_key),
    ["ACME CIVIC", "CITIZEN ALLIANCE", "BEACON BUILDERS"],
  );

  // Address-bar round trip preserves every filter and sort setting (including normalizing reversed years).
  const initial = parseLobbyingAwardsQuery("from_year=2025&to_year=2024&agency=parks&subject=budget&sort=award_dollars&dir=asc");
  assert.equal(initial.from_year, "2024");
  assert.equal(initial.to_year, "2025");
  const href = lobbyingAwardsHref(initial);
  const parsedAgain = parseLobbyingAwardsQuery(new URL(href, "https://cityscroll.org").searchParams);
  assert.deepEqual(parsedAgain, initial);
  const htmlA = renderLobbyingAwardsPage(queryLobbyingAwards(indexDoc, initial));
  const htmlB = renderLobbyingAwardsPage(queryLobbyingAwards(indexDoc, parsedAgain));
  assert.equal(htmlA, htmlB);
  assert.match(htmlA, new RegExp(`data-object-copy="1" data-copy-url="https://cityscroll\\.org${href.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/&/g, "&amp;")}"`));
});

test("CSV download matches the filtered and sorted table and includes all three source names and as-of dates", () => {
  const indexDoc = buildLobbyingAwardsIndex(fixtureInputs());
  const queryResult = queryLobbyingAwards(indexDoc, "agency=youth-and-community-development&sort=council_funding&dir=desc");
  const html = renderLobbyingAwardsPage(queryResult);
  const csv = renderLobbyingAwardsCsv(queryResult);
  const parsed = parseCsvRows(csv);

  assert.equal(parsed.length, queryResult.rows.length + 1);
  const [header, ...dataRows] = parsed;
  assert.deepEqual(header, [
    "Organization",
    "Industry",
    "Reported lobbying compensation",
    "Firms",
    "Award notices",
    "Award dollars",
    "Council funding awards",
    "Council funding dollars",
    "Link method",
    "Lobbying source",
    "Lobbying as of",
    "Awards source",
    "Awards as of",
    "Council funding source",
    "Council funding as of",
  ]);

  // Row order and values match the rendered table.
  const renderedKeys = [...html.matchAll(/data-org-key="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(renderedKeys, ["ACME CIVIC", "CITIZEN ALLIANCE"]);
  assert.deepEqual(dataRows.map((row) => row[0]), ["Acme Civic Services Inc", "Citizen Alliance"]);
  assert.equal(dataRows[0][4], "3");
  assert.equal(dataRows[0][5], "2000000");
  assert.equal(dataRows[0][6], "1");
  assert.equal(dataRows[0][7], "75000");
  assert.equal(dataRows[0][9], "City Clerk lobbying reports");
  assert.equal(dataRows[0][10], AS_OF.lobbying);
  assert.equal(dataRows[0][11], "City Record Online award notices");
  assert.equal(dataRows[0][12], AS_OF.awards);
  assert.equal(dataRows[0][13], "City Council expense funding");
  assert.equal(dataRows[0][14], AS_OF.council_funding);
});

test("edge route serves HTML and CSV, respects non-causal wording, and cross-links from Browse, vendor, and agency sections", async () => {
  const built = buildLobbyingAwardsIndex(fixtureInputs());
  const assets = new Map();
  for (const [relative, bytes] of built.files) {
    assets.set(`/data/lobbying_awards_index/${relative}`, bytes);
  }
  const env = {
    ASSETS: {
      async fetch(request) {
        const pathname = new URL(request.url).pathname;
        const payload = assets.get(pathname);
        if (!payload) return new Response("Not found", { status: 404 });
        return new Response(payload, {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        });
      },
    },
  };

  assert.deepEqual(browseRoute(LOBBYING_AWARDS_ROUTE), { kind: "object", object: "lobbying-awards" });
  assert.equal(edgeRequestKind(`https://cityscroll.org${LOBBYING_AWARDS_ROUTE}`), "browse");

  // Bare route redirects to trailing slash preserving query parameters.
  const redirectRes = await edgeWorker.fetch(
    new Request("https://cityscroll.org/browse/lobbying-awards?agency=parks"),
    env,
  );
  assert.equal(redirectRes.status, 301);
  assert.equal(redirectRes.headers.get("location"), "https://cityscroll.org/browse/lobbying-awards/?agency=parks");

  // HTML view renders sources, vendor links, agency link, and obeys wording rules.
  const htmlRes = await edgeWorker.fetch(
    new Request("https://cityscroll.org/browse/lobbying-awards/?agency=parks"),
    env,
  );
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.match(html, /City Clerk lobbying reports/);
  assert.match(html, /City Record Online award notices/);
  assert.match(html, /City Council expense funding/);
  assert.match(html, /https:\/\/data\.cityofnewyork\.us\/d\/fmf3-knd8/);
  assert.match(html, /https:\/\/data\.cityofnewyork\.us\/d\/dg92-zbpx/);
  assert.match(html, /https:\/\/rnd\.council\.nyc\.gov\/expense_funding\//);
  assert.match(html, /2026-12-22/);
  assert.match(html, /2026-12-20/);
  assert.match(html, /2026-12-18/);
  assert.match(html, /href="\/vendors\/ACME%20CIVIC%20SERVICES\/"/);
  assert.match(html, /href="\/agencies\/parks\/"/);
  assert.doesNotMatch(html, /met with|influenced|won because|score/i);
  assert.doesNotMatch(html, /record is missing|no record/i);

  // CSV download endpoint returns the filtered rows with UTF-8 BOM wire bytes.
  const csvRes = await edgeWorker.fetch(
    new Request("https://cityscroll.org/browse/lobbying-awards/?agency=parks&format=csv"),
    env,
  );
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get("content-type") || "", /text\/csv/);
  const csvBytes = Buffer.from(await csvRes.arrayBuffer());
  assert.deepEqual([...csvBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const csv = csvBytes.toString("utf8");
  const csvRows = parseCsvRows(csv);
  assert.equal(csvRows.length, 2);
  assert.equal(csvRows[1][0], "Acme Civic Services Inc");

  // Missing index renders cleanly without printing missing-record prose or an empty table.
  const emptyHtml = renderLobbyingAwardsPage(queryLobbyingAwards({ manifest: null, rows: [] }, ""));
  assert.doesNotMatch(emptyHtml, /data-lobbying-awards-table/);
  assert.doesNotMatch(emptyHtml, /missing/i);

  // Cross-links from Browse, vendor sections, and agency section.
  assert.equal(BROWSE_OBJECTS["lobbying-awards"].route, LOBBYING_AWARDS_ROUTE);
  const moneyGroup = BROWSE_GROUPS.find((group) => group.id === "money");
  assert.ok(moneyGroup.children.some((child) => child.route === LOBBYING_AWARDS_ROUTE));

  const vendorLobbyingHtml = renderVendorLobbyingFilings({
    lobbying: {
      source_url: "https://data.cityofnewyork.us/d/fmf3-knd8",
      years: [{ year: "2025", compensation: 90000, firms: ["Harbor Strategies LLC"] }],
      agencies: ["Department of Parks and Recreation"],
      subjects: ["Budget"],
      council_members_named: false,
      first_year: "2025",
      last_year: "2025",
    },
  });
  assert.match(vendorLobbyingHtml, /href="\/browse\/lobbying-awards\/"/);

  const vendorCouncilHtml = renderVendorCouncilFunding({
    council_funding: {
      source_url: "https://rnd.council.nyc.gov/expense_funding/",
      years: [{ fiscal_year: 2025, total: 75000, awards: [{ fiscal_year: 2025, amount: 75000, agency: "DYCD" }] }],
      older_year_count: 0,
      older_award_count: 0,
    },
  });
  assert.match(vendorCouncilHtml, /href="\/browse\/lobbying-awards\/"/);

  const agencySectionHtml = renderAgencyLobbyingFundingSection({
    lobbying: {
      window: { from_year: 2024, to_year: 2026 },
      organizations_naming_agency: 2,
      of_those_with_award_from_agency: 1,
      award_recipients: 3,
      award_recipients_filing_lobbying_reports: 1,
      subjects: { budget: 1, procurement: 1 },
    },
    as_of: AS_OF,
  }, { agencyId: "parks" });
  assert.match(agencySectionHtml, /href="\/browse\/lobbying-awards\/\?agency=parks"/);

  assert.equal(LOBBYING_AWARDS_MANIFEST_PATH, "/data/lobbying_awards_index/manifest.json");
});
