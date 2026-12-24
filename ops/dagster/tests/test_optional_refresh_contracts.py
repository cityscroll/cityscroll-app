"""The optional refresh is the only publisher of its three datasets, and a gap
fails its own step.

None of the three is committed to Git. Each run starts from the generation the
last run verified, never from a copy in the staging worktree. A catalog that
sends one of them back to Git commits gives it a second copy, so the step
refuses to run until the catalog is corrected. These checks run the asset
functions against a temporary tree with every command recorded; nothing
contacts a publisher, a catalog or a bucket.
"""
from __future__ import annotations

import datetime as dt
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from dagster import Failure, build_asset_context

from cityscroll_dagster import assets
from cityscroll_dagster.runner import StepResult, run_step

REPO = Path(__file__).resolve().parents[3]
RUN_AT = "2026-12-22T23:30:00.000Z"
DOCUMENTS = "open-procurement-documents"
MANIFEST = assets.PROCUREMENT_DOCUMENTS
SHARDS = MANIFEST.removesuffix(".json")
SHARD = f"{SHARDS}/rfx-1.json"


def _flag(command: list[str], name: str) -> str | None:
    return command[command.index(name) + 1] if name in command else None


def _catalog(committed: tuple[str, ...] = ()) -> dict:
    rows = []
    for dataset_id in assets.OPTIONAL_REFRESH_DATASETS.values():
        paths = [f"site/data/{dataset_id}.json"]
        if dataset_id == DOCUMENTS:
            paths = [MANIFEST, SHARDS]
        rows.append({"dataset_id": dataset_id, "git_commit": dataset_id in committed, "paths": paths})
    return {"datasets": rows}


def _write_documents(root: Path, generated_at: str, marker: str) -> None:
    manifest = root / MANIFEST
    manifest.parent.mkdir(parents=True, exist_ok=True)
    manifest.write_text(json.dumps({"generated_at": generated_at, "marker": marker}), encoding="utf-8")
    shard = root / SHARD
    shard.parent.mkdir(parents=True, exist_ok=True)
    shard.write_text(json.dumps({"marker": marker}), encoding="utf-8")


