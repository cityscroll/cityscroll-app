"""End-to-end proof of the dedicated Exams document and controller."""

from __future__ import annotations

import json
import os
import pathlib
import sys

from playwright.sync_api import expect

ROOT = pathlib.Path(__file__).parents[2]
sys.path.insert(0, str(pathlib.Path(__file__).parent / "assets"))
from ci_waits import wait_for_function, wait_for_locator  # noqa: E402
from fixture_clock import pin_fixture_clock  # noqa: E402
from i18n_fixtures import install_routes  # noqa: E402

BASE = os.environ.get("CROL_BASE", "")
STAFFING_EXAMS_SNAPSHOT = ROOT / "site" / "data" / "staffing_exams.json"


def exams_fixture_day() -> str:
    """The day the committed Exams snapshot keeps an upcoming card on page one.

    open_window_as_of/generated_at are always the refresh's own build day, so on
    a day the refresh opens a dense batch of exams they are the day most likely
    to fill the first actionable page with open cards alone (see
    test/exams_career_today.test.mjs, which locks this same preference order).
    data_current_as_of/list_current_as_of are the slower DCAS Open Data
    vintages and do not move with every refresh, so they anchor the pin here
    instead of the generic money-route day fixture_clock.py otherwise falls
    back to.
    """
    payload = json.loads(STAFFING_EXAMS_SNAPSHOT.read_text(encoding="utf-8"))
    for key in ("data_current_as_of", "list_current_as_of", "open_window_as_of", "generated_at"):
        value = str(payload.get(key) or "")[:10]
        if len(value) == 10 and value[4] == "-" and value[7] == "-":
            return value
    raise AssertionError(
        f"{STAFFING_EXAMS_SNAPSHOT} declares no vintage; the Exams fixture day cannot be derived"
    )


def wait_for_guide(page):
    # The result list is incrementally painted after the guide's data load. A
    # card is not a reliable readiness signal: a valid filter can settle on
    # the empty state, and waiting on a child card masks that distinction as a
    # 45-second timeout. Wait for the result region's semantic settled state;
    # callers that require records retain their explicit card assertions.
    wait_for_function(
        page,
        """() => {
            const guide = document.querySelector('#career-guide');
            const results = document.querySelector('#career-results');
            return Boolean(
                guide && !guide.hidden && results
                && results.querySelector('.career-card, .career-empty')
            );
        }""",
        timeout=45_000,
        label="Exams guide results",
    )


def assert_active_civic_object(page, href, pane=None):
    active = page.locator(".browse-child-tabs .tabbtn.active")
    assert active.count() == 1
    assert active.get_attribute("href") == href
    if pane:
        assert active.get_attribute("aria-controls") == pane
        assert page.locator(f"#{pane}").get_attribute("aria-labelledby") == active.get_attribute("id")
    else:
        assert active.get_attribute("aria-controls") is None


def assert_shared_exam_card_grammar(page):
    cards = page.locator("#career-results .career-card")
    assert cards.count() >= 3

    # Exams keeps the shared card grammar while owning its controller. Each
    # visible card opens and copies one canonical
    # CityScroll exam record and marks its official source as off-site.
    for index in range(3):
        card = cards.nth(index)
        title = card.locator("a.ui-object-card-title")
        copy = card.locator("button.ui-object-card-copy")
        source = card.locator("a.career-official-handoff")
        expect(title).to_be_visible()
        expect(copy).to_be_visible()
        expect(source).to_be_visible()
        assert title.get_attribute("data-affordance-role") == "navigate"
        assert title.locator(".ui-navigate-scent").inner_text() == "→"
        assert "◆" not in title.inner_text()
        assert title.get_attribute("href").startswith("/exams/")
        assert copy.inner_text().strip() == "Copy link"
        expected_copy = page.evaluate(
            "href => new URL(href, location.origin).href",
            title.get_attribute("href"),
        )
        assert copy.get_attribute("data-object-card-copy") == expected_copy
        assert "↗" in source.inner_text()
        assert page.evaluate(
            "href => new URL(href, location.origin).origin !== location.origin",
            source.get_attribute("href"),
        )

    # Apply is kinetic only while its filing window is open. The shared action
    # style must also retain WCAG-AA text contrast; this guards the previously
    # reported black-on-blue button regression.
    open_card = page.locator("#career-results .career-card[data-status='open']").first
    expect(open_card).to_be_visible()
    apply = open_card.locator(".ui-object-card-action-rail a.ui-external-action.primary")
    expect(apply).to_be_visible()
    assert "↗" in apply.inner_text()
    contrast = apply.evaluate(
        """element => {
          const parse = value => (value.match(/[\\d.]+/g) || []).slice(0, 3).map(Number);
          const luminance = value => {
            const rgb = parse(value).map(channel => {
              const normalized = channel / 255;
              return normalized <= 0.04045
                ? normalized / 12.92
                : ((normalized + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
          };
          const style = getComputedStyle(element);
          const foreground = luminance(style.color);
          const background = luminance(style.backgroundColor);
          return (Math.max(foreground, background) + 0.05)
            / (Math.min(foreground, background) + 0.05);
        }"""
    )
    assert contrast >= 4.5, f"Apply action contrast must be WCAG AA, got {contrast:.2f}:1"

    upcoming = page.locator("#career-results .career-card[data-status='upcoming']").first
    expect(upcoming).to_be_visible()
    assert upcoming.locator(".ui-object-card-action-rail").count() == 0


