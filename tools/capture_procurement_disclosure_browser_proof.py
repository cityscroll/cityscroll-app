#!/usr/bin/env python3
"""Browser-rendered viewport proof for procurement disclosure obligations.

Exercises an actual Chromium viewport at 1440x900 and 390x844. The current
Pages notice is a civic document (body.notice-route, main.node-document), not
the SPA bootstrap, so readiness is the document identity, lifecycle, and
enhancement — or SPA app readiness plus notice settlement when that bootstrap
is actually loaded. HTML equality, a generic main, a timer, HTTP 200, and
text hashes are never treated as substitutes.

Modes:
  --mode offline     local materialized notice HTML + minimal client harness
  --mode production  read-only public pages (default for post-deploy collection)

Outputs JSON to stdout when --json-stdout is set. Image binaries are never
written into the repository; optional screenshots stay under an ignored path.
"""

from __future__ import annotations

import argparse
import hashlib
import http.server
import json
import re
import socketserver
import sys
import tempfile
import threading
import time
from pathlib import Path

from cityscroll_browser import sync_playwright

from procurement_disclosure_browser_readiness import (
    GOTO_TIMEOUT_MS,
    LINK_POLL_TIMEOUT_MS,
    MUSEUM_BUDGET,
    MUSEUM_NOTICE_ID,
    MUSEUM_READY_TIMEOUT_MS,
    NAVIGATION_TIMEOUT_MS,
    PARENT_BUDGET_MS,
    PROBE_JS,
    SEARCH_READY_TIMEOUT_MS,
    cap_timeout_ms,
    deadline_decision,
    decide_notice_readiness,
    decide_search_readiness,
    left_intended_origin,
    notice_url_matches,
    project_assertions,
)

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_SITE = "https://cityscroll.org"
DEFAULT_API = "https://api.cityscroll.org"
MUSEUM_ID = MUSEUM_NOTICE_ID
VIEWPORTS = (
    ("desktop", 1440, 900),
    ("mobile", 390, 844),
)


def sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def load_edge_museum_html() -> str:
    """Serve the edge-rendered museum notice through a tiny Node one-shot."""
    script = r"""
import edgeWorker from './site/pages_edge.mjs';
import { readFileSync } from 'node:fs';
const manifest = JSON.parse(readFileSync('site/data/shared_procurement_read_model.json','utf8'));
const projectContext = JSON.parse(readFileSync('site/data/procurement_project_context.json','utf8'));
class TestHTMLRewriter {
  constructor(response) { this.response = response; this.handlers = []; }
  on(selector, handlers) { this.handlers.push({ selector, handlers }); return this; }
  async transform(response = this.response) {
    let html = await response.text();
    for (const { selector, handlers } of this.handlers) {
      if (selector === '#noticeview') {
        html = html.replace(/<main id="noticeview"><\/main>/, () => {
          const element = { setInnerContent: (value) => { element.content = value; } };
          handlers.element(element);
          return `<main id="noticeview">${element.content || ''}</main>`;
        });
      }
    }
    return new Response(html, { status: response.status, headers: response.headers });
  }
}
const env = { ASSETS: { fetch: async (request) => {
  const path = new URL(request.url).pathname;
  if (path === '/data/shared_procurement_read_model.json') return new Response(JSON.stringify(manifest));
  if (path.startsWith('/data/shared_procurement_read_model/')) {
    return new Response(readFileSync('site/data/' + path.slice('/data/'.length)));
  }
  if (path === '/data/procurement_project_context.json') return new Response(JSON.stringify(projectContext));
  return new Response('<!doctype html><html><body><main id="noticeview"></main></body></html>');
}}};
globalThis.HTMLRewriter = TestHTMLRewriter;
globalThis.fetch = async (request) => {
  const url = new URL(request.url || request);
  if (url.hostname === 'api.cityscroll.org' && url.pathname === '/notice') {
    const id = url.searchParams.get('id');
    for (const shardName of new Set(Object.values(manifest.procurement_shard_by_id))) {
      const shard = JSON.parse(readFileSync('site/data/' + shardName, 'utf8'));
      const observation = shard.observations?.find((row) => row.source_system === 'city_record' && row.source_system_id === id);
      if (observation) return new Response(JSON.stringify({ row: observation.snapshot, civic_time: null }));
    }
    const relation = projectContext.relations.find((entry) => entry.solicitation.request_id === id)?.solicitation;
    if (relation) {
      return new Response(JSON.stringify({
        row: {
          request_id: id,
          short_title: relation.title,
          agency_name: relation.managing_agency,
          type_of_notice_description: relation.notice_type,
          pin: relation.structured_pin,
          additional_description_1: relation.notice_body_pin,
        },
        civic_time: null,
      }));
    }
  }
  return new Response('{}', { status: 404 });
};
const response = await edgeWorker.fetch(new Request('https://cityscroll.org/notices/20260810048/'), env);
const html = await response.text();
process.stdout.write(html);
"""
    import subprocess

    result = subprocess.run(
        ["node", "--input-type=module"],
        input=script,
        text=True,
        cwd=ROOT,
        capture_output=True,
        check=False,
    )
    if result.returncode != 0:
        raise RuntimeError(result.stderr or "edge museum render failed")
    return result.stdout


