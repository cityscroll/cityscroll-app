"""The installed Dagster copy syncs transactionally and stays idempotent.

Fixtures model a synced checkout beside an installed `ops/dagster` copy. No
Dagster process or network endpoint is contacted; the active-run probe, reload,
load verification, and package reinstall are injected so every failure path can
be exercised against a real copied tree.
"""
from __future__ import annotations

import io
import json
import os
import socketserver
import tempfile
import threading
import unittest
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

from cityscroll_dagster import installed_sync, runner


def _write_files(root: Path, files: dict[str, str]) -> None:
    for name, text in files.items():
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")


def _dagster_files(assets: str = "ASSET_VERSION = 1\n", pyproject: str = "[project]\nname = 'cityscroll-dagster'\n") -> dict[str, str]:
    return {
        "pyproject.toml": pyproject,
        "README.md": "Dagster orchestration\n",
        "cityscroll_dagster/__init__.py": '"""CityScroll Dagster orchestration package."""\n',
        "cityscroll_dagster/assets.py": assets,
        "cityscroll_dagster/runner.py": "RUNNER_VERSION = 1\n",
    }


class InstalledCodeSyncTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.workspace = self.root / "checkout"
        self.installed = self.root / "installed" / "ops" / "dagster"
        _write_files(self.workspace / installed_sync.OPS_RELATIVE_PATH, _dagster_files())
        _write_files(self.installed, _dagster_files())
        self.reinstalled: list[Path] = []
        self.reloads = 0
        self.verifications = 0

    def _sync(self, **overrides):
        calls = {
            "active_runs": lambda: [],
            "reload": self._reload,
            "verify": self._verify,
            "reinstall": self._reinstall,
        }
        calls.update(overrides)
        args = {key: calls[key] for key in ("active_runs", "reload", "verify", "reinstall")}
        args.update({key: value for key, value in overrides.items() if key not in args})
        return installed_sync.sync_installed_code(self.workspace, self.installed, **args)

    def _reload(self):
        self.reloads += 1

    def _verify(self):
        self.verifications += 1

    def _reinstall(self, root: Path):
        self.reinstalled.append(Path(root))

    def _installed_assets(self):
        return (self.installed / "cityscroll_dagster" / "assets.py").read_text(encoding="utf-8")

    def _change_checkout_assets(self, text: str = "ASSET_VERSION = 2\n") -> None:
        package = self.workspace / installed_sync.OPS_RELATIVE_PATH
        (package / "cityscroll_dagster" / "assets.py").write_text(text, encoding="utf-8")

    def test_identical_trees_are_a_no_op_and_do_not_probe_or_reload(self):
        probed = []
        result = self._sync(active_runs=lambda: probed.append(True) or [])
        self.assertEqual(result.status, "current")
        self.assertEqual(result.drift_before, ())
        self.assertEqual(probed, [])
        self.assertEqual(self.reloads, 0)
        self.assertFalse((self.installed.parent / "dagster-backups").exists())

    def test_changed_assets_sync_copy_reload_and_leave_no_drift(self):
        self._change_checkout_assets()
        # Source caches and egg-info must not be copied into the installed tree.
        source = self.workspace / installed_sync.OPS_RELATIVE_PATH
        _write_files(source, {
            "cityscroll_dagster/__pycache__/ignored.pyc": "cache",
            "cityscroll_dagster.egg-info/PKG-INFO": "metadata",
        })
        result = self._sync()
        self.assertEqual(result.status, "updated")
        self.assertEqual(result.drift_after, ())
        self.assertEqual(runner.code_drift(self.workspace, self.installed / "cityscroll_dagster"), [])
        self.assertEqual(self._installed_assets(), "ASSET_VERSION = 2\n")
        self.assertEqual(self.reloads, 1)
        self.assertEqual(self.verifications, 1)
        self.assertEqual(self.reinstalled, [])
        self.assertIsNotNone(result.backup)
        self.assertRegex(result.backup.name, r"^\d{8}T\d{6}Z$")
        self.assertEqual(
            (result.backup / "cityscroll_dagster" / "assets.py").read_text(encoding="utf-8"),
            "ASSET_VERSION = 1\n",
        )
        self.assertFalse((self.installed / "cityscroll_dagster" / "__pycache__").exists())
        self.assertFalse((self.installed / "cityscroll_dagster.egg-info").exists())

    def test_removed_module_is_removed_from_the_installed_copy(self):
        (self.workspace / installed_sync.OPS_RELATIVE_PATH / "cityscroll_dagster" / "obsolete.py").write_text(
            "OBSOLETE = True\n", encoding="utf-8",
        )
        self._sync()
        self.assertTrue((self.installed / "cityscroll_dagster" / "obsolete.py").exists())
        (self.workspace / installed_sync.OPS_RELATIVE_PATH / "cityscroll_dagster" / "obsolete.py").unlink()
        result = self._sync()
        self.assertEqual(result.status, "updated")
        self.assertFalse((self.installed / "cityscroll_dagster" / "obsolete.py").exists())

    def test_dependency_metadata_change_reinstalls_the_package(self):
        self._change_checkout_assets()
        source = self.workspace / installed_sync.OPS_RELATIVE_PATH
        (source / "pyproject.toml").write_text(
            "[project]\nname = 'cityscroll-dagster'\ndependencies = ['dagster>=1.10.0']\n",
            encoding="utf-8",
        )
        result = self._sync()
        self.assertEqual(result.status, "updated")
        self.assertTrue(result.reinstalled)
        self.assertEqual(self.reinstalled, [self.installed])

    def test_dependency_metadata_change_alone_syncs_and_reinstalls(self):
        source = self.workspace / installed_sync.OPS_RELATIVE_PATH
        (source / "pyproject.toml").write_text(
            "[project]\nname = 'cityscroll-dagster'\ndependencies = ['dagster>=1.10.0']\n",
            encoding="utf-8",
        )
        result = self._sync()
        self.assertEqual(result.status, "updated")
        self.assertEqual(result.drift_before, ())
        self.assertTrue(result.reinstalled)
        self.assertEqual(self.reinstalled, [self.installed])
        self.assertEqual(
            (self.installed / "pyproject.toml").read_text(encoding="utf-8"),
            (source / "pyproject.toml").read_text(encoding="utf-8"),
        )

    def test_active_run_defers_without_touching_the_installed_copy(self):
        self._change_checkout_assets()
        before = self._installed_assets()
        result = self._sync(active_runs=lambda: [
            {"jobName": "procurement_fast_refresh_job", "status": "STARTED", "runId": "run-1"},
        ])
        self.assertEqual(result.status, "busy")
        self.assertEqual(result.active_runs, ("procurement_fast_refresh_job (STARTED)",))
        self.assertIn("differs from the checkout", "\n".join(result.drift_before))
        self.assertEqual(self._installed_assets(), before)
        self.assertEqual(self.reloads, 0)
        self.assertFalse((self.installed.parent / "dagster-backups").exists())

    def test_failed_load_restores_the_previous_copy_and_reloads_it(self):
        self._change_checkout_assets()
        old_backup_copy = {
            name: (self.installed / name).read_text(encoding="utf-8")
            for name in ("pyproject.toml", "cityscroll_dagster/assets.py")
        }

        def failed_verify():
            self.verifications += 1
            raise RuntimeError("cityscroll_refresh loadStatus ERROR")

        with self.assertRaises(RuntimeError) as raised:
            self._sync(verify=failed_verify)
        message = str(raised.exception)
        self.assertIn("Installed Dagster code sync failed", message)
        self.assertIn("cityscroll_refresh loadStatus ERROR", message)
        self.assertIn("Restored the previous installed copy", message)
        self.assertEqual(self.reloads, 2, "reload new code, then reload the restored copy")
        for name, expected in old_backup_copy.items():
            self.assertEqual((self.installed / name).read_text(encoding="utf-8"), expected)
        self.assertEqual(
            runner.code_drift(self.workspace, self.installed / "cityscroll_dagster"),
            ["assets.py: differs from the checkout"],
        )

    def test_reinstall_failure_also_restores_the_previous_copy(self):
        self._change_checkout_assets()
        (self.workspace / installed_sync.OPS_RELATIVE_PATH / "pyproject.toml").write_text(
            "[project]\nname = 'cityscroll-dagster'\ndependencies = ['dagster>=1.10.0']\n",
            encoding="utf-8",
        )

        def failed_reinstall(_root):
            raise RuntimeError("dependency resolution failed")

        with self.assertRaises(RuntimeError) as raised:
            self._sync(reinstall=failed_reinstall)
        self.assertIn("dependency resolution failed", str(raised.exception))
        self.assertEqual(self.reloads, 1, "the old copy is reloaded without loading new code")
        self.assertEqual(self._installed_assets(), "ASSET_VERSION = 1\n")

    def test_running_twice_is_a_no_op(self):
        self._change_checkout_assets()
        first = self._sync()
        self.assertEqual(first.status, "updated")
        backups_after_first = installed_sync._list_backups(first.backup.parent)
        reloads_after_first = self.reloads
        second = self._sync()
        self.assertEqual(second.status, "current")
        self.assertEqual(self.reloads, reloads_after_first)
        self.assertEqual(installed_sync._list_backups(first.backup.parent), backups_after_first)

    def test_backups_beyond_the_last_few_are_pruned(self):
        backup_root = self.installed.parent / "dagster-backups"
        for stamp in (
            "20260101T000000Z",
            "20260102T000000Z",
            "20260103T000000Z",
            "20260104T000000Z",
        ):
            (backup_root / stamp).mkdir(parents=True)
        self._change_checkout_assets()
        result = self._sync(now=datetime(2026, 12, 18, 16, 45, tzinfo=timezone.utc), keep_backups=3)
        self.assertEqual(result.status, "updated")
        remaining = [path.name for path in installed_sync._list_backups(backup_root)]
        self.assertEqual(
            remaining,
            ["20260103T000000Z", "20260104T000000Z", "20261218T164500Z"],
        )

    def test_active_run_refuses_checkout_sync_before_touching_git(self):
        synced = []
        result = self._sync(
            sync_checkout=True,
            active_runs=lambda: [{"jobName": "full_civic_refresh_job", "status": "QUEUED"}],
            sync_fn=lambda *args, **kwargs: synced.append(True) or "0" * 40,
        )
        self.assertEqual(result.status, "busy")
        self.assertEqual(synced, [])

    def test_sync_checkout_runs_before_comparing_the_installed_copy(self):
        events = []

        def fake_sync(base_repo, workspace, env=None):
            events.append(("sync", workspace))
            self._change_checkout_assets()
            return "a" * 40

        result = self._sync(sync_checkout=True, sync_fn=fake_sync)
        self.assertEqual(result.status, "updated")
        self.assertEqual(events, [("sync", self.workspace)])
        self.assertEqual(runner.code_drift(self.workspace, self.installed / "cityscroll_dagster"), [])

    def test_one_invocation_syncs_against_graphql_with_two_loaded_locations(self):
        queries: list[str] = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                query = json.loads(self.rfile.read(length) or b"{}").get("query", "")
                queries.append(query)
                if "ActiveRuns" in query:
                    payload = {"data": {"runsOrError": {"__typename": "Runs", "results": []}}}
                elif "WorkspaceLocations" in query:
                    payload = {"data": {"workspaceOrError": {
                        "__typename": "Workspace",
                        "locationEntries": [
                            {"name": "cityscroll_refresh", "loadStatus": "LOADED"},
                            {"name": "cityscroll_warehouse", "loadStatus": "LOADED"},
                        ],
                    }}}
                else:
                    payload = {"errors": [{"message": "unexpected query"}]}
                body = json.dumps(payload).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        class Server(ThreadingHTTPServer):
            def server_bind(self):
                # Avoid a reverse-DNS lookup in HTTPServer.server_bind on CI/offline hosts.
                socketserver.TCPServer.server_bind(self)
                host, port = self.server_address[:2]
                self.server_name = str(host)
                self.server_port = port

        server = Server(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_address[1]}"
            self._change_checkout_assets()
            environment = dict(os.environ, CITYSCROLL_DAGSTER_RELOAD_COMMAND="true")
            result = installed_sync.sync_installed_code(
                self.workspace,
                self.installed,
                dagster_url=url,
                env=environment,
            )
        finally:
            server.shutdown()
            server.server_close()
        self.assertEqual(result.status, "updated")
        self.assertEqual(result.drift_after, ())
        self.assertEqual(runner.code_drift(self.workspace, self.installed / "cityscroll_dagster"), [])
        self.assertTrue(any("ActiveRuns" in query for query in queries))
        self.assertTrue(any("WorkspaceLocations" in query for query in queries))
        self.assertEqual(self.reloads, 0, "the configured reload command replaced the local reload")

    def test_cli_reports_current_without_contacting_dagster(self):
        stdout = io.StringIO()
        with redirect_stdout(stdout):
            code = installed_sync.main([
                "--installed-dir", str(self.installed),
                "--workspace", str(self.workspace),
            ])
        self.assertEqual(code, 0)
        self.assertIn("already matches", stdout.getvalue())

    def test_cli_reports_failure_loudly_with_nonzero_status(self):
        self._change_checkout_assets()
        stderr = io.StringIO()
        with (
            mock.patch.object(installed_sync, "active_refresh_runs", return_value=[]),
            mock.patch.object(installed_sync, "reload_code_location"),
            mock.patch.object(
                installed_sync, "verify_code_locations_loaded",
                side_effect=RuntimeError("webserver refused the new code"),
            ),
            redirect_stderr(stderr),
        ):
            code = installed_sync.main([
                "--installed-dir", str(self.installed),
                "--workspace", str(self.workspace),
            ])
        self.assertEqual(code, 1)
        self.assertIn("webserver refused the new code", stderr.getvalue())
        self.assertEqual(self._installed_assets(), "ASSET_VERSION = 1\n")


