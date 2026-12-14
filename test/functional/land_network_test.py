import unittest

from land_network import live_land_page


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


if __name__ == "__main__":
    unittest.main()
