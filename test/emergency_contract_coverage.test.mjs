import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  CONTRACTS_INPUT_SCHEMA,
  NOTICES_INPUT_SCHEMA,
  PASSPORT_INPUT_SCHEMA,
  SCOPE_INPUT_SCHEMA,
  compareEmergencyContractCoverage,
} from "../capabilities/emergency_contract_coverage.mjs";
import { parseArgs, readRelease, run } from "../tools/emergency_contract_coverage.mjs";
import { withTempDirSync } from "../tools/lib/with_temp_dir.mjs";
import { normalizeCheckbookContractRows } from "../warehouse/lib/checkbook_contracts.mjs";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const dollars = (cents) => `${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;

function contractRow(fields) {
  return {
    prime_contract_id: fields.id,
    contract_id: fields.id,
    prime_vendor: fields.vendor,
    agency: fields.agency,
    pin: fields.pin ?? fields.id,
    award_method: fields.award_method,
    registration_date: fields.registered,
    start_date: fields.start,
    end: fields.end,
    current: fields.current,
    spent: fields.spent,
    purpose: fields.purpose ?? "",
    start_date_basis: fields.basis ?? "service",
    exact_key_status: { pin: fields.pin_status ?? "exact" },
    slice_counts: { prime: fields.prime ?? 1, subvendor: 0, other: 0 },
    vendor_record_types: ["Prime Vendor"],
  };
}

function writeJson(directory, name, value) {
  const text = `${JSON.stringify(value)}\n`;
  writeFileSync(join(directory, name), text);
  return { text, bytes: Buffer.byteLength(text), sha256: sha256(text) };
}

function writeRelease(root, releaseId, documents, sourceDates) {
  mkdirSync(root, { recursive: true });
  const files = {
    contracts: writeJson(root, "contracts.json", documents.contracts),
    notices: writeJson(root, "notices.json", documents.notices),
    scope_catalog: writeJson(root, "scope.json", documents.scope),
  };
  if (documents.passport) files.passport = writeJson(root, "passport.json", documents.passport);
  const inputs = {};
  for (const [role, file] of Object.entries(files)) {
    inputs[role] = {
      path: role === "scope_catalog" ? "scope.json" : `${role}.json`,
      sha256: file.sha256,
      bytes: file.bytes,
      release: releaseId,
    };
  }
  writeFileSync(join(root, "manifest.json"), `${JSON.stringify({ inputs, source_dates: sourceDates }, null, 1)}\n`);
  return root;
}

function sanitationRelease() {
  const agency = "Department of Sanitation";
  const registeredEach = 520173480;
  const rows = [];
  for (let index = 1; index <= 10; index += 1) {
    const id = `82725B0006${String(index).padStart(3, "0")}`;
    const spent = index === 10 ? 197635952 : 197635950;
    rows.push(contractRow({
      id,
      vendor: index === 3 ? "Bestway" : (index === 10 ? "=SUM(A1)" : `Carrier ${index}`),
      agency,
      award_method: "Competitive Sealed Bid",
      registered: index === 3 ? "2026-01-06" : "2026-01-20",
      start: "2025-11-15",
      end: "2026-04-30",
      current: dollars(registeredEach),
      spent: dollars(spent),
      purpose: "Snow removal equipment",
    }));
  }
  const emergencyEnds = ["2026-05-04", "2026-05-15", "2026-06-01", "2026-06-15", "2026-06-28"];
  for (let index = 1; index <= 5; index += 1) {
    const id = `82726E000${index}001`;
    rows.push(contractRow({
      id,
      vendor: index === 3 ? "Bestway" : `Emergency carrier ${index}`,
      agency,
      award_method: "Emergency",
      registered: "2026-03-13",
      start: "2026-03-01",
      end: emergencyEnds[index - 1],
      current: "1000.00",
      spent: "10.00",
      purpose: "Snow removal equipment",
    }));
  }
  rows.push(contractRow({
    id: "82726E0006001",
    vendor: "Bus Operator",
    agency,
    award_method: "Emergency",
    registered: "2026-03-27",
    start: "2026-03-01",
    end: "2026-05-04",
    current: "9000000.00",
    spent: "8000000.00",
    purpose: "Shoveler bus transportation",
  }));
  rows.push(contractRow({
    id: "82726E0007001",
    vendor: "Publication Only",
    agency,
    award_method: "Emergency",
    registered: "2026-03-02",
    start: "2026-03-02",
    end: "2026-06-01",
    basis: "publication",
    current: "50.00",
    spent: "0.00",
    purpose: "Snow removal equipment",
  }));
  rows.push(contractRow({
    id: "82725B0007001",
    vendor: "Ended Earlier",
    agency,
    award_method: "Competitive Sealed Bid",
    registered: "2025-06-01",
    start: "2025-01-01",
    end: "2026-02-28",
    current: "1.00",
    spent: "1.00",
    purpose: "Snow removal equipment",
  }));
  rows.push(contractRow({
    id: "82725B0008001",
    vendor: "Unverified Scope",
    agency,
    award_method: "Competitive Sealed Bid",
    registered: "2026-01-10",
    start: "2025-11-15",
    end: "2026-04-30",
    current: "1.00",
    spent: null,
    purpose: "Snow removal equipment",
  }));

  const ambiguous = normalizeCheckbookContractRows([
    {
      id: "82726E0008001",
      vendorRecordType: "Prime Vendor",
      pin: "82726E0008001",
      vendor: "Ambiguous One",
      agency,
      awardMethod: "Emergency",
      registered: "2026-03-13",
      start: "2026-03-01",
      end: "2026-05-20",
      current: "10",
      spent: "1",
      purpose: "Snow removal equipment",
    },
    {
      id: "82726E0008001",
      vendorRecordType: "Prime Vendor",
      pin: "82726E9999001",
      vendor: "Ambiguous One",
      agency,
      awardMethod: "Emergency",
      registered: "2026-03-13",
      start: "2026-03-01",
      end: "2026-05-20",
      current: "10",
      spent: "1",
      purpose: "Snow removal equipment",
    },
  ]);
  assert.equal(ambiguous.rows.length, 1);
  assert.equal(ambiguous.rows[0].pin, null);
  assert.equal(ambiguous.rows[0].exact_key_status.pin, "ambiguous");
  assert.equal(ambiguous.rows[0].prime_vendor, "Ambiguous One");
  assert.equal(ambiguous.rows[0].start_date, "2026-03-01");
  const ambiguousRow = { ...ambiguous.rows[0], current: "10.00", spent: "1.00" };
  rows.push(ambiguousRow);

  const assignments = [];
  for (const row of rows) {
    if (row.prime_contract_id === "82726E0006001") {
      assignments.push({
        contract_id: row.prime_contract_id,
        class_id: "shoveler_bus",
        status: "verified",
        cited_on: "2026-03-27",
        source: "Checkbook contract purpose",
        locator: "purpose",
      });
    } else if (row.prime_contract_id === "82725B0008001") {
      assignments.push({
        contract_id: row.prime_contract_id,
        class_id: "snow_equipment",
        status: "unverified",
        cited_on: null,
        source: "Checkbook contract purpose",
        locator: "purpose",
      });
    } else if (row.prime_contract_id !== "82726E0008001") {
      assignments.push({
        contract_id: row.prime_contract_id,
        class_id: "snow_equipment",
        status: "verified",
        cited_on: "2026-01-06",
        source: "Checkbook contract purpose",
        locator: "purpose",
      });
    }
  }

  const notices = [
    notice("20260106009", "82725B0006003", "Sanitation", "5201734.80"),
    notice("20260313012", "82726E0003001", "Sanitation", "1000.00"),
    notice("20260327006", "82726E0006001", "Sanitation", "9000000.00"),
    notice("20260106999", "82725B0006", "Sanitation", "5201734.80"),
  ];
  for (let index = 1; index <= 10; index += 1) {
    if (index === 3) continue;
    notices.push(notice(`20260120${String(index).padStart(3, "0")}`, `82725B0006${String(index).padStart(3, "0")}`, "Sanitation", "5201734.80"));
  }
  for (const id of ["82726E0001001", "82726E0002001", "82726E0004001", "82726E0005001"]) {
    notices.push(notice(`20260313${id.slice(-3)}`, id, "Sanitation", "1000.00"));
  }

  return {
    contracts: {
      schema: CONTRACTS_INPUT_SCHEMA,
      source_system: "Checkbook NYC",
      observed_at: "2026-03-28",
      rows,
    },
    notices: {
      schema: NOTICES_INPUT_SCHEMA,
      source_system: "City Record",
      observed_at: "2026-03-28",
      rows: notices,
    },
    scope: {
      schema: SCOPE_INPUT_SCHEMA,
      observed_at: "2026-03-28",
      method_labels: {
        emergency: ["Emergency"],
        competitive: ["Competitive Sealed Bid"],
      },
      agency_labels: [{ id: "dsny", names: ["Department of Sanitation", "Sanitation"] }],
      classes: [
        {
          id: "snow_equipment",
          label: "Snow removal equipment",
          exclude_from: [],
          citation: { source: "Checkbook contract purpose", locator: "purpose", dated: "2026-01-06" },
        },
        {
          id: "shoveler_bus",
          label: "Shoveler bus transportation",
          exclude_from: ["snow_equipment"],
          citation: { source: "Checkbook contract purpose", locator: "purpose", dated: "2026-03-27" },
        },
      ],
      assignments,
    },
    passport: {
      schema: PASSPORT_INPUT_SCHEMA,
      source_system: "PASSPort Public",
      observed_at: "2026-03-28",
      rows: [
        { contract_id: "82725B0006003", epin: "82725B0006003" },
        { contract_id: "82726E0003001", epin: "82726E0003001" },
        { contract_id: "CT-SHORT", epin: "82725B0006" },
      ],
    },
  };
}

function notice(requestId, pin, agency, amount) {
  return {
    request_id: requestId,
    pin,
    agency_name: agency,
    contract_amount: amount,
    notice_url: `https://a856-cityrecord.nyc.gov/RequestDetail/${requestId}`,
    publication_date: "2026-03-13",
  };
}

