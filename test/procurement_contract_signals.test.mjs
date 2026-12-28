/**
 * Contract signals: the capability derivation, its additive carriage through
 * the shared read model and the published detail shard, and the rendered
 * strip, linked parties and short-number redirect on the real Procurement
 * route (real tracked read model, the real edge handler, no fixtures).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  CONTRACT_SIGNAL_IDS,
  RETROACTIVE_REGISTRATION_MIN_DAYS,
  deriveContractSignals,
  isContractSignalList,
} from "../capabilities/procurement_contract_signals.mjs";
import {
  REGISTRATION_BADGE_MIN_DAYS,
} from "../site/analytical_query.mjs";
import { registrationTimingSummary } from "../tools/lib/registered_contract_cohort.mjs";
import { lifecycleSpineFromDetail } from "../capabilities/procurement_lifecycle_spine_read.mjs";
import { formatLifecycleAmount } from "../site/procurement_lifecycle_spine.mjs";
import edgeWorker from "../site/pages_edge.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const ids = (signals) => signals.map((signal) => signal.id);

test("a sole-source award with late registration, growth and payments yields four ordered signals", () => {
  const signals = deriveContractSignals({
    method: "Sole Source",
    startDate: "2023-07-01",
    registrationDate: "2024-10-18",
    valueDelta: { original_amount: 150772, current_amount: 271961.46, change_percent: 80.38 },
    paidAmount: 243448.82,
    currentAmount: 271961.46,
  });
  assert.deepEqual(ids(signals), CONTRACT_SIGNAL_IDS.slice());
  assert.deepEqual(signals.map((signal) => signal.label), ["Sole Source", "Retroactive reg.", "+80%", "90% paid"]);
  assert.equal(signals[1].basis.days, 475);
  assert.equal(signals[1].value, 15.6);
  assert.deepEqual(signals[2].basis, { original_amount: 150772, current_amount: 271961.46 });
  assert.equal(isContractSignalList(signals), true);
});

test("a signal needs every figure it is computed from, and nothing is inferred", () => {
  assert.deepEqual(deriveContractSignals({}), []);
  assert.deepEqual(deriveContractSignals({ method: "Competitive Sealed Bid" }), []);
  // Non-competitive small purchases are a bounded method, not a sole-source award.
  assert.deepEqual(deriveContractSignals({ method: "MWBE Non Competitive Small Purchase" }), []);
  assert.deepEqual(ids(deriveContractSignals({ method: "SOLE SOURCE" })), ["procurement_method"]);
  // Only a start or only a registration day: no retroactive reading.
  assert.deepEqual(deriveContractSignals({ startDate: "2023-07-01" }), []);
  assert.deepEqual(deriveContractSignals({ registrationDate: "2024-10-18" }), []);
  // A rolled-over calendar day is rejected, never repaired.
  assert.deepEqual(deriveContractSignals({ startDate: "2024-02-31", registrationDate: "2025-12-01" }), []);
  // No total, or a payment above the total: no share of the contract.
  assert.deepEqual(deriveContractSignals({ paidAmount: 10 }), []);
  assert.deepEqual(deriveContractSignals({ paidAmount: 150, currentAmount: 100 }), []);
  assert.deepEqual(deriveContractSignals({ paidAmount: 0, currentAmount: 100 }).map((s) => s.label), ["0% paid"]);
});

test("registration is retroactive only past the thirty-day line, and a decrease reads as a decrease", () => {
  const registered = (days) => deriveContractSignals({
    startDate: "2024-01-01",
    registrationDate: new Date(Date.UTC(2024, 0, 1 + days)).toISOString().slice(0, 10),
  });
  assert.equal(RETROACTIVE_REGISTRATION_MIN_DAYS, REGISTRATION_BADGE_MIN_DAYS);
  assert.equal(registered(RETROACTIVE_REGISTRATION_MIN_DAYS).length, 0);
  assert.equal(registered(RETROACTIVE_REGISTRATION_MIN_DAYS + 1).length, 1);
  const summary = registrationTimingSummary([
    { prime_contract_id: "AT-30", contract_version: "1", registration_date: "2024-01-31", start_date: "2024-01-01" },
    { prime_contract_id: "AT-31", contract_version: "1", registration_date: "2024-02-01", start_date: "2024-01-01" },
  ]);
  assert.equal(summary.positive_lag_contract_count, 2);
  assert.equal(summary.over_30_day_contract_count, 1);
  assert.equal(summary.intermediate_positive_contract_count, 1);
  assert.equal(registered(-20).length, 0, "registered before the start is not retroactive");
  const down = deriveContractSignals({ valueDelta: { original_amount: 200, current_amount: 150, change_percent: -25 } });
  assert.deepEqual(down.map((signal) => signal.label), ["−25%"]);
});

test("the published detail entry carries the signals; an older entry omits them", () => {
  const stages = ["plan", "solicitation", "award", "registered_contract", "payments"]
    .map((stage) => ({ stage, status: "not_observed" }));
  const signals = [{ id: "paid_share", label: "50% paid", value: 50, detail: null, basis: {} }];
  assert.deepEqual(lifecycleSpineFromDetail({ lifecycle_stages: stages, contract_signals: signals }).contract_signals, signals);
  assert.equal("contract_signals" in lifecycleSpineFromDetail({ lifecycle_stages: stages }), false);
  assert.equal("contract_signals" in lifecycleSpineFromDetail({ lifecycle_stages: stages, contract_signals: [{ id: "bogus" }] }), false);
});

test("a figure with cents always shows two digits in the spine", () => {
  assert.equal(formatLifecycleAmount(253549.7), "$253,549.70");
  assert.equal(formatLifecycleAmount(271961.46), "$271,961.46");
  assert.equal(formatLifecycleAmount(150772), "$150,772");
});

// ---- the real route -------------------------------------------------------

const ID = "procurement:contract:CT102520258802328";
const manifest = JSON.parse(read("../site/data/shared_procurement_read_model.json"));
const shardPath = manifest.procurement_shard_by_id[ID];
const shard = JSON.parse(read(`../site/data/${shardPath}`));
const env = {
  ASSETS: {
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/data/shared_procurement_read_model.json") return new Response(JSON.stringify(manifest));
      if (path === `/data/${shardPath}`) return new Response(JSON.stringify(shard));
      return new Response("missing", { status: 404 });
    },
  },
};
const get = (path) => edgeWorker.fetch(new Request(`https://cityscroll.org${path}`), env);
const CANONICAL = `/procurements/${encodeURIComponent(ID)}`;

test("the published detail entry for the contract carries the same signals the page derives", async () => {
  const { procurementBrowseCapabilityDetail } = await import("../site/procurement_browse_capability_index.mjs");
  const row = shard.rows.find((entry) => entry.procurement_id === ID);
  assert.equal("contract_signals" in row, false, "signals are derived, never stored on the tracked read model");
  const model = { ...manifest, observations: shard.observations, rows: [row] };
  const detail = procurementBrowseCapabilityDetail(model, row);
  assert.deepEqual(detail.contract_signals.map((signal) => signal.label), ["Sole Source", "Retroactive reg.", "+80%", "90% paid"]);
});

test("the contract page shows the signal strip above the spine, linked parties, and each amount once", async () => {
  const response = await get(CANONICAL);
  assert.equal(response.status, 200);
  const html = await response.text();
  const strip = html.indexOf('data-lifecycle-signals="1"');
  const track = html.indexOf('class="lifecycle-track"');
  assert.ok(strip > 0 && strip < track, "the strip sits directly above the five-stage track");
  const stripHtml = html.slice(strip, html.indexOf("</ul>", strip));
  for (const label of ["Sole Source", "Retroactive reg.", "+80%", "90% paid"]) assert.ok(stripHtml.includes(label), label);
  // Agency and vendor are one-click links that name where they lead.
  assert.match(html, /data-lifecycle-entity="agency"[\s\S]*?<a [^>]*href="\/agencies\/law-department\/"[^>]*data-affordance-role="navigate"/);
  assert.match(html, /data-lifecycle-entity="vendor"[\s\S]*?<a [^>]*href="\/vendors\/[^"]+"[^>]*data-affordance-role="navigate"/);
  assert.equal((html.match(/◆/g) || []).length, 0);
  // The retired section and the machine keys it carried.
  assert.doesNotMatch(html, /<h2[^>]*>Observed events<\/h2>/);
  assert.equal((html.match(/<details class="lifecycle-provenance-drawer"/g) || []).length, 1);
  const visible = html.replace(/<details class="lifecycle-provenance-drawer"[\s\S]*?<\/details>/, "")
    .replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, " ");
  assert.doesNotMatch(visible, /passport_public_contracts:contract:|epin:|contract:CT1/);
  // A sole-source award has no solicitation to observe; that is said once and briefly.
  assert.match(html, /Not applicable · Sole Source/);
  assert.doesNotMatch(html, /CityScroll has no retained official record/);
  // Currency: cents are never half-formatted, and a figure is stated once in the facts.
  assert.doesNotMatch(html.replace(/<[^>]+>/g, " "), /\$\d[\d,]*\.\d(?![\dKMB])/);
  assert.match(html, /Encumbered amount<\/dt><dd>\$253,549\.70/);
  const facts = html.match(/<dl class="node-facts">[\s\S]*?<\/dl>/)[0];
  const amounts = facts.match(/\$\d[\d,]*(?:\.\d+)?/g) || [];
  assert.equal(new Set(amounts).size, amounts.length, `no figure repeats within the facts: ${amounts}`);
});

test("an internal notice link navigates in the same tab; only publisher records open a new one", async () => {
  const html = await (await get(CANONICAL)).text();
  const notices = html.match(/<a [^>]*href="\/notices\/20241021007"[^>]*>/g) || [];
  assert.ok(notices.length >= 2, "the notice is linked from the spine and from Sources");
  for (const anchor of notices) {
    assert.doesNotMatch(anchor, /target="_blank"/, anchor);
    assert.doesNotMatch(anchor, /ui-official-source-link/, anchor);
  }
  assert.ok(notices.some((anchor) => /data-affordance-role="navigate"/.test(anchor)));
  assert.match(html, /<a [^>]*href="https:\/\/a856-cityrecord\.nyc\.gov\/RequestDetail\/20241021007"[^>]*target="_blank"/);
});

test("a short contract number permanently redirects to the canonical address and keeps the query", async () => {
  for (const [path, location] of [
    ["/procurements/CT102520258802328", CANONICAL],
    ["/procurements/CT102520258802328/", CANONICAL],
    ["/procurements/ct102520258802328", CANONICAL],
    ["/procurements/CT102520258802328?from=wincitywork", `${CANONICAL}?from=wincitywork`],
  ]) {
    const response = await get(path);
    assert.equal(response.status, 301, path);
    assert.equal(response.headers.get("location"), location, path);
  }
  // A number that names no retained contract stays a 404; the canonical page is untouched.
  assert.equal((await get("/procurements/CT999999999999999")).status, 404);
  assert.equal((await get(CANONICAL)).status, 200);
});
