"""Software-Defined Assets and freshness checks for CityScroll civic data cohorts.

Each civic cohort materializes independently with bounded exponential backoff retries
and partial-publish isolation, replacing the monolithic 1x/day bash refresh script.
A failing community-board or optional Legistar scrape can never block the procurement
release group (`money-award-links` + `shared-procurement-read-model`) from refreshing
and promoting cleanly to Cloudflare R2.
"""
import datetime as _dt
import json
import math
import os
import shutil
import subprocess
import time
import urllib.request
from collections.abc import Callable, Iterator, Mapping
from pathlib import Path
from typing import Any, Optional

from dagster import (
    AssetCheckExecutionContext,
    AssetCheckResult,
    AssetCheckSeverity,
    AssetCheckSpec,
    AssetExecutionContext,
    AssetsDefinition,
    Backoff,
    Failure,
    Jitter,
    MaterializeResult,
    MetadataValue,
    RetryPolicy,
    asset,
    asset_check,
)

from cityscroll_dagster.runner import (
    assert_loaded_code_current,
    build_refresh_env,
    read_json_if_exists,
    resolve_base_repo,
    resolve_staging_workspace,
    run_step,
    StepResult,
    sync_staging_worktree,
)
from cityscroll_dagster.saved_steps import SavedSteps

COHORT_RETRY_POLICY = RetryPolicy(
    max_retries=3,
    delay=60,
    backoff=Backoff.EXPONENTIAL,
    jitter=Jitter.PLUS_MINUS,
)

PROCUREMENT_HEAD_URL = os.environ.get(
    "CITYSCROLL_PROCUREMENT_HEAD_URL",
    "https://api.cityscroll.org/data/releases/procurement/head.json",
)
PROCUREMENT_ORIGIN = os.environ.get(
    "CITYSCROLL_PROCUREMENT_ORIGIN",
    "https://api.cityscroll.org",
)

PROCUREMENT_REBUILD_TOOL = "tools/rebuild_procurement_release_group.mjs"
# Git ignores this document, so a synced workspace does not have it. The
# procurement_catalog publisher reads it from the workspace. Rebuild it when
# the registered-contract projection is already there; otherwise copy the
# release the data plane is serving, after the builder checks its digest.
PERFORMANCE_EVIDENCE_BUILDER = "tools/build_analytical_performance_evidence.mjs"
PERFORMANCE_EVIDENCE_INPUT = "site/data/analytics_registered_contracts.json"
PERFORMANCE_EVIDENCE_OUTPUT = "site/data/analytics_performance_evidence.json"
PERFORMANCE_EVIDENCE_RECEIPT = ".artifacts/served-performance-evidence-receipt.json"
PROCUREMENT_INPUT_PIN_TOOL = "tools/refresh_procurement_input_pins.mjs"
DOE_CENSUS_TOOL = "ops/first-class-refresh/rebuild-institution-census.mjs"
DOE_CENSUS_CHECK = "doe_census_acceptance"
# The rebuild bounds each of its commands itself (90 minutes by default). This
# outer bound only stops a run that no longer makes progress at all.
PROCUREMENT_REBUILD_TIMEOUT_S = 4 * 60 * 60
OPTIONAL_REFRESH_BUDGET_S = 120 * 60
# The Git delivery acquires five datasets, rebuilds every committed read model
# and runs the pull request test families before it pushes. Measured on
# 2026-12-22 that was 73 minutes of acquisition, 7 of rebuild and 34 of
# verification before the capture steps and the push, so the two hours it
# shared with the optional refresh stopped it on a slow night. The procurement
# margin still ends the run before the next procurement tick.
# Each stage has this limit; the run's cutoff bounds the three together.
WAREHOUSE_DATA_PR_BUDGET_S = 4 * 60 * 60
PROCUREMENT_START_MARGIN_S = 15 * 60
OPTIONAL_REFRESH_CUTOFF_TAG = "cityscroll/optional_refresh_cutoff"
WAREHOUSE_DATA_PR_DATE_TAG = "cityscroll/warehouse_data_pr_date"
# A catch-up run repeats a failed scheduled run. When it also rebuilds the
# cohorts it names that schedule, so the publishers that keep one due slot per
# schedule tick admit it as that tick. Their own ledger still publishes a tick once.
CATCH_UP_FOR_TAG = "cityscroll/catch_up_for"
CATCH_UP_SCHEDULE_TAG = "cityscroll/catch_up_schedule"
# The delivery tail's retirement gate reads its decision file from this variable.
RETIREMENT_DECISION_ENV = "CITYSCROLL_RETIREMENT_DECISION"
# The line the delivery tail prints when the gate verified a retirement.
WAREHOUSE_DATA_PR_RETIRED_MARKER = "warehouse data PR trigger retired for proven cohorts"
# The delivery tail runs the one stage this variable names.
WAREHOUSE_DATA_PR_STAGE_ENV = "WAREHOUSE_DATA_PR_STAGE"
# The delivery tail puts this directory first on PATH for the read-model rebuild
# and its verification, whose capture steps and tests start `python3`.
REBUILD_PYTHON_BIN_ENV = "CITYSCROLL_REBUILD_PYTHON_BIN"
# What the capture steps do first: start the browser driver and open Chromium.
BROWSER_RUNTIME_PROBE = (
    "from playwright.sync_api import sync_playwright\n"
    "with sync_playwright() as playwright:\n"
    "    playwright.chromium.launch().close()\n"
)
OPTIONAL_REFRESH_DATASETS = {
    "open-notice-document-listings": "open-notice-document-listings",
    "contracts-performance-evidence": "analytics-performance-evidence",
}
# The evening data PR publishes these together with the tracked Land defaults.
# The catalog pass must not activate them on their own.
LAND_LINKED_DATASET_IDS = (
    "zap-bbl-warehouse-lookup",
    "zap-projects-warehouse-lookup",
    "land-project-catalog",
)
LAND_COHORT_BUILDERS = [
    ["tools/refresh_linked_land_generation.mjs", "--build"],
    ["tools/build_land_project_map_points.mjs"],
    ["tools/build_land_authority_summary.mjs"],
]
PARCEL_DATASET = "parcel-open-data-spines"
# official-roll-call-session and staffing exams are acquired in the dated
# warehouse data PR worktree and published by its retained-pin step. This
# staging workspace only ever holds the hydrated prior pin, so publishing them
# here would overwrite a fresher release with the previous generation.
WORKTREE_RETAINED_DATASET_IDS = (
    "person-votes-lookup",
    "staffing-exams",
    "exam-sources",
)
# Registered datasets this job never writes. The hosted and warehouse refresh
# (or the separate lobbying/Council funding builds) produce them. Publishing
# from this staging tree finds no input and stops the catalog, so later
# datasets and the source-acquisition step never run.
CIVIC_UNBUILT_DATASET_IDS = (
    "agency-mwbe-contract-share",
    "agency-lobbying-funding",
    "agency-year-in-review",
    "vendor-paths",
    "bid-openings",
)
R2_CATALOG = "ops/first-class-refresh/r2-data-plane-datasets.json"
# The optional refresh builds beside the staging worktree. Its `active` link
# names the last generation whose publication was verified.
OPTIONAL_REFRESH_SCRATCH_SUFFIX = "-optional-refresh"
PROCUREMENT_NOTICE_LISTINGS = "site/data/open_notice_document_listings.json"
PROCUREMENT_DOCUMENTS = "site/data/procurement_documents.json"
# Where the bid-document refresh writes its run summary, inside its checkout.
DOCUMENT_REFRESH_SUMMARY = ".artifacts/open-procurement-documents-summary.json"
# Rows the bid-document refresh left unread that the step's record names one by one.
DOCUMENT_ROWS_LISTED = 40
# The offline bid-document refresh is retired. Listings publish on their own.
# Performance evidence stays a separate unit.
OPTIONAL_REFRESH_UNITS = (
    frozenset({"open-notice-document-listings"}),
    frozenset({"contracts-performance-evidence"}),
)
# Datasets this step no longer refreshes, whose last verified generation each
# slot still carries forward: the fenced procurement publisher reads the
# documents from the active slot beside the listings, and the worktree has no copy.
OPTIONAL_REFRESH_RETAINED = ("open-procurement-documents",)
# Each command's log, and the files of what finished. It sits beside the slots,
# so neither a killed run nor the next run's rebuilt slot loses it.
OPTIONAL_REFRESH_PROGRESS = "refresh-progress"
OPTIONAL_REFRESH_RETRY_FLOOR_S = 10 * 60


def _optional_refresh_scratch(workspace: Path) -> Path:
    return workspace.with_name(workspace.name + OPTIONAL_REFRESH_SCRATCH_SUFFIX)


def _optional_refresh_contracts(workspace: Path) -> list[dict[str, Any]]:
    """The release contracts of the optional refresh datasets in this worktree's catalog."""
    catalog = read_json_if_exists(workspace / R2_CATALOG) or {}
    release_ids = set(OPTIONAL_REFRESH_DATASETS.values())
    return [row for row in catalog.get("datasets", []) if row.get("dataset_id") in release_ids]


def _node_bin(env: dict[str, str]) -> str:
    return env.get("CITYSCROLL_NODE_BIN", "node")


OWNER_EPOCH_TOOL = "tools/refresh_owner_epoch.mjs"
OWNER_EPOCH_TICKET = ".artifacts/refresh-owner-epoch-ticket.json"


def _require_owner_epoch(workspace, env, phase: str) -> None:
    """Refuse acquisition or publication when this job's owner epoch is stale."""
    node = _node_bin(env)
    ticket = str(workspace / OWNER_EPOCH_TICKET)
    command = [node, OWNER_EPOCH_TOOL, "--entry", "warehouse-job", "--phase", phase]
    if phase == "acquire":
        command += ["--scope", "owned", "--write-ticket", ticket]
    else:
        command += ["--ticket-file", ticket]
    run_step(command, cwd=workspace, env=env, timeout_s=60)


def _r2_common_args(env: dict[str, str], registry: str = R2_CATALOG) -> list[str]:
    bucket = env.get("CITYSCROLL_R2_PUBLISH_BUCKET", "").strip()
    if not bucket:
        return []
    args = [
        "--registry",
        registry,
        "--tier",
        env.get("CITYSCROLL_R2_PUBLISH_TIER", "all"),
        "--r2-api-bucket",
        bucket,
        "--channel",
        env.get("CITYSCROLL_R2_PUBLISH_CHANNEL", "production"),
    ]
    token_file = env.get("CITYSCROLL_R2_TOKEN_FILE", "").strip()
    if token_file:
        args.extend(["--token-file", token_file])
    return args


# What a refused fenced publication records on its step failure, so a reader of
# the run's events does not have to parse the description.
FENCED_PUBLICATION_METADATA = "fenced_publication"
REFUSAL_CODE_METADATA = "refusal_code"


def _raise_fenced_publisher_failure(result: StepResult, label: str) -> None:
    """Fail the step without retries when a fenced publisher refused on purpose."""
    try:
        body = json.loads(result.stdout_tail)
    except ValueError:
        body = None
    if isinstance(body, dict) and body.get("status") == "refused":
        code = body.get("code")
        metadata = {FENCED_PUBLICATION_METADATA: label}
        if code and isinstance(code, str):
            metadata[REFUSAL_CODE_METADATA] = code
        raise Failure(
            description=f"{label} fenced publication refused: {code or 'no code given'}",
            metadata=metadata,
            allow_retries=False,
        )
    raise RuntimeError(
        f"Command failed (exit {result.returncode}, {result.duration_s}s): {' '.join(result.command)}\n"
        f"stderr tail:\n{result.stderr_tail}\n"
        f"stdout tail:\n{result.stdout_tail}"
    )


PRODUCER_COMMIT_UNKNOWN = "producer_commit_unknown"
PRODUCER_COMMIT_MISMATCH = "producer_commit_mismatch"


