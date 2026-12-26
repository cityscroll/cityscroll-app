"""Dagster Definitions: assets, jobs, schedules, and alert-routed failure sensors."""
import os
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any, Optional
from zoneinfo import ZoneInfo

from dagster import (
    AssetSelection,
    DagsterEventType,
    DagsterInstance,
    DagsterRunStatus,
    DefaultScheduleStatus,
    DefaultSensorStatus,
    Definitions,
    RunFailureSensorContext,
    RunRecord,
    RunRequest,
    RunsFilter,
    ScheduleDefinition,
    SensorEvaluationContext,
    SkipReason,
    define_asset_job,
    run_failure_sensor,
    sensor,
    RunStatusSensorContext,
    run_status_sensor,
)
from dagster._core.execution.stats import StepEventStatus
from dagster._core.storage.dagster_run import NOT_FINISHED_STATUSES
from dagster._utils.schedules import cron_string_iterator, reverse_cron_string_iterator

from cityscroll_dagster.assets import (
    CATCH_UP_FOR_TAG,
    CATCH_UP_SCHEDULE_TAG,
    COHORT_PUBLISH_ASSETS,
    FENCED_PUBLICATION_METADATA,
    OPTIONAL_REFRESH_CUTOFF_TAG,
    PROCUREMENT_START_MARGIN_S,
    REFUSAL_CODE_METADATA,
    WAREHOUSE_DATA_PR_DATE_TAG,
    check_procurement_freshness_slo,
    cohort_civic_publish,
    cohort_contracts_awards,
    cohort_entity_geo_lookup,
    cohort_entity_geo_publish,
    cohort_land_use,
    cohort_land_use_publish,
    cohort_meetings,
    cohort_meetings_publish,
    cohort_procurement,
    cohort_procurement_catalog_publish,
    r2_bid_openings_publish,
    r2_city_record_editions_publish,
    r2_full_catalog_publish,
    r2_gap_refresh,
    r2_parcel_spines,
    r2_pinned_inputs,
    warehouse_data_pr,
    warehouse_data_pr_acquire,
    warehouse_data_pr_verify,
    warehouse_priority_acquire,
)
from cityscroll_dagster.failure_records import build_failure_record, failed_builders, write_failure_record
from cityscroll_dagster.failure_records import summary as failure_summary
from cityscroll_dagster.runner import current_code_revision

ALL_ASSETS = [
    r2_pinned_inputs,
    warehouse_priority_acquire,
    cohort_procurement,
    cohort_contracts_awards,
    cohort_meetings,
    cohort_land_use,
    cohort_entity_geo_lookup,
    r2_full_catalog_publish,
    r2_city_record_editions_publish,
    r2_gap_refresh,
    r2_parcel_spines,
    warehouse_data_pr_acquire,
    warehouse_data_pr_verify,
    warehouse_data_pr,
    r2_bid_openings_publish,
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
        # A catalog refusal fails this leaf only. Nothing after cohort_procurement waits on it.
        cohort_procurement_catalog_publish,
    ),
    description="High-cadence isolated procurement refresh + R2 release-group promotion (6h cadence).",
    tags=SINGLE_WRITER_RUN_TAGS,
    config=SINGLE_WRITER_EXECUTION,
)

# The nightly Git delivery, in the order it runs.
WAREHOUSE_DATA_PR_ASSETS = [warehouse_data_pr_acquire, warehouse_data_pr_verify, warehouse_data_pr]

# Full 12-hour civic catalog refresh across all isolated cohorts (excluding the
# optional nightly Git-PR tail, which runs in warehouse_data_pr_job, and the
# bid openings capture, which has its own clock so that an outage at DCAS never
# fails or repeats a civic refresh).
full_civic_refresh_job = define_asset_job(
    name="full_civic_refresh_job",
    selection=AssetSelection.all() - AssetSelection.assets(*WAREHOUSE_DATA_PR_ASSETS, r2_bid_openings_publish),
    description="Full civic cohort refresh with per-cohort isolation and R2 publication (12h cadence, excludes the warehouse_data_pr stages and r2_bid_openings_publish).",
    tags=SINGLE_WRITER_RUN_TAGS,
    config=SINGLE_WRITER_EXECUTION,
)

