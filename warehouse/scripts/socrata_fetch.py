"""Capped Socrata fetch — SODA $limit path (tiny) and full bulk rows.csv (WH-02).

Full bulk export (rows.csv?accessType=DOWNLOAD) stays behind the same ingest lock,
headroom gate, and --ack-large confirmation as the rest of the warehouse runner.
The publisher now answers that legacy export with HTTP 410; datasets that declare
``bulk_export`` acquire through ``soda_verified_export`` instead.
"""

from __future__ import annotations

import hashlib
import csv
import http.client
import json
import shutil
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
import re
from datetime import datetime

USER_AGENT = "CityScrollWarehouse/0.2 (+https://cityscroll.org; WH-02 bulk pack)"


def soda_csv_url(domain: str, dataset_id: str, *, limit: int, order: str | None = None) -> str:
    base = domain.rstrip("/")
    params = {"$limit": str(limit)}  # SODA query args (not a data table)
    if order:
        params["$order"] = order
    q = urllib.parse.urlencode(params)
    return f"{base}/resource/{dataset_id}.csv?{q}"


def soda_csv_page_url(
    domain: str,
    dataset_id: str,
    *,
    limit: int,
    offset: int,
    order: str,
) -> str:
    """Stable SODA CSV page used by resumable large snapshots."""
    base = domain.rstrip("/")
    params = {
        "$limit": str(limit),
        "$offset": str(offset),
        "$order": order,
    }
    return f"{base}/resource/{dataset_id}.csv?{urllib.parse.urlencode(params)}"


def bulk_csv_url(domain: str, dataset_id: str) -> str:
    """Full export URL — WH-02 only, behind lock + headroom + --ack-large."""
    base = domain.rstrip("/")
    return f"{base}/api/views/{dataset_id}/rows.csv?accessType=DOWNLOAD"


def view_meta_url(domain: str, dataset_id: str) -> str:
    base = domain.rstrip("/")
    return f"{base}/api/views/{dataset_id}.json"


def fetch_column_map(domain: str, dataset_id: str, *, timeout: int = 60) -> dict[str, str]:
    """Map bulk-export display headers (column name) → SODA fieldName (snake_case).

    Socrata rows.csv uses the view's column `name`; SODA resource API uses `fieldName`.
    Warehouse tables should match the product (fieldName).
    """
    url = view_meta_url(domain, dataset_id)
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            meta = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raise SystemExit(f"Socrata view meta HTTP {e.code} for {url}: {e.reason}") from e
    except urllib.error.URLError as e:
        raise SystemExit(f"Socrata view meta failed for {url}: {e.reason}") from e

    mapping: dict[str, str] = {}  # code structure (not a sourced data table)
    for col in meta.get("columns") or []:
        field = col.get("fieldName") or ""
        name = col.get("name") or ""
        if not field or field.startswith(":"):
            continue
        if name and name != field:
            mapping[name] = field
        # Also accept already-snake headers idempotently
        mapping.setdefault(field, field)
    return mapping


def _count_csv_rows(path: Path) -> int:
    """Count logical CSV records, including records with embedded newlines."""
    with path.open("r", encoding="utf-8", errors="replace", newline="") as f:
        reader = csv.reader(f)
        next(reader, None)
        return sum(1 for _ in reader)


def _page_profile(path: Path) -> dict:
    """Collect the receipt fields needed for the City Record historical pack."""
    min_date = None
    max_date = None
    section_counts: dict[str, int] = {}  # source: City Record section_name values
    with path.open("r", encoding="utf-8", errors="replace", newline="") as f:
        for row in csv.DictReader(f):
            start_date = (row.get("start_date") or "").strip()
            if start_date:
                min_date = start_date if min_date is None or start_date < min_date else min_date
                max_date = start_date if max_date is None or start_date > max_date else max_date
            section = (row.get("section_name") or "").strip()
            if section:
                section_counts[section] = section_counts.get(section, 0) + 1
    return {
        "start_date_min": min_date,
        "start_date_max": max_date,
        "section_counts": section_counts,
    }


ZAP_STATUS_DATE_FIELDS = (
    "current_milestone_date",
    "current_envmilestone_date",
    "app_filed_date",
    "noticed_date",
    "certified_referred",
    "approval_date",
    "completed_date",
)


def _normalized_header(value: str) -> str:
    """Normalize bulk display headers and SODA field names to one key."""
    return re.sub(r"[^a-z0-9]+", "_", str(value or "").strip().lower()).strip("_")


