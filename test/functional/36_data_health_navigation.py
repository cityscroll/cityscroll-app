"""Stats and the home footer link to Data health."""
import os
from cityscroll_browser import sync_playwright

BASE = os.environ.get("CROL_BASE", "http://localhost:8000/")

with sync_playwright() as pw:
    system_chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    launch_options = {"executable_path": system_chrome} if os.path.exists(system_chrome) else {}
    browser = pw.chromium.launch(**launch_options)
    page = browser.new_page()

    page.goto(BASE + "stats.html", timeout=30000)
    page.wait_for_selector("#msg", timeout=15000)
    health = page.locator('a[href$="data-health/"], a[href="/data-health/"], a[href="data-health/"]')
    assert health.count() == 1
    print("OK stats page links to Data health")

    page.goto(BASE + "index.html", timeout=30000)
    home_health = page.locator('a[href$="data-health/"], a[href="/data-health/"], a[href="data-health/"]')
    assert home_health.count() == 1
    print("OK home footer links to Data health")

    browser.close()
