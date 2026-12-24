"""Continue a failed run from the command it failed on.

A step such as the procurement cohort runs one command after another for most
of an hour. When a late one failed, the retry repeated all of them. Here each
finished command's output files are copied beside the worktree, under the run
that made them. Only a retry of that same run, a re-execution of it, or the
catch-up run started for it may put them back. A scheduled or forced run always
does the work.

Running a failed run again continues it, as Dagster does with whole steps. The
installed-code sync usually moves the checkout before anyone can do that, so the
saved work keeps the commit the failed run started on. What it saved is what
that run would have published. To start over on new code, launch a new run. A
catch-up run loads its inputs again, so it continues only on the same commit.

A saved command is used for at most 12 hours, while its files are intact, and
only until the first command that has to run: everything after that one may read
what it wrote. When one is not used, the log says why. Once another run has
built in the worktree, the saved work is older than what may be published, and
all of it is dropped.
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any, Mapping, Sequence

from dagster._core.errors import DagsterInvalidPropertyError

from cityscroll_dagster.runner import StepResult

SCHEMA = "cityscroll.saved_step.v1"
# Where builders write. The retained warehouse keeps its own state.
OUTPUT_ROOTS = ("site/data", "worker/src/data", "warehouse/receipts", "artifacts", ".artifacts")
RUNS_KEPT = 4
MAX_AGE_S = 12 * 3600
# Names the run that last built in the worktree.
LAST_BUILDER = "last-builder"
# In a run's directory: the commit it started on.
STARTED_ON = "started-on"


def _digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _snapshot(workspace: Path) -> dict[str, tuple[int, int, int]]:
    files: dict[str, tuple[int, int, int]] = {}
    pending = [str(workspace / name) for name in OUTPUT_ROOTS]
    prefix = len(str(workspace)) + 1
    while pending:
        try:
            entries = list(os.scandir(pending.pop()))
        except OSError:
            continue
        for entry in entries:
            if entry.is_dir(follow_symlinks=False):
                pending.append(entry.path)
            elif entry.is_file(follow_symlinks=False):
                stat = entry.stat(follow_symlinks=False)
                files[entry.path[prefix:]] = (stat.st_mtime_ns, stat.st_size, stat.st_ino)
    return files


def _commit(workspace: Path) -> str | None:
    if not (workspace / ".git").exists():
        return None
    try:
        found = subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=workspace, capture_output=True, text=True, timeout=30, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    return found.stdout.strip() or None if found.returncode == 0 else None


class SavedSteps:
    """The commands of one Dagster step, saved as each one finishes."""

    def __init__(self, context: Any, workspace: Path, step: str, *, catch_up_tag: str, builds: bool = True) -> None:
        try:
            run = getattr(context, "run", None)
        except DagsterInvalidPropertyError:  # called outside a run
            run = None
        tags: Mapping[str, str] = getattr(run, "tags", None) or {}
        run_id = getattr(run, "run_id", None)
        root = getattr(run, "root_run_id", None)
        origin = tags.get(catch_up_tag) or root or run_id
        self.log = context.log
        self.workspace = workspace
        self.commit = _commit(workspace) if isinstance(origin, str) else None
        self.enabled = self.commit is not None
        # A first attempt never reads a saved copy, so forcing a run does the work.
        self.resuming = self.enabled and (getattr(context, "retry_number", 0) > 0 or origin != run_id)
        self.position = 0
        self.reused = 0
        if self.enabled:
            self.runs = workspace.with_name(workspace.name + "-run-progress")
            self.directory = self.runs / origin / step
            if self.resuming and self._last_builder() not in (None, origin):
                shutil.rmtree(self.runs / origin, ignore_errors=True)
                self.log.info("Another run has built since this one failed; doing the work again.")
            self._settle_commit(self.runs / origin / STARTED_ON, rerun=isinstance(root, str) and root == origin != run_id)
            if builds:
                self.runs.mkdir(parents=True, exist_ok=True)
                pending = self.runs / f"{LAST_BUILDER}.{os.getpid()}"
                pending.write_text(origin, encoding="utf-8")
                pending.replace(self.runs / LAST_BUILDER)

    def _settle_commit(self, record: Path, *, rerun: bool) -> None:
        """Keep the failed run's commit when it is run again; otherwise record this one."""
        if self.resuming:
            try:
                started_on = record.read_text(encoding="utf-8").strip()
            except OSError:
                started_on = ""
            if started_on and (rerun or started_on == self.commit):
                if started_on != self.commit:
                    self.log.info(
                        f"Continuing the work of a run that started on {started_on[:9]}. New commands use the checkout, at {self.commit[:9]}."
                    )
                self.commit = started_on
                return
        try:
            record.parent.mkdir(parents=True, exist_ok=True)
            record.write_text(self.commit, encoding="utf-8")
        except OSError as error:  # saving is a convenience
            self.log.warning(f"Could not record the commit this run started on: {error}")

    def _last_builder(self) -> str | None:
        try:
            return (self.runs / LAST_BUILDER).read_text(encoding="utf-8").strip() or None
        except OSError:
            return None

    def run(self, execute, command: Sequence[str], **kwargs: Any) -> StepResult:
        """Run one command through `execute`, or put its saved output back."""
        if not self.enabled:
            return execute(command, **kwargs)
        self.position += 1
        saved = self.directory / f"{self.position:02d}"
        key = self._key(command)
        if self.resuming:
            refusal = self._refusal(saved, key)
            if refusal is None:
                self._put_back(saved)
                self.reused += 1
                self.log.info(f"Resumed from the earlier attempt: {' '.join(command[1:])}")
                return StepResult(command=list(command), returncode=0, duration_s=0.0, stdout_tail="", stderr_tail="")
            self.log.info(f"Doing this again, not reusing the earlier attempt: {' '.join(command[1:])} ({refusal})")
            self.resuming = False
        # What came after this command was built from its earlier output.
        self._forget_from(self.position)
        before = _snapshot(self.workspace)
        result = execute(command, **kwargs)
        if result.returncode == 0:
            try:
                self._keep(saved, key, before)
            except OSError as error:  # saving is a convenience; the work itself is done
                shutil.rmtree(saved, ignore_errors=True)
                self.log.warning(f"Could not save the output of {command[1]}: {error}")
        return result

    def _forget_from(self, position: int) -> None:
        if self.directory.is_dir():
            for path in self.directory.iterdir():
                if path.name.isdigit() and int(path.name) >= position:
                    shutil.rmtree(path, ignore_errors=True)

    def _key(self, command: Sequence[str]) -> str:
        return hashlib.sha256(json.dumps([self.commit, list(command[1:])]).encode()).hexdigest()

    def _keep(self, saved: Path, key: str, before: dict[str, tuple[int, int, int]]) -> None:
        after = _snapshot(self.workspace)
        shutil.rmtree(saved, ignore_errors=True)
        files = {}
        for path in sorted(path for path, stamp in after.items() if before.get(path) != stamp):
            target = saved / "files" / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(self.workspace / path, target)
            files[path] = _digest(target)
        saved.mkdir(parents=True, exist_ok=True)
        # Written last: a record only ever describes files that are all there.
        pending = saved / "record.next"
        pending.write_text(json.dumps({
            "schema": SCHEMA, "key": key, "files": files, "removed": sorted(before.keys() - after.keys()),
        }), encoding="utf-8")
        pending.replace(saved / "record.json")
        self._forget_old_runs()

    def _refusal(self, saved: Path, key: str) -> str | None:
        """Why a saved command cannot be used, or None when it can."""
        try:
            age = time.time() - (saved / "record.json").stat().st_mtime
            record = json.loads((saved / "record.json").read_text(encoding="utf-8"))
            if age > MAX_AGE_S:
                return f"it was saved {round(age / 3600)} hours ago"
            if record.get("schema") != SCHEMA or record.get("key") != key:
                return "the code or the command changed"
            for path, digest in record["files"].items():
                if _digest(saved / "files" / path) != digest:
                    return f"the saved copy of {path} no longer matches"
        except FileNotFoundError:
            return "nothing complete was saved"
        except (OSError, ValueError, KeyError) as error:
            return f"the saved record cannot be read: {error}"
        return None

    def _put_back(self, saved: Path) -> None:
        record = json.loads((saved / "record.json").read_text(encoding="utf-8"))
        for path in record["removed"]:
            (self.workspace / path).unlink(missing_ok=True)
        for path in record["files"]:
            target = self.workspace / path
            target.parent.mkdir(parents=True, exist_ok=True)
            pending = target.with_name(target.name + ".resume")
            shutil.copy2(saved / "files" / path, pending)
            pending.replace(target)

    def _forget_old_runs(self) -> None:
        runs = sorted((path for path in self.runs.iterdir() if path.is_dir()), key=lambda path: path.stat().st_mtime)
        for path in runs[:-RUNS_KEPT]:
            shutil.rmtree(path, ignore_errors=True)
