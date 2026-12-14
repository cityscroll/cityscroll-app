"""Prove browser isolation without contacting a real public host."""
import ast
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import runpy
from threading import Thread
import unittest
from unittest.mock import patch
from urllib.request import urlopen

import cityscroll_browser as network_policy
from cityscroll_browser import Budget, Error, sync_playwright


def lint_direct_playwright_launchers(root):
    violations = []
    for folder in ("test", "tools"):
        for path in (root / folder).rglob("*.py"):
            if path.name == "cityscroll_browser.py" or "node_modules" in path.parts:
                continue
            if path == root / "tools/capture_connected_histories_discover_journeys_production_read.py":
                continue
            for item in ast.walk(ast.parse(path.read_bytes(), filename=str(path))):
                if isinstance(item, ast.ImportFrom) and item.module == "playwright.sync_api":
                    if "sync_playwright" in (name.name for name in item.names):
                        violations.append(path.relative_to(root))
    return violations


class BrowserNetworkTest(unittest.TestCase):
    def test_project_smoke_loads_only_the_app_and_distinct_agency_documents(self):
        seen = []

        class Handler(BaseHTTPRequestHandler):
            missing_agency = False

            def do_GET(self):
                seen.append(self.path)
                if self.path in ("/", "/app/"):
                    body = """
                        <section id="project-connections" class="project-connections"
                                 data-project-ref="project:fixture">
                          <div class="pc-group" data-project-group="applicant" data-status="matched">
                            <h3>Applied by</h3>
                            <a href="/agencies/a/">A</a><a href="/agencies/a/">A again</a>
                            <a href="/agencies/b/">B</a>
                          </div>
                        </section>"""
                elif self.path == "/agencies/b/" and self.missing_agency:
                    body = "<main>Route unavailable</main>"
                else:
                    body = """
                        <main data-civic-object-kind="agency-constellation"><h1>Agency</h1></main>
                        <script src="/unrelated.js"></script><img src="/unrelated.png">"""
                self.send_response(200)
                self.send_header("Content-Type", "text/html")
                self.end_headers()
                self.wfile.write(body.encode())

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        base = f"http://127.0.0.1:{server.server_port}/"
        with patch.dict(os.environ, CROL_BASE=base, CROL_PROJECT_CONNECTIONS_ID="fixture"):
            smoke = runpy.run_path(str(Path(__file__).with_name("27_project_connections_live.py")))
            smoke["main"]()
            self.assertEqual(seen, ["/app/", "/agencies/a/", "/agencies/b/"])
            Handler.missing_agency = True
            with self.assertRaisesRegex(AssertionError, "agency document at /agencies/b/"):
                smoke["main"]()

    def test_explicit_live_intent(self):
        name = "27_project_connections_live.py"
        for intent in ("", "carto-tiles"):
            with self.assertRaises(PermissionError):
                Budget(name, intent).charge("https://worker.invalid/")
        check = Budget(name, "project-connections")
        for _ in range(check.limit):
            check.charge("https://worker.invalid/")
        with self.assertRaises(PermissionError):
            check.charge("https://worker.invalid/")

    def test_local_fixture_redirect_and_explicit_routes(self):
        seen = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                seen.append(self.path)
                if self.path == "/redirect":
                    self.send_response(302)
                    self.send_header("Location", remote + "/escaped")
                else:
                    self.send_response(200)
                self.end_headers()
                self.wfile.write(b"fixture")

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        local = f"http://127.0.0.1:{server.server_port}"
        remote = f"http://traffic.invalid:{server.server_port}"
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        with sync_playwright() as pw:
            browser = pw.chromium.launch(args=["--host-resolver-rules=MAP traffic.invalid 127.0.0.1"])
            for page in (browser.new_page(), browser.new_context().new_page()):
                self.assertEqual(page.goto(local + "/").text(), "fixture")
                page.route(remote + "/mock", lambda route: route.fulfill(body="served"))
                self.assertEqual(page.goto(remote + "/mock").text(), "served")
                page.route(remote + "/continued", lambda route: route.continue_())
                for uri in (remote + "/zap-outcomes?id=1", local + "/redirect", remote + "/continued"):
                    with self.assertRaises(Error):
                        page.goto(uri, timeout=5000)
                with self.assertRaises(PermissionError):
                    page.request.get(remote + "/api")
                with self.assertRaises(PermissionError):
                    urlopen(remote + "/data")
            browser.close()
        self.assertEqual(set(seen), {"/", "/redirect"})

    def test_live_context_replaces_mismatched_purpose_tag(self):
        captured = {}

        class Context:
            def route(self, pattern, handler):
                captured["route"] = pattern

        def new_context(browser, **options):
            captured.update(options)
            return Context()

        previous = network_policy.budget
        network_policy.budget = Budget("27_project_connections_live.py", "project-connections")
        try:
            guarded = network_policy.guard_context(new_context)
            guarded(None, user_agent="Mozilla/5.0 HeadlessChrome/123 CityScrollSmoke/1.0 (project-pivot)")
        finally:
            network_policy.budget = previous
        self.assertEqual(
            captured["user_agent"],
            "Mozilla/5.0 HeadlessChrome/123 CityScrollSmoke/1.0 (project-connections)",
        )
        self.assertEqual(captured["route"], "**/*")

if __name__ == "__main__":
    violations = lint_direct_playwright_launchers(Path(__file__).resolve().parents[2])
    if violations:
        raise SystemExit(
            "Direct Playwright launchers bypass cityscroll_browser:\n"
            + "\n".join(f"- {path}" for path in violations)
        )
    unittest.main()