def wrap_offline_harness(edge_html: str, *, preserve_project_context: bool = True) -> str:
    """Minimal client that marks app-ready, settles notice context, then optionally preserves scope."""
    preserve_js = "true" if preserve_project_context else "false"
    # Strip outer document if present; keep the noticeview contents.
    body_match = re.search(r"<body[^>]*>([\s\S]*)</body>", edge_html, re.I)
    inner = body_match.group(1) if body_match else edge_html
    return f"""<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Museum notice harness</title></head>
<body>
{inner}
<script>
(() => {{
  const preserve = {preserve_js};
  const box = document.getElementById('noticeview') || document.body;
  const edge = box.querySelector('[data-project-context="1"]');
  const preserved = edge ? edge.outerHTML : '';
  document.body.setAttribute('data-app-ready', 'true');
  // Simulate asynchronous notice completion.
  setTimeout(() => {{
    if (!preserve && edge) {{
      box.innerHTML = '<div data-notice-id="{MUSEUM_ID}"><h2>Client notice shell</h2><p>ACEDCA215</p></div>';
    }} else if (preserve && preserved && !box.querySelector('[data-project-context="1"]')) {{
      box.insertAdjacentHTML('beforeend', preserved);
    }}
    document.body.setAttribute('data-notice-context-ready', 'true');
  }}, 30);
}})();
</script>
</body>
</html>
"""


def wrap_search_harness() -> str:
    return f"""<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Search harness</title></head>
<body>
<main>
  <h1>Search</h1>
  <ol id="results">
    <li><a id="museum-hit" href="/notices/{MUSEUM_ID}/">ACEDCA215 — BCM-HVAC Upgrades</a></li>
  </ol>
</main>
<script>
  document.body.setAttribute('data-app-ready', 'true');
  document.body.setAttribute('data-notice-context-ready', 'true');
</script>
</body>
</html>
"""


class _Handler(http.server.BaseHTTPRequestHandler):
    routes: dict[str, str] = {}

    def do_GET(self):  # noqa: N802
        path = self.path.split("?", 1)[0]
        route = self.routes.get(path)
        if route is None:
            self.send_response(404)
            self.end_headers()
            return
        if callable(route):
            status, body = route()
        elif isinstance(route, tuple):
            status, body = route
        else:
            status, body = 200, route
        data = body.encode("utf-8")
        self.send_response(int(status))
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, format, *args):  # noqa: A003
        return


def serve_routes(routes: dict[str, str]):
    class Handler(_Handler):
        pass

    Handler.routes = routes

    class _ReuseServer(socketserver.TCPServer):
        allow_reuse_address = True

    server = _ReuseServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address
    return server, f"http://{host}:{port}"


class DeadlineBudget:
    """Monotonic cap so every viewport still returns before the parent 180s kill."""

    def __init__(self, ms: int = PARENT_BUDGET_MS):
        self.deadline = time.monotonic() + (ms / 1000)

    def slice_ms(self, cap: int) -> int:
        remaining = int((self.deadline - time.monotonic()) * 1000)
        if remaining < 1:
            return 0
        return min(int(cap), remaining)


def _format_browser_error(exc: BaseException) -> str:
    name = type(exc).__name__
    text = str(exc).strip().split("\n")[0]
    return f"{name}: {text}"[:300]


