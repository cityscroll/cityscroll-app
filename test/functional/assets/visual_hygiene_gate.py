"""Sitewide visual and runtime hygiene gate over the real built site.

One route is loaded at 1440x900 and 390x844, once with scripting off (the
server-rendered document) and once with scripting on after a settle (the
hydrated document). Every load must be free of:

* horizontal viewport overflow and clipped pills, buttons and tabs,
* adjacent bare inline links with no gap between them,
* console errors, page errors, failed or 4xx/5xx first-party responses,
* literal markup, raw ISO millisecond timestamps, half-formatted cents,
  jammed label+count tokens and jammed identifier+action tokens in visible text,
* duplicate identical "More tools" controls in one panel,
* an empty traversal bar,
* the retired diamond glyph (``forbid_diamond``).

The gate reads the page as served: it never shadows a built document and never
substitutes a fixture. Requests to hosts other than the page's own origin are
answered empty so a sandbox without outbound access cannot fail a route; only
first-party failures count.
"""

from __future__ import annotations

import os
import re
from typing import Callable, Iterable
from urllib.parse import urlparse

VIEWPORTS = (("desktop", 1440, 900), ("mobile", 390, 844))

LEAK_PATTERNS = (
    ("raw_html_tag", re.compile(r"(?:&lt;|<)/?(?:p|div|br|span|ul|li|strong)\b", re.I)),
    ("raw_iso_millis", re.compile(r"\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\b")),
    ("half_cent_currency", re.compile(r"\$\d[\d,]*\.\d(?![\dKMBkmb])")),
    (
        "jammed_stage_count",
        re.compile(
            r"\b(?:All stages|Scheduled|Agenda|Held|Outcomes|Notice|Anticipated|Proposal|Public process"
            r"|Adoption|Effective|OTHER RULE NOTICES)\d+\b"
        ),
    ),
    ("jammed_inspect", re.compile(r"\b\d{9}[A-Z]{1,2}Inspect\b")),
)

DIAMOND = "◆"

_METRICS_SCRIPT = """(selector) => {
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const st = getComputedStyle(el);
    return st.visibility !== "hidden" && st.display !== "none" && parseFloat(st.opacity) > 0;
  };
  const clipped = [];
  for (const el of document.querySelectorAll("button, a.pill, .pill, summary, .panelbar h2, .panelbar h3, [role='tab']")) {
    if (!vis(el)) continue;
    const st = getComputedStyle(el);
    if (st.overflowX === "hidden" || st.textOverflow === "ellipsis") {
      if (el.scrollWidth > el.clientWidth + 3) {
        clipped.push({text: (el.innerText || "").trim().slice(0, 50), sw: el.scrollWidth, cw: el.clientWidth});
      }
    }
  }
  const mashed = [];
  const mainRoot = document.querySelector("main") || document.body;
  for (const p of mainRoot.querySelectorAll("p, nav, div, footer, section")) {
    if (!vis(p)) continue;
    const links = [...p.querySelectorAll(":scope > a")].filter((el) => {
      if (!vis(el)) return false;
      const st = getComputedStyle(el);
      return parseFloat(st.paddingLeft) <= 2 && parseFloat(st.paddingRight) <= 2;
    });
    for (let i = 0; i + 1 < links.length; i++) {
      const a = links[i].getBoundingClientRect(), b = links[i + 1].getBoundingClientRect();
      if (Math.abs(a.top - b.top) < 8 && b.left - a.right < 4 && b.left >= a.right - 2) {
        mashed.push(`${links[i].innerText.trim().slice(0, 30)} | ${links[i + 1].innerText.trim().slice(0, 30)} (gap=${Math.round(b.left - a.right)}px)`);
      }
    }
  }
  const dupTools = [];
  for (const panel of document.querySelectorAll("main, section, .panel")) {
    if (!vis(panel)) continue;
    const mt = [...panel.querySelectorAll("button, summary")].filter((e) => vis(e) && /^more tools$/i.test((e.innerText || "").trim()));
    if (mt.length > 1) dupTools.push({panel: panel.className || panel.tagName, count: mt.length});
  }
  const target = selector ? document.querySelector(selector) : null;
  const text = mainRoot.innerText || "";
  const detailsText = [...mainRoot.querySelectorAll("details")].map((d) => d.textContent || "").join(" ");
  const emptyTrav = [...document.querySelectorAll(".traversal-path-head")]
    .filter((el) => vis(el) && el.querySelectorAll("ol li").length === 0).length;
  return {
    overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    scrollHeight: document.documentElement.scrollHeight,
    clipped: clipped.slice(0, 8),
    mashed: mashed.slice(0, 8),
    dupTools: dupTools.slice(0, 4),
    diamonds: (() => {
      // Every text node in the document, including closed details and hidden panels.
      // No filter callback: a callback cannot run in a document loaded with scripting off.
      const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_TEXT);
      let count = 0;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (/^(SCRIPT|STYLE|NOSCRIPT)$/.test(node.parentElement?.tagName || "")) continue;
        count += (node.nodeValue.match(/\u25c6/g) || []).length;
      }
      return count;
    })(),
    emptyTrav,
    targetY: target && vis(target) ? Math.round(target.getBoundingClientRect().top) : null,
    text,
    detailsText,
  };
}"""


