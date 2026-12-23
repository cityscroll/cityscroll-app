#!/usr/bin/env python3
"""Serve the static site on an atomically allocated local port."""

from __future__ import annotations

import argparse
import errno
import functools
import math
import os
import re
import threading
import time
import urllib.error
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from socketserver import TCPServer


READINESS_TIMEOUT_SECONDS = 30.0
READINESS_RETRY_SECONDS = 0.1


class QuietHandler(SimpleHTTPRequestHandler):
    # HTTP/1.1 lets a browser reuse one connection for a page's whole burst of
    # asset requests instead of opening a new TCP connection per request. Under
    # HTTP/1.0 (the http.server default) a state transition that fetches several
    # scripts/JSON fixtures at once can briefly exceed the listen backlog and
    # have a connection dropped (client sees a reset, page render stalls) --
    # the #investigation hash-route stall in 11_accessibility.py. The widened
    # listen backlog below is necessary for that but not sufficient on its own.
    protocol_version = "HTTP/1.1"

    # Keep-alive without TCP_NODELAY is what made those shards slow. This
    # handler writes the header block and the body as separate sends, so with
    # Nagle enabled the body can sit unsent until the peer's delayed ACK for
    # the headers arrives -- a fixed stall per response that a connection close
    # used to flush. Serving thousands of small assets per shard, that dominated:
    # the routes-focus demo-links suite (50 tests, same commit tree either way)
    # ran 28-34s before keep-alive and 67-70s after, and the ~2.3x whole-shard
    # slowdown pushed the vendor-footprint paint check from inside its 2.0s
    # budget to ~2.8s, blocking every PR built on that base.
    # source: CI runs 33787211357 / 33784464123 / 33772761702 (before) vs
    # 33791081373 / 33797740660 / 33798241422 (after).
    # Nothing here benefits from coalescing writes across a request boundary.
    disable_nagle_algorithm = True

    def __init__(
        self,
        *args,
        pages_canonicalization=False,
        pages_root_query_fallback=False,
        **kwargs,
    ):
        self.pages_canonicalization = pages_canonicalization
        self.pages_root_query_fallback = pages_root_query_fallback
        super().__init__(*args, **kwargs)

    def log_message(self, _format, *_args):
        return

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (ConnectionResetError, BrokenPipeError):
            # A client (browser tab torn down mid-transition, or Playwright
            # closing a context) dropping its end of a keep-alive connection
            # is routine under concurrent load, not a server defect. The
            # default handle_error would otherwise dump a traceback per
            # occurrence, which is what showed up as a cascade of
            # ConnectionResetError lines ahead of the real test failure.
            self.close_connection = True

    def _static_document(self, route: str, query: str) -> bool:
        """Serve a generated clean-route document when the artifact provides one."""
        if not route or ".." in route:
            return False
        # Agency constellation documents share the /agencies/<id>/index.html
        # filesystem shape, but ?tab= links must reach the interactive SPA
        # profile. Leave that route family to _static_agency_constellation,
        # which already distinguishes the static and interactive variants.
        if route.startswith("/agencies/"):
            return False
        document = Path(self.directory) / route.lstrip("/") / "index.html"
        if not document.is_file():
            return False
        self.path = f"{route}/" + (f"?{query}" if query else "")
        super().do_GET()
        return True

    def _static_agency_constellation(self, route: str, query: str) -> bool:
        """Serve build-generated agency constellation documents like production edge.

        HTML lives under site/agencies/<id>/index.html after
        `node tools/build_agency_constellation_documents.mjs` (gitignored;
        production emits them at deploy). Interactive SPA profiles stay
        available via ?tab= or when no static constellation page exists.
        """
        if not route.startswith("/agencies/"):
            return False
        if "tab=" in query:
            return False
        # Path segments for /agencies/<id> only (routing grammar, not a data table).
        segments = [segment for segment in route.split("/") if segment]  # source: URL path grammar
        if len(segments) == 3 and segments[2] in {"relationships.json", "relationships-data.json"}:
            relationship_data = Path(self.directory) / "agencies" / segments[1] / segments[2]
            if relationship_data.is_file() and ".." not in segments[1]:
                self.path = f"{route}" + (f"?{query}" if query else "")
                super().do_GET()
                return True
        if len(segments) != 2 or segments[0] != "agencies":
            return False
        agency_id = segments[1]
        if not agency_id or ".." in agency_id or "/" in agency_id:
            return False
        directory = Path(self.directory)
        document = directory / "agencies" / agency_id / "index.html"
        if not document.is_file():
            return False
        try:
            probe = document.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            return False
        return 'data-civic-object-kind="agency-constellation"' in probe

    def _data_health_public(self) -> bool:
        nav = Path(self.directory) / "data_health_navigation.mjs"
        try:
            text = nav.read_text(encoding="utf-8")
        except OSError:
            return False
        return bool(re.search(r"^export const DATA_HEALTH_PUBLIC = true;", text, re.M))

    def _is_data_health_route(self, route: str) -> bool:
        stripped = (route or "").rstrip("/")
        return stripped == "/data-health" or stripped.startswith("/data-health/")

    def _pages_pretty_url_redirect(self) -> bool:
        """Reproduce Pages' extensionless HTML canonicalization when requested."""
        if not self.pages_canonicalization:
            return False
        path_only, separator, query = self.path.partition("?")
        document = Path(self.directory) / path_only.lstrip("/")
        if not document.is_file() or not path_only.endswith(".html"):
            return False
        if path_only == "/index.html":
            target = "/"
        elif path_only.endswith("/index.html"):
            target = path_only[: -len("index.html")]
        else:
            target = path_only[: -len(".html")]
        if separator:
            target = f"{target}?{query}"
        self.send_response(308)
        self.send_header("Location", target)
        self.send_header("Content-Length", "0")
        self.end_headers()
        return True

    def _r2_retired_geography_fixture(self, path_only: str, head_only: bool = False) -> bool:
        """Serve compact offline geography fixtures in local test servers when retired to R2."""
        for prefix, folder in (
            ("/data/address-index/", "address-index"),
            ("/data/parcel-geography/", "parcel-geography"),
        ):
            if not path_only.startswith(prefix):
                continue
            rel_name = path_only[len(prefix):]
            if not rel_name or "/" in rel_name or "\\" in rel_name or ".." in rel_name:
                return False
            live_file = Path(self.directory) / "data" / folder / rel_name
            if live_file.is_file():
                return False
            fixture_file = Path(__file__).resolve().parent.parent / "test" / "fixtures" / "geography" / folder / rel_name
            if not fixture_file.is_file():
                return False
            body = fixture_file.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if not head_only:
                self.wfile.write(body)
            return True
        return False

    def do_GET(self):
        if self.path.startswith("/browse/_code/"):
            return super().do_GET()
        # Pages supplies the shared shell for edge-rendered notice documents. Local browser
        # gates exercise the enhancement island against that shell; response HTML is tested
        # separately against the edge renderer.
        raw = self.path
        if self._pages_pretty_url_redirect():
            return
        path_only, _, query = raw.partition("?")
        route = path_only.rstrip("/")
        if self._is_data_health_route(route) and not self._data_health_public():
            self.send_error(404, "Not Found")
            return
        if self._r2_retired_geography_fixture(path_only, head_only=False):
            return
        # Default local home: present the Near You shell at `/`. Query-bearing
        # root URLs forward to `/near-you/` so selected-place behavior matches
        # the production Worker route.
        if route in {"", "/"}:
            if query:
                if self.pages_root_query_fallback:
                    # Model the Pages fallback observed when a query-bearing
                    # root request misses the exact Worker route. The browser
                    # island must target the canonical /near-you/ document
                    # instead of depending on root-query routing.
                    self.path = f"/index.html?{query}"
                    super().do_GET()
                    return
                self.send_response(302)
                self.send_header("Location", f"/near-you/?{query}")
                self.end_headers()
                return
            near_you = Path(self.directory) / "near-you" / "index.html"
            if near_you.is_file():
                self.path = "/near-you/"
                super().do_GET()
                return
        if self._static_document(route, query):
            return
        if self._static_agency_constellation(route, query):
            # Preserve query string (as_of, claim) for shareable views; serve
            # the directory index under /agencies/<id>/.
            self.path = f"{route}/" + (f"?{query}" if query else "")
            super().do_GET()
            return
        if (
            route.startswith("/notices/")
            or route.startswith("/agencies/")
            or route.startswith("/vendors/")
            or route.startswith("/officials/")
            or route == "/now"
            or route == "/browse"
            or route.startswith("/browse/")
        ):
            self.path = "/index.html"
        super().do_GET()

    def do_HEAD(self):
        if self._pages_pretty_url_redirect():
            return
        raw = self.path
        path_only, _, query = raw.partition("?")
        route = path_only.rstrip("/")
        if self._is_data_health_route(route) and not self._data_health_public():
            self.send_error(404, "Not Found")
            return
        if self._r2_retired_geography_fixture(path_only, head_only=True):
            return
        super().do_HEAD()


