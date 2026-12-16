"""Bounded, verified complete export over the supported SODA resource API.

The legacy ``/api/views/<id>/rows.csv?accessType=DOWNLOAD`` export now answers
HTTP 410 (``feature_deprecated``). This module replaces it for datasets that
declare ``bulk_export`` in ``warehouse/datasets.v0.json``.

An export is accepted only when every one of these holds:

* schema   — the publisher's visible columns contain every required field, and
             every page carries exactly that header;
* census   — the publisher's own ``count(*)`` equals the rows acquired, and is
             inside the declared floor and ceiling;
* key      — the declared key is present on every row, unique, and (for numeric
             keys) strictly ascending across pages, so an unstable page boundary
             can neither repeat nor drop a record unnoticed;
* vintage  — the newest record acquired is the publisher's newest, and is not
             older than the last accepted export;
* stability — the publisher census and update stamp are identical before and
             after paging, so the pages describe one publisher state;
* digest   — the assembled file's SHA-256 is recorded and compared with the
             last accepted export.

Any failure raises ``ExportRefused``. Pages are staged in a private directory
and the destination is replaced by one atomic rename only after every check
passes, so a refused or interrupted acquisition leaves the last accepted file
byte-for-byte untouched. The caller holds the single-writer ingest lock.
"""

from __future__ import annotations

import csv
import hashlib
import json
import math
import os
import shutil
import sys
import time
import urllib.parse
from decimal import Decimal, InvalidOperation
from pathlib import Path

from socrata_fetch import _profile_date, fetch_to_file, view_meta_url

STRATEGY = "soda_verified_pages"
_JSON_MAX_BYTES = 8 * 1024 * 1024


class ExportRefused(SystemExit):
    """A verified export was refused; the last accepted file is untouched."""


def _refuse(dataset_id: str, reason: str) -> ExportRefused:
    return ExportRefused(
        f"Verified export refused for {dataset_id}: {reason}. "
        "The last accepted snapshot is unchanged."
    )


def census_url(domain: str, dataset_id: str, *, key: str, vintage_field: str) -> str:
    select = (
        f"count(*) as row_count, count(distinct {key}) as key_count, "
        f"max({vintage_field}) as max_vintage"
    )
    query = urllib.parse.urlencode({"$select": select})
    return f"{domain.rstrip('/')}/resource/{dataset_id}.json?{query}"


def page_url(domain: str, dataset_id: str, *, key: str, limit: int, offset: int) -> str:
    query = urllib.parse.urlencode(
        {"$order": f"{key} ASC", "$limit": str(limit), "$offset": str(offset)}
    )
    return f"{domain.rstrip('/')}/resource/{dataset_id}.csv?{query}"


def _whole(value) -> int | None:
    try:
        number = int(str(value).strip())
    except (TypeError, ValueError):
        return None
    return number if number >= 0 else None


class _Budget:
    """One wall-clock and byte allowance shared by every request of a run."""

    def __init__(self, *, total_timeout_s: float, max_bytes: int, clock=time.monotonic):
        self._clock = clock
        self._deadline = clock() + float(total_timeout_s)
        self.bytes_left = int(max_bytes)

    def seconds_left(self) -> float:
        return self._deadline - self._clock()


def _get(url: str, dest: Path, budget: _Budget, opts: dict, *, label: str, is_csv: bool) -> dict:
    seconds = budget.seconds_left()
    if seconds <= 0:
        raise SystemExit("acquisition exceeded its total time budget")
    if budget.bytes_left <= 0:
        raise SystemExit("acquisition exceeded its total byte budget")
    meta = fetch_to_file(
        url,
        dest,
        timeout=int(opts["timeout"]),
        heartbeat_every_s=int(opts["heartbeat_every_s"]),
        label=label,
        max_attempts=int(opts["max_attempts"]),
        backoff_s=float(opts["backoff_s"]),
        max_bytes=budget.bytes_left if is_csv else min(_JSON_MAX_BYTES, budget.bytes_left),
        total_timeout_s=seconds,
        count_csv_rows=False,
    )
    budget.bytes_left -= int(meta["bytes"])
    return meta


