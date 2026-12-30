"""Route-specific readiness for procurement disclosure browser proof.

The Pages notice route is a civic document. It does not load the SPA bootstrap
and does not set ``data-app-ready``. Search is its own document and settles
through search-result inspection. SPA shells remain a separate contract:
``data-app-ready`` plus notice settlement, so a pre-settlement project section
cannot pass.
"""

from __future__ import annotations

import json
import pathlib
import re
from urllib.parse import parse_qs, urlparse

MUSEUM_NOTICE_ID = "20260810048"
SEARCH_QUERY = "ACEDCA215"


def served_project(notice_id):
    """The capital project the site's own file relates to this notice.

    The file is read again every night, so a page is held to the figure in it.
    """
    path = pathlib.Path(__file__).resolve().parents[1] / "site" / "data" / "procurement_project_context.json"
    relations = json.loads(path.read_text(encoding="utf-8"))["relations"]
    return next(row["capital_project"] for row in relations if row["solicitation"]["request_id"] == notice_id)


MUSEUM_BUDGET = f"{int(float(served_project(MUSEUM_NOTICE_ID)['project_budget'])):,}"

# Child of the 180s parent collector. Per-step caps stay inside that deadline
# even when every viewport times out.
PARENT_BUDGET_MS = 150_000
GOTO_TIMEOUT_MS = 10_000
MUSEUM_READY_TIMEOUT_MS = 8_000
SEARCH_READY_TIMEOUT_MS = 20_000
LINK_POLL_TIMEOUT_MS = 6_000
NAVIGATION_TIMEOUT_MS = 12_000

PROBE_JS = r"""() => {
  const shown = (el) => {
    if (!el) return false;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== 'none'
      && style.visibility !== 'hidden'
      && Number(style.opacity || '1') > 0
      && rect.width > 0
      && rect.height > 0;
  };
  const main = document.querySelector('main.node-document[data-civic-object-kind="notice"][data-notice-id]');
  const section = document.querySelector('[data-project-context="1"]');
  const pursuitHosts = [...document.querySelectorAll('[data-pursuit-controls]')];
  const sources = [...document.querySelectorAll('script[src]')].map((node) => node.getAttribute('src') || '');
  const has = (needle) => sources.some((src) => src.includes(needle));
  return {
    readyState: document.readyState,
    noticeRoute: document.body?.classList?.contains('notice-route') === true,
    noticeId: main ? main.getAttribute('data-notice-id') : null,
    noticeKind: main ? main.getAttribute('data-civic-object-kind') : null,
    hasNodeDocument: Boolean(main),
    controls: Boolean(document.querySelector('[data-object-copy], [data-object-print]')),
    project: {
      present: Boolean(section),
      visible: shown(section),
      text: section ? (section.innerText || '') : '',
      ownerId: section ? section.getAttribute('data-project-context-notice-id') : null,
    },
    pursuitHosts: pursuitHosts.length,
    pursuitReady: pursuitHosts.every((host) => host.getAttribute('data-pursuit-controls-ready') === '1'),
    pursuitScript: has('procurement_pursuit_controls_boot'),
    reportScript: has('report_issue'),
    reportInstalled: Boolean(document.querySelector('[data-report-issue-dialog]')),
    spaScript: has('app/main.mjs'),
    appReady: document.body?.dataset?.appReady === 'true',
    noticeContextReady: document.body?.dataset?.noticeContextReady === 'true',
    searchContext: document.body?.dataset?.primaryContext === 'search',
    searchEntry: has('search_entry'),
    inspectionReady: Boolean(document.querySelector('[data-search-result-inspection-ready]')),
    moduleScripts: [...document.querySelectorAll('script[type="module"][src]')].map((node) => node.getAttribute('src')),
  };
}"""


def cap_timeout_ms(requested, cap):
    """Bound a wait. Callers cannot extend the cap that keeps the parent deadline."""
    if requested is None:
        return cap
    try:
        value = int(requested)
    except (TypeError, ValueError):
        return cap
    if value < 1:
        return 1
    return min(value, cap)


