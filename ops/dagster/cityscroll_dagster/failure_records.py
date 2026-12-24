"""One plain record of every failed scheduled run: what failed, when and why.

Dagster keeps this in its event log, one click per step. An alert used to carry
only the names of the failed steps. The run failure sensor builds this record
for every job in every code location, so a step that raises a bare error is
still reported with its command, its exit code and the last lines it printed.

    python -m cityscroll_dagster.failure_records          the latest failures
    python -m cityscroll_dagster.failure_records RUN_ID   one record in full
"""
from __future__ import annotations

import datetime as dt
import json
import os
import re
import signal
import sys
from pathlib import Path
from typing import Any, Mapping

from dagster import DagsterEventType, DagsterInstance

SCHEMA = "cityscroll.scheduled_run_failure.v1"
RECORD_DIR_ENV = "CITYSCROLL_FAILURE_RECORD_DIR"
RECORDS_KEPT = 500
# Credentials can appear in a command line or in a publisher's error text.
_NAME = r"[\w-]*(?:(?:api|access|private|secret|admin|signing|encryption)[_-]?key|token|secret|passw(?:or)?d|credential|signature)[\w-]*"
_SECRET = re.compile(
    rf"""(?ix)
    (authorization\\*["']?\s*[:=]\s*\\*["']?(?:[a-z]+\s+)?  # Authorization: Bearer x
    |\bbearer\s+
    |--{_NAME}\s+                                             # --token x
    |{_NAME}\\*["']?\s*[=:]\s*\\*["']?                       # token=x, "token": "x"
    |://[^\s/:@]*:(?=[^\s/@]+@))                             # https://user:x@host
    [^\s"'&,;@\\]+"""
)
# Tokens that are recognisable without a name beside them.
_TOKEN = re.compile(r"\b(?:gh[opsur]_\w{16,}|github_pat_\w{16,}|sk-[\w-]{16,}|AKIA[0-9A-Z]{12,}|eyJ[\w-]{8,}\.[\w-]+\.[\w-]+)")
_SECRET_OPTION = re.compile(rf"(?i)--{_NAME}")
_STEP_STATES = {
    DagsterEventType.STEP_START: "running",
    DagsterEventType.STEP_UP_FOR_RETRY: "retrying",
    DagsterEventType.STEP_RESTARTED: "running",
    DagsterEventType.STEP_SUCCESS: "succeeded",
    DagsterEventType.STEP_FAILURE: "failed",
    DagsterEventType.STEP_SKIPPED: "skipped",
}


def redact(text: str) -> str:
    return _TOKEN.sub("[redacted]", _SECRET.sub(lambda match: f"{match.group(1)}[redacted]", text))


def redact_all(value: Any) -> Any:
    """Redact every string inside a value, before it is written as JSON."""
    if isinstance(value, str):
        return redact(value)
    if isinstance(value, Mapping):
        return {
            str(name): "[redacted]" if isinstance(item, str) and re.fullmatch(f"(?i){_NAME}", str(name)) else redact_all(item)
            for name, item in value.items()
        }
    if isinstance(value, (list, tuple)):
        previous = [None, *value]
        return [
            "[redacted]" if isinstance(before, str) and _SECRET_OPTION.fullmatch(before) else redact_all(item)
            for before, item in zip(previous, value)
        ]
    return value


def record_dir() -> Path:
    configured = os.environ.get(RECORD_DIR_ENV, "").strip()
    if configured:
        return Path(configured).expanduser()
    home = os.environ.get("DAGSTER_HOME", "").strip()
    return (Path(home) if home else Path.home() / ".local/state/cityscroll-dagster") / "failure-records"


