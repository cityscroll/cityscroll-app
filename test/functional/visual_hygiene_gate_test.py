"""Regression proof for the sitewide visual hygiene gate's own detectors.

The browser run is test/functional/visual_hygiene_sitewide.py. This proof needs no
browser: it feeds the gate's text and metric checks the exact defects Round 1
shipped and asserts each one is reported, and that clean text is not.
"""

import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).parent / "assets"))
from visual_hygiene_gate import DIAMOND, VIEWPORTS, leaks_in, static_failures  # noqa: E402

CLEAN = {
    "overflowX": False,
    "scrollWidth": 1440,
    "innerWidth": 1440,
    "clipped": [],
    "mashed": [],
    "dupTools": [],
    "diamonds": 0,
    "emptyTrav": 0,
    "text": "Open now · 12 days left. $55,942-$109,352. All stages 81",
    "detailsText": "",
}


def names(text: str, details: str = "") -> set[str]:
    return {name for name, _ in leaks_in(text, details)}


class LeakDetectors(unittest.TestCase):
    def test_round_one_defects_are_each_reported(self):
        self.assertIn("jammed_stage_count", names("All stages81 Scheduled59 Agenda17"))
        self.assertIn("jammed_stage_count", names("OTHER RULE NOTICES88"))
        self.assertIn("jammed_inspect", names("210202702CSInspect"))
        self.assertIn("half_cent_currency", names("Amount $253,549.7 awarded"))
        self.assertIn("raw_iso_millis", names("Due 2026-12-02T10:00:00.000"))
        self.assertIn("raw_html_tag", names("Notice text &lt;p&gt;Bid", ""))
        self.assertIn("raw_html_tag", names("Notice", "<details><p>Bid</p></details>"))

    def test_clean_text_is_not_reported(self):
        self.assertEqual(names(CLEAN["text"]), set())
        self.assertEqual(names("$253,549.70 and $1.5M and $2K"), set())
        self.assertEqual(names("All stages 81 Scheduled 59"), set())

    def test_both_viewports_and_the_diamond_constant(self):
        self.assertEqual([(w, h) for _, w, h in VIEWPORTS], [(1440, 900), (390, 844)])
        self.assertEqual(DIAMOND, "◆")


class StaticFailures(unittest.TestCase):
    def failures(self, **overrides):
        return static_failures("/x/", "desktop ssr", {**CLEAN, **overrides}, forbid_diamond=True)

    def test_clean_page_has_no_failures(self):
        self.assertEqual(self.failures(), [])

    def test_each_geometry_defect_fails(self):
        self.assertTrue(self.failures(overflowX=True, scrollWidth=1500))
        self.assertTrue(self.failures(clipped=[{"text": "Archived awards an"}]))
        self.assertTrue(self.failures(mashed=["Browse public records | Follow public records (gap=0px)"]))
        self.assertTrue(self.failures(dupTools=[{"panel": "main", "count": 2}]))
        self.assertTrue(self.failures(emptyTrav=1))

    def test_a_surviving_diamond_fails_only_when_forbidden(self):
        self.assertTrue(self.failures(diamonds=3))
        allowed = static_failures("/x/", "desktop ssr", {**CLEAN, "diamonds": 3}, forbid_diamond=False)
        self.assertEqual(allowed, [])


if __name__ == "__main__":
    unittest.main()
