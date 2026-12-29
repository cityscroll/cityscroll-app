// Track C delivery UI characterization: rollup TOC/quiet one-liners, quiet still-subscribed
// framing, match-evidence salience, prefs/unsub latency honesty, and preview≡email awareness.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  subDigestHtml,
  quietHtml,
  rollupDigestHtml,
} from "../src/alerts.mjs";
import { digestItemAwareness, itemAwarenessHtml } from "../src/lib/digest_item_awareness.mjs";
import { matchEvidence } from "../src/lib/digest.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "../..");

const esc = (s) => String(s == null ? "" : s).replace(/[<>&]/g, (c) =>
  ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));

const TODAY = "2026-08-02";

const solicitation = {
  request_id: "FIX-PREV-SOL-1",
  short_title: "Fixture street materials",
  agency_name: "Department of Transportation",
  type_of_notice_description: "Solicitation",
  section_name: "Procurement",
  due_date: "2026-08-10",
  additional_description_1:
    "Vendors must download the solicitation documents at https://example.com/rfps before submitting. Education programs may apply.",
};

test("quietHtml states still-subscribed and unsub/prefs latency honesty", () => {
  const html = quietHtml(
    "contract money — about “education”",
    "heartbeat",
    "2026-07-15",
    "https://api.cityscroll.org/unsubscribe?token=x",
    "en",
    "",
    "https://cityscroll.org/prefs?token=y",
  );
  assert.match(html, /data-quiet-still-subscribed="1"/);
  assert.match(html, /Nothing new for [\s\S]* since [\s\S]*You are still subscribed/i);
  assert.match(html, /still subscribed/i);
  assert.match(html, /takes effect immediately/i);
  assert.match(html, /next digest/i);
  assert.match(html, /9am Eastern/i);
});

test("weekly-empty quietHtml uses weekly still-subscribed framing", () => {
  const html = quietHtml("hearings", "weekly-empty", "2026-07-28", "https://example.test/u", "en");
  assert.match(html, /still subscribed/i);
  assert.match(html, /weekly/i);
});

test("rollupDigestHtml: TOC jump links + one-line quiet sections", () => {
  const html = rollupDigestHtml({
    sections: [
      {
        label: "Construction",
        kind: "rfp",
        new: 1,
        freshRows: [solicitation],
        keywords: ["education"],
        action: "match",
      },
      {
        label: "Hearings",
        kind: "meetings",
        new: 0,
        freshRows: [],
        action: "none",
      },
      {
        label: "Weekly parks",
        skipped: "weekly",
        new: 0,
      },
    ],
    wantingCount: 1,
    watchCount: 3,
    unsubAllUrl: "https://api.cityscroll.org/unsubscribe?token=all",
    manageUrl: "https://cityscroll.org/prefs?token=m",
    lang: "en",
    today: TODAY,
    totalNew: 1,
    since: "2026-07-20",
  });
  assert.match(html, /data-rollup-toc="1"/);
  assert.match(html, /In this email/);
  assert.match(html, /href="#watch-0-construction"/);
  assert.match(html, /1 of 3 alerts with updates/);
  assert.match(html, /since Mon, Jul 20/);
  assert.match(html, /data-rollup-quiet="1"/);
  assert.match(html, /Hearings — no new matches/);
  assert.match(html, /Weekly parks — weekly/i);
  // Quiet sections must not mount full item chrome (no empty <ul> of items).
  assert.doesNotMatch(html, /id="watch-1-hearings"[\s\S]*<ul/i);
  assert.match(html, /data-match-evidence="1"/);
  assert.match(html, /Matched:/);
  assert.match(html, /takes effect immediately/i);
  assert.match(html, /next digest/i);
});

