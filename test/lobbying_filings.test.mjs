import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { orgKeyPreferringVendorStem } from "../entity_resolution/officials/org_resolve.mjs";
import { checkLobbyingFilingsDir } from "../tools/build_lobbying_filings.mjs";
import { buildVerifiedLinkArtifact } from "../tools/build_lobbying_vendor_links.mjs";
import { buildCouncilExpenseFunding } from "../tools/lib/council_expense_funding.mjs";
import {
  FILING_COLUMNS,
  INDEX_FILE,
  MANIFEST_FILE,
  RECEIPT_FILE,
  SHARD_COUNT,
  bindClientVendorLinks,
  buildLobbyingFilings,
  clientOrgKey,
  compensationCents,
  fetchAllFilingRows,
  parseClientName,
  refreshLobbyingFilings,
  shardIdForOrgKey,
  writeLobbyingFilings,
} from "../tools/lib/lobbying_filings.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";
import { validateAcquisitionReceipt } from "../tools/source_health_observations.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const FIXTURE = JSON.parse(readFileSync(join(ROOT, "test/fixtures/lobbying_filings/source_rows.json"), "utf8")).rows;
const AS_OF = "2026-12-22T12:00:00.000Z";
const ACME = orgKeyPreferringVendorStem("Acme Housing Corp");
const BETA = orgKeyPreferringVendorStem("Beta Tenants Association");
const DELTA = orgKeyPreferringVendorStem("Delta Realty LLC");

function build(rows = FIXTURE, extra = {}) {
  return buildLobbyingFilings({ rows, sourceRowCount: rows.length, asOf: AS_OF, ...extra });
}

function shardOrganizations(built, orgKey) {
  const shard = JSON.parse(built.files.get(`shards/${shardIdForOrgKey(orgKey)}.json`).toString("utf8"));
  return shard.organizations[orgKey];
}

/** A stand-in for the publisher that pages a row list the way SODA does. */
function sourceFetch(rows, { count = rows.length, requests = [], rowsUpdatedAt = 1797940800 } = {}) {
  return async (url) => {
    const parsed = new URL(url);
    requests.push(parsed);
    const json = (body) => ({ ok: true, status: 200, json: async () => body });
    if (parsed.pathname.startsWith("/api/views/")) return json({ rowsUpdatedAt });
    const select = parsed.searchParams.get("$select") || "";
    if (select.startsWith("count(")) return json([{ row_count: String(count) }]);
    assert.equal(parsed.searchParams.get("$order"), ":id");
    const limit = Number(parsed.searchParams.get("$limit"));
    const offset = Number(parsed.searchParams.get("$offset") || 0);
    const ordered = [...rows].sort((a, b) => (a[":id"] < b[":id"] ? -1 : 1));
    return json(ordered.slice(offset, offset + limit));
  };
}

test("every filing row is kept with all sixteen columns and its raw text", () => {
  const withoutRepeat = FIXTURE.filter((row) => row[":id"] !== "row-0008");
  const built = build(withoutRepeat);
  assert.equal(FILING_COLUMNS.length, 16);
  assert.equal(built.manifest.source_row_count, withoutRepeat.length);
  assert.equal(built.manifest.filings_kept, withoutRepeat.length);
  assert.equal(built.manifest.repeated_filing_check.repeated_pairs, 0);
  assert.equal(built.manifest.shards.length, SHARD_COUNT);
  assert.equal(built.manifest.shards.reduce((sum, shard) => sum + shard.filings, 0), withoutRepeat.length);
  assert.deepEqual(built.manifest.report_year_range, { first: "2024", last: "2025" });

  // Two filings by one organization and lobbyist in one year stay two rows.
  const acme = shardOrganizations(built, ACME);
  assert.equal(acme.length, 3);
  assert.deepEqual(acme.map((row) => row.periodic_id), ["7001", "7002", "7003"]);
  const source = withoutRepeat.find((row) => row[":id"] === "row-0002");
  for (const column of FILING_COLUMNS) assert.equal(acme[1][column], source[column], column);
  assert.equal(acme[1].lobbyist_targets, "City Council - Member Jane Roe; Department of City Planning");
  assert.equal(acme[1].lobbyist_activities, "Raw activity text; kept as printed.");

  // A column the publisher left empty stays empty; it is not read as zero.
  const delta = shardOrganizations(built, DELTA);
  assert.equal(delta.find((row) => row.registration_id === "5005").compensation_total, null);
});

