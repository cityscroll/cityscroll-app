"""Wave 6 (w6-02) + wave 7 (w7-02) + wave 9 (w9-01/w9-09) + WCAG 2.2:
axe-core accessibility gate.

Runs the vendored axe-core (test/functional/assets/axe.min.js — no network dependency)
against each page and FAILS on any violation of impact 'critical' or 'serious', PLUS any
violation of a rule in RATCHET_RULES regardless of impact (see below). 'moderate'/'minor'
findings are otherwise printed as evidence but don't fail (ratchet later). Automated checks
catch the structural subset only (~30-60% of WCAG) — the manual keyboard walkthrough
remains a per-wave practice (see internal reviews, Kalbag ch.6).

w7-02 (dynamic-state coverage): axe only sees markup that's actually in the accessibility
tree — display:none content (every inactive .tabpane) is invisible to it. So for index.html
we don't stop at the load state: we ACTIVATE each source .tabbtn tab in turn and
re-run axe after each, catching violations (like unlabeled fields) that only exist once a
panel is shown.

Handoff shells (data.html, changelog.html) client-side location.replace to About/API.
Axe on those races mid-navigation ("Execution context was destroyed"); destinations are
already covered as about.html. Keep them out of PAGES (see #423). run_axe still retries
once on context-destroyed so an activated index state that navigates does not red the gate.

Following is a separate static-first page. It is scanned as a public content page at both
review widths; exact context-carry semantics are covered by the scope contract tests.

w9-09: the full audit (data/crol-a11y-full-q9) found its only two real failures — the
critical #invname label and the serious .pin contrast — in states this file didn't drive
at all: digest preview, notice detail, entity profiles, and the investigation workspace,
in both languages. This gate now runs hermetically against the fixture dataset
(test/functional/assets/i18n_fixtures.py, shared with the stray-English guard) so those
states are reachable deterministically, and drives all of them, once in English and once
in Spanish (the two axe failures this audit found were language-independent, but a future
one might not be).

w9-01: RATCHET_RULES guards the landmark-one-main/region fix — every page now has exactly
one <main> and skip links/footers exist where footer content does; these rule ids fail
the gate at ANY impact level (they're axe 'moderate' by default) so a regression is caught.

WCAG 2.2: axe-core 4.10.2 maps its automated 2.2 AA coverage to the `wcag22aa` tag
(currently `target-size`). Every rule carrying that tag fails at any impact, and the
complete state matrix runs at both the 390px and 1440px review widths. A DOM exposure
probe supplements axe for 2.4.11 by focusing each rendered control and verifying that at
least part of it remains topmost rather than entirely hidden by author-created content.
"""
import json
import os
import pathlib
import sys
from cityscroll_browser import sync_playwright, TimeoutError as PlaywrightTimeoutError

ROOT = pathlib.Path(__file__).parents[2]
sys.path.insert(0, str(ROOT / "test" / "functional" / "assets"))
from a11y_gate import failing_violations  # noqa: E402
from ci_waits import wait_for_app_ready, wait_for_function, wait_for_locator  # noqa: E402
from i18n_fixtures import install_routes  # noqa: E402
from fixture_clock import pin_fixture_clock  # noqa: E402

BASE = os.environ.get("CROL_BASE", "http://localhost:8000/")
# Site root `/` is the Near You shell; the topic SPA (tabs, #langSelect) is index.html.
SPA_ENTRY = BASE.rstrip("/") + "/index.html"
# The same document published at the canonical application directory
# (tools/build_public_site.mjs). The root entry forwards a retired `#land/<id>`
# fragment to the project record page; the retained in-place land detail is
# reached here, where the record route sends an id it cannot serve.
APP_ENTRY = BASE.rstrip("/") + "/app/index.html"


def _is_app_document(url):
    path = url.split("#", 1)[0].rstrip("/")
    return path in {SPA_ENTRY.rstrip("/"), APP_ENTRY.rstrip("/")}
AXE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "assets", "axe.min.js")

