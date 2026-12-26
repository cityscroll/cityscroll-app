"""The nightly Git delivery reports a missed delivery and can run its captures.

Measured on the scheduler host from 2026-12-18 to 2026-12-22: every nightly
delivery ended without a data pull request, and every one of those runs was
recorded as a success with a warning in the step log. The causes were a
two-hour limit the tail no longer fits in, and browser capture steps started
with a Python that has no browser driver.

* the assets run in process with the tail's launch recorded, so the limit, the
  environment and the failure are the assets' own;
* the job runs its three stages in process, so their order, what a failed or
  retired stage stops and which stages a run can select are the job's own;
* the browser runtime check runs the real `run_step` against stand-in
  interpreters written to a temporary directory.

No schedule, publisher, repository or browser is contacted.
"""
from __future__ import annotations

import datetime as dt
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from dagster import DagsterInstance, Failure, build_run_status_sensor_context

from cityscroll_dagster import assets, definitions
from cityscroll_dagster.definitions import defs, notify_on_run_failure, warehouse_data_pr_job
from cityscroll_dagster.runner import StepResult, run_step

OWNER_GATE = "tools/refresh_owner_epoch.mjs"
TAIL = ["bash", "ops/dagster/warehouse-data-pr.sh"]
RUN_AT = "2026-12-22T19:15:00-05:00"
BROWSER_BIN = Path("/fixture/browser-python/bin")
# Measured 2026-12-22: 73 minutes of acquisition (the Council session roll
# call alone took 66), 7 of rebuild and 34 of verification, before the capture
# steps, the pin publications and the push.
MEASURED_DELIVERY_S = (73 + 7 + 34) * 60
STAGES = {
    "warehouse_data_pr_acquire": "acquire",
    "warehouse_data_pr_verify": "verify",
    "warehouse_data_pr": "deliver",
}


def _interpreter(directory: Path, body: str) -> Path:
    bin_dir = directory / "bin"
    bin_dir.mkdir(parents=True)
    python = bin_dir / "python3"
    python.write_text(f"#!/bin/sh\n{body}\n", encoding="utf-8")
    python.chmod(python.stat().st_mode | stat.S_IXUSR)
    return bin_dir


def _deliver(
    *, remaining: float = 4 * 60 * 60, tail=None, browser_bin=BROWSER_BIN, tags=None, asset=assets.warehouse_data_pr,
):
    """Run one stage's asset alone. Return its result, the tail launches and the log."""
    now = dt.datetime.fromisoformat(RUN_AT).timestamp()
    run_tags = {
        assets.WAREHOUSE_DATA_PR_DATE_TAG: "20261222",
        assets.OPTIONAL_REFRESH_CUTOFF_TAG: str(now + remaining),
    } if tags is None else tags
    context = SimpleNamespace(
        run=SimpleNamespace(tags=run_tags), log=mock.Mock(),
        instance=mock.Mock(get_latest_materialization_event=mock.Mock(return_value=None)),
    )
    launches: list[dict] = []

    def step(command, *, cwd, env=None, **kwargs) -> StepResult:
        command = list(command)
        if command[:2] == TAIL:
            launches.append({"command": command, "env": dict(env or {}), **kwargs})
            if tail is not None:
                return tail(command)
        return StepResult(command=command, returncode=0, duration_s=0.01, stdout_tail="", stderr_tail="")

    def browser(_env, _workspace):
        if isinstance(browser_bin, Exception):
            raise browser_bin
        return browser_bin

    with (
        mock.patch.object(assets.time, "time", return_value=now),
        mock.patch.object(assets, "resolve_staging_workspace", return_value=Path("/fixture/staging")),
        mock.patch.object(assets, "build_refresh_env", return_value={"GH_TOKEN": "fixture", "PATH": "/usr/bin"}),
        mock.patch.object(assets, "_browser_python_bin", side_effect=browser),
        mock.patch.object(assets, "run_step", side_effect=step),
    ):
        try:
            result = asset.op.compute_fn.decorated_fn(context)
        except Failure as failure:
            return failure, launches, context.log
    return result, launches, context.log


