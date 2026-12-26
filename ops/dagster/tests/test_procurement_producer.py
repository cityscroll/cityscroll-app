"""The procurement cohort is a producer: it rebuilds the release group's members
from fresh inputs before it stages, and never stages what an earlier run left.

Two kinds of check, neither of which contacts a publisher, a catalog or a bucket:

* the fast and the full job run in process with every command recorded, so the
  command chain, its order and its failure behaviour are the jobs' own;
* the cohort asset runs the real producer entry point with the real `run_step`
  against a miniature warehouse tree (skipped when no Node runtime is on PATH).
"""
from __future__ import annotations

import datetime as dt
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from dagster import DagsterInstance, Failure, build_asset_context

from cityscroll_dagster import assets
from cityscroll_dagster.definitions import (
    defs,
    full_civic_refresh_job,
    procurement_fast_refresh_job,
)
from cityscroll_dagster.runner import StepResult, run_step
try:
    from snapshot_fixture import commit_snapshot
except ImportError:  # run as `python -m unittest tests.<module>`
    from tests.snapshot_fixture import commit_snapshot

REPO = Path(__file__).resolve().parents[3]
FIXTURE_HELPER = REPO / "test/helpers/procurement_producer_fixture.mjs"
REBUILD = assets.PROCUREMENT_REBUILD_TOOL
INPUT_PINS = assets.PROCUREMENT_INPUT_PIN_TOOL
CENSUS = assets.DOE_CENSUS_TOOL
SWITCHES = "tools/release_group_switches.mjs"
GATE = "tools/refresh_owner_epoch.mjs"
PINNED_AT = "2026-12-10T22:24:26.058Z"
RUN_AT = "2026-12-14T23:15:00.000Z"
STAGED_GROUP = "20261214T233500Z-aaaaaaaaaaaa"


class WarehouseDataPRAssetTest(unittest.TestCase):
    def test_daily_tail_skips_ineligible_runs_and_bounds_failures(self) -> None:
        now = dt.datetime.fromisoformat(RUN_AT).timestamp()
        scheduled = {assets.WAREHOUSE_DATA_PR_DATE_TAG: "20261214"}
        with mock.patch.object(assets.time, "time", return_value=now), mock.patch.object(assets, "run_step") as step:
            context = SimpleNamespace(
                run=SimpleNamespace(tags={}), log=mock.Mock(),
                instance=mock.Mock(get_latest_materialization_event=mock.Mock(return_value=None)),
            )
            result = assets.warehouse_data_pr.op.compute_fn.decorated_fn(context)
            self.assertEqual(result.metadata["status"], "not_scheduled")
            # A scheduled delivery whose window has closed is a missed delivery.
            context.run.tags = {**scheduled, assets.OPTIONAL_REFRESH_CUTOFF_TAG: str(now)}
            with self.assertRaises(Failure) as missed:
                assets.warehouse_data_pr.op.compute_fn.decorated_fn(context)
            self.assertEqual(missed.exception.metadata["status"].value, "window_expired")
            step.assert_not_called()

        for remaining in (30, assets.WAREHOUSE_DATA_PR_BUDGET_S + 60):
            tags = {**scheduled, assets.OPTIONAL_REFRESH_CUTOFF_TAG: str(now + remaining)}
            context = SimpleNamespace(
                run=SimpleNamespace(tags=tags), log=mock.Mock(),
                instance=mock.Mock(get_latest_materialization_event=mock.Mock(return_value=None)),
            )
            def side_effect(command, **kwargs):
                if GATE in command:
                    return StepResult(command=list(command), returncode=0, duration_s=0.01, stdout_tail="", stderr_tail="")
                raise subprocess.TimeoutExpired(command, remaining)

            with (
                mock.patch.object(assets.time, "time", return_value=now),
                mock.patch.object(assets, "resolve_staging_workspace", return_value=Path("/fixture/staging")),
                mock.patch.object(assets, "build_refresh_env", return_value={"GH_TOKEN": "fixture"}),
                mock.patch.object(assets, "_browser_python_bin", return_value=Path("/fixture/browser-python/bin")),
                mock.patch.object(assets, "run_step", side_effect=side_effect) as step,
            ):
                with self.assertRaises(Failure) as gap:
                    assets.warehouse_data_pr.op.compute_fn.decorated_fn(context)
            self.assertEqual(gap.exception.metadata["status"].value, "gap")
            self.assertEqual(gap.exception.metadata["error_type"].value, "TimeoutExpired")
            self.assertEqual(step.call_args.kwargs["timeout_s"], min(remaining, assets.WAREHOUSE_DATA_PR_BUDGET_S))
            self.assertTrue(step.call_args.kwargs["kill_process_group"])
            self.assertEqual(step.call_args.args[0][2:], ["20261214", "/fixture/staging-data-pr"])
            self.assertEqual(step.call_args.kwargs["env"][assets.WAREHOUSE_DATA_PR_STAGE_ENV], "deliver")


def _script(command: list[str]) -> str:
    return command[1] if len(command) > 1 else command[0]


def _flag(command: list[str], name: str) -> str | None:
    return command[command.index(name) + 1] if name in command else None


def _resolved(job):
    resolve = getattr(defs, "resolve_job_def", None) or defs.get_job_def
    return resolve(job.name)