def _probe(page) -> dict:
    try:
        snapshot = page.evaluate(PROBE_JS)
    except Exception as exc:  # noqa: BLE001 - navigation can destroy the document mid-probe
        return {"probe_error": _format_browser_error(exc)}
    return snapshot if isinstance(snapshot, dict) else {}


def _poll_decision(page, decide, timeout_ms: int) -> dict:
    """Poll for a positive route decision. The sleep is not itself success."""
    timeout_ms = max(0, int(timeout_ms))
    deadline = time.monotonic() + (timeout_ms / 1000)
    last = None
    while True:
        snapshot = _probe(page)
        decision = decide(snapshot)
        if not isinstance(decision, dict):
            decision = {"state": "wait", "reason": "readiness decision was empty", "snapshot": snapshot}
        decision["snapshot"] = snapshot
        last = decision
        if decision.get("state") != "wait":
            return decision
        if time.monotonic() >= deadline:
            return deadline_decision(decision, timeout_ms)
        remaining_ms = max(0, int((deadline - time.monotonic()) * 1000))
        if remaining_ms <= 0:
            return deadline_decision(decision, timeout_ms)
        page.wait_for_timeout(min(50, remaining_ms))
    return last


def _readiness_evidence(decision: dict, *, elapsed_ms: int) -> dict:
    snapshot = decision.get("snapshot") or {}
    return {
        "mode": decision.get("mode"),
        "reason": decision.get("reason"),
        "ready_state": snapshot.get("readyState"),
        "app_ready_attr": bool(snapshot.get("appReady")),
        "notice_context_ready": bool(snapshot.get("noticeContextReady")),
        "notice_id": snapshot.get("noticeId"),
        "intended_url": decision.get("intended_url"),
        "final_url": decision.get("final_url") or snapshot.get("final_url"),
        "http_status": decision.get("http_status"),
        "module_scripts": snapshot.get("moduleScripts") or [],
        "enhancement": {
            "report_installed": bool(snapshot.get("reportInstalled")),
            "pursuit_ready": bool(snapshot.get("pursuitReady")),
            "inspection_ready": bool(snapshot.get("inspectionReady")),
            "search_context": bool(snapshot.get("searchContext")),
        },
        "elapsed_ms": elapsed_ms,
    }


def _failed_museum(viewport_name: str, url: str, error: str, *, http_status=None, elapsed_ms=None) -> dict:
    return {
        "id": f"browser-museum-{viewport_name}",
        "url": url,
        "viewport": viewport_name,
        "http_status": http_status,
        "after_app_ready": False,
        "after_notice_settled": False,
        "assertions": {
            "project_context_present": False,
            "project_context_visible": False,
            "has_BCM_HVAC": False,
            "has_ACEDCA215": False,
            "has_budget": False,
        },
        "assertion": f"Museum browser capture failed at {viewport_name}",
        "render_hash": None,
        "error": error[:300],
        "evidence": {"readiness": {"elapsed_ms": elapsed_ms, "reason": error[:300]}},
    }


