#!/usr/bin/env python3
"""Generate one hermetic Playwright regression test per public demo-link entry."""

from __future__ import annotations

import functools
from contextlib import contextmanager
import csv
import json
import os
import pathlib
import re
import sys
import threading
import unittest
from datetime import datetime, timedelta
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import TimeoutError as PlaywrightTimeoutError
from cityscroll_browser import sync_playwright


ROOT = pathlib.Path(__file__).parents[2]
sys.path.insert(0, str(ROOT / "tools" / "lib"))
from procurement_browse_population import read_browse_population  # noqa: E402

MANIFEST = json.loads((ROOT / "site" / "demo" / "demo-links.json").read_text())
with (ROOT / "docs" / "url-migration-map.csv").open(newline="") as migration_file:
    DEMO_ROUTE_TARGETS = {
        row["link_class"].removeprefix("public demo: "): row["new_pattern"]
        for row in csv.DictReader(migration_file)
        if row["link_class"].startswith("public demo: ")
    }
BASE = os.environ.get("CROL_BASE", "")


def spa_entry(base: str = "") -> str:
    """Topic SPA document. Site root `/` is the Near You shell."""
    root = (base or BASE or "http://127.0.0.1/").rstrip("/")
    return f"{root}/index.html"


def app_entry(base: str = "") -> str:
    """Retained application document, published at the canonical /app/ directory."""
    root = (base or BASE or "http://127.0.0.1/").rstrip("/")
    return f"{root}/app/index.html"


LEGACY_LAND_HASH = re.compile(r"^#land/[^/?#]+$")


def opens_on_retained_app(entry: dict, base: str = "") -> bool:
    """True when a retired `#land/<id>` demo must open on the retained application.

    The root document forwards that fragment to `/projects/<id>/`, which only the
    Pages edge renders; it sends an id it cannot serve on to `/app/#land/<id>`.
    The local fixture server has no edge route, so a local run opens the
    retained application directly, which is where that hop lands.
    """
    if is_production_base(base or BASE):
        return False
    return bool(LEGACY_LAND_HASH.match(str(entry.get("url") or "")))
REQUESTED_ENTRY_IDS = {
    value
    for value in re.split(r"[\s,]+", os.environ.get("CROL_DEMO_LINK_IDS", "").strip())
    if value
}
MATTER_PINS = {
    "84124P0003001",
    "06820P8165KXLR002",
    "07124N0007001R001",
    "82626B0029001",
}
NOW = datetime.now()


def is_production_base(base: str) -> bool:
    """True when the contract is pointed at a public deploy, not the local fixture server."""
    value = (base or "").strip().lower()
    if not value:
        return False
    return value.startswith("https://") and "127.0.0.1" not in value and "localhost" not in value


def entry_applies(entry: dict, base: str = BASE) -> bool:
    """Select requested routes and keep deployment-ordered checks out of PR production runs."""
    if REQUESTED_ENTRY_IDS and entry.get("id") not in REQUESTED_ENTRY_IDS:
        return False
    if entry.get("productionOnly") and not is_production_base(base):
        return False
    if entry.get("localOnly") and is_production_base(base):
        return False
    if entry.get("postDeployOnly") and is_production_base(base) and entry.get("id") not in REQUESTED_ENTRY_IDS:
        return False
    return True


def iso_date(days: int, hour: int = 10) -> str:
    return (NOW + timedelta(days=days)).strftime(f"%Y-%m-%dT{hour:02d}:00:00.000")

sys.path.insert(0, str(pathlib.Path(__file__).parent / "assets"))
from i18n_fixtures import (  # noqa: E402
    CHAIN_ROWS,
    LAND_PIPELINE_ZAP_OUTCOMES,
    MEETINGS_ROWS,
    MWBE_SOLICITATION_ROW,
    NOTICE_LAND_ZAP_OUTCOMES,
    NOTICE_LAND_ZAP_SPINE_NOTICE,
    PARKS_ARCHIVE_AWARD,
    ZAP_ROWS,
    install_routes,
)


UPCOMING_HEARING = {
    "request_id": "future-parks",
    "source_section": "Public Hearings and Meetings",
    "agency": "Parks and Recreation",
    "notice_type": "Public Hearing",
    "title": "Parks concession hearing",
    "event_date": iso_date(30),
    "published_at": iso_date(-10, 0),
    "decides": "A parks concession",
    "affects": [],
    "affected_area": {
        "scope": "unlocated",
        "boroughs": [],
        "neighborhoods": [],
        "community_districts": [],
        "addresses": [],
    },
    "venue": {"mode": "virtual", "building": "", "address": None},
    "participation": {"links": [], "emails": [], "phones": []},
    "source_url": "https://a856-cityrecord.nyc.gov/RequestDetail/future-parks",
    "description": "Parks concession hearing",
}

