// Browser check of the contract clock on the oversight page: citywide counts,
// the pending table, the stage clock, a failed feed, and keyboard focus on a link.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { renderLeadDetailPage } from "../../site/lead_page.mjs";

const LEADS_DOC = JSON.parse(readFileSync(new URL("../../site/data/leads.json", import.meta.url), "utf8"));
const RENDERED_LEAD_HTML = renderLeadDetailPage(LEADS_DOC, "retroactive-registration");

const PAYLOAD = {
  ok: true,
  asOf: "2026-12-29",
  pendingPastStart: {
    citywide: { standard: 2, discretionary: 1, pool: 1, total: 4 },
    agencies: [{ agency: "Department of Parks and Recreation", standard: 2, discretionary: 0, pool: 0 }],
    contracts: [{
      pin: "84626P0001",
      agency: "Department of Parks and Recreation",
      vendor: "North Lawn Care",
      amountUsd: 250000,
      startDate: "2026-10-01",
      daysPastStart: 89,
      stratum: "standard",
      checkbookUrl: "https://www.checkbooknyc.com/smart_search/citywide?search_term=CT184626",
      epinUrl: "/browse/contracts/?q=84626P0001",
    }],
  },
  stages: [
    { label: "Solicitation open", medianDays: 40, p75Days: 55, p90Days: 80, benchmarkDays: 50, matched: 12 },
    { label: "Award / public comment", medianDays: 120, p75Days: 150, p90Days: 200, benchmarkDays: 130, matched: 9 },
    { label: "Comptroller pending", medianDays: 90, p75Days: 110, p90Days: 140, benchmarkDays: 100, matched: 4 },
    { label: "Registered", medianDays: 21, p75Days: 30, p90Days: 45, benchmarkDays: 30, matched: 3 },
  ],
  note: "An observed percentile beside a City Comptroller benchmark is a comparison with that published line.",
};

function render(body) {
  const dir = mkdtempSync(join(tmpdir(), "contract-clock-lead-"));
  const pagePath = join(dir, "retroactive-registration.html");
  const payloadPath = join(dir, "payload.json");
  writeFileSync(pagePath, RENDERED_LEAD_HTML, "utf8");
  writeFileSync(payloadPath, JSON.stringify(body));
  const script = `
from playwright.sync_api import sync_playwright
import json, sys
page_path, payload_path = sys.argv[1], sys.argv[2]
body = json.load(open(payload_path))
with sync_playwright() as pw:
    browser = pw.chromium.launch(headless=True)
    page = browser.new_page()
    def fulfill(route):
        status = 503 if body.get("ok") is False else 200
        route.fulfill(status=status, content_type="application/json", body=json.dumps(body))
    page.route("**/procurement/oversight/contract-clock", fulfill)
    page.goto(page_path)
    page.wait_for_function("() => { const root = document.getElementById('contract-stage-clock'); const live = root && root.querySelector('[data-contract-clock-live]'); const note = root && root.querySelector('[data-contract-clock-status]'); return (live && !live.hidden) || (note && !note.hidden); }")
    root = page.locator("#contract-stage-clock")
    link = page.locator('#contract-stage-clock a[href="/browse/contracts/?q=84626P0001"]')
    report = {
        "text": root.inner_text(),
        "captions": page.locator("#contract-stage-clock caption").count(),
        "headers": page.locator('#contract-stage-clock th[scope="col"]').count(),
        "rowHeaders": page.locator('#contract-stage-clock th[scope="row"]').count(),
        "statusHidden": page.locator("[data-contract-clock-status]").get_attribute("hidden") is not None,
        "epin": link.count(),
        "checkbook": page.locator('#contract-stage-clock a[href*="checkbooknyc.com"]').count(),
        "h2": page.locator("#contract-stage-clock-title").inner_text(),
    }
    if link.count():
        link.focus()
        report["focused"] = page.evaluate("() => document.activeElement && document.activeElement.textContent")
    print(json.dumps(report))
    browser.close()
`;
  const raw = execFileSync("python3", ["-c", script, `file://${pagePath}`, payloadPath], { encoding: "utf8" });
  return JSON.parse(raw.trim().split("\n").at(-1));
}

test("the oversight clock shows pending counts, the largest contract, and stage percentiles", () => {
  const report = render(PAYLOAD);
  assert.match(report.text, /Standard contracts/);
  assert.match(report.text, /Pool controls/);
  assert.match(report.text, /North Lawn Care/);
  assert.match(report.text, /Solicitation open/);
  assert.match(report.text, /Registered/);
  assert.match(report.text, /comparison with that published line/);
  assert.equal(report.captions, 3);
  assert.ok(report.headers >= 6);
  assert.ok(report.rowHeaders >= 1);
  assert.equal(report.statusHidden, true);
  assert.equal(report.epin, 1);
  assert.equal(report.checkbook, 1);
  assert.match(report.focused, /E-PIN 84626P0001/);
  assert.equal(report.h2, "Pending registration and the stage clock");
});

test("a missing clock stays on the unavailable status", () => {
  const report = render({ ok: false });
  assert.match(report.text, /not available right now/);
  assert.equal(report.statusHidden, false);
  assert.equal(report.epin, 0);
});