# Public content pages only. data.html and changelog.html are handoff shells that
# client-side location.replace to About/API; axe on those races mid-navigation
# ("Execution context was destroyed") and the destinations are already covered.
PAGES = ["stats.html", "api.html", "near-you/index.html", "following/index.html", "search/index.html", "leads/questions/index.html", "leads/questions/all/index.html", "oversight/index.html", "guide/index.html", "guide/start/explore-housing-across-city-records/index.html", "guide/start/trace-a-notice-to-the-duty-behind-it/index.html", "guide/start/trace-an-award-and-keep-the-trail/index.html", "guide/how-to/find-and-narrow-records/index.html", "guide/how-to/follow-a-search/index.html", "guide/how-to/follow-a-community-board/index.html", "guide/how-to/put-dates-in-your-calendar/index.html", "guide/how-to/read-a-land-use-projects-next-step/index.html", "guide/how-to/check-the-evidence-behind-a-connection/index.html", "guide/how-to/look-at-records-as-of-a-day/index.html", "guide/how-to/collect-records-and-export-them/index.html", "guide/understand/what-a-public-record-tells-you/index.html", "guide/understand/how-records-are-connected/index.html", "guide/understand/dates-and-missing-information/index.html", "guide/understand/flags-and-historical-patterns/index.html", "guide/reference/glossary/index.html", "guide/reference/controls-and-outputs/index.html", "guide/reference/sources-and-coverage/index.html"]  # Source: public site/ pages.
# w9-01: landmark-one-main/region were standing moderate findings (no <main>, no <footer>
# landmark) on every page. Now that every page has both, ratchet these specific rule ids
# into the failing set regardless of impact, so the fix stays guarded even though the rule
# itself is only ever "moderate" impact in axe-core.
# w10-04: heading-order (NYC Web Content Style Guide — heading levels "should not be
# skipped") is also axe 'moderate', so without a ratchet entry it's invisible to the gate.
# Property is a child of the Land group; Places is a compatibility document, not a top-level tab.
TABS = ["people", "land", "rules", "meetings", "exams"]  # money is active on load
LANGS = ["en", "es"]
VIEWPORTS = [(390, 844), (1440, 900)]


def step(tag, name, detail=""):
    print(f"{tag} {name}" + (f" -> {detail}" if detail else ""), flush=True)


def workspace_seed():
    """A pinned investigation item, exactly as the app stores it — same recipe as the
    stray-English guard's workspace_seed(), so the investigation/share-error states render."""
    return {"current": "inv1", "invs": {"inv1": {
        "name": "My investigation", "created": "2026-07-10",
        "items": [{"t": "agency", "id": "Housing Preservation and Development",
                   "title": "Housing Preservation and Development (HPD)",
                   "meta": "agency profile", "note": "", "added": "2026-07-12"}]}}}


def _is_context_destroyed(err):
    """Playwright raises when a client-side navigation tears down the page mid-evaluate."""
    msg = str(err)
    return (
        "Execution context was destroyed" in msg
        or "most likely because of a navigation" in msg
        or "Target closed" in msg
    )


def _ensure_axe(page):
    """Inject axe-core when missing (e.g. after a full navigation destroyed the prior tag)."""
    try:
        has_axe = page.evaluate("() => typeof axe !== 'undefined'")
    except Exception as err:
        if _is_context_destroyed(err):
            raise
        has_axe = False
    if not has_axe:
        page.add_script_tag(path=AXE)


def _wait_for_document(page):
    wait_for_function(
        page,
        "() => document.readyState !== 'loading'",
        label="document ready",
    )


def _wait_for_home(page):
    _wait_for_document(page)
    wait_for_locator(page.locator("#langSelect"), label="language selector")


def _restore_ready_page(page, url=None, hash_value=None):
    if url:
        page.goto(url, wait_until="domcontentloaded", timeout=30000)
        _wait_for_document(page)
        # Only wait for the boot contract here when no hash follows. The root
        # URL is a static-first home: app/main.mjs defers loadApplication()
        # until a hash arrives, so data-app-ready is legitimately absent on a
        # bare BASE and waiting for it here can never succeed. The hash branch
        # below applies the route first and then waits, which is the order that
        # actually boots the application.
        if hash_value is None and _is_app_document(url):
            wait_for_app_ready(page)
    elif hash_value is None:
        page.reload(timeout=30000, wait_until="domcontentloaded")
        _wait_for_document(page)
        if _is_app_document(page.url):
            wait_for_app_ready(page)
    if hash_value is not None:
        if _is_app_document(page.url):
            # The static-first SPA boots the application from a hashchange
            # listener that home_entry.mjs attaches during an async import, so
            # document-ready does not imply the listener exists yet. A hash
            # written before then is a lost event and nothing ever boots -- a
            # race that usually wins locally and loses on a loaded CI runner.
            # app/main.mjs publishes CROLLoadApplication only after that import
            # resolves, so it is an exact happens-before marker for the listener.
            wait_for_function(
                page,
                "() => document.body?.dataset.appReady === 'true'"
                " || typeof globalThis.CROLLoadApplication === 'function'",
                label="home application loader armed",
            )
        page.evaluate("(hash) => { location.hash = hash; }", hash_value)
        wait_for_function(
            page,
            "hash => location.hash === hash && document.readyState !== 'loading'",
            arg=hash_value,
            label=f"restore hash {hash_value}",
        )
        wait_for_app_ready(page)


