"""Shared six-lens browser matrix for the Browse interaction grammar gate."""

from __future__ import annotations

from dataclasses import dataclass
import re
from urllib.parse import urlparse

from playwright.sync_api import expect

from ci_waits import wait_for_locator
from i18n_fixtures import install_routes


OWNED_HOSTS = {
    "cityscroll.org",
    "www.cityscroll.org",
    "api.cityscroll.org",
    "crol-list.org",
    "www.crol-list.org",
    "api.crol-list.org",
}
# The committed open-notices snapshot includes its required handoff on this date.
# Pin the browser clock so the functional matrix does not change at the UTC boundary.
BROWSE_FIXTURE_NOW = "2026-08-31T12:00:00.000Z"
NAVIGATION_ONLY_ACTION = re.compile(
    r"^(?:open (?:notice|materials|project)|copy (?:notice )?link|watch(?: this)?(?: .*)?)$",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class Lens:
    name: str
    slug: str
    route: str
    card_selector: str
    target_path: re.Pattern[str]
    capture_selector: str
    interaction_scope: str
    preview_title: str | None = None
    preview_copy: str | None = None
    negative_card: str | None = None
    require_external_handoff: bool = True
    require_action_rail: bool = True


LENSES = (
    Lens(
        "Contracts",
        "contracts",
        "browse/contracts/",
        "#list .money-row-card",
        # Notice-backed rows keep /notices/; source-native rows keep /procurements/.
        re.compile(r"^/(?:notices|procurements)/[^/]+/?$"),
        "#list .money-row-card",
        "#list, #dactions, #detail > [data-export-class='actions']",
        "#detail a.money-detail-object-title",
        "#detail #dcopy",
    ),
    Lens(
        "People + organizations",
        "people",
        "browse/people/",
        "[data-people-organizations-list] .people-org-row",
        re.compile(r"^/(?:officials|agencies|vendors|committees|community-boards|notices)/[^/]+/?$"),
        "[data-people-organizations-list] .people-org-row",
        "[data-people-organizations-list]",
        require_external_handoff=False,
        require_action_rail=False,
    ),
    Lens(
        "Land / zoning",
        "land",
        "browse/zoning/",
        "#llist .row",
        re.compile(r"^/browse/zoning/#land/[^/]+$"),
        "#land-results-grid",
        "#llist, #land-actions, #ldetail > .actions",
        "#ldetail a.ui-object-card-title",
        "#ldetail button[data-object-card-copy]",
    ),
    Lens(
        "Rules",
        "rules",
        "browse/rules/",
        "#rulesfeed .rules-fcard",
        re.compile(r"^/notices/[^/]+/?$"),
        "#rulesfeed .rules-fcard",
        "#rulesfeed",
        negative_card=(
            "#rulesfeed .rules-fcard:not([data-process-stage='comment-open'])"
            ":not([data-process-stage='hearing'])"
        ),
        require_external_handoff=False,
        require_action_rail=False,
    ),
    Lens(
        "Meetings",
        "meetings",
        "browse/meetings/",
        "#meetingsfeed .meetings-fcard",
        re.compile(r"^/(?:meetings|notices)/[^/]+/?$"),
        "#meetingsfeed .meetings-fcard",
        "#meetingsfeed",
    ),
    Lens(
        "Exams",
        "exams",
        "browse/exams/",
        "#career-results .career-card",
        re.compile(r"^/exams/[^/]+/$"),
        "#career-results .career-card",
        "#career-results",
        negative_card="#career-results .career-card[data-status='upcoming']",
    ),
)


def _canonical_path(page, href: str) -> str:
    return page.evaluate(
        "href => { const u = new URL(href, location.origin); return u.pathname + u.search + u.hash; }",
        href,
    )


def _effective_contrast(element) -> float:
    return element.evaluate(
        """element => {
          const channels = value => (value.match(/[\\d.]+/g) || []).slice(0, 4).map(Number);
          const rgba = value => {
            const parts = channels(value);
            return [parts[0] || 0, parts[1] || 0, parts[2] || 0, parts.length > 3 ? parts[3] : 1];
          };
          const composite = (front, back) => {
            const alpha = front[3] + back[3] * (1 - front[3]);
            if (!alpha) return [255, 255, 255, 1];
            return [0, 1, 2].map(index => (
              (front[index] * front[3] + back[index] * back[3] * (1 - front[3])) / alpha
            )).concat(alpha);
          };
          let background = [255, 255, 255, 1];
          const layers = [];
          for (let node = element; node; node = node.parentElement) {
            const color = rgba(getComputedStyle(node).backgroundColor);
            if (color[3] > 0) layers.push(color);
          }
          for (let index = layers.length - 1; index >= 0; index -= 1) {
            background = composite(layers[index], background);
          }
          const foreground = composite(rgba(getComputedStyle(element).color), background);
          const luminance = color => {
            const linear = color.slice(0, 3).map(channel => {
              const normalized = channel / 255;
              return normalized <= 0.04045
                ? normalized / 12.92
                : ((normalized + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
          };
          const light = Math.max(luminance(foreground), luminance(background));
          const dark = Math.min(luminance(foreground), luminance(background));
          return (light + 0.05) / (dark + 0.05);
        }"""
    )


def open_lens(page, base: str, lens: Lens) -> None:
    install_routes(page)
    page.add_init_script(
        f"""(() => {{
          const RealDate = Date;
          const fixedNow = RealDate.parse({BROWSE_FIXTURE_NOW!r});
          class FixtureDate extends RealDate {{
            constructor(...args) {{
              if (args.length === 0) super(fixedNow);
              else super(...args);
            }}
            static now() {{ return fixedNow; }}
          }}
          FixtureDate.parse = RealDate.parse;
          FixtureDate.UTC = RealDate.UTC;
          window.Date = FixtureDate;
        }})();"""
    )
    page.goto(f"{base}{lens.route}", wait_until="domcontentloaded", timeout=45_000)
    wait_for_locator(
        page.locator(lens.card_selector).first,
        timeout=60_000,
        label=f"{lens.name} hydrated cards",
    )
    if lens.preview_title:
        wait_for_locator(
            page.locator(lens.preview_title),
            timeout=60_000,
            label=f"{lens.name} selected preview",
        )


def _assert_external_handoffs(page, lens: Lens) -> None:
    scope = f":is({lens.interaction_scope})"
    anchors = page.locator(f"{scope} a[href]")
    local_host = urlparse(page.url).hostname
    checked = 0
    for index in range(anchors.count()):
        anchor = anchors.nth(index)
        if not anchor.is_visible():
            continue
        href = anchor.get_attribute("href") or ""
        if href.startswith(("#", "/", ".", "?")):
            continue
        parsed = urlparse(href)
        is_protocol_handoff = parsed.scheme in {"mailto", "tel"}
        if not is_protocol_handoff and (
            parsed.scheme not in {"http", "https"}
            or parsed.hostname in OWNED_HOSTS
            or parsed.hostname == local_host
        ):
            continue
        label = " ".join(anchor.inner_text().split())
        assert "↗" in label, f"{lens.name}: off-site handoff lacks visible ↗: {href} ({label!r})"
        if parsed.scheme in {"http", "https"}:
            assert anchor.get_attribute("target") == "_blank", (
                f"{lens.name}: off-site handoff must open a new tab: {href}"
            )
            rel = set((anchor.get_attribute("rel") or "").split())
            assert {"noopener", "noreferrer"} <= rel, (
                f"{lens.name}: off-site handoff lacks noopener+noreferrer: {href}"
            )
        checked += 1
    if lens.require_external_handoff:
        assert checked > 0, f"{lens.name}: fixture did not exercise an off-site handoff"


def _assert_action_context(page, lens: Lens) -> None:
    scope = f":is({lens.interaction_scope})"
    rails = page.locator(
        f"{scope} .ui-object-card-action-rail, "
        f"{scope} .next-action-rail"
    )
    if lens.require_action_rail:
        assert rails.count() > 0, f"{lens.name}: fixture did not exercise a context-backed action rail"
    for index in range(rails.count()):
        rail = rails.nth(index)
        if not rail.is_visible():
            continue
        assert rail.locator(".next-action-unavailable").count() == 0, (
            f"{lens.name}: unavailable state must not create an action rail"
        )
        controls = rail.locator("a[href], button")
        has_action_or_guide = rail.locator(
            "a.ui-external-action, a.ui-action-link, .bid-guide, .next-action-guide-lead"
        ).count() > 0
        assert has_action_or_guide, f"{lens.name}: action rail has no classified action or source-backed guide"
        for control_index in range(controls.count()):
            control = controls.nth(control_index)
            label = " ".join(control.inner_text().split())
            assert not NAVIGATION_ONLY_ACTION.match(label), (
                f"{lens.name}: navigation/utility leaked into action rail: {label!r}"
            )

    if lens.negative_card:
        passive = page.locator(lens.negative_card).first
        if passive.count() and passive.is_visible():
            assert passive.locator(".ui-object-card-action-rail, .next-action-rail").count() == 0, (
                f"{lens.name}: context-incomplete card rendered an action rail"
            )


def _assert_button_contrast(page, lens: Lens) -> None:
    scope = f":is({lens.interaction_scope})"
    controls = page.locator(
        f"{scope} .ui-object-card-copy, "
        f"{scope} .ui-object-card-action-rail a, "
        f"{scope} .next-action-list a"
    )
    checked = 0
    for index in range(controls.count()):
        control = controls.nth(index)
        if not control.is_visible():
            continue
        ratio = _effective_contrast(control)
        label = " ".join(control.inner_text().split())
        assert ratio >= 4.5, (
            f"{lens.name}: {label!r} button text contrast is {ratio:.2f}:1; WCAG AA requires 4.5:1"
        )
        checked += 1
    assert checked > 0, f"{lens.name}: no visible shared card controls were contrast-tested"


def _assert_people_preview_layout(page, lens: Lens) -> None:
    if lens.slug != "people":
        return
    metrics = page.locator("[data-people-organizations-list]").evaluate(
        """element => {
          const wrapper = element.querySelector(':scope > .browse-build-view');
          const cards = [...element.querySelectorAll(':scope > .browse-build-view > .people-org-row')]
            .slice(0, 3);
          const outer = element.getBoundingClientRect();
          const inner = wrapper?.getBoundingClientRect();
          return {
            outerWidth: outer.width,
            innerWidth: inner?.width || 0,
            cardColumns: new Set(cards.map(card => Math.round(card.getBoundingClientRect().left))).size,
          };
        }"""
    )
    assert metrics["innerWidth"] >= metrics["outerWidth"] * 0.95, (
        f"{lens.name}: shared preview wrapper is not full width: {metrics}"
    )
    assert metrics["cardColumns"] >= 2, (
        f"{lens.name}: desktop preview cards remain stuck in one left column: {metrics}"
    )


def _assert_contracts_card_grammar(page, card, lens: Lens, index: int) -> str:
    """Contracts rows use primary inspect after enhancement, not a navigating title.

    Progressive enhancement keeps a static full-record title link for no-JS, then
    reveals a title-sized inspect control and a separately named full-record link.
    """
    static_title = card.locator("a.money-row-title-link")
    inspect = card.locator("button.money-row-inspect")
    full_record = card.locator("a.money-row-full-record")
    copy = card.locator("button.ui-object-card-copy")
    assert static_title.count() == 1, (
        f"{lens.name} card {index + 1}: expected one static title link for no-JS"
    )
    assert inspect.count() == 1, (
        f"{lens.name} card {index + 1}: expected one title-sized inspect control"
    )
    assert full_record.count() == 1, (
        f"{lens.name} card {index + 1}: expected one named full-record link"
    )
    assert copy.count() == 1, f"{lens.name} card {index + 1}: expected one shared Copy link"
    expect(inspect).to_be_visible()
    expect(full_record).to_be_visible()
    expect(copy).to_be_visible()
    assert "Open the full record" in " ".join(full_record.inner_text().split()), (
        f"{lens.name} card {index + 1}: full-record link must stay explicitly named"
    )
    title_path = _canonical_path(page, full_record.get_attribute("href") or "")
    static_path = _canonical_path(page, static_title.get_attribute("href") or "")
    assert static_path == title_path, (
        f"{lens.name} card {index + 1}: static title and full-record destinations diverge "
        f"({static_path!r} vs {title_path!r})"
    )
    assert lens.target_path.match(title_path), (
        f"{lens.name} card {index + 1}: non-canonical full-record target {title_path!r}"
    )
    copy_target = copy.get_attribute("data-object-card-copy") or ""
    assert _canonical_path(page, copy_target) == title_path, (
        f"{lens.name} card {index + 1}: Copy target differs from full-record "
        f"({copy_target!r} vs {title_path!r})"
    )
    assert copy.inner_text().strip() == "Copy link", (
        f"{lens.name} card {index + 1}: Copy label must be exactly 'Copy link'"
    )
    return title_path


def assert_navigate_signifier(link, label: str) -> None:
    """A canonical internal link shows its navigate signifier, in whichever grammar it renders.

    A signified link carries data-affordance-role="navigate", drops the diamond and ends in an
    arrow; a link that has not opted in keeps the leading diamond. A link with neither is a defect.
    """
    if link.get_attribute("data-affordance-role") == "navigate":
        assert "◆" not in link.inner_text(), f"{label}: a signified link still carries the diamond"
        scent = link.locator(":scope > .ui-navigate-scent")
        assert scent.count() == 1 and scent.inner_text().strip() == "→", (
            f"{label}: a signified link lacks its trailing arrow"
        )
        return
    glyph = link.locator(":scope > [aria-hidden='true']").first
    assert glyph.count() == 1 and glyph.inner_text().strip() == "◆", (
        f"{label}: canonical link lacks a navigate signifier (neither role nor leading ◆)"
    )


def assert_lens_grammar(page, lens: Lens, *, verify_clipboard: bool = True) -> dict[str, object]:
    cards = page.locator(lens.card_selector)
    assert cards.count() > 0, f"{lens.name}: no cards rendered"
    inspected = min(cards.count(), 3)
    first_target = ""
    for index in range(inspected):
        card = cards.nth(index)
        if lens.slug == "contracts":
            title_path = _assert_contracts_card_grammar(page, card, lens, index)
            if index == 0:
                first_target = title_path
            continue
        title = card.locator("a.ui-object-card-title")
        copy = card.locator("button.ui-object-card-copy")
        assert title.count() == 1, f"{lens.name} card {index + 1}: expected one shared title"
        assert copy.count() == 1, f"{lens.name} card {index + 1}: expected one shared Copy link"
        expect(title).to_be_visible()
        expect(copy).to_be_visible()
        assert_navigate_signifier(title, f"{lens.name} card {index + 1} title")
        title_path = _canonical_path(page, title.get_attribute("href") or "")
        assert lens.target_path.match(title_path), (
            f"{lens.name} card {index + 1}: non-canonical title target {title_path!r}"
        )
        copy_target = copy.get_attribute("data-object-card-copy") or ""
        assert _canonical_path(page, copy_target) == title_path, (
            f"{lens.name} card {index + 1}: Copy target differs from title "
            f"({copy_target!r} vs {title_path!r})"
        )
        assert copy.inner_text().strip() == "Copy link", (
            f"{lens.name} card {index + 1}: Copy label must be exactly 'Copy link'"
        )
        if index == 0:
            first_target = title_path

    scope = f":is({lens.interaction_scope})"
    unresolved = page.locator(f"{scope} .ui-object-card-relation-unresolved")
    for index in range(unresolved.count()):
        assert unresolved.nth(index).evaluate("element => element.tagName") != "A", (
            f"{lens.name}: unresolved relation became a link"
        )
    relations = page.locator(
        f"{scope} a.ui-object-card-relation, "
        f"{scope} a.ui-constellation-link:not(.ui-object-card-title)"
    )
    for index in range(relations.count()):
        relation = relations.nth(index)
        if relation.is_visible():
            assert_navigate_signifier(relation, f"{lens.name}: verified internal relation")

    if lens.preview_title:
        preview_title = page.locator(lens.preview_title)
        preview_path = _canonical_path(page, preview_title.get_attribute("href") or "")
        assert preview_path == first_target, (
            f"{lens.name}: selected preview target {preview_path!r} differs from row {first_target!r}"
        )
        assert_navigate_signifier(preview_title, f"{lens.name}: selected preview title")
        preview_copy = page.locator(lens.preview_copy)
        expect(preview_copy).to_be_visible()
        if preview_copy.get_attribute("data-object-card-copy"):
            assert _canonical_path(page, preview_copy.get_attribute("data-object-card-copy") or "") == first_target

    _assert_external_handoffs(page, lens)
    _assert_action_context(page, lens)
    _assert_button_contrast(page, lens)
    _assert_people_preview_layout(page, lens)

    if verify_clipboard:
        first_copy = cards.first.locator("button.ui-object-card-copy")
        first_copy.click()
        expect(first_copy).to_have_text("Copied ✓")
        copied = page.evaluate("navigator.clipboard.readText()")
        assert _canonical_path(page, copied) == first_target, (
            f"{lens.name}: Copy control wrote {copied!r}, expected {first_target!r}"
        )

    return {
        "lens": lens.slug,
        "route": f"/{lens.route}",
        "cards_inspected": inspected,
        "canonical_target": first_target,
    }