def _profile_date(value: str) -> str | None:
    """Normalize Socrata bulk display dates (MM/DD/YYYY) and SODA ISO dates."""
    raw = str(value or "").strip()
    if not raw:
        return None
    iso = re.match(r"^(\d{4}-\d{2}-\d{2})", raw)
    if iso:
        try:
            return datetime.strptime(iso.group(1), "%Y-%m-%d").date().isoformat()
        except ValueError:
            return None
    for pattern in ("%m/%d/%Y", "%m/%d/%Y %I:%M:%S %p"):
        try:
            return datetime.strptime(raw, pattern).date().isoformat()
        except ValueError:
            continue
    return None


def zap_milestone_profile(path: Path) -> dict:
    """Measure ZAP milestone/status-date coverage for the committed bulk receipt."""
    field_coverage = {
        field: {"count": 0, "min": None, "max": None}
        for field in ZAP_STATUS_DATE_FIELDS
    }
    public_status_counts: dict[str, int] = dict()
    project_status_counts: dict[str, int] = dict()
    row_count = 0
    duration_pair_count = 0

    with path.open("r", encoding="utf-8", errors="replace", newline="") as f:
        reader = csv.DictReader(f)
        headers = {
            _normalized_header(header): header
            for header in (reader.fieldnames or [])
        }
        for row in reader:
            row_count += 1
            values: dict[str, str] = dict()
            for field in ZAP_STATUS_DATE_FIELDS:
                raw = (row.get(headers.get(field, "")) or "").strip()
                normalized = _profile_date(raw)
                values[field] = normalized or ""
                if not normalized:
                    continue
                profile = field_coverage[field]
                profile["count"] += 1
                profile["min"] = normalized if profile["min"] is None or normalized < profile["min"] else profile["min"]
                profile["max"] = normalized if profile["max"] is None or normalized > profile["max"] else profile["max"]

            if values["certified_referred"] and (
                values["approval_date"] or values["completed_date"]
            ):
                duration_pair_count += 1

            for field, counts in (
                ("public_status", public_status_counts),
                ("project_status", project_status_counts),
            ):
                value = (row.get(headers.get(field, "")) or "").strip()
                if value:
                    counts[value] = counts.get(value, 0) + 1

    milestone_values = [
        field_coverage[field][bound]
        for field in ("current_milestone_date", "current_envmilestone_date")
        for bound in ("min", "max")
        if field_coverage[field][bound]
    ]
    all_date_values = [
        field_coverage[field][bound]
        for field in ZAP_STATUS_DATE_FIELDS
        for bound in ("min", "max")
        if field_coverage[field][bound]
    ]
    return {
        "profile": "zap_milestone_status_dates_v1",
        "row_count": row_count,
        "milestone_date_min": min(milestone_values) if milestone_values else None,
        "milestone_date_max": max(milestone_values) if milestone_values else None,
        "status_date_min": min(all_date_values) if all_date_values else None,
        "status_date_max": max(all_date_values) if all_date_values else None,
        "certification_to_final_date_pairs": duration_pair_count,
        "date_fields": field_coverage,
        "public_status_counts": dict(sorted(public_status_counts.items())),
        "project_status_counts": dict(sorted(project_status_counts.items())),
    }