def _snapshot_commit(script: Path) -> Optional[str]:
    """Return the commit of the checkout the publisher script runs from.

    The script must be tracked in a Git checkout whose tracked files match its
    HEAD, so the commit describes the code that will run. Anything else (not a
    checkout, an untracked script, local edits, Git unavailable) returns None.
    Inherited GIT_* variables are dropped so a hook environment cannot point
    the lookup at another repository.
    """
    script = Path(script).resolve()
    git_env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}

    def git(*args: str) -> Optional[str]:
        try:
            done = subprocess.run(
                ["git", "-C", str(script.parent), *args],
                capture_output=True, text=True, timeout=30, env=git_env, check=False,
            )
        except (OSError, subprocess.SubprocessError):
            return None
        return done.stdout if done.returncode == 0 else None

    if git("ls-files", "--error-unmatch", "--", script.name) is None:
        return None
    dirty = git("status", "--porcelain", "--untracked-files=no")
    if dirty is None or dirty.strip():
        return None
    head = (git("rev-parse", "--verify", "HEAD^{commit}") or "").strip()
    return head if len(head) == 40 and all(ch in "0123456789abcdef" for ch in head) else None


def _resolve_producer_commit(
    context: AssetExecutionContext,
    script: str,
    env: dict[str, str],
    label: str,
) -> Optional[str]:
    """Name the producer from the publisher's own snapshot, never from a shared value.

    CITYSCROLL_DATA_REVISION is optional. When set, it is an expectation: a
    snapshot whose commit differs is refused without retries, because a run
    stamped with it would name a producer that is not the code running.
    Returns None (and logs) when the snapshot's commit cannot be established.
    """
    commit = _snapshot_commit(Path(script))
    if commit is None:
        context.log.warning(
            f"{label} fenced publisher skipped: {script} is not a clean tracked file in a Git checkout, "
            "so its producer commit cannot be established. The incumbent keeps serving."
        )
        return None
    expected = env.get("CITYSCROLL_DATA_REVISION", "").strip()
    if expected and expected != commit:
        raise Failure(
            description=(
                f"{label} fenced publication refused: {PRODUCER_COMMIT_MISMATCH} "
                f"(snapshot {commit}, CITYSCROLL_DATA_REVISION {expected})"
            ),
            allow_retries=False,
        )
    return commit


def _raise_checkbook_publisher_failure(result: StepResult) -> None:
    """Fail the step without retries when the Checkbook publisher refused on purpose."""
    _raise_fenced_publisher_failure(result, "Checkbook")


def _run_schedule_name(tags: Mapping[str, str]) -> str | None:
    """Name the schedule a run answers to: its own, or the one a catch-up run repeats."""
    own = tags.get("dagster/schedule_name")
    if own:
        return own
    # Both halves are needed: which failed run it repeats, and on which clock.
    if tags.get(CATCH_UP_FOR_TAG):
        return tags.get(CATCH_UP_SCHEDULE_TAG) or None
    return None


def _maybe_publish_checkbook_head(
    context: AssetExecutionContext,
    workspace: Path,
    env: dict[str, str],
    node: str,
) -> dict[str, Any] | None:
    script = env.get("CITYSCROLL_CHECKBOOK_PUBLISHER_SCRIPT", "").strip()
    state_dir = env.get("CITYSCROLL_DATA_STATE_DIR", "").strip()
    if not script or not state_dir:
        context.log.info("Checkbook fenced publisher not configured; skipping.")
        return None
    if not Path(script).is_file() or not (Path(state_dir) / "ledger.sqlite").is_file():
        context.log.info("Checkbook fenced publisher script or ledger absent; skipping.")
        return None
    revision = _resolve_producer_commit(context, script, env, "Checkbook")
    if revision is None:
        return {"status": "skipped", "code": PRODUCER_COMMIT_UNKNOWN}

    try:
        tags = context.run.tags or {}
    except Exception:
        tags = getattr(context, "run_tags", None) or {}
    schedule_name = _run_schedule_name(tags)
    admission = tags.get("cityscroll/admission") or ("scheduled" if schedule_name else "manual")
    run_prefix = "opv" if admission == "operator_verified" else "manual"
    run_key = (
        tags.get("cityscroll/checkbook_run_key")
        or f"{run_prefix}-checkbook-{context.run_id[:16].lower()}"
    )
    origin = env.get("CITYSCROLL_PUBLIC_ORIGIN", "https://cityscroll.org").strip() or "https://cityscroll.org"
    receipt_path = Path(state_dir) / "last-checkbook-delivery.json"

    command = [
        node,
        script,
        "--installed",
        "--service-id",
        "cityscroll-dagster",
        "--revision",
        revision,
        "--state-dir",
        state_dir,
        "--input",
        str(workspace / "site/data/analytics_payments.json"),
        "--run-id",
        context.run_id,
        "--run-key",
        run_key,
        "--admission",
        admission,
    ]
    # Each clock keeps its own due slots, so a scheduled run names its clock.
    if schedule_name:
        command.extend(["--schedule", str(schedule_name)])
    command.extend(["--origin", origin, "--receipt-out", str(receipt_path)])

    published = run_step(
        command,
        cwd=workspace,
        env=env,
        timeout_s=300,
        check=False,
    )
    if published.returncode != 0:
        _raise_checkbook_publisher_failure(published)
    receipt = read_json_if_exists(receipt_path) or {}
    if not receipt.get("ok"):
        raise RuntimeError(f"Checkbook fenced publication failed: {receipt.get('code') or receipt}")
    if receipt.get("status") == "noop":
        context.log.info(f"Checkbook fenced publisher no-op ({receipt.get('code')}).")
        return {"status": "noop", "code": receipt.get("code"), "schedule": receipt.get("schedule")}
    context.log.info(
        f"Published Checkbook fenced release group {receipt.get('group_id')} "
        f"(gen={receipt.get('generation')}, epoch={receipt.get('epoch')})"
    )
    return {
        "group_id": receipt.get("group_id"),
        "generation": receipt.get("generation"),
        "epoch": receipt.get("epoch"),
        "published_sha256": receipt.get("published_sha256"),
        "rows": receipt.get("rows"),
        "vintage": receipt.get("vintage"),
        "run_key": receipt.get("run_key"),
        "admission": receipt.get("admission"),
    }


def _maybe_publish_land_head(
    context: AssetExecutionContext,
    workspace: Path,
    env: dict[str, str],
    node: str,
) -> dict[str, Any] | None:
    script = env.get("CITYSCROLL_LAND_PUBLISHER_SCRIPT", "").strip()
    state_dir = env.get("CITYSCROLL_DATA_STATE_DIR", "").strip()
    if not script or not state_dir:
        context.log.info("Land fenced publisher not configured; skipping.")
        return None
    if not Path(script).is_file() or not (Path(state_dir) / "ledger.sqlite").is_file():
        context.log.info("Land fenced publisher script or ledger absent; skipping.")
        return None
    revision = _resolve_producer_commit(context, script, env, "Land")
    if revision is None:
        return {"status": "skipped", "code": PRODUCER_COMMIT_UNKNOWN}

    try:
        tags = context.run.tags or {}
    except Exception:
        tags = getattr(context, "run_tags", None) or {}
    schedule_name = _run_schedule_name(tags)
    admission = tags.get("cityscroll/admission") or ("scheduled" if schedule_name else "manual")
    run_prefix = "opv" if admission == "operator_verified" else "manual"
    run_key = (
        tags.get("cityscroll/land_run_key")
        or f"{run_prefix}-land-{context.run_id[:16].lower()}"
    )
    origin = env.get("CITYSCROLL_PUBLIC_ORIGIN", "https://cityscroll.org").strip() or "https://cityscroll.org"
    receipt_path = Path(state_dir) / "last-land-delivery.json"

    command = [
        node,
        script,
        "--installed",
        "--service-id",
        "cityscroll-dagster",
        "--revision",
        revision,
        "--state-dir",
        state_dir,
        "--catalog-input",
        str(workspace / "site/data/land_project_catalog.json"),
        "--warehouse-input",
        str(workspace / "site/data/zap_projects_warehouse_lookup.json"),
        "--defaults-input",
        str(workspace / "site/data/land_default_ulurp.json"),
        "--run-id",
        context.run_id,
        "--run-key",
        run_key,
        "--admission",
        admission,
    ]
    if schedule_name:
        command.extend(["--schedule", str(schedule_name)])
    command.extend(["--origin", origin, "--receipt-out", str(receipt_path)])

    published = run_step(command, cwd=workspace, env=env, timeout_s=300, check=False)
    if published.returncode != 0:
        _raise_fenced_publisher_failure(published, "Land")
    receipt = read_json_if_exists(receipt_path) or {}
    if not receipt.get("ok"):
        raise RuntimeError(f"Land fenced publication failed: {receipt.get('code') or receipt}")
    if receipt.get("status") == "noop":
        context.log.info(f"Land fenced publisher no-op ({receipt.get('code')}).")
        return {"status": "noop", "code": receipt.get("code"), "schedule": receipt.get("schedule")}
    context.log.info(
        f"Published Land fenced release group {receipt.get('group_id')} "
        f"(gen={receipt.get('generation')}, epoch={receipt.get('epoch')})"
    )
    return {
        "group_id": receipt.get("group_id"),
        "generation": receipt.get("generation"),
        "epoch": receipt.get("epoch"),
        "content_id": receipt.get("content_id"),
        "vintage": receipt.get("vintage"),
        "run_key": receipt.get("run_key"),
        "admission": receipt.get("admission"),
    }


def _maybe_publish_procurement_head(
    context: AssetExecutionContext,
    workspace: Path,
    env: dict[str, str],
    node: str,
) -> dict[str, Any] | None:
    """Offer this run's procurement closure to the installed fenced publisher.

    The publisher writes its own group head and objects only. The group this
    asset staged and promoted above is never rewritten here, so it stays served
    whether the publisher is absent, has nothing due, or refuses.
    """
    script = env.get("CITYSCROLL_PROCUREMENT_PUBLISHER_SCRIPT", "").strip()
    state_dir = env.get("CITYSCROLL_DATA_STATE_DIR", "").strip()
    if not script or not state_dir:
        context.log.info("Procurement fenced publisher not configured; skipping.")
        return None
    if not Path(script).is_file() or not (Path(state_dir) / "ledger.sqlite").is_file():
        context.log.info("Procurement fenced publisher script or ledger absent; skipping.")
        return None
    revision = _resolve_producer_commit(context, script, env, "Procurement")
    if revision is None:
        return {"status": "skipped", "code": PRODUCER_COMMIT_UNKNOWN}

    # The rebuild above wrote the award links, the read model and the Browse
    # query into this tree. The notice listings and the documents are never
    # written here: the optional refresh builds them beside the worktree and
    # keeps the last generation whose publication was verified. Until that
    # refresh has published once on this host there is nothing to offer, and
    # failing here would stop the run before the refresh that produces them.
    # The link is resolved once so both files come from one generation.
    published_documents = (_optional_refresh_scratch(workspace) / "active").resolve()
    listings_input = published_documents / PROCUREMENT_NOTICE_LISTINGS
    documents_input = published_documents / PROCUREMENT_DOCUMENTS
    if not listings_input.is_file() or not documents_input.is_file():
        context.log.warning(
            "Procurement fenced publisher skipped: no verified notice listings and documents "
            "generation on this host yet. The promoted procurement group keeps serving."
        )
        return {"status": "skipped", "code": "documents_generation_absent"}

    try:
        tags = context.run.tags or {}
    except Exception:
        tags = getattr(context, "run_tags", None) or {}
    schedule_name = _run_schedule_name(tags)
    admission = tags.get("cityscroll/admission") or ("scheduled" if schedule_name else "manual")
    run_prefix = "opv" if admission == "operator_verified" else "manual"
    run_key = (
        tags.get("cityscroll/procurement_run_key")
        or f"{run_prefix}-procurement-{context.run_id[:16].lower()}"
    )
    origin = env.get("CITYSCROLL_PUBLIC_ORIGIN", "https://cityscroll.org").strip() or "https://cityscroll.org"
    receipt_path = Path(state_dir) / "last-procurement-delivery.json"
    # The App revision that built the inputs is passed beside the producer
    # revision so the publisher can refuse a call that confuses the two.
    app_revision = run_step(["git", "rev-parse", "HEAD"], cwd=workspace, env=env, timeout_s=30).stdout_tail.strip()

    command = [
        node,
        script,
        "--installed",
        "--service-id",
        "cityscroll-dagster",
        "--revision",
        revision,
        "--app-revision",
        app_revision,
        "--state-dir",
        state_dir,
        "--awards-input",
        str(workspace / "site/data/money_award_links.json"),
        "--model-input",
        str(workspace / "site/data/shared_procurement_read_model.json"),
        "--query-input",
        str(workspace / "site/data/procurement_browse_query.json"),
        "--listings-input",
        str(listings_input),
        "--documents-input",
        str(documents_input),
        "--run-id",
        context.run_id,
        "--run-key",
        run_key,
        "--admission",
        admission,
    ]
    # Each clock keeps its own due slots, so a scheduled run names its clock.
    if schedule_name:
        command.extend(["--schedule", str(schedule_name)])
    command.extend(["--origin", origin, "--receipt-out", str(receipt_path)])

    published = run_step(command, cwd=workspace, env=env, timeout_s=900, check=False)
    if published.returncode != 0:
        _raise_fenced_publisher_failure(published, "Procurement")
    receipt = read_json_if_exists(receipt_path) or {}
    if not receipt.get("ok"):
        raise RuntimeError(f"Procurement fenced publication failed: {receipt.get('code') or receipt}")
    if receipt.get("status") == "noop":
        context.log.info(f"Procurement fenced publisher no-op ({receipt.get('code')}).")
        return {"status": "noop", "code": receipt.get("code"), "schedule": receipt.get("schedule")}
    context.log.info(
        f"Published procurement fenced release group {receipt.get('group_id')} "
        f"(gen={receipt.get('generation')}, epoch={receipt.get('epoch')}, schedule={receipt.get('schedule')})"
    )
    return {
        "group_id": receipt.get("group_id"),
        "generation": receipt.get("generation"),
        "epoch": receipt.get("epoch"),
        "descriptor_sha256": receipt.get("descriptor_sha256"),
        "producer_commit": receipt.get("producer_commit"),
        "vintage": receipt.get("vintage"),
        "schedule": receipt.get("schedule"),
        "tick": receipt.get("tick"),
        "run_key": receipt.get("run_key"),
        "admission": receipt.get("admission"),
    }