# Isolated domain subgroup jobs so a single upstream failure can be re-run
# without re-running healthy cohorts or the full civic graph.
civic_meetings_refresh_job = define_asset_job(
    name="civic_meetings_refresh_job",
    selection=AssetSelection.assets(
        r2_pinned_inputs,
        warehouse_priority_acquire,
        cohort_contracts_awards,
        cohort_meetings,
        cohort_meetings_publish,
    ),
    description="Isolated civic contracts/awards and community-board meetings refresh.",
    tags=SINGLE_WRITER_RUN_TAGS,
    config=SINGLE_WRITER_EXECUTION,
)

land_entity_geo_refresh_job = define_asset_job(
    name="land_entity_geo_refresh_job",
    selection=AssetSelection.assets(
        r2_pinned_inputs,
        warehouse_priority_acquire,
        cohort_land_use,
        cohort_entity_geo_lookup,
        cohort_entity_geo_publish,
    ),
    description="Isolated land-use and entity-geo lookup refresh.",
    tags=SINGLE_WRITER_RUN_TAGS,
    config=SINGLE_WRITER_EXECUTION,
)

CATALOG_PUBLISH_ASSETS = [
    r2_full_catalog_publish,
    r2_city_record_editions_publish,
    r2_parcel_spines,
    r2_gap_refresh,
    cohort_civic_publish,
    cohort_land_use_publish,
]

catalog_publish_refresh_job = define_asset_job(
    name="catalog_publish_refresh_job",
    selection=AssetSelection.assets(*CATALOG_PUBLISH_ASSETS),
    description="Isolated R2 full-catalog publish, parcel spines, gap refresh, and civic/land-use cohort publish.",
    tags=SINGLE_WRITER_RUN_TAGS,
    config=SINGLE_WRITER_EXECUTION,
)

# One request to DCAS on most days. It shares the staging worktree and the
# channel manifest with the other writers, so it waits its turn behind them.
bid_openings_capture_job = define_asset_job(
    name="bid_openings_capture_job",
    selection=AssetSelection.assets(r2_bid_openings_publish),
    description="Standalone capture and publication of DCAS bid tabulations, decoupled from full_civic_refresh_job.",
    tags=SINGLE_WRITER_RUN_TAGS,
    config=SINGLE_WRITER_EXECUTION,
)