def run(page):
    install_routes(page)

    # The Browse civic-object chooser reaches the unified People + organizations
    # document, whose visible rows cover both people and organization types.
    # Site root `/` is the Near You shell; Browse owns these tabs.
    page.goto(f"{BASE}browse/", wait_until="domcontentloaded", timeout=30_000)
    wait_for_locator(
        page.locator(".browse-child-tabs [href='/browse/people/']"),
        timeout=30_000,
        label="Browse People tab",
    )
    page.locator(".browse-child-tabs [href='/browse/people/']").click()
    page.wait_for_url(f"{BASE}browse/people/", timeout=30_000)
    people = page.locator("[data-browse-concept='people']")
    wait_for_locator(people.locator("#people-organizations-list"), timeout=30_000, label="People + organizations list")
    expect(people).to_be_visible()
    expect(people.locator('[data-civic-object-kind="community-board"]').first).to_be_visible()
    assert people.locator("#people-organizations-type option[value='agency']").count() == 1
    expect(page.locator("#career-guide")).to_be_hidden()

    # Staffing owns the appointments document and controller. It shares the
    # People navigation family visually, but never substitutes the directory.
    page.goto(f"{BASE}browse/staffing/", wait_until="domcontentloaded", timeout=30_000)
    wait_for_locator(
        page.locator("#staffing-notice-list .staffing-hire-row[data-kind='hire']").first,
        timeout=45_000,
        label="Staffing appointment rows",
    )
    assert page.locator("body").get_attribute("data-browse-surface") == "staffing"
    assert_active_civic_object(page, "/browse/people/")
    assert page.locator("#tab-staffing.active").count() == 1
    expect(page.locator("#staffing-feed")).to_be_visible()
    expect(page.locator("#people-organizations-list")).to_be_hidden()
    expect(page.locator("#career-guide")).to_be_hidden()
    page.locator("#staffing-query").fill("Engineer")
    page.wait_for_timeout(500)
    staffing_route = page.evaluate(
        "({ pathname: location.pathname, q: new URLSearchParams(location.search).get('q') })"
    )
    assert staffing_route == {"pathname": "/browse/staffing/", "q": "Engineer"}
    page.reload(wait_until="domcontentloaded")
    page.wait_for_function("document.querySelector('#staffing-query')?.value === 'Engineer'")
    assert page.locator("#staffing-query").input_value() == "Engineer"

    # Exams owns its document, pane, and controller. Browse navigation performs
    # a native navigation to that canonical surface.
    page.goto(f"{BASE}browse/contracts/", wait_until="domcontentloaded", timeout=30_000)
    page.wait_for_function("typeof window.showTab === 'function'")
    # Regression: the Exams nav item must keep its own route and highlight;
    # resolving the shared view through Staffing crossed the two lens states.
    page.locator(".browse-child-tabs [href='/browse/exams/']").click()
    page.wait_for_url(f"{BASE}browse/exams/", timeout=30_000)
    wait_for_guide(page)
    assert page.url.rstrip("/").endswith("/browse/exams")
    assert_active_civic_object(page, "/browse/exams/", "tab-exams")
    assert page.locator("#tab-exams.active").count() == 1
    expect(page.locator("#tab-staffing")).to_be_hidden()
    assert page.locator("#career-guide").is_visible()
    expect(page.locator("#staffing-ledger")).to_be_hidden()
    assert page.locator("#career-browser-heading").inner_text() == "Civil-service exams"
    assert page.locator("#career-guide .career-kicker").first.text_content().strip() == "Exams"
    assert page.locator("#career-result-count").inner_text().strip()
    assert page.locator("#career-source").inner_text().strip()
    assert_shared_exam_card_grammar(page)

    # Search state stays on the canonical Exams URL.
    page.locator("#career-query").fill("Police Officer")
    page.wait_for_function("document.querySelectorAll('#career-results .career-card').length > 0")
    page.wait_for_timeout(500)
    route = page.evaluate("({ pathname: location.pathname, params: Object.fromEntries(new URLSearchParams(location.search)) })")
    assert route["pathname"] == "/browse/exams/", route
    assert "view" not in route["params"], route
    assert route["params"].get("q") == "Police Officer", route
    assert page.locator("#career-query").input_value() == "Police Officer"
    page.reload(wait_until="domcontentloaded")
    wait_for_guide(page)
    assert page.locator("#career-query").input_value() == "Police Officer"

    # A deep-linked exam still stays on the public Exams URL and uses the guide's
    # selected-card and copy-link behavior.
    page.goto(f"{BASE}browse/exams/#exam/7016", wait_until="domcontentloaded", timeout=30_000)
    page.locator("#career-exam-7016").wait_for(state="visible", timeout=45_000)
    assert page.url.split("#", 1)[0].rstrip("/").endswith("/browse/exams")
    assert page.url.endswith("#exam/7016")
    copy = page.locator("#career-exam-7016 [data-career-copy]")
    expect(copy).to_be_visible()
    copy.click()
    page.wait_for_timeout(100)
    assert page.evaluate("navigator.clipboard.readText()") == page.url.split("#", 1)[0].replace("/browse/exams/", "/exams/7016/")

    # A direct filtered route rehydrates the same guide state instead of a static list.
    # `open` is date-sensitive and can legitimately have no public-safety rows
    # as the publisher's exam windows roll forward. Use the stable all-window
    # projection here so this route test exercises rehydration and card grammar
    # instead of coupling readiness to today's calendar.
    page.goto(f"{BASE}browse/exams/?interest=public-safety&window=all", wait_until="domcontentloaded", timeout=30_000)
    wait_for_guide(page)
    assert page.locator("#career-query").input_value() == ""
    assert page.locator("[data-career-facet='people:interest:public-safety'][aria-pressed='true']").count() == 1
    assert page.locator("[data-career-facet='people:window:all'][aria-pressed='true']").count() == 1
    assert page.locator("#staffing-active-filters").inner_text().strip()
    filtered = page.url
    page.reload(wait_until="domcontentloaded")
    wait_for_guide(page)
    assert page.url == filtered
    assert page.locator("[data-career-facet='people:interest:public-safety'][aria-pressed='true']").count() == 1

    # The route exposes the guide's empty copy and incremental growth.
    page.locator("#career-query").fill("no such civil-service exam exists")
    wait_for_locator(page.locator("#career-results .career-empty"), timeout=20_000, label="Exams empty state")
    assert "No exams" in page.locator("#career-results .career-empty").inner_text()
    page.goto(f"{BASE}browse/exams/", wait_until="domcontentloaded", timeout=30_000)
    wait_for_guide(page)
    more = page.locator("#career-more")
    expect(more).to_be_visible()
    before = page.locator("#career-results .career-card").count()
    more.click()
    page.wait_for_function("count => document.querySelectorAll('#career-results .career-card').length > count", arg=before)
    assert page.locator("#career-results .career-card").count() > before

    # Keyboard access remains on the shared guide controls.
    page.locator("#staffing-more-filters summary").focus()
    page.keyboard.press("Enter")
    assert page.locator("#staffing-more-filters").get_attribute("open") == ""
    page.keyboard.press("Escape")

    # Leaving Exams for People opens the canonical People + organizations
    # document without leaking Exams state into that route.
    page.locator(".browse-child-tabs [href='/browse/people/']").click()
    page.wait_for_url(f"{BASE}browse/people/", timeout=30_000)
    people = page.locator("[data-browse-concept='people']")
    wait_for_locator(people.locator("#people-organizations-list"), timeout=30_000, label="People + organizations list")
    assert_active_civic_object(page, "/browse/people/")
    expect(people).to_be_visible()
    expect(people.locator('[data-civic-object-kind="community-board"]').first).to_be_visible()
    assert people.locator("#people-organizations-type option[value='agency']").count() == 1
    expect(page.locator("#career-guide")).to_be_hidden()


def main():
    from playwright.sync_api import sync_playwright

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        context = browser.new_context(permissions=["clipboard-read", "clipboard-write"])
        # Exam windows are judged against the civic day. Pin that day to the committed
        # Exams fixture vintage (not the generic money-route day) so the first
        # actionable page still includes an upcoming card when the real calendar has
        # filled the page with newly opened exams.
        pin_fixture_clock(context, day=exams_fixture_day())
        page = context.new_page()
        run(page)
        context.close()
        browser.close()


if __name__ == "__main__":
    main()
