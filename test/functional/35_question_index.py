"""The question page is a short index that opens in place, measured on a phone.

Runs /leads/questions/ in a real browser at 375 by 812 px and holds the page to
its acceptance figures: how tall it is as loaded, where the first question
starts, how tall and wordy a closed and an opened row may be, the size of every
control, the record chips, links to a question id under a record filter, the
page without scripts, print, and every figure against the published lead file.

Prints one line per check and the measured numbers as one JSON line.

It then runs the same checks on a fixture page: the published questions with a
made-up third record laid over three of them (test/fixtures/question-third-record).
There each three-record row must show its third finding while closed, one must
start within 900 px, and the two groups must follow the record chips. The
published page itself must carry no group.
"""

from __future__ import annotations

import functools
import http.server
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys
import tempfile
import threading

from cityscroll_browser import sync_playwright

ROOT = Path(__file__).parents[2]
BASE = os.environ.get("CROL_BASE", "")
SHOTS = os.environ.get("CROL_SHOTS", "")
PAGE = "leads/questions/"
PHONE = {"width": 375, "height": 812}

MAX_PAGE_HEIGHT = 4800
MAX_FIRST_QUESTION_TOP = 620
MAX_CLOSED_ROW_HEIGHT = 160
# 130 px on the hosted Linux runner's fonts, 109 px on macOS; the ceiling covers the wider face.
MAX_CLOSED_ROW_MEDIAN = 136
MAX_CLOSED_ROW_WORDS = 32
MAX_OPEN_ROW_HEIGHT = 900
MAX_OPEN_ROW_MEDIAN = 640
MIN_CONTROL = 44
EXPECTED_QUESTIONS = 18
MAX_THREE_RECORD_ROW_TOP = 900
FIXTURE_THREE_RECORD_ROWS = 3
FIXTURE_TOOL = "tools/replay_question_third_record.mjs"

ROWS = "[data-question-row]"
THREE_RECORD_ROWS = "[data-question-group='3'] > [data-question-row]"
CONTROLS = ".question-chip, #question-open-all, #main summary"

RESULTS: list[dict] = []
PASS_LABEL = ""


def check(name: str, passed: bool, got, limit) -> None:
    name = PASS_LABEL + name
    RESULTS.append({"check": name, "pass": bool(passed), "got": got, "limit": limit})
    print(("PASS" if passed else "FAIL"), name, "| got", got, "| limit", limit)


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_args) -> None:  # noqa: D401 - silence request lines
        return


class OverlayHandler(QuietHandler):
    """Serves a file from the overlay directory when it is there, and the site otherwise."""

    overlay = ""

    def translate_path(self, path: str) -> str:
        site_path = super().translate_path(path)
        relative = os.path.relpath(site_path, str(ROOT / "site"))
        candidate = os.path.join(self.overlay, relative)
        if os.path.isdir(candidate):
            candidate = os.path.join(candidate, "index.html")
            return candidate if os.path.isfile(candidate) else site_path
        return candidate if os.path.isfile(candidate) else site_path


def local_base(overlay: str = "") -> tuple[str, http.server.ThreadingHTTPServer]:
    handler_class = type("FixtureHandler", (OverlayHandler,), {"overlay": overlay}) if overlay else QuietHandler
    handler = functools.partial(handler_class, directory=str(ROOT / "site"))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{server.server_address[1]}/", server


def open_page(browser, base: str, suffix: str = "", width: int = PHONE["width"], height: int = PHONE["height"], **context_options):
    context = browser.new_context(viewport={"width": width, "height": height}, **context_options)
    page = context.new_page()
    page.goto(base + PAGE + suffix, wait_until="load")
    return page


def median(values: list[int]) -> float:
    return statistics.median(values) if values else 0


