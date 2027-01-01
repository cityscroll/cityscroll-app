// What a reader sees in a digest email: one date per item in words, a short item,
// one button, a readable footer, and a heading and subject that state the news.
import { test } from "node:test";
import assert from "node:assert/strict";

import { processOneSub, quietHtml, rollupDigestHtml, subDigestHtml } from "../src/alerts.mjs";
import { isExpectedCatchUpExplosion } from "../src/digest_shadow.mjs";
import { newsHeadline, newsNounFor, nextDateLine } from "../src/lib/digest_email.mjs";
import { NEWS_STRINGS } from "../../site/digest_news_headline.mjs";
import { emailT, EMAIL_STRINGS } from "../src/lib/i18n.mjs";

const TODAY = "2026-12-25";
const SINCE = "2026-12-18";
const EMAIL = ["buyer", "example.com"].join("@");
const ISO_DATE = /\d{4}-\d{2}-\d{2}/;

const contact = {
  email: EMAIL,
  contact_phone: "555-0100",
  pin: "81026P0002001",
  selection_method_description: "Competitive Sealed Bids",
};
const notice = {
  ...contact,
  request_id: "20261201001",
  short_title: "Hoist maintenance",
  agency_name: "Department of Buildings",
  type_of_notice_description: "Solicitation",
  due_date: "2026-12-29T00:00:00.000",
  additional_description_1: "Citywide elevator inspection. Proposals at https://example.com/rfps.",
};

const FIXTURES = [
  { name: "notice", kind: "rfp", button: "Read the notice", row: notice },
  {
    name: "intent notice",
    kind: "rfp",
    button: "Read the notice",
    row: { ...notice, request_id: "20261201002", type_of_notice_description: "Intent to Award", vendor_name: "Acme LLC", contract_amount: 5000 },
  },
  {
    name: "meeting notice",
    kind: "meetings",
    button: "See the meeting",
    extras: ["Add to calendar", "Join online"],
    row: {
      ...contact,
      request_id: "20261201003",
      short_title: "Public hearing on elevator rules",
      section_name: "Public Hearings and Meetings",
      type_of_notice_description: "Public Hearings",
      agency_name: "City Planning Commission",
      event_date: "2026-12-29T10:00:00.000",
      building_name: "Room 120",
      street_address_1: "1 Centre Street",
      additional_description_1: "Join the elevator hearing on Zoom: https://zoom.us/j/123456789.",
    },
  },
  {
    name: "meeting record",
    kind: "meetings",
    button: "See the meeting",
    row: {
      meeting_id: "meeting:community_board:event-1",
      title: "Land Use Committee",
      board_name: "Manhattan Community Board 2",
      event_date: "2026-12-29T18:30:00",
      venue: { address: "3 Washington Square Village" },
      source_url: "https://example.com/event",
      meeting_documents: [{ attachment_status: "attached", title: "Agenda PDF" }],
    },
  },
  {
    name: "exam",
    kind: "exam",
    button: "See the exam",
    row: { exam_number: "7001", title: "Police Officer", application_start: "2026-12-01", application_end: "2026-12-29", open_window_band: "imminent", notice_url: "https://example.com/noe" },
  },
  {
    name: "rezone",
    kind: "rezone",
    button: "See the project on ZAP",
    row: { project_id: "2026M0001", project_name: "Harbor rezoning", public_status: "In Public Review", borough: "Manhattan", community_district: "1", current_milestone_date: "2026-12-29" },
  },
  {
    name: "obligation",
    kind: "obligation",
    button: "See the agency's mandates",
    row: { agency_name: "Department of Parks", duty_text: "Publish an annual tree report", deadline_date: "2026-12-29", days_to_deadline: 4, predicted_event: true, expected_event_label: "Report expected", legistar_url: "https://example.com/law", citation: "LL 1 of 2024" },
  },
  {
    name: "district",
    kind: "district",
    button: "Read the notice",
    row: { ...notice, request_id: "20261201004", district_kind: "award", district_section: "awards", district_item_id: "award:1", type_of_notice_description: "Award", vendor_name: "Acme LLC", contract_amount: 90000 },
  },
  {
    name: "council matter",
    kind: "meetings",
    button: "See the matter",
    row: { matter_update_key: "matter:1", matter_id: "78605", short_title: "Elevator safety bill", kind: "occurred" },
  },
  {
    name: "procurement",
    kind: "rfp",
    button: "See the contract",
    row: { procurement_id: "proc:1", short_title: "Elevator modernization", agency_name: "NYCHA", primary_stage: "solicitation", due_date: "2026-12-29", contract_amount: 120000 },
  },
  {
    name: "rule",
    kind: "rules",
    button: "Read the notice",
    row: {
      request_id: "20261201005",
      short_title: "Curb-use rule",
      section_name: "Agency Rules",
      agency_name: "Department of Transportation",
      temporal_action: { kind: "rules-comment-open", event_at: "2026-12-29", url: "https://example.com/rule" },
    },
  },
  {
    name: "property",
    kind: "property",
    button: "Read the notice",
    row: { ...notice, request_id: "20261201006", type_of_notice_description: "Public Hearings", property_watch: { matched_at_stage: "hearing" } },
  },
];