def _wait_for_browse_route(page, tab):
    wait_for_function(
        page,
        "() => location.pathname.startsWith('/browse/') && location.hash === ''"
        " && document.readyState !== 'loading'",
        label=f"{tab} document route",
    )
    wait_for_locator(page.locator("section.tabpane.active"), label=f"{tab} browse document")
    # Static Browse documents paint their server-rendered heading before the
    # deferred application graph finishes. Route-specific globals (notably
    # renderRulesExplorer) are registered by that graph, so markup visibility
    # is not a sufficient readiness signal for the dynamic-state checks below.
    wait_for_app_ready(page)


def run_axe(page, state_name, failures, *, restore_url=None, restore_hash=None, retry=True):
    """Run axe on the current page state.

    When an activated state triggers client-side navigation, the next evaluate can
    fail with 'Execution context was destroyed'. Catch that, re-navigate once, and
    retry so a harness race does not red the accessibility gate.
    """
    try:
        _ensure_axe(page)
        result = page.evaluate("async () => await axe.run(document, {resultTypes:['violations']})")
        wcag22_rules = set(page.evaluate(
            "() => axe.getRules(['wcag22aa']).map(rule => rule.ruleId)"
        ))
    except Exception as err:
        if retry and _is_context_destroyed(err):
            step("warn", f"{state_name}: context destroyed during axe — re-goto and retry once",
                 str(err).split("\n")[0][:160])
            try:
                _restore_ready_page(page, restore_url, restore_hash)
                _ensure_axe(page)
            except Exception as restore_err:
                step("FAIL", f"{state_name}: axe retry restore failed", str(restore_err).split("\n")[0][:160])
                failures.append((state_name, "axe-context-destroyed"))
                return
            return run_axe(
                page, state_name, failures,
                restore_url=restore_url, restore_hash=restore_hash, retry=False,
            )
        raise
    if "target-size" not in wcag22_rules:
        failures.append((state_name, "wcag22aa-ruleset-missing"))
        step("FAIL", f"{state_name}: wcag22aa ruleset missing",
             "vendored axe no longer exposes target-size under the WCAG 2.2 AA tag")
    gate = failing_violations(result["violations"], wcag22_rules)
    info = [v for v in result["violations"] if v not in gate]
    for v in gate:
        nodes = "; ".join(n["target"][0] for n in v["nodes"][:3])
        step("FAIL", f"{state_name}: {v['id']} ({v['impact']})", f"{v['help']} @ {nodes}")
        failures.append((state_name, v["id"]))
    for v in info:
        step("info", f"{state_name}: {v['id']} ({v.get('impact')})", f"{len(v['nodes'])} node(s)")
    if not gate:
        step("OK", f"{state_name}: no critical/serious axe violations",
             f"{len(info)} lesser finding(s) noted; wcag22aa={sorted(wcag22_rules)}")


