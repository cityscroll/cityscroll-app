"""Inspect documented relations in rendered Browse documents.

A synthetic release goes through the build tool and buildBrowseDocument, and a
local server answers each Browse address with the document rendered for its
query, as the edge does. Site styles, scripts and dictionaries are the real
files, except app/main.mjs: it repaints the contracts list from live data.

The layout check names every fault it finds. It has to find each fault that
BROKEN adds before a clean result on the real page counts.
"""

from __future__ import annotations

import functools
import json
import os
import subprocess
import threading
from contextlib import contextmanager
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlsplit

from browser_support import launched_chromium

ROOT = Path(__file__).resolve().parents[2]
RENDER = ROOT / "test/fixtures/relations_inspect/render_pages.mjs"
SHOTS = os.environ.get("RELATIONS_INSPECTION_SHOTS")
ROUTE = "/browse/contracts/"
SCOPE = f"{ROUTE}?q=garden"
LANGUAGES = ("en", "es", "zh-Hans", "ru", "bn", "ht", "ko", "fr", "pl", "ar", "ur")
VIEWPORTS = {
    "narrow": {"viewport": {"width": 390, "height": 844}, "has_touch": True, "is_mobile": True},
    "desktop": {"viewport": {"width": 1280, "height": 800}},
}
RECORDS = {"partial": "request:req1", "bundle": "purchase:awd1", "clause": "clause:cls1"}
SECTION = "[data-relations-inspection]"

# Each style is a fault a reader would meet, with the finding it must cause.
BROKEN = {
    "clipped_excerpt": f"{SECTION} blockquote{{max-height:1.5em!important;overflow:hidden!important}}",
    "horizontal_overflow": f"{SECTION} blockquote{{white-space:nowrap!important;overflow-wrap:normal!important}}",
    "small_target": f"{SECTION} a,{SECTION} summary{{min-height:0!important;padding:0!important}}",
    "obscured_focus": "body::after{content:'';position:fixed;inset:0;z-index:99999;background:#fff}",
    "no_visible_focus": f"{SECTION} :focus-visible{{outline:0!important;box-shadow:none!important}}",
}

LAYOUT = """([selector, before]) => {
  const found = new Set();
  const section = document.querySelector(selector);
  const width = document.documentElement.clientWidth;
  // `before` is how wide the same page scrolls without the section. Only
  // width the section adds is its fault; the page's own is reported apart.
  const allowed = Math.max(width, before);
  if (document.documentElement.scrollWidth > allowed + 1) found.add('horizontal_overflow');
  for (let node = section.parentElement; node; node = node.parentElement) {
    if (node.scrollWidth > Math.max(node.clientWidth, allowed) + 1) found.add('horizontal_overflow');
  }
  for (const node of [section, ...section.querySelectorAll('*')]) {
    const box = node.getBoundingClientRect();
    if (!box.width || node.tagName === 'STYLE') continue;
    if (box.left < -1 || box.right > width + 1 || (node.clientWidth && node.scrollWidth > node.clientWidth + 1)) found.add('horizontal_overflow');
    const hides = getComputedStyle(node).overflowY !== 'visible' || getComputedStyle(node).overflowX !== 'visible';
    if (hides && (node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1)) found.add('clipped_excerpt');
  }
  for (const node of section.querySelectorAll('a,button,summary')) {
    const box = node.getBoundingClientRect();
    if (box.width && (box.width < 44 || box.height < 44)) found.add('small_target');
  }
  return [...found];
}"""

# Which elements are too wide, for the message of a failed check. Fonts differ by host.
WHERE = """selector => {
  const width = document.documentElement.clientWidth;
  const name = n => n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') + (n.dataset.i18n ? '[' + n.dataset.i18n + ']' : '');
  const section = document.querySelector(selector);
  const found = [];
  for (let node = section.parentElement; node; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth + 1) found.push(['around', name(node), node.scrollWidth, node.clientWidth]);
  }
  for (const node of document.querySelectorAll('body *')) {
    const box = node.getBoundingClientRect();
    if (box.width && (box.left < -1 || box.right > width + 1)) found.push([section.contains(node) ? 'inside' : 'outside', name(node), Math.round(box.left), Math.round(box.right)]);
  }
  return found.slice(0, 12);
}"""

