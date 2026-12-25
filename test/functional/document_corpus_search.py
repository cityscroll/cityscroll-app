"""Browser proof of the Documents route in the Data Hub.

Runs the built /browse/documents/ document against a fixture release that is
answered by the real read contracts (see test/support/document_corpus_server.mjs).
It walks search, page preview, stable link, source, return with focus, a
download of every matching page across several result pages, the correction
target, the stated failure states, a narrow touch layout and the page without
script. Fixture data only; nothing here reaches a deployed endpoint.

    python3 test/functional/document_corpus_search.py            # verify
    python3 test/functional/document_corpus_search.py --update   # rewrite the capture manifest
"""

from __future__ import annotations

import hashlib
import json
import pathlib
import re
import subprocess
import sys
import time
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(pathlib.Path(__file__).parent))
from cityscroll_browser import sync_playwright  # noqa: E402

MANIFEST = ROOT / "test" / "fixtures" / "documents-route" / "capture-manifest.json"
ROUTE = "/browse/documents/"
DESKTOP = {"width": 1280, "height": 900}
NARROW = {"width": 360, "height": 740}
EXPECTED_COUNTS = {"files": 3, "appearances": 5, "pages": 136, "ocr_pages": 1, "unread_pages": 2, "preserved_files": 2}
OTHER_TABS = ["/browse/contracts/", "/browse/people/", "/browse/zoning/", "/browse/rules/", "/browse/meetings/", "/browse/exams/"]


