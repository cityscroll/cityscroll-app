"""Verify cohort_contracts_awards skips duplicate Checkbook scraping when cohort_procurement runs."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from dagster import AssetKey, build_asset_context

from cityscroll_dagster import assets
from cityscroll_dagster.definitions import defs


class _StubLog:
    def __init__(self) -> None:
        self.messages: list[str] = []

    def info(self, message: str) -> None:
        self.messages.append(message)


class CohortContractsAwardsDedupTest(unittest.TestCase):
    def _run_with_mock_run(
        self, job_name: str, asset_selection: set[AssetKey] | None, env: dict[str, str] | None = None,
    ) -> tuple[list[list[str]], list[str]]:
        captured: list[list[str]] = []
        fake_log = _StubLog()

        def fake_run_cohort(_context, _workspace, _env, commands, **_kwargs):
            captured.extend(commands)
            return {"succeeded": commands, "failed": [], "duration_s": 0.1}

        context = SimpleNamespace(
            run=SimpleNamespace(job_name=job_name, asset_selection=asset_selection),
            log=fake_log,
        )
        fn = assets.cohort_contracts_awards.op.compute_fn.decorated_fn
        with (
            patch.object(assets, "build_refresh_env", return_value=env or {}),
            patch.object(assets, "resolve_staging_workspace", return_value=Path("/tmp")),
            patch.object(assets, "_run_cohort_builders", side_effect=fake_run_cohort),
        ):
            fn(context)
        return captured, fake_log.messages

    def test_skips_checkbook_in_full_civic_refresh_job(self) -> None:
        commands, messages = self._run_with_mock_run("full_civic_refresh_job", None)
        self.assertEqual(
            commands,
            [
                ["tools/build_first_payment_timing.mjs"],
            ],
        )
        self.assertTrue(any("Skipping redundant checkbook_contracts.mjs" in msg for msg in messages))

    def test_agency_obligations_are_rebuilt_only_from_a_retained_extraction(self) -> None:
        command = ["tools/build_agency_obligations.mjs"]
        commands, messages = self._run_with_mock_run("full_civic_refresh_job", None)
        self.assertNotIn(command, commands)
        self.assertTrue(any("no law extraction at" in message for message in messages))
        with tempfile.NamedTemporaryFile() as extraction:
            commands, _ = self._run_with_mock_run(
                "full_civic_refresh_job", None, {"CROL_MANDATES_OUR_JSON": extraction.name})
        self.assertIn(command, commands)

    def test_payment_timing_is_built_after_the_payments_it_reads_are_fetched(self) -> None:
        # The payment file is ignored by Git and its receipt is committed, so the
        # sync at the start of a run leaves the newest file beside an old receipt.
        parents = defs.resolve_asset_graph().get(AssetKey("cohort_contracts_awards")).parent_keys
        self.assertIn(AssetKey("cohort_procurement"), parents)
        commands, _ = self._run_with_mock_run("civic_meetings_refresh_job", None)
        self.assertNotIn(["tools/build_first_payment_timing.mjs"], commands)

    def test_runs_checkbook_in_civic_meetings_refresh_job(self) -> None:
        commands, _ = self._run_with_mock_run("civic_meetings_refresh_job", None)
        self.assertEqual(
            commands,
            [
                ["warehouse/scripts/checkbook_contracts.mjs", "--refresh", "--publish"],
            ],
        )

    def test_runs_checkbook_when_standalone_selection_excludes_procurement(self) -> None:
        commands, _ = self._run_with_mock_run(
            "full_civic_refresh_job",
            {AssetKey("cohort_contracts_awards")},
        )
        self.assertEqual(
            commands[0],
            ["warehouse/scripts/checkbook_contracts.mjs", "--refresh", "--publish"],
        )

    def test_skips_checkbook_when_selection_includes_procurement(self) -> None:
        commands, _ = self._run_with_mock_run(
            "custom_job",
            {AssetKey("cohort_contracts_awards"), AssetKey("cohort_procurement")},
        )
        self.assertEqual(
            commands,
            [
                ["tools/build_first_payment_timing.mjs"],
            ],
        )

    def test_build_asset_context_defaults_to_running_checkbook(self) -> None:
        captured: list[list[str]] = []

        def fake_run_cohort(_context, _workspace, _env, commands, **_kwargs):
            captured.extend(commands)
            return {"succeeded": commands, "failed": [], "duration_s": 0.1}

        context = build_asset_context()
        with (
            patch.object(assets, "build_refresh_env", return_value={}),
            patch.object(assets, "resolve_staging_workspace", return_value=Path("/tmp")),
            patch.object(assets, "_run_cohort_builders", side_effect=fake_run_cohort),
        ):
            assets.cohort_contracts_awards(context)
        self.assertEqual(
            captured[0],
            ["warehouse/scripts/checkbook_contracts.mjs", "--refresh", "--publish"],
        )


if __name__ == "__main__":
    unittest.main()