FOCUSED = """() => {
  const node = document.activeElement;
  const box = node.getBoundingClientRect();
  const top = document.elementFromPoint(box.left + Math.min(box.width / 2, 20), box.top + box.height / 2);
  const style = getComputedStyle(node);
  const found = [];
  if (box.top < 0 || box.bottom > innerHeight || !top || !node.contains(top)) found.push('obscured_focus');
  if (style.outlineStyle === 'none' || parseFloat(style.outlineWidth) < 2) found.push('no_visible_focus');
  return { inside: Boolean(node.closest('[data-relations-inspection]')), key: node.dataset.i18n || node.tagName, found };
}"""


POSITION = "() => [scrollY, document.querySelector('.list').scrollTop]"


@functools.lru_cache(maxsize=None)
def document(query: str) -> bytes:
    result = subprocess.run(["node", str(RENDER), query], cwd=ROOT, check=True, capture_output=True)
    return json.loads(result.stdout)[query].encode()


class Handler(SimpleHTTPRequestHandler):
    failing: set[str] = set()

    def log_message(self, _format: str, *_args: object) -> None:
        pass

    def reply(self, status: int, kind: str, body: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        self.reply(204, "text/plain", b"")

    def do_GET(self) -> None:
        url = urlsplit(self.path)
        query = {key: values[0] for key, values in parse_qs(url.query).items() if key != "lang"}
        if url.path == "/app/main.mjs" or url.path.startswith("/wincitywork/assets/application-runtime/"):
            # The compiled runtime repaints Browse from live data. This journey
            # inspects the rendered document, so the runtime answers empty.
            self.reply(200, "text/javascript", b"")
        elif url.path != ROUTE:
            super().do_GET()
        elif query.get("cx_from") in self.failing:
            self.reply(503, "text/html", b"<!doctype html><title>Unavailable</title><p>Unavailable</p>")
        else:
            self.reply(200, "text/html; charset=utf-8", document(urlencode(query)))


@contextmanager
def static_server():
    server = ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Handler, directory=str(ROOT / "site")))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        thread.join(timeout=5)
        server.server_close()


@contextmanager
def browsing(browser, base: str, viewport: str, **options):
    context = browser.new_context(base_url=base, **VIEWPORTS[viewport], **options)
    context.route("https://*/**", lambda route: route.abort())
    page = context.new_page()
    errors: list[str] = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    try:
        yield page
        assert not errors, errors
    finally:
        context.close()


def address(record: str, **more: str) -> str:
    return f"{ROUTE}?{urlencode({'q': 'garden', 'cx_from': record, 'cx_return': SCOPE, **more})}#research-connections"


def open_all(page) -> None:
    for summary in page.locator(f"{SECTION} summary").all():
        summary.click()


def tab_through(page) -> list[dict]:
    """Tab through the section from its first control. Returns every stop."""
    page.locator(f"{SECTION} :is(a,summary)").first.focus()
    page.keyboard.press("Shift+Tab")
    stops = []
    for _ in range(40):
        page.keyboard.press("Tab")
        stop = page.evaluate(FOCUSED)
        if not stop["inside"]:
            break
        stops.append(stop)
    return stops


def layout_faults(page, *, focus: bool = True, before: int = 0) -> set[str]:
    found = set(page.evaluate(LAYOUT, [SECTION, before]))
    return found | {fault for stop in tab_through(page) for fault in stop["found"]} if focus else found


def shot(page, name: str) -> None:
    if SHOTS:
        Path(SHOTS).mkdir(parents=True, exist_ok=True)
        page.locator(f"{SECTION} details").first.evaluate("node => node.closest('article').scrollIntoView()")
        page.screenshot(path=str(Path(SHOTS) / f"{name}.png"))
        # The list scrolls in its own box. Let it grow, so one picture holds the section.
        page.evaluate("() => { document.querySelector('.list').style.maxHeight = 'none' }")
        page.locator(SECTION).screenshot(path=str(Path(SHOTS) / f"{name}-section.png"))
        page.evaluate("() => { document.querySelector('.list').style.maxHeight = '' }")


