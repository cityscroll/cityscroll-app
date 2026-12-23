import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { orgNameKeys } from "../entity_resolution/officials/org_name_key.mjs";
import { checkLobbyingFilingsDir } from "../tools/build_lobbying_filings.mjs";
import {
  buildLobbyingVendorLinks, buildVerifiedLinkArtifact, LINKS_FILE, measureLobbyingVendorLinks,
  sampleAutomaticLinks, verifyReviewReceipt,
} from "../tools/build_lobbying_vendor_links.mjs";
import { clientOrgKey, refreshLobbyingFilings } from "../tools/lib/lobbying_filings.mjs";

const json = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const aliases = json("../entity_resolution/officials/lobbying_vendor_aliases.json");
const receipt = json("../site/data/city_clerk_elobbyist_sources/verification_receipts/client_vendor_links_v1.json");
const filingRows = json("fixtures/lobbying_filings/source_rows.json").rows;
const clientsFor = (names) => names.map((name) => ({
  org_key: clientOrgKey(name).org_key, printed_names: [name],
}));

test("v1 preserves word order and normalizes only the specified name features", () => {
  assert.deepEqual(
    orgNameKeys("The O'Brien-Smith Corp. NYC Ctr. for Natl and Intl Hosp. Mgmt. (Clinic Fund) d/b/a New York Dev. Fdn."),
    ["OBRIENSMITH NYC CENTER FOR NATIONAL AND INTERNATIONAL HOSPITAL MANAGEMENT", "CLINIC FUND", "NY DEVELOPMENT FOUNDATION"],
  );
  assert.deepEqual(
    orgNameKeys("New York City Univ. Assn. & Arts Svcs. f/k/a NY Assoc. a/k/a Acme Inc. Holdings (ABC)"),
    ["NYC UNIVERSITY ASSOCIATION AND ARTS SERVICES", "NY ASSOCIATION", "ACME HOLDINGS"],
  );
  assert.deepEqual(orgNameKeys("Kingsway LLC"), ["KINGSWAY"]);
  assert.deepEqual(orgNameKeys("ABC Inc."), []);
  assert.deepEqual(orgNameKeys("A&B Inc."), ["A AND B"]);
  assert.notDeepEqual(orgNameKeys("Friends of New York"), orgNameKeys("New York Friends"));
});

test("award links preserve printed evidence and give the exact stem priority", () => {
  const filer = "Consulting Firm LLC o/b/o The Harbor Arts Ctr., Inc.";
  const clients = clientsFor([filer, "Forest Service, Inc."]);
  const sources = { city_record: ["HARBOR ARTS CENTER INC", "FOREST SERVICE LLC", "Other Vendor LLC"] };
  const before = structuredClone({ clients, sources });
  const { links } = buildLobbyingVendorLinks({ clients, sources, aliases });
  assert.deepEqual({ clients, sources }, before);
  assert.deepEqual(links, [
    { org_key: "FOREST SERVICE", vendor_stem: "FOREST SERVICE", method: "vendor_stem_v1", matcher_version: "1",
      lobbying_client_name: "Forest Service, Inc.", vendor_name: "FOREST SERVICE LLC" },
    { org_key: "HARBOR ARTS CTR", vendor_stem: "HARBOR ARTS CENTER", method: "org_name_key_v1", matcher_version: "1",
      lobbying_client_name: filer, vendor_name: "HARBOR ARTS CENTER INC" },
  ]);
  assert.deepEqual(measureLobbyingVendorLinks(sources, links), { city_record: { joined: 2, total: 3, rate: 0.6667 } });
  assert.deepEqual(measureLobbyingVendorLinks({ unavailable: [] }, links), { unavailable: { joined: 0, total: 0, rate: null } });
});

test("the three adjudicated publisher misspellings link through reviewed aliases", () => {
  const { links, candidates } = buildLobbyingVendorLinks({
    clients: clientsFor(["Safe Horizon, Inc.", "Good Shepherd Services", "Riseboro Community Partnership Inc."]),
    sources: { city_record: ["Safe Horizion Inc.", "Good Shephard Services", "Riseboro Community Patnership Inc"] },
    aliases, review: true,
  });
  assert.deepEqual(links.map(({ vendor_stem, method }) => [vendor_stem, method]), [
    ["GOOD SHEPHARD SERVICES", "reviewed_alias"],
    ["RISEBORO COMMUNITY PATNERSHIP", "reviewed_alias"],
    ["SAFE HORIZION", "reviewed_alias"],
  ]);
  assert.deepEqual(candidates, []);
});