function parksRelease() {
  return {
    contracts: {
      schema: CONTRACTS_INPUT_SCHEMA,
      source_system: "Checkbook NYC",
      observed_at: "2026-04-02",
      rows: [
        contractRow({
          id: "PARK260000001",
          vendor: "Grove Care",
          agency: "Parks",
          award_method: "Competitive Sealed Proposal",
          registered: "2026-02-01",
          start: "2026-02-01",
          end: "2026-08-31",
          current: "10.00",
          spent: "4.00",
          purpose: "Tree pruning",
        }),
        contractRow({
          id: "PARK260000002",
          vendor: "Grove Care",
          agency: "Parks",
          award_method: "Emergency Purchase",
          registered: "2026-04-01",
          start: "2026-04-01",
          end: "2026-09-15",
          current: "3.00",
          spent: "0.00",
          purpose: "Tree pruning",
        }),
        contractRow({
          id: "PARK260000003",
          vendor: "Other",
          agency: "Parks",
          award_method: "Emergency Purchase",
          registered: "2026-04-02",
          start: "2026-04-01",
          end: "2026-08-01",
          current: "3.00",
          spent: "0.00",
          purpose: "",
        }),
      ],
    },
    notices: {
      schema: NOTICES_INPUT_SCHEMA,
      source_system: "City Record",
      observed_at: "2026-04-02",
      rows: [
        notice("20260201001", "PARK260000001", "Parks", "10.00"),
        notice("20260401001", "PARK260000002", "Parks", "3.50"),
      ],
    },
    scope: {
      schema: SCOPE_INPUT_SCHEMA,
      observed_at: "2026-04-02",
      method_labels: {
        emergency: ["Emergency Purchase"],
        competitive: ["Competitive Sealed Proposal"],
      },
      agency_labels: [{ id: "parks", names: ["Parks"] }],
      classes: [
        {
          id: "tree_pruning",
          label: "Tree pruning",
          exclude_from: [],
          citation: { source: "Checkbook contract purpose", locator: "purpose", dated: "2026-02-01" },
        },
      ],
      assignments: [
        {
          contract_id: "PARK260000001",
          class_id: "tree_pruning",
          status: "verified",
          cited_on: "2026-02-01",
          source: "Checkbook contract purpose",
          locator: "purpose",
        },
        {
          contract_id: "PARK260000002",
          class_id: "tree_pruning",
          status: "verified",
          cited_on: "2026-04-01",
          source: "Checkbook contract purpose",
          locator: "purpose",
        },
      ],
    },
  };
}

