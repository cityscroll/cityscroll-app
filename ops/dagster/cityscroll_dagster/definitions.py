"""Dagster Definitions: assets, jobs, schedules, and alert-routed failure sensors."""
import os
import shutil
import subprocess
from pathlib import Path
from typing import Optional
from zoneinfo import ZoneInfo

from dagster import (
    AssetSelection,
    Definitions,
    RunFailureSensorContext,
    ScheduleDefinition,
    define_asset_job,
    run_failure_sensor,
)
from dagster._utils.schedules import cron_string_iterator

from cityscroll_dagster.assets import (
    COHORT_PUBLISH_ASSETS,
    OPTIONAL_REFRESH_CUTOFF_TAG,
    PROCUREMENT_START_MARGIN_S,
    WAREHOUSE_DATA_PR_DATE_TAG,
    check_procurement_freshness_slo,
    cohort_contracts_awards,
    cohort_entity_geo_lookup,
    cohort_land_use,
    cohort_meetings,
    cohort_procurement,
    r2_full_catalog_publish,
    r2_gap_refresh,
    r2_parcel_spines,
    r2_pinned_inputs,
    warehouse_data_pr,
    warehouse_priority_acquire,
)

ALL_ASSETS = [
    r2_pinned_inputs,
    warehouse_priority_acquire,
    cohort_procurement,
    cohort_contracts_awards,
    cohort_meetings,
    cohort_land_use,
    cohort_entity_geo_lookup,
    r2_full_catalog_publish,
    r2_gap_refresh,
    r2_parcel_spines,
    warehouse_data_pr,
    # Leaf steps, so a refused cohort publication never stops the catalog,
    # parcel or optional refresh publications.
    *COHORT_PUBLISH_ASSETS,
]

# Every asset works in the one staging worktree and writes the one retained
# warehouse catalog, and the procurement producer refreshes Checkbook itself.
# Runs are therefore serialized through the instance's `duckdb_write` limit, and
# the steps of a run execute one at a time, so no two writers ever share the
# tree, the catalog, or the spine the procurement model seals.
SINGLE_WRITER_RUN_TAGS = {"cityscroll/resource_class": "duckdb_write"}
SINGLE_WRITER_EXECUTION = {"execution": {"config": {"multiprocess": {"max_concurrent": 1}}}}

# Fast 6-hour procurement refresh: hydrates inputs, runs bounded warehouse acquire,
# rebuilds the sealed procurement model + money-award-links from fresh inputs as the
# producer, and promotes R2 independently of other cohorts.
procurement_fast_refresh_job = define_asset_job(
    name="procurement_fast_refresh_job",
    selection=AssetSelection.assets(
        r2_pinned_inputs,
        warehouse_priority_acquire,
        cohort_procurement,
    ),
    description="High-cadence isolated procurement refresh + R2 release-group promotion (6h cadence).",
    tags=SINGLE_WRITER_RUN_TAGS,
    config=SINGLE_WRITER_EXECUTION,
)

# Full 12-hour civic catalog refresh across all isolated cohorts.
full_civic_refresh_job = define_asset_job(
    name="full_civic_refresh_job",
    selection=AssetSelection.all(),
    description="Full civic cohort refresh with per-cohort isolation and R2 publication (12h cadence).",
    tags=SINGLE_WRITER_RUN_TAGS,
    config=SINGLE_WRITER_EXECUTION,
)

procurement_6h_schedule = ScheduleDefinition(
    name="procurement_6h_schedule",
    job=procurement_fast_refresh_job,
    cron_schedule="15 */6 * * *",
    execution_timezone="America/New_York",
    description="Refresh procurement & money-award-links every 6 hours (4 recovery windows inside the 36h SLO).",
)


def _optional_refresh_tags(context) -> dict[str, str]:
    scheduled = context.scheduled_execution_time.astimezone(ZoneInfo(procurement_6h_schedule.execution_timezone))
    tick = scheduled.timestamp()
    next_procurement = next(cron_string_iterator(
        tick + 1, procurement_6h_schedule.cron_schedule, procurement_6h_schedule.execution_timezone,
    ))
    tags = {OPTIONAL_REFRESH_CUTOFF_TAG: str(next_procurement.timestamp() - PROCUREMENT_START_MARGIN_S)}
    if scheduled.hour == 18:
        tags[WAREHOUSE_DATA_PR_DATE_TAG] = scheduled.strftime("%Y%m%d")
    return tags


full_civic_12h_schedule = ScheduleDefinition(
    name="full_civic_12h_schedule",
    job=full_civic_refresh_job,
    cron_schedule="30 6,18 * * *",
    execution_timezone="America/New_York",
    tags_fn=_optional_refresh_tags,
    description="Refresh all CityScroll civic cohorts twice daily with isolated per-cohort asset retries.",
)


def _find_failure_notifier() -> str | None:
    configured = os.environ.get("CITYSCROLL_FAILURE_NOTIFY_BIN", "").strip()
    if configured and Path(configured).is_file():
        return configured
    return shutil.which("estate-notify")


@run_failure_sensor(
    name="notify_on_run_failure",
    description="Route Dagster run failures through the configured operator notification hook (respecting quiet hours and dedup).",
)
def notify_on_run_failure(context: RunFailureSensorContext) -> None:
    job_name = context.dagster_run.job_name
    run_id = context.dagster_run.run_id
    err = ""
    if context.failure_event and context.failure_event.message:
        err = context.failure_event.message.splitlines()[0][:240]
    message = f"CityScroll Dagster job '{job_name}' failed (run {run_id[:8]}): {err or 'inspect Dagster UI'}"
    notify_bin = _find_failure_notifier()
    if not notify_bin:
        context.log.warning(f"No failure notifier configured; logged only: {message}")
        return
    try:
        subprocess.run(
            [
                notify_bin,
                "--severity",
                "P2",
                "--source",
                "cityscroll-dagster",
                "--dedup-key",
                f"dagster:{job_name}",
                "--action-url",
                os.environ.get("CITYSCROLL_DAGSTER_UI_URL", "http://127.0.0.1:3170") + f"/runs/{run_id}",
                message,
            ],
            check=False,
            timeout=15,
        )
    except Exception as exc:  # fail-open sensor
        context.log.warning(f"failure notifier invocation error: {exc}")


defs = Definitions(
    assets=ALL_ASSETS,
    asset_checks=[check_procurement_freshness_slo],
    jobs=[procurement_fast_refresh_job, full_civic_refresh_job],
    schedules=[procurement_6h_schedule, full_civic_12h_schedule],
    sensors=[notify_on_run_failure],
)
