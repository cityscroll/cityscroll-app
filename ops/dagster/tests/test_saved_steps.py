"""A retry continues from the command that failed. A fresh run does the work.

The commands are real processes in a temporary Git checkout.
"""
from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from dagster import (
    DagsterInstance, Definitions, ReexecutionOptions, asset, define_asset_job, execute_job,
    in_process_executor, reconstructable,
)

from cityscroll_dagster import assets
from cityscroll_dagster.runner import StepResult, run_step
from cityscroll_dagster.saved_steps import RUNS_KEPT, SavedSteps

TAG = assets.CATCH_UP_FOR_TAG
TOOL = """
import pathlib, sys
name = sys.argv[1]
calls = pathlib.Path("calls.log")
calls.write_text((calls.read_text() if calls.exists() else "") + name + "\\n")
if pathlib.Path("fail-" + name).exists():
    sys.exit("publisher said 503")
out = pathlib.Path("site/data"); out.mkdir(parents=True, exist_ok=True)
(out / (name + ".json")).write_text(name + str(len(calls.read_text().split())))
(out / "retired.json").unlink(missing_ok=True)
"""


class SavedStepsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp(prefix="cityscroll-saved-steps-")).resolve()
        self.workspace = self.root / "worktree"
        (self.workspace / "site/data").mkdir(parents=True)
        (self.workspace / "tool.py").write_text(TOOL, encoding="utf-8")
        self._git("init", "-q")
        self._commit()

    def _git(self, *args: str) -> None:
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t", *args], cwd=self.workspace, check=True)

    def _commit(self) -> None:
        self._git("commit", "-q", "--allow-empty", "-m", "commit")

    def _attempt(self, run_id="run-1", retry=0, tags=None, root=None, names=("a", "b", "c"),
                 keep_going=False) -> list[str]:
        """One attempt of a three-command step. Returns the commands it ran."""
        calls = self.workspace / "calls.log"
        calls.unlink(missing_ok=True)
        # Every attempt starts from a rebuilt worktree.
        for path in (self.workspace / "site/data").iterdir():
            path.unlink()
        (self.workspace / "site/data/retired.json").write_text("old", encoding="utf-8")
        context = SimpleNamespace(
            run=SimpleNamespace(run_id=run_id, root_run_id=root, tags=tags or {}), retry_number=retry, log=mock.Mock(),
        )
        saved = self.saved = SavedSteps(context, self.workspace, "cohort", catch_up_tag=TAG)
        self.log = lambda: " | ".join(str(call.args[0]) for call in context.log.info.call_args_list)
        for name in names:
            result = saved.run(run_step, [sys.executable, "tool.py", name], cwd=self.workspace, check=False)
            if result.returncode and not keep_going:
                break
        return calls.read_text(encoding="utf-8").split() if calls.exists() else []

    def _output(self, name: str) -> str:
        return (self.workspace / f"site/data/{name}.json").read_text(encoding="utf-8")

    def _fail(self, name: str, failing: bool = True) -> None:
        marker = self.workspace / f"fail-{name}"
        marker.write_text("", encoding="utf-8") if failing else marker.unlink()

    def test_a_retry_runs_only_the_failed_command_and_those_after_it(self) -> None:
        self._fail("b")
        self.assertEqual(self._attempt(), ["a", "b"])
        kept = self._output("a")
        self._fail("b", False)
        self.assertEqual(self._attempt(retry=1), ["b", "c"])
        self.assertEqual(self._output("a"), kept)
        # A file the finished command had removed stays removed.
        self.assertFalse((self.workspace / "site/data/retired.json").exists())

    def test_a_catch_up_run_and_a_reexecution_continue_the_run_they_repeat(self) -> None:
        self._fail("c")
        self._attempt()
        self._fail("c", False)
        self.assertEqual(self._attempt(run_id="run-2", tags={TAG: "run-1"}), ["c"])
        self.assertEqual(self._attempt(run_id="run-3", root="run-1"), [])

    def test_a_forced_or_scheduled_run_never_reuses_another_runs_work(self) -> None:
        self.assertEqual(self._attempt(), ["a", "b", "c"])
        self.assertEqual(self._attempt(run_id="run-2"), ["a", "b", "c"])
        self.assertEqual(self._attempt(run_id="run-1"), ["a", "b", "c"])

    def _head(self) -> str:
        return subprocess.run(["git", "rev-parse", "HEAD"], cwd=self.workspace, check=True, capture_output=True, text=True).stdout.strip()

    def test_rerunning_a_failed_run_continues_it_after_the_checkout_moved(self) -> None:
        # The installed-code sync moves the checkout minutes after a run fails.
        self._fail("c")
        self._attempt()
        started_on = self._head()
        self._commit()
        self._fail("c", False)
        self.assertEqual(self._attempt(run_id="run-2", root="run-1"), ["c"])
        self.assertIn(started_on[:9], self.log())
        self.assertIn(self._head()[:9], self.log())
        # Whoever publishes the reused output names the code that made it.
        self.assertEqual(self.saved.commit, started_on)

    def test_a_catch_up_run_on_new_code_starts_over_and_says_why(self) -> None:
        self._fail("c")
        self._attempt()
        self._commit()
        self._fail("c", False)
        self.assertEqual(self._attempt(run_id="run-2", tags={TAG: "run-1"}), ["a", "b", "c"])
        self.assertIn("the code or the command changed", self.log())

    def test_a_damaged_copy_runs_again(self) -> None:
        self._attempt()
        [copy] = self.root.glob("worktree-run-progress/run-1/cohort/02/files/site/data/b.json")
        copy.write_text("damaged", encoding="utf-8")
        # The third read what the second wrote, so it runs again too.
        self.assertEqual(self._attempt(retry=1), ["b", "c"])
        self.assertIn("site/data/b.json no longer matches", self.log())

    def test_work_saved_before_another_run_built_is_dropped(self) -> None:
        self._fail("c")
        self._attempt()
        self._fail("c", False)
        self._attempt(run_id="run-2")
        self.assertEqual(self._attempt(run_id="run-3", tags={TAG: "run-1"}), ["a", "b", "c"])

    def test_redoing_a_command_drops_what_was_saved_after_it(self) -> None:
        # The second fails while the step carries on, as optional builders do.
        def every(**options) -> list[str]:
            return self._attempt(keep_going=True, **options)
        self._fail("b")
        self.assertEqual(every(), ["a", "b", "c"])
        self._fail("b", False)
        self._fail("c")
        self.assertEqual(every(retry=1), ["b", "c"])
        self._fail("c", False)
        self.assertEqual(every(retry=2), ["c"])

    def test_saved_work_expires(self) -> None:
        self._attempt()
        for record in self.root.glob("worktree-run-progress/run-1/cohort/*/record.json"):
            os.utime(record, (0, 0))
        self.assertEqual(self._attempt(retry=1), ["a", "b", "c"])

    def test_only_the_latest_runs_are_kept(self) -> None:
        for number in range(RUNS_KEPT + 2):
            self._attempt(run_id=f"run-{number}", names=("a",))
        kept = {path.name for path in (self.root / "worktree-run-progress").iterdir() if path.is_dir()}
        self.assertEqual(kept, {f"run-{number}" for number in range(2, RUNS_KEPT + 2)})

    def test_a_tree_that_is_not_a_checkout_saves_nothing(self) -> None:
        bare = self.root / "plain"
        bare.mkdir()
        context = SimpleNamespace(run=SimpleNamespace(run_id="x", root_run_id=None, tags={}), retry_number=1, log=mock.Mock())
        saved = SavedSteps(context, bare, "cohort", catch_up_tag=TAG)
        self.assertEqual(saved.run(run_step, [sys.executable, "-c", ""], cwd=bare).returncode, 0)
        self.assertFalse((self.root / "plain-run-progress").exists())