def check_broken_variants(browser, base: str) -> dict:
    """Every seeded fault is found, and removing it leaves none.

    An address that differs only by its fragment does not reload, so a blank
    page goes between two visits to the same record.
    """
    results = {}
    with browsing(browser, base, "narrow") as page:
        for fault, style in BROKEN.items():
            page.goto("about:blank")
            page.goto(address(RECORDS["partial"]))
            open_all(page)
            page.add_style_tag(content=style)
            results[fault] = sorted(layout_faults(page))
            assert fault in results[fault], {"seeded": fault, "found": results[fault]}
            if fault == "clipped_excerpt":
                shot(page, "broken-clipped-390")
        page.goto("about:blank")
        page.goto(address(RECORDS["partial"]))
        open_all(page)
        clean = layout_faults(page)
        assert clean == set(), {"unbroken_page_faults": sorted(clean), "where": page.evaluate(WHERE, SECTION)}
    return results


def check_translations(browser, base: str) -> tuple[int, list[str]]:
    """Each language, record and width: nothing clipped, wide, small or hidden, and nothing left in English."""
    pages = 0
    wide_before: set[str] = set()
    for viewport in VIEWPORTS:
        with browsing(browser, base, viewport) as page:
            for language in LANGUAGES:
                for name, record in RECORDS.items():
                    # The page without the section, in this language and with this host's fonts.
                    page.goto(address(record, lang=language, payload="unverified"))
                    page.evaluate("() => applyStrings()")
                    before = page.evaluate("() => document.documentElement.scrollWidth")
                    if before > page.viewport_size["width"] + 1:
                        wide_before.add(f"{language} {viewport}")
                    page.goto(address(record, lang=language))
                    page.evaluate("() => applyStrings()")
                    open_all(page)
                    faults = layout_faults(page, focus=language in ("en", "ar"), before=before)
                    assert not faults, {"language": language, "record": name, "viewport": viewport, "faults": faults,
                                        "where": page.evaluate(WHERE, SECTION)}
                    left = page.evaluate(
                        "s => [...document.querySelectorAll(`${s} [data-i18n]`)]"
                        ".filter(n => n.textContent !== STRINGS[LANG][n.dataset.i18n]).map(n => n.dataset.i18n)", SECTION)
                    assert not left, {"language": language, "untranslated": left}
                    if name == "partial" and language in ("en", "ar", "es"):
                        shot(page, f"after-{viewport}-{language}")
                    if name != "partial" and language == "en":
                        shot(page, f"after-{viewport}-{name}")
                    pages += 1
    return pages, sorted(wide_before)


def activate(page, locator, how: str) -> None:
    if how == "keyboard":
        locator.focus()
        page.keyboard.press("Enter")
    elif how == "touch":
        locator.tap()
    else:
        locator.click()


def journey(browser, base: str, viewport: str, how: str, *, script: bool) -> None:
    """Scoped list, inspect, dismiss, open the other end of a bundle, Back, resume, return to the scope."""
    with browsing(browser, base, viewport, java_script_enabled=script) as page:
        page.goto(SCOPE)
        tools = page.locator("#browse-relation-tools")
        activate(page, tools.locator("summary"), how)
        activate(page, tools.get_by_role("link", name="Garden repairs"), how)
        page.wait_for_url("**cx_from=purchase%3Aawd1**")
        award = page.locator('[data-origin="purchase:awd1"]')
        assert award.locator('[data-relation-kind="documented_bundle"][data-relation-side="in"]').count() == 2

        card = award.locator('[data-relation="ev4"]')
        excerpt = card.locator('[data-relation-end="out"] blockquote')
        assert not excerpt.is_visible()
        activate(page, card.locator("summary"), how)
        assert excerpt.inner_text() == "P-8 Repair of garden paths"
        activate(page, card.locator("summary"), how)
        assert not excerpt.is_visible(), "dismiss closes the comparison"
        activate(page, card.locator("summary"), how)

        link = card.locator("[data-relation-open]")
        link.scroll_into_view_if_needed()
        before = page.evaluate(POSITION)
        assert before[1] > 0, "the list itself is scrolled here"
        activate(page, link, how)
        page.wait_for_url("**cx_from=purchase%3Asol2**")
        solicitation = page.locator('[data-origin="purchase:sol2"]')
        assert solicitation.locator('[data-relation="ev4"][data-relation-side="out"]').count() == 1
        assert solicitation.locator("[data-relation]").count() == 1

        page.go_back()
        page.wait_for_url("**cx_from=purchase%3Aawd1**")
        award.wait_for()
        if script:
            page.wait_for_function("() => document.querySelector('[data-relation=ev4] details').open")
            after = page.evaluate(POSITION)
            assert all(abs(a - b) <= 60 for a, b in zip(before, after)), {"before": before, "after": after}
        page.go_forward()
        page.wait_for_url("**cx_from=purchase%3Asol2**")
        activate(page, solicitation.locator("[data-relation-return]"), how)
        page.wait_for_url(f"**{SCOPE}")
        assert page.locator(SECTION).count() == 0
        assert page.locator(".browse-static-summary").get_attribute("data-scope-count") == "3"