def _merge_profiles(profiles: list[dict]) -> dict:
    mins = [p.get("start_date_min") for p in profiles if p.get("start_date_min")]  # source: City Record pages
    maxes = [p.get("start_date_max") for p in profiles if p.get("start_date_max")]  # source: City Record pages
    sections: dict[str, int] = {}  # source: City Record page profiles
    for profile in profiles:
        for section, count in (profile.get("section_counts") or {}).items():
            sections[section] = sections.get(section, 0) + int(count)
    return {
        "start_date_min": min(mins) if mins else None,
        "start_date_max": max(maxes) if maxes else None,
        "section_counts": dict(sorted(sections.items())),
    }


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def fetch_to_file(
    url: str,
    dest: Path,
    *,
    timeout: int = 60,
    heartbeat_every_s: int = 0,
    label: str = "fetch",
    max_attempts: int = 3,
    backoff_s: float = 2.0,
    max_bytes: int | None = None,
    total_timeout_s: float | None = None,
    count_csv_rows: bool = True,
) -> dict:
    """Stream URL to dest. Optional heartbeat lines on stderr for long bulk pulls.

    Optional bounds (defaults preserve every existing caller exactly):
    ``max_bytes`` aborts the capture once the streamed body exceeds the cap,
    ``total_timeout_s`` bounds the whole call across attempts, and
    ``count_csv_rows=False`` skips CSV row counting for non-CSV (e.g. JSON
    metadata) destinations, reporting ``row_count`` as None.
    """
    dest.parent.mkdir(parents=True, exist_ok=True)
    partial = dest.with_suffix(dest.suffix + ".partial")
    started = time.time()
    last_hb = started
    headers: dict[str, str] = {}  # source: HTTP response metadata
    status = 0
    written = 0
    h = hashlib.sha256()
    for attempt in range(1, max_attempts + 1):
        if total_timeout_s is not None and time.time() - started > total_timeout_s:
            partial.unlink(missing_ok=True)
            raise SystemExit(
                f"Socrata fetch exceeded total {total_timeout_s:g}s budget for {url}"
            )
        request_headers = {  # code structure (not a sourced data record)
            "User-Agent": USER_AGENT,
            "Accept": "text/csv,*/*",
        }
        req = urllib.request.Request(url, headers=request_headers)
        written = 0
        h = hashlib.sha256()
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                headers = {  # source: HTTP response metadata
                    k.lower(): v for k, v in resp.headers.items()
                }
                with partial.open("wb") as out:
                    while True:
                        if total_timeout_s is not None and time.time() - started > total_timeout_s:
                            raise urllib.error.URLError(
                                f"exceeded total {total_timeout_s:g}s budget"
                            )
                        chunk = resp.read(256 * 1024)
                        if not chunk:
                            break
                        out.write(chunk)
                        h.update(chunk)
                        written += len(chunk)
                        if max_bytes is not None and written > max_bytes:
                            raise urllib.error.URLError(
                                f"exceeded {max_bytes} byte capture bound"
                            )
                        now = time.time()
                        if heartbeat_every_s > 0 and (now - last_hb) >= heartbeat_every_s:
                            elapsed = int(now - started)
                            print(
                                f"  {label}: {written // (1024 * 1024)} MiB in {elapsed}s …",
                                file=sys.stderr,
                                flush=True,
                            )
                            last_hb = now
                status = getattr(resp, "status", 200)
            # A sized body that closes early reads as a clean end of stream.
            declared = headers.get("content-length")
            if (
                declared
                and declared.isdigit()
                and not headers.get("content-encoding")
                and int(declared) != written
            ):
                raise urllib.error.URLError(
                    f"body ended at {written} of {declared} declared bytes"
                )
            break
        except (urllib.error.URLError, http.client.HTTPException, OSError) as e:
            # A body cut short mid-stream surfaces as IncompleteRead or a socket
            # error rather than URLError; it is the same interrupted transfer and
            # must never leave a partial file behind.
            partial.unlink(missing_ok=True)
            retryable = not isinstance(e, urllib.error.HTTPError) or e.code == 429 or e.code >= 500
            if not retryable or attempt >= max_attempts:
                if isinstance(e, urllib.error.HTTPError):
                    hint = ""
                    if e.code == 410:
                        hint = (
                            " — the publisher has retired this endpoint; acquire through the "
                            "supported resource API (bulk_export in warehouse/datasets.v0.json)"
                        )
                    raise SystemExit(
                        f"Socrata fetch HTTP {e.code} for {url}: {e.reason}{hint}"
                    ) from e
                raise SystemExit(
                    f"Socrata fetch failed for {url}: {getattr(e, 'reason', None) or e!r}"
                ) from e
            if total_timeout_s is not None and time.time() - started > total_timeout_s:
                raise SystemExit(
                    f"Socrata fetch exceeded total {total_timeout_s:g}s budget for {url}"
                ) from e
            delay = backoff_s * (2 ** (attempt - 1))
            print(
                f"  {label}: retry {attempt + 1}/{max_attempts} in {delay:g}s",
                file=sys.stderr,
                flush=True,
            )
            time.sleep(delay)

    partial.replace(dest)
    size = dest.stat().st_size
    rows = _count_csv_rows(dest) if count_csv_rows else None
    return {
        "url": url,
        "path": str(dest),
        "bytes": size,
        "http_status": status,
        "row_count": rows,
        "content_type": headers.get("content-type"),
        "last_modified": headers.get("last-modified"),
        "sha256": h.hexdigest(),
        "elapsed_s": round(time.time() - started, 2),
    }


