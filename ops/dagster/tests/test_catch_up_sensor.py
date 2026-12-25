"""A failed full refresh is caught up inside the same window, not twelve hours later.

Every case builds the run history in an ephemeral Dagster instance and evaluates
the real sensor against it. The clock and the code revision are patched. No job
is launched, so nothing here touches a publisher, a catalog or a bucket.
"""
from __future__ import annotations

import contextlib
import json
import os
import subprocess
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock
from zoneinfo import ZoneInfo

from dagster import (
    DagsterEvent,
    DagsterEventType,
    DagsterInstance,
    DagsterRun,
    DagsterRunStatus,
    DefaultSensorStatus,
    build_schedule_context,
    build_sensor_context,
    job,
    op,
)
from dagster._core.remote_origin import GrpcServerCodeLocationOrigin, RemoteJobOrigin, RemoteRepositoryOrigin
from dagster._core.utils import make_new_run_id

from cityscroll_dagster import assets, definitions, runner
from cityscroll_dagster.assets import (
    OPTIONAL_REFRESH_CUTOFF_TAG,
    PROCUREMENT_START_MARGIN_S,
    WAREHOUSE_DATA_PR_DATE_TAG,
)
from cityscroll_dagster.definitions import (
    SINGLE_WRITER_RUN_TAGS,
    catalog_publish_refresh_job,
    defs,
    full_civic_12h_schedule,
    full_civic_refresh_job,
    procurement_fast_refresh_job,
    warehouse_data_pr_daily_schedule,
)

SENSOR = "catch_up_after_failed_full_refresh"
CATCH_UP_FOR = "cityscroll/catch_up_for"
CATCH_UP_SCHEDULE = "cityscroll/catch_up_schedule"
REVISION = "cityscroll/code_revision"
SCHEDULE = "dagster/schedule_name"
TAIL_JOB = catalog_publish_refresh_job.name
FULL_JOB = full_civic_refresh_job.name
NEW_YORK = ZoneInfo("America/New_York")
CODE_LOCATION = RemoteRepositoryOrigin(GrpcServerCodeLocationOrigin(host="localhost", port=1), "test")
CLOSING_EVENTS = {
    DagsterRunStatus.SUCCESS: DagsterEventType.RUN_SUCCESS,
    DagsterRunStatus.FAILURE: DagsterEventType.RUN_FAILURE,
    DagsterRunStatus.CANCELED: DagsterEventType.RUN_CANCELED,
}


def at(clock: str, day: str = "2026-12-23") -> float:
    """Epoch seconds of a New York wall-clock time."""
    return datetime.fromisoformat(f"{day}T{clock}").replace(tzinfo=NEW_YORK).timestamp()


def succeeds() -> None:
    return None


def breaks() -> None:
    raise RuntimeError("the step broke")


def refused(label: str, code: str):
    """What a step does when its fenced publisher answers with a refusal."""
    answer = runner.StepResult(
        command=["node", "publisher.mjs"], returncode=1, duration_s=0.1, stderr_tail="",
        stdout_tail=json.dumps({"status": "refused", "code": code, "group": label}),
    )
    return lambda: assets._raise_fenced_publisher_failure(answer, label)


def step_events(steps: dict) -> list[DagsterEvent]:
    """The step events of a real run in which each named step does what is given."""
    def step(name, body):
        @op(name=name)
        def run_step():
            body()
        return run_step

    @job
    def sample():
        for name, body in steps.items():
            step(name, body)()

    result = sample.execute_in_process(raise_on_error=False)
    return [event for event in result.all_events if event.is_step_event]


