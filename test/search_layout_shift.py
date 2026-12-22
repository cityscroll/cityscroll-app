"""Delayed search results must not move the page.

A phone and a desktop viewport load /search/?q=housing with the result
endpoints held back. Cumulative layout shift has to stay at or below 0.1.
The score is from the layout-shift API on a fixture, not from live data.
"""

from __future__ import annotations

import json
import sys
import threading
import time
import unittest
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

REPO = Path(__file__).resolve().parents[1]
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

from tools.cityscroll_browser import sync_playwright
SITE = REPO / "site"
CLS_LIMIT = 0.1
VIEWPORTS = ((390, 844), (1280, 800))

OBSERVER = """
(() => {
  window.__cls = 0;
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (!entry.hadRecentInput) window.__cls += entry.value;
    }
  }).observe({type: "layout-shift", buffered: true});
})();
"""


def _result(index):
    title = f"Housing preservation contract {index} for new construction"
    return {
        "schema": "cityscroll.search_document.v1",
        "result_schema": "cityscroll.universal_search_result.v1",
        "outcome": "indexed",
        "object_ref": f"procurement:fixture-housing-{index}",
        "object_type": "procurement",
        "entity_type": "procurement",
        "domain": "contracts",
        "lens": "notices",
        "canonical_href": f"/browse/contracts/?mode=award&q=fixture-housing-{index}",
        "source_route": f"/browse/contracts/?mode=award&q=fixture-housing-{index}",
        "title": title,
        "summary": "Published housing record. " * 8,
        "search_text": title,
        "source_family": "functional_fixture",
        "source_observation_refs": [f"fixture:housing:{index}"],
        "classification": {"method": "fixture", "basis": "layout shift"},
        "provenance": {"producer": "functional_fixture.v1", "lifecycle": {"state": "active"}},
        "match_fields": [{
            "field": "title",
            "matched_term": "housing",
            "source_observation_ref": f"fixture:housing:{index}",
        }],
        "match_evidence": {
            "field": "title",
            "matched_normalized_term": "housing",
            "source_identifier": f"fixture:housing:{index}",
            "snippet": {"text": title, "mark_start": 0, "mark_end": 7},
        },
        "keyword_evidence": {"status": "matched", "message": None},
        "ranking": {"lifecycle_state": "active"},
    }


def _candidates():
    text = "Housing notice\n" + ("Affordable housing passage. " * 30)
    candidates = []
    for native_id, family in (
        ("20260715041", "rules"),
        ("20260723022", "meetings"),
        ("20260723023", "land"),
    ):
        source_id = f"city_record_notice:{native_id}"
        passage_id = f"{source_id}:p0001"
        candidates.append({
            "candidate_id": passage_id,
            "civic_object_family": family,
            "source": {
                "id": source_id,
                "family": "city_record_notice",
                "native_id": native_id,
                "title": "Housing notice",
                "url": f"https://a856-cityrecord.nyc.gov/RequestDetail/{native_id}",
                "canonical_href": f"/notices/{native_id}",
            },
            "passage": {
                "id": passage_id,
                "text": text,
                "text_state": "retained",
                "boundary": {"start": 0, "end": len(text)},
            },
            "method": "lexical_fallback_v1",
            "matched_terms": ["housing"],
            "hard_scope_state": "matched",
            "coverage_state": "partial",
            "freshness": {"state": "observed", "observed_on": "2026-08-04"},
        })
    return {
        "schema": "cityscroll.semantic_retrieval.candidate_response.v1",
        "query": "housing",
        "method": "lexical_fallback_v1",
        "corpus": {
            "schema": "cityscroll.semantic_retrieval.corpus_manifest.v1",
            "manifest_version": 1,
            "manifest_sha256": "236a61160a3d2fd27c4d6010c4ccae824917b65bea27dddf2f8874293158c50f",
            "content_sha256": "b" * 64,
            "observed_on": "2026-08-04",
        },
        "index": {
            "schema": "cityscroll.semantic_retrieval.source_passage_map.v1",
            "version": "acf9e6484f95ca814320e2ae8e2480dd9cd684e53d4764f8ce31e9530ef2028e",
            "corpus_sha256": "d" * 64,
            "observed_on": "2026-08-04",
        },
        "hard_scope": {"state": "unscoped", "filters": {}},
        "coverage": {"state": "partial", "boundary": "Bounded committed source set."},
        "candidates": candidates,
    }


def _keyword():
    return {
        "schema": "cityscroll.exact_search_response.v1",
        "query": "housing",
        "results": [_result(index) for index in range(4)],
        "lanes": [],
    }


class _Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(SITE), **kwargs)

    def log_message(self, _format, *_args):
        return

    def translate_path(self, path):
        relative = unquote(urlparse(path).path).lstrip("/")
        if relative.startswith("capabilities/"):
            return str(REPO / relative)
        return super().translate_path(path)


class SearchLayoutShiftTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = f"http://127.0.0.1:{cls.server.server_address[1]}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def _measure(self, width, height):
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            page = browser.new_page(viewport={"width": width, "height": height})
            page.add_init_script(OBSERVER)

            def fulfill(route):
                url = route.request.url
                if "/search/candidates" in url:
                    body = _candidates()
                elif "/search?" in url or url.rstrip("/").endswith("/search"):
                    body = _keyword()
                else:
                    body = {}
                time.sleep(0.7)
                route.fulfill(status=200, content_type="application/json", body=json.dumps(body))

            page.route("https://api.cityscroll.org/**", fulfill)
            page.route("https://cityscroll-worker.crol-worker.workers.dev/**", fulfill)
            page.route("https://fonts.googleapis.com/**", lambda route: route.abort())
            page.route("https://fonts.gstatic.com/**", lambda route: route.abort())
            page.goto(f"{self.base}/search/?q=housing", wait_until="commit")
            page.wait_for_selector(".topic-search-result", timeout=15000)
            page.wait_for_timeout(400)
            paint = page.evaluate(
                """() => {
                  const entry = performance.getEntriesByType('paint')
                    .find((row) => row.name === 'first-contentful-paint');
                  return entry ? entry.startTime : 0;
                }"""
            )
            cls_score = page.evaluate("() => window.__cls")
            cards = page.locator(".topic-search-result").count()
            browser.close()
        self.assertGreater(cards, 0, "fixture results did not render")
        self.assertLess(paint, 700, f"first paint regressed to {paint:.0f}ms")
        self.assertLessEqual(cls_score, CLS_LIMIT, f"{width}px CLS {cls_score:.3f}")
        return cls_score

    def test_phone_and_desktop_keep_cls_within_limit(self):
        for width, height in VIEWPORTS:
            with self.subTest(width=width, height=height):
                self._measure(width, height)


if __name__ == "__main__":
    unittest.main()
