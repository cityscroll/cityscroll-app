import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  CONNECTED_RECORD_RELATION_NAMES,
  connectedRecordRelationName,
  noticeConnectedRecordsHtml,
  renderConnectedRecordsSection,
} from "../site/connected_records_section.mjs";
import { renderExamDocument } from "../site/exam_document.mjs";
import { renderEdgeNotice } from "../site/pages_edge.mjs";

const NOTICE_ID = "20240515016";
const SUBJECT = `notice:${NOTICE_ID}`;

function endpoint(ref, label) {
  return { ref, label, href: `/records/${encodeURIComponent(ref)}` };
}

function admitted({ id, kind, from, to, review = "verified", admitted = false }) {
  return {
    id,
    kind,
    from,
    to,
    role: { from: "2024-01-02", to: "2024-06-01" },
    evidence: {
      source: "Example register",
      locator: `row ${id}`,
      source_url: `https://example.gov/evidence/${id}`,
    },
    review: { status: review, reviewed_on: "2025-01-15" },
    ...(admitted ? { admitted: true } : {}),
  };
}

const PINNED_LINKS = {
  links: [
    admitted({
      id: "buy-line",
      kind: "purchase_lineage",
      from: endpoint("purchase:earlier-1", "Earlier purchase 100"),
      to: endpoint(SUBJECT, "This notice"),
    }),
    admitted({
      id: "same-words",
      kind: "recurring_language",
      from: endpoint(SUBJECT, "This notice"),
      to: endpoint("record:wording-2", "Later notice with the same words"),
    }),
    admitted({
      id: "operator",
      kind: "site_operator",
      from: endpoint(SUBJECT, "This notice"),
      to: endpoint("organization:operator-1", "Operator North"),
    }),
    admitted({
      id: "budget",
      kind: "request_project",
      from: endpoint(SUBJECT, "This notice"),
      to: endpoint("project:AB100", "Capital project AB100"),
    }),
    admitted({
      id: "candidate",
      kind: "site_operator",
      from: endpoint(SUBJECT, "This notice"),
      to: endpoint("organization:unresolved-candidate", "Unresolved candidate"),
      review: "candidate",
    }),
    admitted({
      id: "paid",
      kind: "paid_under",
      from: endpoint(SUBJECT, "This notice"),
      to: endpoint("payment:unmapped-1", "A payment"),
    }),
  ],
};

const NOTICE_ROW = {
  request_id: NOTICE_ID,
  short_title: "Forest management",
  agency_name: "Parks & Recreation",
  type_of_notice_description: "Solicitation",
  due_date: "2026-08-20T00:00:00.000",
  pin: "PIN-1",
  additional_description_1: "Public notice text",
};

function footSection(html) {
  const footAt = html.indexOf("data-notice-foot");
  assert.ok(footAt >= 0, "notice foot is present");
  const foot = html.slice(footAt);
  const sectionAt = foot.indexOf('data-connected-records="1"');
  const detailsAt = foot.indexOf("<details");
  return { foot, sectionAt, detailsAt };
}

test("relation names come from one mapping and an unmapped kind is not guessed", () => {
  const en = readFileSync(new URL("../site/i18n.js", import.meta.url), "utf8");
  for (const [id, entry] of Object.entries(CONNECTED_RECORD_RELATION_NAMES)) {
    const [kind, side] = id.split("|");
    assert.equal(connectedRecordRelationName(kind, side)?.label, entry.label);
    assert.match(en, new RegExp(`${entry.key}: "${entry.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
  }
  assert.equal(connectedRecordRelationName("paid_under", "out"), null);
  assert.equal(connectedRecordRelationName("paid_under", "in"), null);
  const narrowed = Object.fromEntries(
    Object.entries(CONNECTED_RECORD_RELATION_NAMES).filter(([id]) => !id.startsWith("purchase_lineage|")),
  );
  const html = renderConnectedRecordsSection({
    links: PINNED_LINKS,
    subjectRef: SUBJECT,
    pagePath: `/notices/${NOTICE_ID}`,
    names: narrowed,
  });
  assert.doesNotMatch(html, /Purchase lineage|Follows an earlier purchase|Followed by a later purchase|Paid under|paid under/);
  assert.match(html, /Same wording as/);
});

test("a notice with admitted links shows the section without a disclosure", () => {
  const html = renderEdgeNotice(NOTICE_ROW, NOTICE_ID, null, null, { reviewedLinks: PINNED_LINKS });
  const { sectionAt, detailsAt, foot } = footSection(html);
  assert.ok(sectionAt >= 0, "section is in the foot");
  assert.ok(detailsAt > sectionAt, "section is before any disclosure");
  const section = foot.slice(sectionAt, detailsAt);
  assert.equal((section.match(/class="connected-records-evidence"/g) || []).length, 3);
  assert.match(section, /Follows an earlier purchase/);
  assert.match(section, /Same wording as/);
  assert.match(section, /Names a capital project/);
  assert.doesNotMatch(section, /class="connected-records-relation"[^>]*>Operator</);
  assert.match(section, /why we think these are related/);
  assert.match(section, /https:\/\/example\.gov\/evidence\//);
  assert.match(section, /All 4 connections/);
  assert.match(section, /Jan 2, 2024/);
  assert.doesNotMatch(section, /2024-01-02/);
  assert.doesNotMatch(html, /Unresolved candidate/);
  assert.doesNotMatch(html, /Paid under/);
  assert.equal(section.includes("<details"), false);
  const browser = noticeConnectedRecordsHtml({ request_id: NOTICE_ID, reviewed_links: PINNED_LINKS });
  assert.equal(browser, noticeConnectedRecordsHtml({ request_id: NOTICE_ID, reviewed_links: PINNED_LINKS }));
  assert.ok(html.includes(browser));
});

test("a notice with no admitted link leaves the section out", () => {
  const html = renderEdgeNotice(NOTICE_ROW, NOTICE_ID);
  assert.equal((html.match(/data-connected-records/g) || []).length, 0);
  assert.equal(noticeConnectedRecordsHtml({ request_id: NOTICE_ID, reviewed_links: { links: [] } }), "");
  assert.doesNotMatch(html, /Connected records/);
});

test("an exam page uses the same section when it already holds admitted links", () => {
  const examId = "4001";
  const subject = `exam:${examId}`;
  const links = {
    links: [
      admitted({
        id: "exam-words",
        kind: "recurring_language",
        from: endpoint(subject, "Exam 4001"),
        to: endpoint("record:notice-9", "A notice with the same words"),
      }),
    ],
  };
  const html = renderExamDocument({ exam_number: examId, title: "Example exam" }, {
    today: "2026-06-01",
    reviewedLinks: links,
    includeScript: false,
  });
  assert.match(html, /data-connected-records="1"/);
  assert.match(html, /Same wording as/);
  assert.match(html, /class="connected-records-evidence"/);
  const empty = renderExamDocument({ exam_number: examId, title: "Example exam" }, {
    today: "2026-06-01",
    includeScript: false,
  });
  assert.equal((empty.match(/data-connected-records/g) || []).length, 0);
});
