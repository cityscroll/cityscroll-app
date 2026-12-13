#!/usr/bin/env python3
"""Select one Unit-family timing receipt per family for this workflow run.

Partial reruns upload a new artifact per attempt. The aggregate must keep
those attempts distinct, then choose the latest eligible receipt for each
family. A newer attempt that started and produced no receipt is a gap: an
older receipt must not fill it in.
"""
from __future__ import annotations

import argparse
import json
import os
import statistics
import sys
import time
from dataclasses import dataclass
from pathlib import Path

SCHEMA_TIMING = "cityscroll.unit-family-timing.v1"
SCHEMA_STARTED = "cityscroll.unit-family-started.v1"
FAMILIES = (
    "static-standards",
    "site-node-1",
    "site-node-2",
    "site-node-3",
    "site-node-4",
    "contract",
    "worker",
)
MAX_FILE_BYTES = 4096
MAX_ATTEMPT = 30
MAX_RUN_ID_DIGITS = 20
# Runners skew a little. A receipt stamped after this window is future data.
FUTURE_SKEW_SECONDS = 300
TIMING_FIELDS = {
    "schema",
    "family",
    "run_id",
    "run_attempt",
    "head_sha",
    "started_epoch",
    "finished_epoch",
    "duration_seconds",
}
STARTED_FIELDS = {
    "schema",
    "family",
    "run_id",
    "run_attempt",
    "head_sha",
    "started_epoch",
}


class TimingError(Exception):
    """A receipt set that must not be reported as a successful measurement."""


@dataclass(frozen=True)
class Record:
    kind: str
    family: str
    attempt: int
    run_id: str
    head_sha: str
    started_epoch: int
    finished_epoch: int | None
    duration_seconds: int | None
    path: Path


def parse_run_id(value: str) -> str:
    if not value.isdigit() or value.startswith("0") and len(value) > 1:
        raise TimingError(f"run id is not a decimal workflow run: {value}")
    if not value or len(value) > MAX_RUN_ID_DIGITS:
        raise TimingError(f"run id is not a decimal workflow run: {value}")
    return value


def parse_attempt(value: str) -> int:
    if not value.isdigit() or (len(value) > 1 and value.startswith("0")):
        raise TimingError(f"attempt is not an eligible positive integer: {value}")
    attempt = int(value)
    if attempt < 1 or attempt > MAX_ATTEMPT:
        raise TimingError(f"attempt is outside 1..{MAX_ATTEMPT}: {value}")
    return attempt


def parse_head(value: str) -> str:
    if len(value) != 40 or any(char not in "0123456789abcdef" for char in value):
        raise TimingError(f"head is not a 40-character lowercase sha: {value}")
    return value


def parse_epoch(value: str, label: str) -> int:
    if not value.isdigit() or (len(value) > 1 and value.startswith("0")):
        raise TimingError(f"{label} is not a nonnegative integer: {value}")
    return int(value)