def _exits(code: int, stderr: str = "", stdout: str = ""):
    return lambda command: StepResult(
        command=command, returncode=code, duration_s=0.01, stdout_tail=stdout, stderr_tail=stderr,
    )


def _run_job(*, tail=None, **execute):
    """Run the delivery job in process. Return its result and the tail launches in order."""
    now = dt.datetime.fromisoformat(RUN_AT).timestamp()
    tags = {
        assets.WAREHOUSE_DATA_PR_DATE_TAG: "20261222",
        assets.OPTIONAL_REFRESH_CUTOFF_TAG: str(now + 4 * 60 * 60),
    }
    launches: list[dict] = []

    def step(command, *, cwd, env=None, **_kwargs) -> StepResult:
        command = list(command)
        if command[:2] == TAIL:
            stage = env[assets.WAREHOUSE_DATA_PR_STAGE_ENV]
            launches.append({"command": command, "stage": stage})
            if tail is not None:
                return tail(stage)(command)
        return StepResult(command=command, returncode=0, duration_s=0.01, stdout_tail="", stderr_tail="")

    with (
        mock.patch.object(assets.time, "time", return_value=now),
        mock.patch.object(assets, "resolve_staging_workspace", return_value=Path("/fixture/staging")),
        mock.patch.object(assets, "build_refresh_env", side_effect=lambda *_: {"GH_TOKEN": "fixture"}),
        mock.patch.object(assets, "_browser_python_bin", return_value=BROWSER_BIN),
        mock.patch.object(assets, "run_step", side_effect=step),
    ):
        result = defs.resolve_job_def(warehouse_data_pr_job.name).execute_in_process(
            instance=DagsterInstance.ephemeral(), tags=tags, raise_on_error=False, **execute,
        )
    return result, launches


def _materialized(result) -> dict[str, dict]:
    """What each stage recorded, keyed by asset, in the order the stages finished."""
    return {
        event.asset_key.to_user_string(): {
            name: value.value for name, value in event.materialization.metadata.items()
        }
        for event in result.get_asset_materialization_events()
    }


