"""CPU-disciplined ingest guards — single job, headroom gate, taskpolicy wrap.

Bakes the OpenL3/torment lesson into tooling: never full-blast parallel hoover
on a developer laptop. Heavy work is one batch at a time, nice'd, background I/O
policy, and refused when headroom is CONSTRAINED.
"""

from __future__ import annotations

import atexit
import fcntl
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

from paths import DEFAULT_HEADROOM_CANDIDATES, lock_path

_lock_fh = None
_DEFAULT_HEADROOM_CANDIDATES = DEFAULT_HEADROOM_CANDIDATES


class IngestLock:
    """Exclusive lock so only one ingest job runs at a time.

    Still one job at a time (CPU discipline). By default waits briefly for the
    holder to finish so parallel test runners serialize instead of hard-failing;
    set WAREHOUSE_INGEST_LOCK_WAIT=0 for the old fail-fast non-blocking behavior.
    """

    def __init__(self, path: Path | None = None, wait_s: float | None = None):
        self.path = path or lock_path()
        self._fh = None
        if wait_s is None:
            env = os.environ.get("WAREHOUSE_INGEST_LOCK_WAIT", "90").strip()
            try:
                wait_s = float(env)
            except ValueError:
                wait_s = 90.0
        self.wait_s = max(0.0, float(wait_s))

    def __enter__(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._fh = open(self.path, "a+", encoding="utf-8")
        deadline = time.monotonic() + self.wait_s
        while True:
            try:
                fcntl.flock(self._fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    self._fh.seek(0)
                    holder = self._fh.read().strip() or "(unknown holder)"
                    self._fh.close()
                    self._fh = None
                    raise SystemExit(
                        f"Another warehouse ingest holds the lock at {self.path}:\n"
                        f"  {holder}\n"
                        "One job at a time (CPU discipline). Wait or release the lock."
                    )
                time.sleep(0.25)
        payload = {
            "pid": os.getpid(),
            "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "argv": sys.argv,
        }
        self._fh.seek(0)
        self._fh.truncate()
        self._fh.write(json.dumps(payload))
        self._fh.flush()
        atexit.register(self._release)
        return self

    def _release(self):
        if self._fh is None:
            return
        try:
            fcntl.flock(self._fh.fileno(), fcntl.LOCK_UN)
            self._fh.close()
        except Exception:
            pass
        self._fh = None

    def __exit__(self, *exc):
        self._release()
        return False


def headroom_script() -> Path | None:
    env = os.environ.get("HEADROOM_BIN", "").strip()
    if env and Path(env).is_file():
        return Path(env)
    for cand in _DEFAULT_HEADROOM_CANDIDATES:
        if cand.is_file():
            return cand
    return None


def check_headroom(*, force: bool = False, required: bool = False) -> dict:
    """Gate heavy work. Exit non-zero when CONSTRAINED unless force."""
    script = headroom_script()
    if script is None:
        result = {"status": "unknown", "note": "headroom.py not found"}
        if required and not force:
            raise SystemExit(
                "Headroom probe unavailable — refusing required warehouse ingest (CPU discipline).\n"
                "Set HEADROOM_BIN to the estate headroom.py or run the pack on a configured host."
            )
        return result
    try:
        proc = subprocess.run(
            [sys.executable, str(script), "--json"],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as e:
        if required and not force:
            raise SystemExit(
                "Headroom probe failed — refusing required warehouse ingest (CPU discipline).\n"
                f"  detail={e}"
            ) from e
        return {"status": "unknown", "note": f"headroom probe failed: {e}"}

    payload: dict = {}  # code structure (not a sourced data table)
    if proc.stdout.strip():
        try:
            payload = json.loads(proc.stdout)
        except json.JSONDecodeError:
            payload = {"raw": proc.stdout.strip()}  # code structure (not a sourced data table)

    # headroom.py --json emits:
    #   GREEN:  returncode=0, ok=True,  signal="GREEN",  suggested_parallelism_local>=1
    #   YELLOW: returncode=1, ok=True,  signal="YELLOW", suggested_parallelism_local>=1
    #           (admits a single serialized background job under IngestLock + taskpolicy -b)
    #   RED:    returncode=1, ok=False, signal="RED",    suggested_parallelism_local=0
    # Legacy probes without a signal field still treat any non-zero exit or ok=False as constrained.
    ok = payload.get("ok")
    signal = payload.get("signal")
    local_slots = payload.get("suggested_parallelism_local", payload.get("suggested_parallelism"))
    yellow_admitted = (
        signal == "YELLOW"
        and ok is True
        and isinstance(local_slots, int)
        and not isinstance(local_slots, bool)
        and local_slots >= 1
    )
    constrained = (proc.returncode != 0 and not yellow_admitted) or ok is False or signal == "RED"
    status = (
        "ok"
        if (ok is True and (proc.returncode == 0 or yellow_admitted))
        else "constrained"
        if constrained
        else "unknown"
    )
    result = {
        "status": status,
        "returncode": proc.returncode,
        "constrained": constrained,
        "payload": payload,
    }
    if constrained and not force:
        raise SystemExit(
            "Headroom CONSTRAINED — refusing warehouse ingest (CPU discipline).\n"
            f"  status={status} returncode={proc.returncode}\n"
            "  Re-check: python3 \"$HEADROOM_BIN\" (estate headroom.py)\n"
            "  Defer, run on Mini, or re-try with --force-headroom only for tiny proof.\n"
            f"  detail={json.dumps(payload)[:400]}"
        )
    if required and status == "unknown" and not force:
        raise SystemExit(
            "Headroom probe returned UNKNOWN — refusing required warehouse ingest (CPU discipline).\n"
            f"  detail={json.dumps(payload)[:400]}"
        )
    return result


def wrap_argv(cmd: list[str]) -> list[str]:
    """Prefer headroom.py wrap (taskpolicy -b / nice); fall back to taskpolicy/nice."""
    script = headroom_script()
    if script is not None:
        return [sys.executable, str(script), "wrap", "--", *cmd]
    if shutil.which("taskpolicy"):
        return ["taskpolicy", "-b", *cmd]
    if shutil.which("nice"):
        return ["nice", "-n", "20", *cmd]
    return cmd


def run_capped(cmd: list[str], *, cwd: Path | None = None, env: dict | None = None) -> subprocess.CompletedProcess:
    wrapped = wrap_argv(cmd)
    return subprocess.run(wrapped, cwd=cwd, env=env, check=False)


def enforce_row_cap(limit: int, defaults: dict, *, ack_large: bool) -> int:
    hard = int(defaults.get("max_rows_hard_cap", 10000))
    require_ack = int(defaults.get("require_ack_above", 1000))
    if limit < 1:
        raise SystemExit("--limit must be >= 1")
    if limit > hard and not ack_large:
        raise SystemExit(
            f"--limit {limit} exceeds hard cap {hard}. "
            "For full Socrata export use --bulk --ack-large (WH-02, still single-job + headroom). "
            "Or pass --ack-large for a larger SODA $limit batch."
        )
    if limit > require_ack and not ack_large:
        raise SystemExit(
            f"--limit {limit} > {require_ack}: pass --ack-large to confirm this is intentional "
            "(still one job, still taskpolicy-wrapped)."
        )
    return limit


def require_bulk_ack(*, bulk: bool, ack_large: bool) -> None:
    """Full rows.csv export is opt-in and always needs an explicit large-job ack."""
    if not bulk:
        return
    if not ack_large:
        raise SystemExit(
            "--bulk requires --ack-large (full rows.csv export; still one job, headroom-gated, "
            "taskpolicy-wrapped convert)."
        )
