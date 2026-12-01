#!/usr/bin/env python3
"""The three affordance roles look different, stay reachable, and state a basis once.

Renders the shared grammar primitives (inspect pill, navigate link with a kind chip,
handoff chip) into a standalone fixture that loads site/brand.css, then measures:

* computed styling is distinct per role (pill vs link vs bordered chip),
* every pill and chip keeps a 44px target and shows a keyboard focus outline,
* a 390px viewport has no horizontal overflow even with a long publisher domain,
* a section that shares one basis states its legend exactly once for all of its rows.

Screenshots stay under the ignored .artifacts/ path; the committed record is the
textual capture manifest beside the other evidence manifests.
"""

from __future__ import annotations

import hashlib
import json
import pathlib
import subprocess
import sys

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parents[2]
ARTIFACTS = ROOT / ".artifacts" / "affordance-roles"
LEGEND = "The PIN does not equal a PASSPort EPIN, so no public file list can be bound."
ROWS = 5
VIEWPORTS = ((1280, 800), (390, 844))

EMIT = """
import {
  constellationLink, handoffChip, hoistBasisLegends, inspectPill,
} from "./site/affordance_grammar.mjs";
const legend = process.argv[1];
const rows = Array.from({ length: Number(process.argv[2]) }, (_, index) => ({
  id: `row-${index + 1}`, basis_group_id: "documents_listed:pin_not_joined", basis_legend: legend,
}));
const hoisted = hoistBasisLegends(rows);
const items = hoisted.rows.map((row, index) => `<li class="row" data-basis-group="${row.basis_group_id}">
  ${constellationLink({ href: `/notices/${index + 1}`, label: `Open solicitation ${index + 1}`, entityKind: "open_rfp" })}
  ${inspectPill({ label: `Quote p. ${index + 1}`, controls: `quote-${index + 1}` })}
  <p id="quote-${index + 1}" hidden>Verbatim publisher quote ${index + 1}</p>
  ${handoffChip({ href: "https://a-very-long-subdomain.example-publisher-portal.nyc.gov/rfx/" + (index + 1), label: "Open official page" })}
</li>`).join("");
const legends = hoisted.groups.map((group) => `<p class="basis-legend-once">${group.basis_legend}</p>`).join("");
process.stdout.write(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<link rel="stylesheet" href="file://${process.cwd()}/site/brand.css">
<style>.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}</style>
<body style="margin:0;padding:12px"><main><section id="docs"><h2>Public files</h2>${legends}<ul style="list-style:none;padding:0;display:grid;gap:12px">${items}</ul></section></main>
<script>document.addEventListener("click", (event) => { const button = event.target.closest(".ui-inspect-pill"); if (!button) return;
  const open = button.getAttribute("aria-expanded") !== "true"; button.setAttribute("aria-expanded", String(open));
  document.getElementById(button.getAttribute("aria-controls")).hidden = !open; });</script></body>`);
"""


def render_fixture() -> pathlib.Path:
    ARTIFACTS.mkdir(parents=True, exist_ok=True)
    html = subprocess.run(
        ["node", "--input-type=module", "-e", EMIT, "--", LEGEND, str(ROWS)],
        cwd=ROOT, check=True, capture_output=True, text=True,
    ).stdout
    path = ARTIFACTS / "fixture.html"
    path.write_text(html, encoding="utf-8")
    return path


def fail(message: str) -> None:
    raise AssertionError(message)


def style(page, selector: str, props: list[str]) -> dict:
    return page.evaluate(
        """([selector, props]) => { const el = document.querySelector(selector); const cs = getComputedStyle(el);
        return Object.fromEntries(props.map((p) => [p, cs.getPropertyValue(p)])); }""",
        [selector, props],
    )


