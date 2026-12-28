#!/usr/bin/env python3
"""Browser regression: only Near You asks for location on load; empty Zoning can widen.

Near You asks once per session on a fresh load with no place chosen, as the
site owner decided; every other route asks only after an explicit press.
"""

from __future__ import annotations

import functools
import json
import re
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys
import threading

from cityscroll_browser import sync_playwright


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "test" / "functional" / "assets"))
from i18n_fixtures import install_routes  # noqa: E402
from ci_waits import wait_for_function  # noqa: E402


class RouteAwareHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (ConnectionResetError, BrokenPipeError):
            # A browser dropping its end mid-transition is routine, not a server
            # defect. Without this the default handler dumps one traceback per
            # occurrence, and the cascade buries the check's real result in the
            # evidence log. Same posture as tools/local_site_server.QuietHandler.
            self.close_connection = True

    def do_GET(self):
        if self.path.startswith("/browse/_code/"):
            return super().do_GET()
        route = self.path.split("?", 1)[0].rstrip("/")
        if route == "/now" or route == "/browse" or route.startswith("/browse/"):
            self.path = "/index.html"
        super().do_GET()


def install_probe(context) -> None:
    context.add_init_script(
        """
        (() => {
          window.__geoCalls = 0;
          Object.defineProperty(navigator, "geolocation", {
            configurable: true,
            value: { getCurrentPosition(_success, error) {
              window.__geoCalls += 1;
              error?.({ code: 1, message: "fixture denial" });
            } },
          });
        })();
        """
    )


def main() -> None:
    # Browser checks must use the Pages-shaped artifact because the homepage
    # imports shared capability modules that are published beside site assets.
    public_root = ROOT / "_site" if (ROOT / "_site" / "index.html").is_file() else ROOT / "site"
    handler = functools.partial(RouteAwareHandler, directory=str(public_root))
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_port}/"
    routes = [
        "", "now/", "near-you/", "following/", "browse/", "browse/contracts/",
        "browse/staffing/", "browse/zoning/", "browse/property/", "browse/rules/",
        "browse/meetings/",
    ]
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            for route in routes:
                context = browser.new_context(viewport={"width": 390, "height": 844})
                install_probe(context)
                page = context.new_page()
                install_routes(page)
                page.goto(base + route, wait_until="domcontentloaded")
                wait_for_function(
                    page,
                    "() => document.readyState !== 'loading'",
                    label=f"{route or 'home'} document settled",
                )
                if route == "near-you/":
                    # Near You's own load-time request, answered by the probe's refusal.
                    # An automatic request that is refused stays silent: no denial banner.
                    wait_for_function(
                        page,
                        "() => window.__geoCalls === 1",
                        label="near-you load-time request answered",
                    )
                    assert page.evaluate("window.__geoCalls") == 1, route
                    assert not re.search(
                        r"not granted|denied|blocked",
                        page.locator("[data-map-status]").text_content() or "",
                        re.I,
                    ), route
                else:
                    assert page.evaluate("window.__geoCalls") == 0, route
                context.close()

            context = browser.new_context(viewport={"width": 390, "height": 844})
            install_probe(context)
            page = context.new_page()
            install_routes(page)
            page.goto(base + "near-you/", wait_until="networkidle")
            wait_for_function(
                page,
                "() => window.__geoCalls === 1",
                label="near-you asks once on load",
            )
            # The same session does not ask again on a later load.
            page.goto(base + "near-you/", wait_until="networkidle")
            assert page.evaluate("window.__geoCalls") == 0
            # The address-first page puts Use my location on the search.
            # Older pages keep that button inside the secondary disclosure.
            summary = page.locator(".near-entry-secondary > summary")
            if summary.count() > 0:
                summary.click()
            wait_for_function(
                page,
                "() => { const button = document.querySelector('[data-use-location]'); return Boolean(button) && !button.hidden; }",
                label="use my location is available",
            )
            page.locator("[data-use-location]").click()
            assert page.evaluate("window.__geoCalls") == 1
            context.close()

            context = browser.new_context(viewport={"width": 390, "height": 844})
            install_probe(context)
            page = context.new_page()
            install_routes(page)
            page.route(
                "**/data/land_default_ulurp.json",
                lambda route: route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps({"schema_version": 1, "projects": [], "outcomes": []}),
                ),
            )
            page.route(
                "**/data/zap_projects_warehouse_lookup.json",
                lambda route: route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps({"schema_version": 1, "rows": []}),
                ),
            )
            page.route(
                "**/data/land_project_catalog.json",
                lambda route: route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps({
                        "schema": "cityscroll.land_project_catalog.v1",
                        "project_count": 0,
                        "projects": [],
                        "materialized_at": None,
                        "generated_at": None,
                        "source_dates": {
                            "warehouse_materialized_at": None,
                            "defaults_generated_at": None,
                        },
                        "generation": {"content_id": "fnv1a32:fixture:empty", "derivation": "fixture"},
                    }),
                ),
            )
            page.goto(base + "browse/zoning/?boro=Queens", wait_until="domcontentloaded")
            empty = page.locator(".land-empty-state")
            empty.wait_for(state="visible")
            widen = empty.locator("[data-land-widen]")
            assert widen.is_visible()
            assert widen.bounding_box()["height"] >= 44
            widen.click()
            page.wait_for_function(
                """(() => {
                  const control = document.querySelector('#land-borough-rail [data-borough-scope-link="all"]');
                  return control?.tagName === 'BUTTON' && control.getAttribute('aria-pressed') === 'true';
                })"""
            )
            assert page.locator("#lstatus").input_value() == "all"
            assert page.locator("#lstage").input_value() == "any"
            assert page.locator("#lfuture").input_value() == "any"
            assert "boro=" not in page.url
            context.close()
            browser.close()
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
