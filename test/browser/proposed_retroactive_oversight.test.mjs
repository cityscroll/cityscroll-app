// Browser check of the oversight live table: open rows, an empty list,
// and a comment window that has already closed. Dates are fixed in the payload.
// This job has Playwright and does not install worker dependencies, so the
// page runs in Chromium with the published feed stubbed.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { renderLeadDetailPage } from "../../site/lead_page.mjs";

const LEADS_DOC = JSON.parse(readFileSync(new URL("../../site/data/leads.json", import.meta.url), "utf8"));
const RENDERED_LEAD_HTML = renderLeadDetailPage(LEADS_DOC, "retroactive-registration");

const OPEN = {
  requestId: "20261201001",
  agency: "Department of Parks and Recreation",
  contractor: "North Lawn Care",
  purpose: "Tree pruning",
  epin: "84626P0001",
  maxValue: 250000,
  proposedStart: "2026-11-01",
  commentCloses: "2026-12-31",
  daysRetroactive: 58,
  procurementClass: "standard",
  noticePath: "/notices/20261201001/",
};

const DISCRETIONARY = {
  requestId: "20261201002",
  agency: "Department of Youth and Community Development",
  contractor: "Block Association",
  purpose: "After-school program",
  epin: "260001",
  maxValue: 40000,
  proposedStart: "2026-12-01",
  commentCloses: "2027-01-15",
  daysRetroactive: 28,
  procurementClass: "council_discretionary",
  noticePath: "/notices/20261201002/",
};

const STALE = {
  requestId: "stale-window",
  agency: "Department of Sanitation",
  contractor: "Closed Vendor",
  purpose: "Expired window",
  epin: "999",
  maxValue: 10,
  proposedStart: "2026-10-01",
  commentCloses: "2026-12-20",
  daysRetroactive: 80,
  procurementClass: "standard",
  noticePath: "/notices/stale-window/",
};

function render(body, { clickStandard = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "proposed-retro-lead-"));
  const pagePath = join(dir, "retroactive-registration.html");
  const payloadPath = join(dir, "payload.json");
  writeFileSync(pagePath, RENDERED_LEAD_HTML, "utf8");
  writeFileSync(payloadPath, JSON.stringify(body));
  const script = `
from playwright.sync_api import sync_playwright
import json, sys
page_path, payload_path, click_standard = sys.argv[1], sys.argv[2], sys.argv[3] == "1"
body = json.load(open(payload_path))
with sync_playwright() as pw:
    browser = pw.chromium.launch(headless=True)
    page = browser.new_page()
    def fulfill(route):
        if body.get("ok") is False:
            route.fulfill(status=503, content_type="application/json", body=json.dumps(body))
        else:
            route.fulfill(status=200, content_type="application/json", body=json.dumps(body))
    page.route("**/procurement/oversight/proposed-retroactive", fulfill)
    page.goto(page_path)
    page.wait_for_function("() => { const root = document.getElementById('proposed-contracts-already-started'); const live = root && root.querySelector('[data-proposed-retroactive-live]'); const note = root && root.querySelector('[data-proposed-retroactive-status]'); return (live && !live.hidden) || (note && !note.hidden); }")
    root = page.locator("#proposed-contracts-already-started")
    status = page.locator("[data-proposed-retroactive-status]")
    report = {
        "text": root.inner_text(),
        "statusHidden": status.get_attribute("hidden") is not None,
        "statusText": status.inner_text(),
        "notice": page.locator('a[href="/notices/20261201001/"]').count(),
        "columns": page.locator('#proposed-contracts-already-started th[scope="col"]').count(),
        "scroll": page.locator("#proposed-contracts-already-started .oversight-scroll").count(),
    }
    standard = page.locator('button[data-filter="standard"]')
    if click_standard and standard.count():
        standard.focus()
        report["focused"] = page.evaluate("() => document.activeElement && document.activeElement.getAttribute('data-filter')")
        standard.click()
        page.wait_for_function("() => { const live = document.querySelector('#proposed-contracts-already-started [data-proposed-retroactive-live]'); return live && live.textContent.includes('North Lawn Care') && !live.textContent.includes('Block Association'); }")
        report["after"] = root.inner_text()
    print(json.dumps(report))
    browser.close()
`;
  const raw = execFileSync("python3", ["-c", script, `file://${pagePath}`, payloadPath, clickStandard ? "1" : "0"], { encoding: "utf8" });
  return JSON.parse(raw.trim().split("\n").at(-1));
}

test("the live table lists open contracts and hides a closed comment window", () => {
  const report = render({ ok: true, asOf: "2026-12-29", contracts: [STALE, OPEN, DISCRETIONARY] }, { clickStandard: true });
  assert.match(report.text, /North Lawn Care/);
  assert.match(report.text, /Block Association/);
  assert.doesNotMatch(report.text, /Closed Vendor/);
  assert.match(report.text, /Open for comment/);
  assert.match(report.text, /Council discretionary/);
  assert.equal(report.notice, 1);
  assert.equal(report.columns >= 8, true);
  assert.equal(report.focused, "standard");
  assert.match(report.after, /North Lawn Care/);
  assert.doesNotMatch(report.after, /Block Association/);
  assert.ok(report.scroll >= 1);
});

test("an empty open list says so", () => {
  const report = render({ ok: true, asOf: "2026-12-29", contracts: [] });
  assert.match(report.text, /No proposed contract with a start date already past is still open for comment/);
});

test("a missing feed keeps the static fallback", () => {
  const report = render({ ok: false });
  assert.equal(report.statusHidden, false);
  assert.match(report.statusText, /not available right now/);
});