function compareDocuments(documents, release) {
  const database = new DatabaseSync(":memory:");
  try {
    return compareEmergencyContractCoverage({
      database,
      contracts: `${JSON.stringify(documents.contracts)}\n`,
      notices: `${JSON.stringify(documents.notices)}\n`,
      scopeCatalog: `${JSON.stringify(documents.scope)}\n`,
      passport: documents.passport ? `${JSON.stringify(documents.passport)}\n` : null,
      release,
      scope: {},
    });
  } finally {
    database.close();
  }
}

test("sanitation equipment coverage counts each emergency once", () => {
  const documents = sanitationRelease();
  const result = compareDocuments(documents, {
    id: "sanitation-fixture",
    inputs: { contracts: { path: "contracts.json", sha256: "abc", bytes: 1 } },
    source_dates: { contracts: "2026-03-28", notices: "2026-03-28", scope_catalog: "2026-03-28", passport: "2026-03-28" },
  });
  const report = result.report;
  const cohort = report.cohorts.find((item) => item.scope_class === "snow_equipment");
  assert.ok(cohort);
  assert.equal(cohort.intersection_pairs, 50);
  assert.equal(cohort.distinct_emergency_contracts, 5);
  assert.equal(cohort.distinct_earlier_contracts, 10);
  assert.equal(cohort.earlier_registered, "52017348.00");
  assert.equal(cohort.earlier_registered_status, "measured");
  assert.equal(cohort.earlier_spent, "19763595.02");
  assert.equal(cohort.earlier_spent_status, "measured");
  assert.equal(cohort.emergency_registered, "5000.00");
  assert.equal(cohort.emergency_spent, "50.00");
  assert.equal(cohort.days_past_earlier_end.min, 4);
  assert.equal(cohort.days_past_earlier_end.max, 59);
  assert.equal(report.coverage.intersection_pairs, 50);
  assert.equal(report.coverage.distinct_emergency_contracts, 5);
  assert.equal(report.intersections.length, 50);

  const bestway = report.intersections.find((row) => row.earlier_contract_id === "82725B0006003" && row.emergency_contract_id === "82726E0003001");
  assert.ok(bestway);
  assert.equal(bestway.earlier_vendor, "Bestway");
  assert.equal(bestway.emergency_vendor, "Bestway");
  assert.equal(bestway.earlier_notice_request_id, "20260106009");
  assert.equal(bestway.emergency_notice_request_id, "20260313012");
  assert.equal(bestway.earlier_notice_url, "https://a856-cityrecord.nyc.gov/RequestDetail/20260106009");
  assert.equal(bestway.emergency_notice_url, "https://a856-cityrecord.nyc.gov/RequestDetail/20260313012");
  assert.equal(bestway.time_overlap, true);
  assert.equal(bestway.functional_similarity, "same_verified_class");
  assert.equal(bestway.intersection_start, "2026-03-01");
  assert.equal(bestway.intersection_end, "2026-04-30");
  assert.equal(bestway.earlier_passport_exact_contract_id, true);
  assert.equal(bestway.emergency_passport_exact_pin, true);
  assert.equal(bestway.operational_evidence_unavailable.join(","), "unit,shift,zone,rate,dispatch");

  const emergencyIds = new Set(report.intersections.map((row) => row.emergency_contract_id));
  assert.deepEqual([...emergencyIds].sort(), [
    "82726E0001001",
    "82726E0002001",
    "82726E0003001",
    "82726E0004001",
    "82726E0005001",
  ]);
  assert.equal(report.intersections.some((row) => row.emergency_contract_id === "82726E0006001"), false);
  assert.equal(report.intersections.some((row) => row.earlier_notice_request_id === "20260106999"), false);

  const shoveler = report.rejected_candidates.filter((row) => row.emergency_contract_id === "82726E0006001");
  assert.ok(shoveler.length >= 1);
  assert.ok(shoveler.every((row) => row.reasons.includes("scope_excluded")));
  assert.ok(shoveler.some((row) => row.time_overlap === true));
  assert.ok(shoveler.every((row) => row.functional_similarity !== "same_verified_class"));

  const ambiguous = report.rejected_candidates.filter((row) => row.emergency_contract_id === "82726E0008001");
  assert.ok(ambiguous.length >= 1);
  assert.ok(ambiguous.every((row) => row.reasons.includes("ambiguous_pin")));

  const publication = report.rejected_candidates.filter((row) => row.emergency_contract_id === "82726E0007001");
  assert.ok(publication.every((row) => row.reasons.includes("publication_date_as_service_start")));

  const ended = report.rejected_candidates.filter((row) => row.earlier_contract_id === "82725B0007001");
  assert.ok(ended.length >= 1);
  assert.ok(ended.some((row) => row.reasons.includes("ended_before_episode")));
  assert.equal(report.intersections.some((row) => row.earlier_contract_id === "82725B0007001"), false);

  const unverified = report.rejected_candidates.filter((row) => row.earlier_contract_id === "82725B0008001");
  assert.ok(unverified.length >= 1);
  assert.ok(unverified.every((row) => row.reasons.includes("undated_scope") || row.reasons.includes("unverified_scope")));
  assert.equal(report.intersections.some((row) => row.earlier_contract_id === "82725B0008001"), false);

  assert.deepEqual(report.limits.not_established, ["spare_capacity", "duplicate_billing", "improper_urgency"]);
  assert.equal(JSON.stringify(report).includes("duplicate billing found"), false);
  assert.equal(report.sources.contracts.manifest_date, "2026-03-28");
  assert.equal(report.sources.passport.status, "measured");
  assert.ok(report.sources.passport.exact_contract_id_matches >= 1);

  const again = compareDocuments(documents, {
    id: "sanitation-fixture",
    inputs: { contracts: { path: "contracts.json", sha256: "abc", bytes: 1 } },
    source_dates: { contracts: "2026-03-28", notices: "2026-03-28", scope_catalog: "2026-03-28", passport: "2026-03-28" },
  });
  assert.equal(again.json, result.json);

  const shuffled = structuredClone(documents);
  shuffled.contracts.rows.reverse();
  const reordered = compareDocuments(shuffled, {
    id: "sanitation-fixture",
    inputs: { contracts: { path: "contracts.json", sha256: "def", bytes: 2 } },
    source_dates: { contracts: "2026-03-28", notices: "2026-03-28", scope_catalog: "2026-03-28", passport: "2026-03-28" },
  });
  assert.deepEqual(
    reordered.report.intersections.map((row) => [row.emergency_contract_id, row.earlier_contract_id, row.earlier_registered, row.days_past_earlier_end]),
    result.report.intersections.map((row) => [row.emergency_contract_id, row.earlier_contract_id, row.earlier_registered, row.days_past_earlier_end]),
  );
  assert.equal(reordered.report.cohorts[0].earlier_spent, result.report.cohorts[0].earlier_spent);
});