@unittest.skipUnless(shutil.which("rsync"), "needs rsync on PATH")
class OptionalRefreshContractTest(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp(prefix="cityscroll-dagster-optional-")).resolve()
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        self.workspace = self.root / "staging"
        self.catalog_path = self.workspace / assets.R2_CATALOG
        self.catalog_path.parent.mkdir(parents=True)
        self.catalog_path.write_text(json.dumps(_catalog()), encoding="utf-8")
        self.scratch = assets._optional_refresh_scratch(self.workspace)
        self.instant = dt.datetime.fromisoformat(RUN_AT).timestamp()
        self.tags = {assets.OPTIONAL_REFRESH_CUTOFF_TAG: str(self.instant + 3600)}
        self.seeds: list[dict] = []
        self.published: list[set[str]] = []
        self.commands: list[list[str]] = []
        self.receipt = {"status": "succeeded", "commands": [{"status": "succeeded"}]}
        self.document_summary: dict | None = None
        self.refresh_stderr = ""

    def _execute(self, argv, *, cwd, timeout_s, **kwargs):
        self.commands.append(list(argv))
        if argv[0] == "rsync":
            return run_step(argv, cwd=cwd, timeout_s=timeout_s, **kwargs)
        if argv[1] == "tools/first_class_refresh.mjs":
            manifest = cwd / MANIFEST
            self.seeds.append({
                "manifest": json.loads(manifest.read_text(encoding="utf-8")) if manifest.is_file() else None,
                "shard": json.loads((cwd / SHARD).read_text(encoding="utf-8")) if (cwd / SHARD).is_file() else None,
            })
            _write_documents(cwd, RUN_AT, f"refreshed-{len(self.seeds)}")
            Path(_flag(argv, "--receipt-out")).write_text(json.dumps(self.receipt), encoding="utf-8")
            if self.document_summary is not None:
                (cwd / assets.DOCUMENT_REFRESH_SUMMARY).write_text(json.dumps(self.document_summary), encoding="utf-8")
        elif argv[1] == "tools/publish_data_release.mjs":
            registry = json.loads(Path(_flag(argv, "--registry")).read_text(encoding="utf-8"))
            ids = {row["dataset_id"] for row in registry["datasets"]}
            self.published.append(ids)
            Path(_flag(argv, "--receipt-out")).write_text(
                json.dumps({"datasets": [{"dataset_id": dataset_id} for dataset_id in sorted(ids)]}), encoding="utf-8",
            )
        stderr = self.refresh_stderr if argv[1] == "tools/first_class_refresh.mjs" else ""
        return StepResult(command=list(argv), returncode=0, duration_s=0.01, stdout_tail="", stderr_tail=stderr)

    def _refresh(self):
        context = build_asset_context()
        env = {"CITYSCROLL_DAGSTER_WORKSPACE": str(self.workspace), "CITYSCROLL_R2_PUBLISH_BUCKET": "fixture"}
        with (
            mock.patch.dict(os.environ, env, clear=True),
            mock.patch.object(assets, "time", wraps=assets.time) as clock,
            mock.patch.object(type(context), "run", new=mock.PropertyMock(return_value=mock.Mock(tags=self.tags))),
            mock.patch.object(assets, "run_step", side_effect=self._execute),
        ):
            clock.time.return_value = self.instant
            clock.monotonic.return_value = 0
            return assets.r2_gap_refresh(context)

    def test_the_repository_catalog_is_refreshed_as_it_stands(self) -> None:
        # From 2026-12-19 to 2026-12-22 one of the three datasets was back in
        # Git commits and no run published. The catalog as committed must run.
        shutil.copyfile(REPO / assets.R2_CATALOG, self.catalog_path)
        rows = {row["dataset_id"]: row for row in json.loads(self.catalog_path.read_text(encoding="utf-8"))["datasets"]}
        self.assertEqual(
            set(assets.OPTIONAL_REFRESH_DATASETS.values()) - set(rows), set(),
            "every optional refresh dataset needs a release contract",
        )
        self.assertEqual(self._refresh().metadata["status"], "published")
        self.assertEqual(self.published, [set(assets.OPTIONAL_REFRESH_DATASETS.values())])

    def test_the_three_datasets_are_refreshed_and_published_together(self) -> None:
        self.assertEqual(self._refresh().metadata["status"], "published")
        self.assertEqual(self.published, [set(assets.OPTIONAL_REFRESH_DATASETS.values())])
        active = self.scratch / "active"
        self.assertEqual(json.loads((active / MANIFEST).read_text(encoding="utf-8"))["marker"], "refreshed-1")

    def test_the_first_run_on_a_host_starts_without_a_local_copy(self) -> None:
        # The refresh tool then takes the active release as its prior.
        self._refresh()
        self.assertEqual(self.seeds[0], {"manifest": None, "shard": None})

    def test_the_verified_generation_seeds_the_next_run(self) -> None:
        # Reviewed shards are carried forward from the prior publication.
        self._refresh()
        self._refresh()
        self.assertEqual(self.seeds[1]["manifest"]["marker"], "refreshed-1")
        self.assertEqual(self.seeds[1]["shard"], {"marker": "refreshed-1"})

    def test_a_copy_left_in_the_worktree_is_never_taken(self) -> None:
        # Neither on the first run nor once it claims to be newer than the
        # verified generation: only this step's own publications are a prior.
        _write_documents(self.workspace, "2026-12-23T04:00:00.000Z", "worktree")
        self._refresh()
        self.assertIsNone(self.seeds[0]["manifest"])
        _write_documents(self.workspace, "2026-12-24T04:00:00.000Z", "worktree")
        self._refresh()
        self.assertEqual(self.seeds[1]["manifest"]["marker"], "refreshed-1")

    def test_a_dataset_git_still_commits_is_a_gap_before_any_command(self) -> None:
        # Two copies, two publishers. On 2026-12-19 the catalog pass put a
        # twelve-day-old tracked manifest back over the served release.
        self.catalog_path.write_text(json.dumps(_catalog(committed=(DOCUMENTS,))), encoding="utf-8")
        _write_documents(self.workspace, "2026-12-10T23:15:44.628Z", "tracked")
        with self.assertRaises(Failure) as raised:
            self._refresh()
        self.assertEqual(
            {name: value.value for name, value in raised.exception.metadata.items()},
            {"status": "gap", "step": "schedule window", "reason": "ValueError"},
        )
        self.assertFalse(raised.exception.allow_retries)
        self.assertEqual(self.commands, [])
        self.assertEqual(self.published, [])

    def test_a_dataset_without_a_release_contract_is_a_gap(self) -> None:
        catalog = _catalog()
        catalog["datasets"] = [row for row in catalog["datasets"] if row["dataset_id"] != DOCUMENTS]
        self.catalog_path.write_text(json.dumps(catalog), encoding="utf-8")
        with self.assertRaises(Failure) as raised:
            self._refresh()
        self.assertEqual(
            {name: value.value for name, value in raised.exception.metadata.items()},
            {"status": "gap", "step": "schedule window", "reason": "ValueError"},
        )
        self.assertFalse(raised.exception.allow_retries)
        self.assertEqual(self.commands, [])

    def test_an_incomplete_refresh_is_a_gap_and_publishes_nothing(self) -> None:
        self.receipt = {"status": "partial", "commands": [{"status": "partial"}]}
        with self.assertRaises(Failure) as raised:
            self._refresh()
        self.assertIn("Optional refresh gap at refresh", raised.exception.description)
        self.assertEqual(raised.exception.metadata["step"].value, "refresh")
        self.assertEqual(self.published, [])
        self.assertFalse((self.scratch / "active").exists())

    def test_an_incomplete_refresh_names_each_command_that_failed_and_why(self) -> None:
        self.receipt = {"status": "partial", "commands": [
            {"command": ["node", "tools/list.mjs"], "status": "succeeded", "exit_code": 0},
            {"command": ["node", "tools/read.mjs", "--out", "x"], "status": "failed", "exit_code": 1, "reason": None},
            {"command": ["node", "tools/build.mjs"], "status": "skipped", "blocked_by": "acquisition"},
            {"command": ["node", "tools/slow.mjs"], "status": "failed", "exit_code": None, "reason": "deadline"},
        ]}
        self.refresh_stderr = "Error: the reader is not available\n"
        with self.assertRaises(Failure) as raised:
            self._refresh()
        metadata = {name: value.value for name, value in raised.exception.metadata.items()}
        self.assertEqual(metadata["failed_commands"], (
            "tools/read.mjs failed (exit 1); tools/build.mjs skipped (waiting on acquisition); tools/slow.mjs failed (deadline)"
        ))
        self.assertIn("the reader is not available", metadata["output_tail"])
        self.assertIn("tools/read.mjs failed (exit 1)", raised.exception.description)

    def test_the_published_step_names_the_document_reader_the_refresh_used(self) -> None:
        self.document_summary = {"document_reader": {"name": "outside-reader", "version": "4", "source": "external"}}
        self.assertEqual(self._refresh().metadata["document_reader"], "outside-reader 4 (external)")

    def test_a_summary_left_by_an_earlier_run_is_not_reported(self) -> None:
        # The candidate is copied from the worktree, old artifacts included.
        stale = self.workspace / assets.DOCUMENT_REFRESH_SUMMARY
        stale.parent.mkdir(parents=True, exist_ok=True)
        stale.write_text(json.dumps({"document_reader": {"name": "old-reader", "version": "0", "source": "external"}}), encoding="utf-8")
        self.assertEqual(self._refresh().metadata["document_reader"], "not recorded")

    def test_a_run_no_schedule_started_promises_no_refresh(self) -> None:
        self.tags = {}
        self.assertEqual(self._refresh().metadata["status"], "not_scheduled")
        self.assertEqual(self.commands, [])


