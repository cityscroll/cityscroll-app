#!/usr/bin/env python3
"""Comment window closes at the published New York instant.

The browser timezone is Pacific. A URL-backed notice stays open one second
before 10:00 a.m. America/New_York and closes at that instant. The same check
runs on both daylight-saving sides. Returning to a hidden tab repaints the
action. Keyboard focus lands on the action. A deliberately wrong label is
rejected. No image files are written into the repository.

    python3 test/functional/912_comment_windows.py

Numbered functional specs are included by test/functional/run.sh.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

from cityscroll_browser import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
REGISTRY = (ROOT / "site" / "action_registry.js").read_text(encoding="utf-8")
EVIDENCE = os.environ.get("COMMENT_WINDOW_EVIDENCE_DIR", "").strip()

# 10:00 America/New_York is 07:00 on the Pacific clock. Offsets below are the
# Pacific offsets in force at that civil time.
CASES = (
    {
        "name": "summer",
        "phrase": "before 10:00 A.M. on Monday, July 13, 2026",
        "before": "2026-07-13T06:59:59-07:00",
        "cutoff": "2026-07-13T07:00:00-07:00",
        "clock": "July 13, 2026 at 10:00 a.m. America/New_York",
    },
    {
        "name": "spring-forward",
        "phrase": "before 10:00 A.M. on Sunday, March 8, 2026",
        "before": "2026-03-08T06:59:59-07:00",
        "cutoff": "2026-03-08T07:00:00-07:00",
        "clock": "March 8, 2026 at 10:00 a.m. America/New_York",
    },
    {
        "name": "fall-back",
        "phrase": "before 10:00 A.M. on Sunday, November 1, 2026",
        "before": "2026-11-01T06:59:59-08:00",
        "cutoff": "2026-11-01T07:00:00-08:00",
        "clock": "November 1, 2026 at 10:00 a.m. America/New_York",
    },
)

EN = {
    "rule_comment_btn": "Comment",
    "next_action_comment_closed": "Public comment is not open now.",
    "read_official_notice": "Read official notice",
}
ES = {
    "rule_comment_btn": "Comentar",
    "next_action_comment_closed": "Los comentarios publicos no estan abiertos.",
    "read_official_notice": "Lea el aviso oficial",
}


def page_html(phrase: str, copy: dict) -> str:
    matter = {
        "request_id": "20260713020",
        "section_name": "Contract Award Hearings",
        "type_of_notice_description": "Notice",
        "notice_text": (
            "This is a notice seeking comments about the proposed contract below. "
            f"Comments must be submitted {phrase}."
        ),
        "comment_url": "https://a856-cityrecord.nyc.gov/RequestDetail/SYN-CONTRACT-0001",
    }
    email_matter = {
        "request_id": "20260713023",
        "section_name": "Contract Award Hearings",
        "type_of_notice_description": "Notice",
        "notice_text": (
            "This is a notice seeking comments about the proposed contract below. "
            "Email comments to notices@example.nyc.gov before 10:00 A.M. on Monday, July 13, 2026."
        ),
    }
    return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Comment window</title></head>
<body>
<main id="rail"></main>
<script>{REGISTRY}</script>
<script>
window.__matter = {json.dumps(matter)};
window.__emailMatter = {json.dumps(email_matter)};
window.__copy = {json.dumps(copy)};
window.__stop = CrolActions.installCommentWindowRefresh(
  document.querySelector("#rail"),
  window.__matter,
  {{ t: (key, fallback) => window.__copy[key] || fallback }}
);
</script>
</body></html>
"""


def assert_state(page, case, open_expected, label):
    mode = page.locator("#rail").get_attribute("data-mode")
    agrees = page.locator("#rail").get_attribute("data-agrees")
    action = page.locator("#comment-window-action").get_attribute("data-action")
    text = page.locator("#comment-window-action").inner_text()
    clock = page.locator("#comment-window-clock").inner_text()
    if open_expected:
        if mode != "comment_open" or action != "rule_comment_btn" or text != label:
            raise AssertionError(f"{case['name']} expected an open comment, saw {mode} {action} {text}")
    else:
        if mode != "closed" or action != "next_action_comment_closed":
            raise AssertionError(f"{case['name']} expected a closed comment, saw {mode} {action} {text}")
    if agrees != "yes":
        raise AssertionError(f"{case['name']} action does not match the handoff")
    if clock != case["clock"]:
        raise AssertionError(f"{case['name']} clock {clock!r}")


