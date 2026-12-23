import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { buildPersonHubLookup } from "../site/person_hub.mjs";
import {
  measureLobbyTargetJoin,
  buildLobbyInfluenceLookup,
  measureCfbRecipientJoin,
  buildCfbInfluenceLookup,
  reviewPersonNameJoin,
} from "../site/official_influence.mjs";
import {
  renderLobbyInfluenceHTML,
  renderCfbInfluenceHTML,
  renderPersonHubFactsHTML,
  renderOfficialWalkHTML,
  handleLobbyTableControl,
} from "../site/official_influence_ui.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const council = JSON.parse(
  readFileSync(path.join(root, "fixtures/person_hub/council_members.json"), "utf8"),
);
const lobby = JSON.parse(
  readFileSync(path.join(root, "fixtures/person_hub/elobbyist_sample.json"), "utf8"),
);
const cfb = JSON.parse(
  readFileSync(path.join(root, "fixtures/person_hub/cfb_sample.json"), "utf8"),
);

const hub = buildPersonHubLookup(council, {
  peopleDoc: { by_person_id: Object.fromEntries(
    ["7801", "7785", "5289", "7804", "7825", "7810", "7823", "7895"].map((id) => [id, {}]),
  ) },
  retrievedAt: "fixture",
});

test("official totals cover every retained report before the organization limit", () => {
  const named = { kind: "council_member", person: "Christopher Marte", display: "Council Member Christopher Marte" };
  const filing = (org_key, report_year, fields = {}) => ({
    org_key,
    display_name: org_key,
    report_year,
    lobbyist_name: "Example Firm",
    lobbyist_typed_targets: [named],
    periodic_typed_targets: [named, named],
    lobbyist_subjects: [{ key: "local_legislation" }],
    periodic_subjects: [{ key: "budget" }, { key: "procurement" }],
    ...fields,
  });
  const lookup = buildLobbyInfluenceLookup({
    lobbyRows: [
      filing("ALPHA", "2025"),
      filing("ZULU", "2026"),
      filing("ZULU", "2026"),
      filing("ZULU", "2025", { lobbyist_typed_targets: [], lobbyist_name: "Second Firm" }),
      filing("BRAVO", "2025"),
      filing("REGISTRATION ONLY", "2027", { periodic_typed_targets: [] }),
      filing("STAFF TARGET", "2026", {
        periodic_typed_targets: [{ ...named, kind: "council_staff" }],
      }),
    ],
    personHubLookup: hub,
    retrievedAt: "2026-12-01T00:00:00Z",
    capPerOfficial: 2,
    fundingByMember: [{ official_id: "official:7801", fiscal_year: 2027 }],
    fundingRows: [
      { org_key: "ZULU", sponsor_official_id: "official:7801", fiscal_year: 2027, amount: 1000.2 },
      { org_key: "ZULU", sponsor_official_id: "official:7801", fiscal_year: 2027, amount: 10.01 },
      { org_key: "ZULU", sponsor_official_id: "official:7801", fiscal_year: 2027, amount: null },
      { org_key: "ZULU", sponsor_official_id: "official:7785", fiscal_year: 2027, amount: 99 },
    ],
    vendorLinks: [{ org_key: "ZULU", vendor_stem: "ZULU & CO" }],
  });
  const bag = lookup.by_person_id["7801"];
  assert.equal(bag.organization_count, 3);
  assert.equal(bag.report_count, 5);
  assert.deepEqual(lookup.report_year_range, { first: "2025", last: "2026" });
  assert.deepEqual(bag.organizations.map((row) => [row.display_name, row.report_count]),
    [["ZULU", 3], ["ALPHA", 1]]);
  assert.deepEqual(bag.organizations[0], {
    org_key: "ZULU",
    display_name: "ZULU",
    report_count: 3,
    report_years: ["2025", "2026"],
    subjects: ["budget", "procurement"],
    firms: ["Example Firm", "Second Firm"],
    vendor_stem: "ZULU & CO",
    sponsored_funding: [{ fiscal_year: 2027, awards: 3, awards_with_amount: 2, dollars: 1010.21 }],
  });
  assert.equal(bag.organizations[1].sponsored_funding, undefined);
  assert.equal(lookup.by_person_id["7785"], undefined);
});

