"""Regression: Near You map wait uses the page settle signal, not a timing guess.

The browser-a11y mobile-viewport check flaked when it opened the Areas directory
before enhanced map init rewrote `#near-area-list`, leaving the first area link
hidden forever. This focused proof:

1. Holds the simplified NTA layer in the page fetch, releases it on the settle
   clock, and shows that wait still reaches ready and the directory opens.
2. Aborts that layer forever and shows the same wait still fails (positive
   control) instead of treating a never-ready map as success.
"""

from __future__ import annotations

import functools
import http.server
import json
import os
from pathlib import Path
import sys
import threading
import time

from cityscroll_browser import TimeoutError as PlaywrightTimeoutError, sync_playwright

ROOT = Path(__file__).parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "test" / "functional" / "assets"))
from ci_waits import wait_for_locator, wait_for_near_you_geography_map  # noqa: E402
from tools.local_site_server import QuietHandler  # noqa: E402
from fixture_clock import pin_fixture_clock  # noqa: E402

BASE = os.environ.get("CROL_BASE", "")
NEAR_YOU_ROUTE = "near-you/"
SLOW_LAYER_DELAY_MS = 2_500
NEVER_READY_TIMEOUT_MS = 2_500


def page_has_map_host(page) -> bool:
    # The unselected address-first page is a search. It has no map host and
    # does not fetch a geography layer. A chosen place, and any older shell
    # that still draws the map, keeps the host.
    return page.locator("#near-map-enhanced, [data-near-surface-panel='map']").count() > 0


def assert_address_first_does_not_settle_a_map(page) -> None:
    wait_for_locator(
        page.locator("form.near-geo-search"),
        label="Near you address search",
    )
    snapshot = geography_map_snapshot(page)
    assert snapshot["hasMap"] is False, snapshot
    assert snapshot["state"] in {None, ""}, snapshot
    assert snapshot["layerCount"] == 0, snapshot
    assert page.locator(".near-area-list a").count() == 0, snapshot


def open_near_you_directory_list(page) -> None:
    disclosure = page.locator("[data-geography-directory-list] > summary")
    if disclosure.count() == 0:
        return
    details = page.locator("[data-geography-directory-list]")
    if details.count() > 0 and details.first.get_attribute("open") is not None:
        return
    disclosure.first.click()
    page.wait_for_function(
        """() => Boolean(document.querySelector("[data-geography-directory-list]")?.open)""",
        timeout=15_000,
    )


# Hold the simplified NTA layer inside the page. A Playwright route handler
# shares the dispatcher with the settle poll: a wait inside the handler is
# cancelled, and fulfilling after the handler returns never reaches the page
# on the runner's browser client. The page's own fetch still uses the local
# site server, which is the process that has the layer file.
LAYER_HOLD_SCRIPT = """
(() => {
  const original = window.fetch.bind(window);
  window.__nearLayerReleaseAt = 0;
  window.__nearLayerHang = %s;
  window.fetch = function(input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    if (!url.includes("/data/geography/layers/nta2020/")) {
      return original(input, init);
    }
    if (window.__nearLayerHang) return new Promise(() => {});
    const wait = new Promise((resolve) => {
      const tick = () => {
        if (window.__nearLayerReleaseAt && Date.now() >= window.__nearLayerReleaseAt) {
          resolve();
          return;
        }
        setTimeout(tick, 50);
      };
      tick();
    });
    return wait.then(() => original(input, init));
  };
})();
"""


def install_layer_hold(page, *, hang: bool = False) -> None:
    page.add_init_script(LAYER_HOLD_SCRIPT % ("true" if hang else "false"))


def release_layer_after(page, delay_ms: int) -> None:
    page.evaluate(
        """(delay) => { window.__nearLayerReleaseAt = Date.now() + delay; }""",
        delay_ms,
    )


def geography_map_snapshot(page) -> dict:
    return page.evaluate(
        """() => {
          const root = document.querySelector('[data-near-you-root]');
          return {
            enhanced: root?.dataset.enhanced || null,
            state: root?.dataset.nearGeographyMapState || null,
            layerCount: Number(root?.dataset.nearGeographyLayerCount || 0),
            hasMap: Boolean(document.querySelector('#near-map-enhanced')),
          };
        }"""
    )


def wait_for_near_you_enhanced(page, *, label: str) -> None:
    wait_for_locator(
        page.locator("#near-geo-heading, [data-near-surface='map'], .near-geo-workspace").first,
        label=label,
    )
    page.wait_for_function(
        """() => document.querySelector("[data-near-you-root]")?.dataset.enhanced === "true" """,
        timeout=45_000,
    )