warehouse_data_pr_job = define_asset_job(
    name="warehouse_data_pr_job",
    selection=AssetSelection.assets(*WAREHOUSE_DATA_PR_ASSETS),
    description=(
        "Standalone nightly Git-PR delivery, decoupled from full_civic_refresh_job. It runs in three stages "
        "(acquire, verify, deliver), and a run can be launched on a subset of them."
    ),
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


# What a full refresh ran with, so the catch-up sensor can tell a repaired host
# from an unchanged one.
CODE_REVISION_TAG = "cityscroll/code_revision"


def _next_tick(schedule: ScheduleDefinition, after: float) -> float:
    ticks = cron_string_iterator(after + 1, schedule.cron_schedule, schedule.execution_timezone)
    return next(ticks).timestamp()


def _optional_refresh_cutoff(after: float) -> float:
    return _next_tick(procurement_6h_schedule, after) - PROCUREMENT_START_MARGIN_S


def _optional_refresh_cutoff_tags(context) -> dict[str, str]:
    return {OPTIONAL_REFRESH_CUTOFF_TAG: str(_optional_refresh_cutoff(context.scheduled_execution_time.timestamp()))}


def _full_refresh_tags(context) -> dict[str, str]:
    return {**_optional_refresh_cutoff_tags(context), CODE_REVISION_TAG: current_code_revision()}


def _warehouse_data_pr_tags(context) -> dict[str, str]:
    scheduled = context.scheduled_execution_time.astimezone(ZoneInfo(procurement_6h_schedule.execution_timezone))
    tags = _optional_refresh_cutoff_tags(context)
    tags[WAREHOUSE_DATA_PR_DATE_TAG] = scheduled.strftime("%Y%m%d")
    return tags


full_civic_12h_schedule = ScheduleDefinition(
    name="full_civic_12h_schedule",
    job=full_civic_refresh_job,
    cron_schedule="30 6,18 * * *",
    execution_timezone="America/New_York",
    tags_fn=_full_refresh_tags,
    description="Refresh all CityScroll civic cohorts twice daily with isolated per-cohort asset retries.",
)

warehouse_data_pr_daily_schedule = ScheduleDefinition(
    name="warehouse_data_pr_daily_schedule",
    job=warehouse_data_pr_job,
    cron_schedule="15 19 * * *",
    execution_timezone="America/New_York",
    tags_fn=_warehouse_data_pr_tags,
    default_status=DefaultScheduleStatus.RUNNING,
    description="Deliver due Git-tracked warehouse outputs nightly, decoupled from full_civic_refresh_job.",
)


bid_openings_daily_schedule = ScheduleDefinition(
    name="bid_openings_daily_schedule",
    job=bid_openings_capture_job,
    cron_schedule="40 9,15 * * *",
    execution_timezone="America/New_York",
    default_status=DefaultScheduleStatus.RUNNING,
    description="Capture newly published DCAS bid tabulations mid-morning and mid-afternoon, New York time.",
)


# A full refresh that fails is caught up inside the same window instead of
# waiting twelve hours for the next tick.
CATCH_UP_SWITCH_ENV = "CITYSCROLL_CATCH_UP_SENSOR"
CATCH_UP_MAX_ATTEMPTS = 3
# Unchanged code is retried after this wait, for a failure that was not in the code.
CATCH_UP_RETRY_WAIT_S = 45 * 60
# Changed code is retried sooner, but the host syncs every merge, so a change
# alone must not spend the attempts in a burst.
CATCH_UP_CHANGED_CODE_WAIT_S = 10 * 60
# Least time each job needs before the procurement margin.
CATCH_UP_TIME_NEEDED_S = {
    catalog_publish_refresh_job.name: 30 * 60,
    full_civic_refresh_job.name: 90 * 60,
}
CATCH_UP_NEXT_FULL_TICK_S = 60 * 60
# A run starts after its tick. This only absorbs clock rounding.
FULL_TICK_TOLERANCE_S = 60
OPTIONAL_REFRESH_ONLY_STEPS = {r2_gap_refresh.key.to_user_string()}
COHORT_PUBLISH_STEPS = {asset.key.to_user_string() for asset in COHORT_PUBLISH_ASSETS}
# The publisher's ledger refuses a scheduled tick that starts after the group's
# recorded horizon. The same tick is refused again however often it is offered.
MISSED_TICK_REFUSAL = "missed_tick"


def _now() -> float:
    return time.time()


def _latest_slot_run(instance: DagsterInstance) -> RunRecord | None:
    filters = RunsFilter(tags={"dagster/schedule_name": full_civic_12h_schedule.name})
    return next(iter(instance.get_run_records(filters, limit=1)), None)


def _failed_step_keys(instance: DagsterInstance, run_id: str) -> set[str]:
    """Name the steps that failed, or none when the run's events cannot tell."""
    try:
        stats = instance.get_run_step_stats(run_id)
    except Exception:  # an unreadable event log only widens the catch-up to the full job
        return set()
    return {step.step_key for step in stats if step.status == StepEventStatus.FAILURE}


def _missed_tick_refusals(instance: DagsterInstance, run_id: str) -> list[str]:
    """Name the groups refused for a missed tick, when nothing else kept the run from finishing.

    Empty when any other step failed or did not finish, when a refusal gave
    another code, or when the run's events cannot tell.
    """
    refused: dict[str, str] = {}
    try:
        for entry in instance.all_logs(run_id, of_type=DagsterEventType.STEP_FAILURE):
            event = entry.dagster_event
            user_failure = event.step_failure_data.user_failure_data
            recorded = {key: item.value for key, item in (user_failure.metadata if user_failure else {}).items()}
            if event.step_key not in COHORT_PUBLISH_STEPS:
                return []
            if recorded.get(REFUSAL_CODE_METADATA) != MISSED_TICK_REFUSAL:
                return []
            refused[event.step_key] = str(recorded.get(FENCED_PUBLICATION_METADATA) or event.step_key)
        if not refused:
            return []
        # A step still marked as running was cut off, and is owed a repeat.
        steps = instance.get_run_step_stats(run_id)
        unfinished = {step.step_key for step in steps if step.status != StepEventStatus.SUCCESS}
    except Exception:  # an unreadable event log leaves the run to be repeated
        return []
    return sorted(refused.values()) if unfinished == set(refused) else []


def _missed_tick_block(instance: DagsterInstance, slot_run_id: str) -> str | None:
    """Say why a refresh refused only for a missed tick is not repeated, if it was."""
    groups = _missed_tick_refusals(instance, slot_run_id)
    if not groups:
        return None
    return (
        f"The failed full refresh {slot_run_id} is not repeated. Its only failures were fenced publications "
        f"refused with {MISSED_TICK_REFUSAL} ({', '.join(groups)}), and a repeat offers the same tick again."
    )


def _slot_run_block(slot: RunRecord | None, now: float) -> str | None:
    """Say why the latest scheduled full refresh needs no catch-up, if it does not."""
    if slot is None:
        return "There is no scheduled full refresh to catch up."
    run = slot.dagster_run
    if run.status != DagsterRunStatus.FAILURE:
        return f"The latest scheduled full refresh {run.run_id} is {run.status.value}, not a failure."
    latest_tick = next(reverse_cron_string_iterator(
        now, full_civic_12h_schedule.cron_schedule, full_civic_12h_schedule.execution_timezone,
    )).timestamp()
    # A run that failed before it started has only its creation time.
    started = slot.start_time or slot.create_timestamp.timestamp()
    if started < latest_tick - FULL_TICK_TOLERANCE_S:
        return f"The failed full refresh {run.run_id} is older than the latest full refresh tick."
    return None


def _attempts_block(slot_run_id: str, attempts: list[RunRecord]) -> str | None:
    """Say why the attempts made so far rule out another one, if they do."""
    by_status = {attempt.dagster_run.status: attempt.dagster_run.run_id for attempt in attempts}
    recovered_by = by_status.get(DagsterRunStatus.SUCCESS)
    if recovered_by:
        return f"Catch-up run {recovered_by} recovered the failed full refresh {slot_run_id}."
    unfinished = next((by_status[status] for status in NOT_FINISHED_STATUSES if status in by_status), None)
    if unfinished:
        return f"Catch-up run {unfinished} for the failed full refresh {slot_run_id} is in progress."
    if len(attempts) >= CATCH_UP_MAX_ATTEMPTS:
        return f"The failed full refresh {slot_run_id} already had {len(attempts)} catch-up runs."
    return None


def _writer_block(instance: DagsterInstance) -> str | None:
    filters = RunsFilter(tags=SINGLE_WRITER_RUN_TAGS, statuses=NOT_FINISHED_STATUSES)
    writers = instance.get_runs(filters, limit=1)
    return f"Another single-writer run {writers[0].run_id} is queued or in progress." if writers else None


def _trigger_block(last: RunRecord, revision: str, now: float) -> str | None:
    """Hold until the code changed since the last try, or the retry wait passed."""
    recorded = last.dagster_run.tags.get(CODE_REVISION_TAG)
    waited = now - (last.end_time or last.update_timestamp.timestamp())
    run_id = last.dagster_run.run_id
    if recorded and recorded != revision:
        if waited >= CATCH_UP_CHANGED_CODE_WAIT_S:
            return None
        return f"Run {run_id} ended less than {CATCH_UP_CHANGED_CODE_WAIT_S // 60} minutes ago."
    if waited >= CATCH_UP_RETRY_WAIT_S:
        return None
    why = "The code has not changed since" if recorded else "There is no code revision on"
    return f"{why} run {run_id}, which ended less than {CATCH_UP_RETRY_WAIT_S // 60} minutes ago."


def _time_block(job_name: str, cutoff: float, now: float) -> str | None:
    needed = CATCH_UP_TIME_NEEDED_S[job_name]
    if cutoff - now < needed:
        return f"{job_name} needs {needed // 60} minutes before the next procurement start margin."
    if _next_tick(full_civic_12h_schedule, now) - now < CATCH_UP_NEXT_FULL_TICK_S:
        return "The next full refresh starts too soon for a catch-up run."
    return None


def _catch_up_job_name(instance: DagsterInstance, slot_run_id: str) -> str:
    """Repeat only the publication tail when the optional refresh alone failed.

    Some cohort files are tracked in Git, and the staging checkout is reset to
    the default branch between runs. A cohort group may therefore be published
    only from a run that rebuilt its files, which is the full job. When any
    other step failed, a cohort group may still be owed, so the full job runs.
    """
    failed = _failed_step_keys(instance, slot_run_id)
    tail_only = bool(failed) and failed <= OPTIONAL_REFRESH_ONLY_STEPS
    return catalog_publish_refresh_job.name if tail_only else full_civic_refresh_job.name


def _catch_up_tags(job_name: str, slot_run_id: str, cutoff: float, revision: str) -> dict[str, str]:
    tags = {
        OPTIONAL_REFRESH_CUTOFF_TAG: str(cutoff),
        CATCH_UP_FOR_TAG: slot_run_id,
        CODE_REVISION_TAG: revision,
    }
    # Only the full job rebuilds the cohorts, so only it stands in for the
    # scheduled run at the cohort publishers.
    if job_name == full_civic_refresh_job.name:
        tags[CATCH_UP_SCHEDULE_TAG] = full_civic_12h_schedule.name
    return tags


@sensor(
    name="catch_up_after_failed_full_refresh",
    jobs=[catalog_publish_refresh_job, full_civic_refresh_job],
    minimum_interval_seconds=60,
    default_status=DefaultSensorStatus.RUNNING,
    description=(
        "Repeat a failed scheduled full refresh 10 minutes after a code change or 45 minutes after the last try, "
        "up to three times. A refresh whose only failures are fenced publications refused for a missed tick is not repeated."
    ),
)
def catch_up_after_failed_full_refresh(context: SensorEvaluationContext) -> RunRequest | SkipReason:
    # Every evaluation reads the run history afresh and keeps no cursor, so a
    # daemon restart or a missed evaluation cannot lose or repeat a catch-up.
    if os.environ.get(CATCH_UP_SWITCH_ENV, "").strip().lower() == "off":
        return SkipReason(f"{CATCH_UP_SWITCH_ENV} is off.")
    instance, now = context.instance, _now()
    slot = _latest_slot_run(instance)
    blocked = _slot_run_block(slot, now)
    if blocked:
        return SkipReason(blocked)

    slot_run_id = slot.dagster_run.run_id
    blocked = _missed_tick_block(instance, slot_run_id)
    if blocked:
        return SkipReason(blocked)
    attempts = list(instance.get_run_records(RunsFilter(tags={CATCH_UP_FOR_TAG: slot_run_id})))
    revision = current_code_revision()
    blocked = (
        _attempts_block(slot_run_id, attempts)
        or _writer_block(instance)
        or _trigger_block(attempts[0] if attempts else slot, revision, now)
    )
    if blocked:
        return SkipReason(blocked)

    job_name = _catch_up_job_name(instance, slot_run_id)
    cutoff = _optional_refresh_cutoff(now)
    blocked = _time_block(job_name, cutoff, now)
    if blocked:
        return SkipReason(blocked)
    return RunRequest(
        job_name=job_name,
        run_key=f"catch-up:{slot_run_id}:{len(attempts) + 1}",
        tags=_catch_up_tags(job_name, slot_run_id, cutoff, revision),
    )


def _find_failure_notifier() -> str | None:
    configured = os.environ.get("CITYSCROLL_FAILURE_NOTIFY_BIN", "").strip()
    if configured and Path(configured).is_file():
        return configured
    return shutil.which("estate-notify")


@run_failure_sensor(
    name="notify_on_run_failure",
    # The data plane's schedules live in a second code location that has no
    # sensor of its own. Without this their failures reached nobody.
    monitor_all_code_locations=True,
    description=(
        "Record what failed, when and why for every failed run in every code location, "
        "and send it through the configured operator notification hook."
    ),
)
def notify_on_run_failure(context: RunFailureSensorContext) -> None:
    job_name = context.dagster_run.job_name
    run_id = context.dagster_run.run_id
    failure = context.failure_event.message if context.failure_event else ""
    dedup = f"dagster:{job_name}"
    try:
        record = build_failure_record(context.instance, context.dagster_run, failure or "")
        message = f"CityScroll {failure_summary(record)} (run {run_id[:8]})"
        if record["failed"]:
            # Two different faults in one job are two alerts.
            dedup = f"{dedup}:{record['failed'][0]['step']}"
        context.log.info(f"Failure record: {write_failure_record(record)}")
    except Exception as exc:  # the alert must go out even when the record cannot
        context.log.warning(f"failure record error: {exc}")
        first = (failure or "inspect Dagster UI").splitlines()[0][:240]
        message = f"CityScroll Dagster job '{job_name}' failed (run {run_id[:8]}): {first}"
    _send_alert(context, message, dedup, run_id)


@run_status_sensor(
    run_status=DagsterRunStatus.SUCCESS,
    name="notify_on_failed_builder",
    default_status=DefaultSensorStatus.RUNNING,
    description=(
        "Record and send the builders that failed inside a run that finished. Their step goes on "
        "without them, so the run counts as a success and its last output keeps being served."
    ),
)
def notify_on_failed_builder(context: RunStatusSensorContext) -> None:
    run = context.dagster_run
    builders = failed_builders(context.instance, run.run_id)
    if not builders:
        return
    record = build_failure_record(context.instance, run)
    context.log.info(f"Failure record: {write_failure_record(record)}")
    scripts = ",".join(sorted({str(row["script"]).split()[0] for row in builders}))
    _send_alert(
        context, f"CityScroll {failure_summary(record)} (run {run.run_id[:8]})",
        f"dagster:{run.job_name}:builders:{scripts}", run.run_id,
    )


def _send_alert(context: Any, message: str, dedup: str, run_id: str) -> None:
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
                dedup,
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
    jobs=[
        procurement_fast_refresh_job,
        full_civic_refresh_job,
        civic_meetings_refresh_job,
        land_entity_geo_refresh_job,
        catalog_publish_refresh_job,
        warehouse_data_pr_job,
        bid_openings_capture_job,
    ],
    schedules=[
        procurement_6h_schedule,
        full_civic_12h_schedule,
        warehouse_data_pr_daily_schedule,
        bid_openings_daily_schedule,
    ],
    sensors=[notify_on_run_failure, notify_on_failed_builder, catch_up_after_failed_full_refresh],
)
