"""Regression proof for the sitewide visual hygiene gate's own detectors.

The browser run is test/functional/visual_hygiene_sitewide.py. This proof needs no
browser: it feeds the gate's text and metric checks the exact defects Round 1
shipped and asserts each one is reported, and that clean text is not.
"""

import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).parent / "assets"))
from visual_hygiene_gate import (  # noqa: E402
    BLANK_MIN_RUN_PX,
    DIAMOND,
    VIEWPORTS,
    largest_blank_run,
    leaks_in,
    static_failures,
)

CLEAN = {
    "overflowX": False,
    "scrollWidth": 1440,
    "innerWidth": 1440,
    "clipped": [],
    "mashed": [],
    "dupTools": [],
    "diamonds": 0,
    "emptyTrav": 0,
    "emptyFilterRows": [],
    "paint": [],
    "paintTruncated": False,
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


SEARCH_BAR = (182, 360, 1258, 406)
HEADING = (182, 190, 700, 230)


def card_column(left, right, count, *, top=540, height=76, gap=12):
    """A column of ``count`` stacked cards, each one painted box."""
    return [(left, top + i * (height + gap), right, top + i * (height + gap) + height) for i in range(count)]


def grid(columns, count, *, left=182, width=1076, top=540, height=76, gap=12):
    """``count`` cards laid out across ``columns`` equal columns."""
    column_width = (width - gap * (columns - 1)) / columns
    rects = []
    for index in range(count):
        row, col = divmod(index, columns)
        x = left + col * (column_width + gap)
        y = top + row * (height + gap)
        rects.append((x, y, x + column_width, y + height))
    return rects


class BlankRegion(unittest.TestCase):
    def failures(self, rects, **overrides):
        return static_failures("/x/", "desktop ssr", {**CLEAN, "paint": rects, **overrides}, forbid_diamond=True)

    def test_a_narrow_list_beside_an_empty_column_fails(self):
        # The Meetings static document as first shipped: a 349px column of cards
        # under a full-width search bar, with the right 65% of the page unpainted.
        rects = [HEADING, SEARCH_BAR, *card_column(182, 531, 40)]
        blank = largest_blank_run(rects)
        self.assertGreaterEqual(blank["height"], BLANK_MIN_RUN_PX)
        self.assertGreaterEqual(blank["gap"], 700)
        failures = self.failures(rects)
        self.assertEqual(len(failures), 1)
        self.assertIn("large blank region", failures[0])

    def test_a_list_that_fills_the_column_passes(self):
        for columns in (1, 2, 3):
            self.assertEqual(self.failures([HEADING, SEARCH_BAR, *grid(columns, 40)]), [], columns)

    def test_a_short_gap_beside_a_heading_passes(self):
        rects = [HEADING, SEARCH_BAR, *grid(3, 12)]
        self.assertLess(largest_blank_run(rects)["height"], BLANK_MIN_RUN_PX)
        self.assertEqual(self.failures(rects), [])

    def test_a_last_row_with_one_card_passes(self):
        self.assertEqual(self.failures([HEADING, SEARCH_BAR, *grid(3, 10)]), [])

    def test_a_narrow_mobile_column_passes(self):
        rects = [(22, 360, 368, 406), *card_column(22, 368, 60)]
        self.assertEqual(self.failures(rects, scrollWidth=390, innerWidth=390), [])

    def test_two_lanes_where_the_shorter_one_ends_early_pass(self):
        # Now: two lanes of about half the column each; the shorter lane ends first.
        lanes = [*card_column(182, 708, 16, top=540, height=300), *card_column(732, 1258, 2, top=540, height=300)]
        blank = largest_blank_run([HEADING, SEARCH_BAR, *lanes])
        self.assertLess(blank["height"], BLANK_MIN_RUN_PX)
        self.assertEqual(self.failures([HEADING, SEARCH_BAR, *lanes]), [])
        # With the shorter lane gone, the same tall lane beside nothing is a blank region.
        alone = [*card_column(182, 531, 16, top=540, height=300)]
        self.assertTrue(self.failures([HEADING, SEARCH_BAR, *alone]))

    def test_a_truncated_paint_list_is_not_judged(self):
        self.assertEqual(self.failures([HEADING, SEARCH_BAR, *card_column(182, 531, 40)], paintTruncated=True), [])

    def test_a_tall_band_with_nothing_in_it_fails(self):
        rects = [HEADING, SEARCH_BAR, (182, 1400, 1258, 1476)]
        self.assertTrue(self.failures(rects))

    def test_a_page_with_nothing_painted_is_not_judged(self):
        self.assertEqual(largest_blank_run([])["height"], 0)
        self.assertEqual(self.failures([]), [])


class FilterRows(unittest.TestCase):
    def test_a_label_with_no_options_fails(self):
        rows = [{"label": "Current stage", "group": "meetingsprocessrail"}]
        failures = static_failures("/x/", "desktop ssr", {**CLEAN, "emptyFilterRows": rows}, forbid_diamond=True)
        self.assertEqual(len(failures), 1)
        self.assertIn("zero options", failures[0])
        self.assertIn("Current stage", failures[0])

    def test_every_filter_row_with_options_passes(self):
        self.assertEqual(static_failures("/x/", "desktop ssr", CLEAN, forbid_diamond=True), [])


if __name__ == "__main__":
    unittest.main()