def check_viewport(page, url: str, width: int, height: int) -> dict:
    page.set_viewport_size({"width": width, "height": height})
    page.goto(url)
    page.wait_for_load_state("load")

    # 1. Distinct treatment per role.
    nav = style(page, '[data-affordance-role="navigate"] .ui-link-label', ["text-decoration-line", "text-decoration-style"])
    chip_deco = style(page, '[data-affordance-role="navigate"] .ui-entity-chip', ["text-decoration-line"])
    pill = style(page, '[data-affordance-role="inspect"]', ["text-decoration-line", "border-top-left-radius", "border-top-width", "min-height"])
    chip = style(page, '[data-affordance-role="handoff"]', ["text-decoration-line", "border-top-left-radius", "border-top-width", "min-height"])
    if "underline" not in nav["text-decoration-line"] or nav["text-decoration-style"] != "solid":
        fail(f"{width}: navigate is not a solid-underlined link: {nav}")
    anchor_deco = style(page, '[data-affordance-role="navigate"]', ["text-decoration-line"])["text-decoration-line"]
    if anchor_deco != "none":
        fail(f"{width}: the underline must sit on the destination words, not the whole link and its chip: {anchor_deco}")
    if chip_deco["text-decoration-line"] != "none":
        fail(f"{width}: the kind chip is underlined: {chip_deco}")
    if pill["text-decoration-line"] != "none" or chip["text-decoration-line"] != "none":
        fail(f"{width}: inspect and handoff must not be underlined: {pill} {chip}")
    if float(pill["border-top-left-radius"].replace("px", "")) < 100:
        fail(f"{width}: inspect is not a pill: {pill}")
    if float(chip["border-top-left-radius"].replace("px", "")) > 12 or float(chip["border-top-width"].replace("px", "")) < 1.9:
        fail(f"{width}: handoff is not a bordered chip: {chip}")
    if pill["border-top-left-radius"] == chip["border-top-left-radius"]:
        fail(f"{width}: inspect and handoff share a radius")

    # 2. 44px targets and 3. keyboard focus outline on every role.
    for selector in ('.ui-inspect-pill', '.ui-handoff-chip'):
        for index in range(ROWS):
            box = page.locator(selector).nth(index).bounding_box()
            if box is None or box["height"] < 43.5:
                fail(f"{width}: {selector}[{index}] target is {box}")
    page.keyboard.press("Tab")
    seen = set()
    for _ in range(ROWS * 4):
        info = page.evaluate(
            """() => { const el = document.activeElement; if (!el || el === document.body) return null;
            const cs = getComputedStyle(el); return { role: el.getAttribute("data-affordance-role"),
            outline: cs.outlineStyle, outlineWidth: cs.outlineWidth, focusVisible: el.matches(":focus-visible") }; }"""
        )
        if info and info["role"]:
            if not info["focusVisible"] or info["outline"] == "none" or info["outlineWidth"] in ("0px", ""):
                fail(f"{width}: {info['role']} shows no focus outline: {info}")
            seen.add(info["role"])
        page.keyboard.press("Tab")
    if seen != {"navigate", "inspect", "handoff"}:
        fail(f"{width}: keyboard focus did not reach every role: {sorted(seen)}")

    # 4. No horizontal overflow, even with a long publisher domain.
    overflow = page.evaluate("() => document.documentElement.scrollWidth - document.documentElement.clientWidth")
    if overflow > 1:
        fail(f"{width}: horizontal overflow of {overflow}px")

    # 5. The inspect pill discloses in place and rotates its caret.
    first = page.locator(".ui-inspect-pill").first
    first.press("Enter")
    if first.get_attribute("aria-expanded") != "true" or page.locator("#quote-1").is_hidden():
        fail(f"{width}: inspect pill did not disclose its quote in place")
    if page.url != url:
        fail(f"{width}: inspect navigated away: {page.url}")

    # 6. One legend for N rows.
    text = page.inner_text("#docs")
    if text.count(LEGEND) != 1:
        fail(f"{width}: legend appears {text.count(LEGEND)} times, expected exactly 1")
    rows = page.locator("#docs li.row").count()
    if rows != ROWS:
        fail(f"{width}: expected {ROWS} rows, saw {rows}")

    shot = ARTIFACTS / f"roles-{width}x{height}.png"
    page.screenshot(path=str(shot), full_page=True)
    return {
        "viewport": {"width": width, "height": height},
        "sha256": hashlib.sha256(shot.read_bytes()).hexdigest(),
        "rows": rows,
        "legend_occurrences": text.count(LEGEND),
        "overflow_px": overflow,
    }


def main() -> int:
    fixture = render_fixture()
    url = fixture.resolve().as_uri()
    results = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page()
        for width, height in VIEWPORTS:
            results.append(check_viewport(page, url, width, height))
        browser.close()
    print(json.dumps({"affordance_roles": results}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
