import unittest

from land_network import LoadRecorder, live_land_page


class FakeRequest:
    def __init__(self, url):
        self.url = url


class FakeRoute:
    def __init__(self, url):
        self.request = FakeRequest(url)
        self.action = None

    def abort(self):
        self.action = "abort"

    def fallback(self):
        self.action = "fallback"


class FakeContext:
    def route(self, pattern, handler):
        self.pattern = pattern
        self.handler = handler


class FakePage:
    def __init__(self):
        self.context = FakeContext()


class FakeBrowser:
    version = "test"

    def new_page(self, **options):
        self.options = options
        self.page = FakePage()
        return self.page


class LiveLandPageNetworkPolicyTest(unittest.TestCase):
    def test_bounds_outcome_reads_on_alternate_hosts(self):
        browser = FakeBrowser()
        page = live_land_page(browser, "project-connections", project_id="2024Q0135")

        def dispatch(url):
            route = FakeRoute(url)
            page.context.handler(route)
            return route.action

        alternate = "https://worker.invalid/zap-outcomes?id=2024Q0135"
        self.assertEqual(dispatch(alternate), "fallback")
        self.assertEqual(dispatch(alternate), "abort")
        self.assertEqual(
            dispatch("https://other-worker.invalid/zap-outcomes?id=wrong"),
            "abort",
        )
        self.assertEqual(
            dispatch("https://other-worker.invalid/zap-outcomes?id=2024Q0135"),
            "fallback",
        )
        self.assertEqual(
            dispatch("https://worker.invalid/another-path?id=2024Q0135"),
            "fallback",
        )



class EventPage:
    def __init__(self):
        self.handlers = {}

    def on(self, event, handler):
        self.handlers.setdefault(event, []).append(handler)

    def emit(self, event, value):
        for handler in self.handlers.get(event, []):
            handler(value)


class Message:
    def __init__(self, kind, text):
        self.type = kind
        self.text = text


class FailedRequest(FakeRequest):
    failure = "net::ERR_FAILED"


class LoadRecorderTest(unittest.TestCase):
    def test_names_the_requests_a_stalled_load_is_waiting_on(self):
        now = [100.0]
        page = EventPage()
        recorder = LoadRecorder(page, clock=lambda: now[0])
        shell = FakeRequest("https://cityscroll.org/app/")
        registry = FakeRequest("https://cityscroll.org/data/land_procedure_profiles.json")
        module = FailedRequest("https://cityscroll.org/browse/_code/abc/app/money-list.mjs")
        for request in (shell, registry, module):
            page.emit("request", request)
        now[0] = 101.0
        page.emit("requestfinished", shell)
        page.emit("requestfailed", module)
        page.emit("console", Message("error", "Failed to fetch dynamically imported module"))
        page.emit("console", Message("log", "ordinary output"))
        page.emit("pageerror", RuntimeError("boot stopped"))
        now[0] = 161.5

        report = recorder.report()
        self.assertIn("3 requests issued, 1 finished, 1 failed, 1 pending", report)
        self.assertIn("pending 61.5s https://cityscroll.org/data/land_procedure_profiles.json", report)
        self.assertIn("failed net::ERR_FAILED https://cityscroll.org/browse/_code/abc/app/money-list.mjs", report)
        self.assertIn("console.error: Failed to fetch dynamically imported module", report)
        self.assertIn("pageerror: boot stopped", report)
        self.assertNotIn("ordinary output", report)
        self.assertNotIn("https://cityscroll.org/app/", report.split("issued", 1)[1])

    def test_lists_the_oldest_pending_requests_first_and_bounds_the_report(self):
        now = [0.0]
        page = EventPage()
        recorder = LoadRecorder(page, clock=lambda: now[0])
        for index in range(30):
            now[0] = float(index)
            page.emit("request", FakeRequest(f"https://cityscroll.org/r{index}.mjs"))
        now[0] = 100.0
        lines = [line for line in recorder.report(limit=5).splitlines() if line.strip().startswith("pending")]
        self.assertEqual(len(lines), 5)
        self.assertIn("pending 100.0s https://cityscroll.org/r0.mjs", lines[0])
        self.assertIn("25 more pending", recorder.report(limit=5))

if __name__ == "__main__":
    unittest.main()