class DeliveryStagesTest(unittest.TestCase):
    def test_each_stage_launches_the_same_tail_with_its_own_stage(self) -> None:
        commands = []
        for name, stage in STAGES.items():
            with self.subTest(asset=name):
                outcome, launches, _log = _deliver(asset=getattr(assets, name), tail=_exits(0))
                self.assertEqual(len(launches), 1)
                self.assertEqual(launches[0]["env"][assets.WAREHOUSE_DATA_PR_STAGE_ENV], stage)
                self.assertEqual(outcome.metadata["stage"], stage)
                commands.append(launches[0]["command"])
        self.assertEqual(commands, [[*TAIL, "20261222", "/fixture/staging-data-pr"]] * 3)

    def test_every_outcome_names_its_stage(self) -> None:
        def stopped(command):
            raise subprocess.TimeoutExpired(command, 1)

        for name, stage in STAGES.items():
            asset = getattr(assets, name)
            with self.subTest(asset=name):
                unscheduled, _launches, _log = _deliver(asset=asset, tags={})
                self.assertEqual(unscheduled.metadata["stage"], stage)
                for case in (
                    {"remaining": 0},
                    {"browser_bin": RuntimeError("not installed")},
                    {"tail": stopped},
                    {"tail": _exits(1, "refused")},
                ):
                    failure, _launches, _log = _deliver(asset=asset, **case)
                    self.assertIsInstance(failure, Failure)
                    self.assertEqual(failure.metadata["stage"].value, stage)

    def test_the_job_runs_acquire_then_verify_then_deliver(self) -> None:
        nodes = {node.name for node in defs.resolve_job_def(warehouse_data_pr_job.name).graph.nodes}
        self.assertEqual(nodes, set(STAGES))
        result, launches = _run_job()
        self.assertTrue(result.success)
        self.assertEqual([launch["stage"] for launch in launches], ["acquire", "verify", "deliver"])
        self.assertEqual(list(_materialized(result)), list(STAGES))

    def test_a_failed_acquisition_stops_the_later_stages(self) -> None:
        result, launches = _run_job(tail=lambda stage: _exits(1 if stage == "acquire" else 0, "hard stop"))
        self.assertFalse(result.success)
        self.assertEqual([launch["stage"] for launch in launches], ["acquire"])
        self.assertEqual(
            [event.step_key for event in result.get_step_failure_events()], ["warehouse_data_pr_acquire"],
        )
        self.assertEqual(_materialized(result), {})

    def test_a_run_can_select_only_the_later_stages(self) -> None:
        result, launches = _run_job(asset_selection=[
            assets.warehouse_data_pr_verify.key, assets.warehouse_data_pr.key,
        ])
        self.assertTrue(result.success)
        self.assertEqual([launch["stage"] for launch in launches], ["verify", "deliver"])

    def test_a_retired_trigger_stops_after_acquisition(self) -> None:
        retired = f"{assets.WAREHOUSE_DATA_PR_RETIRED_MARKER}\n"
        result, launches = _run_job(tail=lambda _stage: _exits(0, stdout=retired))
        self.assertTrue(result.success)
        self.assertEqual([launch["stage"] for launch in launches], ["acquire"])
        recorded = _materialized(result)
        self.assertEqual(recorded["warehouse_data_pr_acquire"]["retirement"], "deactivated")
        for name in ("warehouse_data_pr_verify", "warehouse_data_pr"):
            self.assertEqual(
                recorded[name], {"status": "retired", "retirement": "deactivated", "stage": STAGES[name]},
            )