class RecordedChain:
    """Stands in for `run_step`: records each command and leaves the receipts a
    successful command would leave."""

    def __init__(
        self,
        *,
        fail: str | None = None,
        silent: frozenset[str] = frozenset(),
        switches: str = "stage=1 activate=1",
        source_acquisitions: list[dict] | None = None,
    ) -> None:
        self.commands: list[list[str]] = []
        self.envs: list[dict[str, str]] = []
        self.fail = fail
        self.silent = silent
        self.switches = switches
        self.source_acquisitions = source_acquisitions or []

    def __call__(self, command, *, cwd, env=None, timeout_s=0, check=True) -> StepResult:
        command = list(command)
        self.commands.append(command)
        self.envs.append(dict(env or {}))
        script = _script(command)
        step = "stage" if "--stage-group" in command else "promote" if "--promote-group" in command else script
        if self.fail == step:
            if check:
                raise RuntimeError(f"Command failed (exit 1, 0.0s): {' '.join(command)}")
            return StepResult(
                command=command, returncode=1, duration_s=0.01, stdout_tail="",
                stderr_tail="DOE census acceptance step pending review. Reason: unexplained fixture contract",
            )
        receipt = _flag(command, "--receipt-out")
        if script == "tools/refresh_published_source_acquisitions.mjs":
            receipt_path = cwd / command[2]
            receipt_path.parent.mkdir(parents=True, exist_ok=True)
            receipt_path.write_text(json.dumps({"sources": self.source_acquisitions}), encoding="utf-8")
        if receipt and step not in self.silent:
            payload = {"status": "rebuilt", "members": [], "consumer_handoff": {"state": "hydrated", "retired": True}}
            if step == "stage":
                payload = {"group_id": STAGED_GROUP}
            elif step == "promote":
                payload = {"status": "promoted", "group_id": _flag(command, "--group-id")}
            elif "--expected-previous-release" in command:
                payload = {"dataset_id": _flag(command, "--dataset"), "release_id": "fixture-new-release"}
                receipt = cwd / receipt
            Path(receipt).parent.mkdir(parents=True, exist_ok=True)
            Path(receipt).write_text(json.dumps(payload), encoding="utf-8")
        stdout = "c" * 40 if command[:2] == ["git", "rev-parse"] else ""
        if script == SWITCHES:
            stdout = self.switches + "\n"
        return StepResult(command=command, returncode=0, duration_s=0.01, stdout_tail=stdout, stderr_tail="")

    def steps(self) -> list[str]:
        names = []
        for command in self.commands:
            if "--stage-group" in command:
                names.append("stage")
            elif "--promote-group" in command:
                names.append("promote")
            elif "--skip-group-members" in command:
                names.append("publish-catalog")
            elif command[0] != "git":
                names.append(_script(command))
        return names


class ProcurementProducerChainTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="cityscroll-dagster-chain-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.workspace = self.tmp / "workspace"
        self.workspace.mkdir()
        warehouse = self.tmp / "warehouse/duckdb"
        warehouse.mkdir(parents=True)
        (warehouse / "cityscroll.duckdb").write_bytes(b"")
        env = {
            "CITYSCROLL_DAGSTER_WORKSPACE": str(self.workspace),
            "CITYSCROLL_WAREHOUSE_ROOT": str(self.tmp / "warehouse"),
            "CITYSCROLL_R2_PUBLISH_BUCKET": "fixture-bucket",
            "CITYSCROLL_R2_PUBLISH_CHANNEL": "staging",
        }
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in ("CITYSCROLL_R2_PRODUCTION_WRITER", "CITYSCROLL_REFRESH_ENV_FILE", "CITYSCROLL_R2_TOKEN_FILE"):
            os.environ.pop(name, None)

    def _run(self, job, chain: RecordedChain):
        # The in-process jobs also execute the freshness check. Serve its
        # public head and descriptor from fixtures, with a fixed clock.
        head = {"group_id": STAGED_GROUP}
        descriptor = {"members": [{"dataset_id": "money-award-links", "observed_at": RUN_AT}]}
        responses = [io.BytesIO(json.dumps(payload).encode("utf-8")) for payload in (head, descriptor)]
        now = dt.datetime.fromisoformat(RUN_AT)
        with (
            mock.patch.object(assets, "run_step", chain),
            mock.patch.object(assets, "sync_staging_worktree", return_value="c" * 40),
            # The miniature tree is not a checkout; the comparison has its own tests.
            mock.patch.object(assets, "assert_loaded_code_current"),
            mock.patch.object(assets.urllib.request, "urlopen", side_effect=responses),
            mock.patch.object(assets, "_dt", wraps=dt) as clock,
        ):
            clock.datetime.fromisoformat.side_effect = dt.datetime.fromisoformat
            clock.datetime.now.return_value = now
            return _resolved(job).execute_in_process(instance=DagsterInstance.ephemeral(), raise_on_error=False)

    def _cohort(self, chain: RecordedChain):
        with mock.patch.object(assets, "run_step", chain):
            return next(assets.cohort_procurement(build_asset_context()))

    def assert_producer_chain(self, chain: RecordedChain) -> None:
        steps = chain.steps()
        expected = ["tools/hydrate_r2_inputs.mjs", "tools/priority_source_warehouse_acquire.mjs", REBUILD, SWITCHES, "stage", "promote"]
        self.assertEqual([step for step in steps if step in expected], expected)
        hydrate = next(c for c in chain.commands if _script(c) == "tools/hydrate_r2_inputs.mjs")
        self.assertIn("--include-procurement", hydrate, "readers in the tree still get the active group")
        # The members are built inside the producer run only.
        self.assertNotIn("tools/build_money_award_links.mjs", steps)
        self.assertNotIn("tools/build_shared_procurement_read_model.mjs", steps)
        stage = next(c for c in chain.commands if "--stage-group" in c)
        promote = next(c for c in chain.commands if "--promote-group" in c)
        self.assertEqual(_flag(promote, "--group-id"), STAGED_GROUP)
        self.assertEqual(_flag(stage, "--producer-commit"), "c" * 40)
        for command in (stage, promote):
            self.assertEqual(_flag(command, "--r2-api-bucket"), "fixture-bucket")
            self.assertEqual(_flag(command, "--channel"), "staging")
            env = chain.envs[chain.commands.index(command)]
            self.assertEqual(env.get("CITYSCROLL_R2_PRODUCTION_WRITER"), "dagster-warehouse-refresh")

    def test_a_release_built_from_reused_work_names_the_code_that_made_it(self) -> None:
        saved = mock.Mock(commit="d" * 40, reused=1)
        saved.run.side_effect = lambda execute, command, **options: execute(command, **options)
        chain = RecordedChain()
        with mock.patch.object(assets, "_saved_steps", return_value=saved):
            self.assertTrue(self._run(procurement_fast_refresh_job, chain).success)
        stage = next(c for c in chain.commands if "--stage-group" in c)
        self.assertEqual(_flag(stage, "--producer-commit"), "d" * 40)

    def test_fast_job_runs_the_producer_chain_on_a_cold_tree(self) -> None:
        chain = RecordedChain()
        result = self._run(procurement_fast_refresh_job, chain)
        self.assertTrue(result.success)
        self.assert_producer_chain(chain)
        self.assertNotIn("publish-catalog", chain.steps())

    def test_full_job_shares_the_same_producer_chain(self) -> None:
        for rel in (
            "tools/refresh_linked_land_generation.mjs",
            "tools/build_land_project_map_points.mjs",
            "tools/build_land_authority_summary.mjs",
        ):
            path = self.workspace / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("", encoding="utf-8")
        chain = RecordedChain()
        result = self._run(full_civic_refresh_job, chain)
        self.assertTrue(result.success)
        self.assert_producer_chain(chain)
        steps = chain.steps()
        self.assertGreater(steps.index("publish-catalog"), steps.index("promote"))
        joined = [" ".join(command) for command in chain.commands]
        land = next(index for index, row in enumerate(joined) if "refresh_linked_land_generation.mjs --build" in row)
        points = next(index for index, row in enumerate(joined) if "build_land_project_map_points.mjs" in row)
        self.assertLess(land, points)
        catalog = next(command for command in chain.commands if "--skip-group-members" in command)
        for dataset_id in (
            *assets.LAND_LINKED_DATASET_IDS,
            *assets.WORKTREE_RETAINED_DATASET_IDS,
            *assets.CIVIC_UNBUILT_DATASET_IDS,
        ):
            self.assertIn(dataset_id, catalog)
        self.assertIn("person-votes-lookup", assets.WORKTREE_RETAINED_DATASET_IDS)

        self.assertIn("parcel-open-data-spines", catalog)
        build = next(c for c in chain.commands if _script(c) == "tools/build_parcel_open_data_spines.mjs")
        self.assertEqual(build[2:], ["--from-live"])
        publish = next(c for c in chain.commands if _flag(c, "--dataset") == "parcel-open-data-spines")
        self.assertEqual(_flag(publish, "--path"), "site/data/parcel-spines")
        self.assertLess(chain.commands.index(catalog), chain.commands.index(build))
        self.assertLess(chain.commands.index(build), chain.commands.index(publish))

    def test_parcel_failure_never_publishes_an_old_directory(self) -> None:
        old = self.workspace / "site/data/parcel-spines/manifest.json"
        old.parent.mkdir(parents=True)
        old.write_text("{}")
        run_parcels = assets.r2_parcel_spines.op.compute_fn.decorated_fn
        context = SimpleNamespace(run=SimpleNamespace(tags={}))
        chain = RecordedChain(fail="tools/build_parcel_open_data_spines.mjs")
        with mock.patch.object(assets, "run_step", chain), self.assertRaisesRegex(RuntimeError, "Command failed"):
            run_parcels(context)
        self.assertEqual(chain.steps(), ["tools/build_parcel_open_data_spines.mjs"])
        with mock.patch.dict(os.environ, {"CITYSCROLL_R2_PUBLISH_TIER": "wave1"}), mock.patch.object(assets, "run_step") as step:
            run_parcels(context)
            step.assert_not_called()
        context.run.tags[assets.OPTIONAL_REFRESH_CUTOFF_TAG] = "1"
        with mock.patch.object(assets, "run_step") as step, self.assertRaises(TimeoutError):
            run_parcels(context)
        step.assert_not_called()

    def test_failed_census_check_allows_full_catalog_publication(self) -> None:
        os.environ["CITYSCROLL_R2_PUBLISH_CHANNEL"] = "production"
        chain = RecordedChain(fail=CENSUS)
        result = self._run(full_civic_refresh_job, chain)
        self.assertTrue(result.success)
        steps = chain.steps()
        self.assertLess(steps.index("stage"), steps.index("promote"))
        self.assertLess(steps.index("promote"), steps.index(CENSUS))
        self.assertIn("publish-catalog", steps)
        census = next(c for c in chain.commands if _script(c) == CENSUS)
        staged = next(c for c in chain.commands if "--stage-group" in c)
        self.assertEqual(_flag(census, "--stage-receipt"), _flag(staged, "--receipt-out"))
        check = next(c for c in result.get_asset_check_evaluations() if c.check_name == assets.DOE_CENSUS_CHECK)
        self.assertFalse(check.passed)
        message = check.metadata["message"].value
        self.assertIn("DOE census acceptance step failed", message)
        self.assertIn(f"Procurement data was staged, activated and published for release group {STAGED_GROUP}", message)
        self.assertIn("census review only", message)
        self.assertIn("unexplained fixture contract", message)

    def test_census_failure_with_activation_off_reports_staging_only(self) -> None:
        os.environ["CITYSCROLL_R2_PUBLISH_CHANNEL"] = "production"
        chain = RecordedChain(fail=CENSUS, switches="stage=1 activate=0")
        check = self._cohort(chain).check_results[0]
        self.assertFalse(check.passed)
        message = check.metadata["message"].value
        self.assertIn(f"Procurement data was staged, not activated for release group {STAGED_GROUP}", message)
        self.assertNotIn("published", message)

    def test_production_catalog_publishes_only_admitted_source_acquisitions(self) -> None:
        os.environ["CITYSCROLL_R2_PUBLISH_CHANNEL"] = "production"
        fixture_path = "site/data/fixture-acquisition.json"
        chain = RecordedChain(source_acquisitions=[
            {"dataset_id": "nycha-awarded-contracts-snapshot", "status": "acquisition_not_advanced"},
            {
                "dataset_id": "oath-trial-calendar", "status": "ready",
                "paths": [fixture_path],
                "active_release": "oath-trial-calendar@fixture-old-release",
                "receipt": {"observed_at": RUN_AT},
            },
            {"dataset_id": "sbs-certified-businesses", "status": "not_due"},
        ])
        with mock.patch.object(assets, "run_step", chain):
            result = assets.r2_full_catalog_publish(build_asset_context())
        catalog, refresh, publish = chain.commands
        self.assertIn("--skip-published-source-acquisitions", catalog)
        self.assertEqual(_script(refresh), "tools/refresh_published_source_acquisitions.mjs")
        self.assertIn("--advance-owned-group", publish)
        self.assertEqual(_flag(publish, "--dataset"), "oath-trial-calendar")
        self.assertEqual(_flag(publish, "--path"), fixture_path)
        self.assertEqual(_flag(publish, "--expected-previous-release"), "fixture-old-release")
        self.assertEqual(_flag(publish, "--observed-at"), RUN_AT)
        self.assertEqual(
            [row["status"] for row in result.metadata["source_acquisition_results"].value],
            ["acquisition_not_advanced", "published", "not_due"],
        )
        self.assertEqual(
            result.metadata["skipped_unbuilt_datasets"].value,
            list(assets.CIVIC_UNBUILT_DATASET_IDS),
        )

    def test_unreadable_active_release_fails_the_catalog_step(self) -> None:
        os.environ["CITYSCROLL_R2_PUBLISH_CHANNEL"] = "production"
        chain = RecordedChain(source_acquisitions=[
            {"source_contract_id": "oath-trial-calendar", "status": "active_release_unreadable"},
            {"source_contract_id": "sbs-certified-business-list", "status": "not_due"},
        ])
        with mock.patch.object(assets, "run_step", chain), self.assertRaisesRegex(RuntimeError, "active_release_unreadable"):
            assets.r2_full_catalog_publish(build_asset_context())
        self.assertEqual(len(chain.commands), 2)

    def test_reused_tree_never_stages_from_receipts_an_earlier_run_left(self) -> None:
        artifacts = self.workspace / ".artifacts"
        artifacts.mkdir()
        (artifacts / "procurement-producer-rebuild-receipt.json").write_text('{"status": "rebuilt"}')
        (artifacts / "dagster-r2-procurement-stage.json").write_text('{"group_id": "20261201T000000Z-bbbbbbbbbbbb"}')

        # A rebuild that exits cleanly but leaves no receipt is not a rebuild.
        chain = RecordedChain(silent=frozenset({REBUILD}))
        with self.assertRaisesRegex(RuntimeError, "no rebuilt receipt"):
            self._cohort(chain)
        self.assertEqual([s for s in chain.steps() if s in ("stage", "promote")], [])

        # A stage that leaves no receipt cannot promote the earlier run's group.
        chain = RecordedChain(silent=frozenset({"stage"}))
        with self.assertRaisesRegex(RuntimeError, "missing group_id"):
            self._cohort(chain)
        self.assertNotIn("promote", chain.steps())

        # And a healthy run on the same tree promotes its own group.
        chain = RecordedChain()
        self._cohort(chain)
        self.assertEqual(_flag(next(c for c in chain.commands if "--promote-group" in c), "--group-id"), STAGED_GROUP)

    def test_failed_rebuild_or_stage_changes_nothing_downstream(self) -> None:
        chain = RecordedChain(fail=REBUILD)
        with self.assertRaisesRegex(RuntimeError, "Command failed"):
            self._cohort(chain)
        self.assertEqual(chain.steps(), [REBUILD])

        chain = RecordedChain(fail="stage")
        with self.assertRaisesRegex(RuntimeError, "Command failed"):
            self._cohort(chain)
        self.assertNotIn("promote", chain.steps())

    def test_publication_honors_the_procurement_switches(self) -> None:
        for switches, expected_steps in (
            ("stage=0 activate=0", []),
            ("stage=1 activate=0", ["stage"]),
            ("stage=1 activate=1", ["stage", INPUT_PINS, INPUT_PINS, "promote"]),
        ):
            with self.subTest(switches=switches):
                chain = RecordedChain(switches=switches)
                self._cohort(chain)
                gate = [GATE] if expected_steps else []
                self.assertEqual(chain.steps(), [REBUILD, SWITCHES, *gate, *expected_steps])
                command = next(c for c in chain.commands if _script(c) == SWITCHES)
                self.assertEqual(_flag(command, "--group"), "procurement")

    def test_a_group_the_pin_set_cannot_reproduce_is_not_promoted(self) -> None:
        chain = RecordedChain(fail=INPUT_PINS)
        with self.assertRaisesRegex(RuntimeError, "Command failed"):
            self._cohort(chain)
        self.assertIn("stage", chain.steps())
        self.assertNotIn("promote", chain.steps())

        chain = RecordedChain()
        self._cohort(chain)
        modes = [command[2] for command in chain.commands if _script(command) == INPUT_PINS]
        self.assertEqual(modes, ["--propose", "--check"])

    def test_failed_switch_resolution_blocks_publication(self) -> None:
        chain = RecordedChain(fail=SWITCHES)
        with self.assertRaisesRegex(RuntimeError, "Command failed"):
            self._cohort(chain)
        self.assertEqual(chain.steps(), [REBUILD, SWITCHES])

    def test_run_step_failure_reports_both_output_tails(self) -> None:
        command = [
            sys.executable,
            "-c",
            "import sys; print('fixture output'); print('fixture error', file=sys.stderr); sys.exit(2)",
        ]
        with self.assertRaises(RuntimeError) as raised:
            run_step(command, cwd=self.workspace, env={})
        self.assertIn("stdout tail:\nfixture output", str(raised.exception))
        self.assertIn("stderr tail:\nfixture error", str(raised.exception))

    def test_no_bucket_means_no_publication(self) -> None:
        os.environ.pop("CITYSCROLL_R2_PUBLISH_BUCKET")
        chain = RecordedChain()
        self._cohort(chain)
        self.assertEqual(chain.steps(), [REBUILD])
        self.assertNotIn("CITYSCROLL_R2_PRODUCTION_WRITER", chain.envs[0])

    def test_jobs_serialize_every_writer(self) -> None:
        for job in (procurement_fast_refresh_job, full_civic_refresh_job):
            self.assertEqual(_resolved(job).tags.get("cityscroll/resource_class"), "duckdb_write")
            self.assertEqual(job.config["execution"]["config"]["multiprocess"]["max_concurrent"], 1)
        limits = (REPO / "ops/dagster/dagster.yaml").read_text(encoding="utf-8")
        self.assertRegex(limits, r'value: "duckdb_write"\s+limit: 1')