def measure_museum(page, base: str, viewport_name: str, *, budget: DeadlineBudget | None = None, timeout_ms: int | None = None) -> dict:
    budget = budget or DeadlineBudget()
    intended = f"{base}/notices/{MUSEUM_ID}/"
    started = time.monotonic()
    goto_ms = budget.slice_ms(GOTO_TIMEOUT_MS)
    if goto_ms <= 0:
        return _failed_museum(viewport_name, intended, "observation budget exhausted before museum navigation", elapsed_ms=0)
    try:
        response = page.goto(intended, wait_until="domcontentloaded", timeout=goto_ms)
    except Exception as exc:  # noqa: BLE001 - record the navigation failure for this viewport only
        return _failed_museum(
            viewport_name,
            intended,
            _format_browser_error(exc),
            elapsed_ms=int((time.monotonic() - started) * 1000),
        )
    http_status = response.status if response is not None else None
    ready_ms = budget.slice_ms(cap_timeout_ms(timeout_ms, MUSEUM_READY_TIMEOUT_MS))

    def decide(snapshot):
        return decide_notice_readiness(
            snapshot,
            notice_id=MUSEUM_ID,
            http_status=http_status,
            final_url=page.url,
            intended_url=intended,
        )

    decision = _poll_decision(page, decide, ready_ms)
    elapsed_ms = int((time.monotonic() - started) * 1000)
    snapshot = decision.get("snapshot") or {}
    try:
        content = page.content()
    except Exception:  # noqa: BLE001
        content = ""
    assertions = project_assertions(snapshot, content, MUSEUM_ID)
    settled = decision.get("state") == "ready"
    return {
        "id": f"browser-museum-{viewport_name}",
        "url": intended,
        "viewport": viewport_name,
        "http_status": http_status,
        "after_app_ready": bool(settled and decision.get("after_app_ready")),
        "after_notice_settled": bool(settled and decision.get("after_notice_settled")),
        "assertions": assertions,
        "assertion": (
            f"Museum project scope remains visible after {decision.get('mode') or 'route'} readiness at {viewport_name}"
            if settled
            else f"Museum browser capture failed at {viewport_name}"
        ),
        "render_hash": sha256_text(content) if content else None,
        "error": None if settled else (decision.get("error") or decision.get("reason")),
        "evidence": {"readiness": _readiness_evidence(decision, elapsed_ms=elapsed_ms)},
    }


def _visible_notice_link_state(page) -> dict:
    """Prefer the progressive-enhancement full-record link; fall back to the title link.

    After search-result inspection binds, CSS hides `.topic-search-result-title-link`
    and reveals `.topic-search-result-full-record`. A first-match on any href can
    latch onto the hidden title link and falsely report an unusable result.
    """
    return page.evaluate(
        """() => {
          const candidates = [
            ...document.querySelectorAll('a.topic-search-result-full-record[href*="20260810048"]'),
            ...document.querySelectorAll('a.topic-search-result-title-link[href*="20260810048"]'),
            ...document.querySelectorAll('a[href*="20260810048"]'),
          ];
          const seen = new Set();
          for (const anchor of candidates) {
            if (seen.has(anchor)) continue;
            seen.add(anchor);
            const style = getComputedStyle(anchor);
            const rect = anchor.getBoundingClientRect();
            const visible = (
              style.display !== 'none'
              && style.visibility !== 'hidden'
              && Number(style.opacity || '1') > 0
              && rect.width > 0
              && rect.height > 0
            );
            if (!visible) continue;
            return {
              present: true,
              href: anchor.getAttribute('href'),
              className: anchor.className || '',
              text: (anchor.textContent || '').trim().slice(0, 120),
            };
          }
          const any = document.querySelector('a[href*="20260810048"]');
          return {
            present: false,
            href: any ? any.getAttribute('href') : null,
            className: any ? (any.className || '') : '',
            text: any ? (any.textContent || '').trim().slice(0, 120) : '',
            hidden_only: Boolean(any),
          };
        }"""
    )


def _notice_opened(page) -> bool:
    """The click landed on the museum notice, not merely a page that mentions it."""
    if notice_url_matches(page.url, MUSEUM_ID):
        dom_id = _probe(page).get("noticeId")
        return dom_id in (None, "", MUSEUM_ID)
    snapshot = _probe(page)
    return snapshot.get("noticeId") == MUSEUM_ID and snapshot.get("noticeKind") == "notice"


def _failed_search(viewport: str, url: str, error: str, *, http_status=None, elapsed_ms=None) -> dict:
    return {
        "id": "browser-search-ACEDCA215",
        "url": url,
        "viewport": viewport,
        "http_status": http_status,
        "after_app_ready": False,
        "after_notice_settled": False,
        "assertions": {
            "result_link_present": False,
            "result_link_opens_notice": False,
        },
        "assertion": "Search browser capture failed",
        "render_hash": None,
        "error": error[:300],
        "evidence": {"readiness": {"elapsed_ms": elapsed_ms, "reason": error[:300]}, "clicked": False},
    }