PAST_IDA_HEARING = {
    "request_id": "20250227021",
    "start_date": iso_date(-45, 0),
    "event_date": iso_date(-30),
    "agency_name": "Industrial Development Agency",
    "type_of_notice_description": "Public Hearing",
    "section_name": "Public Hearings and Meetings",
    "short_title": "IDA March 20th, 2025 Public Hearing Notice",
    "additional_description_1": "Industrial Development Agency public hearing.",
}

CANNONSVILLE_EXTRACT = (
    "New York City Department of Environmental Protection\n"
    "Bureau of Water Supply - Natural Resources Division\n"
    "CARPENTERS EDDY EAST\n"
    "Forest Management Project # 5116\n"
    "NOTICE OF PROJECT AVAILABILITY\n"
    "Description: The City of New York will sell an estimated 187 MBF of hardwood "
    "sawtimber and 89 cords of hardwood pulp through Carpenters Eddy East Forest "
    "Management Project #5116 in the Cannonsville watershed basin."
)

CANNONSVILLE_NOTICE = {
    "request_id": "20240515016",
    "start_date": "2024-05-15T00:00:00.000",
    "agency_name": "Environmental Protection",
    "type_of_notice_description": "Property Disposition",
    "section_name": "Property Disposition",
    "short_title": "Cannonsville watershed basin timber sale",
    "additional_description_1": "Sale of standing timber in the Cannonsville watershed basin.",
    "n_documents": 1,
    "attachments": [{
        "request_id": "20240515016",
        "document_id": "37470",
        "title": "Description, maps, and volume report",
        "url": "https://a856-cityrecord.nyc.gov/Search/GetFile?sectionId=3&requestId=20240515016&requestStatus=Archived&documentId=37470",
        "content_type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "bytes": None,
        "source": "portal",
        "text_status": "ok",
        "text_method": "docx_xml",
        "text_preview": "New York City Department of Environmental Protection · Bureau of Water Supply - Natural Resources Division · CARPENTERS EDDY EAST · Forest Management Project # 5116…",
        "extracted_text": CANNONSVILLE_EXTRACT,
    }],
}

CANNONSVILLE_ATTACHMENTS = {
    "request_id": "20240515016",
    "n_attachments": 1,
    "n_with_text": 1,
    "attachments": [{
        "request_id": "20240515016",
        "document_id": "37470",
        "title": "Description, maps, and volume report",
        "url": "https://a856-cityrecord.nyc.gov/Search/GetFile?sectionId=3&requestId=20240515016&requestStatus=Archived&documentId=37470",
        "content_type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "bytes": None,
        "source": "portal",
        "text_status": "ok",
        "text_method": "docx_xml",
        "text_preview": "New York City Department of Environmental Protection · Bureau of Water Supply - Natural Resources Division · CARPENTERS EDDY EAST · Forest Management Project # 5116…",
        "extracted_text": CANNONSVILLE_EXTRACT,
    }],
    # T3 precomputed edges (mirrors site/data/attachment_related_notices.json for hermetic demos).
    "related_by_attachment": {
        "schema": "cityscroll.attachment_related.v1",
        "request_id": "20240515016",
        "method": "hashed_ngram_tfidf_v0",
        "architecture": "precomputed_related_edges",
        "related": [
            {
                "request_id": "20230612007",
                "score": 0.5855,
                "title": "Ashokan reservoir lands — standing timber harvest",
                "section": "Property Disposition",
                "basis": "attachment_text_similarity",
            },
            {
                "request_id": "20210908014",
                "score": 0.4513,
                "title": "Pepacton basin forest management — pulp and sawtimber",
                "section": "Property Disposition",
                "basis": "attachment_text_similarity",
            },
        ],
    },
}

