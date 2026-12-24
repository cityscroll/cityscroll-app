"""Tests for the opt-in cohort fenced publisher hook in Dagster assets."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from dagster import Failure, build_asset_context

from cityscroll_dagster import assets
from cityscroll_dagster.runner import StepResult
try:
    from snapshot_fixture import commit_snapshot
except ImportError:  # run as `python -m unittest tests.<module>`
    from tests.snapshot_fixture import commit_snapshot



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
        self.script = self.root / "data" / "cohort-publish.mjs"
        self.script.parent.mkdir()
        self.script.write_text("// stub\n")
        self.data_revision = commit_snapshot(self.script)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _env(self, groups: str) -> dict[str, str]:
        return {
            "CITYSCROLL_COHORT_PUBLISHER_SCRIPT": str(self.script),
            "CITYSCROLL_COHORT_PUBLISHER_GROUPS": groups,
            "CITYSCROLL_DATA_STATE_DIR": str(self.state_dir),
            "CITYSCROLL_DATA_REVISION": self.data_revision,
        }

    @staticmethod
    def _context() -> SimpleNamespace:
        return SimpleNamespace(run=SimpleNamespace(tags={}), run_id="f" * 32, log=mock.Mock())

    def test_skips_when_unset_or_group_not_in_allowlist(self) -> None:
        ctx = build_asset_context()
        with mock.patch.object(assets, "run_step") as run_step:
            self.assertIsNone(assets._maybe_publish_cohort_head(ctx, self.workspace, {}, "node", "meetings"))
            self.assertIsNone(
                assets._maybe_publish_cohort_head(ctx, self.workspace, self._env("civic,land_use"), "node", "meetings")
            )
            run_step.assert_not_called()

    def test_invokes_publisher_only_for_scheduled_runs(self) -> None:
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
        with mock.patch.object(assets, "run_step", side_effect=capture) as manual_run:
            out2 = assets._maybe_publish_cohort_head(manual_ctx, self.workspace, self._env("entity_geo"), "node", "entity_geo")
        manual_run.assert_not_called()
        self.assertEqual(out2, {"status": "skipped", "reason": "manual run", "admission": "manual"})
        self.assertEqual(len(seen), 1)

        opv_ctx = build_asset_context(run_tags={"cityscroll/admission": "operator_verified"})
        with mock.patch.object(assets, "run_step", side_effect=capture):
            out3 = assets._maybe_publish_cohort_head(opv_ctx, self.workspace, self._env("meetings"), "node", "meetings")
        self.assertIsNotNone(out3)
        self.assertEqual(out3["admission"], "operator_verified")
        opv_cmd = seen[1]
        self.assertEqual(opv_cmd[opv_cmd.index("--admission") + 1], "operator_verified")
        self.assertNotIn("--schedule", opv_cmd)
        self.assertRegex(opv_cmd[opv_cmd.index("--run-key") + 1], r"^[a-z0-9][a-z0-9-]{7,79}$")

        sched_untagged = build_asset_context(run_tags={"cityscroll/admission": "scheduled"})
        with mock.patch.object(assets, "run_step", side_effect=capture) as untagged_run:
            out4 = assets._maybe_publish_cohort_head(
                sched_untagged, self.workspace, self._env("meetings"), "node", "meetings"
            )
        untagged_run.assert_not_called()
        self.assertEqual(out4, {"status": "skipped", "reason": "manual run", "admission": "manual"})

    def test_noop_succeeds_and_refusal_raises_non_retryable_failure(self) -> None:
        ctx = build_asset_context(run_tags={"dagster/schedule_name": "full_civic_12h_schedule"})
        with mock.patch.object(assets, "run_step", side_effect=_noop_cohort):
            res = assets._maybe_publish_cohort_head(ctx, self.workspace, self._env("civic"), "node", "civic")
        self.assertEqual(res, {"status": "noop", "code": "no_due_slot", "schedule": "full_civic_12h_schedule"})

        with mock.patch.object(assets, "run_step", side_effect=_refused_cohort):
            with self.assertRaises(Failure) as raised:
                assets._maybe_publish_cohort_head(ctx, self.workspace, self._env("land_use"), "node", "land_use")
        self.assertFalse(raised.exception.allow_retries)

    def test_members_past_their_limit_are_recorded_and_logged(self) -> None:
        late = [{"dataset": "community-board-geography", "observed_at": "2026-08-12T00:00:00.000Z",
                 "age_hours": 3236, "limit_hours": 1080}]

        def published(command: list[str], **kwargs) -> StepResult:
            result = _published_cohort(command, **kwargs)
            receipt_path = Path(command[command.index("--receipt-out") + 1])
            receipt = json.loads(receipt_path.read_text())
            receipt_path.write_text(json.dumps({**receipt, "members_past_limit": late}))
            return result

        ctx = self._context()
        ctx.run.tags = {"cityscroll/admission": "operator_verified"}
        with mock.patch.object(assets, "run_step", side_effect=published):
            res = assets._maybe_publish_cohort_head(ctx, self.workspace, self._env("civic"), "node", "civic")
        self.assertEqual(res["members_past_limit"], late)
        [warning] = [call.args[0] for call in ctx.log.warning.call_args_list]
        self.assertIn("community-board-geography is 3236 h old (limit 1080 h)", warning)

        # A publisher that predates the report says nothing about age.
        with mock.patch.object(assets, "run_step", side_effect=_published_cohort):
            res = assets._maybe_publish_cohort_head(ctx, self.workspace, self._env("civic"), "node", "civic")
        self.assertIsNone(res["members_past_limit"])

    def test_checkbook_already_published_for_the_tick_lets_a_catch_up_go_on(self) -> None:
        ctx = build_asset_context(run_tags={
            assets.CATCH_UP_FOR_TAG: "run-1", assets.CATCH_UP_SCHEDULE_TAG: "full_civic_12h_schedule",
        })
        env = {**self._env(""), "CITYSCROLL_CHECKBOOK_PUBLISHER_SCRIPT": str(self.script)}
        with mock.patch.object(assets, "run_step", side_effect=_noop_cohort):
            res = assets._maybe_publish_checkbook_head(ctx, self.workspace, env, "node")
        self.assertEqual(res, {"status": "noop", "code": "no_due_slot", "schedule": "full_civic_12h_schedule"})

    def test_incumbent_assets_never_call_the_cohort_publisher(self) -> None:
        # The meetings, entity_geo, civic and land_use groups publish from their
        # own leaf steps (see test_cohort_publish_isolation), so a refusal can
        # never fail the incumbent asset that the catalog publication waits on.
        summary_ok = {"succeeded": ["ok"], "failed": [], "skipped": [], "duration_s": 0.1}
        env = {
            **self._env("meetings,entity_geo,civic,land_use,procurement_catalog"),
            "CITYSCROLL_R2_PUBLISH_CHANNEL": "staging",
        }
        with (
            mock.patch.object(assets, "build_refresh_env", return_value=env),
            mock.patch.object(assets, "resolve_staging_workspace", return_value=self.workspace),
            mock.patch.object(assets, "_run_cohort_builders", return_value=summary_ok),
            mock.patch.object(assets, "_r2_common_args", return_value=["--r2-api-bucket", "b"]),
            mock.patch.object(assets, "_require_owner_epoch"),
            mock.patch.object(assets, "run_step", side_effect=_ok_step),
            mock.patch.object(assets, "_maybe_publish_cohort_head") as hook,
        ):
            for incumbent in (
                assets.cohort_meetings,
                assets.cohort_entity_geo_lookup,
                assets.r2_full_catalog_publish,
                assets.r2_parcel_spines,
            ):
                incumbent.op.compute_fn.decorated_fn(self._context())
            hook.assert_not_called()

    def test_procurement_cohort_does_not_offer_procurement_catalog(self) -> None:
        calls: list[str] = []
        summary_ok = {"succeeded": ["ok"], "failed": [], "skipped": [], "duration_s": 0.1}

        def record_hook(ctx, ws, env, node, group):
            calls.append(group)
            return {"group_id": f"grp-{group}"}

        receipt_path = self.workspace / ".artifacts" / "procurement-producer-rebuild-receipt.json"
        # The catalog offer waits for the performance-evidence document. This
        # workspace stands in for one where that document was just rebuilt.
        evidence = self.workspace / assets.PERFORMANCE_EVIDENCE_OUTPUT
        evidence.parent.mkdir(parents=True, exist_ok=True)
        evidence.write_text("{}\n", encoding="utf-8")
        builder = self.workspace / assets.PERFORMANCE_EVIDENCE_BUILDER
        builder.parent.mkdir(parents=True, exist_ok=True)
        builder.write_text("// stub\n", encoding="utf-8")

        def rebuilt(command: list[str], **kwargs) -> StepResult:
            if command[1:2] == [assets.PROCUREMENT_REBUILD_TOOL]:
                receipt_path.parent.mkdir(parents=True, exist_ok=True)
                receipt_path.write_text(json.dumps({"status": "rebuilt", "members": []}))
            return _ok_step(command)

        with (
            mock.patch.object(assets, "build_refresh_env", return_value=self._env("procurement_catalog")),
            mock.patch.object(assets, "resolve_staging_workspace", return_value=self.workspace),
            mock.patch.object(assets, "_run_cohort_builders", return_value=summary_ok),
            mock.patch.object(assets, "_r2_common_args", return_value=[]),
            mock.patch.object(assets, "_maybe_publish_checkbook_head", return_value=None),
            mock.patch.object(assets, "_maybe_publish_procurement_head", return_value=None),
            mock.patch.object(assets, "_maybe_publish_cohort_head", side_effect=record_hook),
            mock.patch.object(assets, "run_step", side_effect=rebuilt),
        ):
            next(assets.cohort_procurement.op.compute_fn.decorated_fn(self._context()))
        self.assertEqual(calls, [])

if __name__ == "__main__":
    unittest.main()
