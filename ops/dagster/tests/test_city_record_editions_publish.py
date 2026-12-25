"""Tests for r2_city_record_editions_publish Dagster leaf asset."""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from cityscroll_dagster import assets
from cityscroll_dagster.runner import StepResult


COMMIT = "d" * 40


class CityRecordEditionsPublishTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.workspace = Path(self._tmp.name)
        (self.workspace / ".artifacts").mkdir(parents=True, exist_ok=True)
        self.script = self.workspace / "city-record-editions-publish.mjs"
        self.script.write_text("// stub\n", encoding="utf-8")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_skips_when_publisher_script_unset(self) -> None:
        fn = assets.r2_city_record_editions_publish.op.compute_fn.decorated_fn
        with mock.patch.object(assets, "build_refresh_env", return_value={}):
            result = fn(mock.MagicMock())
        self.assertFalse(result.metadata["published"].value)
        self.assertEqual(result.metadata["reason"], "publisher_script_not_configured")

    def test_raises_when_publisher_refuses(self) -> None:
        fn = assets.r2_city_record_editions_publish.op.compute_fn.decorated_fn
        env = {
            "CITYSCROLL_CITY_RECORD_EDITIONS_PUBLISHER_SCRIPT": str(self.script),
            "CITYSCROLL_R2_PUBLISH_BUCKET": "cityscroll-data",
            "CITYSCROLL_WAREHOUSE_ROOT": str(self.workspace / "wh"),
        }

        def fake_run_step(cmd, **kwargs):
            summary_path = Path(cmd[cmd.index("--summary-out") + 1])
            summary_path.parent.mkdir(parents=True, exist_ok=True)
            summary_path.write_text(json.dumps({"ok": False, "agency_year": {"reason": "frozen_edition"}}), encoding="utf-8")
            raise RuntimeError("Command failed")

        with (
            mock.patch.object(assets, "build_refresh_env", return_value=env),
            mock.patch.object(assets, "_resolve_producer_commit", return_value=COMMIT),
            mock.patch.object(assets, "resolve_staging_workspace", return_value=self.workspace),
            mock.patch.object(assets, "run_step", side_effect=fake_run_step),
            self.assertRaisesRegex(RuntimeError, "Command failed"),
        ):
            fn(mock.MagicMock())

    def test_publishes_both_datasets_when_staging_succeeds(self) -> None:
        fn = assets.r2_city_record_editions_publish.op.compute_fn.decorated_fn
        env = {
            "CITYSCROLL_CITY_RECORD_EDITIONS_PUBLISHER_SCRIPT": str(self.script),
            "CITYSCROLL_R2_PUBLISH_BUCKET": "cityscroll-data",
            "CITYSCROLL_R2_PUBLISH_CHANNEL": "production",
            "CITYSCROLL_WAREHOUSE_ROOT": str(self.workspace / "wh"),
        }
        calls = []

        def fake_run_step(cmd, **kwargs):
            calls.append(list(cmd))
            if "--summary-out" in cmd:
                summary_path = Path(cmd[cmd.index("--summary-out") + 1])
                summary_path.parent.mkdir(parents=True, exist_ok=True)
                summary_path.write_text(
                    json.dumps({"ok": True, "source_read_on": "2026-12-24"}),
                    encoding="utf-8",
                )
            if "--receipt-out" in cmd:
                receipt_path = Path(cmd[cmd.index("--receipt-out") + 1])
                ds = cmd[cmd.index("--dataset") + 1]
                receipt_path.write_text(
                    json.dumps({"dataset_id": ds, "release_id": f"{ds}-rel-1"}),
                    encoding="utf-8",
                )
            return StepResult(command=cmd, returncode=0, duration_s=0.1, stdout_tail="", stderr_tail="")

        with (
            mock.patch.object(assets, "build_refresh_env", return_value=env),
            mock.patch.object(assets, "_resolve_producer_commit", return_value=COMMIT),
            mock.patch.object(assets, "resolve_staging_workspace", return_value=self.workspace),
            mock.patch.object(assets, "_require_owner_epoch"),
            mock.patch.object(assets, "run_step", side_effect=fake_run_step),
        ):
            result = fn(mock.MagicMock())

        self.assertTrue(result.metadata["published"].value)
        self.assertEqual(result.metadata["build_commit"], COMMIT)
        self.assertEqual(len(calls), 3)
        self.assertIn("--soda-delta", calls[0])
        self.assertEqual(calls[1][calls[1].index("--dataset") + 1], "agency-year-in-review")
        self.assertEqual(calls[1][calls[1].index("--path") + 1], "site/data/agency-year-in-review")
        self.assertEqual(calls[2][calls[2].index("--dataset") + 1], "vendor-paths")
        self.assertEqual(calls[2][calls[2].index("--path") + 1], "site/data/vendor-paths")
        self.assertEqual(
            result.metadata["releases"].value,
            {"agency-year-in-review": "agency-year-in-review-rel-1", "vendor-paths": "vendor-paths-rel-1"},
        )


if __name__ == "__main__":
    unittest.main()
