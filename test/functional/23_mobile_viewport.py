"""Mobile interaction and layout ratchet at the 360px acceptance width.

The broader axe walk uses 390px and desktop review widths. This focused gate covers
the narrower phone width where intrinsic grid sizing and compact controls have
historically escaped: no document overflow, 44px primary touch targets, a vertical
phase chain, a tap/focus path for abbreviated phase labels, and contained tables.

Contracts is also read in every language the site ships, at 390px and 360px: no
element may run past the viewport, whatever face the host sets the text in.
"""

from __future__ import annotations

import functools
import http.server
import json
import os
from pathlib import Path
import sys
import threading

from cityscroll_browser import Page, sync_playwright


ROOT = Path(__file__).parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "test" / "functional" / "assets"))
from ci_waits import (  # noqa: E402
    wait_for_app_ready,
    wait_for_function,
    wait_for_locator,
    wait_for_near_you_geography_map,
)
from detail_panel_fixture import (  # noqa: E402
    DETAIL_SELECTOR,
    DetailPanelPrecondition,
    require_attachment_fixture,
    require_measured_fixture,
    wait_for_detail_panel_settled,
)
from i18n_fixtures import install_routes  # noqa: E402
from tools.local_site_server import QuietHandler  # noqa: E402
from fixture_clock import pin_fixture_clock  # noqa: E402

BASE = os.environ.get("CROL_BASE", "")
MOBILE_CONTRACTS_LIST_NO_ROWS = json.loads(
    (ROOT / "test" / "fixtures" / "mobile_contracts_list_no_rows.json").read_text()
)
VIEWPORT = MOBILE_CONTRACTS_LIST_NO_ROWS["viewport"]
SURFACES = (
    # The root is a neutral topic entry; Contracts is covered on its canonical
    # document route so this fixture waits for the intended source-backed list.
    (
        "contracts",
        MOBILE_CONTRACTS_LIST_NO_ROWS["route"].lstrip("/"),
        MOBILE_CONTRACTS_LIST_NO_ROWS["selector"],
    ),
    (
        "people + organizations",
        "browse/people/",
        "[data-browse-concept='people'] [data-civic-object-kind='community-board']",
    ),
    # Topic SPA lenses live under index.html; site root `/` is the Near You shell.
    ("property", "index.html#property", "#propertyfeed .fcard"),
    ("rules", "index.html#rules", "#rulesfeed .fcard"),
    ("meetings", "index.html#meetings", "#meetingsfeed .fcard"),
    # Map-first mobile Near you: geography shell and Map surface ready before Records.
    ("near you", "near-you/", "#near-geo-heading, [data-near-surface='map'], .near-geo-workspace"),
    ("following", "following/", "[data-following-preview-form]"),
    ("rule detail", "index.html#notice/20260714029", ".rule-phase-stepper"),
    ("reader action", "index.html#notice/20260701099", "#noticeview .panel"),
)

CONTRACTS_LANGUAGE_WIDTHS = (390, 360)
# Faces differ by host: the Linux faces set the Bengali sort label half again as
# wide as the macOS faces do (110px against 74px). Larger type in the sort row
# stands in for a wider face, so the result does not depend on the host.
WIDER_FACE = (
    "#tab-money .lens-sort label{font-size:16px!important}"
    "#tab-money .lens-sort select{font-size:20px!important}"
)
PAST_THE_VIEWPORT = """() => {
  const width = document.documentElement.clientWidth;
  const name = node => node.tagName.toLowerCase() + (node.id ? '#' + node.id : '')
    + (node.classList.length ? '.' + node.classList[0] : '');
  // A box that scrolls or clips its own content keeps that content off the page edge.
  const contained = node => {
    for (let up = node.parentElement; up && up !== document.body; up = up.parentElement) {
      if (getComputedStyle(up).overflowX !== 'visible') return true;
    }
    return false;
  };
  const past = [];
  for (const node of document.querySelectorAll('body *')) {
    const box = node.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    // Wholly outside is how the skip link is parked; scrollWidth below catches the rest.
    const crosses = (box.left < -1 && box.right > 0) || (box.right > width + 1 && box.left < width);
    if (crosses && !contained(node)) past.push([name(node), Math.round(box.left), Math.round(box.right)]);
  }
  return {
    width,
    scrollWidth: document.documentElement.scrollWidth,
    past: past.slice(0, 12),
    count: document.querySelector('#rescount')?.textContent || '',
  };
}"""


