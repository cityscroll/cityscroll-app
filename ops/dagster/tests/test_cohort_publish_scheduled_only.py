"""Cohort groups are offered to the fenced publisher only from scheduled runs.

Each unscheduled subgroup job materializes with a stub publisher. The stub is
not invoked and each cohort publish step reports skipped (manual run). The
same jobs with dagster/schedule_name=full_civic_12h_schedule invoke the stub
with admission scheduled. No live publisher, bucket, or origin is contacted.
"""
from __future__ import annotations

import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from dagster import AssetKey, DagsterInstance

from cityscroll_dagster import assets
from cityscroll_dagster.definitions import (
    catalog_publish_refresh_job,
    civic_meetings_refresh_job,
    defs,
    land_entity_geo_refresh_job,
)
from cityscroll_dagster.runner import StepResult
try:
    from snapshot_fixture import commit_snapshot
except ImportError:
    from tests.snapshot_fixture import commit_snapshot


# Far beyond any run so the optional catalog step never meets the procurement margin.
CUTOFF = "4102444800"
SCHEDULE = "full_civic_12h_schedule"

# Publish steps that each unscheduled subgroup job contains, and the group each offers.
SUBGROUP_JOBS = (
    (civic_meetings_refresh_job, (("cohort_meetings_publish", "meetings"),)),
    (land_entity_geo_refresh_job, (("cohort_entity_geo_publish", "entity_geo"),)),
    (
        catalog_publish_refresh_job,
        (("cohort_civic_publish", "civic"), ("cohort_land_use_publish", "land_use")),
    ),
)


def _flag(command: list[str], name: str) -> str | None:
    return command[command.index(name) + 1] if name in command else None


class StubPublisher:
    def __init__(self, publisher: str) -> None:
        self.publisher = publisher
        self.commands: list[list[str]] = []

    def __call__(self, command, *, cwd, env=None, timeout_s=0, check=True, kill_process_group=False) -> StepResult:
        command = list(command)
        self.commands.append(command)
        script = command[1] if len(command) > 1 else ""
        receipt = _flag(command, "--receipt-out")
        if script == self.publisher and receipt:
            group = _flag(command, "--group")
            Path(receipt).parent.mkdir(parents=True, exist_ok=True)
            Path(receipt).write_text(json.dumps({
                "ok": True,
                "group": group,
                "group_id": f"fixture-{group}",
                "generation": 1,
                "epoch": 1,
                "admission": _flag(command, "--admission"),
                "schedule": _flag(command, "--schedule"),
            }), encoding="utf-8")
        elif script == "tools/first_class_refresh.mjs" and receipt:
            Path(receipt).parent.mkdir(parents=True, exist_ok=True)
            Path(receipt).write_text(json.dumps({"status": "succeeded", "commands": ["fixture"]}), encoding="utf-8")
        elif script == "tools/publish_data_release.mjs" and receipt and _flag(command, "--registry"):
            registry = json.loads(Path(_flag(command, "--registry")).read_text(encoding="utf-8"))
            Path(receipt).write_text(json.dumps({
                "datasets": [{"dataset_id": row["dataset_id"]} for row in registry["datasets"]],
            }), encoding="utf-8")
        return StepResult(command=command, returncode=0, duration_s=0.01, stdout_tail="", stderr_tail="")

    def cohort_calls(self) -> list[list[str]]:
        return [command for command in self.commands if command[1:2] == [self.publisher]]


class CohortPublishScheduledOnlyTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="cityscroll-dagster-cohort-sched-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.workspace = self.tmp / "workspace"
        self.workspace.mkdir()
        (self.tmp / "warehouse/duckdb").mkdir(parents=True)
        (self.tmp / "warehouse/duckdb/cityscroll.duckdb").write_bytes(b"")
        catalog = self.workspace / assets.R2_CATALOG
        catalog.parent.mkdir(parents=True)
        catalog.write_text(json.dumps({"datasets": [
            {"dataset_id": dataset_id, "git_commit": False, "paths": [f"site/data/{dataset_id}.json"]}
            for dataset_id in assets.OPTIONAL_REFRESH_DATASETS.values()
        ]}), encoding="utf-8")
        state = self.tmp / "state"
        state.mkdir()
        (state / "ledger.sqlite").write_bytes(b"")
        self.publisher = self.tmp / "data" / "cohort-publish.mjs"
        self.publisher.parent.mkdir()
        self.publisher.write_text("// fixture\n", encoding="utf-8")
        self.data_revision = commit_snapshot(self.publisher)
        groups = ",".join(group for _, steps in SUBGROUP_JOBS for _, group in steps)
        env = {
            "CITYSCROLL_DAGSTER_WORKSPACE": str(self.workspace),
            "CITYSCROLL_WAREHOUSE_ROOT": str(self.tmp / "warehouse"),
            "CITYSCROLL_R2_PUBLISH_BUCKET": "fixture-bucket",
            "CITYSCROLL_R2_PUBLISH_CHANNEL": "staging",
            "CITYSCROLL_R2_PUBLISH_TIER": "all",
            "CITYSCROLL_COHORT_PUBLISHER_SCRIPT": str(self.publisher),
            "CITYSCROLL_COHORT_PUBLISHER_GROUPS": groups,
            "CITYSCROLL_DATA_STATE_DIR": str(state),
            "CITYSCROLL_DATA_REVISION": self.data_revision,
        }
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in (
            "CITYSCROLL_REFRESH_ENV_FILE", "CITYSCROLL_R2_TOKEN_FILE", "CITYSCROLL_R2_PRODUCTION_WRITER",
            "CITYSCROLL_CHECKBOOK_PUBLISHER_SCRIPT", "CITYSCROLL_PROCUREMENT_PUBLISHER_SCRIPT",
            "CITYSCROLL_LAND_PUBLISHER_SCRIPT",
        ):
            os.environ.pop(name, None)

    def _run(self, job, *, scheduled: bool, extra_tags: dict[str, str] | None = None):
        stub = StubPublisher(str(self.publisher))
        tags = {assets.OPTIONAL_REFRESH_CUTOFF_TAG: CUTOFF, **(extra_tags or {})}
        if scheduled:
            tags["dagster/schedule_name"] = SCHEDULE
        with (
            mock.patch.object(assets, "run_step", stub),
            mock.patch.object(assets, "sync_staging_worktree", return_value="c" * 40),
            mock.patch.object(assets, "assert_loaded_code_current"),
        ):
            result = defs.resolve_job_def(job.name).execute_in_process(
                instance=DagsterInstance.ephemeral(),
                raise_on_error=False,
                tags=tags,
            )
        return stub, result

    def _meta(self, result, key: str) -> dict:
        [event] = [e for e in result.get_asset_materialization_events() if e.asset_key == AssetKey(key)]
        return {name: value.value for name, value in event.materialization.metadata.items()}

    def test_subgroup_jobs_offer_cohort_groups_only_when_scheduled(self) -> None:
        for job, steps in SUBGROUP_JOBS:
            with self.subTest(job=job.name, admission="manual"):
                stub, result = self._run(job, scheduled=False)
                self.assertTrue(result.success, result.get_step_failure_events())
                self.assertEqual(stub.cohort_calls(), [])
                for step, _group in steps:
                    meta = self._meta(result, step)
                    self.assertEqual(meta["status"], "skipped")
                    self.assertEqual(meta["reason"], "manual run")

            with self.subTest(job=job.name, admission="scheduled"):
                stub, result = self._run(job, scheduled=True)
                self.assertTrue(result.success, result.get_step_failure_events())
                calls = stub.cohort_calls()
                self.assertEqual(sorted(_flag(call, "--group") for call in calls), sorted(group for _, group in steps))
                for call in calls:
                    self.assertEqual(_flag(call, "--admission"), "scheduled")
                    self.assertEqual(_flag(call, "--schedule"), SCHEDULE)
                for step, group in steps:
                    self.assertEqual(self._meta(result, step)["status"], "published")
                    self.assertEqual(
                        next(_flag(call, "--group") for call in calls if _flag(call, "--group") == group),
                        group,
                    )

    def test_a_catch_up_run_is_offered_as_the_schedule_it_repeats(self) -> None:
        catch_up = {assets.CATCH_UP_FOR_TAG: "failed-run", assets.CATCH_UP_SCHEDULE_TAG: SCHEDULE}
        for job, steps in SUBGROUP_JOBS:
            with self.subTest(job=job.name):
                stub, result = self._run(job, scheduled=False, extra_tags=catch_up)
                self.assertTrue(result.success, result.get_step_failure_events())
                calls = stub.cohort_calls()
                self.assertEqual(sorted(_flag(call, "--group") for call in calls), sorted(group for _, group in steps))
                for call in calls:
                    self.assertEqual(_flag(call, "--admission"), "scheduled")
                    self.assertEqual(_flag(call, "--schedule"), SCHEDULE)

    def test_half_a_catch_up_claim_stays_a_manual_run(self) -> None:
        job, steps = SUBGROUP_JOBS[0]
        for name, tags in (
            ("no failed run named", {assets.CATCH_UP_SCHEDULE_TAG: SCHEDULE}),
            ("no schedule named", {assets.CATCH_UP_FOR_TAG: "failed-run"}),
        ):
            with self.subTest(name):
                stub, result = self._run(job, scheduled=False, extra_tags=tags)
                self.assertTrue(result.success, result.get_step_failure_events())
                self.assertEqual(stub.cohort_calls(), [])
                self.assertEqual(self._meta(result, steps[0][0])["reason"], "manual run")


if __name__ == "__main__":
    unittest.main()