def _iso(timestamp: float) -> str:
    return dt.datetime.fromtimestamp(timestamp, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _error_chain(error: Any) -> list[str]:
    """Each error from the step's own down to the first cause, without traces."""
    found = []
    while error is not None:
        message = (error.message or "").strip()
        if message and message not in found:
            found.append(message)
        error = error.cause
    return found


def _last_line(text: str) -> str:
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    errors = [line for line in lines if re.search(r"error|failed|refus|denied|timed out|cannot", line, re.I)]
    return (errors or lines or [""])[-1]


_COMMAND_FAILED = re.compile(r"(?:[\w.]+: )?Command failed \(exit (-?\d+), ([\d.]+)s\): (.+)")
_COMMAND_LIMIT = re.compile(r"(?:[\w.]+: )?Command stopped at its (\d+) second limit: (.+)")


def _script(command: str) -> str:
    """The program a person would look for, without its options or folders above the repository."""
    words = command.split()
    path = next((word for word in words if re.search(r"\.(?:m?js|cjs|py|sh)$", word)), words[0] if words else "a command")
    return "/".join(path.split("/")[-2:])


def _plain(reason: str) -> str:
    """Say what a failed command was and how it ended. The full command stays in the detail."""
    line = (reason.splitlines() or [""])[0]
    if failed := _COMMAND_FAILED.fullmatch(line):
        code, seconds, command = int(failed[1]), failed[2], failed[3]
        if code >= 0:
            return f"{_script(command)} failed (exit {code}) after {seconds} seconds"
        try:
            name = signal.Signals(-code).name
        except ValueError:
            name = f"signal {-code}"
        return f"{_script(command)} was stopped by {name} after {seconds} seconds"
    if limit := _COMMAND_LIMIT.fullmatch(line):
        return f"{_script(limit[2])} was stopped at its {limit[1]} second limit"
    return line


def _printed(detail: str) -> str:
    """A failed command's own output, without the lines this package put around it."""
    return "\n".join(
        line for line in detail.splitlines()
        if line not in ("stderr tail:", "stdout tail:") and not _COMMAND_FAILED.fullmatch(line) and not _COMMAND_LIMIT.fullmatch(line)
    )


def _step_failure(event: Any) -> dict[str, Any]:
    data = event.step_failure_data
    chain = _error_chain(data.error)
    user = data.user_failure_data
    metadata = {name: value.value for name, value in ((user.metadata if user else None) or {}).items()}
    description = (user.description if user else None) or ""
    # Dagster wraps a step's error in ones that only name the step or the retry
    # count. The error the step raised is underneath.
    causes = [
        text for text in chain
        if not text.startswith(("dagster._core.errors.DagsterExecutionStepExecutionError", "Exceeded max_retries"))
    ]
    reason = description or (causes[-1] if causes else "") or event.message or "no error was recorded"
    return {
        "reason": _plain(redact(reason))[:600],
        "detail": redact("\n".join(causes))[-6000:],
        "metadata": redact_all(metadata),
    }


def failed_builders(instance: DagsterInstance, run_id: str) -> list[dict[str, Any]]:
    """Builders that failed inside a step that went on without them."""
    rows = []
    for entry in instance.all_logs(run_id, of_type={DagsterEventType.ASSET_MATERIALIZATION}):
        event = entry.dagster_event
        metadata = event.step_materialization_data.materialization.metadata
        failures = metadata["failures"].value if "failures" in metadata else None
        for failure in failures if isinstance(failures, list) else []:
            rows.append(redact_all({
                "step": event.step_key,
                "script": failure.get("script"),
                "exit_code": failure.get("returncode"),
                "output_tail": failure.get("stderr_tail") or "",
                "ended_at": _iso(entry.timestamp),
            }))
    return rows


def _never_started(instance: DagsterInstance, run: Any, seen: set[str]) -> list[str]:
    """Steps the run planned and never reached. They leave no event."""
    snapshot_id = getattr(run, "execution_plan_snapshot_id", None)
    if not snapshot_id:
        return []
    planned = instance.get_execution_plan_snapshot(snapshot_id).step_keys_to_execute
    return [key for key in planned if key not in seen]


def build_failure_record(instance: DagsterInstance, run: Any, message: str = "") -> dict[str, Any]:
    steps: dict[str, dict[str, Any]] = {}
    for entry in instance.all_logs(run.run_id, of_type=set(_STEP_STATES)):
        event = entry.dagster_event
        if event is None or not event.step_key:
            continue
        step = steps.setdefault(event.step_key, {"step": event.step_key, "attempts": 0})
        step["status"] = _STEP_STATES[event.event_type]
        if event.event_type in (DagsterEventType.STEP_START, DagsterEventType.STEP_RESTARTED):
            step["attempts"] += 1
            step["started_at"] = _iso(entry.timestamp)
            step["_from"] = entry.timestamp
        elif "_from" in step:
            step["ended_at"] = _iso(entry.timestamp)
            step["seconds"] = round(entry.timestamp - step["_from"], 1)
        if event.event_type == DagsterEventType.STEP_FAILURE:
            step.update(_step_failure(event))
        elif event.event_type == DagsterEventType.STEP_UP_FOR_RETRY:
            chain = _error_chain(event.step_retry_data.error)
            step.setdefault("earlier_attempts", []).append(
                {"ended_at": _iso(entry.timestamp), "reason": _plain(redact(chain[-1]))[:600] if chain else ""}
            )
    for step in steps.values():
        step.pop("_from", None)
        if step["status"] in ("running", "retrying"):
            step["status"] = "stopped"
            step["reason"] = "the run ended while this step was running"
    rows = list(steps.values())
    stats = instance.get_run_stats(run.run_id)
    # A run that never started a step still has a reason: the scheduler's own.
    record = {
        "schema": SCHEMA,
        "job": run.job_name,
        "run_status": run.status.value,
        "run_id": run.run_id,
        "schedule": (run.tags or {}).get("dagster/schedule_name"),
        "started_at": _iso(stats.start_time) if stats.start_time else None,
        "failed_at": _iso(stats.end_time) if stats.end_time else None,
        "failed": [row for row in rows if row["status"] in ("failed", "stopped")],
        "finished": [row["step"] for row in rows if row["status"] == "succeeded"],
        "not_run": [row["step"] for row in rows if row["status"] == "skipped"] + _never_started(instance, run, set(steps)),
        "run_message": redact(message.strip().splitlines()[0])[:600] if message.strip() else "",
        "failed_builders": failed_builders(instance, run.run_id),
        "steps": rows,
    }
    return record


def summary(record: Mapping[str, Any]) -> str:
    """One line a person can act on without opening the run."""
    failed = record["failed"]
    builders = [
        f"{row['script']} failed at {row['ended_at']} (exit {row['exit_code']}): {_last_line(row['output_tail'])[:200]}"
        for row in record.get("failed_builders") or []
    ]
    if builders and not failed and record.get("run_status") == "SUCCESS":
        return f"{record['job']} finished without part of its data. {'; '.join(builders)}"[:900]
    if not failed:
        what = record["run_message"] or "the run failed before any step started"
        return f"{record['job']} failed at {record['failed_at']}: {what}"
    first = failed[0]
    reason = first.get("reason") or "no error was recorded"
    detail = str(first.get("detail") or "")
    tail = _last_line(str(first.get("metadata", {}).get("output_tail") or _printed(detail)))
    if tail and tail not in reason:
        reason = f"{reason[:290]} | {tail[:200]}"
    elif not tail and detail != _printed(detail):
        reason = f"{reason} and printed nothing"
    more = f" (+{len(failed) - 1} more failed)" if len(failed) > 1 else ""
    when = first.get("ended_at") or record["failed_at"]
    also = f" Also: {'; '.join(builders)}"[:400] if builders else ""
    return f"{record['job']} / {first['step']} failed at {when}: {reason[:500]}{more}{also}"


def write_failure_record(record: Mapping[str, Any], directory: Path | None = None) -> Path:
    directory = directory or record_dir()
    directory.mkdir(parents=True, exist_ok=True)
    stamp = re.sub(r"[^0-9TZ]", "", str(record.get("failed_at") or "unknown"))
    path = directory / f"{stamp}-{record['job']}-{record['run_id'][:8]}.json"
    pending = path.with_suffix(".next")
    pending.write_text(json.dumps(record, indent=2, default=str) + "\n", encoding="utf-8")
    pending.replace(path)
    for old in sorted(directory.glob("*.json"))[:-RECORDS_KEPT]:
        old.unlink(missing_ok=True)
    return path


def main(argv: list[str]) -> int:
    paths = sorted(record_dir().glob("*.json"), reverse=True)
    if argv:
        matches = [path for path in paths if path.stem.endswith(argv[0][:8])]
        if not matches:
            print(f"No failure record for run {argv[0]}", file=sys.stderr)
            return 1
        print(matches[0].read_text(encoding="utf-8"), end="")
        return 0
    for path in paths[:20]:
        print(summary(json.loads(path.read_text(encoding="utf-8"))))
    if not paths:
        print("No failed run is recorded.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
