"""Tests for the opt-in cohort fenced publisher hook in Dagster assets."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from dagster import Failure, build_asset_context

from cityscroll_dagster import assets
from cityscroll_dagster.runner import StepResult

DATA_REV = "d" * 40


def _ok_step(command: list[str], **kwargs) -> StepResult:
    return StepResult(command=command, returncode=0, duration_s=0.1, stdout_tail="{}", stderr_tail="")


def _published_cohort(command: list[str], **kwargs) -> StepResult:
    receipt_path = Path(command[command.index("--receipt-out") + 1])
    group = command[command.index("--group") + 1]
    receipt_path.write_text(json.dumps({
        "schema": "cityscroll.cohort_installed_publisher.v1",
        "ok": True,
        "group": group,
        "group_id": f"20261218T120000Z-{group[:6]}",
        "generation": 1,
        "epoch": 2,
        "descriptor_sha256": "e" * 64,
        "producer_commit": command[command.index("--revision") + 1],
        "vintage": "2026-12-18T12:00:00.000Z",
        "schedule": command[command.index("--schedule") + 1] if "--schedule" in command else None,
        "tick": "2026-12-18T12:00:00.000Z",
        "run_key": command[command.index("--run-key") + 1],
        "admission": command[command.index("--admission") + 1],
    }))
    return _ok_step(command)


def _noop_cohort(command: list[str], **kwargs) -> StepResult:
    receipt_path = Path(command[command.index("--receipt-out") + 1])
    receipt_path.write_text(json.dumps({
        "schema": "cityscroll.cohort_installed_publisher.v1",
        "ok": True,
        "status": "noop",
        "code": "no_due_slot",
        "schedule": command[command.index("--schedule") + 1] if "--schedule" in command else None,
    }))
    return _ok_step(command)


def _refused_cohort(command: list[str], **kwargs) -> StepResult:
    return StepResult(
        command=command,
        returncode=1,
        duration_s=0.1,
        stdout_tail=json.dumps({
            "schema": "cityscroll.cohort_installed_publisher.v1",
            "ok": False,
            "status": "refused",
            "code": "epoch_not_transferred",
            "served": "incumbent",
        }),
        stderr_tail="",
    )


class CohortPublisherHookTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.workspace = self.root / "ws"
        self.workspace.mkdir()
        self.state_dir = self.root / "state"
        self.state_dir.mkdir()
        (self.state_dir / "ledger.sqlite").write_bytes(b"")
        self.script = self.root / "cohort-publish.mjs"
        self.script.write_text("// stub\n")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _env(self, groups: str) -> dict[str, str]:
        return {
            "CITYSCROLL_COHORT_PUBLISHER_SCRIPT": str(self.script),
            "CITYSCROLL_COHORT_PUBLISHER_GROUPS": groups,
            "CITYSCROLL_DATA_STATE_DIR": str(self.state_dir),
            "CITYSCROLL_DATA_REVISION": DATA_REV,
        }

    def test_skips_when_unset_or_group_not_in_allowlist(self) -> None:
        ctx = build_asset_context()
        with mock.patch.object(assets, "run_step") as run_step:
            self.assertIsNone(assets._maybe_publish_cohort_head(ctx, self.workspace, {}, "node", "meetings"))
            self.assertIsNone(
                assets._maybe_publish_cohort_head(ctx, self.workspace, self._env("civic,land_use"), "node", "meetings")
            )
            run_step.assert_not_called()

    def test_invokes_publisher_for_scheduled_and_manual_runs(self) -> None:
        seen: list[list[str]] = []

        def capture(cmd: list[str], **kwargs) -> StepResult:
            seen.append(cmd)
            return _published_cohort(cmd, **kwargs)

        sched_ctx = build_asset_context(run_tags={"dagster/schedule_name": "full_civic_12h_schedule"})
        with mock.patch.object(assets, "run_step", side_effect=capture):
            out = assets._maybe_publish_cohort_head(sched_ctx, self.workspace, self._env("meetings"), "node", "meetings")
        self.assertIsNotNone(out)
        self.assertEqual(out["generation"], 1)
        cmd = seen[0]
        self.assertEqual(cmd[cmd.index("--group") + 1], "meetings")
        self.assertEqual(cmd[cmd.index("--admission") + 1], "scheduled")
        self.assertEqual(cmd[cmd.index("--schedule") + 1], "full_civic_12h_schedule")
        self.assertEqual(cmd[cmd.index("--workspace") + 1], str(self.workspace))

        manual_ctx = build_asset_context()
        with mock.patch.object(assets, "run_step", side_effect=capture):
            out2 = assets._maybe_publish_cohort_head(manual_ctx, self.workspace, self._env("entity_geo"), "node", "entity_geo")
        self.assertIsNotNone(out2)
        self.assertEqual(seen[1][seen[1].index("--admission") + 1], "manual")
        self.assertNotIn("--schedule", seen[1])

    def test_noop_succeeds_and_refusal_raises_non_retryable_failure(self) -> None:
        ctx = build_asset_context(run_tags={"dagster/schedule_name": "full_civic_12h_schedule"})
        with mock.patch.object(assets, "run_step", side_effect=_noop_cohort):
            res = assets._maybe_publish_cohort_head(ctx, self.workspace, self._env("civic"), "node", "civic")
        self.assertEqual(res, {"status": "noop", "code": "no_due_slot", "schedule": "full_civic_12h_schedule"})

        with mock.patch.object(assets, "run_step", side_effect=_refused_cohort):
            with self.assertRaises(Failure) as raised:
                assets._maybe_publish_cohort_head(ctx, self.workspace, self._env("land_use"), "node", "land_use")
        self.assertFalse(raised.exception.allow_retries)

    def test_cohort_meetings_and_entity_geo_suppress_publish_on_builder_failure(self) -> None:
        summary_fail = {"succeeded": [], "failed": [{"script": "x"}], "skipped": [], "duration_s": 0.1}
        with (
            mock.patch.object(assets, "build_refresh_env", return_value=self._env("meetings,entity_geo")),
            mock.patch.object(assets, "resolve_staging_workspace", return_value=self.workspace),
            mock.patch.object(assets, "_run_cohort_builders", return_value=summary_fail),
            mock.patch.object(assets, "_maybe_publish_cohort_head") as hook,
        ):
            assets.cohort_meetings(build_asset_context())
            assets.cohort_entity_geo_lookup(build_asset_context())
            hook.assert_not_called()

    def test_all_five_assets_invoke_expected_group_names(self) -> None:
        calls: list[str] = []
        summary_ok = {"succeeded": ["ok"], "failed": [], "skipped": [], "duration_s": 0.1}

        def record_hook(ctx, ws, env, node, group):
            calls.append(group)
            return {"group_id": f"grp-{group}"}

        with (
            mock.patch.object(assets, "build_refresh_env", return_value=self._env("meetings,entity_geo,civic,land_use,procurement_catalog")),
            mock.patch.object(assets, "resolve_staging_workspace", return_value=self.workspace),
            mock.patch.object(assets, "_run_cohort_builders", return_value=summary_ok),
            mock.patch.object(assets, "_r2_common_args", return_value=["--r2-api-bucket", "b"]),
            mock.patch.object(assets, "_require_owner_epoch"),
            mock.patch.object(assets, "run_step", side_effect=_ok_step),
            mock.patch.object(assets, "_maybe_publish_cohort_head", side_effect=record_hook),
        ):
            assets.cohort_meetings(build_asset_context())
            assets.cohort_entity_geo_lookup(build_asset_context())
            assets.r2_full_catalog_publish(build_asset_context())
            assets.r2_parcel_spines(build_asset_context())
        self.assertEqual(calls, ["meetings", "entity_geo", "civic", "land_use"])

        # Verify procurement_catalog hook in cohort_procurement
        receipt_path = self.workspace / ".artifacts" / "procurement-producer-rebuild-receipt.json"
        receipt_path.parent.mkdir(parents=True, exist_ok=True)
        receipt_path.write_text(json.dumps({"status": "rebuilt", "members": []}))
        with (
            mock.patch.object(assets, "build_refresh_env", return_value=self._env("procurement_catalog")),
            mock.patch.object(assets, "resolve_staging_workspace", return_value=self.workspace),
            mock.patch.object(assets, "_run_cohort_builders", return_value=summary_ok),
            mock.patch.object(assets, "_r2_common_args", return_value=[]),
            mock.patch.object(assets, "_maybe_publish_checkbook_head", return_value=None),
            mock.patch.object(assets, "_maybe_publish_procurement_head", return_value=None),
            mock.patch.object(assets, "_maybe_publish_cohort_head", side_effect=record_hook),
            mock.patch.object(assets, "run_step", side_effect=_ok_step),
        ):
            list(assets.cohort_procurement(build_asset_context()))
        self.assertEqual(calls[-1], "procurement_catalog")


if __name__ == "__main__":
    unittest.main()