def _maybe_publish_cohort_head(
    context: AssetExecutionContext,
    workspace: Path,
    env: dict[str, str],
    node: str,
    group: str,
) -> dict[str, Any] | None:
    """Offer a cohort group to the installed fenced publisher when enabled.

    Gated on CITYSCROLL_COHORT_PUBLISHER_SCRIPT, CITYSCROLL_DATA_STATE_DIR,
    and membership in the comma-separated allowlist
    CITYSCROLL_COHORT_PUBLISHER_GROUPS. A plain manual run (no Dagster schedule
    name and not explicitly tagged cityscroll/admission=operator_verified) is
    skipped without invoking the publisher. An explicit operator_verified run
    may offer a functional cutover proof without consuming a scheduled due
    slot. The producer revision is read from the script's own checkout (see
    `_resolve_producer_commit`) only when the offer proceeds. Leaves the
    incumbent untouched when unconfigured, absent, skipped, or reporting a
    no-op.
    """
    script = env.get("CITYSCROLL_COHORT_PUBLISHER_SCRIPT", "").strip()
    state_dir = env.get("CITYSCROLL_DATA_STATE_DIR", "").strip()
    allowlist_raw = env.get("CITYSCROLL_COHORT_PUBLISHER_GROUPS", "").strip()
    allowed = {item.strip() for item in allowlist_raw.split(",") if item.strip()}
    if not script or not state_dir or group not in allowed:
        context.log.info(f"{group} fenced publisher not configured; skipping.")
        return None
    if not Path(script).is_file() or not (Path(state_dir) / "ledger.sqlite").is_file():
        context.log.info(f"{group} fenced publisher script or ledger absent; skipping.")
        return None

    try:
        tags = context.run.tags or {}
    except Exception:
        tags = getattr(context, "run_tags", None) or {}
    schedule_name = _run_schedule_name(tags)
    admission = tags.get("cityscroll/admission") or ("scheduled" if schedule_name else "manual")
    is_operator_verified = admission == "operator_verified"
    if not is_operator_verified and (not schedule_name or admission != "scheduled"):
        context.log.info(f"{group} fenced publisher skipped: manual run.")
        return {"status": "skipped", "reason": "manual run", "admission": "manual"}

    revision = _resolve_producer_commit(context, script, env, group)
    if revision is None:
        return {"status": "skipped", "code": PRODUCER_COMMIT_UNKNOWN}
    run_prefix = "opv" if is_operator_verified else "manual"
    run_key = (
        tags.get(f"cityscroll/{group}_run_key")
        or f"{run_prefix}-{group.replace('_', '-')}-{context.run_id[:16].lower()}"
    )
    origin = env.get("CITYSCROLL_PUBLIC_ORIGIN", "https://cityscroll.org").strip() or "https://cityscroll.org"
    receipt_path = Path(state_dir) / f"last-{group}-delivery.json"

    command = [
        node,
        script,
        "--group",
        group,
        "--installed",
        "--service-id",
        "cityscroll-dagster",
        "--revision",
        revision,
        "--state-dir",
        state_dir,
        "--workspace",
        str(workspace),
        "--run-id",
        context.run_id,
        "--run-key",
        run_key,
        "--admission",
        admission,
    ]
    if schedule_name:
        command.extend(["--schedule", str(schedule_name)])
    command.extend(["--origin", origin, "--receipt-out", str(receipt_path)])

    published = run_step(command, cwd=workspace, env=env, timeout_s=300, check=False)
    if published.returncode != 0:
        _raise_fenced_publisher_failure(published, group)
    receipt = read_json_if_exists(receipt_path) or {}
    if not receipt.get("ok"):
        raise RuntimeError(f"{group} fenced publication failed: {receipt.get('code') or receipt}")
    if receipt.get("status") == "noop":
        context.log.info(f"{group} fenced publisher no-op ({receipt.get('code')}).")
        return {"status": "noop", "code": receipt.get("code"), "schedule": receipt.get("schedule")}
    context.log.info(
        f"Published {group} fenced release group {receipt.get('group_id')} "
        f"(gen={receipt.get('generation')}, epoch={receipt.get('epoch')})"
    )
    # None means the installed publisher does not report ages; [] means it found none.
    late = receipt.get("members_past_limit")
    if late:
        context.log.warning(f"{group} was published with members past their limit: " + "; ".join(
            f"{row['dataset']} is {row['age_hours']} h old (limit {row['limit_hours']} h)" for row in late
        ))
    return {
        "group_id": receipt.get("group_id"),
        "generation": receipt.get("generation"),
        "epoch": receipt.get("epoch"),
        "descriptor_sha256": receipt.get("descriptor_sha256"),
        "producer_commit": receipt.get("producer_commit"),
        "vintage": receipt.get("vintage"),
        "schedule": receipt.get("schedule"),
        "tick": receipt.get("tick"),
        "run_key": receipt.get("run_key"),
        "admission": receipt.get("admission"),
        "members_past_limit": late,
    }


def _materialize_contract_performance_evidence(
    context: AssetExecutionContext,
    workspace: Path,
    env: dict[str, str],
    node: str,
) -> dict[str, Any]:
    """Leave the procurement_catalog performance-evidence document in the workspace.

    A failure is reported and does not raise. The procurement_catalog leaf
    reads this result and skips its offer. The checkbook and procurement
    publishers, and this asset, still proceed.
    """
    output = workspace / PERFORMANCE_EVIDENCE_OUTPUT
    if not (workspace / PERFORMANCE_EVIDENCE_BUILDER).is_file():
        context.log.warning("Performance evidence builder is absent; procurement_catalog will not be offered.")
        return {"ok": False, "mode": "failed", "reason": "builder_absent"}
    rebuild = (workspace / PERFORMANCE_EVIDENCE_INPUT).is_file()
    command = [node, PERFORMANCE_EVIDENCE_BUILDER, "--source-dir", str(workspace)]
    if rebuild:
        mode = "built"
    else:
        mode = "restored"
        origin = env.get("CITYSCROLL_PUBLIC_ORIGIN", "https://cityscroll.org").strip() or "https://cityscroll.org"
        command.extend([
            "--restore-served",
            "--disposable-tree",
            "--origin",
            origin,
            "--receipt-out",
            PERFORMANCE_EVIDENCE_RECEIPT,
        ])
    result = run_step(command, cwd=workspace, env=env, timeout_s=600, check=False)
    if result.returncode != 0 or not output.is_file():
        context.log.warning(
            f"Performance evidence was not materialized ({mode}, exit {result.returncode}); "
            "procurement_catalog will not be offered."
        )
        return {
            "ok": False,
            "mode": "failed",
            "attempted": mode,
            "returncode": result.returncode,
            "stderr_tail": result.stderr_tail[-500:],
        }
    context.log.info(f"Performance evidence {mode} at {PERFORMANCE_EVIDENCE_OUTPUT}")
    return {"ok": True, "mode": mode, "path": PERFORMANCE_EVIDENCE_OUTPUT}


def _saved_steps(context: Any, workspace: Path, step: str) -> SavedSteps:
    """This step's finished commands, for a retry or catch-up of the same run."""
    return SavedSteps(context, workspace, step, catch_up_tag=CATCH_UP_FOR_TAG)


def _run_cohort_builders(
    context: AssetExecutionContext,
    workspace: Path,
    env: dict[str, str],
    scripts: list[list[str]],
    *,
    continue_on_optional_failure: bool = False,
    saved: SavedSteps | None = None,
) -> dict[str, Any]:
    node = _node_bin(env)
    # Each cohort has its own first builder, so it names the cohort's copies.
    saved = saved or _saved_steps(context, workspace, Path(scripts[0][0]).stem)
    succeeded: list[str] = []
    failed: list[dict[str, Any]] = []
    skipped: list[str] = []
    total_s = 0.0
    for argv in scripts:
        rel_script = argv[0]
        if not (workspace / rel_script).is_file():
            context.log.warning(f"Skipping absent script {rel_script}")
            skipped.append(rel_script)
            continue
        cmd = [node, *argv]
        res = saved.run(
            run_step,
            cmd,
            cwd=workspace,
            env=env,
            check=not continue_on_optional_failure,
        )
        total_s += res.duration_s
        if res.returncode == 0:
            succeeded.append(" ".join(argv))
            context.log.info(f"OK ({res.duration_s}s): {' '.join(argv)}")
        else:
            failed.append(
                {
                    "script": " ".join(argv),
                    "returncode": res.returncode,
                    "stderr_tail": res.stderr_tail[-500:],
                }
            )
            context.log.warning(
                f"FAILED exit={res.returncode} ({res.duration_s}s): {' '.join(argv)}"
            )
    return {
        "succeeded": succeeded,
        "failed": failed,
        "skipped": skipped,
        "duration_s": round(total_s, 2),
    }


@asset(
    group_name="foundation",
    retry_policy=COHORT_RETRY_POLICY,
    description="Sync clean ephemeral git worktree to origin/main and hydrate all pinned R2 data-plane cohorts.",
)
def r2_pinned_inputs(context: AssetExecutionContext) -> MaterializeResult:
    env = build_refresh_env()
    base_repo = resolve_base_repo()
    workspace = resolve_staging_workspace()
    sha = sync_staging_worktree(base_repo, workspace, env=env)
    context.log.info(f"Synced staging worktree {workspace} to {sha}")
    # Every cohort depends on this step. A daemon still holding code from before a
    # merge would skip the steps that merge added, so stop before any writer runs.
    # A retry cannot reload the code, so the failure is not retried.
    try:
        assert_loaded_code_current(workspace)
    except RuntimeError as error:
        raise Failure(description=str(error), allow_retries=False) from error

    if (workspace / "tools/install_worker_dependencies.sh").is_file():
        run_step(["bash", "tools/install_worker_dependencies.sh"], cwd=workspace, env=env, timeout_s=600)

    res = run_step(
        [
            _node_bin(env),
            "tools/hydrate_r2_inputs.mjs",
            "--source-dir",
            str(workspace),
            "--disposable-tree",
            "--include-procurement",
            "--allow-stale-procurement",
        ],
        cwd=workspace,
        env=env,
        timeout_s=900,
    )
    return MaterializeResult(
        metadata={
            "commit_sha": MetadataValue.text(sha),
            "workspace": MetadataValue.path(str(workspace)),
            "duration_s": MetadataValue.float(res.duration_s),
        }
    )