# Prime-win sub-outreach demo (award_prime_goal side-car → #nsuboutreach).
# source: City Record award 20231222103 / HNTB CORPORATION (characterization fixture).
HNTB_AWARD_NOTICE = {
    "request_id": "20231222103",
    "start_date": "2023-12-22T00:00:00.000",
    "agency_name": "Design and Construction",
    "type_of_notice_description": "Award",
    "section_name": "Procurement",
    "short_title": "Construction Management Services",
    "pin": "07123E0076001",
    "vendor_name": "HNTB CORPORATION",
    "contract_amount": "4020000",
    "category_description": "Construction/Construction Services",
    "additional_description_1": "Award of construction management services.",
}

HNTB_AWARD_LIFECYCLE = {
    "ok": True,
    "pin": "07123E0076001",
    "pin_strategy": "exact",
    "assembly_version": 4,
    "timeline": [
        {
            "stage": "award",
            "status": "matched",
            "detail": {
                "request_id": "20231222103",
                "vendor": "HNTB CORPORATION",
                "amount": 4020000,
                "date": "2023-12-22",
            },
        }
    ],
    "award_prime_goal": {
        "schema": "cityscroll.award_prime_goal.v1",
        "method": "award_prime_goal_v1",
        "method_version": "1.0.0",
        "request_id": "20231222103",
        "notice_type": "Award",
        "eligible": True,
        "prime": {
            "display_name": "HNTB CORPORATION",
            "stem": "HNTB",
            "subject_ref": "vendor:name:hntb",
            "mwbe_category": None,
            "sources": ["city-record"],
        },
        "agency": {
            "display_name": "Design and Construction",
            "canonical_id": "ddc",
            "canonical_name": "Design and Construction",
            "subject_ref": "agency:ddc",
            "source": "city-record",
        },
        "dollars": {
            "amount": 4020000,
            "source": "city-record",
            "basis": "contract_amount",
        },
        "industry_chips": [
            {
                "key": "construction_construction_services",
                "label": "Construction/Construction Services",
                "source": "city-record",
                "field": "category_description",
            }
        ],
        "subcontract_goal": {
            "status": "not_published",
            "class": "not_published",
            "goals": None,
            "goal_percent": None,
            "remaining_percent": None,
        },
        "possible_subcontract_window": {
            "status": "open_candidate",
            "basis": "award_or_registration_with_prime",
            "has_prime": True,
            "has_dollars": True,
            "goal_data": "honest_absent",
        },
        "pin": "07123E0076001",
        "contract_id": None,
    },
}


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_args: object) -> None:
        pass


