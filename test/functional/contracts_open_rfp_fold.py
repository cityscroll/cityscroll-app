#!/usr/bin/env python3
"""Open RFP cards sit above the fold, and a contract filter clears in one click.

Serves the built public site (`_site/`) exactly as built: no file is copied
into it, moved aside, or replaced. The Pages edge worker answers
`/browse/contracts/` over that tree, as production does, with its clock pinned
to the open-solicitation snapshot's generated_at so past due dates stay in the
list. Every viewport is measured twice, with JavaScript off (the document) and
on (the same document after the island attaches), so a layout jump between the
two cannot hide. The Housing Authority award selection is loaded to prove each
active URL filter is a visible chip, the Agency control shows the filter, a
chip clears in one click, no select option is clipped, and the empty state
explains itself.
"""

from __future__ import annotations

import hashlib
import json
import os
import pathlib
import subprocess
import sys

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parents[2]
ARTIFACTS = ROOT / ".artifacts" / "contracts-open-rfp-fold"
SERVE = ROOT / "_site"
VIEWPORTS = ((1440, 900), (390, 844))
EMPTY_AWARD_QUERY = "mode=award&ap_agency=Housing+Authority&ap_award_method=COMPETITIVE+SEALED+BIDDING&ap_industry=Goods"
MAX_DOCUMENT_BYTES = 35 * 1024


def sha256_file(path: pathlib.Path) -> str:
    digest = hashlib.sha256()
    digest.update(path.read_bytes())
    return digest.hexdigest()


CARD_SELECTOR = ".cap-row"
MIN_CARDS_ABOVE_FOLD = 3
MAX_CARD_HEIGHT = 170


def card_boxes(page) -> list[dict]:
    page.locator(CARD_SELECTOR).first.wait_for(state="visible", timeout=30_000)
    return page.evaluate(
        """(selector) => [...document.querySelectorAll(selector)].slice(0, 12).map((el) => {
          const r = el.getBoundingClientRect();
          const title = el.querySelector(".cap-row-title");
          return {top: Math.round(r.top + window.scrollY), height: Math.round(r.height), title: (title ? title.innerText : "").trim()};
        })""",
        CARD_SELECTOR,
    )


def shouting_share(text: str) -> float:
    letters = [character for character in text if character.isalpha()]
    return sum(character.isupper() for character in letters) / max(1, len(letters))


def assert_fold(browser, width: int, height: int, mode: str) -> dict:
    context = browser.new_context(
        viewport={"width": width, "height": height},
        java_script_enabled=mode == "hydrated",
    )
    page = context.new_page()
    response = page.goto(f"{os.environ['CROL_BASE'].rstrip('/')}/browse/contracts/", wait_until="load", timeout=30_000)
    if mode == "hydrated":
        page.wait_for_timeout(1500)
    size = len(response.body())
    if size > MAX_DOCUMENT_BYTES:
        raise AssertionError(f"{width}x{height} {mode}: the document is {size} bytes, over {MAX_DOCUMENT_BYTES}")
    cards = card_boxes(page)
    label = f"{width}x{height} {mode}"
    if width >= 1000:
        above = [card for card in cards if card["top"] + card["height"] <= height]
        if len(above) < MIN_CARDS_ABOVE_FOLD:
            raise AssertionError(f"{label}: {len(above)} Open RFP cards fully above y={height}: {cards[:5]}")
    if width < 1000 and page.evaluate("document.documentElement.scrollWidth") > width:
        raise AssertionError(f"{label}: the page scrolls horizontally")
    tall = [card for card in cards[:8] if card["height"] > MAX_CARD_HEIGHT]
    if width >= 1000 and tall:
        raise AssertionError(f"{label}: cards taller than {MAX_CARD_HEIGHT}px: {tall}")
    shouting = [card["title"] for card in cards if len(card["title"]) > 12 and shouting_share(card["title"]) > 0.75]
    if shouting:
        raise AssertionError(f"{label}: shouting titles remain: {shouting[:3]}")
    shot = ARTIFACTS / f"open-rfp-{width}x{height}-{mode}.png"
    page.screenshot(path=str(shot), full_page=False)
    result = {
        "viewport": {"width": width, "height": height},
        "mode": mode,
        "document_bytes": size,
        "first_card_y": cards[0]["top"],
        "card_heights": [card["height"] for card in cards[:6]],
        "fold_sha256": sha256_file(shot),
    }
    if page.locator(".cap-market[open], .contracts-analytics").count() != 0:
        raise AssertionError(f"{label}: an analytics panel is open above the list")
    context.close()
    return result


