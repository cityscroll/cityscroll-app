#!/usr/bin/env python3
"""Keyboard and click check for the five-stage procurement lifecycle spine.

Renders the Procurement and Notice documents with the production renderers,
serves them beside the real stylesheets and boot modules, and drives them in a
browser at a desktop and a phone width. Screenshots stay under the ignored
.artifacts directory; nothing here writes an image into the repository.

Asserts that the spine sits under the title and above the browser note, that
every one of the five stages opens its own panel by click, Enter, Space and the
arrow keys, that a stage with no record says so, that a fresh load carries no
browser-save error, and that the error appears only after a save the reader
asked for failed.
"""

from __future__ import annotations

import functools
import http.server
import json
import pathlib
import shutil
import subprocess
import sys
import tempfile
import threading

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parents[2]
ARTIFACTS = ROOT / ".artifacts" / "procurement-lifecycle-spine"
STAGES = ("plan", "solicitation", "award", "registered_contract", "payments")
VIEWPORTS = ((1440, 900), (390, 844), (360, 740))
ERROR_TEXT = "Could not save in this browser"


class Handler(http.server.SimpleHTTPRequestHandler):
    pages: pathlib.Path

    def translate_path(self, path):  # noqa: D401 - stdlib hook
        clean = path.split("?", 1)[0].split("#", 1)[0]
        if clean.startswith("/__pages/"):
            return str(self.pages / clean[len("/__pages/"):])
        return super().translate_path(path)

    def log_message(self, *_):
        pass


def serve(pages: pathlib.Path):
    handler = functools.partial(Handler, directory=str(ROOT / "site"))
    Handler.pages = pages
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def assert_no_overflow(page, label):
    overflow = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
    check(overflow <= 1, f"{label}: horizontal overflow of {overflow}px")


def selected(page, prefix):
    return page.evaluate(
        "(prefix) => [...document.querySelectorAll(`[role=tab][id^=${prefix}-tab-]`)]"
        ".filter(t => t.getAttribute('aria-selected') === 'true').map(t => t.dataset.lifecycleStage)",
        prefix,
    )


def visible_panels(page, prefix):
    return page.evaluate(
        "(prefix) => [...document.querySelectorAll(`[role=tabpanel][id^=${prefix}-panel-]`)]"
        ".filter(p => !p.hidden && p.getBoundingClientRect().height > 0).map(p => p.dataset.lifecyclePanel)",
        prefix,
    )


def exercise_spine(page, prefix, label):
    tabs = page.locator(f"[role=tab][id^={prefix}-tab-]")
    check(tabs.count() == 5, f"{label}: expected five stage tabs, found {tabs.count()}")
    # Click each stage in turn.
    for stage in STAGES:
        page.locator(f"#{prefix}-tab-{stage}").click()
        check(selected(page, prefix) == [stage], f"{label}: click did not select {stage}")
        check(visible_panels(page, prefix) == [stage], f"{label}: click did not open only {stage}")
    # A fresh load, then real Tab presses from the top of the document until the
    # first stage is reached; walk all five with Tab, opening each with Enter or Space.
    page.reload(wait_until="load")
    page.wait_for_selector("[data-lifecycle-spine-ready='1']", timeout=10_000)
    for _ in range(80):
        page.keyboard.press("Tab")
        if page.evaluate("() => document.activeElement && document.activeElement.id") == f"{prefix}-tab-plan":
            break
    else:
        raise AssertionError(f"{label}: Tab never reached the first lifecycle stage")
    for index, stage in enumerate(STAGES):
        focused = page.evaluate("() => document.activeElement && document.activeElement.id")
        check(focused == f"{prefix}-tab-{stage}", f"{label}: Tab order reached {focused}, expected {stage}")
        outline = page.evaluate("() => getComputedStyle(document.activeElement).outlineStyle")
        check(outline != "none", f"{label}: {stage} has no visible focus indicator")
        page.keyboard.press("Enter" if index % 2 == 0 else "Space")
        check(selected(page, prefix) == [stage], f"{label}: {'Enter' if index % 2 == 0 else 'Space'} did not select {stage}")
        check(visible_panels(page, prefix) == [stage], f"{label}: key did not open only {stage}")
        if index < len(STAGES) - 1:
            page.keyboard.press("Tab")
    # Arrow keys, Home and End move between stages.
    page.keyboard.press("Shift+Tab")
    page.keyboard.press("Shift+Tab")
    page.keyboard.press("Shift+Tab")
    page.keyboard.press("Shift+Tab")
    check(page.evaluate("() => document.activeElement.id") == f"{prefix}-tab-plan", f"{label}: Shift+Tab back to the first stage")
    page.keyboard.press("ArrowRight")
    check(selected(page, prefix) == ["solicitation"], f"{label}: ArrowRight")
    page.keyboard.press("End")
    check(selected(page, prefix) == ["payments"], f"{label}: End")
    page.keyboard.press("Home")
    check(selected(page, prefix) == ["plan"], f"{label}: Home")
    page.keyboard.press("ArrowLeft")
    check(selected(page, prefix) == ["payments"], f"{label}: ArrowLeft wraps")


