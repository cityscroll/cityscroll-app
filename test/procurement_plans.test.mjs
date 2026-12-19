/**
 * RC-1 detector suite: MOCS FY2027 plans + Capital Projects Dashboard.
 *
 * The reader surface is deliberately outside this suite. These tests stop at
 * collection, normalization, measured bridge gating, warehouse tables, and the
 * versioned payload contract.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { assertHistoryRequirementsForTest } from "../ops/unit_history/requirements.mjs";

assertHistoryRequirementsForTest(import.meta.url);

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WAREHOUSE = join(ROOT, "warehouse");
const PYTHON = existsSync(join(WAREHOUSE, ".venv", "bin", "python"))
  ? join(WAREHOUSE, ".venv", "bin", "python")
  : "python3";

function python(code) {
  return spawnSync(PYTHON, ["-c", code], { cwd: ROOT, encoding: "utf8" });
}

test("RC-1 normalizes LL63, LL1, and capital rows without inventing absent values", () => {
  const result = python(`
import json, sys
sys.path.insert(0, "warehouse/lib")
from procurement_plans import normalize_capital_row, normalize_plan_rows

fixture = json.load(open("warehouse/fixtures/procurement-plans/collector.json"))
ll63 = normalize_plan_rows(fixture["ll63_rows"], source="mocs_ll63", source_url="https://example.test/ll63.xlsx", agency_hint="ACS", fiscal_year=2027)
ll1 = normalize_plan_rows(fixture["ll1_rows"], source="mocs_ll1", source_url="https://example.test/ll1.xlsx", agency_hint="ACS", fiscal_year=2027)
capital = normalize_capital_row(fixture["capital_rows"][0])

assert ll63[0]["plan_id"] == "FY27NACS1"
assert ll63[0]["description"] == "Detention Vendor Management and Building Engineering Consulting"
assert ll63[0]["term_start"] == "2027-04-01"
assert ll63[0]["quarter"] == 3
assert ll63[0]["industry"] is None
assert ll63[0]["budget"] is None

assert ll1[0]["industry"] == "Professional Services"
assert ll1[0]["budget"] == {"amount": 750000.0, "currency": "USD", "basis": "estimated_amount"}
assert ll1[0]["published_identifiers"] == ["06827P1234"]

assert capital["source"] == "capital_projects_dashboard"
assert capital["fms_id"] == "HL82ZERGA"
assert capital["budget"]["amount"] == 4510560.10
assert capital["procurement_method"] is None
print("OK")
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /OK/);
});

test("RC-1 gates every source-target bridge independently at 30 percent", () => {
  const result = python(`
import json, sys
sys.path.insert(0, "warehouse/lib")
from procurement_plans import build_bridge_measurement, join_plan_id_to_target_ids

fixture = json.load(open("warehouse/fixtures/procurement-plans/collector.json"))
measurement, edges = build_bridge_measurement(
    fixture["bridge_plans"], fixture["bridge_targets"],
    sample_size=4, sample_method="fixed_sorted", usefulness_threshold=0.30,
    review_labels=fixture["review_labels"],
)
ll1_city = measurement["paths"]["mocs_ll1_to_city_record"]
ll1_passport = measurement["paths"]["mocs_ll1_to_passport"]
assert ll1_city["joined"] == 1 and ll1_city["total"] == 4
assert ll1_city["rate"] == 0.25 and ll1_city["materialize"] is False
assert ll1_passport["joined"] == 2 and ll1_passport["rate"] == 0.5
assert ll1_passport["materialize"] is True
assert measurement["paths"]["mocs_ll63_to_city_record"]["total"] == 4
assert measurement["paths"]["mocs_ll63_to_city_record"]["rate"] == 0.25
assert measurement["paths"]["mocs_ll63_to_city_record"]["materialize"] is False
assert measurement["paths"]["capital_projects_dashboard_to_city_record"]["total"] == 4
assert measurement["paths"]["capital_projects_dashboard_to_city_record"]["rate"] == 0.25
assert measurement["paths"]["capital_projects_dashboard_to_passport"]["rate"] == 0.25
assert measurement["paths"]["capital_projects_dashboard_to_passport"]["materialize"] is False
assert all(edge["target_source"].startswith("passport") for edge in edges)
assert measurement["false_positive_review"]["reviewed"] >= 1
assert measurement["false_positive_review"]["false_positives"] >= 1

# Product prefix join is deterministic and preferred over exact-only.
hits = join_plan_id_to_target_ids(
    "06823P0008",
    {"06823P0008001"},
    {"06823P0008": ["06823P0008001"]},
)
assert hits and hits[0][0] == "pin_prefix_of_epin"
plans = fixture["bridge_plans"] + [{
    "source_record_id": "mocs_ll63:FY27RNACS8",
    "source": "mocs_ll63",
    "source_url": "https://example.test/ll63.xlsx",
    "agency": "Administration for Children's Services",
    "description": "Renewal consulting",
    "term_start": "2026-07-01",
    "term_end": "2029-06-30",
    "published_identifiers": ["06823P0008"],
}]
targets = fixture["bridge_targets"] + [{
    "source": "passport_contract",
    "target_id": "pp-prefix",
    "source_url": "https://a0333-passportpublic.nyc.gov/contracts.html",
    "agency": "Administration for Children's Services",
    "title": "Renewal consulting",
    "date": "2026-08-01",
    "identifiers": ["06823P0008001"],
}]
m2, e2 = build_bridge_measurement(
    plans, targets, sample_size=5, sample_method="identifier_bearing",
    usefulness_threshold=0.30, review_labels=fixture["review_labels"],
    materialize_population=True,
)
assert m2["paths"]["mocs_ll63_to_passport"]["materialize"] is True
assert any(edge["method"] == "pin_prefix_of_epin" for edge in e2)
print("OK")
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /OK/);
});

test("RC-1 accepts exact and bounded EPIN-prefix joins and samples PIN-bearing plans", () => {
  const result = python(`
import json, sys
sys.path.insert(0, "warehouse/lib")
sys.path.insert(0, "warehouse/scripts")
from procurement_plans import (
    build_bridge_measurement,
    join_plan_id_to_target_ids,
    rest_ok_for_prefix_join,
)
from procurement_plans_run import parse_args

# Exact equality and bounded prefix (product passport rest_ok tails).
exact = join_plan_id_to_target_ids("06823P0008001", {"06823P0008001"}, {})
assert exact and exact[0] == ("deterministic_identifier", "06823P0008001")
prefix = join_plan_id_to_target_ids(
    "06823P0008",
    {"06823P0008001"},
    {"06823P0008": ["06823P0008001"]},
)
assert prefix and prefix[0] == ("pin_prefix_of_epin", "06823P0008001")
assert rest_ok_for_prefix_join("001") is True
assert rest_ok_for_prefix_join("HELLO") is False
assert join_plan_id_to_target_ids(
    "06823P0008",
    {"06823P0008HELLO"},
    {"06823P0008": ["06823P0008HELLO"]},
) == []

# Shared 8-char stem must not over-match a different EPIN serial.
plans = [
    {
        "source_record_id": "mocs_ll63:FY27NDCAS1",
        "source": "mocs_ll63",
        "source_url": "https://example.test/ll63.xlsx",
        "agency": "Administration for Children's Services",
        "description": "New consulting",
        "term_start": "2027-04-01",
        "published_identifiers": [],
    },
    {
        "source_record_id": "mocs_ll63:FY27NDCAS2",
        "source": "mocs_ll63",
        "source_url": "https://example.test/ll63.xlsx",
        "agency": "Administration for Children's Services",
        "description": "New facilities",
        "term_start": "2027-04-01",
        "published_identifiers": [],
    },
    {
        "source_record_id": "mocs_ll63:FY27NDCAS3",
        "source": "mocs_ll63",
        "source_url": "https://example.test/ll63.xlsx",
        "agency": "Administration for Children's Services",
        "description": "New training",
        "term_start": "2027-04-01",
        "published_identifiers": [],
    },
    {
        "source_record_id": "mocs_ll63:FY27NDCAS4",
        "source": "mocs_ll63",
        "source_url": "https://example.test/ll63.xlsx",
        "agency": "Administration for Children's Services",
        "description": "New security",
        "term_start": "2027-04-01",
        "published_identifiers": [],
    },
    {
        "source_record_id": "mocs_ll63:FY27RNACS8",
        "source": "mocs_ll63",
        "source_url": "https://example.test/ll63.xlsx",
        "agency": "Administration for Children's Services",
        "description": "Renewal consulting",
        "term_start": "2026-07-01",
        "published_identifiers": ["06823P0008"],
    },
    {
        "source_record_id": "mocs_ll63:FY27RNACS9",
        "source": "mocs_ll63",
        "source_url": "https://example.test/ll63.xlsx",
        "agency": "Administration for Children's Services",
        "description": "Exact registered EPIN",
        "term_start": "2026-07-01",
        "published_identifiers": ["06823P0008001"],
    },
]
targets = [
    {
        "source": "passport_contract",
        "target_id": "hit-prefix",
        "source_url": "https://a0333-passportpublic.nyc.gov/",
        "agency": "Administration for Children's Services",
        "title": "KPMG LLP",
        "date": "2026-08-01",
        "identifiers": ["06823P0008001"],
    },
    {
        "source": "passport_contract",
        "target_id": "miss-sibling",
        "source_url": "https://a0333-passportpublic.nyc.gov/",
        "agency": "Administration for Children's Services",
        "title": "Different serial",
        "date": "2026-08-01",
        "identifiers": ["06823P0099001"],
    },
    {
        "source": "passport_contract",
        "target_id": "miss-other",
        "source_url": "https://a0333-passportpublic.nyc.gov/",
        "agency": "Department of Transportation",
        "title": "Unrelated EPIN",
        "date": "2026-08-01",
        "identifiers": ["84121B0051001"],
    },
]

# Legacy first-N ASC sample is empty of PIN-bearing renewals, so it cannot join.
m_fixed, e_fixed = build_bridge_measurement(
    plans, targets, sample_size=4, sample_method="fixed_sorted",
)
ll63_fixed = m_fixed["paths"]["mocs_ll63_to_passport"]
assert m_fixed["sample"]["method"] == "fixed_sorted_modern_sample"
assert ll63_fixed["total"] == 4 and ll63_fixed["joined"] == 0
assert ll63_fixed["materialize"] is False
assert e_fixed == []

# PIN-bearing sample is the production denominator.
m_id, e_id = build_bridge_measurement(
    plans, targets, sample_size=4, sample_method="identifier_bearing",
    materialize_population=True,
)
ll63_id = m_id["paths"]["mocs_ll63_to_passport"]
assert m_id["sample"]["method"] == "identifier_bearing_plan_sample"
assert ll63_id["total"] == 2
assert ll63_id["joined"] == 2
assert ll63_id["materialize"] is True
assert ll63_id["method_counts"].get("pin_prefix_of_epin", 0) >= 1
assert ll63_id["method_counts"].get("deterministic_identifier", 0) >= 1
ids = {edge["target_id"] for edge in e_id}
assert "hit-prefix" in ids
assert "miss-sibling" not in ids
assert "miss-other" not in ids

# Live collector defaults to the PIN-bearing sample; fixtures keep the old sort.
assert parse_args([]).sample_method == "identifier_bearing"
assert parse_args(["--from-fixture"]).sample_method == "fixed_sorted"
print("OK")
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /OK/);
});

test("RC-1 collector is checkpointed, polite, host-side, and creates the warehouse contract", () => {
  const runner = readFileSync(
    join(WAREHOUSE, "scripts", "procurement_plans_run.py"),
    "utf8",
  );
  assert.match(runner, /IngestLock/);
  assert.match(runner, /check_headroom/);
  assert.match(runner, /checkpoint/i);
  assert.match(runner, /If-None-Match|If-Modified-Since/);
  assert.match(runner, /minimum.*1\.2|1_200|1200/i);
  assert.match(runner, /User-Agent/);
  assert.match(runner, /mocs_procurement_plans/);
  assert.match(runner, /capital_projects_dashboard/);
  assert.match(runner, /procurement_plan_bridge_edges/);
  assert.match(runner, /procurement_planning_thread_lookup\.json/);
  assert.match(runner, /build_thread_lookup\(payload\)/);
  assert.match(runner, /identifier_bearing/);
  assert.doesNotMatch(runner, /wrangler|document\.querySelector|innerHTML/);
});

test("RC-1 PASSPort input keeps valid rows and counts publisher-invalid escapes", () => {
  const result = python(`
import sys
sys.path.insert(0, "warehouse/scripts")
from procurement_plans_run import parse_js_dump
stats = {}
bad_row = '["bad", "slash ' + chr(92) + ' value"]'
text = chr(10).join(['var public_ctr_data = [', '["ok", "value"],', bad_row, '];'])
rows = parse_js_dump(text, "public_ctr_data", stats)
assert rows == [["ok", "value"]]
assert stats == {"malformed_rows_skipped": 1}
print("OK")
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /OK/);
});

test("RC-1 fixture run writes versioned payload and measurement receipts", () => {
  if (!existsSync(join(WAREHOUSE, ".venv", "bin", "python"))) return;
  const out = join(WAREHOUSE, "raw", "test-procurement-plans");
  const result = spawnSync(
    PYTHON,
    [
      join(WAREHOUSE, "scripts", "procurement_plans_run.py"),
      "--from-fixture",
      "--force-headroom",
      "--output-dir", out,
    ],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(readFileSync(join(out, "procurement_planning_payload.json"), "utf8"));
  const receipt = JSON.parse(readFileSync(join(out, "procurement_plans_receipt.json"), "utf8"));
  assert.equal(payload.schema, "cityscroll.procurement_planning.v1");
  assert.equal(payload.fiscal_year, 2027);
  assert.ok(payload.plans.length >= 2);
  assert.ok(Array.isArray(payload.bridge_edges));
  assert.equal(receipt.schema, "cityscroll.procurement_plans.receipt.v1");
  assert.equal(receipt.collection.checkpointed, true);
  assert.equal(receipt.collection.polite_min_delay_seconds, 1.2);
  assert.ok(receipt.join_measurement.paths.mocs_ll1_to_city_record);
  assert.deepEqual(receipt.warehouse.tables.sort(), [
    "capital_projects_dashboard",
    "mocs_procurement_plan_files",
    "mocs_procurement_plans",
    "procurement_plan_bridge_edges",
  ]);
});

test("RC-1 public materialization uses receipt-backed Pages-safe shards", () => {
  const manifest = JSON.parse(readFileSync(
    join(ROOT, "test/fixtures/procurement_plans/procurement_planning_payload.fixture.json"),
    "utf8",
  ));
  const receipt = JSON.parse(readFileSync(
    join(ROOT, "site/data/procurement_plan_sources/verification_receipts/procurement_plans_2026-12-18.json"),
    "utf8",
  ));
  assert.equal(manifest.schema, "cityscroll.procurement_planning.manifest.v1");
  assert.equal(receipt.payload_contract.schema, manifest.schema);
  assert.deepEqual(receipt.payload_contract.collections, manifest.collections);
  const lookup = JSON.parse(readFileSync(
    join(ROOT, "site/data/procurement_planning_thread_lookup.json"),
    "utf8",
  ));
  assert.equal(lookup.schema, "cityscroll.procurement_planning.thread-lookup.v1");
  assert.equal(receipt.observed_at, manifest.generated_at);
  assert.equal(lookup.generated_at, manifest.generated_at);
  assert.equal(receipt.payload_contract.production_bridge_edges, lookup.rows.length);
  assert.ok(lookup.rows.length > 0, "prefix re-measure ships bridge edges");
  assert.ok(
    lookup.rows.some((row) => row.edge?.method === "pin_prefix_of_epin"),
    "expected pin_prefix_of_epin edges in thread lookup",
  );
  assert.ok(manifest.shard_contract.max_bytes < 25 * 1024 * 1024);

  for (const [collection, descriptor] of Object.entries(manifest.collections)) {
    let rows = 0;
    let verifiedOnDisk = 0;
    for (const shard of descriptor.shards) {
      assert.ok(shard.bytes > 0 && shard.bytes <= manifest.shard_contract.max_bytes);
      assert.match(shard.sha256, /^[0-9a-f]{64}$/);
      assert.ok(shard.rows <= manifest.shard_contract.max_rows);
      const shardPath = join(ROOT, shard.path.replace(/^site\//, "site/"));
      if (existsSync(shardPath)) {
        const bytes = readFileSync(shardPath);
        const payload = JSON.parse(bytes.toString("utf8"));
        assert.equal(payload.schema, manifest.shard_contract.schema);
        assert.equal(payload.collection, collection);
        assert.ok(payload.rows.length <= manifest.shard_contract.max_rows);
        assert.equal(statSync(shardPath).size, shard.bytes);
        assert.equal(createHash("sha256").update(bytes).digest("hex"), shard.sha256);
        verifiedOnDisk += 1;
      }
      rows += shard.rows;
    }
    assert.equal(rows, descriptor.rows);
    if (verifiedOnDisk > 0) assert.equal(verifiedOnDisk, descriptor.shards.length);
  }
});

test("RC-1 stage one publishes a fixture proof and schema without claiming production edges", () => {
  const receiptPath = join(
    ROOT,
    "warehouse/receipts/proof/rc1_procurement_plans_framework_latest.json",
  );
  const payloadPath = join(ROOT, "site/data/procurement_planning_payload.schema.json");
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  const schema = JSON.parse(readFileSync(payloadPath, "utf8"));
  assert.equal(receipt.proof_scope, "fixture_framework");
  assert.equal(receipt.production_data_claimed, false);
  assert.equal(receipt.join_measurement.sample.method, "fixed_sorted_modern_sample");
  assert.equal(receipt.join_measurement.usefulness_threshold, 0.3);
  assert.ok(receipt.join_measurement.false_positive_review);
  for (const path of Object.values(receipt.join_measurement.paths)) {
    assert.equal(path.total, 4);
    assert.equal(path.rate, path.total ? path.joined / path.total : 0);
    assert.equal(path.materialize, path.rate >= 0.3 && path.review_complete);
  }
  assert.equal(receipt.payload_contract.production_materialized, false);
  assert.equal(receipt.payload_contract.production_bridge_edges, 0);
  assert.equal(schema.properties.schema.const, "cityscroll.procurement_planning.v1");
  assert.equal(schema.properties.contract.properties.unmatched_rows_remain_unmatched.const, true);
  assert.equal(schema.properties.contract.properties.infer_budget_from_agency_total.const, false);
  assert.equal(schema.properties.contract.properties.reader_surface_included.const, false);
});

test("A8 patched parser drops list rows and records procurement_probability on OCME and DORIS workbooks", () => {
  if (!existsSync(join(WAREHOUSE, ".venv", "bin", "python"))) return;
  const result = python(`
import json, sys, warnings
from collections import Counter
from pathlib import Path
sys.path.insert(0, "warehouse/lib")
import openpyxl
from procurement_plans import normalize_plan_rows, clean_text

LIST_ROW_PLAN_IDS = {"Exclusions", "Will Not Be Renewed/Extended", "$200K or Below"}
WORKBOOKS = {
    "OCME_LL1_FY27.xlsx": "https://www.nyc.gov/assets/mocs/downloads/Resources/mwbe-LL1/fy27/OCME_LL1_FY27.xlsx",
    "DORIS_LL1_FY27.xlsx": "https://www.nyc.gov/assets/mocs/downloads/Resources/mwbe-LL1/fy27/DORIS_LL1_FY27.xlsx",
}
manifest = json.load(open("test/fixtures/procurement_plans/procurement_planning_payload.fixture.json"))
labels = {s["url"]: s for s in manifest["sources"] if s["source"] == "mocs_ll1"}
fixtures = Path("test/fixtures/procurement_plans")

def workbook_plan_rows(path, url):
    rows = []
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        workbook = openpyxl.load_workbook(path, read_only=True, data_only=True)
        try:
            for worksheet in workbook.worksheets:
                values = [list(row) for row in worksheet.iter_rows(values_only=True)]
                normalized = normalize_plan_rows(
                    values,
                    source="mocs_ll1",
                    source_url=url,
                    agency_hint=clean_text(labels[url].get("label")),
                    fiscal_year=2027,
                )
                for item in normalized:
                    item["source_sheet"] = worksheet.title
                rows.extend(normalized)
        finally:
            workbook.close()
    return rows

values = {}
for name, url in WORKBOOKS.items():
    assert labels[url]["sha256"] == __import__("hashlib").sha256((fixtures / name).read_bytes()).hexdigest(), name
    got = workbook_plan_rows(fixtures / name, url)
    assert not ({r["plan_id"] for r in got} & LIST_ROW_PLAN_IDS), name
    for row in got:
        assert row["procurement_probability"] in {"Definite", "Likely", "Unlikely"}, name
        assert not ({"initial_agency_comments", "oversight_comments", "agency_responses"} & set(row))
        values.setdefault(name, Counter())[row["procurement_probability"]] += 1
assert len(workbook_plan_rows(fixtures / "OCME_LL1_FY27.xlsx", WORKBOOKS["OCME_LL1_FY27.xlsx"])) == 3
assert dict(values["OCME_LL1_FY27.xlsx"]) == {"Likely": 3}
assert len(workbook_plan_rows(fixtures / "DORIS_LL1_FY27.xlsx", WORKBOOKS["DORIS_LL1_FY27.xlsx"])) == 10
assert dict(values["DORIS_LL1_FY27.xlsx"]) == {"Likely": 8, "Definite": 2}
print("OK")
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /OK/);
});

test("A8 origin/main parser matches committed OCME (3) and DORIS (10) shard rows without list rows", () => {
  if (!existsSync(join(WAREHOUSE, ".venv", "bin", "python"))) return;
  const result = python(`
import importlib.util, json, shutil, subprocess, sys, tempfile, warnings
from pathlib import Path
import openpyxl

LIST_ROW_PLAN_IDS = {"Exclusions", "Will Not Be Renewed/Extended", "$200K or Below"}
WORKBOOKS = {
    "OCME_LL1_FY27.xlsx": "https://www.nyc.gov/assets/mocs/downloads/Resources/mwbe-LL1/fy27/OCME_LL1_FY27.xlsx",
    "DORIS_LL1_FY27.xlsx": "https://www.nyc.gov/assets/mocs/downloads/Resources/mwbe-LL1/fy27/DORIS_LL1_FY27.xlsx",
}
manifest = json.load(open("test/fixtures/procurement_plans/procurement_planning_payload.fixture.json"))
labels = {s["url"]: s for s in manifest["sources"] if s["source"] == "mocs_ll1"}
committed = json.load(open("test/fixtures/procurement_plans/ocme_doris_plan_rows.fixture.json"))["rows"]
fixtures = Path("test/fixtures/procurement_plans")

# origin/main already carries the list-row + probability patch; the refreshed
# collection keeps only plan-shaped rows.
baseline_commit = subprocess.check_output(
    ["git", "rev-parse", "origin/main"], text=True
).strip()
try:
    baseline_bytes = subprocess.check_output(
        ["git", "show", f"{baseline_commit}:warehouse/lib/procurement_plans.py"],
        stderr=subprocess.PIPE,
    )
except subprocess.CalledProcessError as exc:
    detail = exc.stderr.decode("utf-8", "replace").strip()
    raise SystemExit(
        f"missing historical git object for commit {baseline_commit}, "
        f"path warehouse/lib/procurement_plans.py: {detail}"
    )
tmpdir = Path(tempfile.mkdtemp(prefix="a8-main-parser-"))
try:
    tmp = tmpdir / "procurement_plans.py"
    tmp.write_bytes(baseline_bytes)
    spec = importlib.util.spec_from_file_location("baseline_procurement_plans", tmp)
    baseline = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(baseline)

    def workbook_plan_rows(module, path, url):
        rows = []
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            workbook = openpyxl.load_workbook(path, read_only=True, data_only=True)
            try:
                for worksheet in workbook.worksheets:
                    values = [list(row) for row in worksheet.iter_rows(values_only=True)]
                    normalized = module.normalize_plan_rows(
                        values,
                        source="mocs_ll1",
                        source_url=url,
                        agency_hint=module.clean_text(labels[url].get("label")),
                        fiscal_year=2027,
                    )
                    for item in normalized:
                        item["source_sheet"] = worksheet.title
                    rows.extend(normalized)
            finally:
                workbook.close()
        return rows

    for name, url in WORKBOOKS.items():
        got = workbook_plan_rows(baseline, fixtures / name, url)
        want = [row for row in committed if row["source_url"] == url]
        assert len(got) == labels[url]["plan_rows"], name
        assert got == want, name
        assert {r["plan_id"] for r in got} & LIST_ROW_PLAN_IDS == set(), name
    assert labels[WORKBOOKS["OCME_LL1_FY27.xlsx"]]["plan_rows"] == 3
    assert labels[WORKBOOKS["DORIS_LL1_FY27.xlsx"]]["plan_rows"] == 10
    print("OK")
finally:
    shutil.rmtree(tmpdir, ignore_errors=True)
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /OK/);
});

test("A8 collector fixture yields Definite procurement_probability under the patched parser", () => {
  const result = python(`
import json, sys
sys.path.insert(0, "warehouse/lib")
from procurement_plans import normalize_plan_rows

fixture = json.load(open("warehouse/fixtures/procurement-plans/collector.json"))
ll1 = normalize_plan_rows(fixture["ll1_rows"], source="mocs_ll1", source_url="https://example.test/ll1.xlsx", agency_hint="ACS", fiscal_year=2027)
ll63 = normalize_plan_rows(fixture["ll63_rows"], source="mocs_ll63", source_url="https://example.test/ll63.xlsx", agency_hint="ACS", fiscal_year=2027)
assert ll1[0]["procurement_probability"] == "Definite"
assert ll63[0]["procurement_probability"] is None
print("OK")
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /OK/);
});

test("A8 parse_plan_index records HPD note (updated 7/20/2026) on the retained LL1 page", () => {
  const result = python(`
import sys
sys.path.insert(0, "warehouse/lib")
from pathlib import Path
from procurement_plans import parse_plan_index

ll1 = Path("test/fixtures/procurement_plans/index-pages/m-wbe-ll1.2026-11-11.html").read_text("utf-8")
links = parse_plan_index(ll1, "https://www.nyc.gov/site/mocs/resources/m-wbe-ll1.page", "mocs_ll1", 2027)
assert len(links) == 32
hpd = next(l for l in links if l["url"].endswith("/HPD_LL1_FY27.xlsx"))
assert hpd["index_note"] == "(updated 7/20/2026)"
assert all(l.get("index_note") for l in links)
print("OK")
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /OK/);
});
