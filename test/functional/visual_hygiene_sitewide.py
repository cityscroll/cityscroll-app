#!/usr/bin/env python3
"""Sitewide visual hygiene over the real built site and the real edge worker.

Serves the built ``_site/`` exactly as production answers it
(``tools/serve_built_site_with_edge.mjs``: the Pages edge worker over an ASSETS
binding of the built tree) and runs the hygiene gate on every hub and entity
route at 1440x900 and 390x844, with scripting off and on. Nothing is moved
aside, shadowed or substituted.

Entity routes are chosen by rule from the committed read models, never pinned
to a record id, so a publisher record rolling out of its window cannot fail the
gate: the first notice of the open-solicitations read, the first procurement row
that names a vendor, and that row's vendor.

Beyond the shared gate, the Meetings and Exams routes carry their own
assertions: Meetings opens with one bounded page of cards and a show-more
button, prints each card's title and venue once, and never leads with a meeting
dated more than a year past the as-of day; an Exams card carries one status
badge and states its fee and salary once.

Usage:  python3 test/functional/visual_hygiene_sitewide.py [--out-dir DIR] [--routes ROUTE ...]
Env:    CROL_SITE_DIR (built tree, default ``_site``)
"""

from __future__ import annotations

import argparse
import datetime
import json
import pathlib
import subprocess
import sys
import urllib.parse

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(pathlib.Path(__file__).parent / "assets"))
from visual_hygiene_gate import check_route  # noqa: E402

# A first page of Meetings is bounded by construction: 12 cards plus the
# groupings' own headings. The packet's ceilings are asserted, not approximated.
MEETINGS_MAX_CARDS = 35
MEETINGS_MAX_BUTTONS = 120
MEETINGS_MAX_DESKTOP_HEIGHT = 6000
# The first listed meeting is dated within this many days of the as-of day.
MEETINGS_FIRST_HORIZON_DAYS = 366

HUB_ROUTES = (
    "/browse/",
    "/browse/contracts/",
    "/browse/rules/",
    "/browse/meetings/",
    "/browse/exams/",
    "/now/",
    "/near-you/",
    "/agencies/parks-and-recreation/",
    "/agencies/housing-preservation-and-development/",
)


def read_json(path: pathlib.Path):
    return json.loads(path.read_text(encoding="utf-8"))


def entity_routes() -> list[str]:
    """Notice, procurement and vendor routes chosen by rule from the committed read models."""
    routes = []
    notices = read_json(ROOT / "site" / "data" / "money_open_solicitations.json")["notices"]
    notice = next((row["request_id"] for row in notices if row.get("request_id")), None)
    if notice:
        routes.append(f"/notices/{urllib.parse.quote(str(notice), safe='')}/")
    manifest = read_json(ROOT / "site" / "data" / "procurement_browse_rows.json")
    for shard in manifest.get("shards", []):
        rows = read_json(ROOT / "site" / "data" / shard["path"]).get("rows", [])
        row = next((r for r in rows if r.get("canonical_href") and r.get("vendor_name")), None)
        if row:
            routes.append(row["canonical_href"])
            routes.append(f"/vendors/{urllib.parse.quote(str(row['vendor_name']), safe='')}/")
            break
    return routes


def first_meeting_failures(page, vp_name: str, mode: str) -> list[str]:
    """The list opens on what is next: a far-dated recurring occurrence never leads it."""
    first = page.evaluate(
        """() => {
          const summary = document.querySelector('.browse-static-summary[data-as-of]');
          const asOf = summary?.dataset.asOf || new Date().toISOString().slice(0, 10);
          const card = document.querySelector('#meetingsfeed .browse-static-record, #meetingsfeed .meetings-fcard');
          if (!card) return { asOf, day: null };
          const stamp = card.querySelector('time[datetime]')?.getAttribute('datetime');
          if (stamp) return { asOf, day: stamp.slice(0, 10) };
          const spoken = (card.querySelector('.ftype b')?.innerText || '').match(/([A-Za-z]+) (\\d{1,2}), (\\d{4})/);
          const parsed = spoken ? new Date(`${spoken[1]} ${spoken[2]}, ${spoken[3]} 12:00:00 UTC`) : null;
          return { asOf, day: parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString().slice(0, 10) : null };
        }"""
    )
    label = f"/browse/meetings/ {vp_name} {mode}"
    if not first["day"]:
        return [f"[{label}] the first listed meeting has no readable date"]
    limit = (datetime.date.fromisoformat(first["asOf"]) + datetime.timedelta(days=MEETINGS_FIRST_HORIZON_DAYS)).isoformat()
    if first["day"] > limit:
        return [f"[{label}] the list leads with a meeting dated {first['day']}, beyond {limit}"]
    return []