@asset(
    group_name="warehouse",
    deps=[r2_pinned_inputs],
    retry_policy=COHORT_RETRY_POLICY,
    op_tags={"cityscroll/resource_class": "duckdb_write"},
    description="Run bounded priority source acquisition into the retained DuckDB warehouse catalog.",
)
def warehouse_priority_acquire(context: AssetExecutionContext) -> MaterializeResult:
    env = build_refresh_env()
    workspace = resolve_staging_workspace()
    warehouse_root = env.get("CITYSCROLL_WAREHOUSE_ROOT", "")
    if not warehouse_root or not (Path(warehouse_root) / "duckdb/cityscroll.duckdb").is_file():
        raise RuntimeError(
            f"Retained DuckDB catalog missing at {warehouse_root}/duckdb/cityscroll.duckdb"
        )
    _require_owner_epoch(workspace, env, "acquire")
    res = run_step(
        [_node_bin(env), "tools/priority_source_warehouse_acquire.mjs", "--bounded"],
        cwd=workspace,
        env=env,
        timeout_s=1800,
    )
    return MaterializeResult(
        metadata={
            "warehouse_root": MetadataValue.path(warehouse_root),
            "duration_s": MetadataValue.float(res.duration_s),
        }
    )


def _procurement_cohort_in_run(context: AssetExecutionContext) -> bool:
    """Return True when cohort_procurement is already part of this Dagster run.

    In full_civic_refresh_job, cohort_procurement runs rebuild_procurement_release_group.mjs
    (which acquires fresh Checkbook contracts and payments). Running checkbook_contracts.mjs
    again in cohort_contracts_awards just seconds earlier doubles Checkbook API load and
    triggers Imperva HTTP 403 rate limiting without feeding any downstream builder.
    """
    try:
        run = context.run
    except Exception:
        return False
    if run is None:
        return False
    asset_selection = getattr(run, "asset_selection", None)
    if asset_selection is not None:
        return any(
            getattr(key, "to_user_string", lambda: str(key))() == "cohort_procurement"
            for key in asset_selection
        )
    return getattr(run, "job_name", None) == "full_civic_refresh_job"


@asset(
    group_name="procurement",
    deps=[warehouse_priority_acquire],
    retry_policy=COHORT_RETRY_POLICY,
    op_tags={"cityscroll/resource_class": "r2_publish"},
    check_specs=[AssetCheckSpec(name=DOE_CENSUS_CHECK, asset="cohort_procurement", blocking=False)],
    description=(
        "Isolated procurement cohort: as the producer, rebuilds the sealed shared procurement read model and "
        "money-award-links together from fresh warehouse inputs, then stages/promotes the immutable R2 "
        "procurement release group independently of other civic feeds."
    ),
)
def cohort_procurement(context: AssetExecutionContext) -> Iterator[MaterializeResult]:
    env = build_refresh_env()
    workspace = resolve_staging_workspace()
    node = _node_bin(env)

    artifacts_dir = workspace / ".artifacts"
    artifacts_dir.mkdir(parents=True, exist_ok=True)
    rebuild_receipt = artifacts_dir / "procurement-producer-rebuild-receipt.json"
    stage_receipt = artifacts_dir / "dagster-r2-procurement-stage.json"
    promote_receipt = artifacts_dir / "dagster-r2-procurement-promote.json"
    # The staging worktree is reused and these receipts are ignored files, so a
    # receipt from an earlier run survives the sync. None of them may speak for
    # this run.
    for stale in (rebuild_receipt, stage_receipt, promote_receipt):
        stale.unlink(missing_ok=True)

    # r2_pinned_inputs hydrated the active group for the readers in this tree.
    # This asset is the producer of the next group. The rebuild retires that
    # consumer receipt, reruns the fresh inputs the model seals (awards, the
    # Checkbook spine, registered contracts, payments) with the award links and
    # the model in one run, and exits non-zero unless they are one new cohort.
    # A failure raises here, before any staging is attempted.
    # A retry of this run, whose publication was refused after a finished
    # rebuild, puts that rebuild back instead of repeating it.
    saved = _saved_steps(context, workspace, "cohort_procurement")
    rebuild = saved.run(
        run_step,
        [node, PROCUREMENT_REBUILD_TOOL, "--receipt-out", str(rebuild_receipt)],
        cwd=workspace,
        env=env,
        timeout_s=PROCUREMENT_REBUILD_TIMEOUT_S,
    )
    rebuilt = read_json_if_exists(rebuild_receipt) or {}
    if rebuilt.get("status") != "rebuilt":
        raise RuntimeError(f"Procurement producer rebuild left no rebuilt receipt: {rebuild_receipt}")

    summary = _run_cohort_builders(
        context,
        workspace,
        env,
        [
            ["tools/build_procurement_evidence.mjs"],
            ["tools/build_agency_procurement_history.mjs"],
            ["tools/build_agency_procurement_history_by_agency.mjs"],
        ],
        saved=saved,
    )

    promoted_group_id: str | None = None
    r2_args = _r2_common_args(env)
    switches = None
    if r2_args:
        switches = run_step(
            [node, "tools/release_group_switches.mjs", "--group", "procurement"],
            cwd=workspace,
            env=env,
            timeout_s=30,
        ).stdout_tail.strip()
    if switches in ("stage=1 activate=0", "stage=1 activate=1"):
        head_sha = run_step(["git", "rev-parse", "HEAD"], cwd=workspace, env=env, timeout_s=30).stdout_tail.strip()
        run_id = f"dagster-procurement-{context.run_id[:8]}"

        _require_owner_epoch(workspace, env, "publish")
        run_step(
            [
                node,
                "tools/publish_data_release.mjs",
                *r2_args,
                "--stage-group",
                "procurement",
                "--producer-commit",
                # The rebuild is the first command: reused, it was made by the code the failed run started on.
                saved.commit if saved.reused else head_sha,
                "--run-id",
                run_id,
                "--receipt-out",
                str(stage_receipt),
            ],
            cwd=workspace,
            env=env,
            timeout_s=900,
        )
        staged = read_json_if_exists(stage_receipt) or {}
        staged_group_id = staged.get("group_id")
        if not staged_group_id:
            raise RuntimeError(f"Staging receipt missing group_id: {stage_receipt}")

        if switches == "stage=1 activate=1":
            # A group is activated only with a pin set that reproduces it. The
            # owning builder publishes the sealed spine and awards bytes and
            # advances their pin rows in this tree; the check then refuses the
            # promotion when the pin set does not name the sealed cohort. The
            # Git delivery tail carries the advanced rows to the default branch.
            run_step([node, PROCUREMENT_INPUT_PIN_TOOL, "--propose"], cwd=workspace, env=env, timeout_s=900)
            run_step([node, PROCUREMENT_INPUT_PIN_TOOL, "--check"], cwd=workspace, env=env, timeout_s=300)
            run_step(
                [
                    node,
                    "tools/publish_data_release.mjs",
                    *r2_args,
                    "--promote-group",
                    "procurement",
                    "--group-id",
                    staged_group_id,
                    "--app-commit",
                    head_sha,
                    "--receipt-out",
                    str(promote_receipt),
                ],
                cwd=workspace,
                env=env,
                timeout_s=300,
            )
            promoted_group_id = staged_group_id
            context.log.info(f"Promoted procurement R2 release group: {promoted_group_id}")
    elif r2_args:
        context.log.info("Procurement release group staging is disabled.")
    else:
        context.log.info("CITYSCROLL_R2_PUBLISH_BUCKET unset; skipping live R2 promotion.")

    checkbook_delivery = _maybe_publish_checkbook_head(context, workspace, env, node)
    procurement_delivery = _maybe_publish_procurement_head(context, workspace, env, node)
    # The catalog offer is its own leaf. This step only leaves the ignored
    # performance-evidence document for that leaf to read. A later refusal
    # cannot fail this asset or skip the catalog publication that depends on it.
    performance_evidence = _materialize_contract_performance_evidence(context, workspace, env, node)

    census_status = "not_applicable"
    passed = True
    message = "No production procurement group was staged"
    if switches in ("stage=1 activate=0", "stage=1 activate=1") and env.get(
        "CITYSCROLL_R2_PUBLISH_CHANNEL", "production"
    ) == "production":
        try:
            census = run_step(
                [node, DOE_CENSUS_TOOL, "--stage-receipt", str(stage_receipt)],
                cwd=workspace,
                env=env,
                timeout_s=18 * 60,
                check=False,
            )
            passed = census.returncode == 0
            message = (census.stdout_tail if passed else census.stderr_tail).strip()
            if not message:
                message = f"DOE census replay exited {census.returncode}"
        except (OSError, subprocess.TimeoutExpired) as error:
            passed = False
            message = f"DOE census subprocess failed: {error}"
        if not passed:
            outcome = "staged, activated and published" if promoted_group_id else "staged, not activated"
            message = (
                f"DOE census acceptance step failed. Procurement data was {outcome} for release group {staged_group_id}. "
                f"This check reflects census review only. {message}"
            )
            context.log.error(message)
        census_status = "accepted" if passed else "failed"

    yield MaterializeResult(
        check_results=[AssetCheckResult(
            check_name=DOE_CENSUS_CHECK,
            passed=passed,
            severity=AssetCheckSeverity.ERROR,
            metadata={"status": MetadataValue.text(census_status), "message": MetadataValue.text(message)},
        )],
        metadata={
            "builders_succeeded": MetadataValue.int(len(summary["succeeded"])),
            "builders_failed": MetadataValue.int(len(summary["failed"])),
            "duration_s": MetadataValue.float(round(rebuild.duration_s + summary["duration_s"], 2)),
            "rebuilt_members": MetadataValue.json(rebuilt.get("members") or []),
            "replaced_consumer_input": MetadataValue.json(rebuilt.get("consumer_handoff") or {}),
            "promoted_group_id": MetadataValue.text(promoted_group_id or "dry-run"),
            "checkbook_delivery": MetadataValue.json(checkbook_delivery or {}),
            "procurement_delivery": MetadataValue.json(procurement_delivery or {}),
            "performance_evidence": MetadataValue.json(performance_evidence),
        }
    )


@asset(
    group_name="contracts_awards",
    # The procurement cohort fetches the payments this step reads. A run without
    # that cohort ignores the dependency.
    deps=[warehouse_priority_acquire, "cohort_procurement"],
    retry_policy=COHORT_RETRY_POLICY,
    description="Isolated Checkbook contracts, awards, and first-payment timing cohort.",
)
def cohort_contracts_awards(context: AssetExecutionContext) -> MaterializeResult:
    env = build_refresh_env()
    workspace = resolve_staging_workspace()
    commands: list[list[str]] = []
    if _procurement_cohort_in_run(context):
        context.log.info(
            "Skipping redundant checkbook_contracts.mjs in cohort_contracts_awards; "
            "cohort_procurement owns Checkbook refresh in this run."
        )
        # The retained payment file is ignored by Git and its receipt is committed,
        # so they only match in a run that has just fetched the payments.
        commands.append(["tools/build_first_payment_timing.mjs"])
    else:
        commands.append(["warehouse/scripts/checkbook_contracts.mjs", "--refresh", "--publish"])
    # Agency obligations are rebuilt from a law extraction an operator retains.
    # Without it the released table stays, and its age limits raise the alarm.
    extraction = Path(env.get("CROL_MANDATES_OUR_JSON") or workspace / "tools/law_mandates/output/our.json")
    if extraction.is_file():
        commands.append(["tools/build_agency_obligations.mjs"])
    else:
        context.log.info(f"Agency obligations keep their released table: no law extraction at {extraction}")
    summary = _run_cohort_builders(
        context,
        workspace,
        env,
        commands,
        continue_on_optional_failure=True,
    )
    return MaterializeResult(
        metadata={
            "builders_succeeded": MetadataValue.int(len(summary["succeeded"])),
            "builders_failed": MetadataValue.int(len(summary["failed"])),
            "duration_s": MetadataValue.float(summary["duration_s"]),
            "failures": MetadataValue.json(summary["failed"]),
        }
    )


@asset(
    group_name="meetings",
    deps=[r2_pinned_inputs],
    retry_policy=COHORT_RETRY_POLICY,
    description=(
        "Isolated meetings, committee graph, and community-board cohort. "
        "Upstream board-site hiccups or missing optional Legistar credentials are isolated here "
        "and never cascade into procurement or land-use refreshes."
    ),
)
def cohort_meetings(context: AssetExecutionContext) -> MaterializeResult:
    env = build_refresh_env()
    workspace = resolve_staging_workspace()
    summary = _run_cohort_builders(
        context,
        workspace,
        env,
        [
            ["tools/acquire_upcoming_council_meetings.mjs"],
            ["tools/build_committee_graph.mjs"],
            ["tools/build_community_board_meeting_index.mjs"],
            ["tools/build_meeting_outcomes_snapshot.mjs"],
        ],
        continue_on_optional_failure=True,
    )
    return MaterializeResult(
        metadata={
            "builders_succeeded": MetadataValue.int(len(summary["succeeded"])),
            "builders_failed": MetadataValue.int(len(summary["failed"])),
            "duration_s": MetadataValue.float(summary["duration_s"]),
            "failures": MetadataValue.json(summary["failed"]),
        }
    )


