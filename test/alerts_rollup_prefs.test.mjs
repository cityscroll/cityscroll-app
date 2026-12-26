import { SITE_SOURCE } from "./helpers/site_source.mjs";
/**
 * Characterization: multi-watch digest rollup + preference surface on #alerts.
 *
 * Pure helpers group demo watches by topic/agency/geography and build a
 * consolidated digest preview model. UI mounts on #alerts?view=rollup and
 * reuses worker account-level rollup (no second delivery product).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  PREFS_CUTOVER_COPY,
  ROLLUP_GROUP_DIMS,
  buildRollupPreviewModel,
  demoRollupPreviewModel,
  demoRollupWatches,
  groupWatchesForRollup,
  shouldShowAccountRollup,
  watchDimension,
} from "../site/alerts_rollup_prefs.mjs";

// Fixture C — test/digest_preview_awareness.test.mjs / fixture-ledger.json id "C".
const FIXTURE_C_ROW = {
  request_id: "FIX-PREV-SOL-1",
  short_title: "Fixture street materials",
  agency_name: "Department of Transportation",
  type_of_notice_description: "Solicitation",
  due_date: "2026-08-10",
};

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = SITE_SOURCE;
const i18n = readFileSync(join(ROOT, "site/i18n.js"), "utf8");
const alertsApp = readFileSync(join(ROOT, "site/app/alerts.mjs"), "utf8");

test("demo account has more than one active watch so rollup applies", () => {
  const watches = demoRollupWatches();
  assert.ok(watches.length > 1);
  assert.equal(shouldShowAccountRollup(watches), true);
  assert.equal(
    shouldShowAccountRollup([{ lens: "money", filter: {}, paused: false }]),
    false,
  );
});

test("group by topic / agency / geography clusters related watches", () => {
  const watches = demoRollupWatches();
  const byTopic = groupWatchesForRollup(watches, "topic");
  assert.ok(byTopic.length >= 2);
  assert.ok(byTopic.every((g) => g.dimension === "topic" && g.watches.length >= 1));

  const byAgency = groupWatchesForRollup(watches, "agency");
  const agencyLabels = byAgency.map((g) => g.label);
  assert.ok(agencyLabels.some((l) => /Education/i.test(l)));
  assert.ok(agencyLabels.some((l) => /Transportation/i.test(l)));

  const byGeo = groupWatchesForRollup(watches, "geography");
  assert.ok(byGeo.some((g) => /Lower East Side/i.test(g.label)));
  assert.ok(byGeo.some((g) => /unscoped|Citywide/i.test(g.label)));
});

test("empty agency/geography dimensions use honest unscoped labels", () => {
  const moneyAny = watchDimension({ lens: "money", filter: { keywords: ["it"] } }, "agency");
  assert.equal(moneyAny.label, "Any agency");
  const moneyGeo = watchDimension({ lens: "money", filter: { keywords: ["it"] } }, "geography");
  assert.equal(moneyGeo.label, "Citywide or unscoped");
});

test("rollup preview model uses multi-watch subject and section-per-watch body", () => {
  const model = demoRollupPreviewModel();
  assert.equal(model.rollupApplies, true);
  assert.equal(model.watchCount, 3);
  assert.ok(model.totalNew >= 1);
  assert.equal(model.subject, "CityScroll: 3 new updates — 3 watches");
  assert.match(model.summaryLine, /of 3 watches/);
  assert.match(model.summaryLine, /\d+ new ·/);
  assert.equal(model.sections.length, 3);
  assert.equal(model.cutover, PREFS_CUTOVER_COPY);
  assert.ok(Array.isArray(model.toc));
  assert.equal(model.toc.length, 3);
  assert.ok(ROLLUP_GROUP_DIMS.includes(model.groupBy));
});

test("paused watches are excluded from rollup groups and preview", () => {
  const watches = [
    ...demoRollupWatches(),
    { key: "sub:paused", lens: "rules", filter: { keywords: ["ebike"] }, paused: true, query: "paused rules" },
  ];
  const groups = groupWatchesForRollup(watches, "topic");
  assert.ok(!groups.some((g) => g.watches.some((w) => w.key === "sub:paused")));
  const model = buildRollupPreviewModel(watches);
  assert.equal(model.watchCount, 3);
});

// Card 1 of the procurement-pursuit-decision workstream: when every active
// watch in the rollup is money-lens (procurement), the subject leads with the
// opportunity itself — Fixture C as lead, "(+2)" for the two other matches —
// while every watch still gets its own body section (every-watch honesty).
test("all-procurement rollup leads the subject with the opportunity, keeps every watch's section", () => {
  const watches = [
    {
      key: "sub:proc-lead",
      lens: "money",
      filter: { keywords: ["street materials"] },
      query: "Contracts and RFPs — about \"street materials\"",
      freq: "daily",
      paused: false,
      sampleRows: [FIXTURE_C_ROW],
    },
    {
      key: "sub:proc-second",
      lens: "money",
      filter: { keywords: ["boiler"] },
      query: "Contracts and RFPs — about \"boiler\"",
      freq: "daily",
      paused: false,
      sampleRows: [{
        request_id: "FIX-ROLLUP-2",
        short_title: "Boiler replacement",
        agency_name: "Citywide Administrative Services",
        type_of_notice_description: "Award",
        contract_amount: 90000,
      }],
    },
    {
      key: "sub:proc-third",
      lens: "money",
      filter: { keywords: ["elevator"] },
      query: "Contracts and RFPs — about \"elevator\"",
      freq: "daily",
      paused: false,
      sampleRows: [{
        request_id: "FIX-ROLLUP-3",
        short_title: "Elevator modernization",
        agency_name: "Housing Authority",
        type_of_notice_description: "Award",
        contract_amount: 120000,
      }],
    },
  ];
  const model = buildRollupPreviewModel(watches, { groupBy: "topic" });
  assert.equal(model.subject, "DOT · Fixture street materials · closes Aug 10 (+2)");
  // Every watch keeps its own section/TOC entry beneath the lead subject.
  assert.equal(model.sections.length, 3);
  assert.equal(model.toc.length, 3);
  assert.ok(model.sections.some((s) => s.key === "sub:proc-second"));
  assert.ok(model.sections.some((s) => s.key === "sub:proc-third"));
});

test("mixed-lens rollup (not all watches money) keeps the existing multi-watch subject", () => {
  // demoRollupWatches() mixes money/land/entity — the opportunity-first
  // subject only applies when every active watch is money-lens.
  const model = demoRollupPreviewModel();
  assert.match(model.subject, /3 watches/);
});

test("#alerts mounts rollup prefs panel and group-by chips", () => {
  assert.match(html, /id="alerts-rollup-prefs"/);
  assert.match(html, /id="rollupgroupby"/);
  assert.match(html, /id="alerts-rollup-emailmock"/);
  assert.match(html, /id="alertsPrefsManage"/);
  assert.match(html, /function renderAlertsRollupPrefs/);
  assert.match(html, /function initAlertsRollupPrefs/);
  assert.match(html, /import\("\.\.\/alerts_rollup_prefs\.mjs"\)/);
  assert.match(html, /view"\) === "rollup"/);
});

test("English i18n carries alerts rollup preference keys", () => {
  for (const key of [
    "alerts_rollup_summary",
    "alerts_rollup_heading",
    "alerts_rollup_lead",
    "alerts_rollup_group_label",
    "alerts_rollup_group_topic",
    "alerts_rollup_group_agency",
    "alerts_rollup_group_geography",
    "alerts_rollup_email_heading",
    "alerts_rollup_prefs_lead",
    "alerts_rollup_manage_btn",
    "alerts_rollup_cutover",
    "alerts_rollup_digest_footer",
  ]) {
    assert.match(i18n, new RegExp(`${key}\\s*:`), `missing en key ${key}`);
  }
});

test("public demo contract opens the top-level watch manager in Following", () => {
  const demo = JSON.parse(readFileSync(join(ROOT, "site/demo/demo-links.json"), "utf8"));
  const entry = demo.entries.find((row) => row.id === "alerts-rollup-prefs");
  assert.ok(entry, "demo-links must include alerts-rollup-prefs");
  assert.equal(entry.feature, "alerts-rollup-prefs");
  assert.equal(entry.url, "following/?tab=watches");
  assert.equal(entry.expectations.pathname, "/following/");
  assert.ok(entry.expectations.visible.some((loc) => loc.selector === "#your-following" && loc.text === "Your watches"));
  assert.ok(entry.expectations.visible.some((loc) => loc.selector === "[data-personal-watch-list]"));
});

test("the owning client module documents the alerts rollup prefs surface", () => {
  assert.match(alertsApp, /alerts-rollup-prefs|#alerts\?view=rollup|multi-watch digest rollup/i);
});
