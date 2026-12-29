"""Regression proof: board land-position capture reveals overflow before scroll.

tools/capture_board_land_positions_evidence.py inspects a named project on a
community board page. When the board carries more recorded positions than the
initially visible limit, that project's inspect control lives inside a collapsed
`.board-land-positions-overflow` (:target disclosure): it exists in the DOM but
is not displayed. Calling scroll_into_view_if_needed on it then waits for the
full Playwright timeout, which is exactly what failed the scheduled dataset
refresh rebuild step on 2026-11-06 (cityscroll/cityscroll-app run 42234977802).

reveal_position_if_needed must click the overflow "more" control first when the
target inspect button is present but hidden, then return the same locator the
journey already scrolls and clicks.

A second failure mode (scheduled refresh run 42486717259) is the inspect
control missing entirely when the journey was pointed at a live refresh index
that had rotated the pinned board out. The helper must raise that absence
immediately instead of letting scroll_into_view_if_needed time out on an empty
locator, and the journey must load the frozen acceptance fixture page.

A third failure mode (the nightly refresh of 2026-12-27) is a project whose
record moved to a new address. The journey opens whatever its row links to, so
it must find that link by the row and not by the address it once had.

A fourth failure mode (the nightly refresh of 2026-12-29) is the capture's own
page server dropping connections. A board page asks for its stylesheets and
scripts at once; on a loaded host the server's accept loop falls behind, and
with socketserver's default listen backlog of five the operating system resets
the overflow. The page's boot module never arrives, the section is never marked
ready, and the inspect control stays hidden. The server must queue a burst of
connections that arrive before it accepts any of them.
"""

from __future__ import annotations

import pathlib
import socket
import sys
import threading
import types
import unittest


playwright = types.ModuleType("playwright")
sync_api = types.ModuleType("playwright.sync_api")
sync_api.sync_playwright = lambda: None
sys.modules["playwright"] = playwright
sys.modules["playwright.sync_api"] = sync_api

TOOLS = pathlib.Path(__file__).resolve().parents[2] / "tools"
sys.path.insert(0, str(TOOLS))
from capture_board_land_positions_evidence import (  # noqa: E402
    INSPECT,
    OVERFLOW_MORE,
    POSITIVE_PROJECT,
    fixture_url,
    full_record_link,
    repository_server,
    reveal_position_if_needed,
)


class FakeLocator:
    def __init__(self, *, count=0, visible=False):
        self._count = count
        self._visible = visible
        self.clicks = 0

    def count(self):
        return self._count

    @property
    def first(self):
        return self

    def is_visible(self):
        return self._visible

    def click(self):
        self.clicks += 1
        self._visible = True


class FakePage:
    def __init__(self, locators):
        self.locators = locators
        self.locator_calls = []

    def locator(self, selector):
        self.locator_calls.append(selector)
        return self.locators[selector]