def page_figures(page) -> list[dict]:
    return page.evaluate(
        """() => {
          const out = [];
          const text = (node) => node.textContent.trim();
          for (const row of document.querySelectorAll('[data-question-row]')) {
            const id = row.id;
            for (const line of row.querySelectorAll('[data-lead-ref]')) {
              const lead = line.getAttribute('data-lead-ref');
              const count = line.querySelector('[data-lead-count]');
              const outOf = line.querySelector('[data-lead-out-of]');
              out.push({ id, lead, figure: 'count', value: Number(count.getAttribute('data-lead-count')), text: text(count) });
              out.push({ id, lead, figure: 'out_of', value: Number(outOf.getAttribute('data-lead-out-of')), text: text(outOf) });
              for (const figure of line.querySelectorAll('[data-read-figure]')) {
                out.push({ id, lead, figure: figure.getAttribute('data-read-figure'), named: true, value: Number(figure.getAttribute('data-read-value')), text: text(figure) });
              }
            }
            const third = row.querySelector('[data-third-lead]');
            for (const figure of third ? third.querySelectorAll('[data-read-figure]') : []) {
              out.push({ id, lead: third.getAttribute('data-third-lead'), figure: figure.getAttribute('data-read-figure'), named: true, value: Number(figure.getAttribute('data-read-value')), text: text(figure) });
            }
            const headline = row.querySelector('[data-headline-lead]');
            if (headline) {
              out.push({ id, lead: headline.getAttribute('data-headline-lead'), figure: 'headline', count: Number(headline.getAttribute('data-headline-count')), out_of: Number(headline.getAttribute('data-headline-out-of')), text: text(headline) });
            }
          }
          return out;
        }"""
    )


def figure_differences(figures: list[dict], leads: dict) -> list[dict]:
    wrong = []
    for item in figures:
        lead = leads.get(item["lead"])
        if lead is None:
            wrong.append(item)
            continue
        if item["figure"] == "headline":
            unit = lead["figures"]["out_of"].get("unit") or lead["figures"]["count"].get("unit")
            expected = f"{lead['count']:,} of {lead['out_of']:,} {unit}"
            same = item["count"] == lead["count"] and item["out_of"] == lead["out_of"] and item["text"] == expected and lead["count"] != lead["out_of"]
        elif item.get("named"):
            published = lead["figures"].get(item["figure"], {}).get("value")
            same = published is not None and item["value"] == published and item["text"].replace(",", "").lstrip("$") == str(published)
        else:
            published = lead.get(item["figure"])
            same = item["value"] == published and item["text"] == f"{published:,}"
        if not same:
            wrong.append(item)
    return wrong


