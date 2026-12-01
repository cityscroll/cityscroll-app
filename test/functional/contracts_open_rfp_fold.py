#!/usr/bin/env python3
"""Open RFP cards sit above the fold, and a contract filter clears in one click.

Serves the public site copy at /browse/contracts/ after copying the edited shell
into it. A generated contracts document is moved aside for the run and restored.
The browser clock is pinned to the open-solicitation snapshot's generated_at so
past due dates stay in the list.
"""

from __future__ import annotations

import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parents[2]
ARTIFACTS = ROOT / ".artifacts" / "contracts-open-rfp-fold"
SERVE = ROOT / "_site"
SHADOW = SERVE / "browse" / "contracts" / "index.html"
SYNC = (
    "index.html",
    "app/money-list.mjs",
    "app/search-share.mjs",
    "procurement_title_normalizer.mjs",
    "i18n.js",
    "i18n/lang/zh-Hans.js",
    "i18n/lang/es.js",
    "i18n/lang/fr.js",
    "i18n/lang/ru.js",
    "i18n/lang/ko.js",
    "i18n/lang/ar.js",
    "i18n/lang/bn.js",
    "i18n/lang/ht.js",
    "i18n/lang/ur.js",
    "i18n/lang/pl.js",
)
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


def first_card_box(page):
    card = page.locator("#list .row").first
    card.wait_for(state="visible", timeout=30_000)
    box = card.bounding_box()
    if box is None:
        raise AssertionError("the first Open RFP card has no box")
    return card, box


def assert_fold(page, width: int, height: int) -> dict:
    page.set_viewport_size({"width": width, "height": height})
    page.clock.set_fixed_time(
        json.loads((ROOT / "site" / "data" / "money_default_open.json").read_text())["generated_at"]
    )
    page.goto(f"{os.environ['CROL_BASE'].rstrip('/')}/browse/contracts/", wait_until="domcontentloaded", timeout=30_000)
    card, box = first_card_box(page)
    scroll_y = page.evaluate("() => window.scrollY")
    if scroll_y != 0:
        raise AssertionError(f"{width}x{height} scrolled before measurement: {scroll_y}")
    if box["y"] >= 600:
        layout = page.evaluate(
            """() => [...document.querySelectorAll(
              "header.masthead, #money-domain-intro, .lens-toolbar.money-toolbar, .money-method-slot, #tab-money .nlbox, #contracts-market-context, #tab-money .panelbar"
            )].map((el) => {
              const r = el.getBoundingClientRect();
              return `${el.id || el.className} y=${Math.round(r.y)} h=${Math.round(r.height)}`;
            })"""
        )
        raise AssertionError(f"{width}x{height} first Open RFP card y={box['y']} layout={layout}")
    email = page.locator("#homeCta")
    email_box = email.bounding_box() if email.count() else None
    if email_box is not None and email_box["y"] < box["y"]:
        raise AssertionError(f"{width}x{height} email signup is above the first card")
    shot = ARTIFACTS / f"open-rfp-{width}x{height}.png"
    page.screenshot(path=str(shot), full_page=False)
    page.locator("#contracts-market-context > summary").click()
    for heading in HEADINGS:
        locator = page.get_by_role("heading", name=heading, exact=True)
        locator.wait_for(state="visible", timeout=10_000)
    context_shot = ARTIFACTS / f"market-context-{width}x{height}.png"
    page.screenshot(path=str(context_shot), full_page=False)
    return {
        "viewport": {"width": width, "height": height},
        "card_y": box["y"],
        "card_text": card.inner_text().split("\n", 1)[0][:180],
        "fold_sha256": sha256_file(shot),
        "market_context_sha256": sha256_file(context_shot),
    }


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
    if not SERVE.is_dir():
        raise RuntimeError("the public site copy is missing; build it before this check")
    for relative in SYNC:
        source = ROOT / "site" / relative
        target = SERVE / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
    parked = None
    if SHADOW.is_file():
        parked = ARTIFACTS / "parked-generated-contracts-index.html"
        shutil.move(SHADOW, parked)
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
            context = browser.new_context()
            page = context.new_page()
            page.clock.set_fixed_time(epoch)
            for width, height in VIEWPORTS:
                results["viewports"].append(assert_fold(page, width, height))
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
        if parked is not None and parked.is_file() and not SHADOW.exists():
            SHADOW.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(parked, SHADOW)


if __name__ == "__main__":
    raise SystemExit(main())