def check_failure(browser, base: str) -> None:
    """A record that does not answer leaves the page, its source link and a retry."""
    try:
        with browsing(browser, base, "narrow") as page:
            page.goto(address(RECORDS["bundle"]))
            card = page.locator('[data-relation="ev3"]')
            card.locator("summary").click()
            Handler.failing = {"purchase:sol1"}
            card.locator("[data-relation-open]").click()
            retry = card.get_by_role("button", name="Try again")
            retry.wait_for()
            assert "cx_from=purchase%3Aawd1" in page.url
            assert card.locator("details").get_attribute("open") is not None, "nothing collapses"
            source = card.locator("[data-relation-status] [data-relation-source]")
            assert source.is_visible() and source.get_attribute("href") == "https://records.example.org/sol1"
            assert layout_faults(page) == set()
            shot(page, "failed-390")
            retry.click()
            page.wait_for_timeout(200)
            assert retry.count() == 1 and "awd1" in page.url
            Handler.failing = set()
            retry.click()
            page.wait_for_url("**cx_from=purchase%3Asol1**")
    finally:
        Handler.failing = set()


def check_content(browser, base: str) -> None:
    with browsing(browser, base, "desktop") as page:
        page.goto(address(RECORDS["partial"]))
        part = page.locator('[data-relation="ev1"]').inner_text()
        for words in ("Answer printed against part of this request", "Took effect", "2026-05-12", "Known since", "2026-06-30",
                      "The lighting part has no answer.", "This is one part of what the sources say."):
            assert words in part, words
        assert "one part of what" not in page.locator('[data-relation="ev2"]').inner_text(), "complete coverage has no partial note"
        assert "onflict" not in page.locator(SECTION).inner_text()
        page.goto(address(RECORDS["clause"]))
        open_all(page)
        ends = page.locator('[data-relation="ev5"] figure')
        assert [text.split(" ·")[0] for text in ends.locator("figcaption").all_inner_texts()] == ["Earlier words", "Replacing words"]
        assert ends.locator("blockquote").all_inner_texts() == ["4. Bids are due in thirty days.", "Section 4 is replaced: bids are due in sixty days."]
        left, right = (ends.nth(index).bounding_box() for index in (0, 1))
        assert left["y"] == right["y"] and left["x"] < right["x"], "side by side on a wide screen"
        page.set_viewport_size({"width": 390, "height": 844})
        first, second = (ends.nth(index).bounding_box() for index in (0, 1))
        assert first["x"] == second["x"] and first["y"] < second["y"], "stacked at 390 px"
        for record in ("notice:plain1", RECORDS["partial"]):
            page.goto(address(record, payload="unverified"))
            assert page.locator(f"{SECTION}, #browse-relation-tools, #research-connections").count() == 0


def main() -> int:
    with static_server() as base, launched_chromium() as browser:
        check_content(browser, base)
        seeded = check_broken_variants(browser, base)
        pages, wide_before = check_translations(browser, base)
        journeys = [("narrow", "touch", True), ("desktop", "keyboard", True), ("desktop", "pointer", True),
                    ("narrow", "touch", False), ("desktop", "keyboard", False)]
        for viewport, how, script in journeys:
            journey(browser, base, viewport, how, script=script)
        check_failure(browser, base)
        if SHOTS:
            for viewport in VIEWPORTS:
                with browsing(browser, base, viewport) as page:
                    page.goto(address(RECORDS["partial"], payload="unverified"))
                    page.screenshot(path=str(Path(SHOTS) / f"before-{viewport}.png"), full_page=True)
    print(json.dumps({"ok": True, "seeded_faults_found": seeded, "pages_without_faults": pages, "journeys": len(journeys),
                      "pages_wide_without_the_section": wide_before}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