def install_demo_routes(page) -> None:
    money_snapshot = json.loads((ROOT / "site" / "data" / "money_resident_snapshot.json").read_text())
    money_rows = {
        str(row.get("request_id", "")): row
        for row in money_snapshot.get("rows", [])
        if row.get("request_id")
    }
    money_rows[str(MWBE_SOLICITATION_ROW["request_id"])] = MWBE_SOLICITATION_ROW
    money_rows[str(HNTB_AWARD_NOTICE["request_id"])] = HNTB_AWARD_NOTICE
    money_rows[str(PARKS_ARCHIVE_AWARD["request_id"])] = PARKS_ARCHIVE_AWARD
    for pin in MATTER_PINS:
        for index, row in enumerate(CHAIN_ROWS, start=1):
            resident_row = {**row, "pin": pin, "request_id": f"demo-{index}-{pin}"}
            money_rows[str(resident_row["request_id"])] = resident_row
    money_snapshot["rows"] = list(money_rows.values())
    money_snapshot["count"] = len(money_snapshot["rows"])

    meetings_snapshot = {
        "schema": "cityscroll.shared-meeting-read-model.v1",
        "generated_at": iso_date(0),
        "rows": [*MEETINGS_ROWS, UPCOMING_HEARING, PAST_IDA_HEARING, NOTICE_LAND_ZAP_SPINE_NOTICE],
    }

    def fixed(body):
        return lambda route: route.fulfill(
            status=200, content_type="application/json", body=json.dumps(body),
        )

    def local_bounded_procurement_query(route) -> None:
        """Keep local demo runs on the same bounded query contract as deploys.

        The Pages build creates this artifact in a gitignored directory. A plain
        checkout therefore serves the legacy full-row fallback, whose intentional
        complete-read contract does not apply the URL query before the first page
        paints. A search target far down that full list then looks permanently
        missing to this gate. Preserve a real filterable query projection for the
        local fixture server without changing the application fallback behavior.
        """
        if is_production_base(BASE):
            route.fallback()
            return
        response = route.fetch()
        if response.ok:
            route.fulfill(response=response)
            return
        browse = read_browse_population(ROOT / "site" / "data" / "procurement_browse_rows.json")
        rows = browse.get("rows", []) if isinstance(browse, dict) else []
        query_fields = (
            "procurement_id", "canonical_href", "procurement_stages", "primary_stage",
            "request_id", "start_date", "due_date", "agency_name", "short_title", "pin",
            "contract_id", "contract_amount", "vendor_name", "selection_method_description",
            "category_description", "type_of_notice_description", "source_system",
            "method_family", "procurement_category", "coverage_state", "additional_description_1",
            "project_id", "project_name",
        )
        manifest = {
            "schema": "cityscroll.procurement_browse_query.v1",
            "version": 1,
            "source_model_schema": browse.get("source_model_schema") if isinstance(browse, dict) else None,
            "generated_at": browse.get("generated_at") if isinstance(browse, dict) else None,
            "source_model_fingerprint": "demo-links-tracked-browse-fixture-v1",
            "query_fields": query_fields,
            "query_rows": [
                {field: row[field] for field in query_fields if field in row}
                for row in rows
            ],
            "row_count": len(rows),
            # The gate only needs the first filterable page. Hydration may fall
            # back to the complete tracked payload, exactly as production does
            # when a shard is unavailable.
            "shards": [],
            "row_shard_by_id": {},
        }
        route.fulfill(
            status=200,
            content_type="application/json",
            body=json.dumps(manifest),
        )

    def worker(route) -> None:
        path = urlparse(route.request.url).path
        query = parse_qs(urlparse(route.request.url).query)
        if path == "/hearings":
            route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps({"hearings": [UPCOMING_HEARING]}),
            )
        elif path == "/attachment-metadata" and (query.get("id") or [""])[0] == "20240515016":
            route.fulfill(status=200, content_type="application/json", body=json.dumps(CANNONSVILLE_ATTACHMENTS))
        elif path == "/contract-lifecycle" and (query.get("id") or [""])[0] == "20231222103":
            # Prime-win sub-outreach demo: hermetic award_prime_goal side-car.
            route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps(HNTB_AWARD_LIFECYCLE),
            )
        elif path == "/zap-outcomes":
            # Notice-level land spine demo: hermetic full record for Timbale Terrace.
            project_id = (query.get("id") or [""])[0]
            if project_id == "2022M0258":
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps(NOTICE_LAND_ZAP_OUTCOMES),
                )
                return
            if project_id == "2024Q0292":
                route.fulfill(
                    status=200,
                    content_type="application/json",
                    body=json.dumps(LAND_PIPELINE_ZAP_OUTCOMES),
                )
                return
            # Land detail always requests this. Abort-or-hang races the 12s workerFetch
            # budget (and a fallback host) and keeps the outcomes spinner up past the
            # old 15s assert. Fulfill a fast unmatched shell so the spinner clears;
            # demo assertions still require the fixture project name on the detail.
            route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps({"ok": True, "record": None}),
            )
        else:
            route.fallback()

    def city_data(route) -> None:
        query = parse_qs(urlparse(route.request.url).query)
        where = " ".join(query.get("$where", []))
        keyword = " ".join(query.get("$q", []))
        if REQUESTED_ENTRY_IDS == {"notice-cannonsville-attachment"}:
            route.fulfill(status=200, content_type="application/json", body=json.dumps([CANNONSVILLE_NOTICE]))
            return
        exact_pin = re.search(r"\bpin='([^']+)'", where)
        exact_request = re.search(r"\brequest_id='([^']+)'", where)
        if exact_request and exact_request.group(1) == "20240515016":
            route.fulfill(status=200, content_type="application/json", body=json.dumps([CANNONSVILLE_NOTICE]))
        elif exact_request and exact_request.group(1) == "20231222103":
            route.fulfill(status=200, content_type="application/json", body=json.dumps([HNTB_AWARD_NOTICE]))
        elif "agency_name='Parks and Recreation'" in where and "type_of_notice_description='Award'" in where:
            route.fulfill(status=200, content_type="application/json", body=json.dumps([PARKS_ARCHIVE_AWARD]))
        elif exact_pin and exact_pin.group(1) in MATTER_PINS:
            pin = exact_pin.group(1)
            rows = [
                {**row, "pin": pin, "request_id": f"demo-{index}-{pin}"}
                for index, row in enumerate(CHAIN_ROWS, start=1)
            ]
            route.fulfill(status=200, content_type="application/json", body=json.dumps(rows))
        elif keyword.upper() == "IDA" and "event_date <" in where:
            route.fulfill(status=200, content_type="application/json", body=json.dumps([PAST_IDA_HEARING]))
        else:
            route.fallback()

    def zap_projects(route) -> None:
        """Honor exact project_id SoQL so #land/<id> deep links select the right row."""
        query = parse_qs(urlparse(route.request.url).query)
        where = " ".join(query.get("$where", []))
        match = re.search(r"project_id='([^']+)'", where)
        if match:
            project_id = match.group(1)
            rows = [row for row in ZAP_ROWS if row.get("project_id") == project_id]
            route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps(rows),
            )
            return
        route.fulfill(
            status=200,
            content_type="application/json",
            body=json.dumps(ZAP_ROWS),
        )

    page.route("https://api.cityscroll.org/**", worker)
    page.route("https://api.crol-list.org/**", worker)
    page.route("https://cityscroll-worker.crol-worker.workers.dev/**", worker)
    page.route("https://data.cityofnewyork.us/resource/dg92-zbpx.json*", city_data)
    # Newest route wins over install_routes' unfiltered ZAP_ROWS fixture.
    page.route("https://data.cityofnewyork.us/resource/hgx4-8ukb.json*", zap_projects)
    # Resident demos exercise the same static snapshots as production rather than
    # relying on the retired City Record/ZAP query stubs above.
    page.route("**/data/money_resident_snapshot.json", fixed(money_snapshot))
    page.route("**/data/shared_meeting_read_model.json", fixed(meetings_snapshot))
    # Keep a fresh checkout deterministic: deploy artifacts are gitignored, but
    # non-default Contracts demos still need the real bounded query projection.
    page.route("**/data/procurement_browse_query.json", local_bounded_procurement_query)
    if not is_production_base(BASE):
        # The deployed Worker serves this view from R2. The offline Pages
        # artifact contains the HTML and fragment only. Use dates on both sides
        # of the demo cutoff so the real browser filter has records to project.
        parks_path = "/agencies/parks-and-recreation/"
        page.route(f"**{parks_path}relationships-data.json", fixed({
            "schema": "cityscroll.agency_relationships_data.v1",
            "subject_ref": "agency:id:parks-and-recreation",
            "view": {
                "kind": "agency-constellation",
                "id": "parks-and-recreation",
                "path": parks_path,
                "categories": [{
                    "id": "meetings",
                    "label": "Meetings",
                    "status": "matched",
                    "count": 2,
                    "items": [
                        {"id": "fixture-before-cutoff", "label": "Earlier parks hearing", "date": "2024-05-31"},
                        {"id": "fixture-after-cutoff", "label": "Later parks hearing", "date": "2024-06-02"},
                    ],
                }],
            },
        }))


