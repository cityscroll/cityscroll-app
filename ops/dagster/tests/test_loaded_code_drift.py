"""The code location must not run orchestration code older than the checkout.

The daemon loads an installed copy of `ops/dagster`. A change merged to the default
branch reaches it only when the copy is re-synced and the location reloaded, so
the first step of every refresh compares the loaded package with the checkout it
just synced and stops the run when they differ. Nothing here touches a publisher,
a catalog or a bucket.
"""
from __future__ import annotations

import io
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from dagster import Failure, build_asset_context

from cityscroll_dagster import assets, runner

SOURCE = Path(runner.__file__).resolve().parent


def _write_package(root: Path, files: dict[str, str]) -> Path:
    package = root / runner.PACKAGE_RELATIVE_PATH
    for name, text in files.items():
        target = package / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")
    return package


class LoadedCodeDriftTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.workspace = self.root / "checkout"
        self.loaded = _write_package(self.root / "installed", {"assets.py": "A = 1\n", "runner.py": "R = 1\n"})
        _write_package(self.workspace, {"assets.py": "A = 1\n", "runner.py": "R = 1\n"})

    def test_identical_trees_are_current(self):
        self.assertEqual(runner.code_drift(self.workspace, self.loaded), [])
        runner.assert_loaded_code_current(self.workspace, self.loaded)

    def test_bytecode_caches_are_not_drift(self):
        cache = self.loaded / "__pycache__"
        cache.mkdir()
        (cache / "stale.py").write_text("x = 1\n", encoding="utf-8")
        self.assertEqual(runner.code_drift(self.workspace, self.loaded), [])

    def test_a_changed_source_is_refused_and_named(self):
        # The case that skipped a promotion gate: the checkout gained a step.
        (self.workspace / runner.PACKAGE_RELATIVE_PATH / "assets.py").write_text("A = 2\n", encoding="utf-8")
        with self.assertRaises(RuntimeError) as raised:
            runner.assert_loaded_code_current(self.workspace, self.loaded)
        message = str(raised.exception)
        self.assertIn("assets.py: differs from the checkout", message)
        self.assertNotIn("runner.py", message)
        self.assertIn("reload the code location", message)

    def test_added_and_removed_modules_are_refused(self):
        (self.workspace / runner.PACKAGE_RELATIVE_PATH / "new_module.py").write_text("", encoding="utf-8")
        (self.workspace / runner.PACKAGE_RELATIVE_PATH / "runner.py").unlink()
        drift = runner.code_drift(self.workspace, self.loaded)
        self.assertIn("new_module.py: in the checkout, missing from the loaded code", drift)
        self.assertIn("runner.py: in the loaded code, missing from the checkout", drift)

    def test_a_checkout_without_the_package_is_refused(self):
        empty = self.root / "empty"
        empty.mkdir()
        with self.assertRaises(RuntimeError):
            runner.assert_loaded_code_current(empty, self.loaded)

    def test_the_repository_copy_matches_itself(self):
        repo = Path(__file__).resolve().parents[3]
        self.assertEqual(runner.code_drift(repo), [])

    def test_the_command_line_reports_drift_with_a_failing_status(self):
        (self.workspace / runner.PACKAGE_RELATIVE_PATH / "assets.py").write_text("A = 2\n", encoding="utf-8")
        failed = subprocess.run(
            [sys.executable, "-m", "cityscroll_dagster.runner", str(self.workspace)],
            capture_output=True, text=True, cwd=SOURCE.parent,
        )
        self.assertNotEqual(failed.returncode, 0)
        self.assertIn("differs from the checkout", failed.stderr)


class FirstRefreshStepTest(unittest.TestCase):
    """The guard runs before any step that writes, so a stale daemon does no work."""

    def _run_asset(self, drift_error):
        calls = []
        with (
            mock.patch.object(assets, "resolve_base_repo", return_value=Path("/base")),
            mock.patch.object(assets, "resolve_staging_workspace", return_value=Path("/workspace")),
            mock.patch.object(assets, "sync_staging_worktree", return_value="d" * 40),
            mock.patch.object(assets, "assert_loaded_code_current", side_effect=drift_error),
            mock.patch.object(assets, "run_step", side_effect=lambda *a, **k: calls.append(a) or SimpleNamespace(duration_s=0.0)),
            mock.patch.object(Path, "is_file", return_value=False),
        ):
            try:
                result = assets.r2_pinned_inputs(build_asset_context())
            except Failure as error:
                return calls, error
            return calls, result

    def test_drift_stops_the_run_before_any_command(self):
        calls, outcome = self._run_asset(RuntimeError("stale"))
        self.assertIsInstance(outcome, Failure)
        self.assertFalse(outcome.allow_retries, "a retry cannot reload the code")
        self.assertIn("stale", outcome.description)
        self.assertEqual(calls, [])

    def test_current_code_proceeds_to_hydration(self):
        calls, _ = self._run_asset(None)
        self.assertEqual(len(calls), 1)
        self.assertIn("tools/hydrate_r2_inputs.mjs", calls[0][0])


if __name__ == "__main__":
    unittest.main()
