import assert from "node:assert/strict";
import test from "node:test";

import { BROWSE_GROUPS, buildBrowseView, cleanSolicitationDisplayTitle, renderBrowseView } from "../site/browse_view.mjs";
import { buildOpenContractsResult, renderContractsCapabilityPage } from "../site/contracts_capability_page.mjs";

test("solicitation headings drop contract codes and turn underscores into words", () => {
  assert.equal(
    cleanSolicitationDisplayTitle("Bid Extension: 82626b0055-Bedc-C547b: Shaft Equpment Installation & Retrofit Tunnel Activation"),
    "Bid Extension: Shaft Equpment Installation & Retrofit Tunnel Activation",
  );
  assert.equal(
    cleanSolicitationDisplayTitle("Correction: Smd_a&Cm_ RFQ'S 523158 & 523159 - IDIQ Contract for JOC Environmental Services Citywide"),
    "Correction: SMD A&CM RFQ's 523158 & 523159 - IDIQ Contract for JOC Environmental Services Citywide",
  );
  assert.equal(
    cleanSolicitationDisplayTitle("SMD_Services_IDIQ Contract for Mold Remediation"),
    "SMD Services IDIQ Contract for Mold Remediation",
  );
  assert.equal(cleanSolicitationDisplayTitle("High Level Outlet Install Gilboa Dam"), "High Level Outlet Install Gilboa Dam");
});

test("a stale default extract names its source instead of a live open-RFP total", () => {
  const snapshot = {
    generated_at: "2026-12-16T21:21:44.574Z",
    open_as_of: "2026-12-16",
    notices: [
      { request_id: "open-1", short_title: "SMD_Services_IDIQ Mold cleanup", due_date: "2026-12-30T10:00:00.000", agency_name: "Housing Authority" },
      { request_id: "closed-1", short_title: "Already closed", due_date: "2026-12-01T10:00:00.000", agency_name: "Housing Authority" },
    ],
  };
  const clock = new Date("2026-12-21T16:00:00.000Z");
  const { result } = buildOpenContractsResult(snapshot, { mode: "open", q: "", agency: "", closing: false, page: 1 }, { clock });
  assert.equal(result.freshness.state, "stale");
  assert.equal(result.freshness.source_id, "city-record-default-open");
  assert.equal(result.freshness.snapshot_notice_count, 2);
  assert.equal(result.freshness.still_open_in_snapshot, 1);
  assert.equal(result.total_matches, 1);
  assert.equal(result.results[0].display_title, "SMD Services IDIQ Mold cleanup");
  const html = renderContractsCapabilityPage(result, {
    state: { mode: "open", q: "", agency: "", closing: false, page: 1 },
    externalBridge: { basePath: "/wincitywork", label: "WinCityWork" },
  });
  assert.match(html, /data-contracts-source="city-record-default-open"/);
  assert.match(html, /data-contracts-snapshot-count="2"/);
  assert.match(html, /data-contracts-still-open="1"/);
  assert.match(html, /City Record default open list, updated Dec 16, 2026 · 1 of 2 still open/);
  assert.match(html, /href="\/wincitywork\/live#discover"/);
  assert.match(html, /Open all live bids in WinCityWork -&gt;/);
  assert.doesNotMatch(html, /bounded extract, not a live citywide count/);
  assert.match(html, /solicitations still before their deadline in this extract|solicitation still before its deadline in this extract/);
  assert.doesNotMatch(html, /1 open RFP/);

  const view = buildBrowseView("contracts", snapshot, new URLSearchParams(), { clock });
  const browse = renderBrowseView(view);
  assert.match(browse, /SMD Services IDIQ Mold cleanup/);
  assert.match(browse, /data-contracts-still-open="1"/);
  assert.doesNotMatch(browse, /Already closed/);
});

test("the People card on Browse keeps the directory and appointments, not five peer links", () => {
  const people = BROWSE_GROUPS.find((group) => group.id === "people-organizations");
  assert.deepEqual(people.children.map((child) => child.id), ["people-directory", "staffing"]);
});
