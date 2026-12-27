#!/usr/bin/env python3
"""Browser proof that Map markers are a rendering of the filtered List, not a second database.

Four things a source assertion cannot prove:

  1. The three counts agree in the live document: the map draws fewer projects than the List
     holds, and says so, rather than letting the marker count stand in for the total.
  2. A marker leads to the same project a List card leads to -- same id, same href, same
     detail -- so the two views never diverge on identity. Since LM-07 the marker is a
     selection control that carries that route and hands it to the selected summary, so the
     path is marker -> selection -> canonical detail; the identity asserted is unchanged.
  3. A marker says how it was placed, so a 25-lot anchor cannot read as an exact address.
  4. A project with no published point gets no marker anywhere on the canvas, and stays
     reachable through the List.
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
import sys

from cityscroll_browser import Route, sync_playwright

from land_network import isolate_land_page

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "test" / "functional" / "assets"))
from land_map_expectations import expected_counts_for_list  # noqa: E402
from land_map_specimens import (  # noqa: E402
    install_point_masking, find_marker_by_method, find_unmapped_project_id,
    land_record_path, open_retained_land_detail, wait_for_land_record,
)

BASE = os.environ.get("CROL_BASE", "http://127.0.0.1:8000/").rstrip("/")
MAP_ROUTE = "/browse/zoning/?view=map"
QUEENS_MAP_ROUTE = "/browse/zoning/?boro=Queens&view=map"
PROJECTION = "data/land_project_map_points.json"

# Resolved at runtime from the live render (see resolve_specimens) rather than pinned: which
# project is a multi-lot anchor or carries no marker at all moves with every data refresh.
MAPPED_SPECIMEN = ""
UNMAPPED_SPECIMEN = ""


def resolve_specimens(page) -> None:
    global MAPPED_SPECIMEN, UNMAPPED_SPECIMEN
    MAPPED_SPECIMEN = find_marker_by_method(page, "multi_bbl_anchor")
    UNMAPPED_SPECIMEN = find_unmapped_project_id(page)


def install_routes(page) -> None:
    """Keep the run offline and self-contained.

    `capabilities/` is served from the repository root rather than from `site/`, and the
    remote analytics and open-data origins are not part of what this proves, so they are
    stubbed rather than reached.
    """
    def capability_module(route: Route) -> None:
        name = route.request.url.split("/capabilities/", 1)[1].split("?", 1)[0]
        source = ROOT / "capabilities" / name
        if source.is_file():
            route.fulfill(status=200, content_type="text/javascript", body=source.read_text("utf-8"))
        else:
            route.fulfill(status=404, body="")

    page.route(f"{BASE}/capabilities/*", capability_module)
    page.route(
        "https://data.cityofnewyork.us/**",
        lambda route: route.fulfill(status=200, content_type="application/json", body="[]"),
    )
    install_point_masking(page)
    isolate_land_page(page, BASE)


def new_page(browser):
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    install_routes(page)
    return page


def wait_for_map(page) -> None:
    page.wait_for_function("() => document.body.dataset.appReady === 'true'", timeout=45_000)
    page.locator("#llist .row").first.wait_for(state="visible", timeout=45_000)
    page.wait_for_selector('#land-map-panel[data-land-map-state="ready"]', timeout=30_000)


def read_map(page) -> dict:
    return page.evaluate(
        """() => {
          const summary = document.getElementById('land-map-summary');
          const markers = [...document.querySelectorAll('#land-map-panel .land-map-marker')];
          const links = [...document.querySelectorAll('#land-map-panel .land-map-marker-control')];
          return {
            counts: summary ? {
              total: Number(summary.dataset.landMapTotal),
              mapped: Number(summary.dataset.landMapMapped),
              unmapped: Number(summary.dataset.landMapUnmapped),
            } : null,
            summary_text: summary ? summary.textContent.trim() : '',
            unmapped_note: (document.querySelector('.land-map-unmapped') || {}).textContent || '',
            marker_count: markers.length,
            marker_ids: markers.map((m) => m.dataset.landMapProject),
            methods: markers.map((m) => m.dataset.landMapMethod),
            precisions: markers.map((m) => m.dataset.landMapPrecision),
            links: links.map((a) => ({
              id: a.dataset.landMapProject,
              href: a.dataset.landMapHref,
              resolved: new URL(a.dataset.landMapHref, location.href).href,
              label: a.getAttribute('aria-label') || '',
            })),
            list_ids: [...document.querySelectorAll('#llist a[href*="/projects/"]')]
              .map((a) => decodeURIComponent((a.getAttribute('href').split('/projects/')[1] || '').split('/')[0]))
              .filter(Boolean),
            list_rows: document.querySelectorAll('#llist .row').length,
          };
        }"""
    )


def check_three_counts_agree(page) -> dict:
    page.goto(f"{BASE}{MAP_ROUTE}", wait_until="domcontentloaded", timeout=45_000)
    wait_for_map(page)
    state = read_map(page)
    expected = expected_counts_for_list(state["list_ids"])

    assert state["counts"] == expected, f"counts were {state['counts']}, expected {expected}"
    assert state["counts"]["mapped"] + state["counts"]["unmapped"] == state["counts"]["total"]
    # The failure this card exists to prevent.
    assert state["marker_count"] == expected["mapped"], (
        f"{state['marker_count']} markers for {expected['mapped']} mapped rows")
    assert state["marker_count"] != state["counts"]["total"], "the marker count stood in for the total"
    assert state["unmapped_note"].strip(), f"the {expected['unmapped']} unmapped projects were never mentioned"
    assert str(expected["unmapped"]) in state["unmapped_note"], state["unmapped_note"]
    assert state["list_rows"] == expected["total"], "the List count differs from its project identities"
    print("three-counts:", json.dumps(
        {"counts": state["counts"], "markers": state["marker_count"], "list_rows": state["list_rows"]},
        ensure_ascii=False))
    return state


def check_marker_and_list_share_one_identity(page, state: dict) -> None:
    assert len(state["links"]) == state["marker_count"], "a marker was drawn with no way into its project"
    ids = [link["id"] for link in state["links"]]
    assert len(set(ids)) == len(ids), "a project was marked twice"
    for link in state["links"]:
        assert land_record_path(link['id']) in link["href"], f"{link['href']} is not the canonical project route"

    specimen = next(link for link in state["links"] if link["id"] == MAPPED_SPECIMEN)
    # The same href the List card for this project offers.
    list_href = page.evaluate(
        """(id) => {
          const link = [...document.querySelectorAll('#llist a[href*="/projects/"]')]
            .find((a) => a.getAttribute('href').includes(`/projects/${id}/`));
          return link ? new URL(link.getAttribute('href'), location.href).href : null;
        }""",
        MAPPED_SPECIMEN,
    )
    assert list_href, f"the List has no card linking to {MAPPED_SPECIMEN}"
    assert specimen["resolved"] == list_href, (
        f"marker links to {specimen['resolved']} but the List card links to {list_href}")

    # Follow the marker to the project. LM-07 made activation select the marker first, so the
    # route is reached through the selected summary's canonical detail action -- the same href
    # asserted above, and the same one the List card carries: the project's record page.
    page.locator(f'.land-map-marker-control[data-land-map-project="{MAPPED_SPECIMEN}"]').click()
    page.wait_for_selector("#land-map-selected", timeout=15_000)
    page.locator(".land-map-selected-detail").click()
    wait_for_land_record(page, MAPPED_SPECIMEN)
    # The record page is edge-rendered; check the same identity on the retained detail.
    open_retained_land_detail(page, BASE, MAPPED_SPECIMEN)
    detail = page.evaluate(
        """() => {
          const el = document.getElementById('ldetail');
          const card = document.getElementById('land-item-card');
          return {
            hash: location.hash,
            hidden: card ? card.hidden : true,
            text: el ? el.textContent : '',
            html: el ? el.innerHTML : '',
          };
        }"""
    )
    assert MAPPED_SPECIMEN in detail["hash"], detail["hash"]
    assert detail["hidden"] is False, "following a marker opened no project detail"
    # Same identity twice over: the id the detail's own source links carry, and the display
    # name the marker announced.
    assert MAPPED_SPECIMEN in detail["html"], "the project detail is not this project's record"
    assert specimen["label"].split(".")[0] in detail["text"], (
        "the detail names a different project than the marker claimed")
    print("marker-identity:", json.dumps(
        {"id": MAPPED_SPECIMEN, "href": specimen["href"], "list_href": list_href, "hash": detail["hash"]},
        ensure_ascii=False))


def check_labels_name_method_and_precision(state: dict) -> None:
    assert set(state["methods"]) == {"multi_bbl_anchor", "single_bbl_centroid"}, set(state["methods"])
    assert set(state["precisions"]) == {"anchor", "exact"}, set(state["precisions"])
    assert len(state["methods"]) == state["marker_count"], "a marker was drawn with no method"

    specimen = next(link for link in state["links"] if link["id"] == MAPPED_SPECIMEN)
    label = specimen["label"]
    assert label.strip(), "the specimen marker has no accessible name"
    # The specimen's own lot count, not a literal pinned count: which multi-lot anchor is
    # first in the live catalog (and how many lots it anchors) is a property of the live
    # catalog, but a multi-lot anchor always naming its (plural) lot count is not.
    lot_count = re.search(r"Anchor point for (\d+) lots", label)
    assert lot_count, f"a multi-lot anchor does not say its lot count: {label}"
    assert int(lot_count.group(1)) > 1, f"a multi-lot anchor's count does not read as plural: {label}"
    assert "not an exact address" in label, f"an anchor claimed exactness: {label}"

    # An exact single-lot centroid must not carry the anchor's disclaimer.
    exact_id = next(link["id"] for link, precision
                    in zip(state["links"], state["precisions"]) if precision == "exact")
    exact_label = next(link["label"] for link in state["links"] if link["id"] == exact_id)
    assert "not an exact address" not in exact_label, f"an exact point was hedged: {exact_label}"
    print("labels:", json.dumps({"anchor": label, "exact": exact_label}, ensure_ascii=False))


def check_unmapped_project_is_listed_never_drawn(page, state: dict) -> None:
    assert UNMAPPED_SPECIMEN not in state["marker_ids"], "an unplaced project was given a point"
    canvas = page.evaluate(
        "() => (document.querySelector('#land-map-panel .land-map-canvas') || {}).outerHTML || ''")
    assert UNMAPPED_SPECIMEN not in canvas, "an unplaced project reached the canvas"
    if state["list_ids"]:
        assert UNMAPPED_SPECIMEN in state["list_ids"], "the unmapped project fell out of the List"
    # It is still reachable the way the List reaches it: its card links to its record page.
    if state["list_ids"]:
        card_href = page.evaluate(
            """(id) => [...document.querySelectorAll('#llist a[href*="/projects/"]')]
              .map((a) => a.getAttribute('href')).find((href) => href.includes(`/projects/${id}/`)) || null""",
            UNMAPPED_SPECIMEN,
        )
        assert card_href and land_record_path(UNMAPPED_SPECIMEN) in card_href, card_href
    open_retained_land_detail(page, BASE, UNMAPPED_SPECIMEN)
    hidden = page.evaluate("() => (document.getElementById('land-item-card') || {}).hidden")
    assert hidden is False, "the unmapped project opens no detail of its own"
    print("unmapped-handoff:", json.dumps({"id": UNMAPPED_SPECIMEN, "drawn": False, "reachable": True}))


def check_filtered_map_is_a_subset(browser, baseline: dict) -> None:
    page = new_page(browser)
    requests: list[str] = []  # accumulator (not a measured table)
    page.on("request", lambda request: requests.append(request.url))
    page.goto(f"{BASE}{QUEENS_MAP_ROUTE}", wait_until="domcontentloaded", timeout=45_000)
    wait_for_map(page)
    state = read_map(page)
    expected = expected_counts_for_list(state["list_ids"])

    assert state["counts"] == expected, f"filtered counts were {state['counts']}, expected {expected}"
    assert state["counts"]["total"] < baseline["counts"]["total"], "the borough filter did not narrow the population"
    assert state["marker_count"] <= state["counts"]["mapped"] < baseline["counts"]["mapped"], (
        "a filtered map painted the whole projection")
    assert state["counts"]["mapped"] + state["counts"]["unmapped"] == state["counts"]["total"]
    if state["list_ids"]:
        assert set(state["marker_ids"]) <= set(state["list_ids"]), "a marker sits outside the filtered rows"

    # The map is a rendering, not a publisher: one same-origin projection and nothing else.
    same_origin = [url for url in requests if url.startswith(BASE) and PROJECTION in url]
    assert same_origin, "the projection was never requested"
    for url in requests:
        assert "geosearch" not in url and "nominatim" not in url, f"runtime geocoding: {url}"
    print("filtered-subset:", json.dumps(
        {"counts": state["counts"], "markers": state["marker_count"]}, ensure_ascii=False))
    page.close()


def main() -> None:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        page = new_page(browser)
        page.goto(f"{BASE}{MAP_ROUTE}", wait_until="domcontentloaded", timeout=45_000)
        wait_for_map(page)
        resolve_specimens(page)
        state = check_three_counts_agree(page)
        check_labels_name_method_and_precision(state)
        check_marker_and_list_share_one_identity(page, state)
        page.goto(f"{BASE}{MAP_ROUTE}", wait_until="domcontentloaded", timeout=45_000)
        wait_for_map(page)
        check_unmapped_project_is_listed_never_drawn(page, read_map(page))
        page.close()
        check_filtered_map_is_a_subset(browser, state)
        browser.close()
    print("land map marker join OK")


if __name__ == "__main__":
    main()
