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
* a labelled filter row with no options (a visible label whose group holds no
  control, link or option),
* a large blank region in the main content (a tall band in which one side of
  the content column holds nothing painted),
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

# Blank-region rule. The content column is the horizontal extent of everything
# painted inside <main>. The page is read in horizontal slices; a slice is
# "open" when its widest unpainted stretch reaches both the pixel floor and the
# share of the column. A run of open slices at least BLANK_MIN_RUN_PX tall is a
# large blank region: half a viewport of emptiness beside the content. The share
# is set so that a two-lane layout whose shorter lane ends early (each lane about
# half the column) is not a blank region, while a list confined to a narrow column
# beside empty space is.
BLANK_SLICE_PX = 40
BLANK_MIN_GAP_RATIO = 0.6
PAINT_RECT_CAP = 60000
BLANK_MIN_GAP_PX = 320
BLANK_MIN_RUN_PX = 480


def largest_blank_run(rects, *, slice_px: int = BLANK_SLICE_PX) -> dict:
    """The tallest run of slices that leave a wide stretch of the column unpainted.

    ``rects`` are painted boxes as ``(left, top, right, bottom)`` in page
    coordinates. Returns ``{"height", "top", "gap", "span"}``; ``height`` is 0
    when no slice is open.
    """
    boxes = [tuple(float(v) for v in r) for r in rects if r[2] > r[0] and r[3] > r[1]]
    if not boxes:
        return {"height": 0, "top": 0, "gap": 0, "span": 0}
    span_left = min(b[0] for b in boxes)
    span_right = max(b[2] for b in boxes)
    top = min(b[1] for b in boxes)
    bottom = max(b[3] for b in boxes)
    span = span_right - span_left
    floor = max(BLANK_MIN_GAP_PX, BLANK_MIN_GAP_RATIO * span)
    best = {"height": 0, "top": 0, "gap": 0, "span": round(span)}
    run_top = None
    run_gap = 0.0
    y = top
    while y < bottom:
        slice_boxes = sorted((b[0], b[2]) for b in boxes if b[1] < y + slice_px and b[3] > y)
        cursor = span_left
        gap = 0.0
        for left, right in slice_boxes:
            gap = max(gap, left - cursor)
            cursor = max(cursor, right)
        gap = max(gap, span_right - cursor)
        if gap >= floor:
            if run_top is None:
                run_top, run_gap = y, 0.0
            run_gap = max(run_gap, gap)
            height = min(y + slice_px, bottom) - run_top
            if height > best["height"]:
                best = {"height": round(height), "top": round(run_top), "gap": round(run_gap), "span": round(span)}
        else:
            run_top = None
        y += slice_px
    return best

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
  // Painted boxes inside <main>, in page coordinates, for the blank-region rule:
  // text lines, replaced and form elements, and bordered or filled boxes that do
  // not span the viewport (a full-width band would hide the very gap being looked for).
  const paint = [];
  const sx = window.scrollX, sy = window.scrollY;
  let paintTruncated = false;
  const push = (r) => {
    // Boxes are clipped to the viewport width: content scrolled or clipped out of view is not painted.
    const left = Math.max(0, r.left + sx), right = Math.min(window.innerWidth, r.right + sx);
    if (right - left < 1 || r.height < 1) return;
    if (paint.length >= 60000) { paintTruncated = true; return; }
    paint.push([Math.round(left), Math.round(r.top + sy), Math.round(right), Math.round(r.bottom + sy)]);
  };
  const fixed = (el) => { for (let n = el; n && n !== document.body; n = n.parentElement) { if (getComputedStyle(n).position === "fixed") return true; } return false; };
  const textWalker = document.createTreeWalker(mainRoot, NodeFilter.SHOW_TEXT);
  for (let node = textWalker.nextNode(); node; node = textWalker.nextNode()) {
    if (!/\\S/.test(node.nodeValue)) continue;
    const parent = node.parentElement;
    if (!parent || /^(SCRIPT|STYLE|NOSCRIPT)$/.test(parent.tagName) || !vis(parent) || fixed(parent)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const r of range.getClientRects()) push(r);
  }
  for (const el of mainRoot.querySelectorAll("*")) {
    if (!vis(el) || fixed(el)) continue;
    const r = el.getBoundingClientRect();
    if (/^(IMG|SVG|CANVAS|VIDEO|IFRAME|INPUT|SELECT|TEXTAREA|BUTTON|HR)$/i.test(el.tagName)) { push(r); continue; }
    if (r.width >= window.innerWidth * 0.8) continue;
    const st = getComputedStyle(el);
    const bordered = ["Top", "Right", "Bottom", "Left"].some((side) => parseFloat(st["border" + side + "Width"]) > 0 && st["border" + side + "Style"] !== "none");
    const filled = st.backgroundColor && !/^rgba\\(\\s*0,\\s*0,\\s*0,\\s*0\\s*\\)$|^transparent$/.test(st.backgroundColor);
    if (bordered || filled) push(r);
  }
  // Filter rows: a visible label naming a group that holds nothing to choose.
  const optionSel = "button, a[href], input, select, textarea, [role='button'], [role='tab'], [role='radio'], [role='option'], [role='checkbox'], summary";
  const emptyFilterRows = [];
  const seenRows = new Set();
  const noteRow = (label, group) => {
    if (!label || !vis(label) || seenRows.has(group)) return;
    seenRows.add(group);
    const options = [...group.querySelectorAll(optionSel)].filter(vis).length;
    if (options === 0) {
      emptyFilterRows.push({label: (label.innerText || "").trim().slice(0, 50), group: group.id || group.className || group.tagName});
    }
  };
  for (const group of document.querySelectorAll("[aria-labelledby]")) {
    if (!group.matches("[role='group'], [role='radiogroup'], [role='toolbar'], fieldset, nav, ul")) continue;
    const label = document.getElementById(group.getAttribute("aria-labelledby").split(/\\s+/)[0]);
    if (label && label !== group && !group.contains(label)) noteRow(label, group);
  }
  for (const label of document.querySelectorAll(".lens-primary-label, .meetings-rail-label, .field-label, .filter-label")) {
    const next = label.nextElementSibling;
    if (next && next.matches(".chiprow, [role='group'], [role='radiogroup'], nav")) noteRow(label, next);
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
    emptyFilterRows: emptyFilterRows.slice(0, 6),
    paint,
    paintTruncated,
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
    if metrics.get("emptyFilterRows"):
        failures.append(f"[{route} {label}] filter row label with zero options: {metrics['emptyFilterRows']}")
    # A truncated paint list is partial evidence; it is never judged.
    blank = largest_blank_run([] if metrics.get("paintTruncated") else metrics.get("paint") or [])
    if blank["height"] >= BLANK_MIN_RUN_PX:
        failures.append(
            f"[{route} {label}] large blank region: {blank['gap']}px of a {blank['span']}px column "
            f"unpainted for {blank['height']}px from y={blank['top']}"
        )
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