def run_case(page, case, copy, label, resume=False):
    page.clock.install(time=case["before"])
    page.set_content(page_html(case["phrase"], copy), wait_until="domcontentloaded")
    assert_state(page, case, True, label)
    if EVIDENCE:
        page.screenshot(path=str(Path(EVIDENCE) / f"{case['name']}-before.png"))
    if resume:
        page.evaluate(
            """() => {
              window.__vis = "hidden";
              Object.defineProperty(document, "visibilityState", {
                configurable: true,
                get() { return window.__vis; }
              });
              document.dispatchEvent(new Event("visibilitychange"));
            }"""
        )
        page.clock.set_fixed_time(case["cutoff"])
        page.evaluate(
            """() => {
              window.__vis = "visible";
              document.dispatchEvent(new Event("visibilitychange"));
            }"""
        )
    else:
        page.clock.fast_forward(1000)
    assert_state(page, case, False, copy["next_action_comment_closed"])
    focused = page.evaluate("() => document.activeElement && document.activeElement.id")
    if focused != "comment-window-action":
        raise AssertionError(f"{case['name']} focus landed on {focused}")
    if EVIDENCE:
        page.screenshot(path=str(Path(EVIDENCE) / f"{case['name']}-after.png"))


def main() -> int:
    results = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        context = browser.new_context(timezone_id="America/Los_Angeles")
        page = context.new_page()
        for case in CASES:
            run_case(page, case, EN, EN["rule_comment_btn"], resume=(case["name"] == "fall-back"))
            results.append({"case": case["name"], "open_then_closed": True, "fixture": True})

        keyboard = CASES[0]
        page.clock.install(time=keyboard["before"])
        page.set_content(page_html(keyboard["phrase"], EN), wait_until="domcontentloaded")
        page.locator("body").click()
        page.keyboard.press("Tab")
        reached = page.evaluate("() => document.activeElement && document.activeElement.id")
        if reached != "comment-window-action":
            raise AssertionError(f"keyboard focus reached {reached}")
        page.evaluate(
            """() => {
              window.__stop();
              window.__copy = %s;
              window.__stop = CrolActions.installCommentWindowRefresh(
                document.querySelector("#rail"),
                window.__matter,
                { t: (key, fallback) => window.__copy[key] || fallback }
              );
            }"""
            % json.dumps(ES)
        )
        spanish = page.locator("#comment-window-action").inner_text()
        if spanish != ES["rule_comment_btn"]:
            raise AssertionError(f"spanish label was {spanish!r}")

        rejected = page.evaluate(
            """() => {
              const handoff = CrolActions.contractCommentHandoff(window.__matter, { now: "2026-07-13T14:00:00.000Z" });
              const probe = document.createElement("div");
              probe.innerHTML = '<a data-action="rule_comment_btn" href="https://a856-cityrecord.nyc.gov/RequestDetail/SYN-CONTRACT-0001">Comment</a>';
              const email = CrolActions.compileActionRail(window.__emailMatter, { now: "2026-07-13T13:59:59.000Z" })[0];
              return {
                broken: CrolActions.commentWindowVisualAgrees(probe, handoff),
                email: email.label_key
              };
            }"""
        )
        if rejected["broken"] is not False:
            raise AssertionError("broken visual case was accepted")
        if rejected["email"] != "read_official_notice":
            raise AssertionError(f"email-only action was {rejected['email']}")
        results.append({"keyboard": True, "translation": "es", "broken_visual_rejected": True, "email_only": "instructions"})
        context.close()
        browser.close()

    if EVIDENCE:
        Path(EVIDENCE).mkdir(parents=True, exist_ok=True)
        (Path(EVIDENCE) / "912_comment_windows_result.json").write_text(
            json.dumps({"ok": True, "results": results, "live_data": False}, indent=2) + "\n",
            encoding="utf-8",
        )
    print("OK comment window closes at the published New York instant")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