class MissedDeliveryFailsTheStepTest(unittest.TestCase):
    def test_a_delivery_that_exits_nonzero_fails_the_step(self) -> None:
        refusal = "The committed read-model rebuild did not verify; refusing to publish this refresh."
        outcome, launches, _log = _deliver(tail=_exits(1, f"earlier line\n{refusal}\n"))
        self.assertEqual(len(launches), 1)
        self.assertIsInstance(outcome, Failure)
        self.assertFalse(outcome.allow_retries)
        self.assertEqual(outcome.metadata["status"].value, "gap")
        self.assertEqual(outcome.metadata["exit_code"].value, 1)
        # The last line the tail wrote names the reason in the run page.
        self.assertIn(refusal, outcome.description)

    def test_a_failed_delivery_records_stdout_tail_alongside_stderr(self) -> None:
        refusal = "The committed read-model rebuild did not verify; refusing to publish this refresh."
        stdout = "ok 1 - good\nnot ok 2 - failing gate test\n"
        stderr = f"site-node gates failed; refreshed data must not be published\n{refusal}\n"
        outcome, _launches, log = _deliver(tail=_exits(1, stderr=stderr, stdout=stdout))
        self.assertIsInstance(outcome, Failure)
        self.assertIn(refusal, outcome.metadata["output_tail"].value)
        self.assertEqual(outcome.metadata["stdout_tail"].value, stdout[-1500:])
        logged = "\n".join(str(call.args[0]) for call in log.error.call_args_list)
        self.assertIn("not ok 2 - failing gate test", logged)
        self.assertIn(refusal, logged)

    def test_a_delivery_stopped_at_its_limit_fails_the_step(self) -> None:
        def stopped(command):
            raise subprocess.TimeoutExpired(command, 1)

        outcome, _launches, _log = _deliver(tail=stopped)
        self.assertIsInstance(outcome, Failure)
        self.assertFalse(outcome.allow_retries)
        self.assertEqual(outcome.metadata["status"].value, "gap")
        self.assertEqual(outcome.metadata["error_type"].value, "TimeoutExpired")
        self.assertIn("timed out after 1 seconds", outcome.description)

    def test_a_scheduled_delivery_that_starts_after_its_window_fails_the_step(self) -> None:
        for remaining in (0, -60, float("nan")):
            with self.subTest(remaining=remaining):
                outcome, launches, _log = _deliver(remaining=remaining)
                self.assertEqual(launches, [])
                self.assertIsInstance(outcome, Failure)
                self.assertEqual(outcome.metadata["status"].value, "window_expired")

    def test_a_run_without_a_scheduled_date_is_not_a_missed_delivery(self) -> None:
        outcome, launches, _log = _deliver(tags={})
        self.assertEqual(launches, [])
        self.assertEqual(outcome.metadata["status"], "not_scheduled")

    def test_a_completed_delivery_still_materializes(self) -> None:
        outcome, launches, _log = _deliver(tail=_exits(0))
        self.assertEqual(len(launches), 1)
        self.assertEqual(outcome.metadata["status"], "completed")

    def test_a_failed_delivery_fails_its_run_and_notifies(self) -> None:
        now = dt.datetime.fromisoformat(RUN_AT).timestamp()
        tags = {
            assets.WAREHOUSE_DATA_PR_DATE_TAG: "20261222",
            assets.OPTIONAL_REFRESH_CUTOFF_TAG: str(now + 4 * 60 * 60),
        }

        def step(command, *, cwd, env=None, **_kwargs) -> StepResult:
            command = list(command)
            failed = command[:2] == TAIL and env[assets.WAREHOUSE_DATA_PR_STAGE_ENV] == "deliver"
            return StepResult(
                command=command, returncode=1 if failed else 0, duration_s=0.01, stdout_tail="",
                stderr_tail="The committed read-model rebuild did not verify; refusing to publish this refresh.\n"
                if failed else "",
            )

        with tempfile.TemporaryDirectory() as tmp:
            notifier = Path(tmp) / "notify"
            notifier.write_text("", encoding="utf-8")
            instance = DagsterInstance.ephemeral()
            with (
                mock.patch.dict(os.environ, {
                    "CITYSCROLL_FAILURE_NOTIFY_BIN": str(notifier),
                    "CITYSCROLL_FAILURE_RECORD_DIR": str(notifier.parent / "failure-records"),
                }),
                mock.patch.object(assets.time, "time", return_value=now),
                mock.patch.object(assets, "resolve_staging_workspace", return_value=Path(tmp) / "staging"),
                mock.patch.object(assets, "_browser_python_bin", return_value=BROWSER_BIN),
                mock.patch.object(assets, "run_step", side_effect=step),
            ):
                result = defs.resolve_job_def(warehouse_data_pr_job.name).execute_in_process(
                    instance=instance, tags=tags, raise_on_error=False,
                )
                self.assertFalse(result.success)
                failures = result.get_step_failure_events()
                self.assertEqual([event.step_key for event in failures], ["warehouse_data_pr"])
                self.assertIn("refusing to publish", failures[0].step_failure_data.error.message)
                # A missed delivery is reported once. It is not retried.
                self.assertEqual(
                    [event.step_key for event in result.filter_events(lambda event: event.is_step_start)],
                    list(STAGES),
                )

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
            self.assertEqual(argv[0], str(notifier))
            self.assertIn(warehouse_data_pr_job.name, argv[-1])
            self.assertIn("warehouse_data_pr", argv[-1])

    def test_a_failed_delivery_fails_only_its_own_job(self) -> None:
        for job in defs.jobs:
            resolved = defs.resolve_job_def(job.name)
            for stage in STAGES:
                with self.subTest(job=job.name, stage=stage):
                    self.assertEqual(
                        resolved.graph.has_node_named(stage), job.name == warehouse_data_pr_job.name,
                    )