def measure_search(
    page,
    base: str,
    *,
    viewport: str = "desktop",
    require_app_ready_attr: bool = True,
    budget: DeadlineBudget | None = None,
    timeout_ms: int | None = None,
) -> dict:
    budget = budget or DeadlineBudget()
    intended = f"{base}/search/?q=ACEDCA215"
    started = time.monotonic()
    goto_ms = budget.slice_ms(GOTO_TIMEOUT_MS)
    if goto_ms <= 0:
        return _failed_search(viewport, intended, "observation budget exhausted before search navigation", elapsed_ms=0)
    try:
        response = page.goto(intended, wait_until="domcontentloaded", timeout=goto_ms)
    except Exception as exc:  # noqa: BLE001
        return _failed_search(
            viewport,
            intended,
            _format_browser_error(exc),
            elapsed_ms=int((time.monotonic() - started) * 1000),
        )
    http_status = response.status if response is not None else None
    ready_ms = budget.slice_ms(cap_timeout_ms(timeout_ms, SEARCH_READY_TIMEOUT_MS))

    def decide(snapshot):
        return decide_search_readiness(
            snapshot,
            http_status=http_status,
            final_url=page.url,
            intended_url=intended,
            require_app_ready_attr=require_app_ready_attr,
        )

    decision = _poll_decision(page, decide, ready_ms)
    shell_ready = decision.get("state") == "ready" and bool(decision.get("after_app_ready"))
    link_state = {"present": False}
    opened = False
    clicked = False
    if shell_ready:
        link_budget = budget.slice_ms(LINK_POLL_TIMEOUT_MS)
        link_deadline = time.monotonic() + (link_budget / 1000)
        link_state = _visible_notice_link_state(page)
        while not link_state.get("present") and time.monotonic() < link_deadline:
            remaining_ms = max(0, int((link_deadline - time.monotonic()) * 1000))
            if remaining_ms <= 0:
                break
            page.wait_for_timeout(min(200, remaining_ms))
            link_state = _visible_notice_link_state(page)
        if link_state.get("present") and link_state.get("href"):
            locator = page.locator(
                "a.topic-search-result-full-record[href*='20260810048'], "
                "a.topic-search-result-title-link[href*='20260810048'], "
                "a[href*='20260810048']"
            ).locator("visible=true").first
            nav_ms = budget.slice_ms(NAVIGATION_TIMEOUT_MS)
            try:
                locator.scroll_into_view_if_needed(timeout=min(2_000, max(nav_ms, 1)))
                try:
                    with page.expect_navigation(timeout=max(nav_ms, 1)):
                        locator.click(timeout=max(nav_ms, 1))
                except Exception:
                    locator.click(timeout=max(nav_ms, 1), force=True)
                clicked = True
                opened = _notice_opened(page)
                if opened and left_intended_origin(page.url, intended):
                    opened = False
                    decision = dict(decision)
                    decision["error"] = f"redirected off {intended} to {page.url}"
                    decision["final_url"] = page.url
            except Exception as exc:  # noqa: BLE001
                clicked = True
                opened = False
                decision = dict(decision)
                decision["error"] = _format_browser_error(exc)
    elapsed_ms = int((time.monotonic() - started) * 1000)
    try:
        content = page.content()
    except Exception:  # noqa: BLE001
        content = ""
    usable = bool(link_state.get("present"))
    assertions = {
        "result_link_present": usable,
        "result_link_opens_notice": bool(opened),
    }
    # Shell readiness is the app barrier. Notice settlement is the completed
    # open attempt, so a missing link stays an assertion failure.
    return {
        "id": "browser-search-ACEDCA215",
        "url": intended,
        "viewport": viewport,
        "http_status": http_status,
        "after_app_ready": shell_ready,
        "after_notice_settled": shell_ready,
        "assertions": assertions,
        "assertion": "Search ACEDCA215 exposes a usable result link that opens the museum notice",
        "render_hash": sha256_text(content) if content else None,
        "error": None if shell_ready else (decision.get("error") or decision.get("reason")),
        "evidence": {
            "href": link_state.get("href") if usable else None,
            "link_class": link_state.get("className"),
            "link_text": link_state.get("text"),
            "hidden_only": bool(link_state.get("hidden_only")),
            "clicked": clicked,
            "opened_url": page.url,
            "app_ready_attr": bool((decision.get("snapshot") or {}).get("appReady")),
            "search_shell_ready": shell_ready,
            "readiness": _readiness_evidence(decision, elapsed_ms=elapsed_ms),
        },
    }