@asset(
    group_name="land_use",
    deps=[warehouse_priority_acquire],
    retry_policy=COHORT_RETRY_POLICY,
    description=(
        "Isolated Land cohort. Tracked defaults are built with --land-only before "
        "both ZAP inputs, the catalog, map points, and the authority summary."
    ),
)
def cohort_land_use(context: AssetExecutionContext) -> MaterializeResult:
    env = build_refresh_env()
    workspace = resolve_staging_workspace()
    summary = _run_cohort_builders(
        context,
        workspace,
        env,
        LAND_COHORT_BUILDERS,
        continue_on_optional_failure=True,
    )
    land_delivery = None
    if summary["failed"]:
        context.log.warning("Skipping Land fenced publisher because cohort builders reported failures.")
    else:
        land_delivery = _maybe_publish_land_head(context, workspace, env, _node_bin(env))
    return MaterializeResult(
        metadata={
            "builders_succeeded": MetadataValue.int(len(summary["succeeded"])),
            "builders_failed": MetadataValue.int(len(summary["failed"])),
            "duration_s": MetadataValue.float(summary["duration_s"]),
            "failures": MetadataValue.json(summary["failed"]),
            "land_delivery": MetadataValue.json(land_delivery or {}),
        }
    )


# The IRS exempt-organization register is rebuilt only from an acquired IRS
# file this workspace never downloads, so the cohort first copies the release
# the data plane serves. The two table registers are restored the same way only
# when absent; the serve-lookup refresh still rebuilds them from their
# publishers once they are due. Every register the entity_geo publisher stages
# is therefore present before it runs.
ENTITY_GEO_COHORT_BUILDERS: list[list[str]] = [
    [
        "tools/refresh_published_source_acquisitions.mjs",
        ".artifacts/dagster-entity-geo-source-acquisitions.json",
        "--entity-geo",
    ],
    [
        "tools/hydrate_served_register_release.mjs",
        "--disposable-tree",
        "--register", "irs_eo_bmf_ny",
        "--receipt-out", ".artifacts/served-register-hydration-receipt.irs.json",
    ],
    [
        "tools/hydrate_served_register_release.mjs",
        "--disposable-tree",
        "--only-missing",
        "--register", "nys_dol_contractor_registry",
        "--register", "nyc_sca_prequalified_firms",
        "--receipt-out", ".artifacts/served-register-hydration-receipt.tables.json",
    ],
    ["ops/first-class-refresh/refresh-warehouse-serve-lookups.mjs"],
    ["tools/build_doing_business_warehouse_lookup.mjs"],
    ["tools/build_entity_intelligence.mjs"],
    ["tools/build_project_agency_vendor_evidence.mjs"],
    ["tools/build_agency_source_identity_snapshot.mjs"],
]


@asset(
    group_name="entity_geo",
    deps=[warehouse_priority_acquire],
    retry_policy=COHORT_RETRY_POLICY,
    description="Isolated organization, entity intelligence, geography, and warehouse serve-lookup cohort.",
)
def cohort_entity_geo_lookup(context: AssetExecutionContext) -> MaterializeResult:
    env = build_refresh_env()
    workspace = resolve_staging_workspace()
    summary = _run_cohort_builders(
        context,
        workspace,
        env,
        ENTITY_GEO_COHORT_BUILDERS,
        continue_on_optional_failure=True,
    )
    return MaterializeResult(
        metadata={
            "builders_succeeded": MetadataValue.int(len(summary["succeeded"])),
            "builders_failed": MetadataValue.int(len(summary["failed"])),
            "duration_s": MetadataValue.float(summary["duration_s"]),
            "failures": MetadataValue.json(summary["failed"]),
        }
    )


@asset(
    group_name="publish",
    deps=[
        cohort_procurement,
        cohort_contracts_awards,
        cohort_meetings,
        cohort_land_use,
        cohort_entity_geo_lookup,
    ],
    retry_policy=COHORT_RETRY_POLICY,
    op_tags={"cityscroll/resource_class": "r2_publish"},
    description="Publishes non-group R2 data-plane datasets and refreshes the data-health freshness report.",
)
def r2_full_catalog_publish(context: AssetExecutionContext) -> MaterializeResult:
    env = build_refresh_env()
    workspace = resolve_staging_workspace()
    node = _node_bin(env)
    r2_args = _r2_common_args(env)
    published = False
    duration_s = 0.0
    acquisition_results = []
    production = env.get("CITYSCROLL_R2_PUBLISH_CHANNEL", "production") == "production"
    if r2_args:
        res = run_step(
            [
                node, "tools/publish_data_release.mjs", *r2_args,
                "--skip-group-members",
                "--skip-dataset", PARCEL_DATASET,
                *[arg for dataset_id in (
                    *LAND_LINKED_DATASET_IDS,
                    *WORKTREE_RETAINED_DATASET_IDS,
                    *CIVIC_UNBUILT_DATASET_IDS,
                ) for arg in ("--skip-dataset", dataset_id)],
                *(["--skip-published-source-acquisitions"] if production else []),
            ],
            cwd=workspace,
            env=env,
            timeout_s=900,
        )
        published = True
        duration_s = res.duration_s
    if r2_args and production:
        receipt_path = ".artifacts/dagster-published-source-acquisitions.json"
        (workspace / receipt_path).unlink(missing_ok=True)
        prepared = run_step(
            [node, "tools/refresh_published_source_acquisitions.mjs", receipt_path, "--catalog"],
            cwd=workspace,
            env=env,
        )
        duration_s += prepared.duration_s
        acquisition_results = (read_json_if_exists(workspace / receipt_path) or {}).get("sources")
        if not isinstance(acquisition_results, list):
            raise RuntimeError("The source acquisition preparation receipt is missing")
        preparation_failures = {
            "active_release_unreadable",
            "active_inputs_unreadable",
            "refresh_failed",
        }
        failed = [row for row in acquisition_results if row.get("status") in preparation_failures]
        if failed:
            detail = ", ".join(f"{row.get('source_contract_id')} {row.get('status')}" for row in failed)
            raise RuntimeError(f"Published source acquisition failed: {detail}")
        # The catalog pass excludes these three dataset IDs. Each acquired
        # dataset uses the same publisher and channel writer lock as the catalog.
        single_args = r2_args[r2_args.index("--r2-api-bucket"):]
        for source in acquisition_results:
            if source["status"] != "ready":
                continue
            paths = [arg for path in source["paths"] for arg in ("--path", path)]
            dataset = source["dataset_id"]
            receipt_out = f".artifacts/dagster-source-release-{dataset}.json"
            (workspace / receipt_out).unlink(missing_ok=True)
            source["status"] = "publish_failed"
            try:
                result = run_step(
                    [
                        node, "tools/publish_data_release.mjs", *single_args,
                        "--advance-owned-group",
                        "--dataset", dataset, *paths,
                        "--expected-previous-release", source["active_release"].split("@", 1)[1],
                        "--observed-at", source["receipt"]["observed_at"],
                        "--receipt-out", receipt_out,
                    ],
                    cwd=workspace,
                    env=env,
                    timeout_s=300,
                    check=False,
                )
            except subprocess.TimeoutExpired:
                source["status"] = "publish_unconfirmed"
                continue
            duration_s += result.duration_s
            if result.returncode == 0:
                release = read_json_if_exists(workspace / receipt_out)
                if release and release.get("dataset_id") == dataset and release.get("release_id"):
                    source["status"] = "published"
                    source["published_release"] = release["release_id"]
    return MaterializeResult(
        metadata={
            "r2_published": MetadataValue.bool(published),
            "duration_s": MetadataValue.float(duration_s),
            "source_acquisition_results": MetadataValue.json(acquisition_results),
            "skipped_unbuilt_datasets": MetadataValue.json(list(CIVIC_UNBUILT_DATASET_IDS)),
        }
    )


@asset(
    group_name="publish",
    deps=[r2_full_catalog_publish],
    retry_policy=RetryPolicy(max_retries=2, delay=60, backoff=Backoff.EXPONENTIAL),
    op_tags={"cityscroll/resource_class": "r2_publish"},
    description="Build and verify exact-lot parcel shards before releasing the directory together.",
)
def r2_parcel_spines(context: AssetExecutionContext) -> MaterializeResult:
    env = build_refresh_env()
    args = _r2_common_args(env)
    if not args or env.get("CITYSCROLL_R2_PUBLISH_TIER", "all") not in {"all", "wave3"}:
        return MaterializeResult(metadata={"status": "not_selected"})
    workspace = resolve_staging_workspace()
    node = _node_bin(env)
    cutoff = float(context.run.tags.get(OPTIONAL_REFRESH_CUTOFF_TAG, "inf"))

    def budget(seconds: int) -> float:
        remaining = cutoff - time.time()
        if not remaining > 0:
            raise TimeoutError("Parcel refresh reached the procurement schedule margin")
        return min(seconds, remaining)

    # The builder checks all shards and population floors before replacing
    # the directory. Never publish a retained tree after a failed acquisition.
    run_step(
        [node, "tools/build_parcel_open_data_spines.mjs", "--from-live"],
        cwd=workspace, env=env, timeout_s=budget(75 * 60),
    )
    _require_owner_epoch(workspace, env, "publish")
    run_step(
        [node, "tools/publish_data_release.mjs", "--dataset", PARCEL_DATASET,
         "--path", "site/data/parcel-spines", *args[args.index("--r2-api-bucket"):]],
        cwd=workspace, env=env, timeout_s=budget(900),
    )
    return MaterializeResult(metadata={"status": "published"})


@asset(
    group_name="publish",
    deps=[r2_full_catalog_publish],
    retry_policy=RetryPolicy(max_retries=2, delay=60, backoff=Backoff.EXPONENTIAL),
    op_tags={"cityscroll/resource_class": "r2_publish"},
    description=(
        "Stage and publish City Record editions (agency-year-in-review and "
        "vendor-paths) to the R2 data plane through the channel manifest."
    ),
)
def r2_city_record_editions_publish(context: AssetExecutionContext) -> MaterializeResult:
    env = build_refresh_env()
    script = env.get("CITYSCROLL_CITY_RECORD_EDITIONS_PUBLISHER_SCRIPT", "").strip()
    if not script:
        return MaterializeResult(
            metadata={"published": MetadataValue.bool(False), "reason": "publisher_script_not_configured"}
        )
    r2_args = _r2_common_args(env)
    if not r2_args:
        return MaterializeResult(
            metadata={"published": MetadataValue.bool(False), "reason": "r2_not_configured"}
        )
    commit = _resolve_producer_commit(context, script, env, "City Record editions")
    if commit is None:
        return MaterializeResult(
            metadata={"published": MetadataValue.bool(False), "reason": "producer_commit_unavailable"}
        )

    workspace = resolve_staging_workspace()
    node = _node_bin(env)
    warehouse_root = env.get("CITYSCROLL_WAREHOUSE_ROOT", "").strip()
    duckdb_path = Path(warehouse_root).expanduser() / "duckdb" / "cityscroll.duckdb" if warehouse_root else Path("duckdb/cityscroll.duckdb")
    stage_dir = workspace / ".artifacts" / "city-record-editions-stage"
    summary_path = workspace / ".artifacts" / "city-record-editions-summary.json"
    single_args = r2_args[r2_args.index("--r2-api-bucket"):]

    shutil.rmtree(stage_dir, ignore_errors=True)
    summary_path.unlink(missing_ok=True)
    try:
        run_step(
            [
                node,
                script,
                "--duckdb", str(duckdb_path),
                "--soda-delta",
                "--out-dir", str(stage_dir),
                "--build-commit", commit,
                "--prior-origin", "https://api.cityscroll.org",
                "--summary-out", str(summary_path),
            ],
            cwd=workspace,
            env=env,
            timeout_s=600,
            check=True,
        )
        summary = read_json_if_exists(summary_path) or {}
        if summary.get("ok") is not True:
            raise RuntimeError(f"City Record editions publisher refused: {summary}")
        source_read_on = str(summary.get("source_read_on") or "").strip()
        observed_at = (
            f"{source_read_on}T00:00:00.000Z"
            if len(source_read_on) == 10
            else _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        )
        _require_owner_epoch(workspace, env, "publish")
        receipts = {}
        for dataset_id, rel_path in (
            ("agency-year-in-review", "site/data/agency-year-in-review"),
            ("vendor-paths", "site/data/vendor-paths"),
        ):
            receipt_path = workspace / ".artifacts" / f"r2-receipt-{dataset_id}.json"
            receipt_path.unlink(missing_ok=True)
            run_step(
                [
                    node,
                    "tools/publish_data_release.mjs",
                    *single_args,
                    "--dataset", dataset_id,
                    "--path", rel_path,
                    "--root-dir", str(stage_dir),
                    "--observed-at", observed_at,
                    "--receipt-out", str(receipt_path),
                ],
                cwd=workspace,
                env=env,
                timeout_s=600,
                check=True,
            )
            receipts[dataset_id] = (read_json_if_exists(receipt_path) or {}).get("release_id")
        return MaterializeResult(
            metadata={
                "published": MetadataValue.bool(True),
                "build_commit": commit,
                "source_read_on": source_read_on,
                "releases": MetadataValue.json(receipts),
            }
        )
    finally:
        shutil.rmtree(stage_dir, ignore_errors=True)


