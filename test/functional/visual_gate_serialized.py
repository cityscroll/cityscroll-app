#!/usr/bin/env python3
"""Tier 2 of the Capability-Driven UI gate: one browser, one route at a time.

Tier 1 (``node tools/verify_capability_ui_tier1.mjs --all``) proves budgets,
leaks and MCP/XML/HTML parity for every capability route without a browser.
This script is the only part that needs one. It serves the built ``_site/``
through the real edge worker (``tools/serve_built_site_with_edge.mjs``), takes
a host-wide exclusive lock so that no second run of this gate can start a
browser beside it, launches exactly one Chromium for the whole run, and loads
each route at 1440x900 and 390x844 with scripting off and on through the shared
hygiene gate (overflow, clipped controls, blank regions, console and network
errors, leaked markup, the retired diamond glyph). On top of that it holds the
fold: on the Browse directory the search box and the first record-type card
begin inside the first viewport.

Viewport PNGs and a manifest (route, viewport, revision, sha256) are written
under the output directory, which is ignored by version control; no image is
ever committed.

Usage:  python3 test/functional/visual_gate_serialized.py [--out-dir DIR] [--routes ROUTE ...] [--no-wait]
        python3 test/functional/visual_gate_serialized.py --self-test   (no browser)
Env:    CROL_SITE_DIR (built tree, default ``_site``)
        CROL_VISUAL_GATE_LOCK (lock file, default in the system temp directory)
"""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import time

ROOT = pathlib.Path(__file__).resolve().parents[2]

# The directory, the retained Now document, and one route per capability family.
GATE_ROUTES = (
    "/browse/",
    "/now/",
    "/browse/contracts/",
    "/browse/meetings/",
    "/browse/rules/",
    "/browse/exams/",
    "/vendors/",
)

BROWSER_LIMIT = 1


def lock_path() -> pathlib.Path:
    return pathlib.Path(os.environ.get("CROL_VISUAL_GATE_LOCK") or pathlib.Path(tempfile.gettempdir()) / "cityscroll-visual-gate.lock")


@contextlib.contextmanager
def browser_slot(path: pathlib.Path, *, wait: bool = True, poll_s: float = 2.0, timeout_s: float = 900.0):
    """Hold the one browser slot on this host for the duration of the block."""
    path.parent.mkdir(parents=True, exist_ok=True)
    handle = open(path, "a+", encoding="utf-8")
    deadline = time.monotonic() + timeout_s
    try:
        while True:
            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if not wait or time.monotonic() > deadline:
                    raise SystemExit(f"another visual gate holds the browser slot ({path}); not starting a second browser")
                time.sleep(poll_s)
        handle.seek(0)
        handle.truncate()
        handle.write(f"{os.getpid()}\n")
        handle.flush()
        yield
    finally:
        with contextlib.suppress(OSError):
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        handle.close()


def fold_checks(page, vp_name: str, mode: str) -> list[str]:
    """The Browse directory opens on its search box and its first record type, never below the fold."""
    stats = page.evaluate(
        """() => {
          const top = (selector) => {
            const node = document.querySelector(selector);
            return node ? node.getBoundingClientRect().top + window.scrollY : null;
          };
          return {
            fold: window.innerHeight,
            search: top('main form[role="search"] input'),
            card: top('main .cap-directory-card'),
            cards: document.querySelectorAll('main .cap-directory-card').length,
          };
        }"""
    )
    label = f"/browse/ {vp_name} {mode}"
    failures = []
    if stats["cards"] < 6:
        failures.append(f"[{label}] {stats['cards']} record-type cards, expected every family")
    if stats["search"] is None or stats["search"] >= stats["fold"]:
        failures.append(f"[{label}] the search box starts at y={stats['search']}, below the {stats['fold']}px fold")
    if vp_name == "desktop" and (stats["card"] is None or stats["card"] >= stats["fold"]):
        failures.append(f"[{label}] the first record type starts at y={stats['card']}, below the {stats['fold']}px fold")
    return failures