def rendered_target_failures(page: Page) -> list[dict]:
    return page.evaluate(
        """() => {
          const selector = [
            'button:not([disabled])',
            'input:not([disabled]):not([type="hidden"])',
            'select:not([disabled])',
            'textarea:not([disabled])',
            'summary',
            'a.act',
            '.lc-step-help[tabindex="0"]'
          ].join(',');
          const rendered = el => {
            const style = getComputedStyle(el), rect = el.getBoundingClientRect();
            const closed = el.closest('details:not([open])');
            if (closed && !closed.querySelector(':scope > summary')?.contains(el)) return false;
            return style.display !== 'none' && style.visibility !== 'hidden'
              && rect.width > 0 && rect.height > 0;
          };
          return [...document.querySelectorAll(selector)].filter(rendered).flatMap(el => {
            const rect = el.getBoundingClientRect();
            if (rect.width >= 43.5 && rect.height >= 43.5) return [];
            return [{
              tag: el.tagName.toLowerCase(), id: el.id,
              cls: String(el.className || '').slice(0, 90),
              text: String(el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 90),
              width: Math.round(rect.width * 10) / 10,
              height: Math.round(rect.height * 10) / 10,
            }];
          });
        }"""
    )


def open_near_you_directory_list(page: Page) -> None:
    """Reveal borough-grouped area links behind the searchable directory disclosure."""
    disclosure = page.locator("[data-geography-directory-list] > summary")
    if disclosure.count() == 0:
        return
    details = page.locator("[data-geography-directory-list]")
    if details.count() > 0 and details.first.get_attribute("open") is not None:
        return
    disclosure.first.click()
    wait_for_function(
        page,
        """() => Boolean(document.querySelector("[data-geography-directory-list]")?.open)""",
        label="Near you area directory open",
    )


def assert_mobile_surface(page: Page, name: str) -> None:
    metrics = page.evaluate(
        """() => ({
          innerWidth,
          clientWidth: document.documentElement.clientWidth,
          scrollWidth: document.documentElement.scrollWidth,
          viewport: document.querySelector('meta[name="viewport"]')?.content || '',
        })"""
    )
    assert metrics["innerWidth"] == 360, (name, metrics)
    assert metrics["scrollWidth"] <= metrics["clientWidth"] + 1, (name, metrics)
    assert "width=device-width" in metrics["viewport"], (name, metrics)
    failures = rendered_target_failures(page)
    assert not failures, f"{name}: touch targets below 44px: {failures[:12]}"
    if page.locator("header.document-mast").count():
        assert_hub_header_and_language(page, name)
    else:
        # The app shell keeps its own masthead, with the language select beside the title.
        collision = page.evaluate(
            """() => {
              const a = document.querySelector('.lang-switcher').getBoundingClientRect();
              const b = document.querySelector('.cr-title').getBoundingClientRect();
              return !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
            }"""
        )
        assert not collision, f"{name}: language selector overlaps the masthead title at 360px"