def run_focus_exposure(page, state_name, failures, *, retry=True):
    """Approximate the SC 2.4.11 keyboard check across every rendered focus target."""
    try:
        hidden = page.evaluate(
            """() => {
              const selector = [
                'a[href]', 'button:not([disabled])', 'input:not([disabled]):not([type="hidden"])',
                'select:not([disabled])', 'textarea:not([disabled])', 'summary',
                '[tabindex]:not([tabindex="-1"])'
              ].join(',');
              const rendered = el => {
                const style = getComputedStyle(el);
                const rect = el.getBoundingClientRect();
                const closed = el.closest('details:not([open])');
                if (closed && !closed.querySelector('summary')?.contains(el)) return false;
                return style.display !== 'none' && style.visibility !== 'hidden'
                  && rect.width > 0 && rect.height > 0;
              };
              const exposedAt = (el, x, y) => {
                const top = document.elementFromPoint(x, y);
                return top === el || (top && el.contains(top));
              };
              const findings = [];
              for (const el of [...document.querySelectorAll(selector)].filter(rendered)) {
                // Skip legacy #alerts hash links because routing forwards them to Following
                // and would tear down this evaluate mid-loop. Following is scanned separately.
                const href = el.getAttribute('href') || '';
                if (href.startsWith('#alerts')) continue;
                el.focus({preventScroll:false});
                let exposed = false;
                for (const rect of el.getClientRects()) {
                  const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
                  const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
                  if (right <= left || bottom <= top) continue;
                  const xs = [left + 1, (left + right) / 2, right - 1];
                  const ys = [top + 1, (top + bottom) / 2, bottom - 1];
                  if (xs.some(x => ys.some(y => exposedAt(el, x, y)))) {
                    exposed = true;
                    break;
                  }
                }
                if (!exposed) {
                  findings.push({
                    tag: el.tagName,
                    id: el.id,
                    cls: String(el.className || '').slice(0, 80),
                    text: String(el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 80)
                  });
                }
              }
              return findings;
            }"""
        )
    except Exception as err:
        if retry and _is_context_destroyed(err):
            step("warn", f"{state_name}: context destroyed during focus probe — reload and retry once",
                 str(err).split("\n")[0][:160])
            try:
                _restore_ready_page(page)
                _ensure_axe(page)
            except Exception as restore_err:
                step("FAIL", f"{state_name}: focus-probe restore failed", str(restore_err).split("\n")[0][:160])
                failures.append((state_name, "focus-context-destroyed"))
                return
            return run_focus_exposure(page, state_name, failures, retry=False)
        raise
    for item in hidden:
        detail = f"{item['tag']}#{item['id']}.{item['cls']} {item['text']!r}"
        step("FAIL", f"{state_name}: focus entirely obscured", detail)
        failures.append((state_name, "focus-not-obscured", detail))
    if not hidden:
        step("OK", f"{state_name}: focus not obscured", "all rendered focus targets exposed")


def _set_hash_and_wait(page, hash_value, wait_fn, *, label):
    """Set a client-side route hash and observe the resulting state.

    A hash-only transition has no navigation to retry: a dropped request for
    an asset the new view needs (rare, but possible under concurrent local-
    server load) can leave the view unrendered with nothing client-side left
    to retrigger it, since re-writing the same hash value is a no-op. Retry
    once by reloading fully from BASE and re-applying the hash, mirroring the
    run_axe/run_focus_exposure recovery pattern above.
    """
    page.evaluate("(hash) => { location.hash = hash; }", hash_value)
    try:
        wait_fn()
    except PlaywrightTimeoutError as err:
        step("warn", f"{label}: stalled — reload from BASE and retry once",
             str(err).split("\n")[0][:160])
        _restore_ready_page(page, SPA_ENTRY, hash_value)
        wait_fn()