BID_OPENINGS_DATASET = "bid-openings"
BID_OPENINGS_PATH = "site/data/bid-openings"
# A first run fetches every listed PDF a second apart and reads each one.
BID_OPENINGS_CAPTURE_BUDGET_S = 45 * 60


@asset(
    group_name="publish",
    retry_policy=RetryPolicy(max_retries=2, delay=300, backoff=Backoff.EXPONENTIAL),
    op_tags={"cityscroll/resource_class": "r2_publish"},
    description=(
        "Capture the bid tabulations DCAS publishes (list, fetch the new PDFs, read them) "
        "and publish the openings to the R2 data plane through the channel manifest."
    ),
)
def r2_bid_openings_publish(context: AssetExecutionContext) -> MaterializeResult:
    env = build_refresh_env()
    script = env.get("CITYSCROLL_BID_OPENINGS_PUBLISHER_SCRIPT", "").strip()
    if not script:
        return MaterializeResult(
            metadata={"published": MetadataValue.bool(False), "reason": "publisher_script_not_configured"}
        )
    state_dir = env.get("CITYSCROLL_DATA_STATE_DIR", "").strip()
    if not state_dir:
        return MaterializeResult(
            metadata={"published": MetadataValue.bool(False), "reason": "state_dir_not_configured"}
        )
    r2_args = _r2_common_args(env)
    if not r2_args:
        return MaterializeResult(
            metadata={"published": MetadataValue.bool(False), "reason": "r2_not_configured"}
        )
    commit = _resolve_producer_commit(context, script, env, "Bid openings")
    if commit is None:
        return MaterializeResult(
            metadata={"published": MetadataValue.bool(False), "reason": "producer_commit_unavailable"}
        )

    workspace = resolve_staging_workspace()
    node = _node_bin(env)
    stage_dir = workspace / ".artifacts" / "bid-openings-stage"
    summary_path = workspace / ".artifacts" / "bid-openings-summary.json"
    receipt_path = workspace / ".artifacts" / f"r2-receipt-{BID_OPENINGS_DATASET}.json"
    single_args = r2_args[r2_args.index("--r2-api-bucket"):]

    shutil.rmtree(stage_dir, ignore_errors=True)
    summary_path.unlink(missing_ok=True)
    receipt_path.unlink(missing_ok=True)
    try:
        # The capture exits nonzero when it stages nothing (the listing could not
        # be read, or the list would get shorter), so the published file stays.
        run_step(
            [
                node,
                script,
                "--state-dir", state_dir,
                "--out-dir", str(stage_dir),
                "--build-commit", commit,
                "--prior-origin", "https://api.cityscroll.org",
                "--summary-out", str(summary_path),
            ],
            cwd=workspace,
            env=env,
            timeout_s=BID_OPENINGS_CAPTURE_BUDGET_S,
            check=True,
        )
        summary = read_json_if_exists(summary_path) or {}
        if summary.get("ok") is not True:
            raise RuntimeError(f"Bid openings capture staged nothing: {summary}")
        source_read_on = str(summary.get("source_read_on") or "").strip()
        observed_at = (
            f"{source_read_on}T00:00:00.000Z"
            if len(source_read_on) == 10
            else _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        )
        _require_owner_epoch(workspace, env, "publish")
        run_step(
            [
                node,
                "tools/publish_data_release.mjs",
                *single_args,
                "--dataset", BID_OPENINGS_DATASET,
                "--path", BID_OPENINGS_PATH,
                "--root-dir", str(stage_dir),
                "--observed-at", observed_at,
                "--receipt-out", str(receipt_path),
            ],
            cwd=workspace,
            env=env,
            timeout_s=600,
            check=True,
        )
        failed = summary.get("failed") if isinstance(summary.get("failed"), list) else []
        return MaterializeResult(
            metadata={
                "published": MetadataValue.bool(True),
                "build_commit": commit,
                "source_read_on": source_read_on,
                "release": (read_json_if_exists(receipt_path) or {}).get("release_id"),
                "openings": MetadataValue.int(int(summary.get("openings") or 0)),
                "partial": MetadataValue.int(int(summary.get("partial") or 0)),
                "pending": MetadataValue.int(int(summary.get("pending") or 0)),
                "requests": MetadataValue.int(int(summary.get("requests") or 0)),
                "fetched": MetadataValue.int(int(summary.get("fetched") or 0)),
                "failed": MetadataValue.json(failed[:20]),
                "stopped": str(summary.get("stopped") or ""),
            }
        )
    finally:
        shutil.rmtree(stage_dir, ignore_errors=True)


def _metadata_from_this_run(context: AssetExecutionContext, upstream: AssetsDefinition) -> dict[str, Any] | None:
    """Return what `upstream` recorded when it materialized in this run, else None.

    A re-execution or a later run may find the staging worktree rewritten by
    another run, so an earlier run's materialization never vouches for it.
    """
    event = context.instance.get_latest_materialization_event(upstream.key)
    if event is None or event.run_id != context.run.run_id or event.asset_materialization is None:
        return None
    return {name: value.value for name, value in event.asset_materialization.metadata.items()}


def _builders_clean(metadata: dict[str, Any]) -> str | None:
    if metadata.get("builders_failed"):
        return "cohort builders reported failures"
    return None


def _parcels_published(metadata: dict[str, Any]) -> str | None:
    if metadata.get("status") != "published":
        return f"parcel directory {metadata.get('status') or 'not published'}"
    return None


def _procurement_catalog_inputs_ready(metadata: dict[str, Any]) -> str | None:
    if metadata.get("builders_failed"):
        return "cohort builders reported failures"
    evidence = metadata.get("performance_evidence") or {}
    if not isinstance(evidence, dict) or not evidence.get("ok"):
        return "performance evidence was not materialized"
    return None


BOARD_GEOGRAPHY_STEPS = (
    "tools/build_community_board_geography.mjs",
    "tools/check_community_board_geography_source.mjs",
)


def _refresh_board_geography(
    context: AssetExecutionContext, workspace: Path, env: dict[str, str], node: str
) -> dict[str, Any]:
    """Rebuild the community-board geography lookup and ask its source for changes.

    Hydration restores the pinned release of this document, which can predate
    the boundaries reviewed in this checkout. No other step of this job builds
    it. The check then asks the publisher whether those boundaries are still
    its current ones. A failure of either is recorded and the group is still
    offered: the document keeps the date it had, and the publisher reports it
    if that is too old.
    """
    for script, failure in zip(BOARD_GEOGRAPHY_STEPS, ("build_failed", "check_failed")):
        if not (workspace / script).is_file():
            return {"board_geography": "not_available"}
        try:
            run_step([node, script], cwd=workspace, env=env, timeout_s=120)
        except (RuntimeError, subprocess.TimeoutExpired) as error:
            context.log.warning(f"Board geography step failed: {error}")
            return {"board_geography": failure}
    return {"board_geography": "checked"}


def _cohort_publish_asset(
    group: str,
    upstream: AssetsDefinition,
    not_ready: Callable[[dict[str, Any]], str | None],
    prepare: Callable[[AssetExecutionContext, Path, dict[str, str], str], dict[str, Any]] | None = None,
) -> AssetsDefinition:
    """Offer one cohort group to its fenced publisher in its own leaf step.

    The incumbent assets never call a cohort publisher. A refusal therefore
    fails only this step, which nothing depends on: the catalog, parcel and
    optional refresh publications still run, the run is reported as failed,
    and the refused group's head stays where the publisher left it.
    """

    @asset(
        name=f"cohort_{group}_publish",
        group_name="cohort_publish",
        deps=[upstream],
        retry_policy=COHORT_RETRY_POLICY,
        op_tags={"cityscroll/resource_class": "r2_publish"},
        description=(
            f"Offers the {group} release group to the opt-in fenced cohort publisher after "
            f"{upstream.key.to_user_string()}. A refusal fails this step only."
        ),
    )
    def _publish(context: AssetExecutionContext) -> MaterializeResult:
        metadata = _metadata_from_this_run(context, upstream)
        reason = "upstream not materialized in this run" if metadata is None else not_ready(metadata)
        if reason:
            context.log.warning(f"Skipping {group} fenced publisher: {reason}.")
            return MaterializeResult(metadata={"status": "skipped", "reason": reason})
        env = build_refresh_env()
        workspace = resolve_staging_workspace()
        node = _node_bin(env)
        prepared = prepare(context, workspace, env, node) if prepare else {}
        delivery = _maybe_publish_cohort_head(context, workspace, env, node, group)
        status = "not_configured" if delivery is None else delivery.get("status") or "published"
        metadata: dict[str, Any] = {
            "status": status,
            f"{group}_delivery": MetadataValue.json(delivery or {}),
            **prepared,
        }
        if delivery and delivery.get("reason"):
            metadata["reason"] = delivery["reason"]
        return MaterializeResult(metadata=metadata)

    return _publish


cohort_meetings_publish = _cohort_publish_asset("meetings", cohort_meetings, _builders_clean)
cohort_entity_geo_publish = _cohort_publish_asset("entity_geo", cohort_entity_geo_lookup, _builders_clean)
cohort_civic_publish = _cohort_publish_asset(
    "civic", r2_full_catalog_publish, lambda metadata: None, prepare=_refresh_board_geography
)
cohort_land_use_publish = _cohort_publish_asset("land_use", r2_parcel_spines, _parcels_published)
cohort_procurement_catalog_publish = _cohort_publish_asset(
    "procurement_catalog",
    cohort_procurement,
    _procurement_catalog_inputs_ready,
)
COHORT_PUBLISH_ASSETS = [
    cohort_meetings_publish,
    cohort_entity_geo_publish,
    cohort_civic_publish,
    cohort_land_use_publish,
    cohort_procurement_catalog_publish,
]