test("compensation is summed over filing rows and repeats keep the latest periodic_id", () => {
  const built = build();
  const check = built.manifest.repeated_filing_check;
  assert.equal(check.repeated_pairs, 1);
  assert.equal(check.rows_superseded, 1);
  assert.deepEqual(check.examples, [{ registration_id: "5001", period: "2", rows: 2, kept_periodic_id: "7009" }]);
  assert.equal(built.manifest.rows_read, 9);
  assert.equal(built.manifest.filings_kept, 8);

  const acme = built.index.find((client) => client.org_key === ACME);
  // Hand check: 1000.50 + 2500.25 (the 7009 repeat replaces 2000.25) = 3500.75.
  assert.deepEqual(acme.compensation_by_year, { 2024: 3500.75, 2025: 500 });
  assert.deepEqual(acme.filings_by_year, { 2024: 2, 2025: 1 });
  assert.equal(acme.first_year, "2024");
  assert.equal(acme.last_year, "2025");
  assert.deepEqual(acme.client_ids, ["100"]);
  assert.deepEqual(acme.lobbyists, [
    { lobbyist_id: "10", name: "Jones LLP", years: ["2025"] },
    { lobbyist_id: "9", name: "Smith & Co", years: ["2024"] },
  ]);
  assert.deepEqual(shardOrganizations(built, ACME).map((row) => row.periodic_id), ["7001", "7009", "7003"]);

  // A filing with no printed amount adds nothing and is counted apart.
  const delta = built.index.find((client) => client.org_key === DELTA);
  assert.deepEqual(delta.compensation_by_year, { 2024: 125.1 });
  assert.equal(delta.filings_without_compensation, 1);
  assert.equal(compensationCents("1,000.50"), 100050);
  assert.equal(compensationCents(""), null);
  assert.equal(compensationCents(undefined), null);
});

test("beneficiary client names are keyed on the beneficiary and keep the printed name", () => {
  assert.deepEqual(parseClientName("Filer Strategies LLC on behalf of Beta Tenants Association"), {
    printed_name: "Filer Strategies LLC on behalf of Beta Tenants Association",
    filer_name: "Filer Strategies LLC",
    beneficiary_name: "Beta Tenants Association",
    marker: "on behalf of",
  });
  assert.equal(clientOrgKey("Other Agent Inc. for the benefit of the Beta Tenants Association").org_key, BETA);
  assert.equal(clientOrgKey("Gamma Agent o/b/o Delta Realty LLC").org_key, DELTA);
  assert.equal(clientOrgKey("Gamma Agent f/b/o Delta Realty LLC").org_key, DELTA);
  // "Public Benefit Corporation" is part of a name, not a beneficiary marker.
  assert.equal(parseClientName("Ameelio Emerge Public Benefit Corporation").beneficiary_name, null);

  const built = build();
  const beta = built.index.find((client) => client.org_key === BETA);
  assert.equal(beta.display_name, "Beta Tenants Association");
  assert.deepEqual(beta.printed_names, [
    "Filer Strategies LLC on behalf of Beta Tenants Association",
    "Other Agent Inc. for the benefit of the Beta Tenants Association",
  ]);
  assert.deepEqual(beta.client_ids, ["201", "202"]);
  assert.deepEqual(beta.compensation_by_year, { 2024: 300, 2025: 700 });
  assert.deepEqual(
    shardOrganizations(built, BETA).map((row) => row.client_name),
    [
      "Filer Strategies LLC on behalf of Beta Tenants Association",
      "Other Agent Inc. for the benefit of the Beta Tenants Association",
    ],
  );
  assert.equal(built.index.some((client) => client.org_key === orgKeyPreferringVendorStem("Filer Strategies LLC")), false);
  assert.equal(built.index.length, 4);
});

test("pages that share a report year come back complete and unrepeated", async () => {
  const sameYear = FIXTURE.filter((row) => row.report_year === "2024");
  assert.ok(sameYear.length >= 4);
  const requests = [];
  const rows = await fetchAllFilingRows({ fetchImpl: sourceFetch(sameYear, { requests }), pageSize: 2 });
  assert.deepEqual(rows.map((row) => row[":id"]), sameYear.map((row) => row[":id"]).sort());
  assert.equal(new Set(rows.map((row) => row[":id"])).size, sameYear.length);
  assert.ok(requests.length >= 2);
  for (const request of requests) {
    assert.equal(request.searchParams.get("$order"), ":id");
    const selected = request.searchParams.get("$select").split(",");
    assert.deepEqual(selected, [":id", ...FILING_COLUMNS]);
  }

  // A source that reorders between pages is refused instead of trusted.
  let call = 0;
  const unstable = async () => ({ ok: true, status: 200, json: async () => (call++ < 2 ? sameYear.slice(0, 2) : []) });
  await assert.rejects(fetchAllFilingRows({ fetchImpl: unstable, pageSize: 2 }), { code: "row_repeated_across_pages" });
});

test("a refresh writes the files the manifest lists and records the observation", async () => {
  await withTempDir("lobbying-filings", async (root) => {
    const outDir = join(root, "lobbying_filings");
    const { manifest, receipt } = await refreshLobbyingFilings({
      outDir, fetchImpl: sourceFetch(FIXTURE), now: () => AS_OF, pageSize: 4,
    });
    assert.equal(manifest.as_of, AS_OF);
    assert.deepEqual(checkLobbyingFilingsDir(outDir), []);
    const index = JSON.parse(readFileSync(join(outDir, INDEX_FILE), "utf8"));
    assert.equal(index.client_count, 4);
    assert.equal(receipt.status, "succeeded");
    assert.equal(receipt.source_row_count, FIXTURE.length);
    assert.deepEqual(validateAcquisitionReceipt(receipt), []);
    assert.deepEqual(JSON.parse(readFileSync(join(outDir, RECEIPT_FILE), "utf8")), receipt);

    writeFileSync(join(outDir, "shards", "00.json"), "{}\n");
    assert.match(checkLobbyingFilingsDir(outDir).join("\n"), /shards\/00\.json does not match the manifest/);
  });
});