class RevealOverflowTest(unittest.TestCase):
    def test_clicks_overflow_more_when_target_is_hidden(self):
        target = FakeLocator(count=1, visible=False)
        more = FakeLocator(count=1, visible=True)
        original_click = more.click

        def reveal_target():
            original_click()
            target._visible = True

        more.click = reveal_target
        page = FakePage({
            f'{INSPECT}[data-board-land-position-id="{POSITIVE_PROJECT}"]': target,
            OVERFLOW_MORE: more,
        })

        returned = reveal_position_if_needed(page, POSITIVE_PROJECT)

        self.assertIs(returned, target)
        self.assertEqual(more.clicks, 1)
        self.assertTrue(target.is_visible())
        self.assertEqual(
            page.locator_calls,
            [
                f'{INSPECT}[data-board-land-position-id="{POSITIVE_PROJECT}"]',
                OVERFLOW_MORE,
            ],
        )

    def test_skips_overflow_when_target_is_already_visible(self):
        target = FakeLocator(count=1, visible=True)
        more = FakeLocator(count=1, visible=True)
        page = FakePage({
            f'{INSPECT}[data-board-land-position-id="{POSITIVE_PROJECT}"]': target,
            OVERFLOW_MORE: more,
        })

        returned = reveal_position_if_needed(page, POSITIVE_PROJECT)

        self.assertIs(returned, target)
        self.assertEqual(more.clicks, 0)
        self.assertEqual(
            page.locator_calls,
            [f'{INSPECT}[data-board-land-position-id="{POSITIVE_PROJECT}"]'],
        )

    def test_raises_when_inspect_control_is_absent(self):
        target = FakeLocator(count=0, visible=False)
        page = FakePage({
            f'{INSPECT}[data-board-land-position-id="{POSITIVE_PROJECT}"]': target,
        })

        with self.assertRaisesRegex(RuntimeError, "is not on the served board page"):
            reveal_position_if_needed(page, POSITIVE_PROJECT)

    def test_full_record_link_is_found_by_its_row(self):
        link = FakeLocator(count=1, visible=True)
        page = FakePage({
            f'#board-land-positions li.board-land-position[data-project-id="{POSITIVE_PROJECT}"] '
            "a.board-land-position-full-record": link,
        })

        self.assertIs(full_record_link(page, POSITIVE_PROJECT), link)

    def test_raises_when_the_row_has_no_full_record_link(self):
        class NoLinks:
            def locator(self, selector):
                return FakeLocator(count=0)

        with self.assertRaisesRegex(RuntimeError, f"no full-record link.*{POSITIVE_PROJECT}"):
            full_record_link(NoLinks(), POSITIVE_PROJECT)

    def test_fixture_url_resolves_positive_board_page(self):
        manifest = {
            "fixtures": [
                {
                    "id": "board-language-en",
                    "file": ".artifacts/board-land-positions/fixtures/board-language-en.html",
                },
                {
                    "id": "board-waiver",
                    "file": ".artifacts/board-land-positions/fixtures/board-waiver.html",
                },
            ]
        }

        self.assertEqual(
            fixture_url("http://127.0.0.1:9", manifest, "board-language-en"),
            "http://127.0.0.1:9/.artifacts/board-land-positions/fixtures/board-language-en.html",
        )
        self.assertEqual(
            fixture_url("http://127.0.0.1:9/", manifest, "board-waiver"),
            "http://127.0.0.1:9/.artifacts/board-land-positions/fixtures/board-waiver.html",
        )
        with self.assertRaisesRegex(RuntimeError, "missing from the manifest"):
            fixture_url("http://127.0.0.1:9", manifest, "board-missing")


class RepositoryServerBurstTest(unittest.TestCase):
    # More connections than a board page opens at once, all made before the
    # server accepts a single one: the state a starved accept loop leaves.
    BURST = 32

    def test_queues_a_burst_of_connections_made_before_it_accepts(self):
        server = repository_server()
        outcomes = []

        def request():
            # Opened all at once, the way a browser opens a page's assets.
            connection = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            connection.settimeout(10)
            try:
                connection.connect(server.server_address)
                connection.sendall(
                    b"GET /tools/capture_board_land_positions_evidence.py HTTP/1.0\r\n"
                    b"Host: 127.0.0.1\r\n\r\n")
            except OSError as error:
                connection.close()
                outcomes.append(type(error).__name__)
                return
            outcomes.append(connection)

        try:
            senders = [threading.Thread(target=request) for _ in range(self.BURST)]
            for sender in senders:
                sender.start()
            for sender in senders:
                sender.join()
            threading.Thread(target=server.serve_forever, daemon=True).start()
            statuses = []
            for outcome in outcomes:
                if isinstance(outcome, str):
                    statuses.append(outcome)
                    continue
                try:
                    line = outcome.recv(64).split(b"\r\n", 1)[0].decode("latin-1")
                    statuses.append(line or "closed without a response")
                except OSError as error:
                    statuses.append(type(error).__name__)
                finally:
                    outcome.close()
        finally:
            server.shutdown()
            server.server_close()

        self.assertEqual(len(statuses), self.BURST)
        failed = [status for status in statuses if " 200 " not in f"{status} "]
        self.assertEqual(failed, [], f"{len(failed)} of {self.BURST} requests were not served")

if __name__ == "__main__":
    raise SystemExit(unittest.main())