@asset(
    group_name="publish",
    deps=[r2_full_catalog_publish],
    # A second attempt continues from what the first one finished.
    retry_policy=RetryPolicy(max_retries=1, delay=60),
    description=(
        "Refresh three due datasets in the data store within the remaining procurement schedule window. "
        "What finished is published even when the rest did not. A gap fails this step only, "
        "after the publications before it, and the next attempt runs only what is unfinished."
    ),
)
def r2_gap_refresh(context: AssetExecutionContext) -> MaterializeResult:
    # Only a schedule tick promises this refresh. A run started by hand has no
    # window, so there is nothing for it to miss.
    if OPTIONAL_REFRESH_CUTOFF_TAG not in context.run.tags:
        return MaterializeResult(metadata={"status": "not_scheduled"})
    # The cutoff comes from the original schedule tick. A late start or a run
    # re-execution cannot borrow time from the next procurement window.
    command = "schedule window"
    detail: dict[str, Any] = {}
    progress: Path | None = None

    def run(label: str, argv: list[str], limit_s: int, cwd: Path, env: dict[str, str]) -> StepResult:
        nonlocal command
        command = label
        remaining = min(deadline - time.monotonic(), cutoff - time.time())
        if remaining <= 0:
            raise TimeoutError("optional refresh window exhausted")
        return run_step(argv, cwd=cwd, env=env, timeout_s=min(remaining, limit_s), kill_process_group=True)

    try:
        cutoff = float(context.run.tags.get(OPTIONAL_REFRESH_CUTOFF_TAG, "0"))
        remaining = cutoff - time.time()
        if not math.isfinite(remaining) or remaining <= 0:
            raise TimeoutError("no scheduled time remains before the procurement margin")
        deadline = time.monotonic() + min(OPTIONAL_REFRESH_BUDGET_S, remaining)
        env = build_refresh_env({"FIRST_CLASS_REFRESH_STEP_TIMEOUT_MS": str(75 * 60 * 1000)})
        if not _r2_common_args(env):
            raise ValueError("data-store publisher is not configured")
        workspace = resolve_staging_workspace()
        catalog = read_json_if_exists(workspace / R2_CATALOG) or {}
        retained = [
            path for row in catalog.get("datasets", []) if row.get("dataset_id") in OPTIONAL_REFRESH_RETAINED
            for path in row.get("paths", [])
        ]
        release_ids = set(OPTIONAL_REFRESH_DATASETS.values())
        catalog["datasets"] = _optional_refresh_contracts(workspace)
        missing = release_ids - {row["dataset_id"] for row in catalog["datasets"]}
        if missing:
            raise ValueError(f"no release contract for {', '.join(sorted(missing))}")
        # This step is the only publisher of these datasets, from the generation
        # it verified. One that Git also commits has a second copy in the
        # worktree, which the catalog pass would publish back over that
        # generation. Refuse the whole refresh until the catalog is corrected.
        committed = sorted(row["dataset_id"] for row in catalog["datasets"] if row.get("git_commit") is not False)
        if committed:
            raise ValueError(f"optional refresh datasets must be data-store-only: {', '.join(committed)}")
        paths = [path for row in catalog["datasets"] for path in row["paths"]]

        # The graph can write a candidate before exiting nonzero and also runs
        # its usual dependent materializers. Keep all of those writes out of the
        # shared worktree. Only a published generation supplies later due checks.
        scratch = _optional_refresh_scratch(workspace)
        active = scratch / "active"
        prior = active.readlink() if active.is_symlink() else None
        slot = Path("b" if prior == Path("a") else "a")
        candidate = scratch / slot
        candidate.mkdir(parents=True, exist_ok=True)
        run("prepare workspace", [
            "rsync", "-a", "--delete", "--delete-excluded", "--exclude=/.git",
            *[f"--exclude=/{path}" for path in paths + retained],
            f"{workspace}/", f"{candidate}/",
        ], 10 * 60, workspace, env)
        if prior in (Path("a"), Path("b")):
            verified = scratch / prior
            prior_paths = [path for path in paths + retained if (verified / path).exists()]
            if prior_paths:
                run("copy verified inputs", ["rsync", "-aR", *prior_paths, f"{candidate}/"], 5 * 60, verified, env)

        artifacts = candidate / ".artifacts"
        artifacts.mkdir(exist_ok=True)
        receipt_path = artifacts / "optional-first-class-refresh.json"
        receipt_path.unlink(missing_ok=True)
        # Copied from the worktree with the rest; only this run's summary may be read below.
        document_summary = candidate / DOCUMENT_REFRESH_SUMMARY
        document_summary.unlink(missing_ok=True)
        node = _node_bin(env)
        # Document and OCR caches must outlive the slot that rsync rebuilds.
        documents_staging = scratch / "procurement-documents-staging"
        documents_staging.mkdir(exist_ok=True)
        saved = SavedSteps(context, workspace, "r2_gap_refresh", catch_up_tag=CATCH_UP_FOR_TAG, builds=False)
        progress = saved.directory if saved.enabled else scratch / OPTIONAL_REFRESH_PROGRESS
        if not saved.resuming:
            shutil.rmtree(progress, ignore_errors=True)
        # The refresh writes this journal. An earlier attempt's must not explain this one.
        (progress / "run.json").unlink(missing_ok=True)
        # The dependent read models are built and published by other steps. In
        # this private slot they were discarded, but one failing held back all
        # three datasets.
        refreshed = run("refresh", [
            node, "tools/first_class_refresh.mjs", "--run-due", "--skip-dependent-materializers",
            "--datasets", ",".join(OPTIONAL_REFRESH_DATASETS), "--receipt-out", str(receipt_path),
            "--progress-dir", str(progress), *(["--progress-revision", saved.commit] if saved.commit else []),
        ], 105 * 60, candidate, {**env, "CITYSCROLL_PROCUREMENT_DOCUMENTS_STAGING_DIR": str(documents_staging)})
        receipt = read_json_if_exists(receipt_path) or {}
        incomplete = receipt.get("status") != "succeeded"
        held, finished = _optional_refresh_outcome(receipt)
        if incomplete:
            detail = {
                "failed_commands": _unfinished_commands(receipt),
                "output_tail": _failed_output(receipt) or (refreshed.stderr_tail or refreshed.stdout_tail)[-1500:],
                "finished": ", ".join(sorted(finished)) or "none",
                "commands": _command_times(receipt.get("commands") or []),
            }
            if not finished:
                raise RefreshIncomplete(detail["failed_commands"])
        elif not receipt["commands"]:
            return MaterializeResult(metadata={"status": "not_due"})

        # An unfinished dataset may have left a half-written candidate. It keeps
        # its last verified files, and its release is not touched.
        held_release = {OPTIONAL_REFRESH_DATASETS[name] for name in held}
        held_paths = [path for row in catalog["datasets"] if row["dataset_id"] in held_release for path in row["paths"]]
        for path in held_paths:
            _remove_scratch_output(candidate, path)
        if prior in (Path("a"), Path("b")):
            verified_paths = [path for path in held_paths if (scratch / prior / path).exists()]
            if verified_paths:
                run("restore verified files", ["rsync", "-aR", *verified_paths, f"{candidate}/"], 5 * 60, scratch / prior, env)
        catalog["datasets"] = [row for row in catalog["datasets"] if row["dataset_id"] not in held_release]
        release_ids = release_ids - held_release
        registry = artifacts / "optional-publish-catalog.json"
        registry.write_text(json.dumps(catalog), encoding="utf-8")
        publication = artifacts / "optional-publish-receipt.json"
        publication.unlink(missing_ok=True)
        run("publish", [
            node, "tools/publish_data_release.mjs", *_r2_common_args(env, str(registry)),
            "--skip-group-members", "--receipt-out", str(publication),
        ], 15 * 60, candidate, env)
        published = read_json_if_exists(publication) or {}
        if {row["dataset_id"] for row in published.get("datasets", []) if not row.get("skipped")} != release_ids:
            raise ValueError("publication did not verify all optional datasets")
        next_active = scratch / "next-active"
        next_active.unlink(missing_ok=True)
        next_active.symlink_to(slot)
        next_active.replace(active)
        # Published work needs no saved copy, and must not stand in for the next one.
        for name in finished:
            shutil.rmtree(progress / "finished" / name, ignore_errors=True)
        if incomplete:
            command = "refresh"
            detail["published"] = ", ".join(sorted(finished))
            detail.update(_document_refresh_counts(document_summary))
            raise RefreshIncomplete(detail["failed_commands"])
        return MaterializeResult(metadata={
            "status": "published",
            "document_reader": _document_reader_used(document_summary),
            **_document_refresh_counts(document_summary),
            "commands": _command_times(receipt["commands"]),
        })
    except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired) as error:
        # A warning in the step log reached nobody. Nothing depends on this
        # step, so failing it reports the run as failed after the publications
        # before it have finished, and the run failure sensor notifies. The
        # last verified generation stays served.
        reason = str(error).splitlines()[0] if str(error) else type(error).__name__
        if command == "refresh" and not detail and progress is not None:
            # The runner was stopped before it could write its receipt.
            detail = _interrupted_refresh(progress)
            reason = detail.get("failed_commands") or reason
        context.log.error(f"Optional refresh gap at {command}: {error}")
        raise Failure(
            description=f"Optional refresh gap at {command}: {reason}",
            metadata={"status": "gap", "step": command, "reason": reason, "error_type": type(error).__name__, **detail},
            # A window that closed or a catalog that is wrong will not improve
            # in a minute. Anything after that may, and the retry is cheap.
            allow_retries=command != "schedule window" and cutoff - time.time() > OPTIONAL_REFRESH_RETRY_FLOOR_S,
        ) from error


class RefreshIncomplete(RuntimeError):
    """The refresh ended with datasets unfinished. The message names each command."""


def _optional_refresh_outcome(receipt: dict[str, Any]) -> tuple[set[str], set[str]]:
    """The datasets to hold back, and the newly finished ones to publish."""
    states = {row["id"]: row["status"] for row in receipt.get("artifacts") or []}
    if not states:  # nothing was due, or a receipt that does not say
        complete = receipt.get("status") == "succeeded"
        return (set(), set()) if complete else (set(OPTIONAL_REFRESH_DATASETS), set())
    done = {name for name, state in states.items() if state in ("finished", "resumed")}
    held: set[str] = set()
    for unit in OPTIONAL_REFRESH_UNITS:
        if unit & set(states) - done:
            held |= unit
    return held, done - held


def _remove_scratch_output(candidate: Path, path: str) -> None:
    target = candidate / path
    if target.is_dir() and not target.is_symlink():
        shutil.rmtree(target)
    else:
        target.unlink(missing_ok=True)


def _command_name(row: dict[str, Any]) -> str:
    return next((part for part in row.get("command") or [] if "/" in part), "unnamed command")


def _command_times(rows: list[dict[str, Any]]) -> str:
    """When each command ran, in order: `tools/x.mjs succeeded 17:02:11 to 17:05:01`."""
    lines = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        times = [str(row[name])[11:19] for name in ("started_at", "finished_at") if row.get(name)]
        lines.append(f'{_command_name(row)} {row.get("status")} {" to ".join(times)}'.strip())
    return "\n".join(lines)


def _failed_output(receipt: dict[str, Any]) -> str:
    """The last lines each failed command printed, under its name."""
    return "\n\n".join(
        f'{_command_name(row)}:\n{row["output_tail"].strip()[-1500:]}'
        for row in receipt.get("commands") or [] if isinstance(row, dict) and row.get("output_tail")
    )


def _interrupted_refresh(progress: Path) -> dict[str, Any]:
    """What a refresh that was stopped had done, from the journal it keeps."""
    rows = [row for row in (read_json_if_exists(progress / "run.json") or {}).get("commands") or [] if isinstance(row, dict)]
    stopped = [row for row in rows if row.get("status") == "running"]
    failed = [row for row in rows if row.get("status") == "failed"]
    if not rows:
        return {}
    named = [f'{_command_name(row)} was still running, started {row.get("started_at")}' for row in stopped]
    named += [f'{_command_name(row)} failed ({row.get("reason") or "exit " + str(row.get("exit_code"))})' for row in failed]
    detail = {"failed_commands": "; ".join(named) or "stopped between commands", "commands": _command_times(rows)}
    for row in stopped:
        try:
            with open(row["log"], "rb") as log:
                log.seek(max(0, os.fstat(log.fileno()).st_size - 1500))
                detail["output_tail"] = log.read().decode("utf-8", "replace")
        except (KeyError, OSError):
            detail["output_tail"] = "its log could not be read"
    return detail


def _unfinished_commands(receipt: dict[str, Any]) -> str:
    """Each command the refresh did not finish, and why, from its own receipt."""
    rows = []
    for row in receipt.get("commands") or []:
        if not isinstance(row, dict):
            rows.append(str(row)[:200])
            continue
        if row.get("status") == "succeeded":
            continue
        name = next((part for part in row.get("command") or [] if "/" in part), "unnamed command")
        if row.get("blocked_by"):
            why = f'waiting on {row["blocked_by"]}'
        else:
            why = row.get("reason") or f'exit {row.get("exit_code")}'
        rows.append(f'{name} {row.get("status")} ({why})')
    return "; ".join(rows) or "the receipt names no command"


def _document_reader_used(summary_path: Path) -> str:
    """Which document reader the bid-document refresh says it read with."""
    reader = (read_json_if_exists(summary_path) or {}).get("document_reader") or {}
    if not reader.get("name"):
        return "not recorded"
    return f'{reader["name"]} {reader.get("version")} ({reader.get("source")})'