def visible_locator(page, expected: dict):
    locator = page.locator(expected["selector"])
    if expected.get("text"):
        locator = locator.filter(has_text=expected["text"])
    return locator


def wait_for_demo_route_ready(page, entry: dict, timeout_ms: int) -> None:
    """Wait for the owning document's completion signal after navigation.

    SPA routes set ``data-app-route`` before boot and then publish
    ``data-app-ready`` after the initial route is applied. Edge-rendered agency
    documents intentionally have no SPA boot, so DOMContentLoaded is their
    complete readiness boundary. Only routes whose target is populated by the
    dynamic Land or Contracts path need the extra barrier; other valid hybrid
    documents retain their existing target waits.
    """
    if entry.get("id") != "agency-edge-provenance-parks" and not is_slow_land_entry(entry):
        return
    page.wait_for_function(
        """() => {
            const body = document.body;
            if (!body || document.readyState === 'loading') return false;
            if (body.dataset.appReady === 'true') return true;
            // Static edge-rendered documents do not boot the SPA. Their parsed
            // main landmark is the completed document boundary.
            return body.dataset.appRoute !== 'true' && Boolean(document.querySelector('main'));
        }""",
        timeout=timeout_ms,
    )


# Land/zoning detail hydrates GET /zap-outcomes on select. Cold edge builds have been
# measured at ~12–17s ("Loading decision documents and outcomes…"), so a flat 15s
# wait_for races that spinner and flakes every merge-group candidate. Wait out the
# known-slow load rather than weakening the assertions.
#
# Property list hydrates GET /property-locations (client workerFetch budget 12s) then
# paints #assettabs + #propertyfeed. On production CI runners a cold edge miss or
# shared-session re-fetch can exceed a flat 15s and time out waiting for asset chips
# (property-honest-location-fallback / scenario-legal-compliance) even when the live
# contract is healthy — measured 2026-08-03 against cityscroll.org.
DEFAULT_WAIT_MS = 15_000
SLOW_LAND_WAIT_MS = 30_000
SLOW_PROPERTY_WAIT_MS = 30_000
DEFAULT_GOTO_MS = 30_000
SLOW_LAND_GOTO_MS = 45_000
SLOW_PROPERTY_GOTO_MS = 45_000
SLOW_LAND_ENTRY_IDS = frozenset({
    "scenario-neighborhood",
    "land-pipeline-hearing-logistics",
})
SLOW_LAND_FEATURES = frozenset({
    "scenario-neighborhood",
    "land-pipeline-hearing-logistics",
})
SLOW_PROPERTY_ENTRY_IDS = frozenset({
    "property-honest-location-fallback",
    "property-brooklyn-sites",
    "scenario-legal-compliance",
})
SLOW_PROPERTY_FEATURES = frozenset({
    "property-location-fallback",
    "scenario-legal-compliance",
})