def origin_of(url):
    parsed = urlparse(url or "")
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        return None
    return f"{parsed.scheme.lower()}://{parsed.netloc.lower()}"


def left_intended_origin(final_url, intended_url):
    """True when the document left the origin the collector asked to read."""
    final = origin_of(final_url)
    intended = origin_of(intended_url)
    if not final or not intended:
        return False
    return final != intended


def notice_url_matches(url, notice_id):
    if not url or not notice_id:
        return False
    path = urlparse(url).path
    return re.search(rf"/notices/{re.escape(str(notice_id))}(?:/|$)", path) is not None


def search_url_matches(url, query=SEARCH_QUERY):
    if not url:
        return False
    parsed = urlparse(url)
    if parsed.path.rstrip("/") != "/search":
        return False
    values = parse_qs(parsed.query).get("q") or []
    return query in values


def _lifecycle_settled(snapshot):
    return (snapshot or {}).get("readyState") in {"interactive", "complete"}


def _spa_active(snapshot):
    snapshot = snapshot or {}
    return bool(snapshot.get("spaScript") or snapshot.get("appReady") or snapshot.get("noticeContextReady"))


def _enhancement_pending(snapshot):
    snapshot = snapshot or {}
    if snapshot.get("reportScript") and not snapshot.get("reportInstalled"):
        return True
    if snapshot.get("pursuitScript") and int(snapshot.get("pursuitHosts") or 0) > 0 and not snapshot.get("pursuitReady"):
        return True
    return False


def _document_shape(snapshot, notice_id):
    snapshot = snapshot or {}
    return bool(
        snapshot.get("noticeRoute")
        and snapshot.get("hasNodeDocument")
        and snapshot.get("noticeKind") == "notice"
        and snapshot.get("noticeId") == notice_id
        and snapshot.get("controls")
        and _lifecycle_settled(snapshot)
    )


def _base_decision(snapshot, *, http_status, final_url, intended_url):
    return {
        "state": "wait",
        "mode": None,
        "after_app_ready": False,
        "after_notice_settled": False,
        "http_status": http_status,
        "final_url": final_url,
        "intended_url": intended_url,
        "reason": "waiting for route-specific readiness",
        "error": None,
        "snapshot": snapshot or {},
    }


def decide_notice_readiness(snapshot, *, notice_id, http_status, final_url, intended_url):
    """Positive notice readiness. A timer, generic main, or HTTP 200 is not enough."""
    snapshot = snapshot or {}
    decision = _base_decision(snapshot, http_status=http_status, final_url=final_url, intended_url=intended_url)
    if http_status is not None and http_status != 200:
        decision.update(state="fail", reason=f"HTTP {http_status} is not notice readiness", error=f"HTTP {http_status}")
        return decision
    if left_intended_origin(final_url, intended_url):
        reason = f"redirected off {intended_url} to {final_url}"
        decision.update(state="fail", reason=reason, error=reason)
        return decision
    if final_url and "/notices/" in urlparse(final_url).path and not notice_url_matches(final_url, notice_id):
        decision.update(
            state="fail",
            reason=f"landed on {final_url}, not notice {notice_id}",
            error=f"landed on {final_url}, not notice {notice_id}",
        )
        return decision
    if not notice_url_matches(final_url, notice_id) or http_status != 200:
        return decision

    dom_id = snapshot.get("noticeId")
    spa = _spa_active(snapshot)
    if dom_id and dom_id != notice_id and not spa:
        reason = f"notice identity {dom_id} does not match {notice_id}"
        decision.update(state="fail", mode="notice-document", reason=reason, error=reason)
        return decision

    if _document_shape(snapshot, notice_id) and not spa and not _enhancement_pending(snapshot):
        decision.update(
            state="ready",
            mode="notice-document",
            after_app_ready=True,
            after_notice_settled=True,
            reason="notice document identity, lifecycle, and enhancement settled",
        )
        return decision

    if (
        snapshot.get("appReady")
        and snapshot.get("noticeContextReady")
        and _lifecycle_settled(snapshot)
        and dom_id == notice_id
    ):
        decision.update(
            state="ready",
            mode="spa",
            after_app_ready=True,
            after_notice_settled=True,
            reason="SPA app readiness and notice settlement matched the notice",
        )
        return decision

    if snapshot.get("appReady") and snapshot.get("noticeContextReady") and dom_id and dom_id != notice_id:
        reason = f"SPA settled notice identity {dom_id} does not match {notice_id}"
        decision.update(state="fail", mode="spa", reason=reason, error=reason)
        return decision

    if spa and not snapshot.get("noticeContextReady"):
        decision["reason"] = "waiting for SPA notice settlement after app readiness"
    elif _document_shape(snapshot, notice_id) and _enhancement_pending(snapshot):
        decision["reason"] = "waiting for notice enhancement lifecycle"
    elif snapshot.get("spaScript") and not snapshot.get("appReady"):
        decision["reason"] = "waiting for SPA app readiness"
    else:
        decision["reason"] = "waiting for notice document or SPA readiness"
    return decision