def run_offline(preserve_project_context: bool = True) -> dict:
    edge_html = load_edge_museum_html()
    museum = wrap_offline_harness(edge_html, preserve_project_context=preserve_project_context)
    search = wrap_search_harness()
    notice_shell = wrap_offline_harness(edge_html, preserve_project_context=True)
    server, base = serve_routes({
        f"/notices/{MUSEUM_ID}/": museum,
        f"/notices/{MUSEUM_ID}": museum,
        "/search/": search,
        "/search": search,
    })
    observations = []
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            for name, width, height in VIEWPORTS:
                page = browser.new_page(viewport={"width": width, "height": height})
                observations.append(measure_museum(page, base, name))
                page.close()
            page = browser.new_page(viewport={"width": 1440, "height": 900})
            # Fulfill notice destination when the search link is clicked.
            page.route(
                f"**/notices/{MUSEUM_ID}**",
                lambda route: route.fulfill(status=200, content_type="text/html", body=notice_shell),
            )
            observations.append(
                measure_search(page, base, viewport="desktop", require_app_ready_attr=True)
            )
            page.close()
            browser.close()
    finally:
        server.shutdown()
        server.server_close()
    return {
        "mode": "offline",
        "preserve_project_context": preserve_project_context,
        "observations": observations,
    }


def _combine_search(site: str, search_by_viewport: dict) -> dict:
    desktop = search_by_viewport.get("desktop") or {}
    mobile = search_by_viewport.get("mobile") or {}
    desktop_assertions = desktop.get("assertions") or {}
    mobile_assertions = mobile.get("assertions") or {}
    errors = [item.get("error") for item in (desktop, mobile) if item.get("error")]
    return {
        "id": "browser-search-ACEDCA215",
        "url": f"{site.rstrip('/')}/search/?q=ACEDCA215",
        "viewport": "desktop",
        "http_status": desktop.get("http_status") if desktop.get("http_status") is not None else mobile.get("http_status"),
        "after_app_ready": bool(desktop.get("after_app_ready") and mobile.get("after_app_ready")),
        "after_notice_settled": bool(desktop.get("after_notice_settled") and mobile.get("after_notice_settled")),
        "assertions": {
            "result_link_present": bool(
                desktop_assertions.get("result_link_present")
                and mobile_assertions.get("result_link_present")
            ),
            "result_link_opens_notice": bool(
                desktop_assertions.get("result_link_opens_notice")
                and mobile_assertions.get("result_link_opens_notice")
            ),
        },
        "assertion": (
            "Search ACEDCA215 exposes a usable result link that opens the museum notice "
            "at 1440x900 and 390x844"
        ),
        "render_hash": desktop.get("render_hash") or mobile.get("render_hash"),
        "error": " | ".join(errors) if errors else None,
        "evidence": {
            "desktop": {
                "assertions": desktop_assertions,
                "evidence": desktop.get("evidence"),
                "render_hash": desktop.get("render_hash"),
                "error": desktop.get("error"),
                "http_status": desktop.get("http_status"),
                "after_app_ready": desktop.get("after_app_ready"),
                "after_notice_settled": desktop.get("after_notice_settled"),
            },
            "mobile": {
                "assertions": mobile_assertions,
                "evidence": mobile.get("evidence"),
                "render_hash": mobile.get("render_hash"),
                "error": mobile.get("error"),
                "http_status": mobile.get("http_status"),
                "after_app_ready": mobile.get("after_app_ready"),
                "after_notice_settled": mobile.get("after_notice_settled"),
            },
        },
    }


def _collect_production_observations(
    browser,
    site: str,
    *,
    budget: DeadlineBudget,
    museum_timeout_ms: int | None,
    search_timeout_ms: int | None,
) -> list:
    """Each viewport keeps its own error. One failure does not drop the others."""
    observations = []
    site = site.rstrip("/")
    for name, width, height in VIEWPORTS:
        page = browser.new_page(viewport={"width": width, "height": height})
        try:
            observations.append(measure_museum(
                page,
                site,
                name,
                budget=budget,
                timeout_ms=museum_timeout_ms,
            ))
        except Exception as exc:  # noqa: BLE001
            observations.append(_failed_museum(
                name,
                f"{site}/notices/{MUSEUM_ID}/",
                _format_browser_error(exc),
            ))
        finally:
            page.close()

    search_by_viewport = {}
    for name, width, height in VIEWPORTS:
        page = browser.new_page(viewport={"width": width, "height": height})
        try:
            search_by_viewport[name] = measure_search(
                page,
                site,
                viewport=name,
                require_app_ready_attr=False,
                budget=budget,
                timeout_ms=search_timeout_ms,
            )
        except Exception as exc:  # noqa: BLE001
            search_by_viewport[name] = _failed_search(
                name,
                f"{site}/search/?q=ACEDCA215",
                _format_browser_error(exc),
            )
        finally:
            page.close()
    observations.append(_combine_search(site, search_by_viewport))
    return observations