class CatalogPassTest(unittest.TestCase):
    """The catalog pass publishes whatever the worktree holds."""

    def _catalog_command(self, catalog: dict | None) -> list[str]:
        root = Path(tempfile.mkdtemp(prefix="cityscroll-dagster-catalog-")).resolve()
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        workspace = root / "staging"
        (workspace / assets.R2_CATALOG).parent.mkdir(parents=True)
        if catalog is not None:
            (workspace / assets.R2_CATALOG).write_text(json.dumps(catalog), encoding="utf-8")
        env = {
            "CITYSCROLL_DAGSTER_WORKSPACE": str(workspace),
            "CITYSCROLL_R2_PUBLISH_BUCKET": "fixture",
            "CITYSCROLL_R2_PUBLISH_CHANNEL": "staging",
        }
        result = StepResult(command=[], returncode=0, duration_s=0.01, stdout_tail="", stderr_tail="")
        with (
            mock.patch.dict(os.environ, env, clear=True),
            mock.patch.object(assets, "run_step", return_value=result) as step,
        ):
            assets.r2_full_catalog_publish.op.compute_fn.decorated_fn(SimpleNamespace(run=SimpleNamespace(tags={})))
        [call] = step.call_args_list
        return list(call.args[0])

    def _skipped(self, command: list[str]) -> set[str]:
        return {command[index + 1] for index, arg in enumerate(command) if arg == "--skip-dataset"}

    def test_it_names_no_optional_dataset_to_skip(self) -> None:
        # None of the three has a worktree copy, so the publisher finds no
        # source for them and leaves their releases alone. The optional refresh
        # refuses to run when the catalog gives one a second copy.
        optional = set(assets.OPTIONAL_REFRESH_DATASETS.values())
        catalog = json.loads((REPO / assets.R2_CATALOG).read_text(encoding="utf-8"))
        for case in (catalog, _catalog(), None):
            self.assertEqual(self._skipped(self._catalog_command(case)) & optional, set())

    def test_the_repository_catalog_commits_no_optional_dataset(self) -> None:
        catalog = json.loads((REPO / assets.R2_CATALOG).read_text(encoding="utf-8"))
        committed = {
            row["dataset_id"] for row in catalog["datasets"]
            if row["dataset_id"] in assets.OPTIONAL_REFRESH_DATASETS.values() and row.get("git_commit") is not False
        }
        self.assertEqual(committed, set())


if __name__ == "__main__":
    unittest.main()