test("an independent release does not reuse the sanitation totals", () => {
  const documents = parksRelease();
  const result = compareDocuments(documents, { id: "parks-fixture", inputs: {}, source_dates: { contracts: "2026-04-02" } });
  const cohort = result.report.cohorts.find((item) => item.scope_class === "tree_pruning");
  assert.equal(cohort.intersection_pairs, 1);
  assert.equal(cohort.distinct_emergency_contracts, 1);
  assert.equal(cohort.earlier_registered, "10.00");
  assert.equal(cohort.earlier_spent, "4.00");
  assert.equal(cohort.days_past_earlier_end.min, 15);
  assert.notEqual(cohort.earlier_registered, "52017348.00");
  const unknown = result.report.rejected_candidates.filter((row) => row.emergency_contract_id === "PARK260000003");
  assert.ok(unknown.length >= 1);
  assert.ok(unknown.every((row) => row.functional_similarity === "unknown"));
  assert.ok(unknown.every((row) => row.time_overlap === true));
  assert.equal(result.report.intersections.some((row) => row.emergency_contract_id === "PARK260000003"), false);
  const pair = result.report.intersections[0];
  assert.equal(pair.emergency_notice_request_id, "20260401001");
  assert.equal(pair.earlier_notice_request_id, "20260201001");
  assert.equal(result.report.sources.passport.status, "unavailable");
  assert.equal(result.report.sources.passport.exact_contract_id_matches, null);
});

