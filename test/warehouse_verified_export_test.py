"""Verified complete export: acceptance, refusal and keep-last-good contracts.

Every case talks to a loopback fake publisher built from synthetic rows. No
publisher is contacted and nothing here is evidence about live data.

  python3 -m unittest discover -s test -p 'warehouse_verified_export_test.py'
"""

from __future__ import annotations

import csv
import io
import json
import os
import socketserver
import sys
import tempfile
import threading
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "warehouse" / "scripts"))

import ingest  # noqa: E402
from soda_verified_export import ExportRefused, fetch_verified_export  # noqa: E402

DATASET = "qyyg-4tf5"
FIELDS = [
    "request_id",
    "start_date",
    "agency_name",
    "type_of_notice_description",
    "pin",
    "contract_amount",
    "vendor_name",
]
REQUIRED = list(FIELDS)
LAST_GOOD = b"request_id,start_date\n1,2020-01-01T00:00:00.000\n"


def make_rows(count: int, *, first_id: int = 20260000001) -> list[dict]:
    return [
        {
            "request_id": str(first_id + i),
            "start_date": f"2026-{1 + (i % 12):02d}-{1 + (i % 28):02d}T00:00:00.000",
            "agency_name": f"Agency {i % 4}",
            "type_of_notice_description": "Award",
            "pin": f"PIN{i:05d}",
            "contract_amount": str(1000 + i),
            # Embedded newline and comma: records are not lines.
            "vendor_name": f"Vendor {i},\nSuite {i}",
        }
        for i in range(count)
    ]


class FakePublisher:
    """Synthetic publisher state plus the faults a test wants injected."""

    def __init__(self, rows: list[dict]):
        self.rows = list(rows)
        self.fields = list(FIELDS)
        self.rows_updated_at = 1797428033
        self.requests: list[str] = []
        self.page_requests = 0
        self.census_override: dict | None = None
        self.page_header: list[str] | None = None
        self.offset_shift = 0          # applied to every page after the first
        self.truncate_page: int | None = None   # 1-based page request to cut short
        self.fail_page_status: int | None = None
        self.after_page = None         # callable(publisher, page_number)

    def census(self) -> dict:
        if self.census_override is not None:
            return self.census_override
        return {
            "row_count": str(len(self.rows)),
            "key_count": str(len({r["request_id"] for r in self.rows})),
            "max_vintage": max((r["start_date"] for r in self.rows), default=None),
        }

    def page(self, limit: int, offset: int) -> bytes:
        ordered = sorted(self.rows, key=lambda r: int(r["request_id"]))
        if offset:
            offset = max(0, offset + self.offset_shift)
        out = io.StringIO()
        writer = csv.writer(out, quoting=csv.QUOTE_ALL, lineterminator="\n")
        writer.writerow(self.page_header or self.fields)
        for row in ordered[offset:offset + limit]:
            writer.writerow([row.get(f, "") for f in self.fields])
        return out.getvalue().encode("utf-8")