def assert_hub_header_and_language(page: Page, name: str) -> None:
    """The brand and nav links never overlap, and the language control fits the phone.

    The control lives in the footer. A notice opened inside the app shell instead shows
    the shell's own control in the strip below the header.
    """
    layout = page.evaluate(
        """() => {
          const box = el => {
            const r = el.getBoundingClientRect();
            return {
              label: (el.getAttribute('aria-label') || el.textContent).trim(),
              left: r.left, right: r.right, top: r.top, bottom: r.bottom,
              width: r.width, height: r.height,
            };
          };
          const mast = document.querySelector('header.document-mast');
          const language = document.querySelector('footer .document-language')
            || document.querySelector('body.notice-route .notice-language-slot .lang-switcher');
          return {
            width: document.documentElement.clientWidth,
            brand: box(mast.querySelector('.document-brand')),
            links: [...mast.querySelectorAll('.document-nav a')].map(box),
            language: language && box(language),
            select: language?.querySelector('select') && box(language.querySelector('select')),
          };
        }"""
    )
    assert len(layout["links"]) == 5, (name, layout["links"])
    header = [layout["brand"], *layout["links"]]
    assert layout["language"], f"{name}: no language control in the footer or the notice strip"
    placed = [*header, layout["language"]]
    for index, first in enumerate(placed):
        for second in placed[index + 1:]:
            apart = (
                first["right"] <= second["left"] or first["left"] >= second["right"]
                or first["bottom"] <= second["top"] or first["top"] >= second["bottom"]
            )
            assert apart, f"{name}: header or language control overlap at 360px: {first} {second}"
    for link in layout["links"]:
        assert link["width"] >= 43.5 and link["height"] >= 43.5, f"{name}: header link below 44px: {link}"
    for item in [*placed, *([layout["select"]] if layout["select"] else [])]:
        assert item["left"] >= 0 and item["right"] <= layout["width"] + 1, (
            f"{name}: item runs past the 360px viewport: {item}"
        )


def assert_contracts_fit_in_every_language(browser, base: str) -> int:
    """Contracts with its rows and count painted: nothing runs past a phone's edge.

    Its own context, so the language chosen here does not follow the visit into
    the checks after it. Returns how many language, width and face states it read.
    """
    context = browser.new_context(
        viewport={"width": CONTRACTS_LANGUAGE_WIDTHS[0], "height": VIEWPORT["height"]}, has_touch=True
    )
    pin_fixture_clock(context)
    page = context.new_page()
    install_routes(page)
    route, _, fragment = MOBILE_CONTRACTS_LIST_NO_ROWS["route"].lstrip("/").partition("#")
    languages = ["en"]
    too_wide: list[dict] = []
    states = 0
    for language in languages:
        page.goto(f"{base}{route}?lang={language}#{fragment}", wait_until="domcontentloaded", timeout=30_000)
        wait_for_locator(
            page.locator(MOBILE_CONTRACTS_LIST_NO_ROWS["selector"]).first,
            timeout=45_000,
            label=f"contracts rows in {language}",
        )
        # The sort label in the language's own words: its dictionary loaded and was applied.
        wait_for_function(
            page,
            """code => document.documentElement.lang === code
              && Boolean(STRINGS[code]?.sort_label)
              && document.querySelector('label[for="sort"]')?.textContent === STRINGS[code].sort_label""",
            arg=language,
            label=f"contracts language {language} applied",
        )
        if language == "en":
            languages.extend(page.evaluate("() => window.SHIPPING_LANGS"))
            assert len(languages) >= 11, languages
        for face in ("host", "wider"):
            if face == "wider":
                page.add_style_tag(content=WIDER_FACE)
            for width in CONTRACTS_LANGUAGE_WIDTHS:
                page.set_viewport_size({"width": width, "height": VIEWPORT["height"]})
                wait_for_function(
                    page,
                    "width => innerWidth === width",
                    arg=width,
                    label=f"contracts layout at {width}px",
                )
                found = page.evaluate(PAST_THE_VIEWPORT)
                where = {"language": language, "face": face, **found}
                assert found["count"], f"contracts result count is not painted: {where}"
                if found["scrollWidth"] > found["width"] + 1 or found["past"]:
                    too_wide.append(where)
                states += 1
    context.close()
    # Every state is read before failing, so one run names each language that is too wide.
    assert not too_wide, f"contracts runs past the viewport in {len(too_wide)} of {states} states: {too_wide}"
    return states


