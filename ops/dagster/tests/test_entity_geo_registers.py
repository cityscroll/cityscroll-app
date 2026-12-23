"""The entity_geo cohort step leaves every register its publisher stages in the workspace.

The IRS exempt-organization register is ignored by Git and is not in any
pinned input, and the serve-lookup refresh can rebuild it only from an acquired
IRS file that the scheduled refresh does not download. These tests run the real
served-register hydrator against a local stand-in for the data plane and check
that every entity_geo alias exists when the fenced publisher is offered the
workspace.
"""
from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import tempfile
import threading
import unittest
from types import SimpleNamespace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

from dagster import build_asset_context

from cityscroll_dagster import assets
from cityscroll_dagster.runner import StepResult

REPO = Path(__file__).resolve().parents[3]
HYDRATOR = "tools/hydrate_served_register_release.mjs"
SERVE_REFRESH = "ops/first-class-refresh/refresh-warehouse-serve-lookups.mjs"

# The entity_geo member aliases the installed cohort publisher reads from the
# workspace. The Worker's production-head map is the in-repository mirror.
ENTITY_GEO_ALIASES = {
    "doing-business": "site/data/doing_business_warehouse_lookup.json",
    "dos-entities": "site/data/dos_entities_vendor_lookup.json",
    "irs-eo-bmf-ny": "site/data/irs_eo_bmf_ny/manifest.json",
    "nyc-sca-prequalified-firms": "site/data/nyc_sca_prequalified_firms/manifest.json",
    "nys-dol-contractor-registry": "site/data/nys_dol_contractor_registry/manifest.json",
    "sbs-certified-businesses": "site/data/sbs_certified_businesses.json",
}

REGISTERS = {
    "irs_eo_bmf_ny": ("irs-eo-bmf-ny", "20261210T234710Z-44c383b7aaad", "2026-12-10T23:16:39.966Z"),
    "nys_dol_contractor_registry": ("nys-dol-contractor-registry", "20261215T125235Z-ecdf105e64d4", "2026-12-15T12:00:00.000Z"),
    "nyc_sca_prequalified_firms": ("nyc-sca-prequalified-firms", "20261215T125300Z-0a1b2c3d4e5f", "2026-12-15T12:00:00.000Z"),
}


def _served_tree() -> dict[str, tuple[bytes, str]]:
    """Public path -> (bytes, release header) for a compact served release of each register."""
    tree: dict[str, tuple[bytes, str]] = {}
    for register, (dataset_id, release_id, collected_at) in REGISTERS.items():
        release = f"{dataset_id}@{release_id}"
        shards = []
        for kind in ("ein", "stem"):
            body = json.dumps({"register": register, "kind": kind, "rows": [{"k": kind}]}).encode()
            name = f"{kind}-00.json"
            shards.append({
                "path": name,
                "kind": kind,
                "bucket": "00",
                "rows": 1,
                "bytes": len(body),
                "sha256": hashlib.sha256(body).hexdigest(),
            })
            tree[f"/data/{register}/{name}"] = (body, release)
        manifest = {
            "schema": "cityscroll.register_shards_manifest.v1",
            "register": register,
            "collected_at": collected_at,
            "row_count": 2,
            "bucket_count": 1,
            "shards": shards,
        }
        tree[f"/data/{register}/manifest.json"] = (json.dumps(manifest).encode(), release)
    return tree


class _DataPlane(BaseHTTPRequestHandler):
    tree: dict[str, tuple[bytes, str]] = {}

    def do_GET(self) -> None:  # noqa: N802 - http.server API
        hit = self.tree.get(self.path)
        if hit is None:
            self.send_response(404)
            self.end_headers()
            return
        body, release = hit
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.send_header("x-cityscroll-data-plane", "r2")
        self.send_header("x-cityscroll-data-release", release)
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args) -> None:
        return


class EntityGeoRegisterTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        root = Path(self._tmp.name)
        self.workspace = root / "ws"
        (self.workspace / "site/data").mkdir(parents=True)
        # The cohort runner skips scripts absent from the workspace; the real
        # hydrator runs from the repository (see _run_step).
        for argv in assets.ENTITY_GEO_COHORT_BUILDERS:
            script = self.workspace / argv[0]
            script.parent.mkdir(parents=True, exist_ok=True)
            script.write_text("// workspace placeholder\n")
        self.tree = _served_tree()
        handler = type("Plane", (_DataPlane,), {"tree": self.tree})
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.origin = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.commands: list[list[str]] = []
        self.offered: dict[str, bool] = {}

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self._tmp.cleanup()

    def _seed_checkout_inputs(self) -> None:
        """Tracked and pinned aliases arrive with the checkout and r2_pinned_inputs."""
        dos = self.workspace / ENTITY_GEO_ALIASES["dos-entities"]
        shutil.copyfile(REPO / ENTITY_GEO_ALIASES["dos-entities"], dos)
        sbs = self.workspace / ENTITY_GEO_ALIASES["sbs-certified-businesses"]
        sbs.write_text(json.dumps({"schema": "cityscroll.sbs_certified_businesses.v1"}))

    def _run_step(self, command: list[str], **kwargs) -> StepResult:
        argv = list(command[1:])
        self.commands.append(argv)
        if argv and argv[0] == HYDRATOR:
            completed = subprocess.run(
                ["node", str(REPO / HYDRATOR), *argv[1:], "--source-dir", str(self.workspace), "--origin", self.origin],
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
        if argv and argv[0] == "tools/build_doing_business_warehouse_lookup.mjs":
            (self.workspace / ENTITY_GEO_ALIASES["doing-business"]).write_text("{}")
        return StepResult(command=command, returncode=0, duration_s=0.1, stdout_tail="", stderr_tail="")

    def _offer(self, context, workspace, env, node, group):
        self.offered = {alias: (workspace / path).is_file() for alias, path in ENTITY_GEO_ALIASES.items()}
        return {"status": "noop", "code": "test"}

    def _run_cohort(self):
        with (
            mock.patch.object(assets, "build_refresh_env", return_value={}),
            mock.patch.object(assets, "resolve_staging_workspace", return_value=self.workspace),
            mock.patch.object(assets, "_node_bin", return_value="node"),
            mock.patch.object(assets, "run_step", side_effect=self._run_step),
        ):
            return assets.cohort_entity_geo_lookup(build_asset_context())

    def _run_publish(self, metadata):
        run_id = "r" * 32
        context = SimpleNamespace(
            instance=SimpleNamespace(
                get_latest_materialization_event=lambda key: SimpleNamespace(
                    run_id=run_id,
                    asset_materialization=SimpleNamespace(metadata=metadata),
                )
            ),
            run=SimpleNamespace(run_id=run_id),
            log=mock.Mock(),
        )
        with (
            mock.patch.object(assets, "build_refresh_env", return_value={}),
            mock.patch.object(assets, "resolve_staging_workspace", return_value=self.workspace),
            mock.patch.object(assets, "_node_bin", return_value="node"),
            mock.patch.object(assets, "_maybe_publish_cohort_head", side_effect=self._offer) as publish,
        ):
            outcome = assets.cohort_entity_geo_publish.op.compute_fn.decorated_fn(context)
        return outcome, publish

    def test_registers_are_restored_before_the_serve_lookup_refresh(self) -> None:
        scripts = [argv[0] for argv in assets.ENTITY_GEO_COHORT_BUILDERS]
        refresh_at = scripts.index(SERVE_REFRESH)
        hydrations = [argv for argv in assets.ENTITY_GEO_COHORT_BUILDERS[:refresh_at] if argv[0] == HYDRATOR]
        named = [argv[i + 1] for argv in hydrations for i, token in enumerate(argv) if token == "--register"]
        self.assertEqual(sorted(named), sorted(REGISTERS))
        irs = next(argv for argv in hydrations if "irs_eo_bmf_ny" in argv)
        self.assertNotIn("--only-missing", irs, "the IRS register always follows the served release")

    def test_cohort_step_leaves_every_entity_geo_alias_present(self) -> None:
        self._seed_checkout_inputs()
        result = self._run_cohort()
        self.assertEqual(result.metadata["builders_failed"].value, 0, result.metadata["failures"].value)
        _, publish = self._run_publish(result.metadata)
        publish.assert_called_once()
        missing = [alias for alias, present in self.offered.items() if not present]
        self.assertEqual(missing, [], f"entity_geo aliases absent when the publisher ran: {missing}")

    def test_cohort_prepares_the_served_sbs_directory_before_offering_it(self) -> None:
        self._seed_checkout_inputs()
        result = self._run_cohort()
        self.assertIn("tools/refresh_published_source_acquisitions.mjs", [argv[0] for argv in self.commands])
        _, publish = self._run_publish(result.metadata)
        publish.assert_called_once()

    def test_irs_register_equals_the_served_release(self) -> None:
        self._seed_checkout_inputs()
        self._run_cohort()
        register_dir = self.workspace / "site/data/irs_eo_bmf_ny"
        served = {path: body for path, (body, _) in self.tree.items() if path.startswith("/data/irs_eo_bmf_ny/")}
        self.assertEqual(sorted(p.name for p in register_dir.iterdir()), sorted(Path(p).name for p in served))
        for path, body in served.items():
            self.assertEqual((register_dir / Path(path).name).read_bytes(), body, path)

    def test_unreadable_served_register_withholds_publication(self) -> None:
        self._seed_checkout_inputs()
        del self.tree["/data/irs_eo_bmf_ny/manifest.json"]
        result = self._run_cohort()
        self.assertEqual(result.metadata["builders_failed"].value, 1)
        failures = result.metadata["failures"].value
        self.assertTrue(any(HYDRATOR in row["script"] and "irs_eo_bmf_ny" in row["script"] for row in failures), failures)
        outcome, publish = self._run_publish(result.metadata)
        publish.assert_not_called()
        self.assertEqual(outcome.metadata["status"], "skipped")


if __name__ == "__main__":
    unittest.main()