def run_production(
    site: str,
    api: str,
    *,
    browser=None,
    budget_ms: int = PARENT_BUDGET_MS,
    museum_timeout_ms: int | None = None,
    search_timeout_ms: int | None = None,
) -> dict:
    del api  # reserved for future API-backed search shell probes
    started = time.monotonic()
    budget = DeadlineBudget(budget_ms)
    if browser is not None:
        observations = _collect_production_observations(
            browser,
            site,
            budget=budget,
            museum_timeout_ms=museum_timeout_ms,
            search_timeout_ms=search_timeout_ms,
        )
    else:
        with sync_playwright() as playwright:
            launched = playwright.chromium.launch(headless=True)
            try:
                observations = _collect_production_observations(
                    launched,
                    site,
                    budget=budget,
                    museum_timeout_ms=museum_timeout_ms,
                    search_timeout_ms=search_timeout_ms,
                )
            finally:
                launched.close()
    return {
        "mode": "production",
        "site": site,
        "elapsed_ms": int((time.monotonic() - started) * 1000),
        "observations": observations,
    }


def _project_section(notice_id: str) -> str:
    return (
        f'<section class="project-context" data-project-context="1" '
        f'data-project-context-notice-id="{notice_id}">'
        "<h2>The wider project</h2>"
        f"<p>BCM-HVAC Upgrades ACEDCA215 budget {MUSEUM_BUDGET}</p>"
        "</section>"
    )


def _notice_document_html(*, notice_id: str = MUSEUM_ID, project: bool = True, transient: bool = False) -> str:
    project_html = _project_section(notice_id) if project or transient else ""
    settle = """
      const dialog = document.createElement('dialog');
      dialog.setAttribute('data-report-issue-dialog', '');
      document.body.appendChild(dialog);
      document.querySelectorAll('[data-pursuit-controls]').forEach((host) => {
        host.setAttribute('data-pursuit-controls-ready', '1');
      });
    """
    script = f"setTimeout(() => {{ document.querySelector('[data-project-context=\"1\"]')?.remove(); {settle} }}, 80);" if transient else settle
    return f"""<!doctype html><html><head>
<script type="module" src="/report_issue.mjs"></script>
<script type="module" src="/procurement_pursuit_controls_boot.mjs"></script>
</head><body class="notice-route">
<main id="main" class="node-document" data-civic-object-kind="notice" data-notice-id="{notice_id}">
<div id="noticeview">
<button type="button" data-object-copy="1">Copy link</button>
<button type="button" data-object-print="1">Print</button>
<section data-pursuit-controls="1"></section>
{project_html}
</div></main>
<script>{script}</script>
</body></html>"""


def _slow_spa_html() -> str:
    return f"""<!doctype html><html><body>
<main id="main" class="node-document" data-civic-object-kind="notice" data-notice-id="{MUSEUM_ID}">
<div id="noticeview">{_project_section(MUSEUM_ID)}</div>
</main>
<script>
setTimeout(() => document.body.setAttribute('data-app-ready', 'true'), 250);
setTimeout(() => document.body.setAttribute('data-notice-context-ready', 'true'), 400);
</script>
</body></html>"""


def _search_document_html() -> str:
    return f"""<!doctype html><html><body data-primary-context="search" data-home-ready="true">
<main>
  <a class="topic-search-result-title-link" href="/notices/{MUSEUM_ID}/">ACEDCA215 — BCM-HVAC Upgrades</a>
</main>
<script type="module" src="/search_entry.mjs"></script>
<script>document.documentElement.setAttribute('data-search-result-inspection-ready', '');</script>
</body></html>"""