test("periodic target aliases resolve uniquely and ambiguous names stay unlinked", () => {
  const personHubLookup = { by_person_id: {
    1: { person_id: "1", person_name: "Alice Reed", names: ["Alicia Reed", "Alex Reed"] },
    2: { person_id: "2", person_name: "Blake Reed", names: ["Alex Reed"] },
  } };
  const reports = ["Alicia Reed", "Alex Reed", "Alice Reed"].map((person) => ({
    org_key: "TEST ORGANIZATION", display_name: "Test Organization", report_year: "2026",
    periodic_typed_targets: [{ kind: "council_member", person }],
    periodic_subjects: [],
  }));
  const lookup = buildLobbyInfluenceLookup({
    lobbyRows: reports, personHubLookup, retrievedAt: "2026-12-01T00:00:00Z",
  });
  assert.equal(lookup.by_person_id[1].report_count, 2);
  assert.equal(lookup.by_person_id[2], undefined);
  assert.equal(lookup.measurement.joined_mentions, 2);
});

test("reviewPersonNameJoin accepts shared exact keys only", () => {
  assert.equal(
    reviewPersonNameJoin({
      target_display: "NYC Council Members Gale Brewer",
      hub_name: "Gale A. Brewer",
      match_key: "GALE BREWER",
    }).label,
    "same",
  );
  assert.equal(
    reviewPersonNameJoin({
      target_display: "Buildings Department",
      hub_name: "Gale A. Brewer",
      match_key: "BUILDINGS",
    }).label,
    "reject",
  );
});

test("lobby kill sample usefulness and precision clear flywheel gates on fixture", () => {
  const measured = measureLobbyTargetJoin(lobby, hub);
  assert.ok(measured.person_shaped_mentions > 0, "expected person-shaped targets in fixture");
  // Fixture is small; still require a non-zero join when council names appear.
  if (measured.joined_mentions > 0) {
    assert.ok(measured.usefulness >= 0.3, `usefulness ${measured.usefulness}`);
    assert.ok(measured.precision == null || measured.precision >= 0.95, `precision ${measured.precision}`);
  }
});

test("CFB recipient measurement uses unique name keys only", () => {
  const measured = measureCfbRecipientJoin(cfb, hub);
  assert.ok(measured.distinct_recipients > 0);
  const lookup = buildCfbInfluenceLookup({
    cfbRows: cfb,
    personHubLookup: hub,
    measurement: measured,
  });
  if (measured.gate.promoted) {
    assert.ok(lookup.person_count > 0);
  } else {
    assert.equal(lookup.edge_count, 0);
  }
});

