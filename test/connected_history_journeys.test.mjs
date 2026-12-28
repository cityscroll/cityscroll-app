/**
 * Fixed-dossier resident journeys for source-backed civic histories.
 *
 *   node --test test/connected_history_journeys.test.mjs
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  CONNECTED_HISTORY_CASES,
  connectedHistoryCaseForQuery,
  projectConnectedHistoryJourney,
  renderConnectedHistoryFailure,
  renderConnectedHistoryJourney,
} from "../site/connected_history_journeys.mjs";
import { renderLandSiteLifecycle } from "../site/land_site_lifecycle.mjs";

const ROOT = process.cwd();
const readJson = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
const ARTIFACTS = Object.freeze({
  relations: readJson("site/data/connected_history_relations.json"),
  time: readJson("site/data/connected_history_time.json"),
  roles: readJson("site/data/connected_history_roles.json"),
});
const ADDRESS_REFRESH_REGISTRY = readJson("ops/address-index-refresh/dependent-geography.json");

// The scheduled refresh owns this registry. Keeping the control registry-driven
// means a newly published geography output must remain outside both the static
// input closure and the browser's observed requests, or this test fails.
const ADDRESS_REFRESH_ROOTS = Object.freeze([
  ...ADDRESS_REFRESH_REGISTRY.refreshed_input_paths,
  ...ADDRESS_REFRESH_REGISTRY.published_paths.map((entry) => entry.path),
]);

function belongsToAddressRefresh(path) {
  return ADDRESS_REFRESH_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));
}

function clone(value) {
  return structuredClone(value);
}

function dateKey(event) {
  return event.date?.start || event.date?.value || "9999-99-99";
}

test("A1: every fixed exact query reaches one distinct, source-backed history", () => {
  assert.equal(CONNECTED_HISTORY_CASES.length, 6);
  const families = new Set();
  for (const entry of CONNECTED_HISTORY_CASES) {
    families.add(entry.family_id);
    for (const query of entry.queries) {
      assert.equal(connectedHistoryCaseForQuery(query)?.family_id, entry.family_id, query);
      const journey = projectConnectedHistoryJourney(ARTIFACTS, query);
      assert.equal(journey.family_id, entry.family_id);
      assert.equal(journey.matched_query, query);
      assert.ok(journey.events.length > 0, entry.family_id);
      assert.ok(journey.identities.length >= 2, entry.family_id);
      assert.ok(journey.sources.every((source) => /^https:\/\//.test(source.href)), entry.family_id);
      assert.ok(journey.events.every((event) => event.evidence?.quote), entry.family_id);
      const html = renderConnectedHistoryJourney(journey);
      assert.match(html, /Inspect source-backed event/);
      assert.match(html, /data-connected-history-open/);
      assert.match(html, /data-connected-history-continue/);
      assert.doesNotMatch(html, /candidate_id|identities_merged|method_version|join diagnostic/i);
    }
  }
  assert.equal(families.size, 6);

  // Positive and converse controls: the exact aliases match, but named
  // confusions and a merely similar address do not expand the closed dossier.
  assert.equal(connectedHistoryCaseForQuery("31st Avenue")?.family_id, "thirty-first-avenue");
  for (const negative of ["31st Street", "Emmons Avenue", "Stapleton", "964 Franklin Avenue"]) {
    assert.equal(connectedHistoryCaseForQuery(negative), null, negative);
  }
});

test("A1: chronological claims hold at an intermediate state and respond to a converse mutation", () => {
  const baseline = projectConnectedHistoryJourney(ARTIFACTS, "Kingsbridge Armory");
  const keys = baseline.events.map(dateKey);
  assert.deepEqual(keys, [...keys].sort(), "module oracle: projection order is deterministic");

  const intermediate = baseline.events.filter((event) => dateKey(event) <= "2013-12-31");
  assert.ok(intermediate.some((event) => event.id === "kingsbridge-retail-2009"));
  assert.ok(intermediate.some((event) => event.id === "kingsbridge-ice-center-2013"));
  assert.ok(intermediate.some((event) => event.id === "kingsbridge-operation-forecast-2018"));
  assert.ok(intermediate.every((event) => !event.id.includes("2025")));

  const mutated = clone(ARTIFACTS);
  const later = mutated.time.observations.find((row) => row.observation_id === "kingsbridge-redevelopment-2025");
  later.event_time = { value: "2008", precision: "year", start: "2008-01-01", end: "2008-12-31" };
  const converse = projectConnectedHistoryJourney(mutated, "Kingsbridge Armory");
  const changedIntermediate = converse.events.filter((event) => dateKey(event) <= "2013-12-31");
  assert.ok(changedIntermediate.some((event) => event.id === "kingsbridge-redevelopment-2025"));
  assert.notDeepEqual(changedIntermediate.map((event) => event.id), intermediate.map((event) => event.id));
});

test("A2: existing reciprocal site behavior remains and resident projection omits empty optional panels", () => {
  const reciprocal = renderLandSiteLifecycle("2020K0270");
  assert.match(reciprocal, /Other government activity at this site/);
  assert.match(reciprocal, /procurement%3Acontract%3ACT107120258802303/);
  assert.match(reciprocal, /\/parcels\/3073670011\//);

  const coyle = renderConnectedHistoryJourney(projectConnectedHistoryJourney(ARTIFACTS, "2025-54-A"));
  const franklin = renderConnectedHistoryJourney(projectConnectedHistoryJourney(ARTIFACTS, "960 Franklin Avenue"));
  assert.doesNotMatch(coyle, /Documented participants/);
  assert.match(franklin, /Documented participants/);
  assert.match(franklin, /year precision/);
  assert.match(coyle, /day precision/);

  const failure = renderConnectedHistoryFailure("Kingsbridge Armory");
  assert.match(failure, /Kingsbridge Armory/);
  assert.match(failure, /data-connected-history-retry/);
  assert.match(failure, /https:\/\//);
  assert.match(failure, /unavailable result/);
  assert.doesNotMatch(failure, /no history|no matches|nothing found/i);
});

test("A2: malformed or identity-collapsed inputs fail closed with positive controls", () => {
  const valid = projectConnectedHistoryJourney(ARTIFACTS, "2025-54-A");
  assert.equal(valid.family_id, "coyle");

  const malformed = clone(ARTIFACTS);
  malformed.relations.schema = "wrong";
  assert.throws(() => projectConnectedHistoryJourney(malformed, "2025-54-A"), /invalid/);

  const collapsed = clone(ARTIFACTS);
  collapsed.relations.relations = [collapsed.relations.relations.find((row) => row.family_id === "coyle")];
  collapsed.relations.relations[0].to = collapsed.relations.relations[0].from;
  assert.throws(() => projectConnectedHistoryJourney(collapsed, "2025-54-A"), /identities collapsed/);
});

test("A3: live Chromium measurements cover all six at named viewports and no-JavaScript", () => {
  const captureTemp = mkdtempSync(join(tmpdir(), "connected-history-runner-"));
  const captureEnv = { ...process.env, TMPDIR: captureTemp };
  delete captureEnv.FM_TASK_SCRATCH;
  let receipt;
  try {
    const run = spawnSync(
      process.env.CITYSCROLL_BROWSER_PYTHON || "python3",
      ["tools/capture_documented_history_journeys.py"],
      {
        cwd: ROOT,
        encoding: "utf8",
        timeout: 180_000,
        maxBuffer: 8 * 1024 * 1024,
        env: captureEnv,
      },
    );
    assert.equal(run.status, 0, `${run.stderr}\n${run.stdout}`);
    receipt = JSON.parse(run.stdout);
    const runnerOwnedTemps = readdirSync(captureTemp)
      .filter((name) => name.startsWith("documented-history-captures-"));
    assert.deepEqual(runnerOwnedTemps, [], "capture runner must remove its fallback screenshot directory");
  } finally {
    rmSync(captureTemp, { recursive: true, force: true });
  }
  assert.equal(receipt.browser, "Chromium");
  assert.equal(receipt.mode, "hermetic_fixture");
  assert.equal(receipt.evidence_class, "runtime_browser_measurement");
  assert.match(receipt.repository_revision, /^[a-f0-9]{40}$/);
  assert.match(receipt.capture_revision, /^[a-f0-9]{40}$/);

  const measuredInputPaths = receipt.measured_inputs.map((input) => input.path);
  assert.deepEqual(
    measuredInputPaths,
    [...measuredInputPaths].sort(),
    "measured inputs remain deterministically sorted",
  );
  for (const requiredInput of [
    "site/search/index.html",
    "site/connected_history_journeys.mjs",
    "site/data/connected_history_relations.json",
    "site/data/connected_history_roles.json",
    "site/data/connected_history_time.json",
  ]) {
    assert.ok(
      measuredInputPaths.includes(requiredInput),
      `measured inputs must include core connected-history input ${requiredInput}`,
    );
  }
  for (const input of receipt.measured_inputs) {
    assert.match(String(input.sha256 || ""), /^[a-f0-9]{64}$/, input.path);
  }
  assert.deepEqual(
    receipt.measured_inputs.map((input) => input.path).filter(belongsToAddressRefresh),
    [],
    "address-refresh outputs are outside the declared measurement closure",
  );
  assert.deepEqual(
    receipt.local_request_paths
      .map((path) => `site${path}`)
      .filter(belongsToAddressRefresh),
    [],
    "the six measured journeys do not request address-refresh outputs",
  );
  for (const path of [
    "/data/connected_history_relations.json",
    "/data/connected_history_roles.json",
    "/data/connected_history_time.json",
  ]) {
    assert.ok(receipt.local_request_paths.includes(path), `runtime request control observed ${path}`);
  }

  const observed = new Map(receipt.captures.map((capture) => [capture.case, capture]));
  for (const entry of CONNECTED_HISTORY_CASES) {
    for (const [suffix, width, height] of [
      ["desktop-keyboard", 1440, 900],
      ["narrow-touch", 390, 844],
      ["no-javascript", 1440, 900],
    ]) {
      const id = `${entry.family_id}-${suffix}`;
      const actual = observed.get(id);
      assert.ok(actual, id);
      assert.deepEqual(actual.viewport, { name: suffix, width, height });
      assert.match(actual.render_sha256, /^[a-f0-9]{64}$/);
      assert.equal(actual.runtime.query, entry.queries[0], id);
      if (suffix !== "no-javascript") {
        assert.equal(actual.runtime.horizontal_overflow, false, id);
        assert.equal(actual.runtime.positive_tabindex_count, 0, id);
        assert.match(actual.runtime.official_source_destination, /^https?:\/\//, id);
        assert.equal(typeof actual.runtime.official_source_document_departed, "boolean", id);
        assert.match(actual.runtime.continue_destination, /^https?:\/\//, id);
        assert.equal(typeof actual.runtime.continue_document_departed, "boolean", id);
      }
    }
  }

  const failure = observed.get("history-materialization-failure-positive-control");
  assert.ok(failure);
  assert.match(failure.render_sha256, /^[a-f0-9]{64}$/);
});

test("A3: production instrumentation pins the landed Pages revision and served data in-run", () => {
  const source = readFileSync(new URL("../tools/capture_documented_history_journeys.py", import.meta.url), "utf8");
  assert.match(source, /require_served_page_revision_contains_delivery/);
  assert.match(source, /--production requires --landed-commit/);
  assert.match(source, /served materialization has no generated_at/);
  assert.match(source, /served revision changed during capture/);
  assert.match(source, /request_receipts/);
  assert.match(source, /activate_link/);
  assert.match(source, /install_served_failure_route/);
  assert.match(source, /served failure control did not intercept the relations payload/);
  assert.match(source, /runtime_browser_measurement/);

  // Converse control: production cannot be invoked without its landed pin.
  const refusal = spawnSync(
    process.env.CITYSCROLL_BROWSER_PYTHON || "python3",
    ["tools/capture_documented_history_journeys.py", "--production"],
    { cwd: ROOT, encoding: "utf8", timeout: 30_000 },
  );
  assert.notEqual(refusal.status, 0);
  assert.match(`${refusal.stderr}${refusal.stdout}`, /requires --landed-commit/);
});

test("capture writers preserve production pointers across hermetic and production rounds", () => {
  const script = String.raw`
import importlib.util, json, sys, tempfile
from pathlib import Path

ROOT = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("history_capture", ROOT / "tools/capture_documented_history_journeys.py")
capture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(capture)

def resolve_pointer(document, pointer):
    value = document
    for token in pointer[2:].split("/"):
        value = value[token.replace("~1", "/").replace("~0", "~")]
    return value

old_rev = "1" * 40
old_inputs = [{"path": "site/search/index.html", "sha256": "2" * 64}]
source = {
    "schema": "cityscroll.documented_history_journey_manifest.v1",
    "measurement_provenance": {"revision": old_rev, "inputs": old_inputs},
    "hermetic_measurement_provenance": {"revision": old_rev, "inputs": old_inputs},
    "captures": [
        {"case": "coyle-desktop-keyboard", "revision": old_rev, "sha256": "3" * 64},
    ],
    "production_measurement": {
        "state": "measured",
        "run_receipt": {
            "schema": "cityscroll.documented_history_production_read.v1",
            "observed_at": "2026-10-01T00:00:00Z",
            "origin": "https://cityscroll.org",
            "repository_revision": old_rev,
            "required_landed_commit": old_rev,
            "served_revision": old_rev,
            "served_revision_after": old_rev,
            "retained_measurement": {"revision": old_rev, "inputs_ref": "#/measurement_provenance/inputs"},
            "data_vintage": {"/data/connected_history_relations.json": "2026-10-01T00:00:00Z"},
            "request_receipts": [],
            "captures": [{
                "case": "coyle-desktop-keyboard",
                "route": "/search/?q=2025-54-A#connected-history",
                "viewport": {"name": "desktop-keyboard", "width": 1440, "height": 900},
                "assertion": "Measured journey.",
                "sha256": "4" * 64,
                "hash_kind": "screenshot",
                "render_sha256": "5" * 64,
                "runtime": {"query": "2025-54-A"},
            }],
            "failure_control": {
                "case": "history-materialization-failure-positive-control",
                "route": "/search/?q=Kingsbridge+Armory#connected-history",
                "viewport": {"name": "desktop-keyboard", "width": 1440, "height": 900},
                "sha256": "6" * 64,
                "render_sha256": "7" * 64,
                "induced_failure": {"method": "browser_request_interception"},
                "observed_state": "unavailable",
                "observed_family": "kingsbridge-armory",
                "official_source_destination": "https://example.invalid/",
                "recovery": {"action": "Try again"},
            },
        },
    },
}
historical_receipt = source["production_measurement"]["run_receipt"]
with tempfile.TemporaryDirectory() as directory:
    path = Path(directory) / "manifest.json"
    path.write_text(json.dumps(source), encoding="utf-8")
    hermetic = {
        "repository_revision": "a" * 40,
        "measured_inputs": [{"path": "site/i18n.js", "sha256": "b" * 64}],
        "captures": [{"case": "coyle-desktop-keyboard", "render_sha256": "c" * 64, "capture_sha256": None}],
    }
    capture.write_hermetic_manifest(hermetic, path)
    after_hermetic = json.loads(path.read_text(encoding="utf-8"))
    assert after_hermetic["production_measurement"]["run_receipt"] == historical_receipt
    retained = historical_receipt["retained_measurement"]
    assert resolve_pointer(after_hermetic, retained["inputs_ref"]) == after_hermetic["measurement_provenance"]["inputs"]
    assert after_hermetic["measurement_provenance"]["revision"] == retained["revision"]
    assert after_hermetic["hermetic_measurement_provenance"] == {
        "revision": "a" * 40,
        "inputs": hermetic["measured_inputs"],
    }

    production = source["production_measurement"]["run_receipt"]
    production_receipt = {
        "observed_at": production["observed_at"],
        "base_url": production["origin"],
        "repository_revision": production["repository_revision"],
        "required_landed_commit": production["required_landed_commit"],
        "served_revision": production["served_revision"],
        "served_revision_after": production["served_revision_after"],
        "data_vintage": production["data_vintage"],
        "request_receipts": production["request_receipts"],
        "captures": [{**item, "capture_sha256": item["sha256"]} for item in production["captures"]],
        "failure_control": {**production["failure_control"], "capture_sha256": production["failure_control"]["sha256"]},
    }
    capture.write_production_manifest(production_receipt, path)
    after_production = json.loads(path.read_text(encoding="utf-8"))
    new_retained = after_production["production_measurement"]["run_receipt"]["retained_measurement"]
    assert new_retained["revision"] == "a" * 40
    assert resolve_pointer(after_production, new_retained["inputs_ref"]) == hermetic["measured_inputs"]
    assert after_production["hermetic_measurement_provenance"]["inputs"] == hermetic["measured_inputs"]
`;
  const result = spawnSync(
    process.env.CITYSCROLL_BROWSER_PYTHON || "python3",
    ["-c", script, ROOT],
    { cwd: ROOT, encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});

test("A4: a missing fixed case is reported rather than replaced", () => {
  assert.ok(projectConnectedHistoryJourney(ARTIFACTS, "Sixth Avenue").events.length > 0);
  const missing = clone(ARTIFACTS);
  missing.relations.relations = missing.relations.relations.filter((row) => row.family_id !== "sixth-avenue");
  assert.throws(
    () => projectConnectedHistoryJourney(missing, "Sixth Avenue"),
    /connected history unavailable for sixth-avenue/,
  );
  assert.equal(connectedHistoryCaseForQuery("Replacement corridor"), null);
});


test("external publisher activation remains bounded and local navigation remains strict", () => {
  const result = spawnSync(
    process.env.CITYSCROLL_BROWSER_PYTHON || "python3",
    ["-m", "unittest", "tests.test_documented_history_navigation.NavigationControls"],
    { cwd: ROOT, encoding: "utf8", timeout: 120_000 },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});
