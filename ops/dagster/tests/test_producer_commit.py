"""Each fenced publisher is stamped with the commit of the code that runs.

The hooks read the producer commit from the checkout each installed publisher
script runs from. A shared CITYSCROLL_DATA_REVISION is only an expectation: a
snapshot whose commit differs is refused without retries and the publisher is
never called. Every check runs real Git against fixture checkouts and records
the publisher call in process; none contacts a publisher, ledger or bucket.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from dagster import Failure

from cityscroll_dagster import assets
from cityscroll_dagster.runner import StepResult

try:
    from snapshot_fixture import commit_snapshot
except ImportError:  # run as `python -m unittest tests.<module>`
    from tests.snapshot_fixture import commit_snapshot

APP_REVISION = "c" * 40
SCRIPT_ENV = {
    "checkbook": "CITYSCROLL_CHECKBOOK_PUBLISHER_SCRIPT",
    "land": "CITYSCROLL_LAND_PUBLISHER_SCRIPT",
    "procurement": "CITYSCROLL_PROCUREMENT_PUBLISHER_SCRIPT",
    "cohort": "CITYSCROLL_COHORT_PUBLISHER_SCRIPT",
}


def _flag(command: list[str], name: str) -> str | None:
    return command[command.index(name) + 1] if name in command else None


class Recorder:
    """Stands in for `run_step`: publisher calls leave a published receipt."""

    def __init__(self, scripts: set[str]) -> None:
        self.scripts = scripts
        self.calls: list[list[str]] = []

    def __call__(self, command, **kwargs) -> StepResult:
        command = list(command)
        if command[:2] == ["git", "rev-parse"]:
            return StepResult(command, 0, 0.01, APP_REVISION + "\n", "")
        if len(command) > 1 and command[1] in self.scripts:
            self.calls.append(command)
            Path(_flag(command, "--receipt-out")).write_text(json.dumps({
                "ok": True,
                "group_id": "20261218T120000Z-fixture00001",
                "generation": 1,
                "epoch": 2,
                "producer_commit": _flag(command, "--revision"),
            }), encoding="utf-8")
        return StepResult(command, 0, 0.01, "", "")


class ProducerCommitFromRunningCodeTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="cityscroll-producer-commit-")).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.workspace = self.tmp / "workspace"
        (self.workspace / "site/data").mkdir(parents=True)
        self.state_dir = self.tmp / "state"
        self.state_dir.mkdir()
        (self.state_dir / "ledger.sqlite").write_bytes(b"")
        # The procurement hook offers the optional refresh's verified generation.
        scratch = self.workspace.with_name(self.workspace.name + assets.OPTIONAL_REFRESH_SCRATCH_SUFFIX)
        documents = scratch / "a" / "site/data"
        documents.mkdir(parents=True)
        (documents / "open_notice_document_listings.json").write_text("{}", encoding="utf-8")
        (documents / "procurement_documents.json").write_text("{}", encoding="utf-8")
        (scratch / "active").symlink_to("a")
        # Each publisher is installed from its own snapshot, at its own commit.
        self.scripts: dict[str, Path] = {}
        self.commits: dict[str, str] = {}
        for kind in SCRIPT_ENV:
            script = self.tmp / f"{kind}-snapshot" / f"{kind}-publish.mjs"
            script.parent.mkdir()
            script.write_text(f"// {kind} publisher\n", encoding="utf-8")
            self.scripts[kind] = script
            self.commits[kind] = commit_snapshot(script, message=f"{kind} snapshot")
        self.assertEqual(len(set(self.commits.values())), len(SCRIPT_ENV), "fixture snapshots must differ")

    def _env(self, kind: str, revision: str | None = None) -> dict[str, str]:
        env = {
            SCRIPT_ENV[kind]: str(self.scripts[kind]),
            "CITYSCROLL_DATA_STATE_DIR": str(self.state_dir),
            "CITYSCROLL_COHORT_PUBLISHER_GROUPS": "meetings",
        }
        if revision is not None:
            env["CITYSCROLL_DATA_REVISION"] = revision
        return env

    def _offer(self, kind: str, env: dict[str, str]):
        recorder = Recorder({str(path) for path in self.scripts.values()})
        # Cohort publication is offered only from a scheduled run. The other
        # publishers still accept a manual admission in this fixture.
        tags = {"dagster/schedule_name": "full_civic_12h_schedule"} if kind == "cohort" else {}
        context = SimpleNamespace(log=mock.Mock(), run=SimpleNamespace(tags=tags), run_id="0" * 32)
        with mock.patch.object(assets, "run_step", recorder):
            if kind == "checkbook":
                result = assets._maybe_publish_checkbook_head(context, self.workspace, env, "node")
            elif kind == "land":
                result = assets._maybe_publish_land_head(context, self.workspace, env, "node")
            elif kind == "procurement":
                result = assets._maybe_publish_procurement_head(context, self.workspace, env, "node")
            else:
                result = assets._maybe_publish_cohort_head(context, self.workspace, env, "node", "meetings")
        return result, recorder.calls, context.log

    def test_each_installed_publisher_records_its_own_snapshot_commit(self) -> None:
        for kind in SCRIPT_ENV:
            with self.subTest(publisher=kind):
                _, calls, _ = self._offer(kind, self._env(kind))
                self.assertEqual(len(calls), 1)
                self.assertEqual(_flag(calls[0], "--revision"), self.commits[kind])
                if kind == "procurement":
                    self.assertEqual(_flag(calls[0], "--app-revision"), APP_REVISION)

    def test_a_matching_shared_revision_is_accepted(self) -> None:
        for kind in SCRIPT_ENV:
            with self.subTest(publisher=kind):
                _, calls, _ = self._offer(kind, self._env(kind, self.commits[kind]))
                self.assertEqual([_flag(call, "--revision") for call in calls], [self.commits[kind]])

    def test_a_snapshot_whose_commit_differs_from_the_shared_revision_is_refused(self) -> None:
        for kind in SCRIPT_ENV:
            other = next(commit for name, commit in self.commits.items() if name != kind)
            with self.subTest(publisher=kind):
                with self.assertRaises(Failure) as raised:
                    self._offer(kind, self._env(kind, other))
                self.assertFalse(raised.exception.allow_retries)
                self.assertIn(assets.PRODUCER_COMMIT_MISMATCH, raised.exception.description)
                self.assertIn(self.commits[kind], raised.exception.description)

    def test_the_refusal_happens_before_the_publisher_is_called(self) -> None:
        recorder = Recorder({str(self.scripts["land"])})
        context = SimpleNamespace(log=mock.Mock(), run=SimpleNamespace(tags={}), run_id="0" * 32)
        with mock.patch.object(assets, "run_step", recorder), self.assertRaises(Failure):
            assets._maybe_publish_land_head(context, self.workspace, self._env("land", "f" * 40), "node")
        self.assertEqual(recorder.calls, [])

    def _damaged_land_snapshot(self, case: str) -> Path:
        """A copy of the Land snapshot whose commit no longer describes the script."""
        copy = self.tmp / f"land-{case}"
        shutil.copytree(self.scripts["land"].parent, copy, symlinks=True)
        script = copy / "land-publish.mjs"
        if case == "edited":
            script.write_text("// edited after install\n", encoding="utf-8")
        elif case == "untracked":
            script = copy / "untracked-publish.mjs"
            script.write_text("// never committed\n", encoding="utf-8")
        elif case == "not_a_checkout":
            shutil.rmtree(copy / ".git")
        return script

    def test_a_snapshot_with_no_establishable_commit_skips_without_a_call(self) -> None:
        for case in ("edited", "untracked", "not_a_checkout"):
            with self.subTest(case=case):
                script = self._damaged_land_snapshot(case)
                self.assertIsNone(assets._snapshot_commit(script))
                env = {**self._env("land"), SCRIPT_ENV["land"]: str(script)}
                result, calls, log = self._offer("land", env)
                self.assertEqual(result, {"status": "skipped", "code": assets.PRODUCER_COMMIT_UNKNOWN})
                self.assertEqual(calls, [])
                log.warning.assert_called_once()

    def test_an_inherited_git_dir_cannot_redirect_the_lookup(self) -> None:
        decoy = self.scripts["checkbook"].parent / ".git"
        with mock.patch.dict(os.environ, {"GIT_DIR": str(decoy), "GIT_WORK_TREE": str(decoy.parent)}):
            self.assertEqual(assets._snapshot_commit(self.scripts["land"]), self.commits["land"])

    def test_the_snapshot_commit_follows_the_script_not_the_working_directory(self) -> None:
        symlink = self.tmp / "installed-land.mjs"
        symlink.symlink_to(self.scripts["land"])
        self.assertEqual(assets._snapshot_commit(symlink), self.commits["land"])
        head = subprocess.run(
            ["git", "-C", str(self.scripts["land"].parent), "rev-parse", "HEAD"],
            capture_output=True, text=True, check=True,
            env={key: value for key, value in os.environ.items() if not key.startswith("GIT_")},
        ).stdout.strip()
        self.assertEqual(head, self.commits["land"])


if __name__ == "__main__":
    unittest.main()