test("word order, shared tax IDs and unreviewed near spellings do not link", () => {
  const named = [
    "The State University of New York", "The Queens Borough Public Library",
    "Brooklyn Legal Services Corporation A", "The Young Men's and Young Women's Hebrew Association",
    "Harbor Community Deveolpment", "Acme Community Services",
  ];
  const vendors = [
    "University of the State of New York", "New York City Housing Authority",
    "Brooklyn Legal Services Inc", "The Young Men's and Young Women's Hebrew Association of the Bronx",
    "Harbor Community Development", "Acme Community Servics",
  ];
  const clients = clientsFor(named);
  clients[1].tax_id = "test-shared-id";
  const { links, candidates } = buildLobbyingVendorLinks({
    clients, sources: { city_record: vendors }, aliases, review: true,
  });
  assert.deepEqual(links, []);
  assert.ok(candidates.some((row) => row.vendor_name === "Harbor Community Development"));
  assert.ok(candidates.some((row) => row.vendor_name === "Acme Community Servics"));
  for (const vendor of vendors.slice(0, 4)) {
    assert.ok(candidates.every((row) => row.vendor_name !== vendor));
  }
});

test("a refusal overrides exact, stronger-key and approved alias evidence", () => {
  const pairs = [
    ["Harbor Theater Inc.", "Harbor Theater LLC"],
    ["Harbor Arts Ctr.", "Harbor Arts Center"],
    ["Harbor Cultural Partners", "Harbor Cultural Parters"],
  ];
  const options = { clients: clientsFor(pairs.map(([a]) => a)), sources: { city_record: pairs.map(([, b]) => b) }, review: true };
  const accepted = buildLobbyingVendorLinks({ ...options, aliases: { ...aliases, approved: [pairs[2]], refused: [] } });
  assert.equal(accepted.links.length, 3);
  assert.deepEqual(buildLobbyingVendorLinks({
    ...options, aliases: { ...aliases, approved: [pairs[2]], refused: [...pairs.slice(0, 2), [pairs[2][0], "The Harbor Cultural Parters"]] },
  }), { links: [], candidates: [] });
});

test("the documented owner decision is limited to lobbying vendor usefulness and the precision gate still blocks", () => {
  verifyReviewReceipt(receipt);
  const damaged = structuredClone(receipt);
  for (const row of damaged.sample.slice(0, 6)) row.verdict = "different";
  assert.throws(() => verifyReviewReceipt(damaged), /95 required/);
  damaged.sample = damaged.sample.slice(1);
  assert.throws(() => verifyReviewReceipt(damaged), /invalid automatic/);

  const links = receipt.sample.map(({ verdict, ...link }) => link);
  assert.deepEqual(sampleAutomaticLinks(links).sample, links);
  assert.deepEqual(sampleAutomaticLinks([...links].reverse()).sample, links);
  const contract = json("../site/data/source_contracts.json").contracts.find(({ id }) => id === "city-clerk-elobbyist");
  const vendor = contract.join_measurement.lobbying_client_vendor;
  assert.ok(vendor.rates.city_record.rate < vendor.usefulness_threshold);
  assert.equal(vendor.rates.reviewed_automatic_precision.joined, receipt.sample.filter(({ verdict }) => verdict === "same").length);
  assert.equal(vendor.precision_floor, 0.95);
  assert.match(vendor.verdict, /owner decision below the 0\.30 usefulness figure.*only where it exists/);
});

test("the weekly output binds the link file to the same verified filing generation", async () => {
  const root = mkdtempSync(join(tmpdir(), "lobbying-link-fixture-"));
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname.startsWith("/api/views")) return Response.json({});
    if (url.searchParams.get("$select") === "count(*) AS row_count") {
      return Response.json([{ row_count: filingRows.length }]);
    }
    return Response.json(filingRows);
  };
  const vendor = clientOrgKey(filingRows[0].client_name).beneficiary_name || filingRows[0].client_name;
  const options = { outDir: root, fetchImpl, now: () => "2026-12-23T00:00:00.000Z" };
  try {
    const { manifest } = await refreshLobbyingFilings({
      ...options,
      buildVendorLinks: (clients) => buildVerifiedLinkArtifact({ clients, sources: { city_record: [vendor] } }),
    });
    assert.equal(manifest.client_vendor_links.links, 1);
    const file = join(root, LINKS_FILE);
    const published = readFileSync(file, "utf8");
    assert.deepEqual(checkLobbyingFilingsDir(root), []);
    await assert.rejects(refreshLobbyingFilings({
      ...options, buildVendorLinks: () => { throw new Error("award input unavailable"); },
    }), /award input unavailable/);
    assert.equal(readFileSync(file, "utf8"), published);
    writeFileSync(file, "{}\n");
    assert.deepEqual(checkLobbyingFilingsDir(root), [`${LINKS_FILE} does not match the manifest`]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