class _RobustThreadingHTTPServer(ThreadingHTTPServer):
    # socketserver's default backlog (5) is sized for a single client at a time.
    # A browser opening several concurrent connections for one page transition's
    # scripts/JSON fixtures can exceed that queue during a scheduling hiccup on a
    # loaded CI runner, so the OS drops or resets the overflow connection instead
    # of queuing it (the flaky dropped-navigation failures this was tuned for).
    # Widen it well past any realistic concurrent-connection count. Set as a
    # class attribute so server_bind()/server_activate() apply it at listen()
    # time, rather than after the socket is already listening.
    request_queue_size = 128

    def server_bind(self):
        # HTTPServer resolves the bind address with getfqdn before serving. A
        # local preview needs no reverse DNS, and an unavailable resolver can
        # otherwise delay readiness until its network timeout expires.
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.socket.getsockname()[:2]


def port_number(value: str) -> int:
    port = int(value)
    if not 0 <= port <= 65535:
        raise argparse.ArgumentTypeError("port must be between 0 and 65535")
    return port


def positive_seconds(value: str) -> float:
    seconds = float(value)
    if not math.isfinite(seconds) or seconds <= 0:
        raise argparse.ArgumentTypeError("timeout must be greater than zero")
    return seconds


def publish_ready(path: Path, base: str) -> None:
    """Publish the origin only after the server has passed its HTTP probe."""
    temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    temporary.write_text(f"{base}\n", encoding="utf-8")
    temporary.replace(path)


