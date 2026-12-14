"""Network policy shared by browser tests, captures and deployment checks.

Imported in place of playwright.sync_api. Keep the real Playwright API for
fixtures, but put the offline boundary below route.continue_ and redirects.
"""
import atexit
import functools
import ipaddress
import json
import os
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit
import urllib.request

from playwright import sync_api as api


def __getattr__(name):
    return getattr(api, name)


def loopback(host):
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


class Budget:
    def __init__(self, script, intent):
        checks = json.loads(Path(__file__).resolve().with_name("test_network.json").read_text())["browser"]
        name, limit = checks.get(script, ("", 0))
        self.intent = name if intent and intent == name else ""
        self.limit = limit if self.intent else 0
        self.used = 0
        self.exceeded = False
        self.agent = f"CityScrollSmoke/1.0 ({self.intent})"

    def charge(self, url):
        host = urlsplit(url).hostname
        if loopback(host):
            return
        if not self.limit:
            raise PermissionError(f"Offline browser check refused {host}")
        if self.used >= self.limit:
            self.exceeded = True
            raise PermissionError(f"{self.intent} exhausted {self.limit} external requests")
        self.used += 1

    def report(self):
        if self.intent:
            print(f"Browser check {self.intent} used {self.used}/{self.limit} external requests", file=sys.stderr)
        if self.exceeded:
            print("Browser request budget exceeded", file=sys.stderr, flush=True)
            os._exit(1)


budget = Budget(Path(sys.argv[0]).name, os.environ.get("CITYSCROLL_LIVE_CHECK"))
atexit.register(budget.report)


class CheckHTTP(urllib.request.BaseHandler):
    # Run before ProxyHandler rewrites the host, including for redirects.
    handler_order = 50

    def http_request(self, req):
        budget.charge(req.full_url)
        if budget.intent:
            req.add_header("User-Agent", budget.agent)
        return req

    https_request = http_request


urllib.request.install_opener(urllib.request.build_opener(CheckHTTP()))


def guard_request(method):
    @functools.wraps(method)
    def checked(self, url, *args, **kwargs):
        budget.charge(url if isinstance(url, str) else url.url)
        if budget.intent:
            kwargs["headers"] = {**(kwargs.get("headers") or {}), "User-Agent": budget.agent}
        # APIRequestContext is outside page routing. Do not follow an
        # uncounted redirect from a local fixture to a public destination.
        kwargs["max_redirects"] = 0
        return method(self, url, *args, **kwargs)
    return checked


def guard_route(method):
    # An explicit page route can call continue_ or fetch, bypassing the
    # context fallback. Charge those reads too, but never a fulfilled fixture.
    @functools.wraps(method)
    def checked(self, *args, **kwargs):
        url = kwargs.get("url") or self.request.url
        budget.charge(url)
        if method.__name__ == "fetch":
            kwargs["max_redirects"] = 0
        return method(self, *args, **kwargs)
    return checked


def guard_context(method):
    @functools.wraps(method)
    def checked(self, *args, **options):
        options["service_workers"] = "block"
        if budget.intent:
            original = options.get("user_agent") or "Mozilla/5.0"
            original = re.sub(r"CityScrollSmoke/[^ ()]+ \([^)]*\)", budget.agent, original)
            options["user_agent"] = original if budget.agent in original else f"{original} {budget.agent}"
        result = method(self, *args, **options)
        context = result.context if isinstance(result, api.Page) else result
        if budget.intent:
            def admit(route):
                if urlsplit(route.request.url).path == "/zap-outcomes" and budget.intent in (
                    "demo-links", "contracts-freshness", "near-you-map", "neighborhood-map",
                    "carto-tiles", "procurement-disclosure",
                ):
                    route.abort()
                    return
                try:
                    budget.charge(route.request.url)
                except PermissionError:
                    route.abort()
                    return
                route.fallback()
            context.route("**/*", admit)
        return result
    return checked


def sync_playwright():
    # Install only when a browser actually starts. Several unit tests supply
    # lightweight Playwright doubles to import a helper without the runtime.
    if hasattr(api, "BrowserType") and not getattr(api.BrowserType.launch, "_cityscroll", False):
        launch = api.BrowserType.launch

        @functools.wraps(launch)
        def guarded_launch(self, *args, **options):
            if not budget.intent:
                # A dead local proxy also covers redirects, third-party IP
                # literals and routes which explicitly continue past a mock.
                options["args"] = [*(options.get("args") or []),
                                   "--proxy-server=http://127.0.0.1:1",
                                   "--proxy-bypass-list=localhost;127.0.0.1;[::1]"]
            return launch(self, *args, **options)

        guarded_launch._cityscroll = True
        api.BrowserType.launch = guarded_launch
        api.Browser.new_context = guard_context(api.Browser.new_context)
        api.Browser.new_page = guard_context(api.Browser.new_page)
        if budget.intent:
            api.Route.continue_ = guard_route(api.Route.continue_)
        api.Route.fetch = guard_route(api.Route.fetch)
        for name in ("get", "post", "put", "patch", "delete", "head", "fetch"):
            setattr(api.APIRequestContext, name, guard_request(getattr(api.APIRequestContext, name)))
    return api.sync_playwright()
