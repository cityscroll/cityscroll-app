"""Network policy for Land browser checks. Page-specific fixtures take precedence."""

from urllib.parse import parse_qs, urlsplit

WORKER_HOSTS = {"api.cityscroll.org", "cityscroll-worker.crol-worker.workers.dev"}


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
        if target.hostname not in WORKER_HOSTS or target.path != "/zap-outcomes":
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