def is_slow_land_entry(entry: dict) -> bool:
    """True for demo routes that hit the Land list + detail (zap-outcomes) cold path."""
    return entry.get("id") in SLOW_LAND_ENTRY_IDS or entry.get("feature") in SLOW_LAND_FEATURES


def is_slow_property_entry(entry: dict) -> bool:
    """True for Property list routes that wait on /property-locations + asset tab paint."""
    return (
        entry.get("id") in SLOW_PROPERTY_ENTRY_IDS
        or entry.get("feature") in SLOW_PROPERTY_FEATURES
        or str(entry.get("url") or "").startswith("#property")
    )


def entry_wait_ms(entry: dict) -> int:
    if is_slow_land_entry(entry):
        return SLOW_LAND_WAIT_MS
    if is_slow_property_entry(entry):
        return SLOW_PROPERTY_WAIT_MS
    return DEFAULT_WAIT_MS


def entry_goto_ms(entry: dict) -> int:
    if is_slow_land_entry(entry):
        return SLOW_LAND_GOTO_MS
    if is_slow_property_entry(entry):
        return SLOW_PROPERTY_GOTO_MS
    return DEFAULT_GOTO_MS


def wait_land_detail_ready(page, timeout_ms: int) -> None:
    """Wait for the Land cold path to finish before asserting demo targets.

    Sequence: list rows paint → detail shell (rolename) → outcomes spinner clears.
    Deterministic on both warm and cold /zap-outcomes; does not change what is asserted.
    """
    page.locator("#llist .row").first.wait_for(state="visible", timeout=timeout_ms)
    page.wait_for_function(
        """() => {
            const detail = document.querySelector('#ldetail');
            if (!detail) return false;
            // List/detail skeletons: direct-child loading only (outcomes uses a nested one).
            if (detail.querySelector(':scope > .loading, :scope > .empty.skel, :scope > .skl')) {
                return false;
            }
            if (!detail.querySelector('.rolename')) return false;
            const outcomes = detail.querySelector('#land-outcomes');
            if (!outcomes) return true;
            if (outcomes.querySelector('.loading')) return false;
            const note = outcomes.querySelector('.note');
            if (note && /loading/i.test(note.textContent || '')) return false;
            return true;
        }""",
        timeout=timeout_ms,
    )


def wait_property_explorer_ready(page, timeout_ms: int) -> None:
    """Wait for Property list cold path before asserting demo targets.

    /property-locations must return and renderPropExplorer must paint asset chips
    and feed cards (not the busyList skeleton). Asset tabs are empty until that
    paint, so chip state asserts race the fetch without this gate.
    """
    page.wait_for_function(
        """() => {
            const tabs = document.querySelector('#assettabs');
            const feed = document.querySelector('#propertyfeed');
            if (!tabs || !feed) return false;
            if (!tabs.querySelector('[data-a]')) return false;
            if (feed.querySelector('.empty.skel, .loading, .skl')) return false;
            if (!feed.querySelector('.fcard') && !feed.querySelector('.empty')) return false;
            return true;
        }""",
        timeout=timeout_ms,
    )