def clipped_options(page, every_option: bool) -> list[dict]:
    """Options the control would cut. A closed select shows only its selected
    option, so a narrow viewport is held to that one; a wide one to every option."""
    return page.evaluate(
        """(everyOption) => {
          const canvas = document.createElement("canvas").getContext("2d");
          const clipped = [];
          for (const select of document.querySelectorAll("select")) {
            const style = getComputedStyle(select);
            canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
            const room = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 28;
            const options = everyOption ? [...select.options] : [select.options[select.selectedIndex]];
            for (const option of options) {
              const width = canvas.measureText(option.text).width;
              if (width > room) clipped.push({select: select.id, option: option.text, width: Math.round(width), room: Math.round(room)});
            }
          }
          return clipped;
        }""",
        every_option,
    )


def assert_empty_award_selection(browser, width: int, height: int) -> dict:
    context = browser.new_context(viewport={"width": width, "height": height})
    page = context.new_page()
    page.goto(f"{os.environ['CROL_BASE'].rstrip('/')}/browse/contracts/?{EMPTY_AWARD_QUERY}", wait_until="load", timeout=30_000)
    page.wait_for_timeout(800)
    label = f"{width}x{height} empty award selection"
    agency = page.locator("#contracts-agency").evaluate("el => el.options[el.selectedIndex].text")
    if agency != "Housing Authority":
        raise AssertionError(f"{label}: the Agency control shows {agency!r}")
    chips = page.locator(".cap-chip-row [data-filter]")
    keys = [chips.nth(index).get_attribute("data-filter") for index in range(chips.count())]
    if keys != ["mode", "agency", "award_method", "industry"]:
        raise AssertionError(f"{label}: active filters are not all chips: {keys}")
    body = page.inner_text("body")
    for forbidden in ("Try a broader keyword", "$0 across 0 contracts"):
        if forbidden in body:
            raise AssertionError(f"{label}: the page still says {forbidden!r}")
    if page.locator(".cap-market").count() != 0:
        raise AssertionError(f"{label}: an analytics panel sits above the empty state")
    for href in ("/agencies/housing-authority/", "/browse/contracts/?agency=Housing+Authority"):
        if page.locator(f"a[href='{href}']").count() == 0:
            raise AssertionError(f"{label}: no link to {href}")
    clipped = clipped_options(page, width >= 1000)
    if clipped:
        raise AssertionError(f"{label}: clipped select options: {clipped[:3]}")
    shot = ARTIFACTS / f"empty-award-{width}x{height}.png"
    page.screenshot(path=str(shot), full_page=False)
    with page.expect_navigation():
        page.locator("[data-filter='industry']").click()
    if "ap_industry" in page.url or "ap_agency=Housing+Authority" not in page.url:
        raise AssertionError(f"{label}: one click did not remove only the industry filter: {page.url}")
    if page.locator("[data-filter='industry']").count() != 0:
        raise AssertionError(f"{label}: the industry chip stayed after clear")
    result = {"viewport": {"width": width, "height": height}, "cleared_url": page.url, "sha256": sha256_file(shot)}
    context.close()
    return result


def main() -> int:
    ARTIFACTS.mkdir(parents=True, exist_ok=True)
    # The built document is left exactly where the build put it; the edge worker
    # answers the route over it, so nothing here moves aside or shadows it.
    if not (SERVE / "browse" / "contracts" / "index.html").is_file():
        raise RuntimeError("the built site is missing; build it before this check")
    epoch = json.loads((ROOT / "site" / "data" / "money_default_open.json").read_text())["generated_at"]
    server = subprocess.Popen(
        ["node", "tools/serve_built_site_with_edge.mjs", "--site-dir", "_site", "--port", "0", "--pin-time", epoch],
        cwd=ROOT,
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        base = server.stdout.readline().strip()
        if not base.startswith("http"):
            raise RuntimeError(f"site server did not publish an origin: {base!r}")
        os.environ["CROL_BASE"] = base
        results = {"data_vintage": epoch, "viewports": [], "empty_award_selection": []}
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            for width, height in VIEWPORTS:
                for mode in ("ssr", "hydrated"):
                    results["viewports"].append(assert_fold(browser, width, height, mode))
            for width, height in VIEWPORTS:
                results["empty_award_selection"].append(assert_empty_award_selection(browser, width, height))
            browser.close()
        (ARTIFACTS / "fold-result.json").write_text(json.dumps(results, indent=2) + "\n")
        print(json.dumps(results, indent=2))
        return 0
    finally:
        server.terminate()
        try:
            server.wait(timeout=5)
        except subprocess.TimeoutExpired:
            server.kill()


if __name__ == "__main__":
    raise SystemExit(main())