def run_index_states(pw, lang, viewport, failures):
    browser = pw.chromium.launch()
    width, height = viewport
    viewport_name = f"{width}x{height}"
    ctx = browser.new_context(viewport={"width": width, "height": height})
    pin_fixture_clock(ctx)
    ctx.add_init_script(
        f"localStorage.setItem('crd_invs_v1', JSON.stringify({json.dumps(workspace_seed())}))")
    page = ctx.new_page()
    install_routes(page)
    # Hash-boot the topic SPA so language switching has setLang before axe states.
    page.goto(SPA_ENTRY + "#money", wait_until="domcontentloaded", timeout=30000)
    _wait_for_home(page)
    wait_for_app_ready(page)
    page.add_script_tag(path=AXE)

    if lang != "en":
        page.select_option("#langSelect", lang)
        wait_for_function(
            page,
            "expected => document.documentElement.lang === expected",
            arg=lang,
            label=f"{lang} language applied",
        )

    state = f"index.html [{lang}] [{viewport_name}] [load:money]"
    run_axe(page, state, failures, restore_url=SPA_ENTRY)
    run_focus_exposure(page, state, failures)

    for tab in TABS:
        page.click(f'.tabbtn[data-tab="{tab}"]')
        if tab == "exams":
            # Exams is a native document route. The generic /browse/ wait is
            # already true on the preceding Meetings document and can audit stale DOM.
            wait_for_function(
                page,
                "() => location.pathname === '/browse/exams/' && location.hash === ''",
                label="Exams document route",
            )
            wait_for_locator(page.locator("#tab-exams.active"), label="Exams guide pane")
        else:
            _wait_for_browse_route(page, tab)
        # The fixture deliberately blocks the Leaflet CDN. Expose the app-owned directional
        # controls anyway so axe measures their 32px targets at both responsive widths.
        if tab == "land" and page.locator("#landpan").count():
            page.locator("#landpan").evaluate("el => el.hidden = false")
        state = f"index.html [{lang}] [{viewport_name}] [tab:{tab}]"
        run_axe(page, state, failures, restore_url=SPA_ENTRY)
        run_focus_exposure(page, state, failures)
        if tab == "rules":
            page.locator("#ruleskw").fill(
                "rules for keeping pedestrians safe around construction scaffolding"
            )
            page.evaluate("async () => { await globalThis.renderRulesExplorer(); }")
            wait_for_locator(
                page.locator('.rules-semantic-lane[data-rules-semantic-lane="matched"]'),
                label="Rules related-language result",
            )
            semantic_state = f"index.html [{lang}] [{viewport_name}] [tab:rules-related-language]"
            run_axe(page, semantic_state, failures, restore_url=SPA_ENTRY)
            run_focus_exposure(page, semantic_state, failures)

    # Exams leaves the root shell by design. Enter Contracts on its document
    # route before the independent Money notice-detail state (site root `/` is
    # the Near You shell; topic SPA chrome is not the default entry).
    page.goto(f"{BASE}browse/contracts/", wait_until="domcontentloaded", timeout=30000)
    _wait_for_browse_route(page, "money")
    # Notice detail: click the first fixture row (renderList also auto-clicks it on
    # load, but an explicit click keeps this state independent of that behavior).
    wait_for_locator(page.locator("#list .row").first, label="money notice row")
    # The title now opens the canonical notice document. Click stable non-interactive
    # PIN metadata to exercise the row's separate retained-preview behavior.
    page.click("#list .row .pin")
    wait_for_locator(page.locator("#noticeview, #detail").first, label="money notice detail")
    run_axe(
        page, f"index.html [{lang}] [{viewport_name}] [money:notice-detail]", failures,
        restore_url=SPA_ENTRY,
    )

    # An unavailable optional read model leaves no reader-visible placeholder.
    project_row = {
        "project_id": "2022M0258", "project_name": "Timbale Terrace",
        "primary_applicant": "Housing Preservation and Development",
        "public_status": "Completed", "project_status": "Completed",
        "borough": "Manhattan", "community_district": "M11",
        "actions": "HA; PQ", "current_milestone": "Project Completed",
        "current_milestone_date": "2024-03-13", "ulurp_numbers": "240046HAM; 240047PQM",
    }
    page.route(
        "https://data.cityofnewyork.us/resource/hgx4-8ukb.json*",
        lambda route: route.fulfill(
            status=200, content_type="application/json", body=json.dumps([project_row]),
        ),
    )
    unavailable_payload = {
        "ok": True,
        "sections": {"project_connections": {
            "schema_version": 1, "status": "unavailable", "reason": "read_model_unavailable",
        }},
        "record": {"project_id": "2022M0258"},
    }
    page.route(
        "**/zap-outcomes?id=2022M0258",
        lambda route: route.fulfill(
            status=200, content_type="application/json", body=json.dumps(unavailable_payload),
        ),
    )
    project_hash = "#land/2022M0258"
    with page.expect_response(
        lambda response: "/zap-outcomes" in response.url
        and "2022M0258" in response.url
        and response.status == 200,
        timeout=15000,
    ):
        page.goto(APP_ENTRY + project_hash, wait_until="domcontentloaded", timeout=30000)
    _wait_for_home(page)
    wait_for_locator(page.locator("#project-connections"), state="attached", label="project connections host")
    wait_for_function(
        page,
        "() => Boolean(globalThis.zapOutcomesMemGet?.('2022M0258'))",
        label="project connections unavailable state",
    )
    assert page.locator("#project-connections").inner_html().strip() == ""
    run_axe(
        page, f"index.html [{lang}] [{viewport_name}] [land:project-connections-omitted]", failures,
        restore_url=APP_ENTRY, restore_hash=project_hash,
    )

    # Agency profile: legacy #agency/… hash forwards to the static constellation
    # document (/agencies/<id>/) when present — same as production edge. Prefer
    # the constellation markers; fall back to the interactive SPA entity shell
    # only when no static document is served (older local servers / missing page).
    agency_hash = "#agency/Housing Preservation and Development"

    def _wait_agency_profile():
        try:
            page.wait_for_selector(
                "[data-civic-object-kind='agency-constellation'] main, "
                "main[data-civic-object-kind='agency-constellation'], "
                "#entityview .agencybar",
                state="visible",
                timeout=15000,
            )
        except PlaywrightTimeoutError:
            page.wait_for_selector("#entityview .agencybar", state="visible", timeout=5000)
        page.wait_for_selector("main", state="visible", timeout=15000)

    _set_hash_and_wait(page, agency_hash, _wait_agency_profile, label="agency profile")
    run_axe(
        page, f"index.html [{lang}] [{viewport_name}] [entity:agency]", failures,
        # Do not restore the #agency hash: it re-forwards into /agencies/<id>/ and
        # leaves the page off the SPA shell used by later investigation states.
        restore_url=SPA_ENTRY, restore_hash="#money",
    )
    # Ensure we are back on the SPA home document before investigation.
    page.goto(SPA_ENTRY, wait_until="domcontentloaded", timeout=30000)
    _wait_for_home(page)

    # investigation workspace (seeded above) + its share-error path (worker is stubbed dead)
    def _wait_investigation():
        page.wait_for_selector("#invname", state="visible", timeout=15000)
        page.wait_for_selector("main", state="visible", timeout=15000)

    _set_hash_and_wait(page, "#investigation", _wait_investigation, label="investigation workspace")
    run_axe(
        page, f"index.html [{lang}] [{viewport_name}] [investigation]", failures,
        restore_url=SPA_ENTRY, restore_hash="#investigation",
    )
    page.click("#invshare")
    wait_for_function(
        page,
        "() => Boolean(document.querySelector('#invmsg')?.textContent.trim())"
        " && !document.querySelector('#invmsg .loading')",
        label="investigation share response",
    )
    run_axe(
        page, f"index.html [{lang}] [{viewport_name}] [investigation:share-error]", failures,
        restore_url=SPA_ENTRY, restore_hash="#investigation",
    )

    # Task-first entry collections (precomputed local JSON; no live network).
    for task_hash, task_state in (
        ("#task/can-i-bid", "task:can-i-bid"),
        ("#task/what-will-change", "task:what-will-change"),
    ):
        _set_hash_and_wait(
            page,
            task_hash,
            lambda hash_value=task_hash: wait_for_function(
                page,
                "hash => location.hash === hash && Boolean(document.querySelector('.task-first .task-card'))",
                arg=hash_value,
                timeout=15000,
                label=f"{task_state} route",
            ),
            label=f"{task_state} route",
        )
        run_axe(
            page, f"index.html [{lang}] [{viewport_name}] [{task_state}]", failures,
            restore_url=SPA_ENTRY, restore_hash=task_hash,
        )
        run_focus_exposure(page, f"index.html [{lang}] [{viewport_name}] [{task_state}]", failures)

    # Additive time-and-action entry surface. Worker fixtures intentionally leave some
    # sources unavailable so this also covers its honest partial-coverage state.
    _set_hash_and_wait(
        page, "#now",
        lambda: wait_for_locator(page.locator(".now-surface"), timeout=15000, label="now route"),
        label="now route",
    )
    run_axe(
        page, f"index.html [{lang}] [{viewport_name}] [now]", failures,
        restore_url=SPA_ENTRY, restore_hash="#now",
    )
    run_focus_exposure(page, f"index.html [{lang}] [{viewport_name}] [now]", failures)

    browser.close()


def run_subpage(pw, path, viewport, failures):
    browser = pw.chromium.launch()
    width, height = viewport
    viewport_name = f"{width}x{height}"
    axe_ctx = browser.new_context(viewport={"width": width, "height": height})
    pin_fixture_clock(axe_ctx)
    page = axe_ctx.new_page()
    install_routes(page)
    target = BASE + path
    page.goto(target, wait_until="domcontentloaded", timeout=30000)
    _wait_for_document(page)
    page.add_script_tag(path=AXE)
    state = f"{path} [{viewport_name}] [load]"
    run_axe(page, state, failures, restore_url=target)
    run_focus_exposure(page, state, failures)
    browser.close()


failures = []
with sync_playwright() as pw:
    for viewport in VIEWPORTS:
        for lang in LANGS:
            run_index_states(pw, lang, viewport, failures)
        for path in PAGES:
            run_subpage(pw, path, viewport, failures)

assert not failures, f"axe gate: {len(failures)} critical/serious violation(s): {failures}"
print("✅ axe gate green on all pages + activated tab states + dynamic states (en+es)")