# Dagster rebuilds a job by name, so this one and what it touches live here.
_rerun: dict = {}


@asset
def upstream() -> int:
    return 1


@asset
def built(context, upstream: int) -> int:
    def execute(command, **_kwargs) -> StepResult:
        _rerun["ran"].append(command[1])
        return StepResult(command=list(command), returncode=0, duration_s=0.0, stdout_tail="", stderr_tail="")
    SavedSteps(context, _rerun["workspace"], "built", catch_up_tag=TAG).run(execute, ["node", "rebuild"])
    if _rerun["fail"]:
        raise RuntimeError("upload stopped")
    return upstream


def rerun_job():
    return Definitions(
        assets=[upstream, built],
        jobs=[define_asset_job("rerun", [upstream, built], executor_def=in_process_executor)],
    ).resolve_job_def("rerun")


class RealRerunTest(unittest.TestCase):
    """Dagster's own re-execution, because a stand-in context hid this fault once."""

    def test_a_reexecuted_run_reuses_finished_work_on_a_moved_checkout(self) -> None:
        root = Path(tempfile.mkdtemp(prefix="cityscroll-rerun-")).resolve()
        workspace = root / "worktree"
        workspace.mkdir()

        def commit() -> None:
            subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t", "commit", "-q", "--allow-empty", "-m", "c"],
                           cwd=workspace, check=True)
        subprocess.run(["git", "init", "-q"], cwd=workspace, check=True)
        commit()
        _rerun.update(workspace=workspace, ran=[], fail=True)
        with DagsterInstance.local_temp() as instance:
            with execute_job(reconstructable(rerun_job), instance=instance) as first:
                self.assertFalse(first.success)
            commit()
            _rerun["fail"] = False
            options = ReexecutionOptions.from_failure(first.run_id, instance)
            with execute_job(reconstructable(rerun_job), instance=instance, reexecution_options=options) as again:
                self.assertTrue(again.success)
        self.assertEqual(_rerun["ran"], ["rebuild"])


if __name__ == "__main__":
    unittest.main()
