"""Unit tests for the opt-in Land fenced R2 publisher hook in cohort_land_use."""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from dagster import Failure, build_asset_context

from cityscroll_dagster import assets
from cityscroll_dagster.runner import StepResult
try:
    from snapshot_fixture import commit_snapshot
except ImportError:  # run as `python -m unittest tests.<module>`
    from tests.snapshot_fixture import commit_snapshot


class LandPublisherHookTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="land-pub-hook-"))
        self.workspace = self.tmp / "workspace"
        (self.workspace / "site/data").mkdir(parents=True, exist_ok=True)
        for rel in (
            "tools/refresh_linked_land_generation.mjs",
            "tools/build_land_project_map_points.mjs",
            "tools/build_land_authority_summary.mjs",
        ):
            target = self.workspace / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("// stub\n", encoding="utf-8")

    def tearDown(self) -> None:
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _run_cohort(self, *, fail_builder: bool = False, extra_env: dict[str, str] | None = None,
                    tags: dict[str, str] | None = None, script_behavior=None):
        recorded: list[list[str]] = []

        def fake_run_step(command, **kwargs):
            recorded.append(list(command))
            if len(command) >= 2 and command[1].endswith("land-publish.mjs") and script_behavior is not None:
                return script_behavior(command, **kwargs)
            if fail_builder and any("build_land_project_map_points" in part for part in command):
                return StepResult(command=list(command), returncode=1, duration_s=0.1, stdout_tail="", stderr_tail="boom")
            return StepResult(command=list(command), returncode=0, duration_s=0.1, stdout_tail="", stderr_tail="")

        env = {"CITYSCROLL_NODE_BIN": "node"}
        if extra_env:
            env.update(extra_env)

        ctx = build_asset_context(run_tags=tags or {})
        with (
            mock.patch.object(assets, "resolve_staging_workspace", return_value=self.workspace),
            mock.patch.object(assets, "build_refresh_env", return_value=env),
            mock.patch.object(assets, "run_step", side_effect=fake_run_step),
        ):
            res = assets.cohort_land_use(ctx)
        return res, recorded

    def test_skipped_when_unconfigured_or_when_builder_failed(self) -> None:
        res, recorded = self._run_cohort()
        self.assertEqual(res.metadata["land_delivery"].value, {})
        self.assertEqual(len(recorded), 3)

        script = self.tmp / "data" / "land-publish.mjs"
        script.parent.mkdir(exist_ok=True)
        script.write_text("// stub\n", encoding="utf-8")
        snapshot = commit_snapshot(script)
        state_dir = self.tmp / "state"
        state_dir.mkdir()
        (state_dir / "ledger.sqlite").write_text("", encoding="utf-8")

        res_failed, recorded_failed = self._run_cohort(
            fail_builder=True,
            extra_env={
                "CITYSCROLL_LAND_PUBLISHER_SCRIPT": str(script),
                "CITYSCROLL_DATA_STATE_DIR": str(state_dir),
                "CITYSCROLL_DATA_REVISION": snapshot,
            },
        )
        self.assertEqual(res_failed.metadata["land_delivery"].value, {})
        self.assertFalse(any("land-publish.mjs" in " ".join(c) for c in recorded_failed))

    def test_invoked_when_configured_and_builders_pass(self) -> None:
        script = self.tmp / "data" / "land-publish.mjs"
        script.parent.mkdir(exist_ok=True)
        script.write_text("// stub\n", encoding="utf-8")
        snapshot = commit_snapshot(script)
        state_dir = self.tmp / "state"
        state_dir.mkdir()
        (state_dir / "ledger.sqlite").write_text("", encoding="utf-8")

        def ok_publish(command, **kwargs):
            receipt_idx = command.index("--receipt-out") + 1
            Path(command[receipt_idx]).write_text(json.dumps({
                "ok": True,
                "group_id": "20261218T120000Z-land123",
                "generation": 1,
                "epoch": 2,
                "content_id": "fnv1a32:64398440:243",
                "vintage": "2026-12-18T12:00:00.000Z",
                "run_key": "manual-land-test01",
                "admission": "manual",
            }), encoding="utf-8")
            return StepResult(command=list(command), returncode=0, duration_s=0.2, stdout_tail="", stderr_tail="")

        res, recorded = self._run_cohort(
            extra_env={
                "CITYSCROLL_LAND_PUBLISHER_SCRIPT": str(script),
                "CITYSCROLL_DATA_STATE_DIR": str(state_dir),
                "CITYSCROLL_DATA_REVISION": snapshot,
            },
            tags={"cityscroll/admission": "manual", "cityscroll/land_run_key": "manual-land-test01"},
            script_behavior=ok_publish,
        )
        pub_cmds = [c for c in recorded if len(c) >= 2 and c[1] == str(script)]
        self.assertEqual(len(pub_cmds), 1)
        cmd = pub_cmds[0]
        self.assertIn("--installed", cmd)
        self.assertIn(str(self.workspace / "site/data/land_project_catalog.json"), cmd)
        self.assertIn(str(self.workspace / "site/data/zap_projects_warehouse_lookup.json"), cmd)
        self.assertIn(str(self.workspace / "site/data/land_default_ulurp.json"), cmd)
        self.assertEqual(res.metadata["land_delivery"].value["generation"], 1)
        self.assertEqual(res.metadata["land_delivery"].value["epoch"], 2)

    def test_refusal_disables_retries_while_crash_raises_runtime_error(self) -> None:
        script = self.tmp / "data" / "land-publish.mjs"
        script.parent.mkdir(exist_ok=True)
        script.write_text("// stub\n", encoding="utf-8")
        snapshot = commit_snapshot(script)
        state_dir = self.tmp / "state"
        state_dir.mkdir()
        (state_dir / "ledger.sqlite").write_text("", encoding="utf-8")
        env = {
            "CITYSCROLL_LAND_PUBLISHER_SCRIPT": str(script),
            "CITYSCROLL_DATA_STATE_DIR": str(state_dir),
            "CITYSCROLL_DATA_REVISION": snapshot,
        }

        refused = json.dumps({"schema": "cityscroll.land_installed_publisher.v1", "ok": False, "status": "refused", "code": "stale"})
        with self.assertRaises(Failure) as raised:
            self._run_cohort(
                extra_env=env,
                tags={"dagster/schedule_name": "full_civic_12h_schedule"},
                script_behavior=lambda cmd, **kw: StepResult(cmd, 1, 0.2, refused, ""),
            )
        self.assertFalse(raised.exception.allow_retries)

        with self.assertRaises(RuntimeError) as crash:
            self._run_cohort(
                extra_env=env,
                script_behavior=lambda cmd, **kw: StepResult(cmd, 1, 0.2, "Segmentation fault", ""),
            )
        self.assertNotIsInstance(crash.exception, Failure)


if __name__ == "__main__":
    unittest.main()
