#!/usr/bin/env python3
"""Guard the CityScroll canonical-domain contract and deliberate exceptions."""
from __future__ import annotations

from pathlib import Path
import re
import sys
from xml.etree import ElementTree


ROOT = Path(__file__).resolve().parents[2]
SITE_ROOT = ROOT / "site"
PAGES = [
    ("index.html", "https://cityscroll.org/"),
    ("api.html", "https://cityscroll.org/api.html"),
    ("data.html", "https://cityscroll.org/data.html"),
    ("stats.html", "https://cityscroll.org/stats.html"),
]
SITEMAP_PAGES = [page for page in PAGES if page[0] not in {"data.html"}]
PROMOTED_DOCUMENTS = [
    "https://cityscroll.org/now/",
    "https://cityscroll.org/near-you/",
    "https://cityscroll.org/following/",
    "https://cityscroll.org/browse/",
    "https://cityscroll.org/browse/contracts/",
    "https://cityscroll.org/browse/people/",
    "https://cityscroll.org/browse/staffing/",
    "https://cityscroll.org/browse/exams/",
    "https://cityscroll.org/browse/zoning/",
    "https://cityscroll.org/browse/property/",
    "https://cityscroll.org/browse/rules/",
    "https://cityscroll.org/browse/meetings/",
    "https://cityscroll.org/guide/",
    "https://cityscroll.org/guide/start/explore-housing-across-city-records/",
    "https://cityscroll.org/guide/start/trace-a-notice-to-the-duty-behind-it/",
    "https://cityscroll.org/guide/start/trace-an-award-and-keep-the-trail/",
    "https://cityscroll.org/guide/how-to/find-and-narrow-records/",
    "https://cityscroll.org/guide/how-to/follow-a-search/",
    "https://cityscroll.org/guide/how-to/follow-a-community-board/",
    "https://cityscroll.org/guide/how-to/put-dates-in-your-calendar/",
    "https://cityscroll.org/guide/how-to/read-a-land-use-projects-next-step/",
    "https://cityscroll.org/guide/how-to/check-the-evidence-behind-a-connection/",
    "https://cityscroll.org/guide/how-to/look-at-records-as-of-a-day/",
    "https://cityscroll.org/guide/how-to/collect-records-and-export-them/",
    "https://cityscroll.org/guide/understand/what-a-public-record-tells-you/",
    "https://cityscroll.org/guide/understand/how-records-are-connected/",
    "https://cityscroll.org/guide/understand/dates-and-missing-information/",
    "https://cityscroll.org/guide/understand/flags-and-historical-patterns/",
    "https://cityscroll.org/guide/reference/glossary/",
    "https://cityscroll.org/guide/reference/controls-and-outputs/",
    "https://cityscroll.org/guide/reference/sources-and-coverage/",
    "https://cityscroll.org/leads/",
    "https://cityscroll.org/leads/comment-under-7-days",
    "https://cityscroll.org/leads/notice-and-checkbook-amounts",
    "https://cityscroll.org/leads/two-award-methods",
    "https://cityscroll.org/leads/registered-before-solicitation",
    "https://cityscroll.org/leads/paid-over-the-limit",
    "https://cityscroll.org/leads/paid-long-after-end",
    "https://cityscroll.org/leads/reversed-and-repaid",
    "https://cityscroll.org/leads/vendor-connections",
    "https://cityscroll.org/leads/one-bidder",
    "https://cityscroll.org/leads/loser-then-subcontractor",
    "https://cityscroll.org/leads/20000-dollar-orders",
    "https://cityscroll.org/leads/leased-lots-no-owner",
    "https://cityscroll.org/leads/sold-before-the-lease",
    "https://cityscroll.org/leads/landlord-also-owner",
    "https://cityscroll.org/leads/leased-and-vacant",
    "https://cityscroll.org/leads/leased-with-hazard-violations",
    "https://cityscroll.org/leads/child-care-unsafe-building",
    "https://cityscroll.org/leads/child-care-expired-permit",
    "https://cityscroll.org/leads/nonprofit-owns-leased-lot",
    "https://cityscroll.org/leads/nonprofit-government-grants",
    "https://cityscroll.org/leads/lobbying-and-awards",
    "https://cityscroll.org/leads/former-managers-as-principals",
    "https://cityscroll.org/leads/landlords-who-lobby",
    "https://cityscroll.org/leads/lobbied-before-the-lease",
    "https://cityscroll.org/leads/paid-while-ordered-vacated",
    "https://cityscroll.org/leads/donors-with-agency-contracts",
    "https://cityscroll.org/leads/missing-subcontractors",
    "https://cityscroll.org/leads/repeat-renewals",
    "https://cityscroll.org/leads/capital-project-delays",
    "https://cityscroll.org/leads/exclusion-lists",
    "https://cityscroll.org/leads/audit-follow-up",
    "https://cityscroll.org/leads/short-deadlines",
    "https://cityscroll.org/leads/bid-document-changes",
    "https://cityscroll.org/leads/retroactive-registration",
    "https://cityscroll.org/leads/awards-without-competition",
    "https://cityscroll.org/leads/concentrated-markets",
    "https://cityscroll.org/leads/contracted-housing-hazard-violations",
    "https://cityscroll.org/leads/contracted-site-in-aep",
    "https://cityscroll.org/leads/holding-entity-violation-concentration",
    "https://cityscroll.org/leads/pending-contract-value-jump",
    "https://cityscroll.org/leads/land-use-applicants-with-city-business",
    "https://cityscroll.org/leads/campaign-donations-by-employer",
    "https://cityscroll.org/leads/former-managers-on-deeds",
    "https://cityscroll.org/oversight/registered-value-growth/",
    "https://cityscroll.org/oversight/days-to-first-payment/",
    "https://cityscroll.org/oversight/solicitations-without-a-resolution/",
    "https://cityscroll.org/oversight/planned-procurements/",
    "https://cityscroll.org/oversight/payments-after-the-end-date/",
    "https://cityscroll.org/oversight/large-registered-increases/",
    "https://cityscroll.org/oversight/prequalified-list-awards/",
    "https://cityscroll.org/oversight/technology-and-consulting/",
    "https://cityscroll.org/oversight/emergency-contract-length/",
    "https://cityscroll.org/oversight/mwbe-payment-share/",
    "https://cityscroll.org/oversight/payments-by-month/",
    "https://cityscroll.org/oversight/spending-categories/",
    "https://cityscroll.org/capital-projects/",
    "https://cityscroll.org/mta-contracts/",
    "https://cityscroll.org/leads/questions/",
    "https://cityscroll.org/data-health/",
]
RETIRED_DESTINATIONS = {
    "data.html": "https://cityscroll.org/api.html#upstream",
}
CANONICAL_DYNAMIC_PATH_ROUTES = (
    "cityscroll.org/near-you*",
    "cityscroll.org/following*",
    "cityscroll.org/prefs*",
)
API_DOCUMENT_URL = re.compile(
    r"https://api\.cityscroll\.org/"
    r"(?:near-you(?=[?/\"'#]|$)|prefs(?=[?/\"'#]|$)|"
    r"following(?!/personal(?:[?/\"'#]|$))(?=[?/\"'#]|$))"
)