def _get_json(url: str, dest: Path, budget: _Budget, opts: dict, *, label: str):
    _get(url, dest, budget, opts, label=label, is_csv=False)
    try:
        return json.loads(dest.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise SystemExit(f"{label}: publisher returned an unreadable JSON document") from exc


def _publisher_state(domain, dataset_id, staging, budget, opts, *, key, vintage_field, tag):
    """Read the publisher's schema and census as one comparable state."""
    view = _get_json(
        view_meta_url(domain, dataset_id), staging / f"view-{tag}.json", budget, opts,
        label=f"export:{dataset_id}:schema",
    )
    if not isinstance(view, dict):
        raise SystemExit("publisher schema document is not an object")
    fields = [
        str(col.get("fieldName"))
        for col in view.get("columns") or []
        if col.get("fieldName")
        and not str(col.get("fieldName")).startswith(":")
        and "hidden" not in (col.get("flags") or [])
    ]
    rows = _get_json(
        census_url(domain, dataset_id, key=key, vintage_field=vintage_field),
        staging / f"census-{tag}.json", budget, opts,
        label=f"export:{dataset_id}:census",
    )
    row = rows[0] if isinstance(rows, list) and rows and isinstance(rows[0], dict) else {}
    return {
        "fields": fields,
        "rows_updated_at": view.get("rowsUpdatedAt"),
        "row_count": _whole(row.get("row_count")),
        "key_count": _whole(row.get("key_count")),
        "max_vintage": _profile_date(row.get("max_vintage")),
    }


def _key_value(raw: str, key_type: str):
    text = (raw or "").strip()
    if not text:
        return None
    if key_type == "number":
        try:
            return Decimal(text)
        except InvalidOperation:
            return None
    return text


def _scan_page(path: Path, *, header: list[str], key: str, key_type: str,
               vintage_field: str, state: dict) -> int:
    """Validate one page in place and fold it into the running state."""
    with path.open("r", encoding="utf-8", newline="") as f:
        reader = csv.reader(f)
        try:
            page_header = next(reader, None)
            if page_header != header:
                raise SystemExit(
                    "schema drift: a page header differs from the publisher's declared columns"
                )
            key_at = header.index(key)
            vintage_at = header.index(vintage_field)
            rows = 0
            for record in reader:
                if len(record) != len(header):
                    raise SystemExit("schema drift: a record has the wrong number of fields")
                value = _key_value(record[key_at], key_type)
                if value is None:
                    raise SystemExit(f"key check: a record has no usable {key}")
                if key_type == "number":
                    last = state["last_key"]
                    if last is not None and value <= last:
                        raise SystemExit(
                            f"key check: {key} is repeated or out of order across pages"
                        )
                    state["last_key"] = value
                else:
                    if value in state["seen"]:
                        raise SystemExit(f"key check: {key} is repeated across pages")
                    state["seen"].add(value)
                day = _profile_date(record[vintage_at])
                if day:
                    if state["max_vintage"] is None or day > state["max_vintage"]:
                        state["max_vintage"] = day
                    if state["min_vintage"] is None or day < state["min_vintage"]:
                        state["min_vintage"] = day
                rows += 1
        except (csv.Error, UnicodeDecodeError) as exc:
            raise SystemExit(f"a page is not well-formed UTF-8 CSV: {exc}") from exc
    return rows


def fetch_verified_export(
    domain: str,
    dataset_id: str,
    dest: Path,
    *,
    key: str,
    vintage_field: str,
    required_fields: list[str],
    max_rows: int,
    max_bytes: int,
    total_timeout_s: float,
    key_type: str = "number",
    page_size: int = 10000,
    min_row_count: int = 1,
    min_vintage: str | None = None,
    timeout: int = 120,
    heartbeat_every_s: int = 0,
    polite_delay_s: float = 0.0,
    max_attempts: int = 3,
    backoff_s: float = 2.0,
) -> dict:
    """Acquire one complete, verified export to ``dest`` or leave it untouched."""
    if key_type not in ("number", "text"):
        raise SystemExit(f"Unsupported bulk_export key_type {key_type!r}")
    if page_size < 1 or max_rows < 1 or max_bytes < 1 or total_timeout_s <= 0:
        raise SystemExit("bulk_export bounds must be positive")
    dest.parent.mkdir(parents=True, exist_ok=True)
    # The ingest lock makes this process the only writer, so a staging directory
    # found here is the remains of an interrupted run and is never resumed.
    staging = dest.parent / f".{dest.name}.acquire"
    shutil.rmtree(staging, ignore_errors=True)
    staging.mkdir(parents=True)
    started = time.monotonic()
    budget = _Budget(total_timeout_s=total_timeout_s, max_bytes=max_bytes)
    opts = {
        "timeout": timeout,
        "heartbeat_every_s": heartbeat_every_s,
        "max_attempts": max_attempts,
        "backoff_s": backoff_s,
    }
    try:
        before = _publisher_state(
            domain, dataset_id, staging, budget, opts,
            key=key, vintage_field=vintage_field, tag="before",
        )
        header = before["fields"]
        missing = sorted({key, vintage_field, *required_fields} - set(header))
        if missing:
            raise SystemExit(f"schema drift: publisher no longer lists {', '.join(missing)}")
        count = before["row_count"]
        if count is None or before["key_count"] is None:
            raise SystemExit("census: publisher did not report a row and key count")
        if before["key_count"] != count:
            raise SystemExit(
                f"key check: publisher reports {count} rows but {before['key_count']} distinct {key}"
            )
        if count < min_row_count:
            raise SystemExit(
                f"census: publisher reports {count} rows, below the floor of {min_row_count}"
            )
        if count > max_rows:
            raise SystemExit(
                f"census: publisher reports {count} rows, above the bound of {max_rows}"
            )
        if not before["max_vintage"]:
            raise SystemExit(f"vintage: publisher did not report a newest {vintage_field}")
        floor = _profile_date(min_vintage) if min_vintage else None
        if floor and before["max_vintage"] < floor:
            raise SystemExit(
                f"vintage: publisher newest {vintage_field} {before['max_vintage']} "
                f"is older than the last accepted {floor}"
            )

        state = {"last_key": None, "seen": set(), "max_vintage": None, "min_vintage": None}
        pages: list[dict] = []
        total = 0
        page_limit = math.ceil(count / page_size) + 1
        while True:
            if len(pages) >= page_limit:
                raise SystemExit("census: publisher returned more pages than its census allows")
            path = staging / f"page-{len(pages):06d}.csv"
            meta = _get(
                page_url(domain, dataset_id, key=key, limit=page_size, offset=total),
                path, budget, opts,
                label=f"export:{dataset_id}:offset={total}", is_csv=True,
            )
            rows = _scan_page(
                path, header=header, key=key, key_type=key_type,
                vintage_field=vintage_field, state=state,
            )
            if rows > page_size:
                raise SystemExit("a page holds more rows than were requested")
            pages.append({"path": path, "rows": rows, "sha256": meta["sha256"]})
            total += rows
            if total > count:
                raise SystemExit(
                    f"census: acquired {total} rows, more than the publisher's {count}"
                )
            print(
                f"  export:{dataset_id}: heartbeat rows={total}/{count} pages={len(pages)}",
                file=sys.stderr,
                flush=True,
            )
            if rows < page_size:
                break
            if polite_delay_s > 0:
                time.sleep(polite_delay_s)

        if total != count:
            raise SystemExit(
                f"census: acquired {total} rows but the publisher reports {count}"
            )
        if state["max_vintage"] != before["max_vintage"]:
            raise SystemExit(
                f"vintage: newest acquired {vintage_field} {state['max_vintage']} "
                f"is not the publisher's {before['max_vintage']}"
            )
        after = _publisher_state(
            domain, dataset_id, staging, budget, opts,
            key=key, vintage_field=vintage_field, tag="after",
        )
        if after != before:
            raise SystemExit("publisher changed during acquisition; retry for one consistent state")

        assembled = staging / "assembled.csv"
        digest = hashlib.sha256()
        with assembled.open("wb") as out:
            for index, page in enumerate(pages):
                with page["path"].open("rb") as src:
                    first = src.readline()
                    if not index:
                        out.write(first)
                        digest.update(first)
                    for chunk in iter(lambda: src.read(1024 * 1024), b""):
                        out.write(chunk)
                        digest.update(chunk)
            out.flush()
            os.fsync(out.fileno())
        size = assembled.stat().st_size
        os.replace(assembled, dest)
    except ExportRefused:
        raise
    except SystemExit as exc:
        raise _refuse(dataset_id, str(exc)) from exc
    except Exception as exc:  # interrupted transfer, disk error: never a partial file
        raise _refuse(dataset_id, f"acquisition interrupted ({type(exc).__name__}: {exc})") from exc
    finally:
        shutil.rmtree(staging, ignore_errors=True)

    return {
        "url": f"{domain.rstrip('/')}/resource/{dataset_id}.csv",
        "path": str(dest),
        "bytes": size,
        "http_status": 200,
        "row_count": total,
        "sha256": digest.hexdigest(),
        "elapsed_s": round(time.monotonic() - started, 2),
        "export": {
            "strategy": STRATEGY,
            "order": f"{key} ASC",
            "key": key,
            "key_type": key_type,
            "vintage_field": vintage_field,
            "page_size": page_size,
            "page_count": len(pages),
            "columns": header,
            "census": {
                "row_count": count,
                "key_count": before["key_count"],
                "max_vintage": before["max_vintage"],
                "rows_updated_at": before["rows_updated_at"],
            },
            "bounds": {
                "max_rows": max_rows,
                "max_bytes": max_bytes,
                "total_timeout_s": total_timeout_s,
                "min_row_count": min_row_count,
                "min_vintage": floor,
            },
            "checks": ["schema", "census", "key", "vintage", "stability", "digest"],
        },
        "snapshot_profile": {
            "start_date_min": state["min_vintage"],
            "start_date_max": state["max_vintage"],
            "section_counts": {},
        },
    }