const render = (fixture, lang = "en") => subDigestHtml(
  "elevator watch", fixture.kind, [fixture.row], "https://api.cityscroll.org/unsubscribe?token=x", SINCE,
  "https://api.cityscroll.org", [], lang, ["elevator"], null, "", null, "https://cityscroll.org/following/", TODAY,
);

// Tags and attributes removed: what is left is what the reader reads.
const visible = (html) => html.replace(/<[^>]+>/g, " ");
const itemsOf = (html) => [...html.matchAll(/<li data-digest-item="1"[\s\S]*?<\/li>/g)].map((m) => m[0]);
const linesOf = (item) => item
  .replace(/<\/?(?:li|div|p|ul)\b[^>]*>|<br\s*\/?>/g, "\n")
  .replace(/<[^>]+>/g, "")
  .split("\n")
  .filter((line) => line.replace(/&nbsp;/g, " ").trim());
const buttonsOf = (html) => html.match(/<a [^>]*style="[^"]*background:#1a44e0[^"]*"/g) || [];

for (const fixture of FIXTURES) {
  test(`${fixture.name}: short item, one date in words, one button`, () => {
    for (const lang of ["en", "es"]) {
      const html = render(fixture, lang);
      assert.doesNotMatch(visible(html), ISO_DATE);
      assert.doesNotMatch(html, /#999/);
      const items = itemsOf(html);
      assert.equal(items.length, 1);
      const lines = linesOf(items[0]);
      assert.ok(lines.length <= 5, `${lang} ${lines.length} lines: ${lines.join(" | ")}`);
      assert.equal(buttonsOf(items[0]).length, 1);
      // Linked title, one button, and at most one source link.
      // A hearing notice also keeps its calendar and join actions.
      const anchors = items[0].match(/<a /g).length;
      assert.ok(anchors <= 3 + (fixture.extras?.length || 0), `${anchors} links`);
      assert.doesNotMatch(items[0], /mailto:|tel:|81026P0002001|555-0100|Competitive Sealed/);
    }
    const [item] = itemsOf(render(fixture));
    assert.ok(item.includes(`>${fixture.button}</a>`), fixture.button);
    for (const label of fixture.extras || []) assert.ok(item.includes(`style="font-size:14px">${label}</a>`), label);
    // The same day never appears twice on one item.
    assert.ok((visible(item).match(/Dec 29/g) || []).length <= 1, visible(item));
  });
}

test("a rezoning item links the title and the button to the ZAP project", () => {
  const [item] = itemsOf(render(FIXTURES.find((f) => f.name === "rezone")));
  assert.equal(item.match(/<a /g).length, 2);
  assert.equal(item.match(/href="https:\/\/zap\.planning\.nyc\.gov\/projects\/2026M0001"/g).length, 2);
});

test("dates read as a weekday and day, with time and days left where known", () => {
  assert.match(visible(render(FIXTURES[0])), /Due Tue, Dec 29 · 4 days left/);
  assert.match(visible(render(FIXTURES[2])), /On Tue, Dec 29, 10:00 AM · 4 days left/);
  assert.match(visible(render(FIXTURES[0], "es")), /Vence mar, 29 dic · quedan 4 días/);
});

test("heading states count and kind, then label, since date and nearest deadline", () => {
  const html = subDigestHtml(
    "elevator watch", "rfp",
    [{ ...notice, request_id: "20261201007", due_date: "2027-01-08" }, notice],
    "#u", SINCE, "https://api.cityscroll.org", [], "en", [], null, "", null, null, TODAY,
  );
  assert.match(html, /<h2[^>]*>2 new bids<\/h2>/);
  assert.match(visible(html), /elevator watch · since Fri, Dec 18 · next due Tue, Dec 29/);
});

test("rollup and quiet emails keep readable footers and worded dates", () => {
  const rollup = rollupDigestHtml({
    sections: FIXTURES.map((f) => ({ label: f.name, kind: f.kind, new: 1, freshRows: [f.row] })),
    unsubAllUrl: "#u", manageUrl: "#m", today: TODAY, since: SINCE, totalNew: FIXTURES.length, wantingCount: FIXTURES.length,
  });
  assert.doesNotMatch(visible(rollup), ISO_DATE);
  assert.doesNotMatch(rollup, /#999/);
  assert.equal(buttonsOf(rollup).length, FIXTURES.length);
  assert.match(rollup, /<h2[^>]*>\d+ new updates<\/h2>/);
  assert.match(rollup, /color:#5b6470;font-size:13\.5px/);

  for (const action of ["weekly-empty", "heartbeat"]) {
    const quiet = quietHtml("elevator watch", action, SINCE, "#u", "en", "", "#m", null, [], TODAY);
    assert.doesNotMatch(visible(quiet), ISO_DATE);
    assert.doesNotMatch(quiet, /#999/);
    assert.match(quiet, /color:#5b6470;font-size:13\.5px/);
    assert.equal((quiet.match(/data-quiet-still-subscribed="1"/g) || []).length, 1);
    assert.equal((visible(quiet).match(/still subscribed/g) || []).length, 1);
    assert.match(visible(quiet), /Nothing new for\s+elevator watch\s+since Fri, Dec 18\./);
  }
});

test("headline and next-date wording covers every language", () => {
  const rows = [notice];
  const groups = [{ rows, kind: "rfp" }];
  assert.equal(newsHeadline({ count: 3, noun: newsNounFor(groups) }), "3 new bids");
  assert.equal(newsHeadline({ count: 1, noun: "meetings" }), "1 new meeting");
  assert.equal(newsHeadline({ count: 2, noun: "bids", lang: "es" }), "2 licitaciones nuevas");
  assert.equal(nextDateLine(groups, { today: TODAY }), "next due Tue, Dec 29");
  assert.deepEqual(Object.keys(EMAIL_STRINGS.es).sort(), Object.keys(EMAIL_STRINGS.en).sort());
  assert.deepEqual(Object.keys(NEWS_STRINGS.es).sort(), Object.keys(NEWS_STRINGS.en).sort());
});

async function send(sub, rows, today = TODAY) {
  const store = new Map();
  const env = {
    ALERT_STATE: { get: async (k) => store.get(k) ?? null, put: async (k, v) => { store.set(k, String(v)); } },
    RESEND_API_KEY: "test-key",
    TOKEN_SECRET: "s".repeat(32),
    CONFIRM_BASE: "https://api.cityscroll.org",
  };
  const sent = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes("api.resend.com/emails")) {
      sent.push(JSON.parse(options.body));
      return Response.json({ id: "email-1" });
    }
    return Response.json(rows);
  };
  try {
    const result = await processOneSub(env, sub, {
      FROM: "CityScroll", LIVE: true, heartbeatDays: 14, today, isMonday: false,
      counts: () => ({ "per-run": 0, daily: 0 }), caps: { "per-run": 25, daily: 50 }, onSent: async () => {},
    });
    assert.equal(result.error, undefined, JSON.stringify(result));
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(sent.length, 1);
  return sent[0];
}

const moneySub = (createdAt) => ({
  key: "sub:email-basics", email: EMAIL, lens: "money", filter: { keywords: ["hoist"] },
  freq: "daily", channel: "email", createdAt, lang: "en",
});

test("subject gives count and kind, nearest deadline, then the label", async () => {
  const sub = { ...moneySub("2026-12-24T00:00:00.000Z"), lens: "property" };
  const mail = await send(sub, [{ ...notice, section_name: "Property Disposition" }]);
  assert.match(mail.subject, /^CityScroll: 1 new property notice, next due Tue, Dec 29 — .*hoist/);
});

test("a money watch keeps the opportunity-first subject", async () => {
  const mail = await send(moneySub("2026-12-24T00:00:00.000Z"), [notice]);
  assert.match(mail.subject, /^Buildings · Hoist maintenance · closes December 29, 2026/);
});

test("catch-up subject keeps the phrase the recovery check reads", async () => {
  const mail = await send(moneySub("2026-12-01T00:00:00.000Z"), [notice]);
  assert.match(mail.subject, /^CityScroll: catching up — 1 new bid since your last digest on Tue, Dec 1, next due Tue, Dec 29 — /);
  assert.equal(isExpectedCatchUpExplosion({}, [{ subject: mail.subject }]), true);
  // Subjects already stored in the earlier form still match.
  const earlier = emailT("en", "catch_up_subject", { news: "4 new", date: "Aug 5", next: "", label: "x" });
  assert.equal(isExpectedCatchUpExplosion({}, [{ subject: earlier }]), true);
});