test("subDigestHtml places match evidence under title and before actions", () => {
  const html = subDigestHtml(
    "education",
    "rfp",
    [solicitation],
    "https://api.cityscroll.org/unsubscribe?token=x",
    "2026-07-20",
    "https://api.cityscroll.org",
    [],
    "en",
    ["education"],
    null,
    "",
    null,
    null,
    TODAY,
  );
  const titleAt = html.indexOf("Fixture street materials");
  const evidenceAt = html.indexOf('data-match-evidence="1"');
  const actionAt = html.indexOf("Read the notice");
  assert.ok(titleAt >= 0 && evidenceAt > titleAt, "evidence after title");
  assert.ok(actionAt > evidenceAt, "actions after evidence");
  assert.match(html, /border-left:3px solid #1a44e0/);
  assert.match(html, /takes effect immediately/i);
  assert.match(html, /next digest/i);
  // Title-only match: no separate evidence line.
  const titleHit = {
    ...solicitation,
    short_title: "Education program services",
    additional_description_1: "No buried keyword here.",
  };
  const titleHtml = subDigestHtml(
    "education", "rfp", [titleHit], "https://u", "2026-07-20",
    "https://api.cityscroll.org", [], "en", ["education"], null, "", null, null, TODAY,
  );
  assert.doesNotMatch(titleHtml, /data-match-evidence="1"/);
});

test("meeting digests render materialized meeting identity and searchable context", () => {
  const html = subDigestHtml(
    "Landmarks meetings",
    "meetings",
    [{
      meeting_id: "meeting:community_board:event-rich",
      request_id: "meeting:community_board:event-rich",
      title: "LANDMARKS 2",
      event_date: "2026-08-17T18:30:00-04:00",
      board_name: "Manhattan Community Board 2",
      committee: { name: "Landmarks 2" },
      venue: { address: "3 Washington Square Village #1A" },
      source_url: "https://board.example/event-rich",
      meeting_documents: [{ attachment_status: "attached", title: "Agenda PDF" }],
    }],
    "https://example.test/unsubscribe",
    "2026-08-14",
  );
  assert.match(html, /LANDMARKS 2/);
  assert.match(html, /Manhattan Community Board 2/);
  assert.match(html, /Landmarks 2/);
  assert.match(html, /Agenda PDF/);
  assert.match(html, /\/meetings\/meeting%3Acommunity_board%3Aevent-rich\//);
});

test("preview awareness and email share one deadline model; the email states the date once", () => {
  const model = digestItemAwareness(solicitation, { kind: "rfp", today: TODAY });
  assert.equal(model.deadline.state, "closing-soon");
  assert.ok(model.action?.label || model.action?.guide?.label);
  assert.match(itemAwarenessHtml(solicitation, esc, "en", { kind: "rfp", today: TODAY }), /Closing soon/);

  const emailHtml = subDigestHtml(
    "fixture", "rfp", [solicitation], "https://u", "2026-07-20",
    "https://api.cityscroll.org", [], "en", [], null, "", null, null, TODAY,
  );
  assert.ok(emailHtml.includes(`${model.deadline.days_left} days left`));
  // The shared deadline model stays in the public module. The compiled
  // application runtime is the only remaining digItemHTML renderer.
  const awareness = readFileSync(join(ROOT, "site/digest_item_awareness.mjs"), "utf8");
  assert.match(awareness, /export function digestItemAwareness/);
  const siteModules = readdirSync(join(ROOT, "site")).filter((name) => name.endsWith(".mjs"));
  for (const name of siteModules) {
    const source = readFileSync(join(ROOT, "site", name), "utf8");
    assert.doesNotMatch(source, /function digItemHTML/, `${name} defines a second digest item renderer`);
  }
  // Following list preview is a documented slim subset (title/summary), not a third dig item model.
  const following = readFileSync(join(ROOT, "site/following_view.mjs"), "utf8");
  assert.match(following, /following-delivery-help|Weekly digest sends Monday/);
  assert.match(following, /previewItem|following-preview/);
});

test("matchEvidence still skips evidence when the title already shows the hit", () => {
  const ev = matchEvidence("Education grant", "body without hit", ["education"]);
  assert.equal(ev.field, "title");
});

test("subDigestHtml catch-up coverage names the last digest date, not a one-day window", () => {
  const html = subDigestHtml(
    "construction",
    "rfp",
    [solicitation],
    "https://api.cityscroll.org/unsubscribe?token=x",
    "2026-08-05",
    "https://api.cityscroll.org",
    [],
    "en",
    ["education"],
    null,
    "",
    null,
    null,
    TODAY,
    true,
  );
  assert.match(html, /data-digest-coverage="catch-up"/);
  assert.match(html, /Catching up: 1 items since your last digest on Wed, Aug 5/);
  assert.doesNotMatch(html, /subscriber:|watch:/);
});

test("rollupDigestHtml catch-up coverage names the last digest date", () => {
  const html = rollupDigestHtml({
    sections: [
      {
        label: "Construction",
        kind: "rfp",
        new: 1,
        freshRows: [solicitation],
        keywords: ["education"],
        action: "match",
      },
      {
        label: "Hearings",
        kind: "meetings",
        new: 0,
        freshRows: [],
        action: "none",
      },
    ],
    wantingCount: 1,
    watchCount: 2,
    unsubAllUrl: "https://api.cityscroll.org/unsubscribe?token=all",
    manageUrl: "https://cityscroll.org/prefs?token=m",
    lang: "en",
    today: TODAY,
    totalNew: 1,
    since: "2026-08-05",
    catchUp: true,
  });
  assert.match(html, /data-digest-coverage="catch-up"/);
  assert.match(html, /Catching up: 1 items since your last digest on Wed, Aug 5/);
  assert.match(html, /1 of 2 alerts with updates/);
});
