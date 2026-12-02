#!/usr/bin/env python3
"""Open RFP cards sit above the fold, and a contract filter clears in one click.

Serves the built public site (`_site/`) exactly as built: no file is copied
into it, moved aside, or replaced. Every viewport is measured twice, with
JavaScript off (the static document) and on (the hydrated list), so a layout
jump between the two cannot hide. The browser clock is pinned to the
open-solicitation snapshot's generated_at so past due dates stay in the list.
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
HEADINGS = (
    "What is large in this population?",
    "Two distinct facts for this selection",
    "This buyer's registered contracting history",
    "Who receives this contract value?",
    "City Record match coverage",
)
VIEWPORTS = ((1440, 900), (390, 844))
CONTRACT_ID = "CT184620268807153"


def sha256_file(path: pathlib.Path) -> str:
    digest = hashlib.sha256()
    digest.update(path.read_bytes())
    return digest.hexdigest()


CARD_SELECTOR = {"ssr": "#list .browse-static-record", "hydrated": "#list .money-row-card"}
MIN_CARDS_ABOVE_FOLD = 3
MAX_CARD_HEIGHT = 150


def card_boxes(page, mode: str) -> list[dict]:
    selector = CARD_SELECTOR[mode]
    page.locator(selector).first.wait_for(state="visible", timeout=30_000)
    return page.evaluate(
        """(selector) => [...document.querySelectorAll(selector)].slice(0, 12).map((el) => {
          const r = el.getBoundingClientRect();
          const title = el.querySelector("h3, .money-row-title-link, .money-row-inspect");
          return {top: Math.round(r.top), height: Math.round(r.height), title: (title ? title.innerText : "").trim()};
        })""",
        selector,
    )


def shouting_share(text: str) -> float:
    letters = [character for character in text if character.isalpha()]
    return sum(character.isupper() for character in letters) / max(1, len(letters))


def assert_fold(browser, width: int, height: int, mode: str) -> dict:
    epoch = json.loads((ROOT / "site" / "data" / "money_default_open.json").read_text())["generated_at"]
    context = browser.new_context(
        viewport={"width": width, "height": height},
        java_script_enabled=mode == "hydrated",
    )
    page = context.new_page()
    if mode == "hydrated":
        page.clock.set_fixed_time(epoch)
    page.goto(f"{os.environ['CROL_BASE'].rstrip('/')}/browse/contracts/", wait_until="load", timeout=30_000)
    if mode == "hydrated":
        page.wait_for_timeout(2500)
    cards = card_boxes(page, mode)
    label = f"{width}x{height} {mode}"
    if width >= 1000:
        above = [card for card in cards if card["top"] + card["height"] <= height]
        if len(above) < MIN_CARDS_ABOVE_FOLD:
            raise AssertionError(f"{label}: {len(above)} Open RFP cards fully above y={height}: {cards[:5]}")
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
        "first_card_y": cards[0]["top"],
        "card_heights": [card["height"] for card in cards[:6]],
        "fold_sha256": sha256_file(shot),
    }
    if mode == "hydrated":
        page.locator("#contracts-market-context > summary").click()
        for heading in HEADINGS:
            page.get_by_role("heading", name=heading, exact=True).wait_for(state="visible", timeout=10_000)
    context.close()
    return result


def assert_contract_filter_clears(page) -> dict:
    page.set_viewport_size({"width": 1440, "height": 900})
    page.goto(
        f"{os.environ['CROL_BASE'].rstrip('/')}/browse/contracts/?mode=award&ap_contract_id={CONTRACT_ID}",
        wait_until="domcontentloaded",
        timeout=30_000,
    )
    chip = page.locator("[data-active-contract-id]")
    chip.wait_for(state="visible", timeout=30_000)
    if CONTRACT_ID not in (page.url or ""):
        raise AssertionError(f"deep link dropped the contract id: {page.url}")
    page.locator("[data-clear-ap='ap_contract_id']").click()
    page.wait_for_function("() => !location.search.includes('ap_contract_id')")
    if page.locator("[data-active-contract-id]").count() != 0:
        raise AssertionError("contract chip stayed after clear")
    shot = ARTIFACTS / "contract-filter-cleared-1440x900.png"
    page.screenshot(path=str(shot), full_page=False)
    return {"cleared_url": page.url, "sha256": sha256_file(shot)}


def main() -> int:
    ARTIFACTS.mkdir(parents=True, exist_ok=True)
    if not (SERVE / "browse" / "contracts" / "index.html").is_file():
        raise RuntimeError("the built site is missing; build it before this check")
    server = subprocess.Popen(
        [sys.executable, "tools/local_site_server.py", "--directory", "_site", "--port", "0"],
        cwd=ROOT,
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        base = server.stdout.readline().strip()
        if not base.startswith("http"):
            raise RuntimeError(f"site server did not publish an origin: {base!r}")
        os.environ["CROL_BASE"] = base
        epoch = json.loads((ROOT / "site" / "data" / "money_default_open.json").read_text())["generated_at"]
        results = {"data_vintage": epoch, "viewports": [], "contract_filter": None}
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            for width, height in VIEWPORTS:
                for mode in ("ssr", "hydrated"):
                    results["viewports"].append(assert_fold(browser, width, height, mode))
            context = browser.new_context()
            page = context.new_page()
            page.clock.set_fixed_time(epoch)
            results["contract_filter"] = assert_contract_filter_clears(page)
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
