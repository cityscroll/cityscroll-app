"""Validation tests for the CityScroll Dagster asset graph, schedules, and sensors."""
from __future__ import annotations

import unittest
from datetime import datetime, timedelta

from dagster import DefaultScheduleStatus, build_schedule_context
from dagster._utils.schedules import cron_string_iterator

from cityscroll_dagster.assets import (
    OPTIONAL_REFRESH_BUDGET_S,
    OPTIONAL_REFRESH_CUTOFF_TAG,
    PROCUREMENT_START_MARGIN_S,
    WAREHOUSE_DATA_PR_DATE_TAG,
)

from cityscroll_dagster.definitions import (
    bid_openings_capture_job,
    ALL_ASSETS,
    CODE_REVISION_TAG,
    SINGLE_WRITER_RUN_TAGS,
    catalog_publish_refresh_job,
    civic_meetings_refresh_job,
    defs,
    full_civic_12h_schedule,
    full_civic_refresh_job,
    land_entity_geo_refresh_job,
    procurement_6h_schedule,
    procurement_fast_refresh_job,
    warehouse_data_pr_daily_schedule,
    warehouse_data_pr_job,
)

# The nightly Git delivery, in the order it runs.
DELIVERY_STAGES = ("warehouse_data_pr_acquire", "warehouse_data_pr_verify", "warehouse_data_pr")


