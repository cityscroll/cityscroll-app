"""Specimen selection for Land Map functional proofs, derived from the live render.

Which project is a multi-lot anchor, a single-lot exact point, or carries no marker at all
moves with every data refresh: the Default Land snapshot is a rotating 40-row window, not a
fixed set of ids. These helpers read the already-rendered Map/List DOM for a specimen that
satisfies the needed shape right now, rather than pinning an id a later refresh can quietly
invalidate. Call them after the page has reached the Land Map's ready state.

When every visible List row has a marker (a refresh that resolves every parcel), the no-marker
path still has to be exercised. Then the helpers mask the point of the first marked rows, by
rewriting the projection response the page fetches, and record the same rows as unmapped in the
independent expectation, so the page and the expectation describe one deterministic fixture. A
test installs `install_point_masking` on every page it opens; with nothing masked it does nothing,
so live data with unmarked rows is used as it is.
"""

from __future__ import annotations

import json
import re
from urllib.parse import quote, urlsplit

import land_map_expectations


def land_record_path(project_id: str) -> str:
    """The project record route every Land List card and map marker links to."""
    return f"/projects/{quote(project_id, safe='')}/"


def wait_for_land_record(page, project_id: str, timeout: int = 20_000) -> None:
    """Wait until the browser has followed a link to the project's record page.

    The record page is rendered at the edge, so the static test server answers it with 404;
    the address the browser reached is what this proves.
    """
    path = land_record_path(project_id)
    page.wait_for_url(lambda url: urlsplit(url).path == path, timeout=timeout)


def open_retained_land_detail(page, base: str, project_id: str) -> None:
    """Open the retained application's in-place detail for one project.

    The record route sends an id it cannot serve here, so this is the detail a resident still
    reaches when the record page is unavailable.
    """
    page.goto(f"{base.rstrip('/')}/app/#land/{quote(project_id, safe='')}",
              wait_until="domcontentloaded", timeout=45_000)
    page.wait_for_function("() => document.body.dataset.appReady === 'true'", timeout=45_000)
    page.wait_for_function(
        "(id) => (document.getElementById('ldetail') || {}).innerHTML?.includes(id)",
        arg=project_id, timeout=30_000)


def find_marker_by_method(page, method: str) -> str:
    """The first (by id, sorted) rendered marker using the given placement method."""
    ids = page.evaluate(
        """(method) => [...document.querySelectorAll('#land-map-panel .land-map-marker')]
          .filter((el) => el.dataset.landMapMethod === method)
          .map((el) => el.dataset.landMapProject)
          .sort()""",
        method,
    )
    assert ids, f"no rendered marker currently uses placement method {method!r}"
    return ids[0]


def find_unmapped_project_id(page) -> str:
    """The first (by id, sorted) List row the Map drew no marker for."""
    ids = _unmapped_ids(page)
    if not ids:
        _mask_marked_rows(page, 1)
        ids = _unmapped_ids(page)
    assert ids, "no List row lacks a marker even after masking one"
    return ids[0]


def find_project_with_parcel_outline(page) -> str:
    """The first exact single-lot marker that, once selected, paints a parcel outline.

    Not every single_bbl_centroid project also carries a retained tax-lot shape, so this
    selects by clicking through live candidates (sorted) rather than assuming the method
    attribute alone guarantees one.
    """
    ids = page.evaluate(
        """() => [...document.querySelectorAll('#land-map-panel .land-map-marker')]
          .filter((el) => el.dataset.landMapPrecision === 'exact')
          .map((el) => el.dataset.landMapProject)
          .sort()"""
    )
    assert ids, "no rendered marker currently carries exact precision"
    for project_id in ids:
        page.locator(f'[data-land-map-project="{project_id}"][role="button"]').click()
        try:
            page.wait_for_selector(
                f'.land-map-parcel-outline[data-land-map-project="{project_id}"]', timeout=4_000)
            return project_id
        except Exception:
            continue
    raise AssertionError(f"none of the exact-precision specimens {ids} currently paint a parcel outline")


