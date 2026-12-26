"""An agency page opens with a summary, and its long sections open in place.

Measured on the built Environmental Protection page at 1280 px wide: the page
is under 5,000 px tall with every section closed, each summary row lands on
visible content, and every link the page carries is still reachable once its
section is opened. The page reads only build-time data, so no clock is needed.
"""

from __future__ import annotations

import functools
import pathlib
import re
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

from cityscroll_browser import sync_playwright


ROOT = pathlib.Path(__file__).parents[2]
AGENCY_PATH = "/agencies/environmental-protection/"
MAX_HEIGHT = 5_000
SUMMARY_ORDER = ["buying_now", "contracts", "board_requests", "rules_mandates", "hearings"]


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


def open_settled(page, url: str) -> None:
    page.goto(url, wait_until="networkidle", timeout=60_000)
    page.wait_for_selector('main[data-civic-object-settled="true"]', timeout=20_000)


def main() -> None:
    handler = functools.partial(QuietHandler, directory=str(ROOT / "site"))
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            page = browser.new_page(viewport={"width": 1280, "height": 900})
            open_settled(page, base + AGENCY_PATH)

            height = page.evaluate("document.documentElement.scrollHeight")
            assert height < MAX_HEIGHT, f"page is {height}px tall"
            assert page.locator("main h1").count() == 1

            rows = page.locator("a.agency-summary-row")
            ids = [rows.nth(i).get_attribute("data-agency-summary-row") for i in range(rows.count())]
            assert ids, "no summary rows"
            assert ids == [row for row in SUMMARY_ORDER if row in ids], ids
            for i in range(rows.count()):
                text = rows.nth(i).inner_text()
                # Every figure is followed by a noun, never left bare. Dates in
                # words and the fiscal year number are not counts.
                counts = re.sub(r"[A-Z][a-z]{2} \d{1,2}, \d{4}", "", text)
                counts = re.sub(r"fiscal year \d{4}", "", counts)
                for match in re.finditer(r"\$?\d[\d,]*", counts):
                    assert re.match(r" [A-Za-z]", counts[match.end():]), (text, match.group(0))
                assert not re.search(r"\b0 (open|registered|budget|rule|mandate|upcoming)", text), text

            hrefs = [rows.nth(i).get_attribute("href") for i in range(rows.count())]
            for href in hrefs:
                open_settled(page, base + AGENCY_PATH)
                page.locator(f'a.agency-summary-row[href="{href}"]').click()
                target = page.locator(href)
                target.wait_for(state="attached", timeout=10_000)
                page.wait_for_function(
                    """(id) => {
                      const node = document.getElementById(id);
                      if (!node) return false;
                      for (let el = node; el; el = el.parentElement) {
                        if (el.tagName === 'DETAILS' && !el.open) return false;
                      }
                      const own = node.querySelector(':scope > details.agency-fold');
                      return !own || own.open;
                    }""",
                    arg=href[1:],
                    timeout=10_000,
                )
                assert target.is_visible(), href

            # Closed sections hide nothing for good: opening every disclosure
            # makes every link in the page visible.
            open_settled(page, base + AGENCY_PATH)
            closed_links = page.evaluate(
                "[...document.querySelectorAll('main details:not([open]) a[href]')].length"
            )
            assert closed_links > 0
            page.evaluate("document.querySelectorAll('main details').forEach((d) => { d.open = true; })")
            hidden = page.evaluate(
                """[...document.querySelectorAll('main a[href]')]
                  .filter((a) => !a.closest('[hidden], #edge-provenance'))
                  // The page already hides a link to a conformance list it does not carry.
                  .filter((a) => !(a.getAttribute('href') || '').endsWith('#mandates-conformance')
                    || document.getElementById('mandates-conformance'))
                  .filter((a) => !a.getClientRects().length)
                  .map((a) => a.getAttribute('href'))"""
            )
            assert not hidden, hidden[:10]

            # The budget requests open by borough and add up to the section total.
            section = page.locator("#agency-budget-requests")
            total = int(section.get_attribute("data-request-count"))
            boroughs = page.locator("#agency-budget-requests details.agency-budget-requests-borough")
            assert boroughs.count() >= 1
            summed = sum(int(boroughs.nth(i).get_attribute("data-request-count")) for i in range(boroughs.count()))
            assert summed == total, (summed, total)
            browser.close()
    finally:
        server.shutdown()

    print(f"agency page opens with a summary ({height}px tall at 1280px)")


if __name__ == "__main__":
    main()