def attribute(source: str, tag_pattern: str, name: str) -> str | None:
    match = re.search(tag_pattern, source)
    return match.group(1) if match else None


def main() -> None:
    failures: list[str] = []

    for filename, expected in PAGES:
        source = (SITE_ROOT / filename).read_text()
        document_url = RETIRED_DESTINATIONS.get(filename, expected)
        canonical = attribute(source, r'<link rel="canonical" href="([^"]+)">', "canonical")
        og_url = attribute(source, r'<meta property="og:url" content="([^"]+)">', "og:url")
        og_image = attribute(source, r'<meta property="og:image" content="([^"]+)">', "og:image")
        if canonical != document_url:
            failures.append(f"{filename}: canonical is {canonical!r}, expected {document_url!r}")
        if og_url != document_url:
            failures.append(f"{filename}: og:url is {og_url!r}, expected {document_url!r}")
        if og_image != "https://cityscroll.org/assets/brand/cityscroll-social-card.png":
            failures.append(f"{filename}: og:image does not use cityscroll.org")
        robots = "noindex,follow" if filename in RETIRED_DESTINATIONS else "index,follow"
        if f'<meta name="robots" content="{robots}">' not in source:
            failures.append(f"{filename}: missing {robots} robots metadata")

    robots = (SITE_ROOT / "robots.txt").read_text()
    if "Sitemap: https://cityscroll.org/sitemap.xml" not in robots or "crol-list.org" in robots:
        failures.append("robots.txt: sitemap must use only cityscroll.org")

    sitemap_path = SITE_ROOT / "sitemap.xml"
    try:
        root = ElementTree.parse(sitemap_path).getroot()
        locations = [
            node.text for node in root.findall("{http://www.sitemaps.org/schemas/sitemap/0.9}url/"
                                               "{http://www.sitemaps.org/schemas/sitemap/0.9}loc")
        ]
    except ElementTree.ParseError as error:
        failures.append(f"sitemap.xml: invalid XML ({error})")
        locations = []
    expected_locations = [SITEMAP_PAGES[0][1], *PROMOTED_DOCUMENTS, *[expected for _, expected in SITEMAP_PAGES[1:]]]  # Source: canonical page contracts above.
    if locations != expected_locations:
        failures.append("sitemap.xml: page set or ordering differs from the canonical page contract")
    if any(not location.startswith("https://cityscroll.org") for location in locations):
        failures.append("sitemap.xml: every URL must use cityscroll.org")

    for path in sorted(SITE_ROOT.rglob("*.html")):
        source = path.read_text(encoding="utf-8")
        for href in re.findall(r'<a\b[^>]*\bhref="([^"]+)"', source, re.I):
            if API_DOCUMENT_URL.search(href):
                failures.append(
                    f"{path.relative_to(ROOT)}: reader document link exposes api.cityscroll.org ({href})"
                )

    # Runtime link builders can bypass committed HTML, so reject literal API-host
    # document destinations in the public site source too. The personal endpoint
    # remains a background data request, not a reader navigation destination.
    for path in sorted(SITE_ROOT.rglob("*")):
        if path.suffix not in {".html", ".js", ".mjs"}:
            continue
        source = path.read_text(encoding="utf-8")
        if API_DOCUMENT_URL.search(source):
            failures.append(
                f"{path.relative_to(ROOT)}: public source mints an API-host document URL"
            )

    if (SITE_ROOT / "CNAME").read_text().strip() != "cityscroll.org":
        failures.append("CNAME: must identify the Cloudflare Pages production origin")

    cors = (ROOT / "worker/src/lib/cors.mjs").read_text()
    if '? (origin || "https://cityscroll.org")' not in cors:
        failures.append("worker CORS: default public origin must be cityscroll.org")
    for origin in ("https://cityscroll.org", "https://crol-list.org"):
        if origin not in cors:
            failures.append(f"worker CORS: missing {origin} origin contract")
    usage = (ROOT / "worker/src/usage.mjs").read_text()
    if 'ALLOW.has(origin) ? origin : "https://cityscroll.org"' not in usage:
        failures.append("worker CORS: usage fallback origin must be cityscroll.org")
    api_page = (SITE_ROOT / "api.html").read_text()
    if 'href="https://api.cityscroll.org/property-locations"' not in api_page:
        failures.append("API docs: Property location JSON link must use api.cityscroll.org")

    wrangler = (ROOT / "worker/wrangler.toml").read_text()
    for hostname in (
        "api.cityscroll.org", "api.crol-list.org",
    ):
        if hostname not in wrangler:
            failures.append(f"worker routes: missing {hostname}")
    retired_beta_alias = "".join(("api-beta.", "crol", "-", "list", ".org"))
    if retired_beta_alias in wrangler:
        failures.append("worker routes: retired api-beta compatibility host must stay out of wrangler.toml")
    if "api-beta.cityscroll.org" in wrangler:
        failures.append("worker routes: retired beta Worker host must stay out of wrangler.toml")
    if "[env.beta]" in wrangler:
        failures.append("worker routes: retired Wrangler beta environment must stay out of wrangler.toml")
    for route in CANONICAL_DYNAMIC_PATH_ROUTES:
        if route not in wrangler:
            failures.append(f"worker routes: missing bounded canonical route {route}")
    if 'CONFIRM_BASE = "https://api.cityscroll.org"' not in wrangler:
        failures.append("worker routes: production confirmation links must mint on cityscroll.org")
    for sender in ("alerts@cityscroll.org", "feedback@cityscroll.org", "subscribe@crol-list.org"):
        if sender not in wrangler:
            failures.append(f"email scope: {sender} missing — alerts@ and feedback@ use cityscroll.org; subscribe@ remains on crol-list.org until inbound routing is migrated")
    if not re.search(r'ALERTS_FROM\s*=\s*"[^"]*alerts@cityscroll\.org', wrangler):
        failures.append("email scope: ALERTS_FROM must send from alerts@cityscroll.org")
    if re.search(r'ALERTS_FROM\s*=\s*"[^"]*alerts@crol-list\.org', wrangler):
        failures.append("email scope: alerts@crol-list.org must not be the live ALERTS_FROM value")
    # Subscriber Reply-To retains its compatibility default independently of operator routing.
    if 'ALERTS_REPLY_TO = "alerts@crol-list.org"' not in wrangler:
        failures.append("email scope: ALERTS_REPLY_TO must keep human replies on alerts@crol-list.org (still-routable)")

    mirror = (ROOT / "worker/src/mirror.mjs").read_text()
    if 'const ORIGIN = "https://crol-list.org";' not in mirror:
        failures.append("mirror: compatibility origin must remain crol-list.org")
    # Site failover must be the stamped deploy host, not raw repository source (source keeps
    # merge-stable __I18N_ASSET_VERSION__ tokens). Field case 2026-07-30.
    if 'const SITE_FALLBACK_ORIGIN = "https://cityscroll.pages.dev/";' not in mirror:
        failures.append("mirror: site failover must use the stamped cityscroll.pages.dev artifact")
    if 'const REPOSITORY_FALLBACK_ORIGIN = "https://raw.githubusercontent.com/cityscroll/cityscroll-app/main/";' not in mirror:
        failures.append("mirror: public repository-document failover seam is missing")
    if 'redirect: "manual"' not in mirror:
        failures.append("mirror: origin fetches must not auto-follow redirects back to CityScroll")
    if "redirectedToMirror(originResponse)" not in mirror:
        failures.append("mirror: missing explicit redirect-loop failover")
    if "fetchFallback" not in mirror:
        failures.append("mirror: stamped site failover must follow same-origin pretty-URL redirects")

    feed = (ROOT / "worker/src/lib/feed.mjs").read_text()
    if "https://cityscroll.org/notices/" not in feed:
        failures.append("feeds: new item links must use cityscroll.org")
    if "UID:${escIcs(it.id)}@crol-list" not in feed:
        failures.append("calendar: persistent UID namespace changed")
    if "tag:crol-list.org,2026:" not in feed:
        failures.append("Atom: persistent entry namespace changed")

    architecture = (ROOT / "docs/architecture.md").read_text()
    for phrase in (
        "cityscroll.org",
        "alerts@cityscroll.org",
        "301",
        "crol-list.org",
    ):
        if phrase not in architecture:
            failures.append(f"architecture: missing public domain fact {phrase!r}")

    if failures:
        print("canonical-domain gate FAILED:", file=sys.stderr)
        for failure in failures:
            print(f"  {failure}", file=sys.stderr)
        raise SystemExit(1)
    print("canonical-domain gate OK — site, API, redirects, and stable identifiers")


if __name__ == "__main__":
    main()