def check_document(page, base, route, prefix, label, width, shot):
    page.set_viewport_size({"width": width, "height": 844 if width < 600 else 900})
    page.goto(f"{base}/__pages/{route}", wait_until="load")
    page.wait_for_selector("[data-lifecycle-spine-ready='1']", timeout=10_000)
    check(ERROR_TEXT not in page.inner_text("body"), f"{label}: fresh load shows the browser-save error")
    check(ERROR_TEXT not in page.content().replace("hidden", ""), f"{label}: fresh markup carries the error sentence")
    check(page.locator("[data-pursuit-error]").first.is_hidden(), f"{label}: error slot visible on fresh load")
    y = page.evaluate(
        "() => ({ h1: document.querySelector('h1').getBoundingClientRect().top,"
        " spine: document.querySelector('[data-lifecycle-spine]').getBoundingClientRect().top,"
        " note: document.querySelector('[data-pursuit-summary]').getBoundingClientRect().top })"
    )
    check(y["h1"] < y["spine"] < y["note"], f"{label}: order title, spine, note was {y}")
    check(
        page.evaluate("() => document.querySelector('[data-pursuit-disclosure]').open") is False,
        f"{label}: the browser note starts open",
    )
    check("Add browser note" in page.locator("[data-pursuit-summary]").inner_text(), f"{label}: summary label")
    assert_no_overflow(page, label)
    # No stage name is split across lines mid-word (one line for a single word).
    for node in page.locator(".lifecycle-node-label").all():
        words = node.inner_text().split()
        lines = page.evaluate(
            "(el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight))",
            node.element_handle(),
        )
        check(lines <= len(words), f"{label}: stage name '{node.inner_text()}' wraps to {lines} lines")
    page.screenshot(path=str(shot), full_page=False)
    exercise_spine(page, prefix, label)
    assert_no_overflow(page, f"{label} after interaction")


def check_browser_note(browser, base):
    context = browser.new_context(viewport={"width": 390, "height": 844})
    page = context.new_page()
    page.goto(f"{base}/__pages/procurement.html", wait_until="load")
    page.wait_for_selector("[data-pursuit-controls-ready='1']", timeout=10_000)
    page.locator("[data-pursuit-summary]").click()
    check(page.evaluate("() => document.querySelector('[data-pursuit-disclosure]').open"), "note did not open")
    page.locator('[data-pursuit-decision="pursuing"]').click()
    check(page.locator("[data-pursuit-error]").is_hidden(), "a working save showed the error")
    check("Pursuing" in page.locator("[data-pursuit-summary]").inner_text(), "saved state missing from the summary")
    context.close()
    failing = browser.new_context(viewport={"width": 390, "height": 844})
    failing.add_init_script(
        "Storage.prototype.setItem = function () { const e = new Error('quota'); e.name = 'QuotaExceededError'; throw e; };"
    )
    page = failing.new_page()
    page.goto(f"{base}/__pages/procurement.html", wait_until="load")
    page.wait_for_selector("[data-pursuit-controls-ready='1']", timeout=10_000)
    check(ERROR_TEXT not in page.inner_text("body"), "blocked storage alone showed the error on load")
    page.locator("[data-pursuit-summary]").click()
    page.locator('[data-pursuit-decision="pursuing"]').click()
    check(ERROR_TEXT in page.locator("[data-pursuit-error]").inner_text(), "a failed save did not say so")
    failing.close()


def main() -> int:
    ARTIFACTS.mkdir(parents=True, exist_ok=True)
    pages = pathlib.Path(tempfile.mkdtemp(prefix="lifecycle-spine-"))
    try:
        generated = subprocess.run(
            ["node", str(ROOT / "test/functional/assets/lifecycle_spine_pages.mjs"), str(pages)],
            check=True, capture_output=True, text=True,
        )
        print(generated.stdout.strip())
        meta = json.loads((pages / "discrepancy.json").read_text())
        check(("registered_contract", "discrepancy") in [tuple(item) for item in meta["stages"]], "fixture lost its discrepancy")
        server = serve(pages)
        base = f"http://127.0.0.1:{server.server_address[1]}"
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch()
            for width, _height in VIEWPORTS:
                context = browser.new_context(viewport={"width": width, "height": 900})
                page = context.new_page()
                check_document(page, base, "procurement.html", "lifecycle", f"procurement@{width}", width,
                               ARTIFACTS / f"procurement-{width}.png")
                check_document(page, base, "notice.html", "notice-lifecycle", f"notice@{width}", width,
                               ARTIFACTS / f"notice-{width}.png")
                page.goto(f"{base}/__pages/discrepancy.html", wait_until="load")
                page.wait_for_selector("[data-lifecycle-spine-ready='1']")
                check(selected(page, "lifecycle") == ["registered_contract"], "a discrepancy stage should open first")
                check(page.locator("[data-lifecycle-compare='original_amount'] tbody tr").count() == 2,
                      "both figures should sit side by side")
                page.locator("#lifecycle-tab-plan").click()
                check("Not observed" in page.locator("#lifecycle-panel-plan").inner_text(), "unobserved stage must say so")
                assert_no_overflow(page, f"discrepancy@{width}")
                context.close()
            check_browser_note(browser, base)
            browser.close()
        print("procurement lifecycle spine: ok")
        return 0
    finally:
        shutil.rmtree(pages, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