test("the command writes stable exports and refuses bad inputs without replacing them", () => {
  withTempDirSync("emergency-coverage-", (root) => {
    const releaseDir = join(root, "release");
    const otherDir = join(root, "other");
    const output = join(root, "reports");
    const documents = sanitationRelease();
    writeRelease(releaseDir, "sanitation-fixture", documents, {
      contracts: "2026-03-28",
      notices: "2026-03-28",
      scope_catalog: "2026-03-28",
      passport: "2026-03-28",
    });
    const stdout = { chunks: "", write(value) { this.chunks += value; } };
    const stderr = { chunks: "", write(value) { this.chunks += value; } };
    assert.equal(run(["--help"], { stdout, stderr }), 0);
    assert.match(stdout.chunks, /--input/);
    assert.match(stdout.chunks, /--scope-class/);

    stdout.chunks = "";
    assert.equal(run(["--input", releaseDir, "--output", output], { stdout, stderr }), 0);
    const written = JSON.parse(stdout.chunks);
    assert.equal(written.intersection_pairs, 50);
    assert.equal(written.distinct_emergency_contracts, 5);
    const jsonPath = join(output, "sanitation-fixture", "emergency-contract-coverage.json");
    const csvPath = join(output, "sanitation-fixture", "emergency-contract-coverage.csv");
    const receiptPath = join(output, "sanitation-fixture", "receipt.json");
    const firstJson = readFileSync(jsonPath, "utf8");
    const csv = readFileSync(csvPath, "utf8");
    assert.match(csv, /'=SUM\(A1\)/);
    assert.equal(csv.split("\n").filter((line) => line.startsWith("intersection,")).length, 50);
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    assert.equal(receipt.release.sha256, readRelease(releaseDir).sha256);
    assert.equal(sha256(firstJson), receipt.exports.json.sha256);

    stdout.chunks = "";
    assert.equal(run(["--input", releaseDir, "--output", output], { stdout, stderr }), 0);
    assert.equal(readFileSync(jsonPath, "utf8"), firstJson);

    const loaded = readRelease(releaseDir);
    const history = JSON.parse(readFileSync(join(output, "release-history.json"), "utf8"));
    assert.equal(history.releases.length, 1);
    assert.equal(history.releases[0].release, "sanitation-fixture");

    stdout.chunks = "";
    assert.equal(run([
      "--input", releaseDir,
      "--output", output,
      "--contract-id", "82726E0003001",
      "--scope-class", "snow_equipment",
      "--agency", "Sanitation",
      "--from", "2026-03-01",
      "--to", "2026-06-30",
    ], { stdout, stderr }), 0);
    const scopeName = JSON.parse(stdout.chunks).exports.json.file;
    const scoped = JSON.parse(readFileSync(join(output, "sanitation-fixture", scopeName), "utf8"));
    assert.equal(scoped.in_scope.distinct_emergency_contracts, 1);
    assert.equal(scoped.in_scope.intersection_pairs, 10);
    assert.equal(readFileSync(jsonPath, "utf8"), firstJson);

    const manifest = JSON.parse(readFileSync(join(releaseDir, "manifest.json"), "utf8"));
    manifest.inputs.contracts.sha256 = "0".repeat(64);
    const broken = join(root, "broken");
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, "manifest.json"), JSON.stringify(manifest));
    for (const name of ["contracts.json", "notices.json", "scope.json", "passport.json"]) {
      writeFileSync(join(broken, name), readFileSync(join(releaseDir, name)));
    }
    stderr.chunks = "";
    assert.equal(run(["--input", broken, "--output", output], { stdout, stderr }), 2);
    assert.equal(JSON.parse(stderr.chunks).code, "input_mismatch");
    assert.equal(readFileSync(jsonPath, "utf8"), firstJson);

    const csvRelease = join(root, "csv-release");
    mkdirSync(csvRelease, { recursive: true });
    const csvBody = readFileSync(csvPath);
    writeFileSync(join(csvRelease, "comparison.csv"), csvBody);
    writeFileSync(join(csvRelease, "manifest.json"), JSON.stringify({
      inputs: {
        contracts: { path: "comparison.csv", sha256: sha256(csvBody), bytes: csvBody.length, release: "csv" },
        notices: manifest.inputs.notices,
        scope_catalog: manifest.inputs.scope_catalog,
      },
    }));
    stderr.chunks = "";
    assert.equal(run(["--input", csvRelease, "--output", output], { stdout, stderr }), 2);
    assert.equal(JSON.parse(stderr.chunks).code, "comparison_csv_refused");
    assert.equal(readFileSync(receiptPath, "utf8").includes(loaded.sha256), true);

    writeRelease(otherDir, "parks-fixture", parksRelease(), { contracts: "2026-04-02", notices: "2026-04-02", scope_catalog: "2026-04-02" });
    stdout.chunks = "";
    assert.equal(run(["--input", otherDir, "--output", output], { stdout, stderr }), 0);
    const parks = JSON.parse(readFileSync(join(output, "parks-fixture", "emergency-contract-coverage.json"), "utf8"));
    assert.equal(parks.cohorts[0].earlier_registered, "10.00");
    assert.equal(existsSync(jsonPath), true);
    const retained = JSON.parse(readFileSync(join(output, "release-history.json"), "utf8"));
    assert.deepEqual(retained.releases.map((item) => item.release), ["parks-fixture", "sanitation-fixture"]);
    assert.equal(parseArgs(["--contract-id", "A", "--contract-id", "B"]).contract_ids.length, 2);
  });
});
