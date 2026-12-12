"""Deterministic notice and search readiness decisions, without a browser."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

from procurement_disclosure_browser_readiness import (  # noqa: E402
    MUSEUM_NOTICE_ID,
    cap_timeout_ms,
    deadline_decision,
    decide_notice_readiness,
    decide_search_readiness,
    left_intended_origin,
    project_assertions,
)


NOTICE = MUSEUM_NOTICE_ID
NOTICE_URL = f"https://pages.example/notices/{NOTICE}/"
SEARCH_URL = "https://pages.example/search/?q=ACEDCA215"


def notice_snapshot(**overrides):
    snapshot = {
        "readyState": "interactive",
        "noticeRoute": True,
        "noticeId": NOTICE,
        "noticeKind": "notice",
        "hasNodeDocument": True,
        "controls": True,
        "project": {
            "present": True,
            "visible": True,
            "text": "BCM-HVAC Upgrades ACEDCA215 19,905,485",
            "ownerId": NOTICE,
        },
        "pursuitHosts": 1,
        "pursuitReady": True,
        "pursuitScript": True,
        "reportScript": True,
        "reportInstalled": True,
        "spaScript": False,
        "appReady": False,
        "noticeContextReady": False,
        "searchContext": False,
        "searchEntry": False,
        "inspectionReady": False,
        "moduleScripts": ["/report_issue.mjs", "/procurement_pursuit_controls_boot.mjs"],
    }
    snapshot.update(overrides)
    return snapshot


class NoticeReadinessTests(unittest.TestCase):
    def test_document_mode_settles_without_spa_marker(self):
        decision = decide_notice_readiness(
            notice_snapshot(),
            notice_id=NOTICE,
            http_status=200,
            final_url=NOTICE_URL,
            intended_url=NOTICE_URL,
        )
        self.assertEqual(decision["state"], "ready")
        self.assertEqual(decision["mode"], "notice-document")
        self.assertTrue(decision["after_app_ready"])
        self.assertTrue(decision["after_notice_settled"])
        self.assertFalse(decision["snapshot"]["appReady"])

    def test_spa_mode_requires_app_ready_and_settlement(self):
        early = notice_snapshot(
            noticeRoute=False,
            appReady=True,
            noticeContextReady=False,
            reportScript=False,
            pursuitScript=False,
            controls=False,
        )
        waiting = decide_notice_readiness(
            early,
            notice_id=NOTICE,
            http_status=200,
            final_url=NOTICE_URL,
            intended_url=NOTICE_URL,
        )
        self.assertEqual(waiting["state"], "wait")
        self.assertFalse(waiting["after_app_ready"])
        settled = decide_notice_readiness(
            {**early, "noticeContextReady": True},
            notice_id=NOTICE,
            http_status=200,
            final_url=NOTICE_URL,
            intended_url=NOTICE_URL,
        )
        self.assertEqual(settled["state"], "ready")
        self.assertEqual(settled["mode"], "spa")

    def test_visible_project_before_spa_settlement_is_not_ready(self):
        decision = decide_notice_readiness(
            notice_snapshot(noticeRoute=False, appReady=False, controls=False, reportScript=False, pursuitScript=False),
            notice_id=NOTICE,
            http_status=200,
            final_url=NOTICE_URL,
            intended_url=NOTICE_URL,
        )
        self.assertEqual(decision["state"], "wait")
        self.assertFalse(decision["after_notice_settled"])

    def test_spa_script_blocks_document_success_until_settlement(self):
        decision = decide_notice_readiness(
            notice_snapshot(spaScript=True, appReady=False),
            notice_id=NOTICE,
            http_status=200,
            final_url=NOTICE_URL,
            intended_url=NOTICE_URL,
        )
        self.assertEqual(decision["state"], "wait")
        self.assertNotEqual(decision["mode"], "notice-document")

    def test_wrong_notice_fails_immediately(self):
        decision = decide_notice_readiness(
            notice_snapshot(noticeId="00000000000", project={
                "present": True, "visible": True, "text": "other", "ownerId": "00000000000",
            }),
            notice_id=NOTICE,
            http_status=200,
            final_url=NOTICE_URL,
            intended_url=NOTICE_URL,
        )
        self.assertEqual(decision["state"], "fail")
        self.assertIn("00000000000", decision["error"])
        self.assertFalse(decision["after_app_ready"])
        self.assertFalse(decision["after_notice_settled"])

    def test_generic_main_timer_and_http_200_do_not_pass(self):
        generic = {
            "readyState": "complete",
            "noticeRoute": False,
            "hasNodeDocument": False,
            "controls": False,
            "appReady": False,
            "after_app_ready": True,
            "after_notice_settled": True,
        }
        decision = decide_notice_readiness(
            generic,
            notice_id=NOTICE,
            http_status=200,
            final_url=NOTICE_URL,
            intended_url=NOTICE_URL,
        )
        self.assertEqual(decision["state"], "wait")
        self.assertFalse(decision["after_app_ready"])
        expired = deadline_decision(decision, 350)
        self.assertEqual(expired["state"], "fail")
        self.assertIn("deadline exceeded after 350ms", expired["error"])
        self.assertFalse(expired["after_app_ready"])
        self.assertFalse(expired["after_notice_settled"])

    def test_redirect_off_intended_origin_is_not_notice_readiness(self):
        self.assertTrue(left_intended_origin(
            "https://8f99586c.cityscroll.pages.dev/notices/20260810048/",
            NOTICE_URL,
        ))
        decision = decide_notice_readiness(
            notice_snapshot(),
            notice_id=NOTICE,
            http_status=200,
            final_url="https://8f99586c.cityscroll.pages.dev/notices/20260810048/",
            intended_url=NOTICE_URL,
        )
        self.assertEqual(decision["state"], "fail")
        self.assertIn("redirected off", decision["error"])
        self.assertFalse(decision["after_app_ready"])
        self.assertFalse(decision["after_notice_settled"])
        same_origin = decide_notice_readiness(
            notice_snapshot(),
            notice_id=NOTICE,
            http_status=200,
            final_url=NOTICE_URL,
            intended_url=NOTICE_URL,
        )
        self.assertEqual(same_origin["state"], "ready")

    def test_http_failure_is_terminal(self):
        decision = decide_notice_readiness(
            notice_snapshot(),
            notice_id=NOTICE,
            http_status=500,
            final_url=NOTICE_URL,
            intended_url=NOTICE_URL,
        )
        self.assertEqual(decision["state"], "fail")
        self.assertIn("HTTP 500", decision["error"])

    def test_enhancement_pending_waits_and_absent_project_can_settle(self):
        pending = decide_notice_readiness(
            notice_snapshot(reportInstalled=False),
            notice_id=NOTICE,
            http_status=200,
            final_url=NOTICE_URL,
            intended_url=NOTICE_URL,
        )
        self.assertEqual(pending["state"], "wait")
        self.assertIn("enhancement", pending["reason"])
        absent = notice_snapshot(project={"present": False, "visible": False, "text": "", "ownerId": None})
        settled = decide_notice_readiness(
            absent,
            notice_id=NOTICE,
            http_status=200,
            final_url=NOTICE_URL,
            intended_url=NOTICE_URL,
        )
        self.assertEqual(settled["state"], "ready")
        assertions = project_assertions(absent, "", NOTICE)
        self.assertFalse(assertions["project_context_present"])
        self.assertFalse(assertions["project_context_visible"])

    def test_timeouts_cannot_extend_past_the_parent_caps(self):
        self.assertEqual(cap_timeout_ms(90_000, 8_000), 8_000)
        self.assertEqual(cap_timeout_ms(None, 20_000), 20_000)


class SearchReadinessTests(unittest.TestCase):
    def test_search_document_waits_for_inspection_not_generic_main(self):
        waiting = decide_search_readiness(
            {"readyState": "complete", "searchContext": True, "searchEntry": True, "inspectionReady": False, "appReady": False},
            http_status=200,
            final_url=SEARCH_URL,
            intended_url=SEARCH_URL,
            require_app_ready_attr=False,
        )
        self.assertEqual(waiting["state"], "wait")
        ready = decide_search_readiness(
            {"readyState": "interactive", "searchContext": True, "searchEntry": True, "inspectionReady": True, "appReady": False},
            http_status=200,
            final_url=SEARCH_URL,
            intended_url=SEARCH_URL,
            require_app_ready_attr=False,
        )
        self.assertEqual(ready["state"], "ready")
        self.assertEqual(ready["mode"], "search-document")
        generic = decide_search_readiness(
            {"readyState": "complete", "searchContext": False, "appReady": False},
            http_status=200,
            final_url=SEARCH_URL,
            intended_url=SEARCH_URL,
            require_app_ready_attr=False,
        )
        self.assertEqual(generic["state"], "wait")

    def test_offline_spa_search_still_requires_app_ready(self):
        decision = decide_search_readiness(
            {"readyState": "interactive", "appReady": True, "searchContext": False},
            http_status=200,
            final_url=SEARCH_URL,
            intended_url=SEARCH_URL,
            require_app_ready_attr=True,
        )
        self.assertEqual(decision["state"], "ready")
        self.assertEqual(decision["mode"], "spa-search")
        without = decide_search_readiness(
            {"readyState": "complete", "appReady": False, "inspectionReady": True, "searchContext": True, "searchEntry": True},
            http_status=200,
            final_url=SEARCH_URL,
            intended_url=SEARCH_URL,
            require_app_ready_attr=True,
        )
        self.assertEqual(without["state"], "wait")

    def test_redirect_off_intended_origin_is_not_search_readiness(self):
        decision = decide_search_readiness(
            {"readyState": "interactive", "searchContext": True, "searchEntry": True, "inspectionReady": True, "appReady": False},
            http_status=200,
            final_url="https://8f99586c.cityscroll.pages.dev/search/?q=ACEDCA215",
            intended_url=SEARCH_URL,
            require_app_ready_attr=False,
        )
        self.assertEqual(decision["state"], "fail")
        self.assertIn("redirected off", decision["error"])
        self.assertFalse(decision["after_app_ready"])


if __name__ == "__main__":
    unittest.main()