def find_unmapped_project_ids(page, count: int) -> list[str]:
    """The first `count` (by id, sorted) List rows the Map drew no marker for."""
    ids = _unmapped_ids(page)
    if len(ids) < count:
        _mask_marked_rows(page, count - len(ids))
        ids = _unmapped_ids(page)
    assert len(ids) >= count, f"needed {count} unmapped specimens, only {len(ids)} are currently unmapped"
    return ids[:count]


# --- deterministic no-marker fixture -------------------------------------------------------

PROJECTION_URL = re.compile(r"/data/land_project_map_points\.json(\?.*)?$")
MASKED_PROJECT_IDS: list[str] = []


def _masking_handler(route) -> None:
    response = route.fetch()
    document = response.json()
    for project_id in MASKED_PROJECT_IDS:
        if project_id in document.get("points", {}):
            del document["points"][project_id]
            document.setdefault("unmapped", {})[project_id] = {
                "status": "source_missing", "reason": "exact_bbl_missing_centroid"}
    headers = {key: value for key, value in response.headers.items()
               if key.lower() not in ("content-length", "content-encoding")}
    route.fulfill(response=response, body=json.dumps(document), headers=headers)


def install_point_masking(page) -> None:
    """Serve the projection with the masked rows unmapped. A no-op while nothing is masked."""
    if MASKED_PROJECT_IDS:
        page.route(PROJECTION_URL, _masking_handler)


def _wait_ready(page) -> None:
    page.wait_for_function("() => document.body.dataset.appReady === 'true'", timeout=45_000)
    page.locator("#llist .row").first.wait_for(state="visible", timeout=45_000)
    page.wait_for_selector('#land-map-panel[data-land-map-state="ready"]', timeout=30_000)


def _unmapped_ids(page) -> list[str]:
    return page.evaluate(
        """() => {
          const mapped = new Set([...document.querySelectorAll(
            '#land-map-panel [data-land-map-project]')].map((el) => el.dataset.landMapProject));
          return [...document.querySelectorAll('#llist a[href*="/projects/"]')]
            .map((a) => decodeURIComponent((a.getAttribute('href').split('/projects/')[1] || '').split('/')[0]))
            .filter((id) => id && !mapped.has(id))
            .sort();
        }"""
    )


def _mask_marked_rows(page, need: int) -> None:
    """Mask `need` marked List rows and reload so the page shows them unmapped.

    The rows taken are the last (by id, sorted) marked ones that are not the first marker of any
    placement method or of exact precision, so the specimens the other finders select from the
    live render stay marked.
    """
    marked = page.evaluate(
        """() => {
          const markers = [...document.querySelectorAll('#land-map-panel .land-map-marker')]
            .map((el) => ({ id: el.dataset.landMapProject, method: el.dataset.landMapMethod,
                            precision: el.dataset.landMapPrecision }))
            .sort((a, b) => String(a.id).localeCompare(String(b.id)));
          const keep = new Set();
          for (const key of ['method', 'precision']) {
            const seen = new Set();
            for (const marker of markers) {
              if (!seen.has(marker[key])) { seen.add(marker[key]); keep.add(marker.id); }
            }
          }
          const mapped = new Set(markers.map((marker) => marker.id));
          return [...document.querySelectorAll('#llist a[href*="/projects/"]')]
            .map((a) => decodeURIComponent((a.getAttribute('href').split('/projects/')[1] || '').split('/')[0]))
            .filter((id) => id && mapped.has(id) && !keep.has(id))
            .sort()
            .reverse();
        }"""
    )
    assert len(marked) >= need, f"needed {need} marked rows to mask, the List has {len(marked)}"
    for project_id in marked[:need]:
        MASKED_PROJECT_IDS.append(project_id)
        projection = land_map_expectations.POINT_PROJECTION
        projection["points"].pop(project_id, None)
        projection.setdefault("unmapped", {})[project_id] = {
            "status": "source_missing", "reason": "exact_bbl_missing_centroid"}
    install_point_masking(page)
    page.reload(wait_until="domcontentloaded")
    _wait_ready(page)