def fetch_paged_csv_to_file(
    domain: str,
    dataset_id: str,
    dest: Path,
    *,
    page_size: int,
    order: str,
    timeout: int,
    heartbeat_every_s: int,
    polite_delay_s: float,
    resume: bool,
) -> dict:
    """Fetch checkpointed SODA pages and consolidate them into one raw CSV."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    pages_dir = dest.with_suffix(".pages")
    checkpoint_path = dest.with_suffix(".checkpoint.json")
    if checkpoint_path.exists():
        if not resume:
            raise SystemExit(
                f"Paged bulk progress exists at {checkpoint_path}; re-run with --resume"
            )
        checkpoint = json.loads(checkpoint_path.read_text(encoding="utf-8"))
        if checkpoint.get("page_size") != page_size or checkpoint.get("order") != order:
            raise SystemExit("Paged bulk checkpoint does not match configured page size/order")
    else:
        checkpoint = {
            "schema_version": 1,
            "dataset_id": dataset_id,
            "page_size": page_size,
            "order": order,
            "complete": False,
            "pages": [],
        }
        write_json(checkpoint_path, checkpoint)

    pages_dir.mkdir(parents=True, exist_ok=True)
    expected_offset = 0
    for page in checkpoint.get("pages") or []:
        if int(page.get("offset", -1)) != expected_offset:
            raise SystemExit("Paged bulk checkpoint has a non-contiguous page offset")
        page_path = Path(page.get("path") or "")
        if not page_path.is_file():
            raise SystemExit(f"Paged bulk checkpoint page is missing: {page_path}")
        if page_path.stat().st_size != int(page.get("bytes", -1)):
            raise SystemExit(f"Paged bulk checkpoint page byte count changed: {page_path}")
        if _sha256_file(page_path) != page.get("sha256"):
            raise SystemExit(f"Paged bulk checkpoint page checksum changed: {page_path}")
        if _count_csv_rows(page_path) != int(page.get("row_count", -1)):
            raise SystemExit(f"Paged bulk checkpoint page row count changed: {page_path}")
        expected_offset += int(page["row_count"])
    if checkpoint.get("complete") and checkpoint.get("pages"):
        if int(checkpoint["pages"][-1].get("row_count", 0)) >= page_size:
            raise SystemExit("Paged bulk checkpoint is marked complete at a full page")
    started = time.time()
    while not checkpoint.get("complete"):
        offset = sum(int(page["row_count"]) for page in checkpoint["pages"])
        page_path = pages_dir / f"offset-{offset:09d}.csv"
        url = soda_csv_page_url(
            domain,
            dataset_id,
            limit=page_size,
            offset=offset,
            order=order,
        )
        meta = fetch_to_file(
            url,
            page_path,
            timeout=timeout,
            heartbeat_every_s=heartbeat_every_s,
            label=f"bulk:{dataset_id}:offset={offset}",
        )
        profile = _page_profile(page_path)
        checkpoint["pages"].append(
            {
                "offset": offset,
                "path": str(page_path),
                "row_count": meta["row_count"],
                "bytes": meta["bytes"],
                "sha256": meta["sha256"],
                "profile": profile,
            }
        )
        checkpoint["complete"] = meta["row_count"] < page_size
        write_json(checkpoint_path, checkpoint)
        total_rows = sum(int(page["row_count"]) for page in checkpoint["pages"])
        print(
            f"  bulk:{dataset_id}: heartbeat rows={total_rows} pages={len(checkpoint['pages'])}",
            file=sys.stderr,
            flush=True,
        )
        if not checkpoint["complete"] and polite_delay_s > 0:
            time.sleep(polite_delay_s)

    partial = dest.with_suffix(dest.suffix + ".partial")
    with partial.open("wb") as out:
        for index, page in enumerate(checkpoint["pages"]):
            with Path(page["path"]).open("rb") as src:
                if index:
                    src.readline()
                shutil.copyfileobj(src, out, length=1024 * 1024)
    partial.replace(dest)
    profiles = [page.get("profile") or {} for page in checkpoint["pages"]]
    return {
        "url": f"{domain.rstrip('/')}/resource/{dataset_id}.csv",
        "path": str(dest),
        "bytes": dest.stat().st_size,
        "http_status": 200,
        "row_count": sum(int(page["row_count"]) for page in checkpoint["pages"]),
        "sha256": _sha256_file(dest),
        "elapsed_s": round(time.time() - started, 2),
        "paging": {
            "strategy": "soda_offset",
            "page_size": page_size,
            "page_count": len(checkpoint["pages"]),
            "order": order,
            "checkpoint_path": str(checkpoint_path),
            "resumable": True,
            "polite_delay_s": polite_delay_s,
        },
        "snapshot_profile": _merge_profiles(profiles),
    }


def write_json(path: Path, obj: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, indent=2, sort_keys=True) + "\n", encoding="utf-8")
