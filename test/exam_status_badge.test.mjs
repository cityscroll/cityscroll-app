import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { examStatusBadgeHTML } from "../site/exam_status_badge.mjs";

test("an open exam carries one badge: state and days left", () => {
  const html = examStatusBadgeHTML({
    statusLabel: "Open now",
    countdown: "12 days left",
    statusClass: "open",
    edge: "people:window:open",
    filterHref: "/browse/exams/?window=open",
    openBand: "imminent",
    noticePosted: true,
    escape: (value) => String(value),
  });
  assert.equal((html.match(/<button/g) || []).length, 1);
  assert.match(html, />Open now · 12 days left<\/button>/);
  assert.match(html, /data-open-window-band="imminent"/);
  assert.match(html, /data-noe-state="posted"/);
  assert.doesNotMatch(html, /Apply now|imminent<|NOE posted/);
});

test("a badge with no link is one static fact", () => {
  const html = examStatusBadgeHTML({ statusLabel: "Closed", statusClass: "closed", escape: (value) => String(value) });
  assert.equal(html, '<span class="ui-static-fact career-status-fact closed">Closed</span>');
});