def start_server():
    process = subprocess.Popen(
        ["node", "--no-warnings", str(ROOT / "test" / "support" / "document_corpus_server.mjs")],
        cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    line = process.stdout.readline().strip()
    if not line.startswith("READY "):
        process.kill()
        raise AssertionError(f"fixture server did not start: {line!r} {process.stderr.read()[:400]}")
    return process, line.split(" ", 1)[1]


def control(base, query):
    with urllib.request.urlopen(f"{base}/__fixture/control?{query}", timeout=10) as response:
        return json.loads(response.read())


def render_hash(page):
    text = page.evaluate("() => document.querySelector('[data-document-corpus]').innerText")
    normalized = re.sub(r"\s+", " ", text).strip()
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def ready(page):
    page.wait_for_selector("[data-document-corpus][data-corpus-ready='true']", timeout=20_000)


def open_route(context, base, query=""):
    page = context.new_page()
    page.add_init_script("window.CROL_API_ORIGIN = location.origin;")
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(f"{base}{ROUTE}{query}")
    ready(page)
    return page, errors


def no_overflow(page):
    return page.evaluate(
        """() => {
            const root = document.querySelector('[data-document-corpus]');
            const limit = document.documentElement.clientWidth + 1;
            const clipped = [...root.querySelectorAll('button, a, input, select, summary')]
              .filter((el) => el.getClientRects().length && el.getBoundingClientRect().right > limit)
              .map((el) => el.textContent.trim().slice(0, 40) || el.name);
            return { scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth, clipped };
        }"""
    )


def run(update):
    captures = []
    process, base = start_server()
    started = time.perf_counter()
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)

            # --- Desktop: counts, search, preview, return, download, correction ---
            context = browser.new_context(viewport=DESKTOP, accept_downloads=True)
            page, errors = open_route(context, base)
            release = page.get_attribute("[data-corpus-release]", "data-corpus-release")
            assert release == "fixture-1", release
            counts = {
                node.get_attribute("data-corpus-count"): int(node.get_attribute("data-corpus-count-value"))
                for node in page.query_selector_all("[data-corpus-count]")
            }
            assert counts == EXPECTED_COUNTS, counts
            assert counts["files"] != counts["appearances"]
            for href in OTHER_TABS:
                assert page.locator(f"nav.browse-child-tabs a[href='{href}']").count() == 1, href
            assert page.locator("nav.browse-child-tabs a[aria-current='page']").text_content().strip() == "Documents"
            assert page.locator("[data-corpus-file]").count() == 12
            captures.append({"route": ROUTE, "viewport": DESKTOP, "assertion": "landing shows release counts, downloads and the other record tabs", "render_hash": render_hash(page)})

            # Keyboard only: type, Enter, then open the first match with Enter.
            page.focus("#doc-corpus-query")
            page.keyboard.type("conformance")
            page.keyboard.press("Enter")
            page.wait_for_selector("[data-corpus-group]")
            summary = page.inner_text("[data-corpus-summary]")
            assert summary.startswith("133 pages in 3 documents · showing 20 "), summary
            assert "q=conformance" in page.url
            assert page.evaluate("document.activeElement.id") == "doc-corpus-results-heading"
            captures.append({"route": f"{ROUTE}?q=conformance", "viewport": DESKTOP, "assertion": "search groups 133 matching pages by document and shows the first 20", "render_hash": render_hash(page)})

            first = page.locator("[data-corpus-open]").first
            first_href = first.get_attribute("href")
            first.focus()
            page.keyboard.press("Enter")
            page.wait_for_selector("[data-corpus-page]")
            assert page.evaluate("document.activeElement.id") == "doc-corpus-preview-heading"
            citation = page.inner_text("[data-corpus-citation]")
            assert re.fullmatch(r"documents:fixture-1:[a-f0-9]{64}:p\d+", citation), citation
            assert page.url.endswith(first_href), (page.url, first_href)
            assert page.get_attribute("[data-corpus-permalink]", "href") == first_href
            assert page.locator("[data-corpus-original]").count() == 1
            captures.append({"route": first_href, "viewport": DESKTOP, "assertion": "preview shows the cited page, its stable link and its source", "render_hash": render_hash(page)})

            # Compare the next match, then return: focus lands on the match that was opened last.
            page.click("[data-corpus-step='1']")
            page.wait_for_function("(old) => document.querySelector('[data-corpus-citation]')?.textContent !== old", arg=citation)
            second_citation = page.inner_text("[data-corpus-citation]")
            assert second_citation != citation
            page.keyboard.press("Escape")
            page.wait_for_selector("[data-corpus-preview]", state="hidden")
            focused = page.evaluate("[document.activeElement.dataset.doc, document.activeElement.dataset.page].join(':p')")
            assert second_citation.endswith(focused), (second_citation, focused)
            assert "release=" not in page.url and "q=conformance" in page.url
            # Browser Back reopens the page that was closed; Back again returns to the first one.
            page.go_back()
            page.wait_for_selector("[data-corpus-page]")
            assert page.inner_text("[data-corpus-citation]") == second_citation

            # The stable link opens the same page on a cold load, with the search still in place.
            cold, cold_errors = open_route(context, base, first_href[len(ROUTE):])
            cold.wait_for_selector("[data-corpus-page]")
            assert cold.inner_text("[data-corpus-citation]") == citation
            assert cold.locator("[data-corpus-group]").count() >= 1
            # The correction form carries the immutable page reference.
            cold.click("[data-corpus-report]")
            cold.wait_for_selector("dialog[data-report-issue-dialog][open]")
            reported = json.loads(cold.input_value("dialog input[name='report_target']"))
            assert reported["object_id"] == citation, reported
            assert citation in cold.input_value("dialog input[name='object_id']")
            assert not cold_errors, cold_errors
            cold.close()

            # Failure control first: a failed page read stops the download, and Resume finishes it.
            page.keyboard.press("Escape")
            page.click("[data-corpus-more]")
            page.wait_for_function("() => document.querySelectorAll('[data-corpus-open]').length === 40")
            control(base, "failPageReads=1")
            page.click("[data-corpus-export-start]")
            page.wait_for_selector("[data-corpus-export-resume]", timeout=30_000)
            assert page.get_attribute("[data-corpus-export-status]", "data-corpus-export-state") == "stopped"
            assert page.locator("[data-corpus-export-file='complete']").count() == 0
            partial = page.locator("[data-corpus-export-file='incomplete']")
            if partial.count():
                assert partial.get_attribute("download").endswith(".INCOMPLETE.jsonl")
            page.click("[data-corpus-export-resume]")
            page.wait_for_selector("[data-corpus-export-file='complete']", timeout=30_000)
            resumed_digest = page.get_attribute("[data-corpus-export-file]", "data-corpus-export-sha256")

            # Download every matching page: more matches than one result page or one listing read.
            page.click("[data-corpus-export-start]")
            page.wait_for_selector("[data-corpus-export-file='complete']", timeout=30_000)
            with page.expect_download() as download_info:
                page.click("[data-corpus-export-file='complete']")
            download = download_info.value
            assert re.fullmatch(r"cityscroll-documents-fixture-1-matches-[a-f0-9]{12}\.jsonl", download.suggested_filename)
            lines = pathlib.Path(download.path()).read_text(encoding="utf-8").splitlines()
            header, rows = json.loads(lines[0]), lines[1:]
            assert (header["complete"], header["expected_pages"], header["written_pages"]) == (True, 133, 133), header
            body_digest = hashlib.sha256(("\n".join(rows) + "\n").encode("utf-8")).hexdigest()
            assert body_digest == header["rows_sha256"]
            assert body_digest == page.get_attribute("[data-corpus-export-file]", "data-corpus-export-sha256")
            assert body_digest == resumed_digest, "a resumed download is the same file as an uninterrupted one"
            assert len({json.loads(row)["citation"] for row in rows}) == 133

            # Failure control: the release changes mid-download. It expires and offers a restart.
            control(base, "expireAfterSearches=1")
            page.click("[data-corpus-export-start]")
            page.wait_for_selector("[data-corpus-export-restart]", timeout=30_000)
            assert page.get_attribute("[data-corpus-export-status]", "data-corpus-export-state") == "expired"
            assert page.locator("[data-corpus-export-file='complete']").count() == 0
            page.click("[data-corpus-export-restart]")
            page.wait_for_selector("[data-corpus-export-file='complete']", timeout=30_000)
            assert page.get_attribute("[data-corpus-release]", "data-corpus-release") == "fixture-2"
            assert "fixture-2" in page.get_attribute("[data-corpus-export-file]", "download")

            # Failure control: search stops answering. The state is explicit and Try again recovers.
            control(base, "reset=1&searchDown=1")
            page.fill("#doc-corpus-query", "tiger")
            page.keyboard.press("Enter")
            page.wait_for_selector("[data-corpus-summary][data-corpus-search-state='unavailable'] [data-corpus-retry]")
            control(base, "searchDown=0")
            page.click("[data-corpus-retry]")
            page.wait_for_selector("[data-corpus-method='ocr']")
            assert "Machine-read from a scan" in page.inner_text("[data-corpus-results]")
            assert "verified" not in page.inner_text("[data-document-corpus]").lower()
            captures.append({"route": f"{ROUTE}?q=tiger", "viewport": DESKTOP, "assertion": "a match from a scanned page is marked machine-read", "render_hash": render_hash(page)})
            # A search with no words is refused with a plain reason and no retry loop.
            page.fill("#doc-corpus-query", '""')
            page.keyboard.press("Enter")
            page.wait_for_selector("[data-corpus-summary][data-corpus-search-state='refused']")
            assert "at least one word" in page.inner_text("[data-corpus-summary]")
            # No match is an explicit empty state.
            page.fill("#doc-corpus-query", "zebra")
            page.keyboard.press("Enter")
            page.wait_for_function("() => document.querySelector('[data-corpus-summary]').textContent.startsWith('No pages match')")
            assert page.locator("[data-corpus-export]").is_hidden()
            assert not errors, errors
            context.close()

            # --- No release served: an explicit state, nothing to search or download ---
            control(base, "served=0")
            context = browser.new_context(viewport=DESKTOP)
            page, errors = open_route(context, base, "?q=conformance")
            assert page.locator("[data-corpus-state='no_release']").count() == 1
            assert page.locator("[data-corpus-file], [data-corpus-group], [data-corpus-count]").count() == 0
            assert page.locator("[data-corpus-downloads]").is_hidden()
            captures.append({"route": ROUTE, "viewport": DESKTOP, "assertion": "with no release served the page says so and lists nothing", "render_hash": render_hash(page)})
            assert not errors, errors
            context.close()
            control(base, "reset=1")

            # --- Narrow touch layout: nothing clipped, controls large enough to tap ---
            context = browser.new_context(viewport=NARROW, has_touch=True, is_mobile=True)
            page, errors = open_route(context, base, "?q=conformance&family=registers")
            page.wait_for_selector("[data-corpus-group]")
            assert page.locator("[data-corpus-filters]").get_attribute("open") is not None
            assert page.input_value("#doc-corpus-family") == "registers"
            assert page.inner_text("[data-corpus-summary]").startswith("130 pages in 1 document")
            layout = no_overflow(page)
            assert layout["scroll"] <= layout["client"] + 1 and not layout["clipped"], layout
            small = page.evaluate(
                """() => [...document.querySelectorAll('[data-document-corpus] button, [data-document-corpus] [data-corpus-open], [data-document-corpus] input, [data-document-corpus] select')]
                    .filter((el) => el.getClientRects().length && el.getBoundingClientRect().height < 43.5)
                    .map((el) => el.textContent.trim().slice(0, 30) || el.name)"""
            )
            assert not small, small
            captures.append({"route": f"{ROUTE}?q=conformance&family=registers", "viewport": NARROW, "assertion": "narrow layout keeps a scoped search within the screen with tappable controls", "render_hash": render_hash(page)})
            page.locator("[data-corpus-open]").first.tap()
            page.wait_for_selector("[data-corpus-page]")
            layout = no_overflow(page)
            assert layout["scroll"] <= layout["client"] + 1 and not layout["clipped"], layout
            assert page.locator("[data-corpus-original='withheld']").count() == 1
            assert page.locator("[data-corpus-page] a[data-corpus-original]").count() == 0
            captures.append({"route": f"{ROUTE}?q=conformance&family=registers (page open)", "viewport": NARROW, "assertion": "narrow preview fits the screen and offers no link for a withheld original", "render_hash": render_hash(page)})
            assert not errors, errors
            context.close()

            # --- Without script: the route still says what it is and where its files are ---
            context = browser.new_context(viewport=DESKTOP, java_script_enabled=False)
            page = context.new_page()
            page.goto(f"{base}{ROUTE}")
            assert page.inner_text("#doc-corpus-heading") == "Documents"
            assert page.locator("noscript").count() >= 1
            body = page.content()
            assert "/data/documents/downloads/checksums.json" in body
            for href in OTHER_TABS:
                assert f'href="{href}"' in body, href
            context.close()
            browser.close()
    finally:
        process.kill()

    # A commit cannot name itself, so the manifest records the main revision the capture was taken on.
    revision = subprocess.run(["git", "merge-base", "HEAD", "origin/main"], cwd=ROOT, capture_output=True, text=True, check=False).stdout.strip()
    elapsed = round(time.perf_counter() - started, 1)
    if update:
        manifest = {
            "schema": "cityscroll.documents_route_capture_manifest.v1",
            "revision": revision,
            "vintage": "fixture-1",
            "captures": [{"route": c["route"], "viewport": f"{c['viewport']['width']}x{c['viewport']['height']}", "assertion": c["assertion"], "render_hash": c["render_hash"]} for c in captures],
        }
        MANIFEST.parent.mkdir(parents=True, exist_ok=True)
        MANIFEST.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        print(f"wrote {MANIFEST.relative_to(ROOT)} ({len(captures)} captures)")
    else:
        committed = json.loads(MANIFEST.read_text(encoding="utf-8"))
        assert set(committed) == {"schema", "revision", "vintage", "captures"}, sorted(committed)
        expected = [(c["route"], f"{c['viewport']['width']}x{c['viewport']['height']}", c["assertion"], c["render_hash"]) for c in captures]
        actual = [(c["route"], c["viewport"], c["assertion"], c["render_hash"]) for c in committed["captures"]]
        for entry in committed["captures"]:
            assert set(entry) == {"route", "viewport", "assertion", "render_hash"}, sorted(entry)
        assert actual == expected, "rendered text differs from the committed capture manifest; rerun with --update and review"
    print(json.dumps({"spec": "document_corpus_search", "captures": len(captures), "counts": EXPECTED_COUNTS, "matching_pages_downloaded": 133, "elapsed_s": elapsed, "result": "pass"}))


if __name__ == "__main__":
    run(update="--update" in sys.argv[1:])
