"""Browser proof for inspectable comparison populations and unit switches.

Renders the pinned fixture populations through site/research_compare.mjs into a
self-contained HTML page, then exercises the unit switch and small-cohort state
in Chromium. No live warehouse row is read.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / "test/fixtures/research_compare/populations.json"
MANIFEST = ROOT / "test/fixtures/research_compare/capture-manifest.json"
RENDER_HELPER = ROOT / "test/fixtures/research_compare/render_pivots.mjs"

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cityscroll_browser import sync_playwright  # noqa: E402


VIEWPORTS = (
    {"name": "desktop", "width": 1280, "height": 800},
    {"name": "narrow", "width": 390, "height": 844},
)


def render_html() -> str:
    """Ask Node to render the pinned populations into one HTML document."""
    result = subprocess.run(
        ["node", str(RENDER_HELPER)],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    )
    return result.stdout


def sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def git_revision() -> str:
    try:
        return subprocess.check_output(
            ["git", "rev-parse", "HEAD"],
            cwd=ROOT,
            text=True,
        ).strip()
    except subprocess.CalledProcessError:
        return "unknown"


def assert_case(page, case_id: str, *, state: str, unit: str | None = None, must_contain: list[str] | None = None) -> None:
    article = page.locator(f'article[data-case="{case_id}"]')
    assert article.count() == 1, case_id
    section = article.locator("[data-research-compare='1']")
    assert section.get_attribute("data-state") == state, case_id
    if unit:
        assert section.get_attribute("data-unit") == unit, case_id
    text = article.inner_text()
    for needle in must_contain or []:
        assert needle in text, f"{case_id} missing {needle!r}"


def main() -> None:
    html = render_html()
    render_digest = sha256_text(html)
    revision = git_revision()
    captures = []

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        for viewport in VIEWPORTS:
            page = browser.new_page(viewport={"width": viewport["width"], "height": viewport["height"]})
            page.set_content(html, wait_until="domcontentloaded")
            page.wait_for_selector("#research-compare-root", timeout=10000)

            assert_case(
                page,
                "two_bidder_solicitation",
                state="supported",
                unit="solicitation",
                must_contain=["Reference population: 3", "Eligible: 2", "Matched: 2", "Acme Landscaping", "without usable dates"],
            )
            assert_case(
                page,
                "two_bidder_solicitation_class",
                state="supported",
                unit="solicitation_class",
                must_contain=["Compare by Solicitation", "Parks tree-pit maintenance"],
            )
            assert_case(
                page,
                "source_bounded_award_rank",
                state="supported",
                unit="buyer",
                must_contain=["Eligible: 285", "award_amount_rank", "without a usable amount"],
            )
            assert_case(
                page,
                "facility_operator_turnover",
                state="supported",
                unit="facility",
                must_contain=["Operator South", "Compare by Operator"],
            )
            assert_case(
                page,
                "unsupported_small_cohort",
                state="unsupported_small_cohort",
                unit="matched_panel",
                must_contain=["Too few records support a comparison", "Eligible: 3"],
            )
            assert_case(
                page,
                "successor_absence_held",
                state="unavailable",
                must_contain=["not available", "negative claim not a population"],
            )
            held_text = page.locator('article[data-case="successor_absence_held"]').inner_text()
            assert "No successor" not in held_text

            switch = page.locator('article[data-case="two_bidder_solicitation"] a[data-unit-switch="solicitation_class"]')
            href = switch.get_attribute("href") or ""
            assert "rc_unit=solicitation_class" in href, href
            assert "ap_agency=Parks" in href, href
            assert "as_of=2024-06-01" in href, href
            assert "release=" in href, href

            back = page.locator('article[data-case="two_bidder_solicitation"] .research-compare-return a')
            assert "ap_agency=Parks" in (back.get_attribute("href") or "")

            # No horizontal overflow on the narrow viewport.
            overflow = page.evaluate("() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1")
            assert overflow is False, f"horizontal overflow at {viewport['name']}"

            captures.append({
                "assertion": (
                    f"At {viewport['width']} by {viewport['height']} the page shows the two-bidder case at both grains, "
                    "the admitted source-bounded rank, the facility with operator turnover, exact exclusions, "
                    "an unsupported small cohort with withheld peers, and refuses the successor-absence claim; "
                    "the unit switch keeps agency, date and release."
                ),
                "population": "fixture",
                "viewport": {"width": viewport["width"], "height": viewport["height"]},
                "route": "fixture:research-compare-pivots",
                "sha256": render_digest,
            })
            page.close()
        browser.close()

    manifest = {
        "schema": "cityscroll.render_capture_manifest.v1",
        "note": "Textual capture manifest. No image binaries are committed; local captures stay under the ignored .artifacts/ path.",
        "route": "fixture rendered from site/research_compare.mjs with pinned populations.json",
        "surface": "Comparison population inspection with unit switch, exclusions, observation window, metric definition, peers and source links.",
        "revision": revision,
        "runner": "test/functional/research_pivots.py",
        "data_vintage": "synthetic fixture; no published record",
        "render_digest": render_digest,
        "captures": captures,
    }
    if os.environ.get("RESEARCH_COMPARE_WRITE_CAPTURE") == "1":
        MANIFEST.write_text(json.dumps(manifest, indent=2) + "\n")
        print(f"Wrote {MANIFEST}")

    committed = json.loads(MANIFEST.read_text())
    # Revision and absolute render digest may move with brand CSS; compare assertions and structure.
    assert committed["schema"] == manifest["schema"]
    assert committed["runner"] == manifest["runner"]
    assert committed["data_vintage"] == manifest["data_vintage"]
    assert len(committed["captures"]) == len(manifest["captures"])
    for left, right in zip(committed["captures"], manifest["captures"]):
        assert left["assertion"] == right["assertion"]
        assert left["viewport"] == right["viewport"]
        assert left["route"] == right["route"]

    print("PASS: research compare pivots render both grains, admissions, exclusions, small cohort and held refusal")
    print(f"render_digest={render_digest}")
    print(f"revision={revision}")


if __name__ == "__main__":
    main()