def probe_base(
    base: str,
    timeout_seconds: float = READINESS_TIMEOUT_SECONDS,
) -> None:
    """Verify that the built artifact's index is being served over HTTP.

    Binding the listener and entering ``serve_forever`` happen on a background
    thread, so the first request can legitimately see ``ECONNREFUSED``. Keep
    probing until the listener is serving or the bounded startup window ends.
    A 404 is different: the listener is serving, but the artifact is invalid.
    """
    readiness_url = f"{base}index.html"
    deadline = time.monotonic() + timeout_seconds
    last_error = "no response"
    while True:
        try:
            with urllib.request.urlopen(readiness_url, timeout=5) as response:
                if 200 <= response.status < 300:
                    response.read()
                    return
                raise RuntimeError(
                    f"local site readiness probe returned HTTP {response.status}: {readiness_url}"
                )
        except urllib.error.HTTPError as error:
            if error.code == 404:
                raise RuntimeError(
                    "local site readiness probe returned HTTP 404 "
                    f"(server is serving, but the artifact path is missing): {readiness_url}"
                ) from error
            last_error = f"HTTP {error.code} from {readiness_url}"
        except urllib.error.URLError as error:
            reason = error.reason
            if getattr(reason, "errno", None) == errno.ECONNREFUSED:
                last_error = f"connection refused while starting server: {readiness_url}"
            else:
                last_error = f"connection error for {readiness_url}: {reason}"
        except TimeoutError:
            last_error = f"connection timed out while probing: {readiness_url}"

        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise RuntimeError(
                f"local site readiness probe timed out after {timeout_seconds:.1f}s: "
                f"{readiness_url}; last error: {last_error}"
            )
        time.sleep(min(READINESS_RETRY_SECONDS, remaining))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", default="site")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument(
        "--port",
        type=port_number,
        default=port_number(os.environ.get("CROL_TEST_PORT", "0")),
        help="local port; 0 asks the operating system for an available port",
    )
    parser.add_argument("--ready-file", type=Path)
    parser.add_argument(
        "--pages-canonicalization",
        action="store_true",
        help="reproduce Cloudflare Pages .html and index.html 308 redirects",
    )
    parser.add_argument(
        "--pages-root-query-fallback",
        action="store_true",
        help="serve the Pages topic shell when a query-bearing root misses the exact Worker route",
    )
    parser.add_argument(
        "--readiness-timeout",
        type=positive_seconds,
        default=READINESS_TIMEOUT_SECONDS,
        help="seconds allowed for the server's internal HTTP readiness probe",
    )
    args = parser.parse_args()

    handler = functools.partial(
        QuietHandler,
        directory=args.directory,
        pages_canonicalization=args.pages_canonicalization,
        pages_root_query_fallback=args.pages_root_query_fallback,
    )
    server = _RobustThreadingHTTPServer((args.host, args.port), handler)
    server.daemon_threads = True
    base = f"http://{args.host}:{server.server_port}/"
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()
    try:
        probe_base(base, timeout_seconds=args.readiness_timeout)
        if args.ready_file:
            publish_ready(args.ready_file, base)
        print(base, flush=True)
        server_thread.join()
    except KeyboardInterrupt:
        pass
    finally:
        if server_thread.is_alive():
            server.shutdown()
            server_thread.join()
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