test("a count mismatch fails and leaves the previous output in place", async () => {
  await withTempDir("lobbying-filings", async (root) => {
    const outDir = join(root, "lobbying_filings");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, MANIFEST_FILE), '{"previous":true}\n');
    await assert.rejects(
      refreshLobbyingFilings({
        outDir, fetchImpl: sourceFetch(FIXTURE, { count: FIXTURE.length + 1 }), now: () => AS_OF, pageSize: 4,
      }),
      (error) => {
        assert.equal(error.code, "row_count_mismatch");
        assert.match(error.message, /read 9 lobbying filing rows but the source counts 10/);
        assert.equal(error.receipt.status, "failed");
        assert.equal(error.receipt.failure_code, "row_count_mismatch");
        assert.deepEqual(validateAcquisitionReceipt(error.receipt), []);
        return true;
      },
    );
    assert.equal(readFileSync(join(outDir, MANIFEST_FILE), "utf8"), '{"previous":true}\n');
    assert.equal(existsSync(join(outDir, INDEX_FILE)), false);
    assert.throws(() => build(FIXTURE, { sourceRowCount: FIXTURE.length - 1 }), { code: "row_count_mismatch" });
    assert.throws(() => build(FIXTURE, { maxFileBytes: 64 }), { code: "file_too_large" });
  });
});

test("the official lobbying command reads and checks the retained filing, funding and vendor files offline", async () => {
  await withTempDir("official-lobby-fixture", async (root) => {
    const lobbyDir = join(root, "lobby");
    const fundingDir = join(root, "funding");
    const hubFile = join(root, "hub.json");
    const output = join(root, "official_lobby_influence_lookup.json");
    const person = {
      person_id: "123",
      person_name: "Jane Roe",
      terms: [{ name: "Jane Roe", term_start: "2022-01-01", term_end: "2025-12-31" }],
    };
    const hub = { gate: { promoted: true }, by_person_id: { 123: person } };
    writeFileSync(hubFile, JSON.stringify(hub));
    const filings = build();
    bindClientVendorLinks(filings, buildVerifiedLinkArtifact({
      clients: filings.index, sources: { city_record: ["Acme Housing Corp"] },
    }));
    writeLobbyingFilings(lobbyDir, filings.files);
    const funding = buildCouncilExpenseFunding({
      workbooks: [2022, 2023, 2024, 2025, 2026, 2027].map((fiscalYear) => ({
        fiscalYear, sha256: "a".repeat(64),
        rows: [{
          legal_name: "Acme Housing Corp", council_member: fiscalYear === 2025 ? "Roe" : null,
          amount_cents: 12345, source_row: 2, fiscal_year: fiscalYear,
        }],
      })),
      people: hub,
      observedAt: AS_OF,
    });
    mkdirSync(fundingDir);
    for (const [name, bytes] of funding.files) writeFileSync(join(fundingDir, name), bytes);
    const run = (...flags) => spawnSync(process.execPath, [
      join(ROOT, "tools/build_official_influence.mjs"), "--lobby-only",
      "--lobby-dir", lobbyDir, "--funding-dir", fundingDir, "--hub", hubFile, "--out-dir", root, ...flags,
    ], { encoding: "utf8" });
    const built = run();
    assert.equal(built.status, 0, built.stderr);
    const bytes = readFileSync(output);
    const lookup = JSON.parse(bytes);
    assert.equal(lookup.measurement.retained_filings, 8);
    const member = lookup.by_person_id[123];
    assert.equal(member.report_count, 8);
    assert.equal(member.organization_count, 4);
    const lead = member.organizations[0];
    assert.equal(lead.display_name, "Acme Housing Corp");
    assert.equal(lead.report_count, 3);
    assert.equal(lead.vendor_stem, "ACME HOUSING");
    assert.deepEqual(lead.sponsored_funding, [{ fiscal_year: 2025, awards: 1, awards_with_amount: 1, dollars: 123.45 }]);
    const checked = run("--check");
    assert.equal(checked.status, 0, checked.stderr);
    const replayed = run();
    assert.equal(replayed.status, 0, replayed.stderr);
    assert.deepEqual(readFileSync(output), bytes);
    writeFileSync(join(lobbyDir, filings.index[0].shard), "{}");
    const incomplete = run();
    assert.equal(incomplete.status, 1);
    assert.match(incomplete.stderr, /does not match the manifest/);
    assert.deepEqual(readFileSync(output), bytes);
  });
});
