#!/usr/bin/env python3
"""Offline regression for Unit family timing across partial retries.

Run 49038116943 attempt 2 downloaded 1 of 7 receipts and rejected the other
six. Attempt 3 downloaded 0 of 7 after every family check had passed. The
pinned attempt filter is the before count; selection over the same artifact
names is the after count.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/ci.yml"
RUN_ID = "49038116943"
HEAD = "c9e126299286c8f8d296fedb4f3b1f43e1e02978"
OTHER_HEAD = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
NOW = 5000


def load_selector():
    spec = importlib.util.spec_from_file_location(
        "unit_family_timing", ROOT / "tools" / "unit_family_timing.py"
    )
    module = importlib.util.module_from_spec(spec)
    # Python 3.12 dataclasses resolve postponed annotations through sys.modules
    # while the class statement runs. Register the module before executing it.
    sys.modules[spec.name] = module
    try:
        spec.loader.exec_module(module)
    except Exception:
        sys.modules.pop(spec.name, None)
        raise
    return module


selector = load_selector()
FAMILIES = selector.FAMILIES

# Attempt 1 overlaps. site-node-2's failed attempt is the long interval that a
# later successful attempt replaces. The gap before attempt 2 is idle, not work.
ATTEMPT1 = {
    "static-standards": (1000, 1600),
    "site-node-1": (1000, 1900),
    "site-node-2": (1000, 2000),
    "site-node-3": (1010, 1800),
    "site-node-4": (1020, 1700),
    "contract": (1030, 1060),
    "worker": (1005, 1500),
}
ATTEMPT2_SITE_NODE_2 = (3500, 3700)


def incident_artifact_names():
    names = [f"unit-family-{family}-timing-{RUN_ID}-1" for family in FAMILIES]
    names.append(f"unit-family-site-node-2-timing-{RUN_ID}-2")
    return names


def pinned_attempt_download(names, attempt):
    """The download pattern that failed run 49038116943."""
    suffix = f"-timing-{RUN_ID}-{attempt}"
    return [name for name in names if name.startswith("unit-family-") and name.endswith(suffix)]


def workflow_aggregate_script():
    text = WORKFLOW.read_text(encoding="utf-8")
    marker = "      - name: Report Unit family wall span\n"
    start = text.index(marker)
    rest = text[start:]
    run_at = rest.index("        run: |\n")
    body = rest[run_at + len("        run: |\n"):]
    lines = []
    for line in body.splitlines():
        if line.startswith("          "):
            lines.append(line[10:])
        elif line.strip() == "":
            lines.append("")
        else:
            break
    return "\n".join(lines) + "\n"


class TimingFixture(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.timings = self.root / "unit-family-timings"
        self.started = self.root / "unit-family-started"
        self.timings.mkdir()
        self.started.mkdir()
        self.summary = self.root / "summary.md"
        self.summary.write_text("kept\n", encoding="utf-8")

    def tearDown(self):
        self.tmp.cleanup()

    def add_started(self, family, attempt, started, head=HEAD, run_id=RUN_ID):
        directory = self.started / f"unit-family-{family}-started-{run_id}-{attempt}"
        directory.mkdir()
        selector.write_started(
            directory / "started.json", family, run_id, attempt, head, started, NOW
        )
        return directory

    def add_receipt(self, family, attempt, started, finished, head=HEAD, run_id=RUN_ID):
        directory = self.timings / f"unit-family-{family}-timing-{run_id}-{attempt}"
        directory.mkdir()
        selector.write_receipt(
            directory / f"{family}.timing.json",
            family,
            run_id,
            attempt,
            head,
            started,
            finished,
            NOW,
        )
        return directory

    def plant_attempt(self, attempt, windows, head=HEAD, run_id=RUN_ID):
        for family, (started, finished) in windows.items():
            self.add_started(family, attempt, started, head, run_id)
            self.add_receipt(family, attempt, started, finished, head, run_id)

    def aggregate(self, attempt=3, now=NOW, head=HEAD, run_id=RUN_ID):
        return selector.aggregate(
            self.timings, self.started, run_id, attempt, head, self.summary, now
        )

    def hashes(self):
        digest = hashlib.sha256()
        for path in sorted(self.root.rglob("*")):
            if self.summary in path.parents or path == self.summary:
                continue
            if path.is_file() and not path.is_symlink():
                digest.update(path.relative_to(self.root).as_posix().encode())
                digest.update(path.read_bytes())
        return digest.hexdigest()


class IncidentCounts(unittest.TestCase):
    def test_legacy_attempt_pin_downloaded_seven_then_one_then_zero(self):
        names = incident_artifact_names()
        self.assertEqual(len(pinned_attempt_download(names, 1)), 7)
        self.assertEqual(len(pinned_attempt_download(names, 2)), 1)
        self.assertEqual(pinned_attempt_download(names, 3), [])
        self.assertEqual(len(names), 8)


class Selection(TimingFixture):
    def test_fresh_run_has_no_retry_idle_gap(self):
        self.plant_attempt(1, ATTEMPT1)
        message = self.aggregate(attempt=1)
        self.assertIn("seen=7 selected=7 superseded=0 witnesses=7", message)
        self.assertIn("Unit family wall span: 1000s; retry idle gap: 0s;", message)
        self.assertIn("family p50=680.0s, p95=1000.0s.", message)
        self.assertIn("site-node-2@1", message)
        self.assertIn("kept\n", self.summary.read_text(encoding="utf-8"))
        self.assertIn("### Unit family timing\n", self.summary.read_text(encoding="utf-8"))

    def test_partial_retry_pattern_selects_latest_without_collapsing_attempts(self):
        self.plant_attempt(1, ATTEMPT1)
        started, finished = ATTEMPT2_SITE_NODE_2
        self.add_started("site-node-2", 2, started)
        self.add_receipt("site-node-2", 2, started, finished)
        before = self.hashes()
        message = self.aggregate(attempt=3)
        self.assertEqual(self.hashes(), before)
        self.assertIn("seen=8 selected=7 superseded=1 witnesses=8", message)
        self.assertIn("Unit family wall span: 2700s; retry idle gap: 1600s;", message)
        self.assertIn("family p50=600.0s, p95=900.0s.", message)
        self.assertIn("site-node-2@2", message)
        self.assertNotIn("site-node-2@1", message)
        stale = json.loads(
            (self.timings / f"unit-family-site-node-2-timing-{RUN_ID}-1" / "site-node-2.timing.json")
            .read_text(encoding="utf-8")
        )
        latest = json.loads(
            (self.timings / f"unit-family-site-node-2-timing-{RUN_ID}-2" / "site-node-2.timing.json")
            .read_text(encoding="utf-8")
        )
        self.assertEqual(stale["duration_seconds"], 1000)
        self.assertEqual(latest["duration_seconds"], 200)
        self.assertEqual(stale["run_attempt"], 1)
        self.assertEqual(latest["run_attempt"], 2)

    def test_distinct_reruns_do_not_invent_an_idle_gap_when_they_overlap(self):
        windows = {family: (1000, 1500) for family in FAMILIES}
        self.plant_attempt(1, windows)
        self.add_started("site-node-1", 2, 1500)
        self.add_receipt("site-node-1", 2, 1500, 1800)
        self.add_started("worker", 2, 1600)
        self.add_receipt("worker", 2, 1600, 2000)
        message = self.aggregate(attempt=2)
        self.assertIn("seen=9 selected=7 superseded=2", message)
        self.assertIn("retry idle gap: 0s;", message)
        self.assertIn("site-node-1@2", message)
        self.assertIn("worker@2", message)
        self.assertNotIn("worker@1", message)

    def test_newer_attempt_without_a_receipt_is_not_masked_by_stale_success(self):
        self.plant_attempt(1, ATTEMPT1)
        self.add_started("site-node-2", 2, ATTEMPT2_SITE_NODE_2[0])
        with self.assertRaisesRegex(selector.TimingError, "site-node-2 attempt 2 produced no receipt"):
            self.aggregate(attempt=2)
        self.assertNotIn("Unit family wall span:", self.summary.read_text(encoding="utf-8"))

    def test_missing_family_is_rejected(self):
        windows = dict(ATTEMPT1)
        del windows["contract"]
        self.plant_attempt(1, windows)
        with self.assertRaisesRegex(selector.TimingError, "missing receipt for contract"):
            self.aggregate(attempt=1)

    def test_duplicate_files_in_one_artifact_are_rejected(self):
        self.plant_attempt(1, ATTEMPT1)
        directory = self.timings / f"unit-family-contract-timing-{RUN_ID}-1"
        (directory / "extra.timing.json").write_text("{}\n", encoding="utf-8")
        with self.assertRaisesRegex(selector.TimingError, "expected exactly contract.timing.json"):
            self.aggregate(attempt=1)

    def test_corrupt_newer_receipt_does_not_fall_back(self):
        self.plant_attempt(1, ATTEMPT1)
        self.add_started("site-node-2", 2, ATTEMPT2_SITE_NODE_2[0])
        directory = self.timings / f"unit-family-site-node-2-timing-{RUN_ID}-2"
        directory.mkdir()
        (directory / "site-node-2.timing.json").write_text("{", encoding="utf-8")
        with self.assertRaisesRegex(selector.TimingError, "not utf-8 json"):
            self.aggregate(attempt=3)

    def test_future_attempt_and_future_clock_are_rejected(self):
        self.plant_attempt(1, ATTEMPT1)
        self.add_started("site-node-2", 4, 3600)
        self.add_receipt("site-node-2", 4, 3600, 3700)
        with self.assertRaisesRegex(selector.TimingError, "future timing receipt"):
            self.aggregate(attempt=3)
        self.timings = self.root / "clock-timings"
        self.started = self.root / "clock-started"
        self.timings.mkdir()
        self.started.mkdir()
        self.add_started("static-standards", 1, 1000)
        directory = self.timings / f"unit-family-static-standards-timing-{RUN_ID}-1"
        directory.mkdir()
        payload = {
            "schema": selector.SCHEMA_TIMING,
            "family": "static-standards",
            "run_id": RUN_ID,
            "run_attempt": 1,
            "head_sha": HEAD,
            "started_epoch": 1000,
            "finished_epoch": 1301,
            "duration_seconds": 301,
        }
        (directory / "static-standards.timing.json").write_text(
            json.dumps(payload) + "\n", encoding="utf-8"
        )
        with self.assertRaisesRegex(selector.TimingError, "future timing receipt"):
            self.aggregate(attempt=1, now=1000)

    def test_foreign_run_head_and_unwitnessed_receipt_are_rejected(self):
        self.add_started("contract", 1, 1030, run_id="999")
        self.add_receipt("contract", 1, 1030, 1060, run_id="999")
        with self.assertRaisesRegex(selector.TimingError, "foreign timing receipt"):
            self.aggregate(attempt=1)
        for directory in (self.timings, self.started):
            for child in list(directory.iterdir()):
                for path in child.iterdir():
                    path.unlink()
                child.rmdir()
        self.add_started("contract", 1, 1030, head=OTHER_HEAD)
        self.add_receipt("contract", 1, 1030, 1060, head=OTHER_HEAD)
        with self.assertRaisesRegex(selector.TimingError, "foreign timing receipt"):
            self.aggregate(attempt=1)
        for directory in (self.timings, self.started):
            for child in list(directory.iterdir()):
                for path in child.iterdir():
                    path.unlink()
                child.rmdir()
        others = {
            family: window for family, window in ATTEMPT1.items() if family != "contract"
        }
        self.plant_attempt(1, others)
        self.add_receipt("contract", 1, 1030, 1060)
        with self.assertRaisesRegex(selector.TimingError, "missing start witness"):
            self.aggregate(attempt=1)

    def test_negative_duration_schema_and_type_errors_are_rejected(self):
        with self.assertRaisesRegex(selector.TimingError, "finished_epoch precedes started_epoch"):
            selector.write_receipt(
                self.root / "negative.timing.json", "contract", RUN_ID, 1, HEAD, 50, 40, NOW
            )
        self.add_started("contract", 1, 1030)
        directory = self.timings / f"unit-family-contract-timing-{RUN_ID}-1"
        directory.mkdir()
        payload = {
            "schema": "cityscroll.unit-family-timing.v0",
            "family": "contract",
            "run_id": RUN_ID,
            "run_attempt": 1,
            "head_sha": HEAD,
            "started_epoch": 1030,
            "finished_epoch": 1060,
            "duration_seconds": 30,
        }
        target = directory / "contract.timing.json"
        target.write_text(json.dumps(payload) + "\n", encoding="utf-8")
        with self.assertRaisesRegex(selector.TimingError, "schema is not"):
            self.aggregate(attempt=1)
        payload["schema"] = selector.SCHEMA_TIMING
        payload["duration_seconds"] = True
        target.write_text(json.dumps(payload) + "\n", encoding="utf-8")
        with self.assertRaisesRegex(selector.TimingError, "duration_seconds is not an integer"):
            self.aggregate(attempt=1)
        payload["duration_seconds"] = 1
        payload["code"] = "import os"
        target.write_text(json.dumps(payload) + "\n", encoding="utf-8")
        with self.assertRaisesRegex(selector.TimingError, "fields do not match the schema"):
            self.aggregate(attempt=1)

    def test_symlink_oversized_and_unbounded_sets_are_rejected(self):
        self.plant_attempt(1, {"contract": (1030, 1060)})
        outside = self.root / "outside.json"
        outside.write_text("{}\n", encoding="utf-8")
        planted = self.timings / f"unit-family-worker-timing-{RUN_ID}-1"
        planted.mkdir()
        (planted / "worker.timing.json").symlink_to(outside)
        with self.assertRaisesRegex(selector.TimingError, "refusing worker.timing.json"):
            self.aggregate(attempt=1)
        link = planted / "worker.timing.json"
        link.unlink()
        planted.rmdir()
        (self.timings / "notes.txt").write_text("x", encoding="utf-8")
        with self.assertRaisesRegex(selector.TimingError, "unexpected entry"):
            self.aggregate(attempt=1)
        (self.timings / "notes.txt").unlink()
        huge = self.timings / f"unit-family-worker-timing-{RUN_ID}-1"
        huge.mkdir()
        (huge / "worker.timing.json").write_bytes(b"{" + b"x" * selector.MAX_FILE_BYTES)
        with self.assertRaisesRegex(selector.TimingError, "exceeds"):
            self.aggregate(attempt=1)
        huge_file = huge / "worker.timing.json"
        huge_file.unlink()
        huge.rmdir()
        for index in range(8):
            extra = self.started / f"unit-family-contract-started-{RUN_ID}-extra-{index}"
            extra.mkdir()
        with self.assertRaisesRegex(selector.TimingError, "unbounded started artifact set"):
            self.aggregate(attempt=1)

    def test_write_refuses_to_overwrite_and_summary_stays_out_of_artifacts(self):
        path = self.root / "contract.timing.json"
        selector.write_receipt(path, "contract", RUN_ID, 1, HEAD, 1030, 1060, NOW)
        original = path.read_bytes()
        with self.assertRaisesRegex(selector.TimingError, "refusing to overwrite"):
            selector.write_receipt(path, "contract", RUN_ID, 1, HEAD, 1030, 1060, NOW)
        self.assertEqual(path.read_bytes(), original)
        inside = self.timings / "summary.md"
        with self.assertRaisesRegex(selector.TimingError, "refusing to write the summary"):
            selector.aggregate(self.timings, self.started, RUN_ID, 1, HEAD, inside, NOW)

    def test_missing_artifact_directory_is_not_a_success(self):
        with self.assertRaisesRegex(selector.TimingError, "missing timing directory"):
            selector.aggregate(
                self.root / "absent", self.started, RUN_ID, 1, HEAD, self.summary, NOW
            )


class WorkflowStep(TimingFixture):
    def test_aggregate_step_from_the_workflow_selects_the_partial_retry(self):
        script = workflow_aggregate_script()
        self.assertIn("python3 tools/unit_family_timing.py aggregate", script)
        self.assertNotIn("glob(", script)
        self.assertNotIn("if-no-artifact-found:", WORKFLOW.read_text(encoding="utf-8"))
        self.plant_attempt(1, ATTEMPT1)
        started, finished = ATTEMPT2_SITE_NODE_2
        self.add_started("site-node-2", 2, started)
        self.add_receipt("site-node-2", 2, started, finished)
        tools = self.root / "tools"
        tools.mkdir()
        (tools / "unit_family_timing.py").symlink_to(ROOT / "tools" / "unit_family_timing.py")
        env = os.environ.copy()
        env.update({
            "UNIT_TIMING_RUN_ID": RUN_ID,
            "UNIT_TIMING_RUN_ATTEMPT": "3",
            "UNIT_TIMING_HEAD_SHA": HEAD,
            "GITHUB_STEP_SUMMARY": str(self.summary),
        })
        completed = subprocess.run(
            ["bash", "-c", script],
            cwd=self.root,
            env=env,
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertIn("seen=8 selected=7 superseded=1", completed.stdout)
        self.assertIn("retry idle gap: 1600s", completed.stdout)
        self.add_started("worker", 3, 4000)
        completed = subprocess.run(
            ["bash", "-c", script],
            cwd=self.root,
            env=env,
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertNotEqual(completed.returncode, 0)
        self.assertIn("worker attempt 3 produced no receipt", completed.stderr)
        self.assertIn("refusing stale attempt 1", completed.stderr)


if __name__ == "__main__":
    unittest.main()
