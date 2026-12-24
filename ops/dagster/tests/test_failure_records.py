"""A failed run leaves one record that says what failed, when and why.

Each case runs a real job in process against an ephemeral instance, so the
record is built from the events Dagster writes, not from a stand-in.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from dagster import (
    DagsterInstance, Failure, MaterializeResult, MetadataValue, RetryPolicy, asset, build_run_status_sensor_context, job,
    materialize, op,
)

from cityscroll_dagster import definitions, failure_records
from cityscroll_dagster.definitions import defs, notify_on_run_failure
from cityscroll_dagster.runner import StepCommandError, StepTimeout, run_step


@op
def acquire() -> int:
    return 1


@op
def bare(_start: int) -> None:
    raise ValueError("listing page 4 has no table")


@op
def named(_start: int) -> None:
    raise Failure(description="Refresh gap: tools/fetch.mjs failed (exit 1)", metadata={
        "output_tail": "fetching\nError: publisher said 503 for token=abc123secret\n", "failed_commands": "tools/fetch.mjs",
    }, allow_retries=False)


@op
def command(_start: int) -> None:
    run_step([sys.executable, "-c", "import sys; print('page 9'); sys.exit('no route to publisher')"], cwd=Path("/"))


def _tool(body: str) -> list[str]:
    folder = Path(tempfile.mkdtemp(prefix="cityscroll-tool-")) / "tools"
    folder.mkdir()
    (folder / "publish.py").write_text(body, encoding="utf-8")
    # Longer than one alert, as a real publication command is.
    return [sys.executable, str(folder / "publish.py"), *[f"--option-{n:02d}={'x' * 40}" for n in range(16)]]


@op
def long_command(_start: int) -> None:
    run_step(_tool("import sys; print('uploading'); sys.exit('Error: bucket refused the write')"), cwd=Path("/"))


@op(retry_policy=RetryPolicy(max_retries=1))
def killed(_start: int) -> None:
    run_step(_tool("import os, signal; os.kill(os.getpid(), signal.SIGTERM)"), cwd=Path("/"))


@op
def after(_done) -> None:
    raise AssertionError("never reached")


@op(retry_policy=RetryPolicy(max_retries=1))
def flaky(_start: int) -> None:
    raise RuntimeError("still closed")


def _job(step, name):
    @job(name=name)
    def built():
        after(step(acquire()))
    return built


class FailureRecordTest(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = Path(tempfile.mkdtemp(prefix="cityscroll-failure-records-"))
        self.notifier = self.directory / "notify"
        self.notifier.write_text("", encoding="utf-8")
        self.records = self.directory / "records"
        patch = mock.patch.dict(os.environ, {
            "CITYSCROLL_FAILURE_NOTIFY_BIN": str(self.notifier), failure_records.RECORD_DIR_ENV: str(self.records),
        })
        patch.start()
        self.addCleanup(patch.stop)

    def _alert(self, step, name="nightly_job"):
        instance = DagsterInstance.ephemeral()
        result = _job(step, name).execute_in_process(instance=instance, raise_on_error=False)
        self.assertFalse(result.success)
        context = build_run_status_sensor_context(
            sensor_name=notify_on_run_failure.name, dagster_event=result.get_run_failure_event(),
            dagster_instance=instance, dagster_run=result.dagster_run,
        ).for_run_failure()
        with mock.patch.object(definitions.subprocess, "run") as notify:
            notify_on_run_failure(context)
        [path] = self.records.glob("*.json")
        return json.loads(path.read_text(encoding="utf-8")), notify.call_args.args[0]

    def test_a_bare_error_is_reported_with_its_message_its_time_and_what_had_finished(self) -> None:
        record, argv = self._alert(bare)
        [failed] = record["failed"]
        self.assertEqual(failed["step"], "bare")
        self.assertIn("ValueError: listing page 4 has no table", failed["reason"])
        self.assertRegex(failed["started_at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
        self.assertRegex(failed["ended_at"], r"Z$")
        self.assertEqual(record["finished"], ["acquire"])
        self.assertEqual(record["not_run"], ["after"])
        self.assertIn("nightly_job / bare failed at", argv[-1])
        self.assertIn("listing page 4 has no table", argv[-1])
        self.assertTrue(any(part.endswith("nightly_job:bare") for part in argv))

    def test_a_named_failure_carries_its_command_output_without_credentials(self) -> None:
        record, argv = self._alert(named)
        self.assertIn("tools/fetch.mjs failed (exit 1)", argv[-1])
        self.assertIn("publisher said 503", argv[-1])
        self.assertEqual(record["failed"][0]["metadata"]["failed_commands"], "tools/fetch.mjs")
        self.assertNotIn("abc123secret", json.dumps(record) + argv[-1])

    def test_credentials_are_removed_in_every_shape_and_the_record_survives(self) -> None:
        secret = "abc123def456"
        for text in (
            f'fetch "https://data.example/r.json?$$app_token={secret}" 403', f'{{"token": "{secret}"}}', f'{{\\"token\\": \\"{secret}\\"}}',
            f"AWS_SECRET_ACCESS_KEY={secret}", f"authorization: token {secret}", f"Authorization: Bearer {secret}",
            f"tool --token {secret} --all", f"https://user:{secret}@host/x", f"R2_ACCESS_KEY_ID: {secret}",
        ):
            for value in (text, {"output_tail": text}, [{"deep": [text]}]):
                self.assertNotIn(secret, json.dumps(failure_records.redact_all(value)), text)
        self.assertNotIn(secret, json.dumps(failure_records.redact_all({"command": ["node", "x.mjs", "--token", secret]})))
        plain = "run_key: plane-1; tools/fetch.mjs failed (exit 1) at https://data.example/r.json?limit=5"
        self.assertEqual(failure_records.redact(plain), plain)

    def test_a_failed_command_is_reported_with_its_exit_code_and_last_line(self) -> None:
        record, argv = self._alert(command)
        self.assertIn("exit 1", record["failed"][0]["reason"])
        self.assertIn("no route to publisher", record["failed"][0]["detail"])
        self.assertIn("exit 1", argv[-1])

    def test_a_long_command_does_not_push_its_error_out_of_the_alert(self) -> None:
        record, argv = self._alert(long_command)
        self.assertIn("publish.py failed (exit 1)", argv[-1])
        self.assertIn("Error: bucket refused the write", argv[-1])
        self.assertNotIn("--option-", argv[-1])
        self.assertIn("--option-15=", record["failed"][0]["detail"])

    def test_a_killed_command_names_the_signal_on_every_attempt(self) -> None:
        record, argv = self._alert(killed)
        self.assertRegex(argv[-1], r"publish\.py was stopped by SIGTERM after [\d.]+ seconds and printed nothing")
        self.assertRegex(record["failed"][0]["earlier_attempts"][0]["reason"], r"publish\.py was stopped by SIGTERM")

    def test_each_attempt_is_kept(self) -> None:
        record, _argv = self._alert(flaky)
        [failed] = record["failed"]
        self.assertEqual(failed["attempts"], 2)
        self.assertIn("still closed", failed["earlier_attempts"][0]["reason"])
        # Dagster's own message at this point is only "Exceeded max_retries".
        self.assertIn("still closed", failed["reason"])
        self.assertIn("still closed", _argv[-1])

    def test_the_alert_goes_out_when_the_record_cannot_be_built(self) -> None:
        instance = DagsterInstance.ephemeral()
        result = _job(bare, "nightly_job").execute_in_process(instance=instance, raise_on_error=False)
        context = build_run_status_sensor_context(
            sensor_name=notify_on_run_failure.name, dagster_event=result.get_run_failure_event(),
            dagster_instance=instance, dagster_run=result.dagster_run,
        ).for_run_failure()
        with (
            mock.patch.object(definitions, "build_failure_record", side_effect=KeyError("event")),
            mock.patch.object(definitions.subprocess, "run") as notify,
        ):
            notify_on_run_failure(context)
        self.assertIn("nightly_job", notify.call_args.args[0][-1])

    def test_a_builder_that_fails_inside_a_finished_run_is_recorded_and_sent(self) -> None:
        def finish(failures):
            @asset(name="cohort_contracts_awards")
            def cohort():
                return MaterializeResult(metadata={"failures": MetadataValue.json(failures)})
            instance = DagsterInstance.ephemeral()
            result = materialize([cohort], instance=instance)
            context = build_run_status_sensor_context(
                sensor_name="notify_on_failed_builder", dagster_event=result.get_run_success_event(),
                dagster_instance=instance, dagster_run=result.dagster_run,
            )
            with mock.patch.object(definitions.subprocess, "run") as notify:
                definitions.notify_on_failed_builder(context)
            return notify
        finish([]).assert_not_called()
        self.assertFalse(self.records.exists())
        notify = finish([{
            "script": "tools/timing.mjs", "returncode": 1, "stderr_tail": "Error: 9 rows, receipt says 8\ntoken=abc123secret",
        }])
        sent = notify.call_args.args[0]
        self.assertIn("finished without part of its data. tools/timing.mjs failed at ", sent[-1])
        self.assertIn("(exit 1): Error: 9 rows, receipt says 8", sent[-1])
        self.assertIn("tools/timing.mjs", sent[sent.index("--dedup-key") + 1])
        [path] = self.records.glob("*.json")
        record = path.read_text(encoding="utf-8")
        self.assertEqual(json.loads(record)["failed_builders"][0]["step"], "cohort_contracts_awards")
        self.assertNotIn("abc123secret", record)
        self.assertTrue(defs.resolve_sensor_def("notify_on_failed_builder"))

    def test_failures_in_every_code_location_reach_the_sensor(self) -> None:
        self.assertTrue(defs.resolve_sensor_def("notify_on_run_failure")._monitor_all_code_locations)

    def test_the_latest_failures_can_be_listed_and_opened(self) -> None:
        record, _argv = self._alert(bare)
        with mock.patch("sys.stdout") as out:
            self.assertEqual(failure_records.main([]), 0)
            self.assertEqual(failure_records.main([record["run_id"]]), 0)
        printed = "".join(str(call.args[0]) for call in out.write.call_args_list)
        self.assertIn("listing page 4 has no table", printed)


class StepOutputTest(unittest.TestCase):
    def test_a_command_stopped_at_its_limit_keeps_what_it_printed(self) -> None:
        script = "import sys,time; print('page 41 of 616', flush=True); time.sleep(30)"
        for group in (False, True):
            with self.subTest(kill_process_group=group), self.assertRaises(StepTimeout) as stopped:
                run_step([sys.executable, "-c", script], cwd=Path("/"), timeout_s=2, kill_process_group=group)
            self.assertIsInstance(stopped.exception, subprocess.TimeoutExpired)
            self.assertIn("page 41 of 616", stopped.exception.stdout_tail)
            self.assertIn("2 second limit", str(stopped.exception))

    def test_a_failed_command_carries_its_result(self) -> None:
        with self.assertRaises(StepCommandError) as failed:
            run_step([sys.executable, "-c", "raise SystemExit(4)"], cwd=Path("/"))
        self.assertEqual(failed.exception.result.returncode, 4)


if __name__ == "__main__":
    unittest.main()