def run(browser, base: str, three_record_rows: int = 0) -> dict:
    page = open_page(browser, base)
    page.wait_for_selector("#question-open-all")
    evaluate = page.evaluate

    groups = evaluate(
        "[document.querySelectorAll('[data-question-group]').length, document.querySelectorAll('[data-question-group-head]').length,"
        f" document.querySelectorAll(\"{THREE_RECORD_ROWS}\").length, document.querySelectorAll('.question-row-third').length,"
        " /records read together/.test(document.getElementById('main').innerText)]"
    )
    if three_record_rows:
        expected = [2, 2, three_record_rows, three_record_rows, True]
        check("two groups, three records above two, with one extra line on each three-record row", groups == expected, groups, expected)
        headings = evaluate("[...document.querySelectorAll('[data-question-group-head]')].map((node) => node.innerText.replace(/\\s+/g, ' ').trim())")
        wanted = [f"Three records read together {three_record_rows}", f"Two records read together {EXPECTED_QUESTIONS - three_record_rows}"]
        check("group headings and their counts", headings == wanted, headings, wanted)
    else:
        check("no group heading and no third record while no question names one", groups == [0, 0, 0, 0, False], groups, [0, 0, 0, 0, False])

    rows = evaluate(f"document.querySelectorAll('{ROWS}').length")
    check("questions listed", rows == EXPECTED_QUESTIONS, rows, EXPECTED_QUESTIONS)

    height = evaluate("document.documentElement.scrollHeight")
    check("page height as loaded, first question open", height <= MAX_PAGE_HEIGHT, height, MAX_PAGE_HEIGHT)

    first_open = evaluate(f"[...document.querySelectorAll('{ROWS}')].map((row) => row.querySelector('details').open)")
    check("only the first row is open when the page loads", first_open == [True] + [False] * (rows - 1), sum(first_open), 1)

    first_top = evaluate(f"Math.round(document.querySelector('{ROWS}').getBoundingClientRect().top + scrollY)")
    check("first question starts within", first_top <= MAX_FIRST_QUESTION_TOP, first_top, MAX_FIRST_QUESTION_TOP)

    stuck = evaluate(
        "[...document.querySelectorAll('.questions-doc, .questions-doc *')]"
        ".filter((node) => ['sticky', 'fixed'].includes(getComputedStyle(node).position))"
        ".map((node) => node.tagName.toLowerCase() + '.' + node.className)"
    )
    check("sticky or fixed elements added by this page", not stuck, stuck, [])

    above = evaluate(
        """(() => {
          const list = document.getElementById('questions').getBoundingClientRect().top;
          const before = (selector) => [...document.querySelectorAll(selector)].every((node) => node.getBoundingClientRect().bottom <= list);
          return [before('.questions-care'), before('[data-lead-questions-all-link]'), before('.questions-care a[href*="about.html#contact"]')];
        })()"""
    )
    check("caution sentence, correction link and 'All on one page' sit above the list", all(above), above, [True, True, True])

    evaluate(f"document.querySelectorAll('{ROWS} > details').forEach((item) => {{ item.open = false; }})")
    closed = evaluate(
        f"[...document.querySelectorAll('{ROWS}')].map((row) => [Math.round(row.getBoundingClientRect().height), row.querySelector('.question-row-head').innerText.trim().split(/\\s+/).length])"
    )
    # A three-record row carries one more line, so the ceilings are held on the two-record rows.
    is_three = evaluate(f"[...document.querySelectorAll('{ROWS}')].map((row) => Boolean(row.querySelector('.question-row-third')))")
    three = evaluate(
        f"""[...document.querySelectorAll("{THREE_RECORD_ROWS}")].map((row) => {{
          const line = row.querySelector('.question-row-head .question-row-third');
          const box = line ? line.getBoundingClientRect() : null;
          return [Math.round(row.getBoundingClientRect().top + scrollY), Boolean(box && box.height > 0 && /^\\+ .+: .+/.test(line.innerText.trim())), Math.round(row.getBoundingClientRect().height)];
        }})"""
    )
    if three_record_rows:
        check("every three-record row shows its third finding while closed", len(three) == three_record_rows and all(item[1] for item in three), sum(item[1] for item in three), three_record_rows)
        check("a three-record row starts within", min(item[0] for item in three) <= MAX_THREE_RECORD_ROW_TOP, min(item[0] for item in three), MAX_THREE_RECORD_ROW_TOP)
    closed = [item for item, third in zip(closed, is_three) if not third]
    closed_heights = [item[0] for item in closed]
    check("closed row height, tallest", max(closed_heights) <= MAX_CLOSED_ROW_HEIGHT, max(closed_heights), MAX_CLOSED_ROW_HEIGHT)
    check("closed row height, median", median(closed_heights) <= MAX_CLOSED_ROW_MEDIAN, median(closed_heights), MAX_CLOSED_ROW_MEDIAN)
    closed_words = max(item[1] for item in closed)
    check("closed row words, most", closed_words <= MAX_CLOSED_ROW_WORDS, closed_words, MAX_CLOSED_ROW_WORDS)

    opened = evaluate(
        f"[...document.querySelectorAll('{ROWS}')].map((row) => {{ const item = row.querySelector('details'); item.open = true; const height = Math.round(row.getBoundingClientRect().height); item.open = false; return height; }})"
    )
    check("opened row height, tallest", max(opened) <= MAX_OPEN_ROW_HEIGHT, max(opened), MAX_OPEN_ROW_HEIGHT)
    check("opened row height, median", median(opened) <= MAX_OPEN_ROW_MEDIAN, median(opened), MAX_OPEN_ROW_MEDIAN)

    controls = evaluate(
        f"[...document.querySelectorAll('{CONTROLS}')].map((node) => {{ const box = node.getBoundingClientRect(); return [Math.round(box.width), Math.round(box.height)]; }})"
    )
    small = [box for box in controls if box[0] < MIN_CONTROL or box[1] < MIN_CONTROL]
    check(f"controls under {MIN_CONTROL} by {MIN_CONTROL} px, of {len(controls)}", not small, small, [])

    chips = evaluate(
        f"""[...document.querySelectorAll('.question-chip')].map((chip) => {{
          const kind = chip.getAttribute('data-kind');
          const reads = [...document.querySelectorAll('{ROWS}')].filter((row) => row.getAttribute('data-kinds').split('|').includes(kind)).length;
          return [kind, Number(chip.querySelector('span').textContent), reads];
        }})"""
    )
    kinds_read = evaluate(f"[...new Set([...document.querySelectorAll('{ROWS}')].flatMap((row) => row.getAttribute('data-kinds').split('|')))].length")
    check("one chip for each record kind a question reads", len(chips) == kinds_read and len(chips) > 0, len(chips), kinds_read)
    dead = [chip for chip in chips if chip[2] == 0 or chip[1] != chip[2]]
    check("chips that lead to an empty list or state the wrong count", not dead, dead, [])

    brace = evaluate("/[{}]/.test(document.body.innerText)")
    check("brace in visible text", not brace, brace, False)

    # One chip at a time, kept in the address, and the status line matches the rows shown.
    mismatched = []
    for index, (kind, _count, reads) in enumerate(chips):
        page.locator(".question-chip").nth(index).click()
        shown = page.locator(f"{ROWS}:visible").count()
        status = page.inner_text("#question-status")
        pressed = page.locator(".question-chip[aria-pressed='true']").count()
        records = evaluate("new URLSearchParams(location.search).get('records')")
        # A group left empty by the choice is hidden with its heading; a group with rows keeps it.
        empty_groups = evaluate(
            """[...document.querySelectorAll('[data-question-group]')].filter((list) => {
              const any = [...list.children].some((row) => !row.hidden);
              const head = document.querySelector('[data-question-group-head="' + list.getAttribute('data-question-group') + '"]');
              return list.hidden === any || head.hidden === any;
            }).length"""
        )
        if not (shown == reads and status == f"{shown} {'question reads' if shown == 1 else 'questions read'} {kind}" and pressed == 1 and records == kind and empty_groups == 0):
            mismatched.append([kind, shown, status, pressed, records, empty_groups])
    check("status line matches the rows shown for every chip, one chip at a time, kept in the address", not mismatched, mismatched, [])
    page.locator(".question-chip[aria-pressed='true']").click()
    cleared = [page.locator(f"{ROWS}:visible").count(), page.inner_text("#question-status"), evaluate("location.search")]
    check("pressing the chosen chip again shows every question", cleared == [rows, "", ""], cleared, [rows, "", ""])

    # 'Open all' follows the rows.
    button = page.locator("#question-open-all")
    labels = [button.inner_text()]
    button.click()
    labels += [button.inner_text(), page.locator(f"{ROWS} > details[open]").count()]
    # The label follows a row's toggle event, which the browser sends after the click.
    page.locator(f"{ROWS} summary").first.click()
    try:
        page.wait_for_function("document.getElementById('question-open-all').textContent === 'Open all'", timeout=5_000)
    except Exception:  # noqa: BLE001 - the label below reports the failure
        pass
    labels.append(button.inner_text())
    button.click()
    button.click()
    labels += [button.inner_text(), page.locator(f"{ROWS} > details[open]").count()]
    check("'Open all' opens every row and its label follows the rows", labels == ["Open all", "Close all", rows, "Open all", "Open all", 0], labels, ["Open all", "Close all", rows, "Open all", "Open all", 0])

    figures = page_figures(page)
    leads = json.loads(page.request.get(base + "data/leads.json").text())["leads"]
    wrong = figure_differences(figures, leads)
    check(f"figures that differ from the lead file, of {len(figures)}", not wrong and len(figures) >= 100, wrong[:5], [])
    full = [item for item in figures if item["figure"] == "headline" and item["count"] == item["out_of"]]
    check("headlines whose count equals what it is out of", not full, full, [])
    page.context.close()

    # Every link to a question id shows that question, whatever filter the address carries.
    ids = [item["id"] for item in figures if item["figure"] == "count"]
    ids = list(dict.fromkeys(ids))
    hidden = []
    for question in ids:
        linked = open_page(browser, base, "?records=Lobbying#" + question)
        linked.wait_for_selector("#question-open-all")
        state = linked.evaluate(
            """(id) => {
              const row = document.getElementById(id);
              const title = row.querySelector('.question-row-title').getBoundingClientRect();
              const line = parseFloat(getComputedStyle(row.querySelector('.question-row-title')).lineHeight);
              return [!row.hidden, row.querySelector('details').open, title.top >= 0 && title.top + line <= innerHeight];
            }""",
            question,
        )
        if not all(state):
            hidden.append([question, state])
        linked.context.close()
    check(f"links to a question id that do not show it with ?records=Lobbying, of {len(ids)}", not hidden and len(ids) == rows, hidden, [])

    filtered = open_page(browser, base, "?records=Lobbying")
    filtered.wait_for_selector("#question-open-all")
    kept = [filtered.locator(f"{ROWS}:visible").count(), filtered.locator(".question-chip[aria-pressed='true']").get_attribute("data-kind")]
    lobbying = next((chip[2] for chip in chips if chip[0] == "Lobbying"), None)
    check("?records=Lobbying in the address shows the Lobbying questions", kept == [lobbying, "Lobbying"], kept, [lobbying, "Lobbying"])
    shots = bool(SHOTS)
    prefix = f"{SHOTS}/question-index{'-three-record' if three_record_rows else ''}"
    if shots:
        filtered.screenshot(path=f"{prefix}-phone-filter.png")
    filtered.context.close()

    narrow = open_page(browser, base, "", 320, 568)
    narrow.wait_for_selector("#question-open-all")
    narrow.evaluate("document.querySelectorAll('#main details').forEach((item) => { item.open = true; })")
    width = narrow.evaluate("document.documentElement.scrollWidth")
    check("no sideways scroll at 320 px, every row open", width <= 320, width, 320)
    narrow.context.close()

    plain = open_page(browser, base, java_script_enabled=False)
    shown = [plain.locator(".question-chip:visible").count(), plain.locator("#question-open-all:visible").count(), plain.locator("#question-pick:visible").count(), plain.locator(f"{ROWS}:visible").count()]
    plain.locator(f"{ROWS} summary").nth(1).click()
    shown.append(plain.locator(f"{ROWS} > details[open]").count())
    check("without scripts: no chip, no 'Open all', every row listed, a row opens", shown == [0, 0, 0, rows, 2], shown, [0, 0, 0, rows, 2])
    plain.context.close()

    printed = open_page(browser, base)
    printed.wait_for_selector("#question-open-all")
    printed.emulate_media(media="print")
    printed.evaluate("dispatchEvent(new Event('beforeprint'))")
    all_open = printed.evaluate("[...document.querySelectorAll('#main details')].every((item) => item.open)")
    controls_shown = printed.locator(".question-chip:visible, #question-open-all:visible").count()
    check("print media opens every row and hides the controls", all_open and controls_shown == 0, [all_open, controls_shown], [True, 0])
    printed.context.close()

    if shots:
        shot = open_page(browser, base)
        shot.wait_for_selector("#question-open-all")
        shot.screenshot(path=f"{prefix}-phone-first-screen.png")
        shot.screenshot(path=f"{prefix}-phone-full.png", full_page=True)
        shot.context.close()
        desktop = open_page(browser, base, "", 1100, 900)
        desktop.wait_for_selector("#question-open-all")
        desktop.screenshot(path=f"{prefix}-desktop.png")
        desktop.context.close()

    return {
        "viewport": PHONE,
        "questions": rows,
        "page_height_px": height,
        "first_question_top_px": first_top,
        "closed_row_height_px": {"tallest": max(closed_heights), "median": median(closed_heights)},
        "three_record_rows": [{"top_px": item[0], "closed_height_px": item[2]} for item in three],
        "closed_row_words_most": closed_words,
        "opened_row_height_px": {"tallest": max(opened), "median": median(opened)},
        "controls_measured": len(controls),
        "chips": {chip[0]: chip[1] for chip in chips},
        "figures_compared": len(figures),
        "scroll_width_at_320_px": width,
    }


def main() -> int:
    global PASS_LABEL
    base = BASE
    server = None
    if not base:
        base, server = local_base()
    if not base.endswith("/"):
        base += "/"
    fixture_server = None
    try:
        with sync_playwright() as playwright, tempfile.TemporaryDirectory() as overlay:
            browser = playwright.chromium.launch(headless=True)
            measured = run(browser, base)
            # The same checks with three made-up third records laid over the published questions.
            subprocess.run(["node", str(ROOT / FIXTURE_TOOL), "--render-fixture", overlay], check=True, stdout=subprocess.DEVNULL)
            fixture_base, fixture_server = local_base(overlay)
            PASS_LABEL = "with three three-record rows: "
            measured = {"published": measured, "with_three_record_fixture": run(browser, fixture_base, FIXTURE_THREE_RECORD_ROWS)}
            browser.close()
    finally:
        for running in (server, fixture_server):
            if running is not None:
                running.shutdown()
    failed = [item for item in RESULTS if not item["pass"]]
    print("MEASURED", json.dumps(measured, sort_keys=True))
    print(f"passed {len(RESULTS) - len(failed)} of {len(RESULTS)}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