def handler_for(publisher: FakePublisher):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):  # keep test output quiet
            pass

        def _send(self, status: int, body: bytes, content_type: str, *, cut: bool = False):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body[: len(body) // 2] if cut else body)

        def do_GET(self):  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            query = urllib.parse.parse_qs(parsed.query)
            publisher.requests.append(parsed.path)
            if parsed.path.endswith("/rows.csv"):
                body = json.dumps({"code": "feature_deprecated", "error": True}).encode()
                return self._send(410, body, "application/json")
            if parsed.path == f"/api/views/{DATASET}.json":
                doc = {
                    "rowsUpdatedAt": publisher.rows_updated_at,
                    "columns": [{"fieldName": f, "name": f} for f in publisher.fields]
                    + [{"fieldName": ":id", "name": "sid"}],
                }
                return self._send(200, json.dumps(doc).encode(), "application/json")
            if parsed.path == f"/resource/{DATASET}.json":
                return self._send(200, json.dumps([publisher.census()]).encode(), "application/json")
            if parsed.path == f"/resource/{DATASET}.csv":
                publisher.page_requests += 1
                number = publisher.page_requests
                if publisher.fail_page_status:
                    return self._send(publisher.fail_page_status, b"unavailable", "text/plain")
                assert query["$order"] == ["request_id ASC"], query
                body = publisher.page(int(query["$limit"][0]), int(query["$offset"][0]))
                cut = publisher.truncate_page is not None and number >= publisher.truncate_page
                self._send(200, body, "text/csv", cut=cut)
                if publisher.after_page:
                    publisher.after_page(publisher, number)
                return None
            return self._send(404, b"not found", "text/plain")

    return Handler


class LoopbackServer(ThreadingHTTPServer):
    def server_bind(self):
        # Skip the reverse-DNS lookup HTTPServer performs on bind.
        socketserver.TCPServer.server_bind(self)
        self.server_name = "127.0.0.1"
        self.server_port = self.server_address[1]


class VerifiedExportCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.dest = self.root / "snap" / f"{DATASET}_bulk.csv"
        self.publisher = FakePublisher(make_rows(25))
        self.server = LoopbackServer(("127.0.0.1", 0), handler_for(self.publisher))
        self.domain = f"http://127.0.0.1:{self.server.server_address[1]}"
        thread = threading.Thread(target=self.server.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def export(self, **overrides) -> dict:
        options = {
            "key": "request_id",
            "vintage_field": "start_date",
            "required_fields": REQUIRED,
            "page_size": 10,
            "max_rows": 1000,
            "max_bytes": 10_000_000,
            "total_timeout_s": 30,
            "timeout": 5,
            "backoff_s": 0,
        }
        options.update(overrides)
        return fetch_verified_export(self.domain, DATASET, self.dest, **options)

    def seed_last_good(self):
        self.dest.parent.mkdir(parents=True, exist_ok=True)
        self.dest.write_bytes(LAST_GOOD)

    def assert_refused_keeping_last_good(self, pattern: str, **overrides):
        self.seed_last_good()
        with self.assertRaisesRegex(ExportRefused, pattern) as caught:
            self.export(**overrides)
        self.assertNotEqual(caught.exception.code, 0)
        self.assertIn("last accepted snapshot is unchanged", str(caught.exception))
        self.assertEqual(self.dest.read_bytes(), LAST_GOOD)
        self.assertEqual(
            sorted(p.name for p in self.dest.parent.iterdir()), [self.dest.name],
            "a refusal must leave no staging directory or partial file",
        )

    def read_ids(self) -> list[str]:
        with self.dest.open(encoding="utf-8", newline="") as f:
            return [row["request_id"] for row in csv.DictReader(f)]


class SuccessTests(VerifiedExportCase):
    def test_complete_export_is_assembled_in_key_order_with_a_receipt(self):
        meta = self.export()
        ids = self.read_ids()
        self.assertEqual(len(ids), 25)
        self.assertEqual(ids, sorted(ids, key=int))
        self.assertEqual(meta["row_count"], 25)
        self.assertEqual(meta["export"]["page_count"], 3)
        self.assertEqual(meta["export"]["census"]["key_count"], 25)
        self.assertEqual(meta["export"]["columns"], FIELDS)
        self.assertEqual(meta["bytes"], self.dest.stat().st_size)
        self.assertEqual(meta["sha256"], ingest.sha256_file(self.dest))
        self.assertEqual(ingest.csv_row_count(self.dest), 25)
        self.assertEqual(meta["snapshot_profile"]["start_date_max"], meta["export"]["census"]["max_vintage"])
        self.assertEqual([p.name for p in self.dest.parent.iterdir()], [self.dest.name])
        self.assertFalse(any(p.endswith("/rows.csv") for p in self.publisher.requests))

    def test_a_full_final_page_is_followed_to_the_end(self):
        self.publisher.rows = make_rows(20)
        meta = self.export()
        self.assertEqual(meta["row_count"], 20)
        self.assertEqual(meta["export"]["page_count"], 3)

    def test_identical_publisher_state_yields_an_identical_digest(self):
        first = self.export()
        second = self.export()
        self.assertEqual(first["sha256"], second["sha256"])

    def test_stale_staging_from_an_interrupted_run_is_discarded_not_resumed(self):
        staging = self.dest.parent / f".{self.dest.name}.acquire"
        staging.mkdir(parents=True)
        (staging / "page-000000.csv").write_text("request_id\n999\n", encoding="utf-8")
        meta = self.export()
        self.assertEqual(meta["row_count"], 25)
        self.assertNotIn("999", self.read_ids())
        self.assertFalse(staging.exists())


class RefusalTests(VerifiedExportCase):
    def test_interrupted_page_body_is_refused(self):
        self.publisher.truncate_page = 2
        self.assert_refused_keeping_last_good("declared bytes|interrupted")

    def test_persistent_server_error_is_refused(self):
        self.publisher.fail_page_status = 503
        self.assert_refused_keeping_last_good("HTTP 503")

    def test_record_repeated_across_a_page_boundary_is_refused(self):
        self.publisher.offset_shift = -1
        self.assert_refused_keeping_last_good("repeated or out of order")

    def test_record_dropped_at_a_page_boundary_is_refused(self):
        self.publisher.offset_shift = 1
        self.assert_refused_keeping_last_good("acquired 24 rows but the publisher reports 25")

    def test_publisher_duplicate_key_is_refused(self):
        self.publisher.rows[3]["request_id"] = self.publisher.rows[2]["request_id"]
        self.assert_refused_keeping_last_good("25 rows but 24 distinct request_id")

    def test_record_without_a_key_is_refused(self):
        self.publisher.rows[0]["request_id"] = ""
        self.publisher.census_override = {
            "row_count": "25", "key_count": "25", "max_vintage": "2026-12-28T00:00:00.000",
        }
        self.publisher.page = lambda limit, offset: (
            b'"' + b'","'.join(f.encode() for f in FIELDS) + b'"\n'
            + b'"","2026-12-28T00:00:00.000","a","b","c","1","v"\n'
        )
        self.assert_refused_keeping_last_good("no usable request_id")

    def test_required_column_removed_by_the_publisher_is_refused(self):
        self.publisher.fields = [f for f in FIELDS if f != "contract_amount"]
        self.assert_refused_keeping_last_good("schema drift: publisher no longer lists contract_amount")

    def test_page_header_that_differs_from_the_declared_schema_is_refused(self):
        self.publisher.page_header = ["RequestID", *FIELDS[1:]]
        self.assert_refused_keeping_last_good("schema drift: a page header differs")

    def test_publisher_moving_during_acquisition_is_refused(self):
        def publish_more(publisher, number):
            if number == 3:
                publisher.rows.append(make_rows(1, first_id=20270000001)[0])
                publisher.rows_updated_at += 60

        self.publisher.after_page = publish_more
        self.assert_refused_keeping_last_good("publisher changed during acquisition")

    def test_publisher_older_than_the_last_accepted_vintage_is_refused(self):
        self.assert_refused_keeping_last_good("is older than the last accepted 2027-01-01", min_vintage="2027-01-01")

    def test_census_below_the_floor_is_refused(self):
        self.assert_refused_keeping_last_good("below the floor of 100", min_row_count=100)

    def test_census_above_the_row_bound_is_refused(self):
        self.assert_refused_keeping_last_good("above the bound of 20", max_rows=20)

    def test_byte_bound_is_enforced(self):
        self.assert_refused_keeping_last_good("byte", max_bytes=1500)

    def test_time_bound_is_enforced(self):
        self.assert_refused_keeping_last_good("time budget|total", total_timeout_s=1e-9)


class RunnerTests(VerifiedExportCase):
    """The ingest runner's raw stage, with the registry pointed at the fake."""

    def setUp(self):
        super().setUp()
        previous = os.environ.get("CITYSCROLL_WAREHOUSE_ROOT")
        os.environ["CITYSCROLL_WAREHOUSE_ROOT"] = str(self.root / "wh")
        self.addCleanup(
            lambda: os.environ.pop("CITYSCROLL_WAREHOUSE_ROOT", None)
            if previous is None
            else os.environ.__setitem__("CITYSCROLL_WAREHOUSE_ROOT", previous)
        )
        self.ds = dict(ingest.get_dataset("ocp-recent-contract-awards"))
        self.ds["domain"] = self.domain
        self.ds["bulk_export"] = {
            **self.ds["bulk_export"],
            "page_size": 10, "min_row_count": 20, "polite_delay_s": 0, "backoff_s": 0,
        }

    def stage(self, snap: str = "2026-12-16") -> dict:
        return ingest.stage_raw_from_bulk(self.ds, snap, {"bulk_heartbeat_s": 0})

    def accept(self, meta: dict, snap: str, observed_at: str):
        ingest.write_json(
            ingest.receipts_dir() / f"{self.ds['id']}_{snap}.json",
            {"bulk": True, "observed_at": observed_at, "raw": meta},
        )

    def test_registry_routes_the_awards_dataset_off_the_retired_export(self):
        declared = ingest.get_dataset("ocp-recent-contract-awards")["bulk_export"]
        self.assertEqual(declared["strategy"], "soda_verified_pages")
        self.assertEqual(declared["key"], "request_id")
        self.assertEqual(declared["vintage_field"], "start_date")
        for bound in ("max_rows", "max_bytes", "total_timeout_s", "min_row_count"):
            self.assertGreater(declared[bound], 0, bound)
        meta = self.stage()
        self.assertEqual(meta["mode"], "soda_bulk")
        self.assertEqual(meta["row_count"], 25)
        self.assertFalse(meta["export"]["unchanged"])
        self.assertTrue(ingest._raw_meta_is_usable(meta))
        self.assertTrue(Path(meta["column_map_path"]).is_file())
        self.assertFalse(any(p.endswith("/rows.csv") for p in self.publisher.requests))

    def test_http_410_on_the_retired_export_fails_loudly_and_writes_nothing(self):
        legacy = {k: v for k, v in self.ds.items() if k != "bulk_export"}
        raw = ingest.raw_dir(legacy["id"], "2026-12-16")
        raw.mkdir(parents=True)
        kept = raw / f"{DATASET}_bulk.csv"
        kept.write_bytes(LAST_GOOD)
        with self.assertRaisesRegex(SystemExit, "HTTP 410 .*retired this endpoint"):
            ingest.stage_raw_from_bulk(legacy, "2026-12-16", {"bulk_heartbeat_s": 0})
        self.assertEqual(kept.read_bytes(), LAST_GOOD)
        self.assertFalse(list(raw.glob("*.partial")))

    def test_unchanged_publisher_is_reported_unchanged(self):
        first = self.stage()
        self.accept(first, "2026-12-16", "2026-12-16T10:00:00Z")
        second = self.stage()
        self.assertTrue(second["export"]["unchanged"])
        self.assertEqual(second["sha256"], first["sha256"])

    def test_newer_publisher_data_replaces_the_snapshot(self):
        first = self.stage()
        self.accept(first, "2026-12-16", "2026-12-16T10:00:00Z")
        newer = make_rows(1, first_id=20270000001)[0]
        newer["start_date"] = "2026-12-30T00:00:00.000"
        self.publisher.rows.append(newer)
        second = self.stage("2026-12-17")
        self.assertFalse(second["export"]["unchanged"])
        self.assertEqual(second["row_count"], 26)
        self.assertEqual(second["export"]["census"]["max_vintage"], "2026-12-30")
        self.assertEqual(second["export"]["previous_sha256"], first["sha256"])

    def test_publisher_rollback_is_refused_and_the_snapshot_directory_is_untouched(self):
        first = self.stage()
        self.accept(first, "2026-12-16", "2026-12-16T10:00:00Z")
        before = {p.name: p.read_bytes() for p in Path(first["path"]).parent.iterdir()}
        newest = max(r["start_date"] for r in self.publisher.rows)
        self.publisher.rows = [r for r in self.publisher.rows if r["start_date"][:7] < newest[:7]]
        with self.assertRaisesRegex(ExportRefused, "older than the last accepted"):
            self.stage()
        after = {p.name: p.read_bytes() for p in Path(first["path"]).parent.iterdir()}
        self.assertEqual(after, before)

    def test_bulk_consent_is_still_required(self):
        with self.assertRaisesRegex(SystemExit, "--ack-large"):
            ingest.main(["--dataset", "ocp-recent-contract-awards", "--bulk"])
        self.assertEqual(self.publisher.requests, [])

    def test_a_second_writer_is_refused_before_any_request(self):
        lock = ingest.IngestLock(wait_s=0)
        with lock:
            os.environ["WAREHOUSE_INGEST_LOCK_WAIT"] = "0"
            self.addCleanup(os.environ.pop, "WAREHOUSE_INGEST_LOCK_WAIT", None)
            with self.assertRaisesRegex(SystemExit, "Another warehouse ingest holds the lock"):
                ingest.main(["--dataset", "ocp-recent-contract-awards", "--bulk", "--ack-large"])
        self.assertEqual(self.publisher.requests, [])


class _FakeDuck:
    """Stands in for DuckDB so the conversion's file handling runs without it."""

    def __init__(self, *, fail: bool):
        self.fail = fail

    def connect(self, database=None):
        return self

    def execute(self, sql):
        if "COPY" in sql:
            target = Path(sql.split(") TO '", 1)[1].split("'", 1)[0])
            target.write_bytes(b"new-parquet")
            if self.fail:
                raise RuntimeError("conversion failed mid-write")
        return self

    def fetchone(self):
        return [2]

    def fetchall(self):
        return [("request_id",)]

    def close(self):
        pass


class ConversionTests(unittest.TestCase):
    def setUp(self):
        import convert_parquet

        self.convert = convert_parquet
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.csv = Path(self.tmp.name) / "rows.csv"
        self.csv.write_text("request_id\n1\n2\n", encoding="utf-8")
        self.parquet = Path(self.tmp.name) / "pq" / "part-000.parquet"
        self.parquet.parent.mkdir()
        self.parquet.write_bytes(b"last-good-parquet")
        original = convert_parquet._duckdb
        self.addCleanup(setattr, convert_parquet, "_duckdb", original)

    def test_failed_conversion_keeps_the_served_parquet(self):
        self.convert._duckdb = lambda: _FakeDuck(fail=True)
        with self.assertRaisesRegex(RuntimeError, "mid-write"):
            self.convert.csv_to_parquet(self.csv, self.parquet)
        self.assertEqual(self.parquet.read_bytes(), b"last-good-parquet")
        self.assertEqual([p.name for p in self.parquet.parent.iterdir()], ["part-000.parquet"])

    def test_successful_conversion_replaces_it_in_one_step(self):
        self.convert._duckdb = lambda: _FakeDuck(fail=False)
        meta = self.convert.csv_to_parquet(self.csv, self.parquet)
        self.assertEqual(self.parquet.read_bytes(), b"new-parquet")
        self.assertEqual(meta["parquet_path"], str(self.parquet))
        self.assertEqual(meta["row_count"], 2)
        self.assertEqual([p.name for p in self.parquet.parent.iterdir()], ["part-000.parquet"])


if __name__ == "__main__":
    unittest.main()