def revision() -> str:
    try:
        return subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return "unknown"


def manifest_entries(shots: list[tuple[str, str]], rev: str) -> list[dict]:
    entries = []
    for route, shot in shots:
        path = pathlib.Path(shot)
        entries.append({
            "route": route,
            "viewport": path.stem.rpartition("-")[2],
            "revision": rev,
            "file": path.name,
            "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        })
    return entries


def self_test() -> int:
    """Prove the slot admits one holder and the plan covers the routes, without a browser."""
    errors = []
    for route in ("/browse/", "/now/"):
        if route not in GATE_ROUTES:
            errors.append(f"route plan is missing {route}")
    with tempfile.TemporaryDirectory() as scratch:
        path = pathlib.Path(scratch) / "slot.lock"
        with browser_slot(path):
            probe = subprocess.run(
                [sys.executable, "-c", (
                    "import fcntl, sys\n"
                    "h = open(sys.argv[1], 'a+')\n"
                    "try:\n    fcntl.flock(h.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)\nexcept BlockingIOError:\n    sys.exit(3)\n"
                    "sys.exit(0)\n"
                ), str(path)],
                capture_output=True,
            )
            if probe.returncode != 3:
                errors.append("a second process took the browser slot while it was held")
        probe = subprocess.run(
            [sys.executable, "-c", "import fcntl, sys\nh = open(sys.argv[1], 'a+')\nfcntl.flock(h.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)\n", str(path)],
            capture_output=True,
        )
        if probe.returncode != 0:
            errors.append("the browser slot was not released")
    source = pathlib.Path(__file__).read_text(encoding="utf-8")
    if source.count("playwright." + "chromium.launch(") != 1:
        errors.append("the gate must launch exactly one browser")
    print(json.dumps({"ok": not errors, "browser_limit": BROWSER_LIMIT, "routes": list(GATE_ROUTES), "errors": errors}, indent=2))
    return 1 if errors else 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out-dir", default=str(ROOT / ".artifacts" / "visual-gate-serialized"))
    parser.add_argument("--routes", nargs="*", default=None)
    parser.add_argument("--no-wait", action="store_true", help="fail at once instead of waiting for the browser slot")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    if args.self_test:
        return self_test()

    sys.path.insert(0, str(pathlib.Path(__file__).parent))
    sys.path.insert(0, str(pathlib.Path(__file__).parent / "assets"))
    from playwright.sync_api import sync_playwright
    from visual_hygiene_gate import check_route
    from visual_hygiene_sitewide import EXTRA_CHECKS, entity_routes, start_edge_server

    site_dir = pathlib.Path(os.environ.get("CROL_SITE_DIR", ROOT / "_site"))
    if not (site_dir / "index.html").exists():
        raise SystemExit(f"{site_dir} is not a built site; build it before running the gate")
    routes = args.routes or [*GATE_ROUTES, *entity_routes()]
    checks = {**EXTRA_CHECKS, "/browse/": fold_checks}

    failures: list[str] = []
    shots: list[tuple[str, str]] = []
    with browser_slot(lock_path(), wait=not args.no_wait):
        server, base = start_edge_server(site_dir)
        try:
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch()
                try:
                    for route in routes:
                        route_failures, route_shots = check_route(
                            browser,
                            base,
                            route,
                            out_dir=args.out_dir,
                            forbid_diamond=True,
                            extra_checks=checks.get(route),
                        )
                        failures.extend(route_failures)
                        shots.extend((route, shot) for shot in route_shots)
                finally:
                    browser.close()
        finally:
            server.kill()
    manifest = {
        "schema": "cityscroll.visual_gate_serialized.v1",
        "browser_limit": BROWSER_LIMIT,
        "routes": routes,
        "captures": manifest_entries(shots, revision()),
        "failures": failures,
    }
    os.makedirs(args.out_dir, exist_ok=True)
    pathlib.Path(args.out_dir, "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(manifest, indent=2))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
