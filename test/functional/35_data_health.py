"""Data health lists out-of-date records first and fits a phone.

The edge renders this address, so the page is rendered here with fixed dates and
served in its place. The stylesheets come from the local site.
"""
import os
import subprocess
from pathlib import Path

from cityscroll_browser import sync_playwright

BASE = os.environ.get("CROL_BASE", "http://localhost:8000/")
ROOT = Path(__file__).resolve().parents[2]
RENDER = """
import { RECORD_DATE_READINGS } from "./capabilities/record_date_readings.mjs";
import { recordDateRows, renderRecordDatesPage } from "./site/record_dates_page.mjs";
const old = "community_board_meetings";
process.stdout.write(renderRecordDatesPage(recordDateRows(RECORD_DATE_READINGS.flatMap(({ kinds }) => kinds).map((kind) => (
  { kind, last_read_at: kind === old ? "2026-12-10" : "2026-12-29", state: kind === old ? "behind" : "current" })))));
"""


def test_data_health_page():
    html = subprocess.run(["node", "--input-type=module", "-e", RENDER], cwd=ROOT, check=True, capture_output=True, text=True).stdout
    with sync_playwright() as pw:
        system_chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        launch_options = {"executable_path": system_chrome} if os.path.exists(system_chrome) else {}
        browser = pw.chromium.launch(**launch_options)
        for width in (1280, 375):
            page = browser.new_page(viewport={"width": width, "height": 900})
            page.route("**/data-health/", lambda route: route.fulfill(body=html, content_type="text/html; charset=utf-8"))
            page.goto(BASE + "data-health/", timeout=30000)
            assert page.locator("h1").count() == 1
            rows = page.locator("table.record-dates tbody tr")
            assert rows.count() >= 12
            first = rows.first.inner_text()
            assert "Community board meetings" in first and "December 10, 2026" in first and "Out of date" in first, first
            assert page.locator("table.record-dates tbody a").count() == rows.count()
            assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth"), f"page is wider than {width}"
            page.close()
        print("OK Data health lists old copies first, links every City page, and fits a phone")
        browser.close()


if __name__ == "__main__":
    test_data_health_page()
