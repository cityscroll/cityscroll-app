"""The opt-in procurement fenced publisher hook in `cohort_procurement`.

Both refresh clocks select the procurement cohort, so each one offers its run to
the installed publisher under its own schedule name. Every check here records
commands in process; none contacts a publisher, a ledger or a bucket.
"""
from __future__ import annotations

import datetime as dt
import io
import json
import os
import re
import shutil
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from dagster import DagsterInstance, Failure, build_asset_context, build_schedule_context
from dagster._core.storage.dagster_run import DagsterRun
from dagster._utils.schedules import cron_string_iterator

from cityscroll_dagster import assets
from cityscroll_dagster.definitions import (
    defs,
    full_civic_12h_schedule,
    full_civic_refresh_job,
    procurement_6h_schedule,
    procurement_fast_refresh_job,
)
from cityscroll_dagster.runner import StepResult
try:
    from snapshot_fixture import commit_snapshot
except ImportError:  # run as `python -m unittest tests.<module>`
    from tests.snapshot_fixture import commit_snapshot

RUN_AT = "2026-12-14T23:15:00.000Z"
STAGED_GROUP = "20261214T233500Z-aaaaaaaaaaaa"
APP_REVISION = "c" * 40
PUBLISHER = "procurement-publish.mjs"
SWITCHES = "tools/release_group_switches.mjs"
# The publisher's own run key rule for a manual admission.
PUBLISHER_RUN_KEY = re.compile(r"^[a-z0-9][a-z0-9-]{7,79}$")
CLOCKS = (
    (procurement_6h_schedule, procurement_fast_refresh_job),
    (full_civic_12h_schedule, full_civic_refresh_job),
)
REFUSED = json.dumps({
    "schema": "cityscroll.procurement_installed_publisher.v1",
    "ok": False,
    "status": "refused",
    "code": "epoch_not_transferred",
    "served": "incumbent",
}, indent=2)


def _flag(command: list[str], name: str) -> str | None:
    return command[command.index(name) + 1] if name in command else None


def _is_publisher(command: list[str]) -> bool:
    return len(command) > 1 and command[1].endswith(PUBLISHER)


def _tick(schedule) -> dt.datetime:
    """The schedule's first tick after a fixed instant."""
    after = dt.datetime.fromisoformat("2026-12-14T12:00:00+00:00").timestamp()
    return next(cron_string_iterator(after, schedule.cron_schedule, schedule.execution_timezone))


def _scheduled_tags(schedule) -> dict[str, str]:
    """The tags a scheduled run carries: the schedule's own and the scheduler's."""
    evaluation = schedule.evaluate_tick(build_schedule_context(scheduled_execution_time=_tick(schedule)))
    return {**(evaluation.run_requests[0].tags or {}), **DagsterRun.tags_for_schedule(schedule)}


def _published(command: list[str], **kwargs) -> StepResult:
    Path(_flag(command, "--receipt-out")).write_text(json.dumps({
        "schema": "cityscroll.procurement_installed_publisher.v1",
        "ok": True,
        "group_id": "20261214T231500Z-fixture00001",
        "generation": 3,
        "epoch": 2,
        "descriptor_sha256": "e" * 64,
        "producer_commit": _flag(command, "--revision"),
        "vintage": RUN_AT,
        "schedule": _flag(command, "--schedule"),
        "tick": RUN_AT,
        "run_id": _flag(command, "--run-id"),
        "run_key": "fixture-slot-key",
        "admission": _flag(command, "--admission"),
    }), encoding="utf-8")
    return StepResult(command=command, returncode=0, duration_s=0.01, stdout_tail="", stderr_tail="")


def _refused(command: list[str], **kwargs) -> StepResult:
    return StepResult(command=command, returncode=1, duration_s=0.01, stdout_tail=REFUSED, stderr_tail="")