def leaks_in(text: str, details_text: str = "") -> list[tuple[str, str]]:
    """Every leak pattern that matches the visible text, as (name, matched text)."""
    found = []
    for name, pattern in LEAK_PATTERNS:
        haystack = text + ("\n" + details_text if name == "raw_html_tag" else "")
        match = pattern.search(haystack)
        if match:
            found.append((name, match.group(0)))
    return found


def static_failures(route: str, label: str, metrics: dict, *, forbid_diamond: bool) -> list[str]:
    """Failures decidable from one page's measured metrics."""
    failures = []
    if metrics["overflowX"]:
        failures.append(f"[{route} {label}] horizontal overflow {metrics['scrollWidth']} > {metrics['innerWidth']}")
    if metrics["clipped"]:
        failures.append(f"[{route} {label}] clipped controls: {metrics['clipped']}")
    if metrics["mashed"]:
        failures.append(f"[{route} {label}] mashed links (<4px gap): {metrics['mashed']}")
    if metrics["dupTools"]:
        failures.append(f"[{route} {label}] duplicate 'More tools': {metrics['dupTools']}")
    if metrics["emptyTrav"] > 0:
        failures.append(f"[{route} {label}] empty traversal bar rendered ({metrics['emptyTrav']})")
    if forbid_diamond and metrics["diamonds"] > 0:
        failures.append(f"[{route} {label}] {metrics['diamonds']} surviving diamond glyphs")
    for name, matched in leaks_in(metrics["text"], metrics["detailsText"]):
        failures.append(f"[{route} {label}] leak {name}: {matched!r}")
    return failures


def _first_party(url: str, origin: str) -> bool:
    return urlparse(url).netloc == urlparse(origin).netloc


def check_route(
    browser,
    base: str,
    route: str,
    *,
    out_dir: str | None = None,
    forbid_diamond: bool = True,
    settle_ms: int = 2500,
    extra_checks: Callable[[object, str, str], Iterable[str]] | None = None,
    allow_status: tuple[int, ...] = (),
) -> tuple[list[str], list[str]]:
    """Load one route in every viewport and mode. Returns (failures, screenshot paths)."""
    url = base.rstrip("/") + route
    failures: list[str] = []
    shots: list[str] = []
    safe = re.sub(r"[^a-zA-Z0-9_-]+", "_", route.strip("/") or "home")[:80]
    for vp_name, width, height in VIEWPORTS:
        for js_enabled in (False, True):
            mode = "hydrated" if js_enabled else "ssr"
            label = f"{vp_name} {mode}"
            context = browser.new_context(viewport={"width": width, "height": height}, java_script_enabled=js_enabled)
            page = context.new_page()
            console_errors: list[str] = []
            page_errors: list[str] = []
            bad_responses: list[str] = []

            def abort_third_party(route):
                if _first_party(route.request.url, base):
                    route.continue_()
                else:
                    route.abort()

            page.route("**/*", abort_third_party)
            page.on("console", lambda m, sink=console_errors: sink.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e, sink=page_errors: sink.append(str(e)))
            page.on(
                "response",
                lambda r, sink=bad_responses: sink.append(f"{r.status} {r.url}")
                if r.status >= 400 and r.status not in allow_status and _first_party(r.url, base)
                else None,
            )
            response = page.goto(url, wait_until="load", timeout=45000)
            if js_enabled:
                page.wait_for_timeout(settle_ms)
            if response is None or (response.status >= 400 and response.status not in allow_status):
                failures.append(f"[{route} {label}] HTTP {response.status if response else 'none'}")
            if out_dir and js_enabled:
                os.makedirs(out_dir, exist_ok=True)
                path = os.path.join(out_dir, f"{safe}-{vp_name}.png")
                page.screenshot(path=path)
                shots.append(path)
            metrics = page.evaluate(_METRICS_SCRIPT, None)
            failures.extend(static_failures(route, label, metrics, forbid_diamond=forbid_diamond))
            if js_enabled:
                # Console output from a document that failed to load is the load failure above.
                if page_errors:
                    failures.append(f"[{route} {label}] pageerrors: {page_errors[:3]}")
                console = [e for e in console_errors if "Failed to load resource" not in e or bad_responses]
                if console:
                    failures.append(f"[{route} {label}] console errors: {console[:3]}")
            if bad_responses:
                failures.append(f"[{route} {label}] bad network responses: {bad_responses[:3]}")
            if extra_checks:
                failures.extend(extra_checks(page, vp_name, mode))
            context.close()
    return failures, shots
