"""Tests for the r2_bid_openings_publish Dagster asset, its job and its schedule."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from dagster import DefaultScheduleStatus

from cityscroll_dagster import assets
from cityscroll_dagster.definitions import (
    bid_openings_capture_job,
    bid_openings_daily_schedule,
    catalog_publish_refresh_job,
    defs,
    full_civic_refresh_job,
    procurement_fast_refresh_job,
)
from cityscroll_dagster.runner import StepResult


COMMIT = "d" * 40
STEP = "r2_bid_openings_publish"


class BidOpeningsPublishTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.workspace = Path(self._tmp.name)
        (self.workspace / ".artifacts").mkdir(parents=True, exist_ok=True)
        self.script = self.workspace / "bid-openings-capture.mjs"
        self.script.write_text("// stub\n", encoding="utf-8")
        self.fn = assets.r2_bid_openings_publish.op.compute_fn.decorated_fn
        self.env = {
            "CITYSCROLL_BID_OPENINGS_PUBLISHER_SCRIPT": str(self.script),
            "CITYSCROLL_DATA_STATE_DIR": str(self.workspace / "state"),
            "CITYSCROLL_R2_PUBLISH_BUCKET": "cityscroll-data",
            "CITYSCROLL_R2_PUBLISH_CHANNEL": "production",
        }

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def run_asset(self, env, run_step=None):
        with (
            mock.patch.object(assets, "build_refresh_env", return_value=env),
            mock.patch.object(assets, "_resolve_producer_commit", return_value=COMMIT),
            mock.patch.object(assets, "resolve_staging_workspace", return_value=self.workspace),
            mock.patch.object(assets, "_require_owner_epoch") as epoch,
            mock.patch.object(assets, "run_step", side_effect=run_step) as step,
        ):
            return self.fn(mock.MagicMock()), step, epoch

    def test_does_nothing_until_it_is_configured(self) -> None:
        for missing, reason in (
            ("CITYSCROLL_BID_OPENINGS_PUBLISHER_SCRIPT", "publisher_script_not_configured"),
            ("CITYSCROLL_DATA_STATE_DIR", "state_dir_not_configured"),
            ("CITYSCROLL_R2_PUBLISH_BUCKET", "r2_not_configured"),
        ):
            with self.subTest(missing=missing):
                env = {key: value for key, value in self.env.items() if key != missing}
                result, step, _ = self.run_asset(env)
                self.assertFalse(result.metadata["published"].value)
                self.assertEqual(result.metadata["reason"], reason)
                step.assert_not_called()

    def test_skips_when_the_producer_commit_is_unknown(self) -> None:
        with (
            mock.patch.object(assets, "build_refresh_env", return_value=self.env),
            mock.patch.object(assets, "_resolve_producer_commit", return_value=None),
            mock.patch.object(assets, "run_step") as step,
        ):
            result = self.fn(mock.MagicMock())
        self.assertEqual(result.metadata["reason"], "producer_commit_unavailable")
        step.assert_not_called()

    def test_a_capture_that_stages_nothing_publishes_nothing(self) -> None:
        calls = []

        def refused(cmd, **kwargs):
            calls.append(list(cmd))
            raise RuntimeError("Command failed (exit 1)")

        with self.assertRaisesRegex(RuntimeError, "Command failed"):
            self.run_asset(self.env, refused)
        self.assertEqual(len(calls), 1)

        def not_ok(cmd, **kwargs):
            calls.append(list(cmd))
            Path(cmd[cmd.index("--summary-out") + 1]).write_text(
                json.dumps({"ok": False, "reason": "listing_http_503"}), encoding="utf-8"
            )
            return StepResult(command=cmd, returncode=0, duration_s=0.1, stdout_tail="", stderr_tail="")

        with self.assertRaisesRegex(RuntimeError, "staged nothing.*listing_http_503"):
            self.run_asset(self.env, not_ok)
        self.assertEqual(len(calls), 2)
        self.assertFalse(any("tools/publish_data_release.mjs" in call for call in calls))

    def test_publishes_the_staged_openings_as_one_dataset(self) -> None:
        calls = []

        def fake_run_step(cmd, **kwargs):
            calls.append((list(cmd), kwargs))
            if "--summary-out" in cmd:
                Path(cmd[cmd.index("--summary-out") + 1]).write_text(
                    json.dumps({
                        "ok": True, "source_read_on": "2026-12-25", "openings": 70, "partial": 1, "pending": 2,
                        "requests": 6, "fetched": 5, "failed": [{"pin": "85727B0099", "reason": "http_404"}], "stopped": None,
                    }),
                    encoding="utf-8",
                )
            if "--receipt-out" in cmd:
                Path(cmd[cmd.index("--receipt-out") + 1]).write_text(
                    json.dumps({"dataset_id": "bid-openings", "release_id": "bid-openings-rel-1"}), encoding="utf-8"
                )
            return StepResult(command=cmd, returncode=0, duration_s=0.1, stdout_tail="", stderr_tail="")

        result, _, epoch = self.run_asset(self.env, fake_run_step)

        self.assertEqual(len(calls), 2)
        capture, publish = calls[0][0], calls[1][0]
        self.assertEqual(capture[1], str(self.script))
        self.assertEqual(capture[capture.index("--state-dir") + 1], self.env["CITYSCROLL_DATA_STATE_DIR"])
        self.assertEqual(capture[capture.index("--build-commit") + 1], COMMIT)
        self.assertEqual(capture[capture.index("--prior-origin") + 1], "https://api.cityscroll.org")
        stage_dir = capture[capture.index("--out-dir") + 1]
        self.assertEqual(calls[0][1]["timeout_s"], assets.BID_OPENINGS_CAPTURE_BUDGET_S)
        self.assertIn("tools/publish_data_release.mjs", publish)
        self.assertEqual(publish[publish.index("--dataset") + 1], "bid-openings")
        self.assertEqual(publish[publish.index("--path") + 1], "site/data/bid-openings")
        self.assertEqual(publish[publish.index("--root-dir") + 1], stage_dir)
        self.assertEqual(publish[publish.index("--observed-at") + 1], "2026-12-25T00:00:00.000Z")
        self.assertEqual(publish[publish.index("--channel") + 1], "production")
        # One dataset is published by name; the registry-wide catalog publish is not started.
        self.assertNotIn("--registry", publish)
        epoch.assert_called_once_with(self.workspace, self.env, "publish")

        self.assertTrue(result.metadata["published"].value)
        self.assertEqual(result.metadata["build_commit"], COMMIT)
        self.assertEqual(result.metadata["release"], "bid-openings-rel-1")
        self.assertEqual(
            [result.metadata[key].value for key in ("openings", "partial", "pending", "requests", "fetched")],
            [70, 1, 2, 6, 5],
        )
        self.assertFalse(Path(stage_dir).exists())

    def test_the_capture_has_its_own_job_and_clock(self) -> None:
        for job in (full_civic_refresh_job, procurement_fast_refresh_job, catalog_publish_refresh_job):
            with self.subTest(job=job.name):
                self.assertFalse(defs.resolve_job_def(job.name).graph.has_node_named(STEP))
        own = defs.resolve_job_def(bid_openings_capture_job.name)
        self.assertEqual({node.name for node in own.graph.nodes}, {STEP})
        graph = defs.resolve_asset_graph()
        key = next(k for k in graph.materializable_asset_keys if k.to_user_string() == STEP)
        self.assertFalse(graph.get(key).parent_keys)
        self.assertFalse(graph.get(key).child_keys)

        self.assertEqual(bid_openings_daily_schedule.default_status, DefaultScheduleStatus.RUNNING)
        self.assertEqual(bid_openings_daily_schedule.cron_schedule, "40 9,15 * * *")
        self.assertEqual(bid_openings_daily_schedule.execution_timezone, "America/New_York")
        self.assertEqual(bid_openings_daily_schedule.job_name, bid_openings_capture_job.name)
        self.assertIn(bid_openings_daily_schedule.name, {schedule.name for schedule in defs.schedules})

    def test_the_catalog_publish_does_not_look_for_the_dataset(self) -> None:
        self.assertIn("bid-openings", assets.CIVIC_UNBUILT_DATASET_IDS)


if __name__ == "__main__":
    unittest.main()