def wait_expected_visible(page, expected: dict, entry: dict, timeout_ms: int) -> None:
    """Wait for a visible contract target, retrying one cold document load.

    A local Pages artifact can be ready before the browser's first document has
    finished hydrating its route-specific island. One reload gives that bounded
    race a second, independent attempt; the same selector still has to become
    visible or the contract fails.
    """
    locator = visible_locator(page, expected)
    try:
        locator.first.wait_for(state="visible", timeout=timeout_ms)
        return
    except PlaywrightTimeoutError:
        page.reload(wait_until="domcontentloaded", timeout=entry_goto_ms(entry))
        wait_for_demo_route_ready(page, entry, timeout_ms)
        if is_slow_land_entry(entry):
            wait_land_detail_ready(page, timeout_ms)
        if is_slow_property_entry(entry):
            wait_property_explorer_ready(page, timeout_ms)
        visible_locator(page, expected).first.wait_for(state="visible", timeout=timeout_ms)


class DemoLinkContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        global BASE
        cls.server = None
        if not BASE:
            handler = functools.partial(QuietHandler, directory=str(ROOT / "site"))
            cls.server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
            threading.Thread(target=cls.server.serve_forever, daemon=True).start()
            BASE = f"http://127.0.0.1:{cls.server.server_port}/"
        cls.playwright = sync_playwright().start()
        cls.browser = cls.playwright.chromium.launch(headless=True)
        cls.context = cls.browser.new_context(viewport={"width": 1280, "height": 900})
        cls.page = cls.context.new_page()
        cls.page_errors = list()
        cls.page.on("pageerror", lambda error: cls.page_errors.append(str(error)))
        install_routes(cls.page)
        install_demo_routes(cls.page)
        cls.page.add_init_script("localStorage.setItem('crol_exam_how_seen_v1', '1')")

    @classmethod
    def tearDownClass(cls) -> None:
        cls.context.close()
        cls.browser.close()
        cls.playwright.stop()
        if cls.server:
            cls.server.shutdown()
            cls.server.server_close()

    def run_entry(self, entry: dict) -> None:
        page = self.page
        expectations = entry["expectations"]
        wait_ms = entry_wait_ms(entry)
        self.page_errors.clear()
        target = entry["url"].lstrip("/")
        on_retained_app = opens_on_retained_app(entry)
        if on_retained_app:
            href = f"{app_entry()}{target}"
        elif target.startswith("#"):
            href = f"{spa_entry()}{target}"
        elif not target or target == "index.html":
            href = spa_entry()
        else:
            href = f"{BASE.rstrip('/')}/{target}"
        page.goto(href, wait_until="domcontentloaded", timeout=entry_goto_ms(entry))
        # The document's marker is set only after the full app graph and the
        # initial route application have completed. This prevents assertions
        # from observing the static shell during an empty-then-populated render.
        wait_for_demo_route_ready(page, entry, wait_ms)

        if is_slow_land_entry(entry):
            wait_land_detail_ready(page, wait_ms)
        if is_slow_property_entry(entry):
            wait_property_explorer_ready(page, wait_ms)

        for expected in expectations["visible"]:
            wait_expected_visible(page, expected, entry, wait_ms)

        expected_pathname = expectations.get("pathname")
        if expected_pathname:
            page.wait_for_function("value => location.pathname === value", arg=expected_pathname, timeout=wait_ms)
            self.assertEqual(page.evaluate("location.pathname"), expected_pathname)
        elif not on_retained_app and DEMO_ROUTE_TARGETS.get(entry["id"], "").removeprefix("/") != entry["url"]:
            expected_route = DEMO_ROUTE_TARGETS[entry["id"]]
            parsed_expected = urlparse(expected_route)
            page.wait_for_function(
                "value => location.pathname === value.pathname && location.hash === value.hash",
                arg={"pathname": parsed_expected.path, "hash": f"#{parsed_expected.fragment}" if parsed_expected.fragment else ""},
                timeout=wait_ms,
            )
            parsed_actual = urlparse(page.url)
            self.assertEqual(parsed_actual.path, parsed_expected.path)
            self.assertEqual(parsed_actual.fragment, parsed_expected.fragment)
            self.assertEqual(parse_qs(parsed_actual.query), parse_qs(parsed_expected.query))
        else:
            expected_hash = expectations.get("hash", entry["url"])
            page.wait_for_function("value => location.hash === value", arg=expected_hash, timeout=wait_ms)
            self.assertEqual(page.evaluate("location.hash"), expected_hash)

        for expected in expectations["notVisible"]:
            locator = visible_locator(page, expected)
            locator.first.wait_for(state="hidden", timeout=wait_ms)
            visible_count = sum(locator.nth(index).is_visible() for index in range(locator.count()))
            self.assertEqual(
                visible_count,
                0,
                f"{entry['id']}: {expected!r} must not be visible",
            )

        for state in expectations.get("states", []):
            locator = page.locator(state["selector"]).first
            locator.wait_for(state="attached", timeout=wait_ms)
            if "attribute" in state:
                actual = locator.get_attribute(state["attribute"])
                expected_value = state["equals"]
                # Filter-chip chrome is `class="ui-filter-chip on"` today; accept token membership so a
                # future extra class token does not flake exact-string equality.
                if state["attribute"] == "class" and isinstance(expected_value, str):
                    # Token membership on the class attribute (product CSS chrome).
                    actual_class = f" {actual or ''} "
                    missing = [
                        token
                        for token in expected_value.split()
                        if token and f" {token} " not in actual_class
                    ]
                    self.assertEqual(
                        missing,
                        [],
                        f"{entry['id']}: state mismatch for {state['selector']}: "
                        f"missing class token(s) {missing} in {actual!r}",
                    )
                else:
                    self.assertEqual(
                        actual,
                        expected_value,
                        f"{entry['id']}: state mismatch for {state['selector']}",
                    )
            else:
                actual = locator.evaluate(
                    "(element, property) => element[property]",
                    state["property"],
                )
                self.assertEqual(
                    actual,
                    state["equals"],
                    f"{entry['id']}: state mismatch for {state['selector']}",
                )

        if "banner" in expectations:
            banner = expectations["banner"]
            locator = page.locator(banner["selector"])
            if banner["visible"]:
                locator.wait_for(state="visible", timeout=wait_ms)
                if banner.get("text"):
                    self.assertIn(banner["text"], locator.inner_text())
            else:
                visible_count = sum(locator.nth(index).is_visible() for index in range(locator.count()))
                self.assertEqual(visible_count, 0, f"{entry['id']}: banner must stay hidden")

        if expectations.get("focus"):
            page.wait_for_function(
                "selector => document.activeElement?.matches(selector)",
                arg=expectations["focus"],
                timeout=wait_ms,
            )
            self.assertTrue(page.locator(expectations["focus"]).first.is_visible())

        self.assertEqual(self.page_errors, [], f"{entry['id']}: page errors: {self.page_errors}")


