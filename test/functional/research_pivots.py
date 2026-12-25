"""Browser proof for the research pivots: comparison populations, connections and replay.

Renders the pinned fixture populations through site/research_compare.mjs and the
pinned connection cases through site/research_connections.mjs into
self-contained HTML pages, then exercises the unit switch, the small-cohort
state and following a documented link in both directions in Chromium. The
pinned replay cases render through site/research_replay.mjs: a project
investigation and a procurement class cohort followed through their shared URL,
a refresh, and refused releases, fields and references. No live warehouse row is
read.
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
CONNECTIONS_DIR = ROOT / "test/fixtures/research_connections"
CONNECTIONS_MANIFEST = CONNECTIONS_DIR / "capture-manifest.json"
CONNECTIONS_RENDER_HELPER = CONNECTIONS_DIR / "render_pivots.mjs"
REPLAY_DIR = ROOT / "test/fixtures/research_replay"
REPLAY_MANIFEST = REPLAY_DIR / "capture-manifest.json"
REPLAY_RENDER_HELPER = REPLAY_DIR / "render_pivots.mjs"
# Conclusions the connection surface must never print about a link.
REFUSED_COPY = ("authored", "written by", "controlled by", "noncomplian", "violat", "failed to", "fulfilled", "funded by")

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cityscroll_browser import sync_playwright  # noqa: E402


VIEWPORTS = (
    {"name": "desktop", "width": 1280, "height": 800},
    {"name": "narrow", "width": 390, "height": 844},
)


def render_html(helper: Path = RENDER_HELPER) -> str:
    """Ask Node to render the pinned cases into one HTML document."""
    result = subprocess.run(
        ["node", str(helper)],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    )
    return result.stdout


def sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def fixture_revision() -> str:
    """Public capture manifests keep a stable label, not a git object id."""
    return "pinned-fixture"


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


def case_text(page, case_id: str, must_contain: list[str]) -> str:
    article = page.locator(f'article[data-case="{case_id}"]')
    assert article.count() == 1, case_id
    text = article.inner_text()
    for needle in must_contain:
        assert needle in text, f"{case_id} missing {needle!r}"
    return text


def connection_pivots(browser) -> None:
    """Follow a documented link in both directions and check what the page refuses to say."""
    html = render_html(CONNECTIONS_RENDER_HELPER)
    render_digest = sha256_text(html)
    captures = []
    for viewport in VIEWPORTS:
        page = browser.new_page(viewport={"width": viewport["width"], "height": viewport["height"]})
        page.set_content(html, wait_until="domcontentloaded")
        page.wait_for_selector("#research-connections-root", timeout=10000)

        # Three requests across two boards reach one project; its budget appears once.
        project = case_text(page, "project_to_requests", [
            "Links: 3", "Records reached: 3", "3 records across 2 boards",
            "Brooklyn Community Board 4", "Queens Community Board 5",
            "Counted once across 3 links", "Back to where you started",
        ])
        assert project.count("$58,387,416.35") == 1, "project budget must appear exactly once"
        section = page.locator('article[data-case="project_to_requests"] [data-research-connections="1"]')
        assert section.get_attribute("data-origin") == "project:HWK876"
        assert section.get_attribute("data-direction") == "in"
        assert page.locator('article[data-case="project_to_requests"] [data-connection-link]').count() == 3

        # And back from one request, carrying the originating scope.
        follow = page.locator('article[data-case="project_to_requests"] a[data-connection-follow="request:405202716C"]')
        href = follow.get_attribute("href") or ""
        assert "cx_from=request%3A405202716C" in href, href
        assert "agency=transportation" in href, href
        assert "cx_return=" in href, href
        back = page.locator('article[data-case="project_to_requests"] .research-connections-return a')
        assert back.get_attribute("href") == "/browse/contracts/?agency=transportation"
        request = case_text(page, "request_back_to_project", ["names the capital project: 1 record", "HWK876"])
        assert request.count("$58,387,416.35") == 1

        # Reused wording beside different decisions, each with its own dates.
        case_text(page, "reused_wording", [
            "Same published wording in 2 records",
            "Decision: Agency supports and can accommodate",
            "Decision: Agency does not support but can address the need alternatively",
            "Published 2026-05-12 and 2026-06-30",
            "It does not show who wrote it",
        ])
        wording = page.locator('article[data-case="reused_wording"] [data-recurring-language="1"]')
        assert wording.get_attribute("data-distinct-decisions") == "2"

        case_text(page, "dated_role", [
            "operator of record, 2019-01-01 through 2022-06-30",
            "from 2022-07-01, no end date published",
            "A shared address alone links nothing.",
            "Unverified or unsupported links not shown: 7",
        ])
        assert "Example Holdings" not in page.locator('article[data-case="dated_role"]').inner_text()

        case_text(page, "clause_diff", ["1 words removed, 5 added, 18 unchanged"])
        assert page.locator('article[data-case="clause_diff"] del[data-span="removed"]').inner_text() == "thirty"
        assert page.locator('article[data-case="clause_diff"] ins[data-span="added"]').count() == 2

        case_text(page, "duty_incomplete_coverage", [
            "Expected periods: 5 · Found: 3 · Not found in retained sources: 1 · Outside retained coverage: 1",
            "2024-Q2: not found in retained sources",
            "2023-Q3: outside retained coverage",
            "That is a limit of coverage, not a finding about the duty holder.",
        ])
        duty = page.locator('article[data-case="duty_incomplete_coverage"] [data-expected-action]')
        assert duty.get_attribute("data-expected-action") == "incomplete_coverage"

        # Absent links: the Browse view shows nothing, and a direct ask is unavailable.
        absent = page.locator('article[data-case="absent_links"] [data-absent-render]')
        assert absent.get_attribute("data-absent-render") == "omitted"
        case_text(page, "absent_links", ["Connections are not available: missing connections input."])

        whole = page.locator("#research-connections-root").inner_text().lower()
        for refused in REFUSED_COPY:
            assert refused not in whole, f"refused conclusion printed: {refused!r}"

        overflow = page.evaluate("() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1")
        assert overflow is False, f"horizontal overflow at {viewport['name']}"

        captures.append({
            "assertion": (
                f"At {viewport['width']} by {viewport['height']} three requests across two boards reach one project "
                "whose budget is printed once, each request leads back to it with the originating scope kept, "
                "reused wording sits beside two different decisions with both publication dates, a dated operator "
                "role, a clause comparison and a duty with incomplete coverage render, held links are counted and "
                "not shown, absent links render nothing, and no authorship, control or noncompliance wording appears."
            ),
            "population": "pinned extract of published records plus synthetic fixture",
            "viewport": {"width": viewport["width"], "height": viewport["height"]},
            "route": "fixture:research-connection-pivots",
            "sha256": render_digest,
        })
        page.close()

    manifest = {
        "schema": "cityscroll.render_capture_manifest.v1",
        "note": "Textual capture manifest. No image binaries are committed; local captures stay under the ignored .artifacts/ path.",
        "route": "fixture rendered from site/research_connections.mjs and site/browse_view.mjs with pinned inputs",
        "surface": "Documented connections followed in either direction with role, dates, evidence locator, common source, counts and limitations.",
        "revision": fixture_revision(),
        "runner": "test/functional/research_pivots.py",
        "data_vintage": "request-to-project links reviewed 2026-09-07 (pinned extract); every other case synthetic",
        "render_digest": render_digest,
        "captures": captures,
    }
    if os.environ.get("RESEARCH_CONNECTIONS_WRITE_CAPTURE") == "1":
        CONNECTIONS_MANIFEST.write_text(json.dumps(manifest, indent=2) + "\n")
        print(f"Wrote {CONNECTIONS_MANIFEST}")
    committed = json.loads(CONNECTIONS_MANIFEST.read_text())
    # The absolute render digest may move with markup; compare assertions and structure.
    for key in ("schema", "runner", "data_vintage", "route", "surface"):
        assert committed[key] == manifest[key], key
    assert len(committed["captures"]) == len(manifest["captures"])
    for left, right in zip(committed["captures"], manifest["captures"]):
        for key in ("assertion", "viewport", "route", "population"):
            assert left[key] == right[key], key
    print("PASS: research connection pivots follow links both ways, count the project once and refuse inferred conclusions")
    print(f"connections_render_digest={render_digest}")


def replay_pivots(browser) -> None:
    """Follow two shared query URLs, compare after refresh and check the refusals."""
    html = render_html(REPLAY_RENDER_HELPER)
    render_digest = sha256_text(html)
    captures = []
    for viewport in VIEWPORTS:
        page = browser.new_page(viewport={"width": viewport["width"], "height": viewport["height"]})
        page.set_content(html, wait_until="domcontentloaded")
        page.wait_for_selector("#research-replay-root", timeout=10000)

        def section(case_id: str):
            locator = page.locator(f'article[data-case="{case_id}"] [data-research-replay="1"]')
            assert locator.count() == 1, case_id
            return locator

        project = section("project_investigation")
        assert project.get_attribute("data-state") == "supported"
        assert project.get_attribute("data-member-count") == "3"
        assert project.get_attribute("data-direction") == "in"
        project_text = case_text(page, "project_investigation", [
            "request:204202703CS", "request:204202704CS", "request:405202716C",
            "Release digest", "Facts as of 2026-09-30", "Budget request",
            "direction in", "Register of Community Board Budget Requests",
            "Approved partitions", "Offline SQL recipe", "No exclusions.",
        ])
        assert "review_note" not in project_text
        share = page.locator('article[data-case="project_investigation"] a[data-replay-share]').get_attribute("href") or ""
        assert share.startswith("/browse/projects/?rq_dataset=request_project_links&rq_release="), share
        assert "rq_dir=in" in share and "as_of=2026-09-30" in share, share
        receipt_href = page.locator('article[data-case="project_investigation"] a[data-replay-receipt]').get_attribute("href") or ""
        assert receipt_href.startswith("data:application/json"), receipt_href[:40]

        cohort = section("procurement_cohort")
        assert cohort.get_attribute("data-member-count") == "4"
        cohort_text = case_text(page, "procurement_cohort", [
            "award:EX-1001", "award:EX-1002", "award:EX-1007", "award:EX-1010",
            "Denominator", "held signal: 2", "not yet known: 1", "outside effective window: 1",
        ])
        assert "award:EX-1005" not in cohort_text and "award:EX-1009" not in cohort_text, "held awards listed"
        assert page.locator('article[data-case="procurement_cohort"] [data-replay-downloads] a[data-partition]').count() == 2
        assert page.locator('article[data-case="procurement_cohort"] [data-replay-recipe] pre').count() == 1

        refreshed = page.locator('article[data-case="cohort_after_refresh"] [data-research-replay="1"]').inner_text()
        assert refreshed == page.locator('article[data-case="procurement_cohort"] [data-research-replay="1"]').inner_text(), "refresh changed the replay"

        for case_id, reason in (
            ("unavailable_release", "release_unavailable"),
            ("restricted_field", "restricted_field"),
            ("tampered_reference", "reference_tampered"),
        ):
            refused = section(case_id)
            assert refused.get_attribute("data-state") == "unavailable", case_id
            assert refused.get_attribute("data-reason") == reason, case_id
            assert page.locator(f'article[data-case="{case_id}"] [data-replay-downloads]').count() == 0, case_id
        case_text(page, "unavailable_release", ["It is not answered from a newer release."])

        overflow = page.evaluate("() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1")
        assert overflow is False, f"horizontal overflow at {viewport['name']}"

        captures.append({
            "assertion": (
                f"At {viewport['width']} by {viewport['height']} a shared URL for one capital project replays to the "
                "same three requests with digest, clocks, filters, grain, direction, denominator, method, limitations, "
                "citation and source page; a procurement class cohort replays to four awards with held, late and "
                "ended awards counted and not listed; the cohort is identical after a newer release lands; partition "
                "links and the offline recipe are separate; a withdrawn release, a restricted field and a tampered "
                "reference are refused without a download."
            ),
            "population": "pinned extract of published records plus synthetic fixture",
            "viewport": {"width": viewport["width"], "height": viewport["height"]},
            "route": "fixture:research-replay-pivots",
            "sha256": render_digest,
        })
        page.close()

    manifest = {
        "schema": "cityscroll.render_capture_manifest.v1",
        "note": "Textual capture manifest. No image binaries are committed; local captures stay under the ignored .artifacts/ path.",
        "route": "fixture rendered from site/research_replay.mjs with pinned inputs",
        "surface": "Reproducible research query entry with receipt download, approved partition links and an offline SQL recipe.",
        "revision": fixture_revision(),
        "runner": "test/functional/research_pivots.py",
        "data_vintage": "request-to-project links reviewed 2026-09-07 (pinned extract); procurement class cohort synthetic",
        "render_digest": render_digest,
        "captures": captures,
    }
    if os.environ.get("RESEARCH_REPLAY_WRITE_CAPTURE") == "1":
        REPLAY_MANIFEST.write_text(json.dumps(manifest, indent=2) + "\n")
        print(f"Wrote {REPLAY_MANIFEST}")
    committed = json.loads(REPLAY_MANIFEST.read_text())
    for key in ("schema", "runner", "data_vintage", "route", "surface"):
        assert committed[key] == manifest[key], key
    assert len(committed["captures"]) == len(manifest["captures"])
    for left, right in zip(committed["captures"], manifest["captures"]):
        for key in ("assertion", "viewport", "route", "population"):
            assert left[key] == right[key], key
    print("PASS: research replay pivots reproduce both populations from their shared URLs and refuse what they must")
    print(f"replay_render_digest={render_digest}")


def main() -> None:
    html = render_html()
    render_digest = sha256_text(html)
    revision = fixture_revision()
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
        connection_pivots(browser)
        replay_pivots(browser)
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