def _require_int(value: object, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise TimingError(f"{label} is not an integer")
    return value


def _parse_artifact_name(name: str, kind: str) -> tuple[str, str, int]:
    marker = "-timing-" if kind == "timing" else "-started-"
    prefix = "unit-family-"
    if not name.startswith(prefix) or marker not in name:
        raise TimingError(f"foreign {kind} artifact name: {name}")
    family, rest = name[len(prefix):].split(marker, 1)
    if family not in FAMILIES:
        raise TimingError(f"foreign {kind} artifact name: {name}")
    run_id, separator, attempt_text = rest.rpartition("-")
    if separator != "-":
        raise TimingError(f"foreign {kind} artifact name: {name}")
    try:
        parsed_run = parse_run_id(run_id)
        attempt = parse_attempt(attempt_text)
    except TimingError as exc:
        raise TimingError(f"foreign {kind} artifact name: {name}") from exc
    return family, parsed_run, attempt


def _read_json(path: Path, label: str) -> dict:
    if path.is_symlink() or not path.is_file():
        raise TimingError(f"corrupt {label}: refusing {path.name}")
    with path.open("rb") as handle:
        raw = handle.read(MAX_FILE_BYTES + 1)
    if len(raw) > MAX_FILE_BYTES:
        raise TimingError(f"corrupt {label}: {path.name} exceeds {MAX_FILE_BYTES} bytes")
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise TimingError(f"corrupt {label}: {path.name} is not utf-8 json") from exc
    if not isinstance(payload, dict):
        raise TimingError(f"corrupt {label}: {path.name} is not a json object")
    return payload


def _check_clock(started: int, finished: int | None, now: int, label: str) -> None:
    if started < 0:
        raise TimingError(f"corrupt {label}: started_epoch is negative")
    latest = finished if finished is not None else started
    if latest < started:
        raise TimingError(f"corrupt {label}: finished_epoch precedes started_epoch")
    if started > now + FUTURE_SKEW_SECONDS or latest > now + FUTURE_SKEW_SECONDS:
        raise TimingError(f"future {label}: timestamp is after the aggregate clock")


def _load_record(
    directory: Path,
    kind: str,
    expected_run_id: str,
    expected_head: str,
    current_attempt: int,
    now: int,
) -> Record:
    family, run_id, attempt = _parse_artifact_name(directory.name, kind)
    label = f"{kind} receipt {directory.name}"
    if run_id != expected_run_id:
        raise TimingError(f"foreign {label}: run {run_id} is outside this workflow run")
    if attempt > current_attempt:
        raise TimingError(
            f"future {label}: attempt {attempt} is after current attempt {current_attempt}"
        )
    entries = list(directory.iterdir())
    for entry in entries:
        if entry.is_symlink():
            raise TimingError(f"corrupt {label}: refusing {entry.name}")
    if any(not entry.is_file() for entry in entries):
        raise TimingError(f"corrupt {label}: artifact contents are not a single receipt file")
    expected_name = f"{family}.timing.json" if kind == "timing" else "started.json"
    if len(entries) != 1 or entries[0].name != expected_name:
        raise TimingError(f"corrupt {label}: expected exactly {expected_name}")
    payload = _read_json(entries[0], label)
    expected_fields = TIMING_FIELDS if kind == "timing" else STARTED_FIELDS
    if set(payload) != expected_fields:
        raise TimingError(f"corrupt {label}: fields do not match the schema")
    schema = SCHEMA_TIMING if kind == "timing" else SCHEMA_STARTED
    if payload["schema"] != schema:
        raise TimingError(f"corrupt {label}: schema is not {schema}")
    if payload["family"] != family:
        raise TimingError(f"corrupt {label}: family does not match the artifact name")
    if not isinstance(payload["run_id"], str) or payload["run_id"] != run_id:
        raise TimingError(f"corrupt {label}: run_id does not match the artifact name")
    json_attempt = _require_int(payload["run_attempt"], "run_attempt")
    if json_attempt != attempt:
        raise TimingError(f"corrupt {label}: run_attempt does not match the artifact name")
    if not isinstance(payload["head_sha"], str):
        raise TimingError(f"corrupt {label}: head_sha is not a string")
    try:
        head = parse_head(payload["head_sha"])
    except TimingError as exc:
        raise TimingError(f"corrupt {label}: head_sha is not a lowercase sha") from exc
    if head != expected_head:
        raise TimingError(f"foreign {label}: head {head} is outside this workflow head")
    started = _require_int(payload["started_epoch"], "started_epoch")
    finished = None
    duration = None
    if kind == "timing":
        finished = _require_int(payload["finished_epoch"], "finished_epoch")
        duration = _require_int(payload["duration_seconds"], "duration_seconds")
        if duration < 0 or finished - started != duration:
            raise TimingError(f"corrupt {label}: duration_seconds does not match the epochs")
    _check_clock(started, finished, now, label)
    return Record(
        kind=kind,
        family=family,
        attempt=attempt,
        run_id=run_id,
        head_sha=head,
        started_epoch=started,
        finished_epoch=finished,
        duration_seconds=duration,
        path=entries[0],
    )


def _child_directories(root: Path, kind: str, current_attempt: int) -> list[Path]:
    if root.is_symlink() or not root.is_dir():
        raise TimingError(f"missing {kind} directory: {root}")
    cap = len(FAMILIES) * current_attempt
    children: list[Path] = []
    for child in root.iterdir():
        if child.is_symlink() or not child.is_dir():
            raise TimingError(f"refusing unexpected entry in {kind} directory: {child.name}")
        children.append(child)
        if len(children) > cap:
            raise TimingError(f"refusing to read an unbounded {kind} artifact set")
    return sorted(children, key=lambda path: path.name)


def load_records(
    root: Path,
    kind: str,
    expected_run_id: str,
    expected_head: str,
    current_attempt: int,
    now: int,
) -> dict[tuple[str, int], Record]:
    found: dict[tuple[str, int], Record] = {}
    for directory in _child_directories(root, kind, current_attempt):
        record = _load_record(
            directory, kind, expected_run_id, expected_head, current_attempt, now
        )
        key = (record.family, record.attempt)
        if key in found:
            raise TimingError(f"duplicate {kind} receipt for {record.family} attempt {record.attempt}")
        found[key] = record
    return found


def merged_coverage(intervals: list[tuple[int, int]]) -> int:
    ordered = sorted(intervals)
    if not ordered:
        return 0
    total = 0
    start, end = ordered[0]
    for next_start, next_end in ordered[1:]:
        if next_start <= end:
            end = max(end, next_end)
            continue
        total += end - start
        start, end = next_start, next_end
    return total + end - start


def select_records(
    timing: dict[tuple[str, int], Record],
    started: dict[tuple[str, int], Record],
) -> list[Record]:
    selected: list[Record] = []
    for family in FAMILIES:
        witnessed = sorted(attempt for fam, attempt in started if fam == family)
        received = sorted(attempt for fam, attempt in timing if fam == family)
        for attempt in received:
            witness = started.get((family, attempt))
            if witness is None:
                raise TimingError(
                    f"corrupt timing receipt for {family} attempt {attempt}: missing start witness"
                )
            receipt = timing[(family, attempt)]
            if receipt.started_epoch != witness.started_epoch:
                raise TimingError(
                    f"corrupt timing receipt for {family} attempt {attempt}: "
                    "started_epoch does not match the witness"
                )
        if not witnessed:
            raise TimingError(f"missing receipt for {family}")
        latest = witnessed[-1]
        if (family, latest) not in timing:
            older = [attempt for attempt in received if attempt < latest]
            if older:
                raise TimingError(
                    f"{family} attempt {latest} produced no receipt; "
                    f"refusing stale attempt {older[-1]}"
                )
            raise TimingError(f"missing receipt for {family} attempt {latest}")
        selected.append(timing[(family, latest)])
    return selected


def report(selected: list[Record], seen: int, witnesses: int) -> str:
    spans = [record.duration_seconds for record in selected]
    if any(span is None for span in spans):
        raise TimingError("corrupt timing receipt: duration is missing")
    durations = [int(span) for span in spans]
    intervals = [
        (record.started_epoch, int(record.finished_epoch))
        for record in selected
    ]
    wall = max(end for _, end in intervals) - min(start for start, _ in intervals)
    active = merged_coverage(intervals)
    idle = wall - active
    if idle < 0 or wall < 0:
        raise TimingError("corrupt timing receipt: wall span is negative")
    chosen = ", ".join(
        f"{record.family}@{record.attempt}" for record in sorted(selected, key=lambda item: item.family)
    )
    median = statistics.median(durations)
    return "\n".join((
        (
            f"Unit family timing receipts: seen={seen} selected={len(selected)} "
            f"superseded={seen - len(selected)} witnesses={witnesses}."
        ),
        (
            f"Unit family wall span: {wall}s; retry idle gap: {idle}s; "
            f"family p50={median:.1f}s, p95={max(durations):.1f}s."
        ),
        f"selected {chosen}",
    ))


def _summary_is_inside(summary: Path, root: Path) -> bool:
    resolved = summary.resolve()
    artifact_root = root.resolve()
    return resolved == artifact_root or artifact_root in resolved.parents


def aggregate(
    timings: Path,
    started: Path,
    run_id: str,
    run_attempt: int,
    head_sha: str,
    summary: Path,
    now: int,
) -> str:
    if _summary_is_inside(summary, timings) or _summary_is_inside(summary, started):
        raise TimingError("refusing to write the summary into an artifact directory")
    timing_records = load_records(timings, "timing", run_id, head_sha, run_attempt, now)
    started_records = load_records(started, "started", run_id, head_sha, run_attempt, now)
    selected = select_records(timing_records, started_records)
    message = report(selected, len(timing_records), len(started_records))
    if not summary.parent.is_dir():
        raise TimingError(f"summary directory is missing: {summary.parent}")
    with summary.open("a", encoding="utf-8") as handle:
        handle.write("### Unit family timing\n\n")
        handle.write(message)
        handle.write("\n")
    return message


def _write_new(path: Path, payload: dict) -> None:
    if path.exists() or path.is_symlink():
        raise TimingError(f"refusing to overwrite {path}")
    if not path.parent.is_dir() or path.parent.is_symlink():
        raise TimingError(f"output directory is missing: {path.parent}")
    data = (json.dumps(payload, indent=2, sort_keys=True) + "\n").encode("utf-8")
    if len(data) > MAX_FILE_BYTES:
        raise TimingError("receipt exceeds the size bound")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
    try:
        os.write(fd, data)
    finally:
        os.close(fd)


def write_started(path: Path, family: str, run_id: str, attempt: int, head: str, started: int, now: int) -> None:
    if family not in FAMILIES:
        raise TimingError(f"family is not a Unit family: {family}")
    _check_clock(started, None, now, "started receipt")
    _write_new(path, {
        "schema": SCHEMA_STARTED,
        "family": family,
        "run_id": run_id,
        "run_attempt": attempt,
        "head_sha": head,
        "started_epoch": started,
    })


def write_receipt(
    path: Path,
    family: str,
    run_id: str,
    attempt: int,
    head: str,
    started: int,
    finished: int,
    now: int,
) -> None:
    if family not in FAMILIES:
        raise TimingError(f"family is not a Unit family: {family}")
    duration = finished - started
    if duration < 0:
        raise TimingError("corrupt timing receipt: finished_epoch precedes started_epoch")
    _check_clock(started, finished, now, "timing receipt")
    _write_new(path, {
        "schema": SCHEMA_TIMING,
        "family": family,
        "run_id": run_id,
        "run_attempt": attempt,
        "head_sha": head,
        "started_epoch": started,
        "finished_epoch": finished,
        "duration_seconds": duration,
    })


def _command_aggregate(args: argparse.Namespace) -> None:
    now = int(time.time()) if args.now is None else args.now
    message = aggregate(
        Path(args.timings),
        Path(args.started),
        parse_run_id(args.run_id),
        parse_attempt(str(args.run_attempt)),
        parse_head(args.head_sha),
        Path(args.summary),
        now,
    )
    print(message)


def _command_write_started(args: argparse.Namespace) -> None:
    now = int(time.time()) if args.now is None else args.now
    write_started(
        Path(args.output),
        args.family,
        parse_run_id(args.run_id),
        parse_attempt(str(args.run_attempt)),
        parse_head(args.head_sha),
        parse_epoch(str(args.started_epoch), "started_epoch"),
        now,
    )


def _command_write_receipt(args: argparse.Namespace) -> None:
    now = int(time.time()) if args.now is None else args.now
    write_receipt(
        Path(args.output),
        args.family,
        parse_run_id(args.run_id),
        parse_attempt(str(args.run_attempt)),
        parse_head(args.head_sha),
        parse_epoch(str(args.started_epoch), "started_epoch"),
        parse_epoch(str(args.finished_epoch), "finished_epoch"),
        now,
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Reconcile Unit family timing receipts")
    sub = parser.add_subparsers(dest="command", required=True)

    aggregate_parser = sub.add_parser("aggregate")
    aggregate_parser.add_argument("--timings", required=True)
    aggregate_parser.add_argument("--started", required=True)
    aggregate_parser.add_argument("--run-id", required=True)
    aggregate_parser.add_argument("--run-attempt", required=True)
    aggregate_parser.add_argument("--head-sha", required=True)
    aggregate_parser.add_argument("--summary", required=True)
    aggregate_parser.add_argument("--now", type=int)
    aggregate_parser.set_defaults(func=_command_aggregate)

    started_parser = sub.add_parser("write-started")
    started_parser.add_argument("--output", required=True)
    started_parser.add_argument("--family", required=True)
    started_parser.add_argument("--run-id", required=True)
    started_parser.add_argument("--run-attempt", required=True)
    started_parser.add_argument("--head-sha", required=True)
    started_parser.add_argument("--started-epoch", required=True)
    started_parser.add_argument("--now", type=int)
    started_parser.set_defaults(func=_command_write_started)

    receipt_parser = sub.add_parser("write-receipt")
    receipt_parser.add_argument("--output", required=True)
    receipt_parser.add_argument("--family", required=True)
    receipt_parser.add_argument("--run-id", required=True)
    receipt_parser.add_argument("--run-attempt", required=True)
    receipt_parser.add_argument("--head-sha", required=True)
    receipt_parser.add_argument("--started-epoch", required=True)
    receipt_parser.add_argument("--finished-epoch", required=True)
    receipt_parser.add_argument("--now", type=int)
    receipt_parser.set_defaults(func=_command_write_receipt)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        args.func(args)
    except TimingError as exc:
        print(f"Unit family timing: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