class CatchUpSensorTest(unittest.TestCase):
    """The 06:30 run fails at 07:30. The next procurement tick is 12:15."""

    def setUp(self) -> None:
        self.instance = DagsterInstance.ephemeral()
        self.addCleanup(self.instance.dispose)
        environment = mock.patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        os.environ.pop("CITYSCROLL_CATCH_UP_SENSOR", None)

    def add_run(self, job_name, status, *, tags, start, end=None, steps=()) -> str:
        """Record a run through the events a real run emits, at the given times."""
        run_id = make_new_run_id()
        self.instance.add_run(DagsterRun(
            job_name=job_name, run_id=run_id, tags={**SINGLE_WRITER_RUN_TAGS, **tags},
            # Dagster refuses to queue a run that names no code location.
            remote_job_origin=RemoteJobOrigin(CODE_LOCATION, job_name),
        ))
        opening = DagsterEventType.RUN_ENQUEUED if status == DagsterRunStatus.QUEUED else DagsterEventType.RUN_START
        self.report(run_id, job_name, opening, start)
        for event in steps:
            self.instance.report_dagster_event(event, run_id, timestamp=start)
        if status in CLOSING_EVENTS:
            self.report(run_id, job_name, CLOSING_EVENTS[status], end)
        self.assertEqual(self.instance.get_run_by_id(run_id).status, status)
        return run_id

    def report(self, run_id, job_name, event_type, timestamp) -> None:
        self.instance.report_dagster_event(
            DagsterEvent(event_type_value=event_type.value, job_name=job_name), run_id, timestamp=timestamp,
        )

    def add_slot(self, status=DagsterRunStatus.FAILURE, *, revision="old", start=None, end=None, steps=()) -> str:
        tags = {SCHEDULE: full_civic_12h_schedule.name}
        if revision:
            tags[REVISION] = revision
        return self.add_run(
            FULL_JOB, status, tags=tags, start=start or at("06:30:20"), end=end or at("07:30"), steps=steps,
        )

    def add_attempt(self, slot, status=DagsterRunStatus.FAILURE, *, revision="old", start="08:20", end="08:30") -> str:
        return self.add_run(
            TAIL_JOB, status, tags={CATCH_UP_FOR: slot, REVISION: revision}, start=at(start), end=at(end),
        )

    def evaluate(self, now, *, revision="old", failed=("r2_gap_refresh",)):
        """Evaluate the sensor. `failed=None` reads the failed steps from the run's own events."""
        failed_steps = (
            contextlib.nullcontext() if failed is None
            else mock.patch.object(definitions, "_failed_step_keys", return_value=set(failed))
        )
        with (
            mock.patch.object(definitions, "_now", return_value=at(now)),
            mock.patch.object(definitions, "current_code_revision", return_value=revision),
            failed_steps,
        ):
            return defs.resolve_sensor_def(SENSOR).evaluate_tick(build_sensor_context(instance=self.instance))

    def assert_skips(self, evaluation, reason: str) -> None:
        self.assertEqual(evaluation.run_requests, [])
        self.assertIn(reason, evaluation.skip_message)

    def assert_requests(self, evaluation, job_name: str):
        self.assertEqual([request.job_name for request in evaluation.run_requests or []], [job_name])
        return evaluation.run_requests[0]

    # When a catch-up run starts.

    def test_same_code_ten_minutes_after_the_failure_waits(self) -> None:
        self.add_slot()
        self.assert_skips(self.evaluate("07:40"), "code has not changed")

    def test_changed_code_starts_the_publication_tail_after_ten_minutes(self) -> None:
        slot = self.add_slot()
        request = self.assert_requests(self.evaluate("07:40", revision="new"), TAIL_JOB)
        self.assertEqual(request.run_key, f"catch-up:{slot}:1")
        self.assertEqual(request.tags[CATCH_UP_FOR], slot)
        self.assertEqual(request.tags[REVISION], "new")
        self.assertEqual(
            float(request.tags[OPTIONAL_REFRESH_CUTOFF_TAG]), at("12:15") - PROCUREMENT_START_MARGIN_S,
        )

    def test_changed_code_still_waits_ten_minutes_after_the_last_try(self) -> None:
        # The host syncs every merge, so a change alone must not spend the attempts in a burst.
        self.add_slot()
        self.assert_skips(self.evaluate("07:39:59", revision="new"), "less than 10 minutes ago")
        self.assert_requests(self.evaluate("07:40", revision="new"), TAIL_JOB)

    def test_same_code_is_retried_after_45_minutes(self) -> None:
        self.add_slot()
        self.assert_skips(self.evaluate("08:14:59"), "code has not changed")
        self.assert_requests(self.evaluate("08:15"), TAIL_JOB)

    def test_a_slot_run_without_a_revision_uses_the_45_minute_rule(self) -> None:
        self.add_slot(revision=None)
        self.assert_skips(self.evaluate("07:40", revision="new"), "no code revision")
        self.assert_requests(self.evaluate("08:15", revision="new"), TAIL_JOB)

    def test_the_newest_attempt_sets_the_revision_and_the_wait(self) -> None:
        slot = self.add_slot()
        self.add_attempt(slot, revision="new")
        self.assert_skips(self.evaluate("08:40", revision="new"), "code has not changed")
        request = self.assert_requests(self.evaluate("08:40", revision="newer"), TAIL_JOB)
        self.assertEqual(request.run_key, f"catch-up:{slot}:2")

    # What it starts.

    def test_only_a_failed_optional_refresh_needs_only_the_tail(self) -> None:
        self.add_slot()
        request = self.assert_requests(self.evaluate("07:40", revision="new", failed={"r2_gap_refresh"}), TAIL_JOB)
        # The tail rebuilds no cohort, so the cohort publishers must not admit it.
        self.assertNotIn(CATCH_UP_SCHEDULE, request.tags)

    def test_any_other_failed_publication_step_needs_the_full_job(self) -> None:
        # A cohort group is published only from a run that rebuilt its files,
        # and only the full job rebuilds them.
        self.add_slot()
        tail = {node.name for node in defs.resolve_job_def(TAIL_JOB).graph.nodes}
        self.assertEqual(tail, {
            "r2_full_catalog_publish", "r2_city_record_editions_publish",
            "r2_parcel_spines", "r2_gap_refresh",
            "cohort_civic_publish", "cohort_land_use_publish",
        })
        for step in sorted(tail - {"r2_gap_refresh"}):
            with self.subTest(step=step):
                failed = {step, "r2_gap_refresh"}
                request = self.assert_requests(self.evaluate("07:40", revision="new", failed=failed), FULL_JOB)
                self.assertEqual(request.tags[CATCH_UP_SCHEDULE], full_civic_12h_schedule.name)

    def test_a_failed_cohort_build_needs_the_full_job(self) -> None:
        self.add_slot()
        failed = {"cohort_meetings", "r2_full_catalog_publish"}
        request = self.assert_requests(self.evaluate("07:40", revision="new", failed=failed), FULL_JOB)
        self.assertEqual(request.tags[CATCH_UP_SCHEDULE], full_civic_12h_schedule.name)

    def test_unknown_failed_steps_need_the_full_job(self) -> None:
        self.add_slot()
        self.assert_requests(self.evaluate("07:40", revision="new", failed=()), FULL_JOB)

    def test_both_target_jobs_carry_the_single_writer_tag(self) -> None:
        # The daemon merges the target job's own tags into a sensor run.
        for name in (TAIL_JOB, FULL_JOB):
            tags = defs.resolve_job_def(name).tags
            self.assertEqual({key: tags.get(key) for key in SINGLE_WRITER_RUN_TAGS}, SINGLE_WRITER_RUN_TAGS)

    def test_failed_steps_are_read_from_a_real_run(self) -> None:
        @op
        def builds():
            return None

        @op
        def refuses():
            raise RuntimeError("refused")

        @op
        def waits(_upstream):
            return None

        @job
        def sample():
            builds()
            waits(refuses())

        result = sample.execute_in_process(instance=self.instance, raise_on_error=False)
        self.assertFalse(result.success)
        self.assertEqual(definitions._failed_step_keys(self.instance, result.run_id), {"refuses"})
        self.assertEqual(definitions._failed_step_keys(self.instance, make_new_run_id()), set())

    def test_an_unreadable_event_log_leaves_the_failed_steps_unknown(self) -> None:
        instance = mock.Mock()
        instance.get_run_step_stats.side_effect = RuntimeError("unreadable")
        self.assertEqual(definitions._failed_step_keys(instance, "run"), set())

    # A refusal that a repeat cannot clear.

    def test_only_missed_tick_refusals_are_reported_and_not_repeated(self) -> None:
        slot = self.add_slot(steps=step_events({
            "r2_full_catalog_publish": succeeds,
            "cohort_civic_publish": refused("civic", "missed_tick"),
            "r2_parcel_spines": succeeds,
            "cohort_land_use_publish": refused("land_use", "missed_tick"),
            "r2_gap_refresh": succeeds,
        }))
        # Changed code after ten minutes, then the 45-minute rule, would each start a repeat.
        findings = set()
        for now, revision in (("07:31", "old"), ("07:40", "new"), ("08:15", "old"), ("10:00", "newer")):
            with self.subTest(now=now):
                evaluation = self.evaluate(now, revision=revision, failed=None)
                self.assert_skips(evaluation, "missed_tick")
                findings.add(evaluation.skip_message)
        [finding] = findings
        self.assertIn(slot, finding)
        self.assertIn("civic, land_use", finding)
        self.assertEqual(list(self.instance.get_run_records(definitions.RunsFilter(tags={CATCH_UP_FOR: slot}))), [])

    def test_one_missed_tick_refusal_names_its_group(self) -> None:
        slot = self.add_slot(steps=step_events({
            "r2_full_catalog_publish": succeeds,
            "cohort_civic_publish": refused("civic", "missed_tick"),
        }))
        evaluation = self.evaluate("07:40", revision="new", failed=None)
        self.assert_skips(evaluation, "missed_tick")
        self.assertIn(slot, evaluation.skip_message)
        self.assertIn("civic", evaluation.skip_message)
        self.assertNotIn("land_use", evaluation.skip_message)

    def test_a_missed_tick_refusal_beside_another_failed_step_is_repeated(self) -> None:
        for other in ("r2_gap_refresh", "r2_full_catalog_publish", "cohort_meetings"):
            with self.subTest(other=other):
                slot = self.add_slot(steps=step_events({
                    "cohort_civic_publish": refused("civic", "missed_tick"),
                    "cohort_land_use_publish": refused("land_use", "missed_tick"),
                    other: breaks,
                }))
                request = self.assert_requests(self.evaluate("07:40", revision="new", failed=None), FULL_JOB)
                self.assertEqual(request.run_key, f"catch-up:{slot}:1")
                self.assertEqual(request.tags[CATCH_UP_SCHEDULE], full_civic_12h_schedule.name)
                self.instance.delete_run(slot)

    def test_a_fenced_refusal_with_another_code_is_repeated(self) -> None:
        for steps in (
            {"cohort_civic_publish": refused("civic", "epoch_not_transferred")},
            {
                "cohort_civic_publish": refused("civic", "missed_tick"),
                "cohort_land_use_publish": refused("land_use", "epoch_not_transferred"),
            },
            # A refusal that gives no code.
            {"cohort_civic_publish": refused("civic", "")},
        ):
            with self.subTest(steps=sorted(steps)):
                slot = self.add_slot(steps=step_events(steps))
                request = self.assert_requests(self.evaluate("07:40", revision="new", failed=None), FULL_JOB)
                self.assertEqual(request.tags[CATCH_UP_SCHEDULE], full_civic_12h_schedule.name)
                self.instance.delete_run(slot)

    def test_a_missed_tick_refusal_outside_a_cohort_publish_step_is_repeated(self) -> None:
        # A build step that fails takes the steps after it with it, so those are still owed.
        self.add_slot(steps=step_events({"cohort_land_use": refused("Land", "missed_tick")}))
        self.assert_requests(self.evaluate("07:40", revision="new", failed=None), FULL_JOB)

    def test_a_step_that_never_finished_beside_a_missed_tick_refusal_is_repeated(self) -> None:
        # The run stopped while the optional refresh was still running.
        events = step_events({
            "cohort_civic_publish": refused("civic", "missed_tick"),
            "r2_gap_refresh": succeeds,
        })
        started_only = [
            event for event in events
            if event.step_key != "r2_gap_refresh" or event.event_type == DagsterEventType.STEP_START
        ]
        self.assertEqual(
            [event.event_type for event in started_only if event.step_key == "r2_gap_refresh"],
            [DagsterEventType.STEP_START],
        )
        self.add_slot(steps=started_only)
        self.assert_requests(self.evaluate("07:40", revision="new", failed=None), FULL_JOB)

    def test_unreadable_step_failures_are_repeated(self) -> None:
        instance = mock.Mock()
        instance.all_logs.side_effect = RuntimeError("unreadable")
        self.assertEqual(definitions._missed_tick_refusals(instance, "run"), [])

    def test_a_fenced_refusal_carries_its_code_beside_the_unchanged_description(self) -> None:
        [failure] = [
            event for event in step_events({"cohort_civic_publish": refused("civic", "missed_tick")})
            if event.event_type == DagsterEventType.STEP_FAILURE
        ]
        user_failure = failure.step_failure_data.user_failure_data
        self.assertEqual(user_failure.description, "civic fenced publication refused: missed_tick")
        self.assertEqual(
            {key: value.value for key, value in user_failure.metadata.items()},
            {"fenced_publication": "civic", "refusal_code": "missed_tick"},
        )

    # What stops it.

    def test_an_attempt_in_progress_or_succeeded_stops_it(self) -> None:
        for status, reason in (
            (DagsterRunStatus.STARTED, "in progress"),
            (DagsterRunStatus.SUCCESS, "recovered"),
        ):
            with self.subTest(status=status):
                slot = self.add_slot()
                self.add_attempt(slot, status)
                evaluation = self.evaluate("09:40", revision="new")
                self.assert_skips(evaluation, reason)
                self.assertIn(slot, evaluation.skip_message)

    def test_three_attempts_are_the_limit(self) -> None:
        slot = self.add_slot()
        self.add_attempt(slot, start="07:40", end="07:45")
        self.add_attempt(slot, start="07:50", end="07:55")
        self.assert_requests(self.evaluate("09:40", revision="new"), TAIL_JOB)
        self.add_attempt(slot, start="08:00", end="08:05")
        self.assert_skips(self.evaluate("09:40", revision="new"), "3 catch-up runs")

    def test_another_single_writer_run_stops_it(self) -> None:
        for status in (DagsterRunStatus.QUEUED, DagsterRunStatus.STARTED):
            with self.subTest(status=status):
                self.add_slot()
                other = self.add_run(procurement_fast_refresh_job.name, status, tags={}, start=at("07:35"))
                self.assert_skips(self.evaluate("07:40", revision="new"), "single-writer run")
                self.instance.delete_run(other)
                self.assert_requests(self.evaluate("07:40", revision="new"), TAIL_JOB)

    def test_the_tail_needs_30_minutes_before_the_procurement_margin(self) -> None:
        self.add_slot()
        self.assert_requests(self.evaluate("11:30", revision="new"), TAIL_JOB)
        self.assert_skips(self.evaluate("11:31", revision="new"), "procurement")

    def test_the_full_job_needs_90_minutes_before_the_procurement_margin(self) -> None:
        self.add_slot()
        failed = {"cohort_meetings"}
        self.assert_requests(self.evaluate("10:30", revision="new", failed=failed), FULL_JOB)
        self.assert_skips(self.evaluate("10:31", revision="new", failed=failed), "procurement")

    def test_the_window_reopens_after_the_procurement_tick(self) -> None:
        self.add_slot()
        request = self.assert_requests(self.evaluate("13:00", revision="new"), TAIL_JOB)
        self.assertEqual(
            float(request.tags[OPTIONAL_REFRESH_CUTOFF_TAG]), at("18:15") - PROCUREMENT_START_MARGIN_S,
        )

    def test_the_next_full_tick_needs_60_minutes(self) -> None:
        # With today's schedules the procurement margin always ends first, so a
        # later margin is needed to see this limit on its own.
        self.add_slot()
        with mock.patch.object(definitions, "PROCUREMENT_START_MARGIN_S", -3600):
            self.assert_requests(self.evaluate("17:30", revision="new"), TAIL_JOB)
            self.assert_skips(self.evaluate("17:31", revision="new"), "next full refresh")

    def test_only_a_failed_slot_run_counts(self) -> None:
        self.assert_skips(self.evaluate("07:40", revision="new"), "no scheduled full refresh")
        for status in (DagsterRunStatus.SUCCESS, DagsterRunStatus.CANCELED, DagsterRunStatus.STARTED):
            with self.subTest(status=status):
                self.add_slot(status)
                self.assert_skips(self.evaluate("07:40", revision="new"), status.value)

    def test_a_failure_older_than_the_latest_full_tick_is_ignored(self) -> None:
        self.add_slot(start=at("18:30:20", "2026-12-22"), end=at("19:30", "2026-12-22"))
        self.assert_skips(self.evaluate("07:40", revision="new"), "older than the latest full refresh")

    def test_the_environment_switch_turns_it_off(self) -> None:
        self.add_slot()
        for value in ("off", "OFF"):
            with self.subTest(value=value), mock.patch.dict(os.environ, CITYSCROLL_CATCH_UP_SENSOR=value):
                self.assert_skips(self.evaluate("07:40", revision="new"), "CITYSCROLL_CATCH_UP_SENSOR")

    # Registration and the tags the schedules write.

    def test_the_sensor_is_registered_and_runs_by_default(self) -> None:
        sensor = defs.resolve_sensor_def(SENSOR)
        self.assertEqual(sensor.default_status, DefaultSensorStatus.RUNNING)
        self.assertEqual(sensor.minimum_interval_seconds, 60)
        self.assertEqual({target.job_name for target in sensor.targets}, {TAIL_JOB, FULL_JOB})

    def test_only_the_full_schedule_records_the_code_revision(self) -> None:
        with mock.patch.object(definitions, "current_code_revision", return_value="abc"):
            full, delivery = (
                schedule.evaluate_tick(build_schedule_context(
                    scheduled_execution_time=datetime.fromtimestamp(tick, NEW_YORK),
                )).run_requests[0].tags
                for schedule, tick in (
                    (full_civic_12h_schedule, at("06:30")),
                    (warehouse_data_pr_daily_schedule, at("19:15")),
                )
            )
        self.assertEqual(full[REVISION], "abc")
        self.assertEqual({key for key in full if key.startswith("cityscroll/")}, {
            OPTIONAL_REFRESH_CUTOFF_TAG, REVISION,
        })
        self.assertEqual({key for key in delivery if key.startswith("cityscroll/")}, {
            OPTIONAL_REFRESH_CUTOFF_TAG, WAREHOUSE_DATA_PR_DATE_TAG,
        })


class CodeRevisionTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.git("init", "--quiet", "--initial-branch=main")
        self.commit()

    def git(self, *args: str, cwd: Path | None = None) -> str:
        return subprocess.check_output(
            ["git", "-c", "user.name=t", "-c", "user.email=t", *args], cwd=cwd or self.repo, text=True,
        ).strip()

    def commit(self) -> None:
        self.git("commit", "--quiet", "--allow-empty", "-m", "change")

    def revision(self, checkout: Path) -> str:
        with mock.patch.dict(os.environ, CITYSCROLL_DAGSTER_WORKSPACE=str(checkout)):
            return runner.current_code_revision()

    def test_head_matches_git_for_each_checkout_layout(self) -> None:
        head = self.git("rev-parse", "HEAD")
        detached = self.root / "detached"
        branch = self.root / "branch"
        self.git("worktree", "add", "--quiet", "--detach", str(detached))
        self.git("worktree", "add", "--quiet", "-b", "topic/one", str(branch))
        for checkout in (self.repo, detached, branch):
            self.assertEqual(runner.checkout_head(checkout), head)
        self.git("pack-refs", "--all")
        for checkout in (self.repo, branch):
            self.assertEqual(runner.checkout_head(checkout), head)

    def test_a_missing_or_plain_directory_has_no_head(self) -> None:
        plain = self.root / "plain"
        plain.mkdir()
        for checkout in (self.root / "missing", plain):
            self.assertEqual(runner.checkout_head(checkout), "")
            self.assertTrue(self.revision(checkout))

    def test_either_part_changes_the_revision(self) -> None:
        before = self.revision(self.repo)
        self.assertEqual(self.revision(self.repo), before)
        self.commit()
        after_commit = self.revision(self.repo)
        self.assertNotEqual(after_commit, before)
        with mock.patch.object(runner, "package_digests", return_value={"assets.py": "changed"}):
            self.assertNotEqual(self.revision(self.repo), after_commit)

    def test_unreadable_package_sources_do_not_raise(self) -> None:
        with mock.patch.object(runner, "package_digests", side_effect=OSError("unreadable")):
            self.assertTrue(self.revision(self.repo))


if __name__ == "__main__":
    unittest.main()
