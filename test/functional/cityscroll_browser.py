"""Loads the shared browser network policy from tools/cityscroll_browser.py.

A regular file, not a link: repository source checks reject link entries.
"""
import importlib.util
from pathlib import Path
import sys

_spec = importlib.util.spec_from_file_location(
    __name__, Path(__file__).resolve().parents[2] / "tools/cityscroll_browser.py"
)
_policy = importlib.util.module_from_spec(_spec)
sys.modules[__name__] = _policy
_spec.loader.exec_module(_policy)