@unittest.skipUnless(shutil.which("node") and shutil.which("rsync"), "needs Node and rsync on PATH")
class OptionalRefreshTest(unittest.TestCase):
    def test_failed_or_timed_out_refresh_keeps_verified_publication(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            workspace = root / "staging"
            catalog_path = workspace / assets.R2_CATALOG
            catalog_path.parent.mkdir(parents=True)
            shutil.copyfile(REPO / assets.R2_CATALOG, catalog_path)
            tracked = workspace / "site/data/source_health_observations.json"
            tracked.parent.mkdir(parents=True)
            tracked.write_text("shared worktree", encoding="utf-8")
            catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
            paths = {
                relative_path if relative_path.endswith(".json") else f"{relative_path}/fixture-shard.json"
                for row in catalog["datasets"]
                if row["dataset_id"] in assets.OPTIONAL_REFRESH_DATASETS.values()
                for relative_path in row["paths"]
            }
            env = {
                "CITYSCROLL_DAGSTER_WORKSPACE": str(workspace),
                "CITYSCROLL_R2_PUBLISH_BUCKET": "fixture",
                "CITYSCROLL_NODE_BIN": shutil.which("node"),
            }
            instant = dt.datetime.fromisoformat(RUN_AT).timestamp()
            context = build_asset_context()
            tagged_run = mock.Mock(tags={assets.OPTIONAL_REFRESH_CUTOFF_TAG: str(instant + 37)})
            store = root / "store"
            calls = []

            def execute(argv, *, cwd, timeout_s, **kwargs):
                self.assertLessEqual(timeout_s, 37)
                self.assertTrue(kwargs["kill_process_group"])
                calls.append(argv[1])
                if argv[0] == "rsync":
                    return run_step(argv, cwd=cwd, timeout_s=timeout_s, **kwargs)
                if argv[1] == "tools/publish_data_release.mjs":
                    registry = _flag(argv, "--registry")
                    selected = json.loads(Path(registry).read_text(encoding="utf-8"))
                    self.assertEqual({row["dataset_id"] for row in selected["datasets"]},
                                     set(assets.OPTIONAL_REFRESH_DATASETS.values()))
                    return run_step([
                        argv[0], str(REPO / argv[1]), "--registry", registry,
                        "--root-dir", str(cwd), "--store-dir", str(store), "--channel", "fixture",
                        "--lock-dir", str(root / "locks"), "--skip-group-members",
                        "--observed-at", RUN_AT, "--receipt-out", _flag(argv, "--receipt-out"),
                    ], cwd=cwd, timeout_s=timeout_s, **kwargs)
                self.assertEqual(argv[1], "tools/first_class_refresh.mjs")
                self.assertIn("--run-due", argv)
                self.assertIn("--skip-dependent-materializers", argv)
                self.assertEqual(set(_flag(argv, "--datasets").split(",")), set(assets.OPTIONAL_REFRESH_DATASETS))
                self.assertEqual(kwargs["env"]["FIRST_CLASS_REFRESH_STEP_TIMEOUT_MS"], "4500000")
                for relative_path in paths:
                    output = cwd / relative_path
                    if mode != "succeeded":
                        self.assertEqual(output.read_text(encoding="utf-8"), '"succeeded"')
                    output.parent.mkdir(parents=True, exist_ok=True)
                    output.write_text(json.dumps(mode), encoding="utf-8")
                (cwd / tracked.relative_to(workspace)).write_text("scratch only", encoding="utf-8")
                if mode == "timeout":
                    raise subprocess.TimeoutExpired(argv, timeout_s)
                if mode == "exhausted":
                    clock.monotonic.return_value = 37
                receipt_status = "partial" if mode == "partial" else "succeeded"
                Path(_flag(argv, "--receipt-out")).write_text(json.dumps({
                    "status": receipt_status, "commands": [{"status": receipt_status}],
                }), encoding="utf-8")
                return StepResult(command=list(argv), returncode=0, duration_s=0.01, stdout_tail="", stderr_tail="")

            with (
                mock.patch.dict(os.environ, env, clear=True),
                mock.patch.object(assets, "time", wraps=assets.time) as clock,
                mock.patch.object(type(context), "run", new=mock.PropertyMock(return_value=tagged_run)),
                mock.patch.object(assets, "run_step", side_effect=execute),
            ):
                clock.time.return_value = instant
                clock.monotonic.return_value = 0
                mode = "succeeded"
                self.assertEqual(assets.r2_gap_refresh(context).metadata["status"], "published")
                pointer = next(store.rglob("fixture.json"))
                verified = pointer.read_bytes()
                for mode, step, reason in (
                    ("partial", "refresh", "RefreshIncomplete"),
                    ("timeout", "refresh", "TimeoutExpired"),
                    ("exhausted", "publish", "TimeoutError"),
                ):
                    calls.clear()
                    # A gap fails this step, so the run is reported and notified.
                    with self.assertRaises(Failure) as gap:
                        assets.r2_gap_refresh(context)
                    metadata = {name: value.value for name, value in gap.exception.metadata.items()}
                    self.assertEqual({key: metadata[key] for key in ("status", "step", "error_type")},
                                     {"status": "gap", "step": step, "error_type": reason})
                    self.assertNotEqual(metadata["reason"], reason)
                    self.assertEqual("failed_commands" in metadata, mode == "partial")
                    self.assertFalse(gap.exception.allow_retries)
                    self.assertNotIn("tools/publish_data_release.mjs", calls)
                    self.assertEqual(pointer.read_bytes(), verified)
                    self.assertEqual(tracked.read_text(encoding="utf-8"), "shared worktree")
                tagged_run.tags[assets.OPTIONAL_REFRESH_CUTOFF_TAG] = str(instant)
                calls.clear()
                with self.assertRaises(Failure) as gap:
                    assets.r2_gap_refresh(context)
                self.assertEqual(gap.exception.metadata["step"].value, "schedule window")
                self.assertEqual(calls, [])
                self.assertEqual(pointer.read_bytes(), verified)

    def test_refresh_keeps_document_caches_outside_the_publication_slots(self) -> None:
        variable = "CITYSCROLL_PROCUREMENT_DOCUMENTS_STAGING_DIR"
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory).resolve() / "staging"
            catalog_path = workspace / assets.R2_CATALOG
            catalog_path.parent.mkdir(parents=True)
            # Own rows, so the test does not depend on the repository catalog.
            catalog_path.write_text(json.dumps({"datasets": [
                {"dataset_id": dataset_id, "git_commit": False, "paths": [f"site/data/{dataset_id}.json"]}
                for dataset_id in assets.OPTIONAL_REFRESH_DATASETS.values()
            ]}), encoding="utf-8")
            env = {"CITYSCROLL_DAGSTER_WORKSPACE": str(workspace), "CITYSCROLL_R2_PUBLISH_BUCKET": "fixture"}
            instant = dt.datetime.fromisoformat(RUN_AT).timestamp()
            context = build_asset_context()
            tagged_run = mock.Mock(tags={assets.OPTIONAL_REFRESH_CUTOFF_TAG: str(instant + 37)})
            scratch = assets._optional_refresh_scratch(workspace)
            cached_before = []

            def execute(argv, *, cwd, timeout_s, **kwargs):
                if argv[0] == "rsync":
                    self.assertNotIn(variable, kwargs["env"])
                    return run_step(argv, cwd=cwd, timeout_s=timeout_s, **kwargs)
                staging = Path(kwargs["env"][variable])
                self.assertEqual(staging, scratch / "procurement-documents-staging")
                self.assertTrue({scratch / "a", scratch / "b"}.isdisjoint({staging, *staging.parents}))
                self.assertTrue(staging.is_dir())
                cached_before.append((staging / "cached.json").exists())
                (staging / "cached.json").write_text("{}", encoding="utf-8")
                Path(_flag(argv, "--receipt-out")).write_text(json.dumps({"status": "partial"}), encoding="utf-8")
                return StepResult(command=list(argv), returncode=0, duration_s=0.01, stdout_tail="", stderr_tail="")

            with (
                mock.patch.dict(os.environ, env, clear=True),
                mock.patch.object(assets, "time", wraps=assets.time) as clock,
                mock.patch.object(type(context), "run", new=mock.PropertyMock(return_value=tagged_run)),
                mock.patch.object(assets, "run_step", side_effect=execute),
            ):
                clock.time.return_value = instant
                clock.monotonic.return_value = 0
                for _ in range(2):
                    with self.assertRaises(Failure) as gap:
                        assets.r2_gap_refresh(context)
                    self.assertEqual(gap.exception.metadata["step"].value, "refresh")
            self.assertEqual(cached_before, [False, True])