def install_and_measure_table(page: Page) -> dict:
    """Render the attachment-table fixture and measure it in one evaluation.

    The Money lens owns #detail and repaints it whenever one of its own async
    loads resolves, which clears anything injected there. Installing the
    fixture and measuring it in separate calls therefore races that repaint:
    the fixture can be gone by the time the measurement runs, and the
    measurement then dereferences a missing element. Everything after the
    module import runs on one synchronous turn, so a repaint cannot land
    between rendering the fixture and reading its geometry.

    The settle wait ahead of it closes the remaining window: the route's own
    render can still land during the module import, and the surface assertions
    that follow the measurement read the panel again on later turns. Waiting
    for the route to finish repainting means both are looking at the fixture.
    A shell that never arrives, or markup that does not render, is reported as
    a named precondition carrying the URL rather than as an opaque page error.
    """
    wait_for_detail_panel_settled(page)
    outcome = page.evaluate(
        """async ({selector}) => {
          const detail = document.querySelector(selector);
          if (!detail) {
            return {measured: false, reason: 'panel-absent', url: location.href,
                    title: document.title};
          }
          const mod = await import('./attachment_tables_ui.mjs');
          detail.innerHTML = mod.attachmentTablesHTML({
            tables_status: 'ok',
            tables_preview: 'Species and timber volume',
            extracted_tables: [{
              caption: 'Forest products',
              headers: ['Species', 'Sawtimber (MBF)', 'Pulp (cords)', 'Percent of sawtimber'],
              rows: [
                ['Red Oak', '91.6', '28', '49%'],
                ['White Ash', '41.1', '18', '22%'],
              ],
            }],
          }, {t: key => key});
          const root = detail.querySelector('.attachment-tables');
          if (!root) {
            return {measured: false, reason: 'fixture-markup-missing', url: location.href,
                    title: document.title};
          }
          root.open = true;
          const body = detail.querySelector('.attachment-tables-body');
          const head = detail.querySelector('.attachment-table th[tabindex]');
          if (!body || !head) {
            return {measured: false, reason: 'fixture-body-missing', url: location.href,
                    title: document.title};
          }
          return {
            measured: true,
            url: location.href,
            contained: body.scrollWidth > body.clientWidth,
            headHeight: head.getBoundingClientRect().height,
            documentOverflow: document.documentElement.scrollWidth - innerWidth,
          };
        }""",
        {"selector": DETAIL_SELECTOR},
    )
    return require_measured_fixture(outcome)


def measure_contained_attachment_table(page: Page) -> dict:
    """Measure containment, and assert the mobile surface the table is part of.

    The surface assertions run on later turns than the atomic measurement, so
    they need the fixture to still be there to mean anything. Establishing it
    and asserting against it is therefore one unit: a panel the route repainted
    is a precondition to re-establish, not a layout result. Layout assertions
    (AssertionError) propagate on the first attempt; only a named
    DetailPanelPrecondition is re-established, once, with a printed receipt.
    """
    attempts = 2
    for attempt in range(1, attempts + 1):
        try:
            metrics = install_and_measure_table(page)
            require_attachment_fixture(page, "before the attachment-table surface assertions")
            assert_mobile_surface(page, "attachment table")
            return metrics
        except DetailPanelPrecondition as precondition:
            if attempt >= attempts:
                raise
            print(
                f"DETAIL_FIXTURE_REPLACED the contract detail panel was repainted after "
                f"the fixture settled; re-establishing once ({precondition})",
                flush=True,
            )
    raise AssertionError("unreachable fixture measurement loop")


