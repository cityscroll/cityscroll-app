"""Network policy for Land browser checks. Page-specific fixtures take precedence."""

import time
from urllib.parse import parse_qs, urlsplit


def isolate_land_page(page, base):
    """Allow the site under test and its local data, including explicit page mocks."""
    origin = urlsplit(base)

    def restrict(route):
        target = urlsplit(route.request.url)
        if (target.scheme, target.netloc) == (origin.scheme, origin.netloc):
            route.fallback()
        else:
            route.abort()

    # A bare double star after the scheme misses URLs with paths in Playwright.
    page.context.route("http*://*/**", restrict)


def live_land_page(browser, purpose, *, project_id=None, **options):
    """Mark deployment checks and limit live outcome reads to the asserted project."""
    agent = f"Mozilla/5.0 HeadlessChrome/{browser.version} CityScrollSmoke/1.0 ({purpose})"
    page = browser.new_page(user_agent=agent, service_workers="block", **options)
    seen_hosts = set()

    def restrict_outcomes(route):
        target = urlsplit(route.request.url)
        if target.path != "/zap-outcomes":
            route.fallback()
            return
        ids = parse_qs(target.query).get("id")
        if project_id and ids == [project_id] and target.hostname not in seen_hosts:
            seen_hosts.add(target.hostname)
            route.fallback()
        else:
            route.abort()

    page.context.route("**/zap-outcomes*", restrict_outcomes)
    return page


class LoadRecorder:
    """What one page load asked for, so a failed wait can say what it waited on.

    The application boots through a chain of awaited imports. When a check times
    out on an element that boot writes, the report names the requests still open
    (oldest first), the requests that failed and the page's console errors.
    """

    def __init__(self, page, clock=time.monotonic):
        self.clock = clock
        self.issued = 0
        self.finished = 0
        self.pending = {}
        self.failed = []
        self.errors = []
        page.on("request", self._request)
        page.on("requestfinished", self._finished)
        page.on("requestfailed", self._failed)
        page.on("console", self._console)
        page.on("pageerror", lambda error: self.errors.append(f"pageerror: {error}"))

    def _request(self, request):
        self.issued += 1
        self.pending[request] = (request.url, self.clock())

    def _finished(self, request):
        if self.pending.pop(request, None):
            self.finished += 1

    def _failed(self, request):
        if self.pending.pop(request, None):
            self.failed.append((request.url, request.failure))

    def _console(self, message):
        if message.type in ("error", "warning"):
            self.errors.append(f"console.{message.type}: {message.text}")

    def report(self, limit=20):
        now = self.clock()
        oldest = sorted(self.pending.values(), key=lambda entry: entry[1])
        lines = [
            f"{self.issued} requests issued, {self.finished} finished, "
            f"{len(self.failed)} failed, {len(self.pending)} pending"
        ]
        lines += [f"  pending {now - started:.1f}s {url}" for url, started in oldest[:limit]]
        if len(oldest) > limit:
            lines.append(f"  {len(oldest) - limit} more pending")
        lines += [f"  failed {failure} {url}" for url, failure in self.failed[:limit]]
        lines += [f"  {error}" for error in self.errors[:limit]]
        return "\n".join(lines)