def _generic_main_html() -> str:
    return "<!doctype html><html><body><main><p>placeholder</p></main></body></html>"


def _scenario_routes(name: str) -> dict:
    generic = _generic_main_html()
    search = _search_document_html()
    notice_paths = (f"/notices/{MUSEUM_ID}/", f"/notices/{MUSEUM_ID}")
    search_paths = ("/search/", "/search")

    def routes_for(notice_body, search_body, notice_status=200, search_status=200):
        payload = {}
        for path in notice_paths:
            payload[path] = (notice_status, notice_body)
        for path in search_paths:
            payload[path] = (search_status, search_body)
        return payload

    if name == "document":
        return routes_for(_notice_document_html(), search)
    if name == "wrong-notice":
        return routes_for(_notice_document_html(notice_id="00000000000"), search)
    if name == "absent":
        return routes_for(_notice_document_html(project=False), search)
    if name == "transient":
        return routes_for(_notice_document_html(transient=True), search)
    if name == "slow-hydration":
        return routes_for(_slow_spa_html(), search)
    if name in {"deadline", "generic-main"}:
        return routes_for(generic, generic)
    if name == "http-failure":
        return routes_for("<!doctype html><html><body><main>nope</main></body></html>", generic, notice_status=500, search_status=500)
    if name == "partial":
        state = {"notice_hits": 0}

        def notice():
            state["notice_hits"] += 1
            if state["notice_hits"] == 1:
                return 500, "<!doctype html><html><body><main>transient failure</main></body></html>"
            return 200, _notice_document_html()

        payload = {path: notice for path in notice_paths}
        for path in search_paths:
            payload[path] = search
        return payload
    raise ValueError(f"unknown readiness scenario {name}")


SCENARIO_TIMEOUTS = {
    "document": (4_000, 4_000),
    "wrong-notice": (2_000, 2_000),
    "absent": (2_000, 2_000),
    "transient": (2_000, 2_000),
    "slow-hydration": (3_000, 3_000),
    "deadline": (350, 350),
    "generic-main": (350, 350),
    "http-failure": (1_000, 1_000),
    "partial": (3_000, 3_000),
}


def run_readiness_scenarios(names: list[str]) -> dict:
    """One browser, one local server per case. Deterministic route fixtures only."""
    results = {}
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        try:
            for name in names:
                server, base = serve_routes(_scenario_routes(name))
                museum_timeout, search_timeout = SCENARIO_TIMEOUTS[name]
                try:
                    results[name] = run_production(
                        base,
                        DEFAULT_API,
                        browser=browser,
                        budget_ms=30_000,
                        museum_timeout_ms=museum_timeout,
                        search_timeout_ms=search_timeout,
                    )
                    results[name]["scenario"] = name
                finally:
                    server.shutdown()
                    server.server_close()
        finally:
            browser.close()
    return {"mode": "scenario", "scenarios": results}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=("offline", "production"), default="offline")
    parser.add_argument("--site", default=DEFAULT_SITE)
    parser.add_argument("--api", default=DEFAULT_API)
    parser.add_argument("--json-stdout", action="store_true")
    parser.add_argument("--wipe-project-context", action="store_true",
                        help="Offline mutation: reproduce client wipe of museum scope")
    parser.add_argument(
        "--scenario",
        choices=tuple(SCENARIO_TIMEOUTS),
        action="append",
        help="Deterministic local document and SPA readiness cases",
    )
    parser.add_argument("--ready-timeout-ms", type=int, default=None)
    parser.add_argument("--search-ready-timeout-ms", type=int, default=None)
    args = parser.parse_args(argv)

    if args.scenario:
        payload = run_readiness_scenarios(args.scenario)
    elif args.mode == "offline":
        payload = run_offline(preserve_project_context=not args.wipe_project_context)
    else:
        payload = run_production(
            args.site,
            args.api,
            museum_timeout_ms=args.ready_timeout_ms,
            search_timeout_ms=args.search_ready_timeout_ms,
        )

    text = json.dumps(payload, indent=2)
    if args.json_stdout:
        sys.stdout.write(text + "\n")
    else:
        out = Path(tempfile.gettempdir()) / "procurement-disclosure-browser-proof.json"
        out.write_text(text + "\n", encoding="utf-8")
        print(f"wrote {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