def run(base: str) -> int:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        context = browser.new_context(viewport=VIEWPORT, has_touch=True)
        pin_fixture_clock(context)
        page = context.new_page()
        install_routes(page)

        for name, route, ready in SURFACES:
            page.goto(f"{base}{route}", wait_until="domcontentloaded", timeout=30_000)
            wait_for_locator(
                page.locator(ready).first,
                timeout=45_000,
                label=f"{name} mobile surface",
            )
            wait_for_function(
                page,
                "() => document.readyState !== 'loading'",
                label=f"{name} mobile document settled",
            )
            assert_mobile_surface(page, name)

            if name == "people + organizations":
                contract = page.evaluate(
                    """() => ({
                      concept: document.querySelector('[data-browse-concept="people"]')?.dataset.browseConcept,
                      communityBoards: document.querySelectorAll('[data-civic-object-kind="community-board"]').length,
                      communityBoardPeople: document.querySelectorAll('[data-civic-object-kind="community-board-person"]').length,
                      communityBoardCommittees: document.querySelectorAll('[data-civic-object-kind="community-board-committee"]').length,
                      organizationOption: Boolean(document.querySelector('#people-organizations-type option[value="agency"]')),
                      institutionOption: Boolean(document.querySelector('#people-organizations-institution option[value="city-council"]')),
                      examsGuideVisible: (() => {
                        const guide = document.querySelector('#career-guide');
                        return Boolean(guide && guide.getClientRects().length);
                      })(),
                    })"""
                )
                assert contract["concept"] == "people", contract
                assert contract["communityBoards"] > 0, contract
                assert contract["organizationOption"], contract
                assert contract["institutionOption"], contract
                assert not contract["examsGuideVisible"], contract

            if name == "near you":
                # The address-first page has no map until a place is chosen.
                # The older shell still settles the geography map first.
                address_first = page.locator("#near-map-enhanced, [data-near-surface-panel='map']").count() == 0
                if address_first:
                    wait_for_locator(
                        page.locator("form.near-geo-search"),
                        label="Near you address search",
                    )
                    assert "near you" in (page.locator("#near-geo-heading").inner_text() or "").lower()
                    assert page.locator("#near-area-list a").count() == 0
                    assert page.locator("[data-near-surface='records']").count() == 0
                else:
                    # Map enhancement rewrites the Areas directory after data-enhanced
                    # flips. Wait for the page's settle signal before opening it.
                    wait_for_near_you_geography_map(page)
                    contract = page.evaluate(
                        """() => ({
                          heading: (document.querySelector('#near-geo-heading')?.textContent || '').trim(),
                          areaCount: document.querySelectorAll('.near-area-list a[data-geography-key], .near-area-list a[data-map-area]').length,
                          enhanced: document.querySelector('[data-near-you-root]')?.dataset.enhanced,
                          surface: document.querySelector('[data-near-you-root]')?.dataset.nearSurface
                            || document.querySelector('[data-near-you-root]')?.dataset.nearMobileSurface
                            || null,
                          mapState: document.querySelector('[data-near-you-root]')?.dataset.nearGeographyMapState || null,
                          layerCount: Number(document.querySelector('[data-near-you-root]')?.dataset.nearGeographyLayerCount || 0),
                          mapVisible: getComputedStyle(document.querySelector('[data-near-surface-panel="map"]')||document.body).display !== 'none',
                          recordsHidden: getComputedStyle(document.querySelector('[data-near-surface-panel="records"]')||document.body).display === 'none',
                        })"""
                    )
                    assert "near you" in contract["heading"].lower(), contract
                    assert contract["areaCount"] > 0, contract
                    assert contract["enhanced"] == "true", contract
                    # Enhanced mobile defaults to Map; secondary views remain available
                    # through the compact entry disclosure.
                    if contract["enhanced"] == "true":
                        assert contract["mapVisible"], contract
                        assert contract["recordsHidden"], contract
                        open_near_you_directory_list(page)
                        wait_for_locator(
                            page.locator(".near-area-list a").first,
                            label="Near you map area link",
                        )
                        entry_disclosure = page.locator(".near-entry-secondary > summary")
                        if entry_disclosure.count() > 0:
                            entry_disclosure.first.click()
                        records_switch = page.locator("[data-near-surface='records']")
                        assert records_switch.count() > 0, contract
                        records_switch.first.click()
                        wait_for_locator(
                            page.locator(".near-results[data-results-count], #near-results-heading").first,
                            label="Near you records surface",
                        )
                        assert page.evaluate(
                            """() => getComputedStyle(document.querySelector('[data-near-surface-panel="records"]')).display !== 'none'"""
                        )
                        records = page.evaluate(
                            """() => ({
                              count: Number(document.querySelector('.near-results')?.dataset.resultsCount || 0),
                              ids: [...document.querySelectorAll('.near-results [data-record-id]')].map(el => el.dataset.recordId),
                            })"""
                        )
                        assert len(records["ids"]) == len(set(records["ids"])), records
                        assert len(records["ids"]) <= records["count"], records
                        if len(records["ids"]) < records["count"]:
                            assert page.locator(".near-results-more a").count() == 1, records
                    else:
                        open_near_you_directory_list(page)
                        wait_for_locator(
                            page.locator(".near-area-list a").first,
                            label="Near you area link",
                        )

            if name == "rule detail":
                phase_buttons = page.locator(".rule-phase-stepper .lc-step")
                assert phase_buttons.count() >= 3
                tops = phase_buttons.evaluate_all(
                    "els => els.map(el => Math.round(el.getBoundingClientRect().top))"
                )
                assert len(set(tops)) == len(tops), f"phase chain still wraps horizontally: {tops}"

        page.goto(f"{base}index.html#money", wait_until="domcontentloaded", timeout=30_000)
        wait_for_app_ready(page)
        wait_for_locator(page.locator("#list .row").first, label="attachment fixture source row")
        table_metrics = measure_contained_attachment_table(page)
        assert table_metrics["contained"], table_metrics
        assert table_metrics["headHeight"] >= 43.5, table_metrics
        assert table_metrics["documentOverflow"] <= 1, table_metrics

        page.goto(f"{base}index.html#property", wait_until="domcontentloaded", timeout=30_000)
        wait_for_locator(page.locator("#property-domain-intro"), label="property domain intro")
        page.locator("#property-domain-intro").evaluate(
            """el => el.insertAdjacentHTML('beforeend', `
              <ol class="lc-stepper" aria-label="Example phase disclosure">
                <li><span class="lc-step lc-step-help" tabindex="0"
                  aria-label="Auction or request for proposals"
                  title="Auction or request for proposals">BID</span></li>
              </ol>`)
            """
        )
        help_step = page.locator(".lc-step-help[title]").first
        help_step.focus()
        disclosure = help_step.evaluate(
            "el => getComputedStyle(el, '::after').content.replace(/^['\"]|['\"]$/g, '')"
        )
        assert disclosure and disclosure != "none", "abbreviated phase has no tap/focus disclosure"

        context.close()

        no_js = browser.new_context(viewport=VIEWPORT, has_touch=True, java_script_enabled=False)
        pin_fixture_clock(no_js)
        no_js_page = no_js.new_page()
        no_js_page.goto(f"{base}near-you/", wait_until="domcontentloaded", timeout=30_000)
        if no_js_page.locator("#near-area-list a").count() == 0:
            wait_for_locator(
                no_js_page.locator("form.near-geo-search"),
                label="Near you no-JavaScript address search",
            )
        else:
            open_near_you_directory_list(no_js_page)
            wait_for_locator(
                no_js_page.locator(".near-area-list a").first,
                label="Near you no-JavaScript area link",
            )
        assert_mobile_surface(no_js_page, "near you without JavaScript")
        no_js_contract = no_js_page.evaluate(
            """() => ({
              count: Number(document.querySelector('.near-results')?.dataset.resultsCount || 0),
              ids: [...document.querySelectorAll('.near-results [data-record-id]')].map(el => el.dataset.recordId),
              bags: [...document.querySelectorAll('.near-special-records [data-bag]')].map(el => el.dataset.bag),
              controlsHidden: [...document.querySelectorAll('.js-only')].every(el => el.hidden),
            })"""
        )
        assert len(no_js_contract["ids"]) == len(set(no_js_contract["ids"])), no_js_contract
        assert len(no_js_contract["ids"]) <= no_js_contract["count"], no_js_contract
        if len(no_js_contract["ids"]) < no_js_contract["count"]:
            assert no_js_page.locator(".near-results-more a").count() == 1, no_js_contract
        # Address-first entry has no citywide, virtual, or unlocated bags.
        # The older map shell still publishes those three.
        if no_js_page.locator(".near-special-records [data-bag]").count() == 0:
            assert no_js_page.locator("form.near-geo-search").is_visible()
            assert no_js_contract["bags"] == [], no_js_contract
            assert no_js_contract["ids"] == [], no_js_contract
        else:
            assert no_js_contract["bags"] == ["citywide", "virtual", "unlocated"], no_js_contract
        assert no_js_contract["controlsHidden"], no_js_contract

        no_js_page.goto(f"{base}following/", wait_until="domcontentloaded", timeout=30_000)
        wait_for_locator(
            no_js_page.locator("[data-following-preview-form]"),
            label="Following no-JavaScript preview form",
        )
        assert_mobile_surface(no_js_page, "following without JavaScript")
        following_contract = no_js_page.evaluate(
            """() => ({
                scopeCount: Number(document.querySelector('[data-scope-count]')?.dataset.scopeCount || 0),
                previewRows: document.querySelectorAll('[data-following-preview-panel] [data-record-id]').length,
                criteriaMethod: document.querySelector('[data-following-preview-form]')?.method,
              primaryActionLabel: document.querySelector('[data-following-subscribe-submit]')?.textContent?.trim(),
              quietPrompt: /Get an email when something changes/.test(
                document.querySelector('[data-following-panel="create"]')?.textContent || ''
              ),
              hasSubscribeForm: Boolean(document.querySelector('[data-following-subscribe-form]')),
              journey: document.querySelector('[data-following-root]')?.dataset.followingJourney || '',
              topicValues: [...document.querySelectorAll('[data-following-sentence-topic] option')].map(el => el.value),
              placeValues: [...document.querySelectorAll('[data-following-sentence-place] option')].map(el => el.value),
              lensSelects: document.querySelectorAll('select[name="lens"]').length,
              sectionOrder: [...document.querySelectorAll('#your-following, #create, #packs')]
                .map(el => el.id),
              layout: document.querySelector('[data-following-root]')?.dataset.followingLayout || '',
            })"""
        )
        assert following_contract["scopeCount"] == following_contract["previewRows"], following_contract
        assert following_contract["primaryActionLabel"] == "Start alert", following_contract
        assert following_contract["criteriaMethod"] == "get", following_contract
        assert following_contract["quietPrompt"], following_contract
        assert following_contract["hasSubscribeForm"], following_contract
        assert following_contract["journey"] == "choose", following_contract
        assert len(following_contract["topicValues"]) >= 5, following_contract
        assert "money" in following_contract["topicValues"], following_contract
        assert len(following_contract["placeValues"]) >= 5, following_contract
        assert "" in following_contract["placeValues"], following_contract
        assert "Queens" in following_contract["placeValues"], following_contract
        assert following_contract["lensSelects"] == 0, following_contract
        # Create leads; saved watches are secondary (not a fixed top invariant).
        assert following_contract["sectionOrder"] == ["create", "your-following", "packs"], following_contract
        assert following_contract["layout"] == "browse", following_contract
        no_js.close()
        language_states = assert_contracts_fit_in_every_language(browser, base)
        browser.close()
        return language_states


def main() -> None:
    global BASE
    server = None
    thread = None
    try:
        if not BASE:
            handler = functools.partial(QuietHandler, directory=str(ROOT / "site"))
            server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            BASE = f"http://127.0.0.1:{server.server_port}/"
        language_states = run(BASE)
        print(
            "OK mobile viewport: 360px overflow, touch targets, phase disclosure, table containment, "
            f"and Contracts inside the viewport in {language_states} language, width and face states"
        )
    finally:
        if server:
            server.shutdown()
            if thread:
                thread.join(timeout=5)
            server.server_close()


if __name__ == "__main__":
    main()