def meetings_checks(page, vp_name: str, mode: str) -> list[str]:
    failures = first_meeting_failures(page, vp_name, mode)
    if mode != "hydrated":
        return failures
    stats = page.evaluate(
        """() => ({
          cards: document.querySelectorAll('#meetingsfeed .meetings-fcard').length,
          buttons: document.querySelectorAll('#meetingsfeed button').length,
          height: document.documentElement.scrollHeight,
          more: document.querySelectorAll('[data-list-show-more="meetings"]').length,
          jammed: [...document.querySelectorAll('#meetingsprocessrail .chip')]
            .map((el) => el.innerText.trim()).filter((text) => /[A-Za-z]\\d+$/.test(text)),
          repeats: [...document.querySelectorAll('#meetingsfeed .meetings-fcard')].map((card) => {
            const count = (needle) => needle ? (card.innerText.split(needle).length - 1) : 0;
            const title = card.querySelector('.ftitle')?.innerText.trim() || '';
            // The venue is whichever labelled field names it: the card's own fact or the attend guide's.
            const label = [...card.querySelectorAll('.hfact b, dt')].find((el) => /^venue\\b/i.test(el.innerText.trim()));
            const venue = (label?.nextElementSibling?.innerText || '').trim();
            return { title, titleCount: count(title), venue, venueCount: count(venue) };
          }),
        })"""
    )
    label = f"/browse/meetings/ {vp_name} {mode}"
    if not 1 <= stats["cards"] <= MEETINGS_MAX_CARDS:
        failures.append(f"[{label}] {stats['cards']} cards rendered, expected 1..{MEETINGS_MAX_CARDS}")
    if stats["buttons"] > MEETINGS_MAX_BUTTONS:
        failures.append(f"[{label}] {stats['buttons']} buttons in the list, expected <= {MEETINGS_MAX_BUTTONS}")
    if vp_name == "desktop" and stats["height"] > MEETINGS_MAX_DESKTOP_HEIGHT:
        failures.append(f"[{label}] scrollHeight {stats['height']} > {MEETINGS_MAX_DESKTOP_HEIGHT}")
    if stats["more"] != 1:
        failures.append(f"[{label}] expected one show-more button, found {stats['more']}")
    if stats["jammed"]:
        failures.append(f"[{label}] stage chips with no gap before the count: {stats['jammed'][:3]}")
    for card in stats["repeats"]:
        if card["title"] and card["titleCount"] > 1:
            failures.append(f"[{label}] title printed {card['titleCount']}x: {card['title'][:60]!r}")
        if card["venue"] and card["venueCount"] > 1:
            failures.append(f"[{label}] venue printed {card['venueCount']}x: {card['venue'][:60]!r}")
    return failures


def exams_checks(page, vp_name: str, mode: str) -> list[str]:
    if mode != "hydrated":
        return []
    cards = page.evaluate(
        """() => [...document.querySelectorAll('[data-exams-list] .cap-row')].slice(0, 25).map((card) => {
          const text = card.innerText;
          const money = text.match(/\\$[\\d,]+(?:\\s*[\\u2013-]\\s*\\$[\\d,]+)?/g) || [];
          return {
            title: card.querySelector('.cap-row-title')?.innerText.trim() || '',
            badges: card.querySelectorAll('.cap-signal').length,
            noticeTags: card.querySelectorAll('.tag[data-noe-state], .tag[data-open-window-band], .career-status-chip, .career-status-fact').length,
            repeatedMoney: money.filter((value, index) => money.indexOf(value) !== index),
            noFeeTwice: (text.match(/no application fee/gi) || []).length > 1,
          };
        })"""
    )
    label = f"/browse/exams/ {vp_name} {mode}"
    failures = []
    if not cards:
        failures.append(f"[{label}] no exam cards rendered")
    for card in cards:
        if card["badges"] != 1:
            failures.append(f"[{label}] {card['title'][:40]!r} has {card['badges']} status badges")
        if card["noticeTags"]:
            failures.append(f"[{label}] {card['title'][:40]!r} repeats the window or notice state as a tag")
        if card["repeatedMoney"] or card["noFeeTwice"]:
            failures.append(f"[{label}] {card['title'][:40]!r} states a fee or salary twice: {card['repeatedMoney']}")
    return failures


EXTRA_CHECKS = {
    "/browse/meetings/": meetings_checks,
    "/browse/exams/": exams_checks,
}


def start_edge_server(site_dir: pathlib.Path):
    process = subprocess.Popen(
        ["node", str(ROOT / "tools" / "serve_built_site_with_edge.mjs"), "--site-dir", str(site_dir), "--port", "0"],
        cwd=ROOT,
        stdout=subprocess.PIPE,
        text=True,
    )
    line = process.stdout.readline().strip()
    if not line.startswith("http://"):
        process.kill()
        raise SystemExit(f"the built-site server did not report a base URL: {line!r}")
    return process, line


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out-dir", default=str(ROOT / ".artifacts" / "visual-hygiene"))
    parser.add_argument("--routes", nargs="*", default=None)
    args = parser.parse_args()

    site_dir = pathlib.Path(__import__("os").environ.get("CROL_SITE_DIR", ROOT / "_site"))
    if not (site_dir / "index.html").exists():
        raise SystemExit(f"{site_dir} is not a built site; build it before running the gate")
    routes = args.routes or [*HUB_ROUTES, *entity_routes()]

    server, base = start_edge_server(site_dir)
    failures: list[str] = []
    shots: list[str] = []
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch()
            for route in routes:
                route_failures, route_shots = check_route(
                    browser,
                    base,
                    route,
                    out_dir=args.out_dir,
                    forbid_diamond=True,
                    extra_checks=EXTRA_CHECKS.get(route),
                )
                failures.extend(route_failures)
                shots.extend(route_shots)
            browser.close()
    finally:
        server.kill()
    print(json.dumps({"base": base, "routes": routes, "screenshots": shots, "failures": failures}, indent=2))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