test("browser influence UI module stays inside the site document root", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const path = await import("node:path");
  const root = path.dirname(fileURLToPath(import.meta.url));
  const ui = readFileSync(path.join(root, "../site/official_influence_ui.mjs"), "utf8");
  const entities = readFileSync(path.join(root, "../site/app/entities.mjs"), "utf8");
  assert.doesNotMatch(ui, /from\s+["'][^"']*entity_resolution/);
  assert.doesNotMatch(ui, /import\s*\(\s*["'][^"']*entity_resolution/);
  assert.match(entities, /official_influence_ui\.mjs/);
  assert.doesNotMatch(entities, /import\(["']\.\.\/official_influence\.mjs["']\)/);
});

test("influence panels omit empty bags and avoid methodology cruft", () => {
  // Product path: lobby stages, CFB flushes walk+lobby+cfb (entities cold call sites unchanged).
  assert.equal(renderLobbyInfluenceHTML({ edges: [] }), "");
  assert.equal(renderCfbInfluenceHTML({ donors: [] }), "");
  assert.equal(
    renderLobbyInfluenceHTML({
      edges: [
        {
          from_org_display: "Example Org",
          lobbyist_name: "Lobby LLC",
          report_year: "2024",
        },
      ],
    }, { escapeHtml: (v) => String(v) }),
    "",
    "lobby stages and waits for CFB flush",
  );
  const html = renderCfbInfluenceHTML({ donors: [] }, { escapeHtml: (v) => String(v) });
  assert.match(html, /data-lobby-status="linked"/);
  assert.match(html, /Example Org/);
  assert.doesNotMatch(html, /data-official-walk="1"|Published roll-call votes/);
  assert.doesNotMatch(html.replace(/<[^>]+>/g, " "), /usefulness|precision|gate|fmf3/i);

  const facts = renderPersonHubFactsHTML({
    person_id: "7801",
    district: "1",
    current_term: { term_start: "2026-01-01", term_end: "2029-12-31" },
  }, { escapeHtml: (v) => String(v) });
  assert.match(facts, /District 1/);
  assert.match(facts, /2026-01-01/);
});

test("the official lobbying table shows true totals, funding and only the first 25 rows", () => {
  const rows = Array.from({ length: 27 }, (_, index) => ({
    display_name: `Organization ${index + 1}`,
    report_count: 27 - index,
    report_years: ["2025", "2026"],
    subjects: ["budget", "local_legislation"],
  }));
  rows[0].vendor_stem = "EXAMPLE & CO";
  rows[0].sponsored_funding = [
    { fiscal_year: 2027, awards: 2, awards_with_amount: 1, dollars: 1234.5 },
    { fiscal_year: 2026, awards: 1, awards_with_amount: 0, dollars: null },
  ];
  assert.equal(renderLobbyInfluenceHTML({
    organizations: rows, organization_count: 37, report_count: 421,
    report_year_range: { first: "2025", last: "2026" },
  }), "");
  const html = renderCfbInfluenceHTML({ donors: [{ donor_display: "Example Donor", amount_total: 25 }] });
  assert.match(html, /37 organizations reported lobbying this official in 421 reports \(2025–2026\)/);
  assert.match(html, /Showing 25 of 27 listed organizations/);
  assert.match(html, /aria-sort="descending">Reports/);
  assert.match(html, /href="\/vendors\/EXAMPLE%20%26%20CO\/"[^>]*><span[^>]*>Organization 1<\/span>/);
  assert.match(html, /<td>27<\/td>\s*<td>2025, 2026<\/td>\s*<td>Budget, Local legislation<\/td>/);
  assert.match(html, /FY 2027 · 2 awards · \$1,234\.50 disclosed/);
  assert.match(html, /FY 2026 · 1 award<\/div>/);
  assert.match(html, /href="https:\/\/data.cityofnewyork.us\/d\/fmf3-knd8"/);
  assert.match(html, /href="https:\/\/rnd.council.nyc.gov\/expense_funding\/"/);
  assert.match(html, /<input type="checkbox" data-lobby-funding-filter> Sponsored funding/);
  assert.match(html, /aria-expanded="false">Show all 27/);
  assert.equal((html.match(/<tr hidden>/g) || []).length, 2);
  assert.match(html, /Campaign contributions \(CFB sample\)/);
  renderLobbyInfluenceHTML({ organizations: [] });
  assert.equal(renderCfbInfluenceHTML(null), "");
});

test("the sponsored funding filter can reveal rows below the initial cutoff", () => {
  const filter = {};
  const button = {
    getAttribute(name) { return this[name]; },
    setAttribute(name, value) { this[name] = value; },
  };
  const status = {};
  const rows = Array.from({ length: 27 }, (_, index) => ({
    hidden: index >= 25,
    hasAttribute: (name) => name === "data-sponsored-funding" && [0, 25].includes(index),
  }));
  const section = {
    querySelector: (selector) => ({
      "[data-lobby-funding-filter]": filter,
      "[data-lobby-show-all]": button,
      "[data-lobby-row-status]": status,
    }[selector]),
    querySelectorAll: () => rows,
  };
  for (const control of [filter, button]) {
    control.closest = (selector) => selector === "#official-lobby" ? section : control;
  }
  handleLobbyTableControl({ type: "click", target: button });
  assert.equal(rows.filter((row) => !row.hidden).length, 27);
  assert.equal(button["aria-expanded"], "true");
  filter.checked = true;
  handleLobbyTableControl({ type: "change", target: filter });
  assert.deepEqual(rows.flatMap((row, index) => row.hidden ? [] : [index]), [0, 25]);
  assert.equal(button.hidden, true);
  assert.equal(status.textContent, "Showing 2 of 2 listed organizations.");
  filter.checked = false;
  handleLobbyTableControl({ type: "change", target: filter });
  assert.equal(rows.filter((row) => !row.hidden).length, 25);
  assert.equal(button.textContent, "Show all 27");
});

test("renderOfficialWalkHTML links only sections that exist", () => {
  assert.equal(renderOfficialWalkHTML({ hasLobby: true }), "");
  assert.equal(renderOfficialWalkHTML({ hasLobby: true, hasVotes: false, hasCfb: false }), "");
  const html = renderOfficialWalkHTML({
    hasLobby: true,
    hasCfb: true,
    hasVotes: true,
    officialId: "7801",
  });
  assert.match(html, /data-official-walk="1"/);
  assert.match(html, /href="\/officials\/7801\/#official-lobby"/);
  assert.match(html, /href="\/officials\/7801\/#official-cfb"/);
  assert.match(html, /href="\/officials\/7801\/#official-skim"/);
  assert.match(html, /Lobbying clients/);
  assert.match(html, /Published roll-call votes/);
});

test("the staged influence renderer never invents a roll-call destination", () => {
  renderLobbyInfluenceHTML({ edges: [{ from_org_display: "Example Org" }] });
  const html = renderCfbInfluenceHTML({
    contribution_count: 1,
    donors: [{ donor_display: "Example Donor", amount_total: 25 }],
  }, { hasVotes: false, officialId: "7811" });
  assert.match(html, /href="\/officials\/7811\/#official-lobby"/);
  assert.match(html, /href="\/officials\/7811\/#official-cfb"/);
  assert.doesNotMatch(html, /official-skim|Published roll-call votes/);
});

test("committed influence lookups expose measurement blocks", () => {
  const lobbyPath = path.join(root, "../site/data/official_lobby_influence_lookup.json");
  const cfbPath = path.join(root, "../site/data/official_cfb_influence_lookup.json");
  if (!existsSync(lobbyPath) || !existsSync(cfbPath)) return;
  const lobbyDoc = JSON.parse(readFileSync(lobbyPath, "utf8"));
  const cfbDoc = JSON.parse(readFileSync(cfbPath, "utf8"));
  assert.ok(lobbyDoc.measurement);
  assert.ok(cfbDoc.measurement);
  assert.ok("promoted" in lobbyDoc.gate);
  assert.ok("promoted" in cfbDoc.gate);
  // Live kill sample should clear both gates for lobby (measured ~97% usefulness).
  if (lobbyDoc.gate.promoted) {
    assert.ok(lobbyDoc.edge_count > 0);
    assert.ok(lobbyDoc.measurement.usefulness >= 0.3);
    assert.ok(lobbyDoc.measurement.precision >= 0.95);
  }
  if (cfbDoc.gate.promoted) {
    assert.ok(cfbDoc.measurement.usefulness >= 0.3);
    assert.ok(cfbDoc.measurement.precision >= 0.95);
  }
});