@unittest.skipUnless(shutil.which("node"), "needs a Node runtime on PATH")
class ProcurementProducerRealRebuildTest(unittest.TestCase):
    """The cohort asset with the real `run_step` and the real producer entry point."""

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="cityscroll-dagster-rebuild-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.workspace = self.tmp / "workspace"
        subprocess.run(
            ["node", str(FIXTURE_HELPER), "--make-tree", str(self.workspace), "--pinned-at", PINNED_AT],
            check=True,
            timeout=120,
        )
        env = {"CITYSCROLL_DAGSTER_WORKSPACE": str(self.workspace), "PRODUCER_FIXTURE_RUN_AT": RUN_AT}
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in (
            "CITYSCROLL_R2_PUBLISH_BUCKET",
            "CITYSCROLL_REFRESH_ENV_FILE",
            "PRODUCER_FIXTURE_FAIL",
            "CITYSCROLL_CHECKBOOK_PUBLISHER_SCRIPT",
            "CITYSCROLL_PROCUREMENT_PUBLISHER_SCRIPT",
            "CITYSCROLL_DATA_STATE_DIR",
            "CITYSCROLL_DATA_REVISION",
        ):
            os.environ.pop(name, None)

    def _model(self) -> dict:
        return json.loads((self.workspace / "site/data/shared_procurement_read_model.json").read_text())

    def test_cold_then_reused_tree_rebuilds_a_sealed_cohort_each_run(self) -> None:
        result = next(assets.cohort_procurement(build_asset_context()))
        self.assertEqual(result.metadata["promoted_group_id"].value, "dry-run")
        self.assertEqual({m["vintage"] for m in result.metadata["rebuilt_members"].value}, {RUN_AT})
        self.assertEqual(result.metadata["replaced_consumer_input"].value["state"], "absent")
        first = self._model()
        self.assertEqual(first["generated_at"], RUN_AT)
        self.assertEqual(len(first["source_cohort"]["sources"]), 3)

        # Same tree, next run: a receipt left by hydration names bytes the tree
        # no longer holds. The producer retires it and rebuilds.
        (self.workspace / ".artifacts/procurement-release-input-receipt.json").write_text(json.dumps({
            "schema": "cityscroll.procurement_release_input_receipt.v1",
            "status": "hydrated",
            "group_id": STAGED_GROUP,
            "input_digest": "0" * 64,
        }))
        later = "2026-12-15T05:15:00.000Z"
        with mock.patch.dict(os.environ, {"PRODUCER_FIXTURE_RUN_AT": later, "PRODUCER_FIXTURE_SERIAL": "3"}):
            result = next(assets.cohort_procurement(build_asset_context()))
        self.assertEqual(result.metadata["replaced_consumer_input"].value, {"state": "stale", "group_id": STAGED_GROUP, "retired": True})
        second = self._model()
        self.assertEqual(second["generated_at"], later)
        self.assertNotEqual(second["source_cohort"]["source_model_fingerprint"], first["source_cohort"]["source_model_fingerprint"])
        self.assertFalse((self.workspace / ".artifacts/procurement-release-input-receipt.json").exists())

    def test_a_run_without_a_fresh_spine_raises_before_any_staging(self) -> None:
        os.environ["CITYSCROLL_R2_PUBLISH_BUCKET"] = "fixture-bucket"
        os.environ["PRODUCER_FIXTURE_FAIL"] = "warehouse/scripts/checkbook_contracts.mjs"
        real_run_step = assets.run_step
        commands: list[list[str]] = []

        def recording(command, **kwargs):
            commands.append(list(command))
            return real_run_step(command, **kwargs)

        with mock.patch.object(assets, "run_step", recording):
            with self.assertRaisesRegex(RuntimeError, "procurement producer rebuild"):
                next(assets.cohort_procurement(build_asset_context()))
        self.assertEqual([_script(c) for c in commands], [REBUILD], "nothing was staged or promoted")
        receipt = json.loads((self.workspace / ".artifacts/procurement-producer-rebuild-receipt.json").read_text())
        self.assertEqual(receipt["status"], "failed")

    def test_checkbook_fenced_publisher_is_skipped_unconfigured_and_invoked_when_configured(self) -> None:
        result = next(assets.cohort_procurement(build_asset_context()))
        self.assertEqual(result.metadata["checkbook_delivery"].value, {})

        script = self.tmp / "checkbook-data" / "checkbook-publish.mjs"
        script.parent.mkdir(exist_ok=True)
        script.write_text("#!/usr/bin/env node\n", encoding="utf-8")
        snapshot = commit_snapshot(script)
        state_dir = self.tmp / "state"
        state_dir.mkdir()
        (state_dir / "ledger.sqlite").write_text("", encoding="utf-8")
        recorded: list[list[str]] = []
        real_run_step = assets.run_step

        def intercept(command, **kwargs):
            if len(command) >= 2 and Path(command[1]) == script:
                recorded.append(list(command))
                idx = command.index("--receipt-out") + 1
                Path(command[idx]).write_text(json.dumps({
                    "ok": True,
                    "group_id": "20261217T120000Z-fixture12345",
                    "generation": 1,
                    "epoch": 2,
                    "published_sha256": "b" * 64,
                    "rows": 12,
                    "vintage": RUN_AT,
                    "run_key": "manual-dagster-test001",
                    "admission": "manual",
                }), encoding="utf-8")
                return StepResult(command=list(command), returncode=0, duration_s=0.1, stdout_tail="", stderr_tail="")
            return real_run_step(command, **kwargs)

        later = "2026-12-15T05:15:00.000Z"
        with mock.patch.dict(
            os.environ,
            {
                "PRODUCER_FIXTURE_RUN_AT": later,
                "PRODUCER_FIXTURE_SERIAL": "3",
                "CITYSCROLL_CHECKBOOK_PUBLISHER_SCRIPT": str(script),
                "CITYSCROLL_DATA_STATE_DIR": str(state_dir),
                "CITYSCROLL_DATA_REVISION": snapshot,
            },
        ), mock.patch.object(assets, "run_step", intercept):
            ctx = build_asset_context(run_tags={"cityscroll/admission": "manual", "cityscroll/checkbook_run_key": "manual-dagster-test001"})
            configured = next(assets.cohort_procurement(ctx))

        self.assertEqual(len(recorded), 1)
        cmd = recorded[0]
        self.assertIn("--installed", cmd)
        self.assertIn("cityscroll-dagster", cmd)
        self.assertNotIn("--schedule", cmd)
        self.assertEqual(cmd[cmd.index("--revision") + 1], snapshot)
        self.assertIn(str((self.workspace / "site/data/analytics_payments.json").resolve()), cmd)
        self.assertEqual(configured.metadata["checkbook_delivery"].value["group_id"], "20261217T120000Z-fixture12345")
        self.assertEqual(configured.metadata["checkbook_delivery"].value["epoch"], 2)

    def test_checkbook_scheduled_run_passes_schedule_name(self) -> None:
        script = self.tmp / "checkbook-data" / "checkbook-publish.mjs"
        script.parent.mkdir(exist_ok=True)
        script.write_text("#!/usr/bin/env node\n", encoding="utf-8")
        snapshot = commit_snapshot(script)
        state_dir = self.tmp / "state"
        state_dir.mkdir(exist_ok=True)
        (state_dir / "ledger.sqlite").write_text("", encoding="utf-8")
        recorded: list[list[str]] = []
        real_run_step = assets.run_step

        def intercept(command, **kwargs):
            if len(command) >= 2 and Path(command[1]) == script:
                recorded.append(list(command))
                idx = command.index("--receipt-out") + 1
                Path(command[idx]).write_text(json.dumps({
                    "ok": True,
                    "group_id": "20261222T231500Z-fixture12345",
                    "generation": 2,
                    "epoch": 3,
                    "published_sha256": "c" * 64,
                    "rows": 12,
                    "vintage": RUN_AT,
                    "run_key": "sched-dagster-test001",
                    "admission": "scheduled",
                }), encoding="utf-8")
                return StepResult(command=list(command), returncode=0, duration_s=0.1, stdout_tail="", stderr_tail="")
            return real_run_step(command, **kwargs)

        with mock.patch.dict(
            os.environ,
            {
                "PRODUCER_FIXTURE_RUN_AT": "2026-12-22T23:15:00.000Z",
                "PRODUCER_FIXTURE_SERIAL": "4",
                "CITYSCROLL_CHECKBOOK_PUBLISHER_SCRIPT": str(script),
                "CITYSCROLL_DATA_STATE_DIR": str(state_dir),
                "CITYSCROLL_DATA_REVISION": snapshot,
            },
        ), mock.patch.object(assets, "run_step", intercept):
            ctx = build_asset_context(run_tags={"dagster/schedule_name": "procurement_6h_schedule"})
            assets._maybe_publish_checkbook_head(ctx, self.workspace, dict(os.environ), "node")

        self.assertEqual(len(recorded), 1)
        cmd = recorded[0]
        self.assertEqual(cmd[cmd.index("--admission") + 1], "scheduled")
        self.assertEqual(cmd[cmd.index("--schedule") + 1], "procurement_6h_schedule")

    def _run_with_checkbook_exit(self, stdout: str) -> BaseException:
        script = self.tmp / "checkbook-data" / "checkbook-publish.mjs"
        script.parent.mkdir(exist_ok=True)
        script.write_text("#!/usr/bin/env node\n", encoding="utf-8")
        snapshot = commit_snapshot(script)
        state_dir = self.tmp / "state"
        state_dir.mkdir(exist_ok=True)
        (state_dir / "ledger.sqlite").write_text("", encoding="utf-8")
        real_run_step = assets.run_step

        def intercept(command, **kwargs):
            if len(command) >= 2 and Path(command[1]) == script:
                self.assertIs(kwargs.get("check"), False)
                return StepResult(command=list(command), returncode=1, duration_s=0.4, stdout_tail=stdout, stderr_tail="")
            return real_run_step(command, **kwargs)

        with mock.patch.dict(
            os.environ,
            {
                "PRODUCER_FIXTURE_RUN_AT": "2026-12-15T05:15:00.000Z",
                "PRODUCER_FIXTURE_SERIAL": "4",
                "CITYSCROLL_CHECKBOOK_PUBLISHER_SCRIPT": str(script),
                "CITYSCROLL_DATA_STATE_DIR": str(state_dir),
                "CITYSCROLL_DATA_REVISION": snapshot,
            },
        ), mock.patch.object(assets, "run_step", intercept):
            with self.assertRaises(BaseException) as raised:
                next(assets.cohort_procurement(build_asset_context(run_tags={"cityscroll/admission": "scheduled"})))
        return raised.exception

    def test_checkbook_refusal_fails_the_step_without_retries(self) -> None:
        refused = json.dumps({"schema": "cityscroll.checkbook_installed_publisher.v1", "ok": False, "status": "refused", "code": "stale"})
        error = self._run_with_checkbook_exit(refused)
        self.assertIsInstance(error, Failure)
        self.assertFalse(error.allow_retries)
        self.assertIn("stale", str(error.description))

    def test_checkbook_crash_keeps_the_ordinary_retry_behaviour(self) -> None:
        error = self._run_with_checkbook_exit("Segmentation fault")
        self.assertIsInstance(error, RuntimeError)
        self.assertNotIsInstance(error, Failure)


if __name__ == "__main__":
    unittest.main()