class DagsterGraphQLProbeTest(unittest.TestCase):
    def test_active_runs_query_returns_queued_and_running_runs(self):
        queries = []

        def request(query):
            queries.append(query)
            return {"runsOrError": {
                "__typename": "Runs",
                "results": [{"runId": "r1", "status": "STARTED", "jobName": "procurement_fast_refresh_job"}],
            }}

        runs = installed_sync.active_refresh_runs(request=request)
        self.assertEqual(runs, [{
            "runId": "r1", "status": "STARTED", "jobName": "procurement_fast_refresh_job",
        }])
        self.assertIn("QUEUED", queries[0])
        self.assertIn("STARTED", queries[0])

    def test_verify_requires_every_code_location_loaded(self):
        response = {"workspaceOrError": {
            "__typename": "Workspace",
            "locationEntries": [
                {"name": "cityscroll_refresh", "loadStatus": "LOADED"},
                {"name": "cityscroll_warehouse", "loadStatus": "LOADED"},
            ],
        }}
        locations = installed_sync.verify_code_locations_loaded(
            "http://dagster.invalid", request=lambda _query: response, timeout_s=0,
        )
        self.assertEqual(len(locations), 2)
        self.assertTrue(installed_sync.code_locations_loaded(locations)[0])

    def test_verify_fails_when_a_location_is_not_loaded(self):
        response = {"workspaceOrError": {
            "__typename": "Workspace",
            "locationEntries": [
                {"name": "cityscroll_refresh", "loadStatus": "LOADED"},
                {"name": "cityscroll_warehouse", "loadStatus": "ERROR"},
            ],
        }}
        loaded, problem = installed_sync.code_locations_loaded(
            installed_sync.workspace_code_locations(request=lambda _query: response),
        )
        self.assertFalse(loaded)
        self.assertIn("cityscroll_warehouse: ERROR", problem)
        with self.assertRaises(RuntimeError) as raised:
            installed_sync.verify_code_locations_loaded(
                "http://dagster.invalid", request=lambda _query: response, timeout_s=0,
            )
        self.assertIn("did not load", str(raised.exception))

    def test_verify_retries_until_the_webserver_answers_after_restart(self):
        responses = iter([
            {"workspaceOrError": {"__typename": "Workspace", "locationEntries": []}},
            {"workspaceOrError": {
                "__typename": "Workspace",
                "locationEntries": [{"name": "cityscroll_refresh", "loadStatus": "LOADED"}],
            }},
        ])
        sleeps = []
        locations = installed_sync.verify_code_locations_loaded(
            "http://dagster.invalid",
            request=lambda _query: next(responses),
            timeout_s=10,
            interval_s=1,
            clock=lambda: 0,
            sleep=sleeps.append,
        )
        self.assertEqual(locations, [{"name": "cityscroll_refresh", "loadStatus": "LOADED"}])
        self.assertEqual(sleeps, [1])

    def test_invalid_graphql_workspace_reports_the_error(self):
        response = {"workspaceOrError": {"__typename": "PythonError", "message": "broken workspace"}}
        with self.assertRaises(RuntimeError) as raised:
            installed_sync.workspace_code_locations(request=lambda _query: response)
        self.assertIn("broken workspace", str(raised.exception))


if __name__ == "__main__":
    unittest.main()