def _document_refresh_counts(summary_path: Path) -> dict[str, Any]:
    """What the bid-document refresh read again and what it left, from its own summary.

    The summary file stays on the scheduler's work volume, where a remote
    session cannot read it, so the step's record carries the counts. A count
    the summary does not give as a number is left out, never recorded as zero.
    """
    summary = read_json_if_exists(summary_path)
    if not isinstance(summary, dict):
        return {}

    def count(value: Any) -> int | None:
        return value if isinstance(value, int) and not isinstance(value, bool) else None

    def number(name: str) -> int | None:
        return count(summary.get(name))

    counts: dict[str, Any] = {}
    for label, name in (
        ("documents_reread_from_cache", "rows_reread_from_cache"),
        ("documents_reread_from_fetch", "rows_reread_from_fetch"),
        ("documents_left_unread", "rows_left_unread"),
        ("document_failures", "failure_count"),
    ):
        if number(name) is not None:
            counts[label] = number(name)
    reasons = summary.get("rows_left_unread_reasons")
    if isinstance(reasons, dict):
        counted: dict[str, int] = {}
        for reason, value in sorted(reasons.items()):
            if (value_count := count(value)) is not None:
                counted[str(reason)] = value_count
        if counted:
            counts["documents_left_unread_reasons"] = counted
    rows = [row for row in summary.get("reread_left") or [] if isinstance(row, dict)]
    if rows:
        lines = [
            f'{row.get("rfp_id")}/{row.get("document_id")} {row.get("reason")}:{row.get("left")}'
            for row in rows[:DOCUMENT_ROWS_LISTED]
        ]
        if len(rows) > DOCUMENT_ROWS_LISTED:
            lines.append(f"and {len(rows) - DOCUMENT_ROWS_LISTED} more")
        counts["documents_left_unread_rows"] = "\n".join(lines)
    pages = {
        label: number(name) for label, name in (
            ("run", "ocr_pages_run"), ("failed", "ocr_pages_failed"), ("deferred", "ocr_pages_deferred"),
            ("given_up", "ocr_pages_given_up"), ("documents_pending", "ocr_documents_pending"),
        ) if number(name) is not None
    }
    if pages:
        counts["document_ocr_pages"] = pages
    return counts


def _forward_retirement_decision(env: dict[str, str]) -> str:
    """Hand a configured retirement decision path to the delivery tail's gate.

    The gate alone decides whether the decision is verified; this only settles
    what it is asked to read. A blank value is removed so the tail keeps its
    shipped default, and a home-relative path is expanded because an
    environment file is not read by a shell. A path that is still relative is
    resolved by the gate against the checkout it runs from.
    """
    configured = env.get(RETIREMENT_DECISION_ENV, "").strip()
    if not configured:
        env.pop(RETIREMENT_DECISION_ENV, None)
        return "unset"
    env[RETIREMENT_DECISION_ENV] = str(Path(configured).expanduser())
    return "configured"


def _browser_python_home(env: dict[str, str]) -> Path:
    """Where `make setup-a11y` installs the shared browser Python environment."""
    configured = env.get("CROL_A11Y_VENV", "").strip()
    if configured:
        return Path(configured).expanduser()
    data_home = env.get("XDG_DATA_HOME", "").strip() or str(Path(env.get("HOME", "~")).expanduser() / ".local/share")
    return Path(data_home) / "cityscroll/a11y-python"


def _browser_python_bin(env: dict[str, str], workspace: Path) -> Path:
    """Return the directory of a `python3` that can open the capture browser.

    The rebuild's capture steps and the site test family start `python3`. On a
    host whose first `python3` has no browser driver they fail after the whole
    acquisition has run, so the delivery checks the shared environment first.
    """
    bin_dir = _browser_python_home(env) / "bin"
    python = bin_dir / "python3"
    if not python.is_file():
        raise RuntimeError(f"the shared browser Python environment is not installed at {bin_dir.parent}")
    try:
        probe = run_step([str(python), "-c", BROWSER_RUNTIME_PROBE], cwd=workspace, env=env, timeout_s=120, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise RuntimeError(f"{python} could not be started ({type(error).__name__})") from error
    if probe.returncode:
        lines = probe.stderr_tail.strip().splitlines()
        raise RuntimeError(f"{python} cannot open Chromium: {lines[-1] if lines else f'exit {probe.returncode}'}")
    return bin_dir


def _missed_delivery(context, description: str, metadata: dict[str, Any]) -> Failure:
    """A scheduled delivery that opened no complete data pull request.

    A warning in the step log reached nobody: five nights passed without a
    delivery while every run was recorded as a success. This job holds only
    the delivery stages, so failing one fails only this run, and the run
    failure sensor notifies.
    """
    context.log.error(description)
    return Failure(description=description, metadata=metadata, allow_retries=False)


def _run_warehouse_data_pr_stage(context: AssetExecutionContext, stage: str) -> MaterializeResult:
    """Run one stage of the delivery tail: acquire, verify or deliver."""
    tags = context.run.tags
    date = tags.get(WAREHOUSE_DATA_PR_DATE_TAG)
    if not date:
        return MaterializeResult(metadata={"status": "not_scheduled", "stage": stage})
    try:
        remaining = float(tags.get(OPTIONAL_REFRESH_CUTOFF_TAG, "0")) - time.time()
    except ValueError:
        remaining = 0.0
    if not math.isfinite(remaining) or remaining <= 0:
        raise _missed_delivery(
            context,
            f"The {date} warehouse data pull request started after its window closed.",
            {"status": "window_expired", "stage": stage},
        )
    decision = "unset"
    try:
        env = build_refresh_env({
            "CITYSCROLL_REPO": str(resolve_base_repo()),
            "FIRST_CLASS_REFRESH_STEP_TIMEOUT_MS": str(75 * 60 * 1000),
        })
        decision = _forward_retirement_decision(env)
        workspace = resolve_staging_workspace()
        try:
            env[REBUILD_PYTHON_BIN_ENV] = str(_browser_python_bin(env, workspace))
        except RuntimeError as error:
            raise _missed_delivery(
                context,
                f"The warehouse data pull request did not start: {error}. "
                "Run 'make setup-a11y' on the scheduler host.",
                {
                    "status": "gap", "stage": stage, "reason": "browser_runtime_unavailable",
                    "retirement_decision": decision,
                },
            ) from error
        _require_owner_epoch(workspace, env, "publish")
        env[WAREHOUSE_DATA_PR_STAGE_ENV] = stage
        result = run_step(
            ["bash", "ops/dagster/warehouse-data-pr.sh", date, str(workspace.with_name(workspace.name + "-data-pr"))],
            cwd=workspace,
            env=env,
            timeout_s=min(WAREHOUSE_DATA_PR_BUDGET_S, remaining),
            kill_process_group=True,
            check=False,
        )
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        reason = str(error).splitlines()[0] if str(error) else type(error).__name__
        output = getattr(error, "stderr_tail", "") or getattr(error, "stdout_tail", "")
        raise _missed_delivery(
            context,
            f"Warehouse data pull request stopped: {reason}",
            {
                "status": "gap", "stage": stage, "reason": reason, "error_type": type(error).__name__,
                "retirement_decision": decision,
                **({"output_tail": output[-1500:]} if output else {}),
            },
        ) from error
    if result.returncode:
        # The tail also exits nonzero after opening a pull request that leaves
        # a dataset on its prior generation. Either way a due output is missing.
        context.log.error(f"Warehouse data pull request exited {result.returncode}: {result.stderr_tail}")
        if result.stdout_tail.strip():
            context.log.error(
                f"Warehouse data pull request stdout tail (exit {result.returncode}): {result.stdout_tail}"
            )
        lines = result.stderr_tail.strip().splitlines()
        metadata = {
            "status": "gap", "stage": stage, "exit_code": result.returncode, "retirement_decision": decision,
            "output_tail": result.stderr_tail[-1500:],
        }
        if result.stdout_tail.strip():
            metadata["stdout_tail"] = result.stdout_tail[-1500:]
        raise _missed_delivery(
            context,
            f"Warehouse data pull request exited {result.returncode}: {lines[-1] if lines else 'no error output'}",
            metadata,
        )
    context.log.info(result.stdout_tail)
    retired = WAREHOUSE_DATA_PR_RETIRED_MARKER in result.stdout_tail.splitlines()
    return MaterializeResult(metadata={
        "status": "completed",
        "stage": stage,
        "retirement_decision": decision,
        "retirement": "deactivated" if retired else "retained",
    })


def _continue_warehouse_data_pr(
    context: AssetExecutionContext, upstream: AssetsDefinition, stage: str,
) -> MaterializeResult:
    """Run a later stage, unless this run's earlier stage found the trigger retired.

    A run launched on the later stages alone has no earlier stage to read. The
    tail itself refuses when there is nothing to continue.
    """
    recorded = _metadata_from_this_run(context, upstream)
    if recorded and recorded.get("retirement") == "deactivated":
        return MaterializeResult(metadata={"status": "retired", "retirement": "deactivated", "stage": stage})
    return _run_warehouse_data_pr_stage(context, stage)


@asset(
    group_name="publish",
    retry_policy=RetryPolicy(max_retries=0),
    description="Acquire the due warehouse datasets and record them for the later delivery stages.",
)
def warehouse_data_pr_acquire(context: AssetExecutionContext) -> MaterializeResult:
    return _run_warehouse_data_pr_stage(context, "acquire")


@asset(
    group_name="publish",
    deps=[warehouse_data_pr_acquire],
    retry_policy=RetryPolicy(max_retries=0),
    description="Rebuild the committed read models from the recorded acquisition and run the checks.",
)
def warehouse_data_pr_verify(context: AssetExecutionContext) -> MaterializeResult:
    return _continue_warehouse_data_pr(context, warehouse_data_pr_acquire, "verify")


@asset(
    group_name="publish",
    deps=[warehouse_data_pr_verify],
    retry_policy=RetryPolicy(max_retries=0),
    description="Commit and push the verified warehouse outputs and open the data pull request.",
)
def warehouse_data_pr(context: AssetExecutionContext) -> MaterializeResult:
    return _continue_warehouse_data_pr(context, warehouse_data_pr_verify, "deliver")


@asset_check(
    asset=cohort_procurement,
    description="Verify active R2 procurement release group money-award-links age against the 36h data-plane SLO.",
)
def check_procurement_freshness_slo(context: AssetCheckExecutionContext) -> AssetCheckResult:
    req = urllib.request.Request(
        PROCUREMENT_HEAD_URL,
        headers={"Accept": "application/json", "User-Agent": "CityScrollDagster/1.0"},
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        head = json.loads(resp.read().decode("utf-8"))
    group_id = head.get("group_id")
    if not group_id:
        return AssetCheckResult(
            passed=False,
            severity=AssetCheckSeverity.ERROR,
            metadata={"reason": MetadataValue.text("head.json missing group_id")},
        )

    desc_url = f"{PROCUREMENT_ORIGIN.rstrip('/')}/data/releases/procurement/{group_id}/descriptor.json"
    desc_req = urllib.request.Request(
        desc_url,
        headers={"Accept": "application/json", "User-Agent": "CityScrollDagster/1.0"},
    )
    with urllib.request.urlopen(desc_req, timeout=15) as resp:
        desc = json.loads(resp.read().decode("utf-8"))

    now = _dt.datetime.now(_dt.timezone.utc)
    members = {m["dataset_id"]: m for m in desc.get("members", []) if "dataset_id" in m}
    award_links = members.get("money-award-links") or {}
    observed_raw = award_links.get("observed_at")
    if not observed_raw:
        return AssetCheckResult(
            passed=False,
            severity=AssetCheckSeverity.ERROR,
            metadata={"group_id": MetadataValue.text(group_id), "reason": MetadataValue.text("missing observed_at")},
        )
    observed = _dt.datetime.fromisoformat(observed_raw.replace("Z", "+00:00"))
    age_hours = round((now - observed).total_seconds() / 3600.0, 2)
    passed = age_hours <= 36.0
    severity = AssetCheckSeverity.WARN if age_hours <= 48.0 else AssetCheckSeverity.ERROR
    return AssetCheckResult(
        passed=passed,
        severity=severity,
        metadata={
            "group_id": MetadataValue.text(group_id),
            "money_award_links_observed_at": MetadataValue.text(observed_raw),
            "age_hours": MetadataValue.float(age_hours),
            "slo_hours": MetadataValue.float(36.0),
        },
    )