class DeliveryLimitTest(unittest.TestCase):
    def test_the_delivery_limit_covers_a_measured_night(self) -> None:
        self.assertGreater(assets.WAREHOUSE_DATA_PR_BUDGET_S, MEASURED_DELIVERY_S * 1.5)

    def test_the_delivery_runs_to_its_own_limit_or_the_procurement_margin(self) -> None:
        for remaining in (30, 3 * 60 * 60, assets.WAREHOUSE_DATA_PR_BUDGET_S + 60):
            with self.subTest(remaining=remaining):
                _outcome, launches, _log = _deliver(remaining=remaining, tail=_exits(0))
                self.assertEqual(launches[0]["timeout_s"], min(remaining, assets.WAREHOUSE_DATA_PR_BUDGET_S))
                self.assertTrue(launches[0]["kill_process_group"])


class BrowserRuntimeTest(unittest.TestCase):
    def test_the_rebuild_is_handed_the_checked_browser_python(self) -> None:
        _outcome, launches, _log = _deliver(tail=_exits(0))
        self.assertEqual(launches[0]["env"][assets.REBUILD_PYTHON_BIN_ENV], str(BROWSER_BIN))
        # Acquisition keeps the interpreter the host gives it.
        self.assertEqual(launches[0]["env"]["PATH"], "/usr/bin")

    def test_a_host_without_the_browser_runtime_stops_before_acquisition(self) -> None:
        missing = RuntimeError("the shared browser Python environment is not installed")
        outcome, launches, _log = _deliver(browser_bin=missing)
        self.assertEqual(launches, [])
        self.assertIsInstance(outcome, Failure)
        self.assertFalse(outcome.allow_retries)
        self.assertEqual(outcome.metadata["status"].value, "gap")
        self.assertEqual(outcome.metadata["reason"].value, "browser_runtime_unavailable")
        self.assertIn("make setup-a11y", outcome.description)

    def test_the_environment_follows_the_repository_convention(self) -> None:
        for env, expected in [
            ({"CROL_A11Y_VENV": "/opt/shared/a11y"}, Path("/opt/shared/a11y")),
            ({"XDG_DATA_HOME": "/data", "HOME": "/srv/operator"}, Path("/data/cityscroll/a11y-python")),
            ({"HOME": "/srv/operator"}, Path("/srv/operator/.local/share/cityscroll/a11y-python")),
        ]:
            with self.subTest(env=env):
                self.assertEqual(assets._browser_python_home(env), expected)

    def test_an_interpreter_that_opens_a_browser_is_accepted(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = _interpreter(Path(tmp) / "venv", 'echo "$@" > "$PROBE_OUT"; exit 0')
            seen = Path(tmp) / "probe.txt"
            env = {**os.environ, "CROL_A11Y_VENV": str(bin_dir.parent), "PROBE_OUT": str(seen)}
            with mock.patch.object(assets, "run_step", side_effect=run_step):
                self.assertEqual(assets._browser_python_bin(env, Path(tmp)), bin_dir)
            # The check starts the browser the captures start, not just an import.
            self.assertIn("chromium.launch", seen.read_text(encoding="utf-8"))

    def test_an_interpreter_without_a_browser_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            for label, body in [
                ("no driver", 'echo "ModuleNotFoundError: No module named \'playwright\'" >&2; exit 1'),
                ("no browser build", 'echo "Executable doesn\'t exist" >&2; exit 1'),
            ]:
                with self.subTest(label):
                    bin_dir = _interpreter(Path(tmp) / label.replace(" ", "-"), body)
                    env = {**os.environ, "CROL_A11Y_VENV": str(bin_dir.parent)}
                    with mock.patch.object(assets, "run_step", side_effect=run_step):
                        with self.assertRaises(RuntimeError):
                            assets._browser_python_bin(env, Path(tmp))
            with self.subTest("not installed"):
                env = {**os.environ, "CROL_A11Y_VENV": str(Path(tmp) / "absent")}
                with self.assertRaises(RuntimeError):
                    assets._browser_python_bin(env, Path(tmp))


if __name__ == "__main__":
    unittest.main()
