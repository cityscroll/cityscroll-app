"""cohort_procurement leaves every procurement_catalog document in the workspace.

The performance-evidence document is ignored by Git. The step rebuilds it when
the registered-contract projection is present and otherwise copies the release
the data plane serves. cohort_procurement records that result and does not
offer the group. The leaf step skips the offer when the document is absent.
"""
from __future__ import annotations

import hashlib
import json
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

from dagster import build_asset_context

from cityscroll_dagster import assets
from cityscroll_dagster.definitions import defs, full_civic_refresh_job, procurement_fast_refresh_job
from cityscroll_dagster.runner import StepResult

REPO = Path(__file__).resolve().parents[3]
BUILDER = assets.PERFORMANCE_EVIDENCE_BUILDER
OUTPUT = assets.PERFORMANCE_EVIDENCE_OUTPUT

# Public paths of the procurement_catalog members. Mirrors the Worker
# production-head map for that group (15 documents).
PROCUREMENT_CATALOG_ALIASES = {
    "agency-obligations": "site/data/agency_obligations_lookup.json",
    "agency-procurement-history": "site/data/agency_procurement_history.json",
    "agency-procurement-history-by-agency": "site/data/agency_procurement_history_by_agency.json",
    "city-record-pin-chain": "site/data/city_record_pin_chain_warehouse_lookup.json",
    "contracts-agency-filter": "site/data/money_procurement_agencies.json",
    "contracts-nycha-awarded-contracts": "site/data/nycha_awarded_contracts_snapshot.json",
    "contracts-open": "site/data/money_default_open.json",
    "contracts-open-population": "site/data/money_open_solicitations.json",
    "contracts-performance-evidence": OUTPUT,
    "contracts-registered": "site/data/analytics_registered_contracts.json",
    "contracts-resident-snapshot": "site/data/money_resident_snapshot.json",
    "ocp-awards": "site/data/ocp_awards_warehouse_lookup.json",
    "procurement-codes-naics-2022": "site/data/procurement_codes/naics-2022.json",
    "procurement-codes-nyc-commodity-directory": "site/data/procurement_codes/nyc-commodity-status.json",
    "procurement-evidence-capabilities": "site/data/procurement_evidence_capabilities.json",
}


def _served_document() -> bytes:
    return json.dumps({
        "schema": "cityscroll.analytics_performance_evidence.v1",
        "rows": [{"prime_contract_id": "SERVED-1", "evidence_state": "no-located-evidence"}],
    }).encode()


class _Plane(BaseHTTPRequestHandler):
    body = b""
    etag = ""
    status = 200

    def do_GET(self) -> None:  # noqa: N802 - http.server API
        if self.path != "/data/analytics_performance_evidence.json" or self.status != 200:
            self.send_response(404)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(self.body)))
        self.send_header("x-cityscroll-data-plane", "r2")
        self.send_header("x-cityscroll-data-release", "analytics-performance-evidence@20261219T124359Z-fixture")
        self.send_header("etag", self.etag)
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args) -> None:
        return


class ProcurementCatalogEvidenceTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.workspace = Path(self._tmp.name) / "ws"
        (self.workspace / "site/data").mkdir(parents=True)
        script = self.workspace / BUILDER
        script.parent.mkdir(parents=True, exist_ok=True)
        script.write_text("// workspace copy; the test runs the repository builder\n")
        self.served = _served_document()
        self.etag = f'"{hashlib.sha256(self.served).hexdigest()}"'
        handler = type("Plane", (_Plane,), {"body": self.served, "etag": self.etag, "status": 200})
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.handler = handler
        self.origin = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.catalog_offered = False
        self.present_at_offer: dict[str, bool] = {}

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self._tmp.cleanup()

    def _seed_other_aliases(self, *, include_contracts: bool) -> None:
        for alias, path in PROCUREMENT_CATALOG_ALIASES.items():
            if alias == "contracts-performance-evidence":
                continue
            if alias == "contracts-registered" and not include_contracts:
                continue
            target = self.workspace / path
            target.parent.mkdir(parents=True, exist_ok=True)
            if alias == "contracts-registered":
                target.write_text(json.dumps({
                    "schema": "cityscroll.analytics_registered_contracts.v1",
                    "generated_at": "2026-12-19T12:00:00Z",
                    "rows": [{"prime_contract_id": "BUILT-1", "agency": "DCA"}],
                }))
            else:
                target.write_text("{}\n")

    def _run_step(self, command, **kwargs) -> StepResult:
        argv = list(command)
        if len(argv) >= 2 and argv[1] == assets.PROCUREMENT_REBUILD_TOOL:
            receipt = self.workspace / ".artifacts/procurement-producer-rebuild-receipt.json"
            receipt.parent.mkdir(parents=True, exist_ok=True)
            receipt.write_text(json.dumps({"status": "rebuilt", "members": []}))
            return StepResult(command=command, returncode=0, duration_s=0.01, stdout_tail="", stderr_tail="")
        if len(argv) >= 2 and argv[1] == BUILDER:
            completed = subprocess.run(
                ["node", str(REPO / BUILDER), *argv[2:]],
                capture_output=True,
                text=True,
                timeout=60,
            )
            return StepResult(
                command=command,
                returncode=completed.returncode,
                duration_s=0.1,
                stdout_tail=completed.stdout[-2000:],
                stderr_tail=completed.stderr[-2000:],
            )
        return StepResult(command=command, returncode=0, duration_s=0.01, stdout_tail="", stderr_tail="")

    def _offer(self, context, workspace, env, node, group):
        self.catalog_offered = group == "procurement_catalog"
        self.present_at_offer = {
            alias: (workspace / path).is_file() for alias, path in PROCUREMENT_CATALOG_ALIASES.items()
        }
        return {"status": "staged", "members": len(PROCUREMENT_CATALOG_ALIASES)}

    def _run(self):
        env = {"CITYSCROLL_PUBLIC_ORIGIN": self.origin}
        with (
            mock.patch.object(assets, "build_refresh_env", return_value=env),
            mock.patch.object(assets, "resolve_staging_workspace", return_value=self.workspace),
            mock.patch.object(assets, "_node_bin", return_value="node"),
            mock.patch.object(assets, "run_step", side_effect=self._run_step),
            mock.patch.object(assets, "_maybe_publish_checkbook_head", return_value={"status": "noop"}) as checkbook,
            mock.patch.object(assets, "_maybe_publish_procurement_head", return_value={"status": "noop"}) as procurement,
            mock.patch.object(assets, "_maybe_publish_cohort_head", side_effect=self._offer) as catalog,
        ):
            result = next(assets.cohort_procurement(build_asset_context()))
        return result, checkbook, procurement, catalog

    def test_both_clocks_run_the_procurement_cohort(self) -> None:
        fast = defs.resolve_job_def(procurement_fast_refresh_job.name)
        full = defs.resolve_job_def(full_civic_refresh_job.name)
        self.assertTrue(fast.graph.has_node_named("cohort_procurement"))
        self.assertTrue(full.graph.has_node_named("cohort_procurement"))
        self.assertEqual(len(PROCUREMENT_CATALOG_ALIASES), 15)

    def test_both_purchasing_histories_are_rebuilt_from_the_refreshed_contracts(self) -> None:
        self._seed_other_aliases(include_contracts=True)
        with mock.patch.object(assets, "_run_cohort_builders", wraps=assets._run_cohort_builders) as builders:
            self._run()
        scripts = [argv[0] for argv in builders.call_args.args[3]]
        self.assertIn("tools/build_agency_procurement_history.mjs", scripts)
        self.assertIn("tools/build_agency_procurement_history_by_agency.mjs", scripts)

    def test_rebuilds_the_document_when_registered_contracts_are_present(self) -> None:
        self._seed_other_aliases(include_contracts=True)
        result, checkbook, procurement, catalog = self._run()
        self.assertTrue(result.metadata["performance_evidence"].value["ok"])
        self.assertEqual(result.metadata["performance_evidence"].value["mode"], "built")
        written = json.loads((self.workspace / OUTPUT).read_text())
        self.assertEqual(written["rows"][0]["prime_contract_id"], "BUILT-1")
        self.assertNotEqual((self.workspace / OUTPUT).read_bytes(), self.served)
        catalog.assert_not_called()
        self.assertFalse(self.catalog_offered)
        self.assertTrue((self.workspace / OUTPUT).is_file())
        for alias, path in PROCUREMENT_CATALOG_ALIASES.items():
            self.assertTrue((self.workspace / path).is_file(), alias)
        checkbook.assert_called_once()
        procurement.assert_called_once()
        self.assertNotIn("procurement_catalog_delivery", result.metadata)
        self.assertEqual(result.metadata["builders_failed"].value, 0)

    def test_restores_the_served_release_when_contracts_are_absent(self) -> None:
        self._seed_other_aliases(include_contracts=False)
        result, checkbook, procurement, catalog = self._run()
        self.assertEqual(result.metadata["performance_evidence"].value["mode"], "restored")
        self.assertEqual((self.workspace / OUTPUT).read_bytes(), self.served)
        catalog.assert_not_called()
        self.assertTrue((self.workspace / OUTPUT).is_file())
        self.assertFalse((self.workspace / PROCUREMENT_CATALOG_ALIASES["contracts-registered"]).is_file())
        checkbook.assert_called_once()
        procurement.assert_called_once()

    def test_a_failed_materialization_skips_only_the_catalog_offer(self) -> None:
        self._seed_other_aliases(include_contracts=False)
        self.handler.status = 404
        result, checkbook, procurement, catalog = self._run()
        self.assertFalse(result.metadata["performance_evidence"].value["ok"])
        self.assertFalse((self.workspace / OUTPUT).is_file())
        catalog.assert_not_called()
        checkbook.assert_called_once()
        procurement.assert_called_once()
        self.assertEqual(result.metadata["checkbook_delivery"].value["status"], "noop")
        self.assertEqual(result.metadata["procurement_delivery"].value["status"], "noop")
        self.assertFalse(result.metadata["performance_evidence"].value["ok"])


if __name__ == "__main__":
    unittest.main()
