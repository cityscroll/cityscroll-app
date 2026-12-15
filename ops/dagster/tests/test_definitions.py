"""Validation tests for the CityScroll Dagster asset graph, schedules, and sensors."""
from __future__ import annotations

import unittest

from cityscroll_dagster.definitions import (
    ALL_ASSETS,
    defs,
    full_civic_12h_schedule,
    procurement_6h_schedule,
)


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
            self.assertGreaterEqual(op_def.retry_policy.max_retries, 2)

    def test_schedules_and_checks_registered(self) -> None:
        self.assertEqual(procurement_6h_schedule.cron_schedule, "15 */6 * * *")
        self.assertEqual(full_civic_12h_schedule.cron_schedule, "30 6,18 * * *")
        asset_graph = defs.resolve_asset_graph()
        check_names = {k.name for k in asset_graph.asset_check_keys}
        self.assertEqual(check_names, {"check_procurement_freshness_slo", "doe_census_acceptance"})


if __name__ == "__main__":
    unittest.main()