class CityScrollDagsterDefinitionsTest(unittest.TestCase):
    def test_definitions_load_cleanly(self) -> None:
        asset_graph = defs.resolve_asset_graph()
        keys = {k.to_user_string() for k in asset_graph.materializable_asset_keys}
        expected = {
            "r2_pinned_inputs",
            "warehouse_priority_acquire",
            "cohort_procurement",
            "cohort_contracts_awards",
            "cohort_meetings",
            "cohort_land_use",
            "cohort_entity_geo_lookup",
            "r2_full_catalog_publish",
            "r2_city_record_editions_publish",
            "r2_bid_openings_publish",
            "r2_gap_refresh",
            "r2_parcel_spines",
            "warehouse_data_pr_acquire",
            "warehouse_data_pr_verify",
            "warehouse_data_pr",
            "cohort_meetings_publish",
            "cohort_entity_geo_publish",
            "cohort_civic_publish",
            "cohort_land_use_publish",
            "cohort_procurement_catalog_publish",
        }
        self.assertEqual(keys, expected)

    def test_procurement_is_isolated_from_meetings(self) -> None:
        asset_graph = defs.resolve_asset_graph()
        proc_key = next(k for k in asset_graph.materializable_asset_keys if k.to_user_string() == "cohort_procurement")
        parents = {k.to_user_string() for k in asset_graph.get(proc_key).parent_keys}
        self.assertIn("warehouse_priority_acquire", parents)
        self.assertNotIn("cohort_meetings", parents)
        self.assertNotIn("cohort_land_use", parents)

    def test_all_assets_have_retry_policy(self) -> None:
        for asset_def in ALL_ASSETS:
            op_def = asset_def.op
            self.assertIsNotNone(op_def.retry_policy, f"{asset_def.key} missing retry policy")
            if asset_def.key.to_user_string() in DELIVERY_STAGES:
                self.assertEqual(op_def.retry_policy.max_retries, 0)
            elif asset_def.key.to_user_string() == "r2_gap_refresh":
                # One: it resumes, and the catch-up sensor owns later attempts.
                self.assertEqual(op_def.retry_policy.max_retries, 1)
            else:
                self.assertGreaterEqual(op_def.retry_policy.max_retries, 2)

    def test_optional_refreshes_follow_publication_and_fit_declared_schedule_window(self) -> None:
        full = defs.resolve_job_def(full_civic_refresh_job.name)
        fast = defs.resolve_job_def(procurement_fast_refresh_job.name)
        pr_job = defs.resolve_job_def(warehouse_data_pr_job.name)
        self.assertTrue(full.graph.has_node_named("r2_gap_refresh"))
        self.assertFalse(fast.graph.has_node_named("r2_gap_refresh"))
        for stage in DELIVERY_STAGES:
            self.assertFalse(full.graph.has_node_named(stage))
            self.assertFalse(fast.graph.has_node_named(stage))
            self.assertTrue(pr_job.graph.has_node_named(stage))
        graph = defs.resolve_asset_graph()
        optional = next(k for k in graph.materializable_asset_keys if k.to_user_string() == "r2_gap_refresh")
        self.assertEqual({k.to_user_string() for k in graph.get(optional).parent_keys}, {"r2_full_catalog_publish"})
        # The stages form one chain that nothing else feeds or follows.
        keys = {k.to_user_string(): k for k in graph.materializable_asset_keys}
        parents = [{k.to_user_string() for k in graph.get(keys[stage]).parent_keys} for stage in DELIVERY_STAGES]
        children = [{k.to_user_string() for k in graph.get(keys[stage]).child_keys} for stage in DELIVERY_STAGES]
        self.assertEqual(parents, [set(), {DELIVERY_STAGES[0]}, {DELIVERY_STAGES[1]}])
        self.assertEqual(children, [{DELIVERY_STAGES[1]}, {DELIVERY_STAGES[2]}, set()])
        self.assertGreaterEqual(PROCUREMENT_START_MARGIN_S, 15 * 60)

        # Tick direction and timezone match Dagster's scheduler, including
        # the spring and fall clock changes. full_civic_12h_schedule carries
        # the cutoff and the code revision; warehouse_data_pr_daily_schedule
        # carries the cutoff and its date.
        year = datetime.fromisoformat("2026-01-01T00:00:00+00:00")
        full_ticks = cron_string_iterator(
            year.timestamp(), full_civic_12h_schedule.cron_schedule, full_civic_12h_schedule.execution_timezone,
        )
        for tick in full_ticks:
            if tick.timestamp() >= (year + timedelta(days=366)).timestamp():
                break
            fast_tick = next(cron_string_iterator(
                tick.timestamp(), procurement_6h_schedule.cron_schedule, procurement_6h_schedule.execution_timezone,
            ))
            cutoff = fast_tick.timestamp() - PROCUREMENT_START_MARGIN_S
            self.assertLessEqual(tick.timestamp() + OPTIONAL_REFRESH_BUDGET_S, cutoff)
            evaluation = full_civic_12h_schedule.evaluate_tick(build_schedule_context(
                scheduled_execution_time=tick,
            ))
            self.assertEqual(float(evaluation.run_requests[0].tags[OPTIONAL_REFRESH_CUTOFF_TAG]), cutoff)
            self.assertIn(CODE_REVISION_TAG, evaluation.run_requests[0].tags)
            self.assertNotIn(WAREHOUSE_DATA_PR_DATE_TAG, evaluation.run_requests[0].tags)

        self.assertEqual(warehouse_data_pr_daily_schedule.default_status, DefaultScheduleStatus.RUNNING)
        pr_ticks = cron_string_iterator(
            year.timestamp(),
            warehouse_data_pr_daily_schedule.cron_schedule,
            warehouse_data_pr_daily_schedule.execution_timezone,
        )
        dates = []
        for tick in pr_ticks:
            if tick.timestamp() >= (year + timedelta(days=366)).timestamp():
                break
            fast_tick = next(cron_string_iterator(
                tick.timestamp(), procurement_6h_schedule.cron_schedule, procurement_6h_schedule.execution_timezone,
            ))
            cutoff = fast_tick.timestamp() - PROCUREMENT_START_MARGIN_S
            self.assertLessEqual(tick.timestamp() + OPTIONAL_REFRESH_BUDGET_S, cutoff)
            evaluation = warehouse_data_pr_daily_schedule.evaluate_tick(build_schedule_context(
                scheduled_execution_time=tick,
            ))
            tags = evaluation.run_requests[0].tags
            self.assertEqual(float(tags[OPTIONAL_REFRESH_CUTOFF_TAG]), cutoff)
            date_tag = tags.get(WAREHOUSE_DATA_PR_DATE_TAG)
            self.assertEqual(date_tag, tick.strftime("%Y%m%d"))
            self.assertNotIn(CODE_REVISION_TAG, tags)
            dates.append(date_tag)
        self.assertEqual(len(dates), 366)
        self.assertEqual(len(dates), len(set(dates)))

    def test_subgroup_jobs_cover_isolated_domains_with_single_writer(self) -> None:
        asset_graph = defs.resolve_asset_graph()
        expected_non_pr = {
            k.to_user_string()
            for k in asset_graph.materializable_asset_keys
            # Each of these two has its own job and clock, outside the subgroups.
            if k.to_user_string() not in {*DELIVERY_STAGES, "r2_bid_openings_publish"}
        }
        subgroups = (
            procurement_fast_refresh_job,
            civic_meetings_refresh_job,
            land_entity_geo_refresh_job,
            catalog_publish_refresh_job,
        )
        covered: set[str] = set()
        for job in (*subgroups, warehouse_data_pr_job, bid_openings_capture_job):
            resolved = defs.resolve_job_def(job.name)
            for key, value in SINGLE_WRITER_RUN_TAGS.items():
                self.assertEqual(resolved.tags.get(key), value)
            if job in subgroups:
                for stage in DELIVERY_STAGES:
                    self.assertFalse(resolved.graph.has_node_named(stage))
                self.assertFalse(resolved.graph.has_node_named("r2_bid_openings_publish"))
                covered.update(
                    key for key in expected_non_pr if resolved.graph.has_node_named(key)
                )
        self.assertEqual(covered, expected_non_pr)

    def test_schedules_and_checks_registered(self) -> None:
        self.assertEqual(procurement_6h_schedule.cron_schedule, "15 */6 * * *")
        self.assertEqual(full_civic_12h_schedule.cron_schedule, "30 6,18 * * *")
        self.assertEqual(warehouse_data_pr_daily_schedule.cron_schedule, "15 19 * * *")
        asset_graph = defs.resolve_asset_graph()
        check_names = {k.name for k in asset_graph.asset_check_keys}
        self.assertEqual(check_names, {"check_procurement_freshness_slo", "doe_census_acceptance"})


if __name__ == "__main__":
    unittest.main()