def decide_search_readiness(snapshot, *, http_status, final_url, intended_url, require_app_ready_attr):
    """Search shell readiness. Generic main and static data-home-ready do not pass."""
    snapshot = snapshot or {}
    decision = _base_decision(snapshot, http_status=http_status, final_url=final_url, intended_url=intended_url)
    if http_status is not None and http_status != 200:
        decision.update(state="fail", reason=f"HTTP {http_status} is not search readiness", error=f"HTTP {http_status}")
        return decision
    if left_intended_origin(final_url, intended_url):
        reason = f"redirected off {intended_url} to {final_url}"
        decision.update(state="fail", reason=reason, error=reason)
        return decision
    if final_url and "/search" in urlparse(final_url).path and not search_url_matches(final_url):
        decision.update(
            state="fail",
            reason=f"landed on {final_url}, not the ACEDCA215 search",
            error=f"landed on {final_url}, not the ACEDCA215 search",
        )
        return decision
    if not search_url_matches(final_url) or http_status != 200 or not _lifecycle_settled(snapshot):
        return decision

    if require_app_ready_attr:
        if snapshot.get("appReady"):
            decision.update(state="ready", mode="spa-search", after_app_ready=True, reason="SPA search shell reached app readiness")
            return decision
        decision["reason"] = "waiting for SPA search app readiness"
        return decision

    if snapshot.get("appReady"):
        decision.update(state="ready", mode="spa-search", after_app_ready=True, reason="SPA search shell reached app readiness")
        return decision
    if snapshot.get("searchContext") and snapshot.get("searchEntry") and snapshot.get("inspectionReady"):
        decision.update(
            state="ready",
            mode="search-document",
            after_app_ready=True,
            reason="search document and result-inspection enhancement settled",
        )
        return decision
    decision["reason"] = "waiting for search document enhancement or SPA app readiness"
    return decision


def project_assertions(snapshot, html, notice_id):
    """Same reader strings as the disclosure obligation, owned by this notice."""
    project = (snapshot or {}).get("project") or {}
    owner = project.get("ownerId")
    owned = owner in (None, "", notice_id)
    text = project.get("text") or ""
    content = html or ""
    return {
        "project_context_present": bool(project.get("present")) and owned,
        "project_context_visible": bool(project.get("visible")) and owned,
        "has_BCM_HVAC": "BCM-HVAC" in text or "BCM-HVAC" in content,
        "has_ACEDCA215": "ACEDCA215" in text or "ACEDCA215" in content,
        "has_budget": MUSEUM_BUDGET in text or MUSEUM_BUDGET in content or MUSEUM_BUDGET.replace(",", "") in content,
    }


def deadline_decision(decision, timeout_ms):
    """A bounded wait that never flips readiness true when the route did not settle."""
    failed = dict(decision or {})
    failed["state"] = "fail"
    failed["after_app_ready"] = False
    failed["after_notice_settled"] = False
    reason = failed.get("reason") or "waiting for route-specific readiness"
    error = f"readiness deadline exceeded after {int(timeout_ms)}ms; last={reason}"
    failed["error"] = error
    failed["reason"] = error
    return failed
