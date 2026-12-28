"""A refused cohort publication fails its own step and nothing else.

The full civic job runs in process with every command answered by a fixture.
No publisher, catalog, bucket or public origin is contacted. The stub cohort
publisher keeps one head file per group; a refusal leaves that file alone.
"""
from __future__ import annotations

import io
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from dagster import AssetKey, DagsterInstance, build_run_status_sensor_context

from cityscroll_dagster import assets, definitions
from cityscroll_dagster.definitions import defs, full_civic_refresh_job, notify_on_run_failure
from cityscroll_dagster.runner import StepCommandError, StepResult, StepTimeout
try:
    from snapshot_fixture import commit_snapshot
except ImportError:  # run as `python -m unittest tests.<module>`
    from tests.snapshot_fixture import commit_snapshot

GROUPS = ("meetings", "entity_geo", "land_use", "civic")
# A fixed instant far beyond any run, so the optional steps never meet the
# procurement margin and the test never reads the clock.
CUTOFF = "4102444800"
OBSERVED_AT = "2026-12-18T12:00:00.000Z"
INCUMBENT = "incumbent"
INCUMBENT_STEPS = ("r2_full_catalog_publish", "r2_parcel_spines", "r2_gap_refresh")


def _flag(command: list[str], name: str) -> str | None:
    return command[command.index(name) + 1] if name in command else None


class FixtureCommands:
    """Stands in for `run_step` and plays every command of the full job."""

    def __init__(
        self,
        publisher: Path,
        heads: Path,
        *,
        refuse: str | None = None,
        fail_builder: str | None = None,
        time_out: bool = False,
        evidence_output: Path | None = None,
        refresh_status: str = "succeeded",
    ):
        self.publisher = str(publisher)
        self.heads = heads
        self.refuse = refuse
        self.fail_builder = fail_builder
        self.time_out = time_out
        self.evidence_output = evidence_output
        self.refresh_status = refresh_status
        self.commands: list[list[str]] = []

    def _result(self, command: list[str], returncode: int = 0, stdout: str = "") -> StepResult:
        return StepResult(command=command, returncode=returncode, duration_s=0.01, stdout_tail=stdout, stderr_tail="")

    def __call__(self, command, *, cwd, env=None, timeout_s=0, check=True, kill_process_group=False) -> StepResult:
        command = list(command)
        self.commands.append(command)
        script = command[1] if len(command) > 1 else command[0]
        receipt = _flag(command, "--receipt-out")
        if command[:2] == ["git", "rev-parse"]:
            return self._result(command, stdout="c" * 40)
        if script == self.publisher:
            return self._cohort_publish(command)
        if script == assets.PERFORMANCE_EVIDENCE_BUILDER and self.evidence_output is not None:
            self.evidence_output.parent.mkdir(parents=True, exist_ok=True)
            self.evidence_output.write_text("{}\n", encoding="utf-8")
            return self._result(command)
        if script == self.fail_builder:
            if self.time_out:
                raise StepTimeout(command, timeout_s, "", "")
            result = self._result(command, returncode=1)
            if check:
                raise StepCommandError(result)
            return result
        if script == assets.PROCUREMENT_REBUILD_TOOL:
            self._write(Path(receipt), {"status": "rebuilt", "members": []})
        elif script == "tools/release_group_switches.mjs":
            return self._result(command, stdout="stage=0 activate=0\n")
        elif script == "tools/first_class_refresh.mjs":
            self._write(Path(receipt), {"status": self.refresh_status, "commands": ["fixture"]})
        elif script == "tools/publish_data_release.mjs" and receipt:
            registry = json.loads(Path(_flag(command, "--registry")).read_text(encoding="utf-8"))
            self._write(Path(receipt), {"datasets": [{"dataset_id": row["dataset_id"]} for row in registry["datasets"]]})
        return self._result(command)

    def _cohort_publish(self, command: list[str]) -> StepResult:
        group = _flag(command, "--group")
        if group == self.refuse:
            refusal = {"ok": False, "status": "refused", "code": "epoch_not_transferred", "served": INCUMBENT}
            return self._result(command, returncode=1, stdout=json.dumps(refusal))
        group_id = f"20261218T120000Z-{group}"
        self._write(self.heads / f"{group}.json", {"group_id": group_id})
        self._write(Path(_flag(command, "--receipt-out")), {"ok": True, "group": group, "group_id": group_id, "generation": 2})
        return self._result(command)

    @staticmethod
    def _write(path: Path, payload: dict) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload), encoding="utf-8")

    def publisher_groups(self) -> list[str]:
        return [_flag(command, "--group") for command in self.commands if command[1:2] == [self.publisher]]

    def ran(self, predicate) -> bool:
        return any(predicate(command) for command in self.commands)


class CohortPublishIsolationTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="cityscroll-dagster-cohort-"))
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
        self.notifier = self.tmp / "notify"
        self.notifier.write_text("", encoding="utf-8")
        self.heads = state / "heads"
        for group in GROUPS:
            FixtureCommands._write(self.heads / f"{group}.json", {"group_id": f"{INCUMBENT}-{group}"})
        env = {
            "CITYSCROLL_DAGSTER_WORKSPACE": str(self.workspace),
            "CITYSCROLL_WAREHOUSE_ROOT": str(self.tmp / "warehouse"),
            "CITYSCROLL_R2_PUBLISH_BUCKET": "fixture-bucket",
            "CITYSCROLL_R2_PUBLISH_CHANNEL": "staging",
            "CITYSCROLL_R2_PUBLISH_TIER": "all",
            "CITYSCROLL_COHORT_PUBLISHER_SCRIPT": str(self.publisher),
            "CITYSCROLL_COHORT_PUBLISHER_GROUPS": ",".join(GROUPS),
            "CITYSCROLL_DATA_STATE_DIR": str(state),
            "CITYSCROLL_DATA_REVISION": self.data_revision,
            "CITYSCROLL_FAILURE_NOTIFY_BIN": str(self.notifier),
            "CITYSCROLL_FAILURE_RECORD_DIR": str(self.tmp / "failure-records"),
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

    def _run_job(self, commands: FixtureCommands, job, schedule: str):
        head = {"group_id": "fixture"}
        descriptor = {"members": [{"dataset_id": "money-award-links", "observed_at": OBSERVED_AT}]}
        responses = [io.BytesIO(json.dumps(payload).encode("utf-8")) for payload in (head, descriptor)]
        instance = DagsterInstance.ephemeral()
        with (
            mock.patch.object(assets, "run_step", commands),
            mock.patch.object(assets, "sync_staging_worktree", return_value="c" * 40),
            mock.patch.object(assets, "assert_loaded_code_current"),
            mock.patch.object(assets.urllib.request, "urlopen", side_effect=responses),
        ):
            result = defs.resolve_job_def(job.name).execute_in_process(
                instance=instance,
                raise_on_error=False,
                tags={
                    assets.OPTIONAL_REFRESH_CUTOFF_TAG: CUTOFF,
                    "dagster/schedule_name": schedule,
                },
            )
        return instance, result

    def _run(self, commands: FixtureCommands):
        return self._run_job(commands, full_civic_refresh_job, "full_civic_12h_schedule")

    def _head(self, group: str) -> str:
        return json.loads((self.heads / f"{group}.json").read_text(encoding="utf-8"))["group_id"]

    def _status(self, result, key: str):
        [event] = [
            e for e in result.get_asset_materialization_events()
            if e.asset_key == AssetKey(key)
        ]
        return event.materialization.metadata["status"].value

    def test_each_refusal_fails_only_its_publish_step(self) -> None:
        for refused in GROUPS:
            with self.subTest(group=refused):
                for group in GROUPS:
                    FixtureCommands._write(self.heads / f"{group}.json", {"group_id": f"{INCUMBENT}-{group}"})
                commands = FixtureCommands(self.publisher, self.heads, refuse=refused)
                instance, result = self._run(commands)

                self.assertFalse(result.success)
                failures = result.get_step_failure_events()
                self.assertEqual([e.step_key for e in failures], [f"cohort_{refused}_publish"])
                message = failures[0].step_failure_data.error.message
                self.assertIn(f"{refused} fenced publication refused: epoch_not_transferred", message)
                # A refusal is not retried.
                self.assertEqual(commands.publisher_groups().count(refused), 1)

                succeeded = {e.step_key for e in result.get_step_success_events()}
                for step in INCUMBENT_STEPS:
                    self.assertIn(step, succeeded)
                self.assertTrue(commands.ran(lambda c: "--skip-group-members" in c and "--receipt-out" not in c))
                self.assertTrue(commands.ran(lambda c: _flag(c, "--dataset") == assets.PARCEL_DATASET))
                self.assertEqual(self._status(result, "r2_parcel_spines"), "published")
                self.assertEqual(self._status(result, "r2_gap_refresh"), "published")
                for stage in ("warehouse_data_pr_acquire", "warehouse_data_pr_verify", "warehouse_data_pr"):
                    self.assertFalse(defs.resolve_job_def(full_civic_refresh_job.name).graph.has_node_named(stage))
                    self.assertTrue(defs.resolve_job_def("warehouse_data_pr_job").graph.has_node_named(stage))

                self.assertEqual(self._head(refused), f"{INCUMBENT}-{refused}")
                for group in GROUPS:
                    if group != refused:
                        self.assertEqual(self._head(group), f"20261218T120000Z-{group}")
                        self.assertIn(f"cohort_{group}_publish", succeeded)

                sensor_context = build_run_status_sensor_context(
                    sensor_name=notify_on_run_failure.name,
                    dagster_event=result.get_run_failure_event(),
                    dagster_instance=instance,
                    dagster_run=result.dagster_run,
                ).for_run_failure()
                with mock.patch.object(definitions.subprocess, "run") as notify:
                    notify_on_run_failure(sensor_context)
                notify.assert_called_once()
                argv = notify.call_args.args[0]
                self.assertEqual(argv[0], str(self.notifier))
                self.assertIn("full_civic_refresh_job", argv[-1])

    def test_an_optional_refresh_gap_fails_only_its_step_and_notifies(self) -> None:
        commands = FixtureCommands(self.publisher, self.heads, refresh_status="partial")
        instance, result = self._run(commands)

        self.assertFalse(result.success)
        failures = result.get_step_failure_events()
        self.assertEqual([e.step_key for e in failures], ["r2_gap_refresh"])
        self.assertIn("Optional refresh gap at refresh", failures[0].step_failure_data.user_failure_data.description)
        # A gap is tried once more in place, and it publishes nothing of its own.
        self.assertEqual([c[1] for c in commands.commands].count("tools/first_class_refresh.mjs"), 2)
        self.assertFalse(commands.ran(lambda c: "--skip-group-members" in c and "--receipt-out" in c))

        # Everything else still publishes: the catalog, the parcels and every cohort group.
        succeeded = {e.step_key for e in result.get_step_success_events()}
        for step in ("cohort_procurement", "r2_full_catalog_publish", "r2_parcel_spines"):
            self.assertIn(step, succeeded)
        self.assertTrue(commands.ran(lambda c: "--skip-group-members" in c and "--receipt-out" not in c))
        self.assertEqual(self._status(result, "r2_parcel_spines"), "published")
        for group in GROUPS:
            self.assertIn(f"cohort_{group}_publish", succeeded)
            self.assertEqual(self._head(group), f"20261218T120000Z-{group}")

        sensor_context = build_run_status_sensor_context(
            sensor_name=notify_on_run_failure.name,
            dagster_event=result.get_run_failure_event(),
            dagster_instance=instance,
            dagster_run=result.dagster_run,
        ).for_run_failure()
        with mock.patch.object(definitions.subprocess, "run") as notify:
            notify_on_run_failure(sensor_context)
        notify.assert_called_once()
        argv = notify.call_args.args[0]
        self.assertEqual(argv[0], str(self.notifier))
        self.assertIn("full_civic_refresh_job", argv[-1])
        self.assertIn("r2_gap_refresh", argv[-1])
        self.assertIn("Optional refresh gap at refresh", argv[-1])

    def test_publish_steps_wait_for_a_clean_upstream_in_the_same_run(self) -> None:
        builder = self.workspace / "tools/build_committee_graph.mjs"
        builder.parent.mkdir(parents=True, exist_ok=True)
        builder.write_text("", encoding="utf-8")
        os.environ["CITYSCROLL_R2_PUBLISH_TIER"] = "wave1"
        commands = FixtureCommands(self.publisher, self.heads, fail_builder="tools/build_committee_graph.mjs")
        _, result = self._run(commands)

        self.assertTrue(result.success)
        self.assertEqual(sorted(commands.publisher_groups()), ["civic", "entity_geo"])
        self.assertEqual(self._status(result, "cohort_meetings_publish"), "skipped")
        self.assertEqual(self._status(result, "r2_parcel_spines"), "not_selected")
        self.assertEqual(self._status(result, "cohort_land_use_publish"), "skipped")
        self.assertEqual(self._head("meetings"), f"{INCUMBENT}-meetings")
        self.assertEqual(self._head("land_use"), f"{INCUMBENT}-land_use")

    def _script(self, name: str) -> str:
        script = self.workspace / name
        script.parent.mkdir(parents=True, exist_ok=True)
        script.write_text("", encoding="utf-8")
        return name

    def test_civic_rebuilds_board_geography_and_asks_its_source_before_the_offer(self) -> None:
        for script in assets.BOARD_GEOGRAPHY_STEPS:
            self._script(script)
        commands = FixtureCommands(self.publisher, self.heads)
        self._run(commands)
        ran = [command[1] for command in commands.commands if len(command) > 1]
        offer = next(i for i, c in enumerate(commands.commands) if c[1] == str(self.publisher) and _flag(c, "--group") == "civic")
        builder, check = (ran.index(script) for script in assets.BOARD_GEOGRAPHY_STEPS)
        self.assertLess(builder, check)
        self.assertLess(check, offer)
        self.assertEqual([ran.count(script) for script in assets.BOARD_GEOGRAPHY_STEPS], [1, 1])

    def test_a_failed_board_geography_step_does_not_hold_the_civic_group(self) -> None:
        for script in assets.BOARD_GEOGRAPHY_STEPS:
            self._script(script)
        builder, check = assets.BOARD_GEOGRAPHY_STEPS
        for failed, expected, time_out in ((builder, "build_failed", False), (check, "check_failed", True)):
            with self.subTest(failed=failed):
                commands = FixtureCommands(self.publisher, self.heads, fail_builder=failed, time_out=time_out)
                _, result = self._run(commands)
                self.assertTrue(result.success)
                self.assertIn("civic", commands.publisher_groups())
                [event] = [e for e in result.get_asset_materialization_events() if e.asset_key == AssetKey("cohort_civic_publish")]
                self.assertEqual(event.materialization.metadata["board_geography"].value, expected)
                # Nothing is asked about a document that was not rebuilt.
                self.assertEqual(commands.ran(lambda c: c[1:2] == [check]), failed == check)

    def test_publish_steps_are_leaves_after_their_incumbent(self) -> None:
        graph = defs.resolve_asset_graph()
        expected = {
            "cohort_meetings_publish": "cohort_meetings",
            "cohort_entity_geo_publish": "cohort_entity_geo_lookup",
            "cohort_civic_publish": "r2_full_catalog_publish",
            "cohort_land_use_publish": "r2_parcel_spines",
        }
        for key, parent in expected.items():
            node = graph.get(AssetKey(key))
            self.assertEqual({k.to_user_string() for k in node.parent_keys}, {parent})
            self.assertFalse(node.child_keys, f"{key} must not gate another asset")
        full = defs.resolve_job_def(full_civic_refresh_job.name)
        fast = defs.resolve_job_def(definitions.procurement_fast_refresh_job.name)
        for key in expected:
            self.assertTrue(full.graph.has_node_named(key))
            self.assertFalse(fast.graph.has_node_named(key))
        catalog = "cohort_procurement_catalog_publish"
        node = graph.get(AssetKey(catalog))
        self.assertEqual({k.to_user_string() for k in node.parent_keys}, {"cohort_procurement"})
        self.assertFalse(node.child_keys)
        self.assertTrue(full.graph.has_node_named(catalog))
        self.assertTrue(fast.graph.has_node_named(catalog))

    def test_procurement_catalog_refusal_leaves_cohort_procurement_green(self) -> None:
        """Arm procurement_catalog, force a refusal, and keep both clocks' dependents."""
        builder = self.workspace / assets.PERFORMANCE_EVIDENCE_BUILDER
        builder.parent.mkdir(parents=True, exist_ok=True)
        builder.write_text("// fixture\n", encoding="utf-8")
        os.environ["CITYSCROLL_COHORT_PUBLISHER_GROUPS"] = "procurement_catalog"
        FixtureCommands._write(self.heads / "procurement_catalog.json", {"group_id": f"{INCUMBENT}-procurement_catalog"})
        dependents = ("r2_full_catalog_publish", "r2_parcel_spines", "r2_gap_refresh")
        clocks = (
            (definitions.procurement_fast_refresh_job, "procurement_6h_schedule", ()),
            (full_civic_refresh_job, "full_civic_12h_schedule", dependents),
        )
        for job, schedule, downstream in clocks:
            with self.subTest(schedule=schedule):
                FixtureCommands._write(
                    self.heads / "procurement_catalog.json",
                    {"group_id": f"{INCUMBENT}-procurement_catalog"},
                )
                evidence = self.workspace / assets.PERFORMANCE_EVIDENCE_OUTPUT
                evidence.unlink(missing_ok=True)
                commands = FixtureCommands(
                    self.publisher,
                    self.heads,
                    refuse="procurement_catalog",
                    evidence_output=evidence,
                )
                instance, result = self._run_job(commands, job, schedule)
                self.assertFalse(result.success)
                failures = result.get_step_failure_events()
                self.assertEqual([e.step_key for e in failures], ["cohort_procurement_catalog_publish"])
                self.assertIn(
                    "procurement_catalog fenced publication refused: epoch_not_transferred",
                    failures[0].step_failure_data.error.message,
                )
                self.assertEqual(commands.publisher_groups(), ["procurement_catalog"])
                succeeded = {e.step_key for e in result.get_step_success_events()}
                self.assertIn("cohort_procurement", succeeded)
                for step in downstream:
                    self.assertIn(step, succeeded)
                self.assertEqual(self._head("procurement_catalog"), f"{INCUMBENT}-procurement_catalog")
                sensor_context = build_run_status_sensor_context(
                    sensor_name=notify_on_run_failure.name,
                    dagster_event=result.get_run_failure_event(),
                    dagster_instance=instance,
                    dagster_run=result.dagster_run,
                ).for_run_failure()
                with mock.patch.object(definitions.subprocess, "run") as notify:
                    notify_on_run_failure(sensor_context)
                notify.assert_called_once()
                self.assertIn(job.name, notify.call_args.args[0][-1])

    def test_a_gap_refresh_keeps_the_documents_generation_the_procurement_publisher_reads(self) -> None:
        # The step no longer refreshes procurement documents, but the fenced
        # procurement publisher still reads them from the active slot beside the
        # listings. A slot rebuilt from the worktree, which has no copy, must
        # still carry the last verified documents generation forward.
        catalog = self.workspace / assets.R2_CATALOG
        rows = json.loads(catalog.read_text(encoding="utf-8"))["datasets"]
        rows.append({
            "dataset_id": "open-procurement-documents",
            "git_commit": False,
            "paths": [assets.PROCUREMENT_DOCUMENTS, "site/data/procurement_documents"],
        })
        catalog.write_text(json.dumps({"datasets": rows}), encoding="utf-8")
        scratch = assets._optional_refresh_scratch(self.workspace)
        manifest = scratch / "a" / assets.PROCUREMENT_DOCUMENTS
        shard = scratch / "a" / "site/data/procurement_documents/rfx-1.json"
        for path, body in ((manifest, '{"shards": ["rfx-1"]}\n'), (shard, '{"rows": []}\n')):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(body, encoding="utf-8")
        (scratch / "active").symlink_to("a")

        class CopyingCommands(FixtureCommands):
            def __call__(self, command, *, cwd, env=None, timeout_s=0, check=True, kill_process_group=False):
                if command and command[0] == "rsync":
                    self.commands.append(list(command))
                    subprocess.run(list(command), cwd=cwd, check=True, capture_output=True)
                    return self._result(list(command))
                return super().__call__(command, cwd=cwd, env=env, timeout_s=timeout_s, check=check,
                                        kill_process_group=kill_process_group)

        _, result = self._run(CopyingCommands(self.publisher, self.heads))

        self.assertEqual(self._status(result, "r2_gap_refresh"), "published")
        self.assertEqual((scratch / "active").readlink(), Path("b"))
        self.assertEqual((scratch / "b" / assets.PROCUREMENT_DOCUMENTS).read_text(encoding="utf-8"), '{"shards": ["rfx-1"]}\n')
        self.assertTrue((scratch / "b" / "site/data/procurement_documents/rfx-1.json").is_file())


if __name__ == "__main__":
    unittest.main()
