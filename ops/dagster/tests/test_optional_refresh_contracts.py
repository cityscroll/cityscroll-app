"""The optional refresh serves its three datasets whether or not Git still
commits one of them, and a gap fails its own step.

A dataset Git still commits has two copies: the tracked one in the staging
worktree and the generation the optional refresh last published. These checks
run the asset functions against a temporary tree with every command recorded;
nothing contacts a publisher, a catalog or a bucket.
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
COMMITTED = "open-procurement-documents"
MANIFEST = assets.PROCUREMENT_DOCUMENTS
SHARDS = MANIFEST.removesuffix(".json")
SHARD = f"{SHARDS}/rfx-1.json"


def _flag(command: list[str], name: str) -> str | None:
    return command[command.index(name) + 1] if name in command else None


def _catalog(committed: tuple[str, ...] = (COMMITTED,)) -> dict:
    rows = []
    for dataset_id in assets.OPTIONAL_REFRESH_DATASETS.values():
        paths = [f"site/data/{dataset_id}.json"]
        if dataset_id == COMMITTED:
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
        elif argv[1] == "tools/publish_data_release.mjs":
            registry = json.loads(Path(_flag(argv, "--registry")).read_text(encoding="utf-8"))
            ids = {row["dataset_id"] for row in registry["datasets"]}
            self.published.append(ids)
            Path(_flag(argv, "--receipt-out")).write_text(
                json.dumps({"datasets": [{"dataset_id": dataset_id} for dataset_id in sorted(ids)]}), encoding="utf-8",
            )
        return StepResult(command=list(argv), returncode=0, duration_s=0.01, stdout_tail="", stderr_tail="")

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
        # The contract that stopped every run from 2026-12-19: one of the three
        # datasets went back to Git commits and the step refused all of them.
        shutil.copyfile(REPO / assets.R2_CATALOG, self.catalog_path)
        rows = {row["dataset_id"]: row for row in json.loads(self.catalog_path.read_text(encoding="utf-8"))["datasets"]}
        self.assertEqual(
            set(assets.OPTIONAL_REFRESH_DATASETS.values()) - set(rows), set(),
            "every optional refresh dataset needs a release contract",
        )
        self.assertEqual(self._refresh().metadata["status"], "published")
        self.assertEqual(self.published, [set(assets.OPTIONAL_REFRESH_DATASETS.values())])

    def test_a_committed_dataset_is_refreshed_and_published_with_the_others(self) -> None:
        self.assertEqual(self._refresh().metadata["status"], "published")
        self.assertEqual(self.published, [set(assets.OPTIONAL_REFRESH_DATASETS.values())])
        active = self.scratch / "active"
        self.assertEqual(json.loads((active / MANIFEST).read_text(encoding="utf-8"))["marker"], "refreshed-1")

    def test_the_tracked_copy_seeds_the_first_generation(self) -> None:
        # Reviewed shards are carried forward from the prior publication. With
        # no verified generation on the host, the tracked copy is that prior.
        _write_documents(self.workspace, "2026-12-10T23:15:44.628Z", "tracked")
        self._refresh()
        self.assertEqual(self.seeds[0]["manifest"]["marker"], "tracked")
        self.assertEqual(self.seeds[0]["shard"], {"marker": "tracked"})

    def test_the_verified_generation_outranks_an_older_tracked_copy(self) -> None:
        _write_documents(self.workspace, "2026-12-10T23:15:44.628Z", "tracked")
        self._refresh()
        self._refresh()
        self.assertEqual(self.seeds[1]["manifest"]["marker"], "refreshed-1")
        self.assertEqual(self.seeds[1]["shard"], {"marker": "refreshed-1"})

    def test_a_newer_tracked_copy_replaces_the_verified_generation(self) -> None:
        # A merged pull request can advance the tracked copy past the last
        # generation this step published. Neither writer's work is dropped.
        self._refresh()
        _write_documents(self.workspace, "2026-12-23T04:00:00.000Z", "merged")
        stale = self.scratch / "a" / SHARDS / "rfx-closed.json"
        stale.write_text("{}", encoding="utf-8")
        self._refresh()
        self.assertEqual(self.seeds[1]["manifest"]["marker"], "merged")
        self.assertEqual(self.seeds[1]["shard"], {"marker": "merged"})
        self.assertFalse((self.scratch / "b" / SHARDS / "rfx-closed.json").exists())

    def test_a_data_store_only_dataset_never_takes_a_worktree_copy(self) -> None:
        self.catalog_path.write_text(json.dumps(_catalog(committed=())), encoding="utf-8")
        _write_documents(self.workspace, "2026-12-23T04:00:00.000Z", "hydrated")
        self._refresh()
        self.assertIsNone(self.seeds[0]["manifest"])

    def test_a_dataset_without_a_release_contract_is_a_gap(self) -> None:
        catalog = _catalog()
        catalog["datasets"] = [row for row in catalog["datasets"] if row["dataset_id"] != COMMITTED]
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

    def test_it_leaves_a_committed_optional_dataset_to_the_optional_refresh(self) -> None:
        # Its worktree copy is the tracked one. Publishing that copy put a
        # twelve-day-old manifest back over the served release on 2026-12-19.
        self.assertIn(COMMITTED, self._skipped(self._catalog_command(_catalog())))

    def test_it_still_publishes_data_store_only_optional_datasets(self) -> None:
        optional = set(assets.OPTIONAL_REFRESH_DATASETS.values())
        self.assertEqual(self._skipped(self._catalog_command(_catalog())) & optional, {COMMITTED})
        self.assertEqual(self._skipped(self._catalog_command(_catalog(committed=()))) & optional, set())
        self.assertEqual(self._skipped(self._catalog_command(None)) & optional, set())

    def test_the_repository_catalog_keeps_the_committed_copy_out_of_the_pass(self) -> None:
        catalog = json.loads((REPO / assets.R2_CATALOG).read_text(encoding="utf-8"))
        committed = {
            row["dataset_id"] for row in catalog["datasets"]
            if row["dataset_id"] in assets.OPTIONAL_REFRESH_DATASETS.values() and row.get("git_commit") is not False
        }
        self.assertEqual(self._skipped(self._catalog_command(catalog)) & committed, committed)


if __name__ == "__main__":
    unittest.main()
