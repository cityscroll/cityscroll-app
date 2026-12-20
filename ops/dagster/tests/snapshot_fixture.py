"""Commit a fixture publisher script into its own Git checkout.

The fenced publisher hooks name the producer from the checkout the script runs
from, so a fixture script has to live in a real, clean checkout for the hook to
call it. Dates are fixed so the fixture commit is reproducible.
"""
from __future__ import annotations

import os
import subprocess
from pathlib import Path

FIXED_DATE = "2026-12-18T12:00:00+00:00"


def _git(cwd: Path, *args: str) -> str:
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.update({
        "GIT_AUTHOR_NAME": "fixture",
        "GIT_AUTHOR_EMAIL": "fixture@example.invalid",
        "GIT_COMMITTER_NAME": "fixture",
        "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
        "GIT_AUTHOR_DATE": FIXED_DATE,
        "GIT_COMMITTER_DATE": FIXED_DATE,
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_CONFIG_NOSYSTEM": "1",
    })
    return subprocess.run(
        ["git", "-C", str(cwd), *args], capture_output=True, text=True, check=True, env=env,
    ).stdout.strip()


def commit_snapshot(script: Path, message: str = "fixture publisher") -> str:
    """Commit everything in the script's directory and return the full commit."""
    root = Path(script).resolve().parent
    if not (root / ".git").exists():
        _git(root, "init", "-q")
    _git(root, "add", "-A")
    _git(root, "commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", message)
    return _git(root, "rev-parse", "HEAD")