def assert_slow_map_wait_then_directory(page, base: str) -> None:
    install_layer_hold(page)
    page.goto(f"{base}{NEAR_YOU_ROUTE}", wait_until="domcontentloaded", timeout=30_000)
    wait_for_near_you_enhanced(page, label="Near you mobile surface")
    if not page_has_map_host(page):
        assert_address_first_does_not_settle_a_map(page)
        return
    # Scripting has enhanced the shell, but the held layer keeps settle on
    # loading. The wait must stay pending until data-near-geography-map-state
    # becomes ready with a layer count.
    early = geography_map_snapshot(page)
    assert early["enhanced"] == "true", early
    assert early["state"] in {None, "", "loading"}, early

    started = time.monotonic()
    # Start the delay only after the settle clock. The page fetch then waits
    # out that delay and reads the layer from the site server.
    release_layer_after(page, SLOW_LAYER_DELAY_MS)
    settled_ok = False
    deadline = started + 45
    while time.monotonic() < deadline:
        settled_ok = page.evaluate(
            """() => {
              const root = document.querySelector('[data-near-you-root]');
              if (!root || root.dataset.enhanced !== 'true') return false;
              return root.dataset.nearGeographyMapState === 'ready'
                && Number(root.dataset.nearGeographyLayerCount || 0) > 0;
            }"""
        )
        if settled_ok:
            break
        page.wait_for_timeout(100)
    elapsed_ms = (time.monotonic() - started) * 1000
    assert settled_ok, (
        "slow map wait expired before the layer was ready: "
        + json.dumps(geography_map_snapshot(page))
    )
    assert elapsed_ms >= SLOW_LAYER_DELAY_MS * 0.6, (
        f"settle wait returned too quickly ({elapsed_ms:.0f}ms) to have observed the slow layer"
    )

    settled = page.evaluate(
        """() => ({
          state: document.querySelector('[data-near-you-root]')?.dataset.nearGeographyMapState || null,
          layerCount: Number(document.querySelector('[data-near-you-root]')?.dataset.nearGeographyLayerCount || 0),
        })"""
    )
    assert settled["state"] == "ready", settled
    assert settled["layerCount"] > 0, settled

    open_near_you_directory_list(page)
    wait_for_locator(
        page.locator(".near-area-list a").first,
        label="Near you map area link after slow map",
        attempts=1,
    )


def assert_never_ready_map_wait_fails(page, base: str) -> None:
    install_layer_hold(page, hang=True)
    page.goto(f"{base}{NEAR_YOU_ROUTE}", wait_until="domcontentloaded", timeout=30_000)
    wait_for_near_you_enhanced(page, label="Near you mobile surface before never-ready wait")
    if not page_has_map_host(page):
        # No map host can become ready. The settle wait must still fail.
        assert_address_first_does_not_settle_a_map(page)
    try:
        wait_for_near_you_geography_map(
            page,
            timeout=NEVER_READY_TIMEOUT_MS,
            attempts=1,
            label="Near you geography map never ready",
        )
    except PlaywrightTimeoutError:
        state = page.evaluate(
            """() => document.querySelector('[data-near-you-root]')?.dataset.nearGeographyMapState || null"""
        )
        # A hung layer must remain unsettled; ready would weaken the control.
        assert state != "ready", state
        return
    raise AssertionError("never-ready map wait returned success; expected a timeout failure")


def run(base: str) -> None:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)

        slow = browser.new_context(viewport={"width": 360, "height": 780}, has_touch=True)
        pin_fixture_clock(slow)
        slow_page = slow.new_page()
        assert_slow_map_wait_then_directory(slow_page, base)
        slow.close()

        never = browser.new_context(viewport={"width": 360, "height": 780}, has_touch=True)
        pin_fixture_clock(never)
        never_page = never.new_page()
        assert_never_ready_map_wait_fails(never_page, base)
        never.close()

        browser.close()


def main() -> None:
    global BASE
    server = None
    thread = None
    try:
        if not BASE:
            handler = functools.partial(QuietHandler, directory=str(ROOT / "site"))
            server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            BASE = f"http://127.0.0.1:{server.server_port}/"
        run(BASE)
        print("OK near-you map wait: slow settle succeeds; never-ready still fails")
    finally:
        if server:
            server.shutdown()
            if thread:
                thread.join(timeout=5)
            server.server_close()


if __name__ == "__main__":
    main()