@contextmanager
def production_search_reads(page, entry: dict):
    """Let the housing production contract read its two real Search endpoints.

    The shared offline fixtures abort both API hosts. Keep that policy for
    every other request and restore it when this entry finishes.
    """
    if entry["id"] != "semantic-search-housing" or not is_production_base(BASE):
        yield
        return
    pattern = re.compile(
        r"^https://(?:api\.cityscroll\.org|cityscroll-worker\.crol-worker\.workers\.dev)"
        r"/search(?:/candidates)?(?:\?|$)"
    )
    def allow_read(route):
        if route.request.method == "GET":
            route.continue_()
        else:
            route.fallback()
    page.route(pattern, allow_read)
    try:
        yield
    finally:
        page.unroute(pattern, allow_read)


def add_manifest_test(entry: dict) -> None:
    def generated_test(self) -> None:
        if not entry_applies(entry):
            self.skipTest(f"{entry['id']} is localOnly and BASE={BASE!r} is production")
        with production_search_reads(self.page, entry):
            self.run_entry(entry)

    name = "test_" + re.sub(r"[^a-z0-9]+", "_", entry["id"])
    generated_test.__name__ = name
    generated_test.__doc__ = entry["description"]
    setattr(DemoLinkContract, name, generated_test)


manifest_entries = MANIFEST["entries"]
if REQUESTED_ENTRY_IDS:
    known_ids = {entry["id"] for entry in manifest_entries}  # Source: site/demo/demo-links.json.
    missing_ids = REQUESTED_ENTRY_IDS - known_ids
    if missing_ids:
        raise RuntimeError(f"Unknown CROL_DEMO_LINK_IDS: {', '.join(sorted(missing_ids))}")
    manifest_entries = [entry for entry in manifest_entries if entry["id"] in REQUESTED_ENTRY_IDS]

for manifest_entry in manifest_entries:
    add_manifest_test(manifest_entry)


if __name__ == "__main__":
    unittest.main(verbosity=2)