class RecordedRun:
    """Stands in for `run_step`: records each command, leaves the receipts the
    incumbent chain reads, and hands the publisher call to `publisher`."""

    def __init__(self, publisher=_published) -> None:
        self.commands: list[list[str]] = []
        self.publisher = publisher

    def __call__(self, command, *, cwd, env=None, timeout_s=0, check=True, **kwargs) -> StepResult:
        command = list(command)
        self.commands.append(command)
        if _is_publisher(command):
            assert check is False, "the hook reads the publisher's own refusal"
            return self.publisher(command)
        receipt = _flag(command, "--receipt-out")
        if receipt:
            payload = {"status": "rebuilt", "members": [], "consumer_handoff": {"state": "hydrated", "retired": True}}
            if "--stage-group" in command:
                payload = {"group_id": STAGED_GROUP}
            elif "--promote-group" in command:
                payload = {"status": "promoted", "group_id": _flag(command, "--group-id")}
            elif command[1] == "tools/first_class_refresh.mjs":
                # Nothing is due, so the optional refresh ends without a gap.
                payload = {"status": "succeeded", "commands": []}
            Path(receipt).parent.mkdir(parents=True, exist_ok=True)
            Path(receipt).write_text(json.dumps(payload), encoding="utf-8")
        stdout = ""
        if command[:2] == ["git", "rev-parse"]:
            stdout = APP_REVISION + "\n"
        elif command[1] == SWITCHES:
            stdout = "stage=1 activate=1\n"
        return StepResult(command=command, returncode=0, duration_s=0.01, stdout_tail=stdout, stderr_tail="")

    def publisher_calls(self) -> list[list[str]]:
        return [command for command in self.commands if _is_publisher(command)]

    def incumbent_chain(self) -> list[list[str]]:
        """Every command of the run except the publisher call and its revision lookup."""
        kept = []
        for index, command in enumerate(self.commands):
            following = self.commands[index + 1] if index + 1 < len(self.commands) else []
            if _is_publisher(command) or (command[:2] == ["git", "rev-parse"] and _is_publisher(following)):
                continue
            kept.append(command)
        return kept


class ProcurementPublisherHookTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="cityscroll-procurement-publisher-")).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.workspace = self.tmp / "workspace"
        (self.workspace / "site/data").mkdir(parents=True)
        # The scheduled full job reaches the optional refresh, which needs its release contracts.
        catalog = self.workspace / assets.R2_CATALOG
        catalog.parent.mkdir(parents=True)
        catalog.write_text(json.dumps({"datasets": [
            {"dataset_id": dataset_id, "git_commit": False, "paths": [f"site/data/{dataset_id}.json"]}
            for dataset_id in assets.OPTIONAL_REFRESH_DATASETS.values()
        ]}), encoding="utf-8")
        warehouse = self.tmp / "warehouse/duckdb"
        warehouse.mkdir(parents=True)
        (warehouse / "cityscroll.duckdb").write_bytes(b"")
        self.script = self.tmp / "data" / PUBLISHER
        self.script.parent.mkdir()
        self.script.write_text("// stub\n", encoding="utf-8")
        self.data_revision = commit_snapshot(self.script)
        self.state_dir = self.tmp / "state"
        self.state_dir.mkdir()
        (self.state_dir / "ledger.sqlite").write_bytes(b"")
        self.configured = {
            "CITYSCROLL_PROCUREMENT_PUBLISHER_SCRIPT": str(self.script),
            "CITYSCROLL_DATA_STATE_DIR": str(self.state_dir),
            "CITYSCROLL_DATA_REVISION": self.data_revision,
        }
        env = {
            "CITYSCROLL_DAGSTER_WORKSPACE": str(self.workspace),
            "CITYSCROLL_WAREHOUSE_ROOT": str(self.tmp / "warehouse"),
            "CITYSCROLL_R2_PUBLISH_BUCKET": "fixture-bucket",
            "CITYSCROLL_R2_PUBLISH_CHANNEL": "staging",
        }
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in (
            "CITYSCROLL_R2_PRODUCTION_WRITER",
            "CITYSCROLL_REFRESH_ENV_FILE",
            "CITYSCROLL_R2_TOKEN_FILE",
            "CITYSCROLL_CHECKBOOK_PUBLISHER_SCRIPT",
            "CITYSCROLL_LAND_PUBLISHER_SCRIPT",
            "CITYSCROLL_PUBLIC_ORIGIN",
            *self.configured,
        ):
            os.environ.pop(name, None)

    def _publish_documents(self, slot: str = "a") -> Path:
        """Leave a verified optional-refresh generation beside the worktree."""
        scratch = self.workspace.with_name(self.workspace.name + assets.OPTIONAL_REFRESH_SCRATCH_SUFFIX)
        data = scratch / slot / "site/data"
        data.mkdir(parents=True, exist_ok=True)
        (data / "open_notice_document_listings.json").write_text("{}", encoding="utf-8")
        (data / "procurement_documents.json").write_text("{}", encoding="utf-8")
        active = scratch / "active"
        active.unlink(missing_ok=True)
        active.symlink_to(slot)
        return data

    def _run_scheduled(self, schedule, job, run: RecordedRun, *, env: dict[str, str] | None = None):
        # The in-process jobs also execute the freshness check. Serve its
        # public head and descriptor from fixtures. The cohort assets read the
        # wall clock one minute after the schedule's tick.
        started = _tick(schedule).timestamp() + 60
        wall = SimpleNamespace(time=lambda: started, monotonic=time.monotonic)
        head = {"group_id": STAGED_GROUP}
        descriptor = {"members": [{"dataset_id": "money-award-links", "observed_at": RUN_AT}]}
        responses = [io.BytesIO(json.dumps(payload).encode("utf-8")) for payload in (head, descriptor)]
        with (
            mock.patch.dict(os.environ, env or {}),
            mock.patch.object(assets, "run_step", run),
            mock.patch.object(assets, "time", wall),
            mock.patch.object(assets, "sync_staging_worktree", return_value=APP_REVISION),
            mock.patch.object(assets, "assert_loaded_code_current"),
            mock.patch.object(assets.urllib.request, "urlopen", side_effect=responses),
            mock.patch.object(assets, "_dt", wraps=dt) as clock,
        ):
            clock.datetime.fromisoformat.side_effect = dt.datetime.fromisoformat
            clock.datetime.now.return_value = dt.datetime.fromisoformat(RUN_AT)
            resolve = getattr(defs, "resolve_job_def", None) or defs.get_job_def
            return resolve(job.name).execute_in_process(
                instance=DagsterInstance.ephemeral(), raise_on_error=False, tags=_scheduled_tags(schedule),
            )

    def _delivery(self, result) -> dict:
        materialization = next(
            event for event in result.get_asset_materialization_events()
            if event.asset_key.to_user_string() == "cohort_procurement"
        )
        return materialization.materialization.metadata["procurement_delivery"].value

    def _hook(self, env: dict[str, str], run: RecordedRun, *, tags: dict[str, str] | None = None):
        log = mock.Mock()
        context = SimpleNamespace(log=log, run=SimpleNamespace(tags=tags or {}), run_id="0f8fad5b-d9cb-469f-a165-70867728950e")
        with mock.patch.object(assets, "run_step", run):
            return assets._maybe_publish_procurement_head(context, self.workspace, env, "node"), log

    def test_unset_script_logs_not_configured_and_leaves_the_incumbent_chain_unchanged(self) -> None:
        self._publish_documents()
        for schedule, job in CLOCKS:
            with self.subTest(schedule=schedule.name):
                unset = RecordedRun()
                result = self._run_scheduled(schedule, job, unset, env={
                    # Everything but the script is present: the script alone is the opt-in.
                    "CITYSCROLL_DATA_STATE_DIR": str(self.state_dir),
                    "CITYSCROLL_DATA_REVISION": self.data_revision,
                })
                self.assertTrue(result.success)
                self.assertEqual(unset.publisher_calls(), [])
                self.assertEqual(self._delivery(result), {})
                steps = [" ".join(command) for command in unset.commands]
                self.assertEqual(sum("--stage-group procurement" in step for step in steps), 1)
                self.assertEqual(sum("--promote-group procurement" in step for step in steps), 1)

                # Configuring the publisher adds its call and changes nothing the
                # incumbent run does: same commands, same order, same arguments.
                configured = RecordedRun()
                self.assertTrue(self._run_scheduled(schedule, job, configured, env=self.configured).success)
                self.assertEqual(len(configured.publisher_calls()), 1)

                def stable(commands: list[list[str]]) -> list[list[str]]:
                    return [[re.sub(r"dagster-procurement-[0-9a-f]{8}", "dagster-procurement-RUN", part) for part in command]
                            for command in commands]

                self.assertEqual(stable(configured.incumbent_chain()), stable(unset.commands))

        # The revision is not an opt-in: it is read from the script's checkout.
        for missing in ("CITYSCROLL_PROCUREMENT_PUBLISHER_SCRIPT", "CITYSCROLL_DATA_STATE_DIR"):
            with self.subTest(missing=missing):
                run = RecordedRun()
                delivery, log = self._hook({**self.configured, missing: "  "}, run)
                self.assertIsNone(delivery)
                self.assertEqual(run.commands, [])
                log.info.assert_called_once_with("Procurement fenced publisher not configured; skipping.")

    def test_absent_script_or_ledger_skips_without_a_call(self) -> None:
        self._publish_documents()
        for remove in (self.script, self.state_dir / "ledger.sqlite"):
            with self.subTest(absent=remove.name):
                kept = remove.read_bytes()
                remove.unlink()
                run = RecordedRun()
                delivery, log = self._hook(dict(self.configured), run)
                remove.write_bytes(kept)
                self.assertIsNone(delivery)
                self.assertEqual(run.commands, [])
                log.info.assert_called_once_with("Procurement fenced publisher script or ledger absent; skipping.")

    def test_each_clock_calls_the_publisher_with_its_own_schedule_name(self) -> None:
        documents = self._publish_documents()
        seen = {}
        for schedule, job in CLOCKS:
            with self.subTest(schedule=schedule.name):
                run = RecordedRun()
                result = self._run_scheduled(schedule, job, run, env=self.configured)
                self.assertTrue(result.success)
                calls = run.publisher_calls()
                self.assertEqual(len(calls), 1)
                command = calls[0]
                seen[schedule.name] = _flag(command, "--schedule")
                self.assertEqual(command[1], str(self.script))
                self.assertIn("--installed", command)
                self.assertEqual(_flag(command, "--service-id"), "cityscroll-dagster")
                self.assertEqual(_flag(command, "--admission"), "scheduled")
                self.assertEqual(_flag(command, "--revision"), self.data_revision)
                self.assertEqual(_flag(command, "--app-revision"), APP_REVISION)
                self.assertEqual(_flag(command, "--state-dir"), str(self.state_dir))
                self.assertEqual(_flag(command, "--origin"), "https://cityscroll.org")
                self.assertEqual(_flag(command, "--receipt-out"), str(self.state_dir / "last-procurement-delivery.json"))
                self.assertEqual(
                    {name: _flag(command, name) for name in (
                        "--awards-input", "--model-input", "--query-input", "--listings-input", "--documents-input",
                    )},
                    {
                        "--awards-input": str(self.workspace / "site/data/money_award_links.json"),
                        "--model-input": str(self.workspace / "site/data/shared_procurement_read_model.json"),
                        "--query-input": str(self.workspace / "site/data/procurement_browse_query.json"),
                        "--listings-input": str(documents / "open_notice_document_listings.json"),
                        "--documents-input": str(documents / "procurement_documents.json"),
                    },
                )
                # The incumbent group is rebuilt, staged and promoted first.
                promote = next(index for index, row in enumerate(run.commands) if "--promote-group" in row)
                self.assertLess(promote, run.commands.index(command))
                delivery = self._delivery(result)
                self.assertEqual(delivery["schedule"], schedule.name)
                self.assertEqual(delivery["admission"], "scheduled")
                self.assertEqual(delivery["producer_commit"], self.data_revision)
                self.assertEqual((delivery["generation"], delivery["epoch"]), (3, 2))
        self.assertEqual(seen, {
            "procurement_6h_schedule": "procurement_6h_schedule",
            "full_civic_12h_schedule": "full_civic_12h_schedule",
        })

    def test_refused_publish_fails_the_step_once_on_either_clock(self) -> None:
        self._publish_documents()
        # Checked first: a retried refusal would otherwise wait out the backoff below.
        with self.assertRaises(Failure) as raised:
            self._hook(dict(self.configured), RecordedRun(publisher=_refused))
        self.assertFalse(raised.exception.allow_retries)
        self.assertIn("Procurement", raised.exception.description)
        self.assertIn("epoch_not_transferred", raised.exception.description)

        for schedule, job in CLOCKS:
            with self.subTest(schedule=schedule.name):
                run = RecordedRun(publisher=_refused)
                result = self._run_scheduled(schedule, job, run, env=self.configured)
                self.assertFalse(result.success)
                failed = [event.step_key for event in result.all_events if event.is_step_failure]
                self.assertEqual(failed, ["cohort_procurement"])
                self.assertEqual([e for e in result.all_events if e.is_step_up_for_retry], [])
                # One attempt: the publisher, the rebuild and the incumbent promotion each ran once.
                self.assertEqual(len(run.publisher_calls()), 1)
                self.assertEqual(_flag(run.publisher_calls()[0], "--schedule"), schedule.name)
                self.assertEqual(sum(assets.PROCUREMENT_REBUILD_TOOL in command for command in run.commands), 1)
                self.assertEqual(sum("--promote-group" in command for command in run.commands), 1)
                # Nothing downstream of the cohort started.
                self.assertFalse(any("--skip-group-members" in command for command in run.commands))

    def test_crash_or_unconfirmed_publish_keeps_the_ordinary_retry_behaviour(self) -> None:
        self._publish_documents()
        unconfirmed = json.dumps({"ok": False, "status": "unconfirmed", "code": "drift"})
        for stdout in ("Segmentation fault", unconfirmed, ""):
            with self.subTest(stdout=stdout):
                crashed = lambda command, out=stdout: StepResult(command, 1, 0.01, out, "boom")  # noqa: E731
                with self.assertRaises(RuntimeError) as raised:
                    self._hook(dict(self.configured), RecordedRun(publisher=crashed))
                self.assertNotIsInstance(raised.exception, Failure)

        # An exit of zero that leaves no accepted receipt is not a delivery.
        (self.state_dir / "last-procurement-delivery.json").unlink(missing_ok=True)
        silent = lambda command: StepResult(command, 0, 0.01, "", "")  # noqa: E731
        with self.assertRaisesRegex(RuntimeError, "Procurement fenced publication failed"):
            self._hook(dict(self.configured), RecordedRun(publisher=silent))

    def test_no_due_slot_is_a_recorded_no_op(self) -> None:
        self._publish_documents()

        def noop(command: list[str]) -> StepResult:
            Path(_flag(command, "--receipt-out")).write_text(json.dumps({
                "ok": True, "status": "noop", "code": "no_due_slot", "schedule": _flag(command, "--schedule"),
            }), encoding="utf-8")
            return StepResult(command, 0, 0.01, "", "")

        result = self._run_scheduled(
            procurement_6h_schedule, procurement_fast_refresh_job, RecordedRun(publisher=noop), env=self.configured,
        )
        self.assertTrue(result.success)
        self.assertEqual(self._delivery(result), {
            "status": "noop", "code": "no_due_slot", "schedule": "procurement_6h_schedule",
        })

    def test_manual_run_names_no_schedule_and_carries_a_valid_run_key(self) -> None:
        self._publish_documents()
        run = RecordedRun()
        with mock.patch.dict(os.environ, self.configured), mock.patch.object(assets, "run_step", run):
            result = next(assets.cohort_procurement(build_asset_context()))
        command = run.publisher_calls()[0]
        self.assertNotIn("--schedule", command)
        self.assertEqual(_flag(command, "--admission"), "manual")
        self.assertEqual(result.metadata["procurement_delivery"].value["admission"], "manual")

        # A run id is a lowercase UUID, so the default key meets the publisher's rule.
        untagged = RecordedRun()
        self._hook(dict(self.configured), untagged)
        self.assertEqual(_flag(untagged.publisher_calls()[0], "--run-key"), "manual-procurement-0f8fad5b-d9cb-46")
        self.assertRegex(_flag(untagged.publisher_calls()[0], "--run-key"), PUBLISHER_RUN_KEY)
        self.assertNotIn("--schedule", untagged.publisher_calls()[0])

        tagged = RecordedRun()
        self._hook(dict(self.configured), tagged, tags={
            "cityscroll/admission": "manual", "cityscroll/procurement_run_key": "manual-procurement-0001",
        })
        self.assertEqual(_flag(tagged.publisher_calls()[0], "--run-key"), "manual-procurement-0001")

        opv = RecordedRun()
        self._hook(dict(self.configured), opv, tags={"cityscroll/admission": "operator_verified"})
        opv_cmd = opv.publisher_calls()[0]
        self.assertEqual(_flag(opv_cmd, "--admission"), "operator_verified")
        self.assertTrue(_flag(opv_cmd, "--run-key").startswith("opv-procurement-"))
        self.assertRegex(_flag(opv_cmd, "--run-key"), PUBLISHER_RUN_KEY)
        self.assertNotIn("--schedule", opv_cmd)

    def test_fallback_run_keys_are_namespaced_per_publisher_group(self) -> None:
        self._publish_documents()
        shared_run_id = "0f8fad5b-d9cb-469f-a165-70867728950e"
        suffix = shared_run_id[:16].lower()
        base_env = {
            "CITYSCROLL_CHECKBOOK_PUBLISHER_SCRIPT": str(self.script),
            "CITYSCROLL_LAND_PUBLISHER_SCRIPT": str(self.script),
            "CITYSCROLL_PROCUREMENT_PUBLISHER_SCRIPT": str(self.script),
            "CITYSCROLL_COHORT_PUBLISHER_SCRIPT": str(self.script),
            "CITYSCROLL_COHORT_PUBLISHER_GROUPS": "meetings",
            "CITYSCROLL_DATA_STATE_DIR": str(self.state_dir),
            "CITYSCROLL_DATA_REVISION": self.data_revision,
        }

        def invoke(hook_fn, tags: dict[str, str], *extra_args) -> str:
            recorded = RecordedRun()
            ctx = SimpleNamespace(log=mock.Mock(), run=SimpleNamespace(tags=tags), run_id=shared_run_id)
            with mock.patch.object(assets, "run_step", recorded):
                hook_fn(ctx, self.workspace, dict(base_env), "node", *extra_args)
            cmd = recorded.publisher_calls()[0]
            key = _flag(cmd, "--run-key")
            self.assertRegex(key, PUBLISHER_RUN_KEY)
            return key

        manual_keys = {
            "checkbook": invoke(assets._maybe_publish_checkbook_head, {}),
            "land": invoke(assets._maybe_publish_land_head, {}),
            "procurement": invoke(assets._maybe_publish_procurement_head, {}),
        }
        self.assertEqual(manual_keys, {
            "checkbook": f"manual-checkbook-{suffix}",
            "land": f"manual-land-{suffix}",
            "procurement": f"manual-procurement-{suffix}",
        })
        self.assertEqual(len(set(manual_keys.values())), 3)

        opv_tags = {"cityscroll/admission": "operator_verified"}
        opv_keys = {
            "checkbook": invoke(assets._maybe_publish_checkbook_head, opv_tags),
            "land": invoke(assets._maybe_publish_land_head, opv_tags),
            "procurement": invoke(assets._maybe_publish_procurement_head, opv_tags),
            "meetings": invoke(assets._maybe_publish_cohort_head, opv_tags, "meetings"),
        }
        self.assertEqual(opv_keys, {
            "checkbook": f"opv-checkbook-{suffix}",
            "land": f"opv-land-{suffix}",
            "procurement": f"opv-procurement-{suffix}",
            "meetings": f"opv-meetings-{suffix}",
        })
        self.assertEqual(len(set(opv_keys.values())), 4)

    def test_documents_come_from_the_verified_generation_never_the_worktree(self) -> None:
        # A file left in the worktree is not a published generation.
        for name in ("open_notice_document_listings.json", "procurement_documents.json"):
            (self.workspace / "site/data" / name).write_text("{}", encoding="utf-8")
        run = RecordedRun()
        delivery, log = self._hook(dict(self.configured), run)
        self.assertEqual(delivery, {"status": "skipped", "code": "documents_generation_absent"})
        self.assertEqual(run.commands, [], "no revision lookup and no publisher call")
        log.warning.assert_called_once()
        self.assertIn("keeps serving", log.warning.call_args.args[0])

        # The run still succeeds, so the refresh that produces the documents can follow it.
        skipped = RecordedRun()
        result = self._run_scheduled(full_civic_12h_schedule, full_civic_refresh_job, skipped, env=self.configured)
        self.assertTrue(result.success)
        self.assertEqual(skipped.publisher_calls(), [])
        self.assertEqual(self._delivery(result)["code"], "documents_generation_absent")

        # One member alone is not a generation either.
        first = self._publish_documents("a")
        (first / "procurement_documents.json").unlink()
        partial = RecordedRun()
        self.assertEqual(self._hook(dict(self.configured), partial)[0]["status"], "skipped")
        self.assertEqual(partial.commands, [])

        # The link names the generation; a later flip moves both inputs together.
        self._publish_documents("a")
        second = self._publish_documents("b")
        flipped = RecordedRun()
        self._hook(dict(self.configured), flipped)
        command = flipped.publisher_calls()[0]
        self.assertEqual(_flag(command, "--listings-input"), str(second / "open_notice_document_listings.json"))
        self.assertEqual(_flag(command, "--documents-input"), str(second / "procurement_documents.json"))

    def test_optional_refresh_and_the_hook_agree_on_the_generation_directory(self) -> None:
        workspace = Path("/srv/refresh/cityscroll-dagster-workspace")
        self.assertEqual(
            assets._optional_refresh_scratch(workspace),
            Path("/srv/refresh/cityscroll-dagster-workspace-optional-refresh"),
        )


if __name__ == "__main__":
    unittest.main()
