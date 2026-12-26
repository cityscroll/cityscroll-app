/**
 * The canonical five-stage procurement lifecycle spine: the pure projection,
 * the additive read-model fields, the Contracts/Notice reads, and the rendered
 * tab list with its quiet browser-note utility.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  LIFECYCLE_STAGE_IDS,
  buildProcurementLifecycleSpine,
  defaultLifecycleStage,
  formatLifecycleCompactAmount,
  formatLifecyclePercent,
  isLifecycleStageList,
} from "../site/procurement_lifecycle_spine.mjs";
import {
  renderLifecycleValueDeltaBadge,
  renderProcurementLifecycleSpineHtml,
} from "../site/procurement_lifecycle_spine_view.mjs";
import { buildSharedProcurementReadModel } from "../site/shared_procurement_read_model.mjs";
import { renderProcurementDocument } from "../site/procurement_document.mjs";
import { renderEdgeNotice } from "../site/pages_edge.mjs";
import {
  PURSUIT_CONTROLS_UNSAVED_MESSAGE,
  bindPursuitControls,
  renderPursuitControlsHtml,
} from "../site/procurement_pursuit_controls.mjs";
import {
  composeProcurementBrowseCapabilityContract,
  procurementBrowseCapabilityDetailShardCandidates,
} from "../capabilities/procurement_browse_capability_read.mjs";
import {
  buildProcurementBrowseCapabilityIndexArtifacts,
  procurementBrowseCapabilityEnvelope,
} from "../site/procurement_browse_capability_index.mjs";
import {
  NOTICE_SUBJECT_BUCKET_SCHEMA,
  noticeSubjectBucketPath,
  readProcurementLifecycleSpine,
} from "../capabilities/procurement_lifecycle_spine_read.mjs";
import { readNoticeLifecycleSpine } from "../worker/src/notice.mjs";
import { click, mountDocument } from "./helpers/preview_dom.mjs";

const INGESTED = "2026-11-30T19:00:00.000Z";

function observation(source_system, source_system_id, snapshot) {
  return {
    source_observation_ref: `${source_system}:${source_system_id}`,
    source_system,
    source_system_id,
    source_receipt_ref: `materialized:${source_system_id}`,
    ingested_at: INGESTED,
    snapshot,
  };
}

const CONTRACT = "CT102520258802328";
const PIN = "02524S0005001";

function awardNotice(amount = "150772") {
  return observation("city_record", "20241021007", {
    request_id: "20241021007",
    start_date: "2024-10-25",
    agency_name: "Law Department",
    type_of_notice_description: "Award",
    short_title: "Janitorial and Cleaning Services",
    pin: PIN,
    contract_amount: amount,
    vendor_name: "ABM INDUSTRY GROUPS LLC",
  });
}

function registeredContract({ original = 150772.02, current = 271961.46 } = {}) {
  return observation("passport_public_contracts", `contract:${PIN}:5227918`, {
    ctr_id: "5227918",
    epin: PIN,
    epin_norm: PIN,
    contract_id: "CT1-025-20258802328",
    agency: "LAW DEPARTMENT",
    vendor: "ABM INDUSTRY GROUPS LLC",
    status: "Registered",
    award_amount: original,
    ...(current == null ? {} : { current_amount: current }),
    registration_date: "2024-10-18",
  });
}

function object(observations, extra = {}) {
  return {
    object_type: "procurement",
    schema: "cityscroll.procurement_object.v1",
    procurement_id: `procurement:contract:${CONTRACT}`,
    canonical_id: `procurement:contract:${CONTRACT}`,
    source_observation_refs: observations.map((entry) => entry.source_observation_ref),
    identity_keys: { contract_ids: [CONTRACT], epins: [PIN] },
    identity_edges: [],
    stages: [],
    compatibility: { canonical_href: `/procurements/procurement%3Acontract%3A${CONTRACT}` },
    ...extra,
  };
}

function statuses(spine) {
  return Object.fromEntries(spine.lifecycle_stages.map((stage) => [stage.stage, stage.status]));
}

test("the spine always names five ordered stages and never hides an unobserved one", () => {
  const observations = [awardNotice(), registeredContract()];
  const spine = buildProcurementLifecycleSpine(object(observations), observations);
  assert.deepEqual(spine.lifecycle_stages.map((stage) => stage.stage), [...LIFECYCLE_STAGE_IDS]);
  assert.equal(isLifecycleStageList(spine.lifecycle_stages), true);
  const plan = spine.lifecycle_stages[0];
  assert.equal(plan.status, "not_observed");
  assert.equal(plan.summary, "Not observed");
  assert.equal(plan.amount, null);
  assert.deepEqual(plan.source_ids, []);
  assert.equal(plan.match_key, null);
});

test("observed, not_observed and discrepancy are each reachable from retained records", () => {
  const agreed = [awardNotice(), registeredContract({ original: 150772.02 })];
  const observed = buildProcurementLifecycleSpine(object(agreed), agreed);
  assert.deepEqual(statuses(observed), {
    plan: "not_observed",
    solicitation: "not_observed",
    award: "observed",
    registered_contract: "observed",
    payments: "not_observed",
  });
  const award = observed.lifecycle_stages[2];
  assert.equal(award.amount, 150772);
  assert.equal(award.date, "2024-10-25");
  assert.deepEqual(award.source_ids, ["city_record:20241021007"]);
  // With no join receipt the publisher's own identifier names the match.
  assert.equal(award.match_key, "request_id:20241021007");
  const joined = object(agreed, {
    procurement_source_lookup_receipt: {
      sources: [{ source_system: "city_record", matched_identity_keys: [`epin:${PIN}`] }],
    },
  });
  assert.equal(buildProcurementLifecycleSpine(joined, agreed).lifecycle_stages[2].match_key, `epin:${PIN}`);
  assert.match(award.summary, /^Award notice · City Record$/);
  assert.equal(award.observed_at, INGESTED);

  const conflicted = [awardNotice("9806250"), registeredContract({ original: 5000000, current: null })];
  const discrepancy = buildProcurementLifecycleSpine(object(conflicted), conflicted);
  assert.equal(statuses(discrepancy).registered_contract, "discrepancy");
  const stage = discrepancy.lifecycle_stages[3];
  assert.equal(stage.comparisons.length, 1);
  assert.equal(stage.comparisons[0].measure, "original_amount");
  assert.deepEqual(
    stage.comparisons[0].values.map((entry) => [entry.source_system, entry.value]),
    [["city_record", 9806250], ["passport_public_contracts", 5000000]],
  );
  assert.equal(defaultLifecycleStage(discrepancy.lifecycle_stages), "registered_contract");
});

test("amounts that agree to the whole dollar are one figure, not a discrepancy", () => {
  const observations = [awardNotice("150772"), registeredContract({ original: 150772.4, current: null })];
  const spine = buildProcurementLifecycleSpine(object(observations), observations);
  assert.equal(statuses(spine).registered_contract, "observed");
  assert.equal(spine.value_delta, null);
});

test("a payment total names the observation that carries it and never invents a date", () => {
  const spending = observation("checkbook_spending", "20250101-1", {
    contract_id: CONTRACT,
    check_amount: 4000,
    issue_date: "2025-01-02",
  });
  const observations = [awardNotice(), registeredContract({ current: null }), spending];
  const spine = buildProcurementLifecycleSpine(object(observations), observations);
  const payments = spine.lifecycle_stages[4];
  assert.equal(payments.status, "observed");
  assert.equal(payments.amount, 4000);
  assert.ok(payments.source_ids.every((ref) => ref.startsWith("checkbook_spending:")));
  const without = buildProcurementLifecycleSpine(object([awardNotice()]), [awardNotice()]);
  assert.equal(without.lifecycle_stages[4].status, "not_observed");
  assert.equal(without.lifecycle_stages[4].date, null);
});

test("the value change appears only when original and current differ, and carries its sources", () => {
  const changed = [awardNotice(), registeredContract()];
  const spine = buildProcurementLifecycleSpine(object(changed), changed);
  assert.equal(spine.value_delta.original_amount, 150772);
  assert.equal(spine.value_delta.current_amount, 271961.46);
  assert.equal(spine.value_delta.change_amount, 121189.46);
  assert.equal(spine.value_delta.change_percent, 80.38);
  assert.equal(spine.value_delta.direction, "increase");
  assert.equal(spine.value_delta.original.source_system, "city_record");
  assert.equal(spine.value_delta.original.source_field, "contract_amount");
  assert.equal(spine.value_delta.current.source_system, "passport_public_contracts");
  assert.equal(formatLifecyclePercent(spine.value_delta.change_percent), "+80%");
  assert.equal(formatLifecycleCompactAmount(spine.value_delta.original_amount), "$150.8K");
  assert.equal(formatLifecycleCompactAmount(spine.value_delta.current_amount), "$272.0K");

  const equal = [awardNotice("271961"), registeredContract({ original: 271961, current: 271961.46 })];
  assert.equal(buildProcurementLifecycleSpine(object(equal), equal).value_delta, null);
  const missing = [awardNotice(), registeredContract({ current: null })];
  assert.equal(buildProcurementLifecycleSpine(object(missing), missing).value_delta, null);
  const decrease = [awardNotice("1000"), registeredContract({ original: 1000, current: 500 })];
  const decreased = buildProcurementLifecycleSpine(object(decrease), decrease).value_delta;
  assert.equal(decreased.direction, "decrease");
  assert.equal(formatLifecyclePercent(decreased.change_percent), "−50%");
});

test("related counts are measured over the population and vendor standing stays unjoined", () => {
  const model = buildSharedProcurementReadModel({
    generatedAt: INGESTED,
    sourceRecords: [
      { source_system: "city_record", source_system_id: "20241021007", ingested_at: INGESTED, content_hash: "a", normalized_snapshot: JSON.stringify(awardNotice().snapshot), raw_snapshot: "{}" },
      { source_system: "passport_public_contracts", source_system_id: `contract:${PIN}:5227918`, ingested_at: INGESTED, content_hash: "b", normalized_snapshot: JSON.stringify(registeredContract().snapshot), raw_snapshot: "{}" },
    ],
  });
  assert.ok(model.rows.length >= 1);
  for (const row of model.rows) {
    assert.equal(isLifecycleStageList(row.lifecycle_stages), true, row.procurement_id);
    assert.ok("value_delta" in row);
    assert.ok(Number.isInteger(row.related_counts.agency_contract_count));
    assert.deepEqual(row.related_counts.vendor_standing, {
      doing_business: "not_yet_joined",
      sbs_mwbe: "not_yet_joined",
      sca: "not_yet_joined",
      nys_dol: "not_yet_joined",
    });
  }
});

test("raw object fields survive: the spine only adds keys", () => {
  const observations = [awardNotice(), registeredContract()];
  const model = buildSharedProcurementReadModel({
    generatedAt: INGESTED,
    sourceRecords: observations.map((entry) => ({
      source_system: entry.source_system,
      source_system_id: entry.source_system_id,
      ingested_at: INGESTED,
      content_hash: entry.source_receipt_ref,
      normalized_snapshot: JSON.stringify(entry.snapshot),
      raw_snapshot: "{}",
    })),
  });
  const row = model.rows[0];
  for (const key of ["object_type", "schema", "procurement_id", "canonical_id", "source_observation_refs", "stages", "identity_keys", "compatibility"]) {
    assert.ok(key in row, `${key} is still published`);
  }
});

test("the contract read carries the spine fields beside the existing envelope", () => {
  const observations = [awardNotice(), registeredContract()];
  const model = buildSharedProcurementReadModel({
    generatedAt: INGESTED,
    sourceRecords: observations.map((entry) => ({
      source_system: entry.source_system,
      source_system_id: entry.source_system_id,
      ingested_at: INGESTED,
      content_hash: entry.source_receipt_ref,
      normalized_snapshot: JSON.stringify(entry.snapshot),
      raw_snapshot: "{}",
    })),
  });
  const { detailShards, manifest } = buildProcurementBrowseCapabilityIndexArtifacts(model);
  const detail = detailShards.flatMap((shard) => shard.entries).find((entry) => entry.procurement_id === model.rows[0].procurement_id);
  const contract = composeProcurementBrowseCapabilityContract(procurementBrowseCapabilityEnvelope(model), detail);
  assert.equal(contract.lifecycle_stages.length, 5);
  assert.ok("value_delta" in contract);
  assert.ok(contract.related_counts);
  // The signals the page shows ride the same published detail: one derivation, every reader.
  assert.ok(contract.contract_signals.some((signal) => signal.id === "value_change" && signal.label === "+80%"));
  // Existing consumers keep every field they read today.
  for (const key of ["procurement_id", "provenance", "coverage", "freshness", "amount", "stages", "identity_keys"]) {
    assert.ok(key in contract, `${key} is unchanged`);
  }
  // Every detail shard names the ids it carries, and each id resolves to its shard.
  for (const [index, descriptor] of manifest.detail_shards.entries()) {
    assert.ok(descriptor.first_procurement_id && descriptor.last_procurement_id);
    for (const entry of detailShards[index].entries) {
      assert.ok(procurementBrowseCapabilityDetailShardCandidates(manifest, entry.procurement_id).includes(index));
    }
  }
});

test("a single contract's spine is read from the manifest plus one detail shard", async () => {
  const observations = [awardNotice(), registeredContract()];
  const model = buildSharedProcurementReadModel({
    generatedAt: INGESTED,
    sourceRecords: observations.map((entry) => ({
      source_system: entry.source_system,
      source_system_id: entry.source_system_id,
      ingested_at: INGESTED,
      content_hash: entry.source_receipt_ref,
      normalized_snapshot: JSON.stringify(entry.snapshot),
      raw_snapshot: "{}",
    })),
  });
  const { manifest, detailShards } = buildProcurementBrowseCapabilityIndexArtifacts(model);
  const requested = [];
  const fetchJson = async (path) => {
    requested.push(path);
    if (path === "/data/procurement_browse_capability.json") return manifest;
    const match = detailShards.find((shard, index) => path.endsWith(manifest.detail_shards[index].path));
    if (match) return match;
    throw new Error(`unexpected read ${path}`);
  };
  const id = model.rows[0].procurement_id;
  const spine = await readProcurementLifecycleSpine(fetchJson, id);
  assert.equal(spine.lifecycle_stages.length, 5);
  assert.ok(spine.contract_signals.some((signal) => signal.label === "+80%"), "the capability read carries the signals");
  assert.equal(requested.length, 2, "manifest plus exactly one shard");
  assert.equal(await readProcurementLifecycleSpine(fetchJson, "procurement:contract:ABSENT"), null);
  assert.equal(await readProcurementLifecycleSpine(async () => { throw new Error("offline"); }, id), null);

  const buckets = new Map();
  for (const [notice, subjects] of Object.entries({ 20241021007: [{ procurement_id: id }], 99: [{ procurement_id: id }, { procurement_id: "procurement:contract:X" }] })) {
    const path = `/data/${noticeSubjectBucketPath(notice)}`;
    const bucket = buckets.get(path) || { schema: NOTICE_SUBJECT_BUCKET_SCHEMA, by_notice: {} };
    bucket.by_notice[notice] = subjects;
    buckets.set(path, bucket);
  }
  const noticeFetch = async (path) => (path.includes("notice_procurement_subjects")
    ? (buckets.get(path) || { schema: NOTICE_SUBJECT_BUCKET_SCHEMA, by_notice: {} })
    : fetchJson(path));
  const notice = await readNoticeLifecycleSpine({ NOTICE_LIFECYCLE_READ: noticeFetch }, "20241021007");
  assert.equal(notice.procurement_id, id);
  assert.equal(notice.lifecycle_stages.length, 5);
  assert.deepEqual(notice.contract_signals, spine.contract_signals, "the Notice API answers with the same signals");
  assert.equal(await readNoticeLifecycleSpine({ NOTICE_LIFECYCLE_READ: noticeFetch }, "99"), null, "two candidate contracts: no spine");
  assert.equal(await readNoticeLifecycleSpine({ NOTICE_LIFECYCLE_READ: noticeFetch }, "7"), null, "no accepted contract: no spine");
});

function spineHtml(observations, extra = {}) {
  const spine = buildProcurementLifecycleSpine(object(observations), observations);
  return {
    spine,
    html: renderProcurementLifecycleSpineHtml({
      stages: spine.lifecycle_stages,
      valueDelta: spine.value_delta,
      entities: [{ type: "Agency", html: "Law Department" }, { type: "Vendor", html: "ABM INDUSTRY GROUPS LLC" }],
      ...extra,
    }),
  };
}

test("the spine renders as a labelled tab list with a panel per stage", () => {
  const { html } = spineHtml([awardNotice(), registeredContract()]);
  assert.match(html, /role="tablist"/);
  assert.equal((html.match(/role="tab"/g) || []).length, 5);
  assert.equal((html.match(/role="tabpanel"/g) || []).length, 5);
  for (const stage of LIFECYCLE_STAGE_IDS) {
    assert.match(html, new RegExp(`id="lifecycle-tab-${stage}"[^>]*aria-controls="lifecycle-panel-${stage}"`));
    assert.match(html, new RegExp(`id="lifecycle-panel-${stage}"[^>]*aria-labelledby="lifecycle-tab-${stage}"`));
  }
  assert.equal((html.match(/aria-selected="true"/g) || []).length, 1);
  assert.match(html, /data-lifecycle-stage="plan" data-lifecycle-status="not_observed"/);
  assert.match(html, /Not observed in retained official records\./);
  assert.doesNotMatch(html, /CityScroll has no retained official record/);
  assert.match(html, /<span class="lifecycle-entity-type">Agency<\/span>/);
  assert.match(html, /<span class="lifecycle-entity-type">Vendor<\/span>/);
  assert.equal(renderProcurementLifecycleSpineHtml({ stages: [] }), "");
});

test("the amber badge states the change and exact sources, and is absent when nothing changed", () => {
  const changed = spineHtml([awardNotice(), registeredContract()]);
  assert.match(changed.html, /data-lifecycle-value-delta="increase"/);
  assert.match(changed.html, /Value \+80%/);
  assert.match(changed.html, /Original \$150\.8K → current \$272\.0K/);
  assert.match(changed.html, /data-lifecycle-node-delta="increase"/);
  assert.match(changed.html, /data-lifecycle-original="150772"/);
  assert.match(changed.html, /data-lifecycle-current="271961.46"/);
  const flat = spineHtml([awardNotice("271961"), registeredContract({ original: 271961, current: 271961 })]);
  assert.doesNotMatch(flat.html, /lifecycle-badge-delta/);
  assert.equal(renderLifecycleValueDeltaBadge(null), "");
});

test("a discrepancy shows both figures side by side, each tied to its record", () => {
  const { html } = spineHtml([awardNotice("9806250"), registeredContract({ original: 5000000, current: null })]);
  assert.match(html, /data-lifecycle-compare="original_amount"/);
  assert.match(html, /data-lifecycle-compare-value="9806250"/);
  assert.match(html, /data-lifecycle-compare-value="5000000"/);
  assert.match(html, /<code>city_record:20241021007<\/code>/);
  assert.match(html, /Sources differ/);
});

test("the Procurement document leads with the spine and keeps the browser note below it", () => {
  const observations = [awardNotice(), registeredContract()];
  const model = buildSharedProcurementReadModel({
    generatedAt: INGESTED,
    sourceRecords: observations.map((entry) => ({
      source_system: entry.source_system,
      source_system_id: entry.source_system_id,
      ingested_at: INGESTED,
      content_hash: entry.source_receipt_ref,
      normalized_snapshot: JSON.stringify(entry.snapshot),
      raw_snapshot: "{}",
    })),
  });
  const html = renderProcurementDocument(model.rows[0], model.observations, { today: "2026-12-01" });
  const h1 = html.indexOf("<h1>");
  const spine = html.indexOf("data-lifecycle-spine");
  const note = html.indexOf("data-pursuit-controls=");
  const facts = html.indexOf("Contract facts");
  assert.ok(h1 > 0 && spine > h1 && note > spine && facts > note, "title, spine, note, facts");
  assert.match(html, /procurement_lifecycle_spine\.css/);
  assert.match(html, /procurement_lifecycle_spine_boot\.mjs/);
  assert.match(html, /lifecycle-entity-type">Agency/);
  assert.match(html, /Add browser note/);
  assert.doesNotMatch(html, /Could not save in this browser/);
  assert.match(html, /<details class="pursuit-controls-disclosure" data-pursuit-disclosure>/);
});

test("the browser note starts closed and shows a failure only after a save the reader asked for", () => {
  const html = renderPursuitControlsHtml({ matterRef: `procurement:contract:${CONTRACT}` });
  assert.doesNotMatch(html, /Could not save in this browser/);
  assert.doesNotMatch(html, /<details[^>]*\sopen/);
  assert.match(html, /Add browser note/);

  const failing = {
    getItem: () => null,
    setItem: () => { const error = new Error("quota"); error.name = "QuotaExceededError"; throw error; },
    removeItem: () => {},
  };
  const { container } = mountDocument(html);
  const host = container.querySelector("[data-pursuit-controls]");
  bindPursuitControls(host, { store: failing });
  assert.equal(host.querySelector("[data-pursuit-error]").hidden, true, "fresh bind: no error");
  assert.equal(host.querySelector("[data-pursuit-error-text]").textContent, "");
  click(host.querySelector('[data-pursuit-decision="pursuing"]'));
  assert.equal(host.querySelector("[data-pursuit-error]").hidden, false);
  assert.equal(host.querySelector("[data-pursuit-error-text]").textContent, PURSUIT_CONTROLS_UNSAVED_MESSAGE);
});

test("the Notice document shows the spine under its title, then the facts, then the reference numbers", () => {
  const observations = [awardNotice(), registeredContract()];
  const spine = buildProcurementLifecycleSpine(object(observations), observations);
  const row = { ...awardNotice().snapshot, section_name: "Procurement" };
  const subjectsLookup = {
    schema: "cityscroll.notice_procurement_subjects.v1",
    by_notice: {
      20241021007: [{
        procurement_id: `procurement:contract:${CONTRACT}`,
        href: `/procurements/procurement%3Acontract%3A${CONTRACT}`,
        relation_basis: "compatibility.city_record_notice_hrefs",
      }],
    },
  };
  const withSpine = renderEdgeNotice(row, "20241021007", null, null, {
    titleElement: "h1",
    subjectsLookup,
    lifecycle: { procurement_id: `procurement:contract:${CONTRACT}`, lifecycle_stages: spine.lifecycle_stages, value_delta: spine.value_delta },
  });
  const title = withSpine.indexOf("<h1");
  const track = withSpine.indexOf("data-lifecycle-spine");
  const note = withSpine.indexOf("data-notice-references=");
  const facts = withSpine.indexOf("data-notice-primary-facts");
  assert.ok(title > 0 && track > title && facts > track && note > facts, "title, spine, facts, reference numbers");
  assert.doesNotMatch(withSpine, /data-pursuit-controls=/);
  assert.match(withSpine, /id="notice-lifecycle-tab-award"/);
  assert.match(withSpine, /Value \+80%/);
  assert.doesNotMatch(withSpine, /Could not save in this browser/);

  const without = renderEdgeNotice(row, "20241021007", null, null, { titleElement: "h1", subjectsLookup });
  assert.doesNotMatch(without, /data-lifecycle-spine/);
  assert.match(without, /data-notice-references=/);
});

test("amendment rows never stand in for the contract total", () => {
  const base = observation("checkbook_contracts", "base", { id: CONTRACT, contract_id: CONTRACT, status: "Registered", registered: "2024-10-18", current: 500000, original: 500000, agency: "LAW DEPARTMENT", vendor: "V" });
  const amendment = observation("passport_public_contracts", "amend", { contract_id: CONTRACT, status: "Registered", registration_date: "2024-11-01", action_role: "action", current_amount: 25000, agency: "LAW DEPARTMENT" });
  const observations = [base, amendment];
  const spine = buildProcurementLifecycleSpine(object(observations), observations);
  const stage = spine.lifecycle_stages[3];
  assert.equal(stage.status, "observed");
  assert.equal(stage.amount, 500000);
});

test("a discrepancy names no single winning amount and a payment key never leaks onto other stages", () => {
  const observations = [awardNotice("9806250"), registeredContract({ original: 5000000, current: null })];
  const spine = buildProcurementLifecycleSpine(object(observations), observations, { paymentEvidence: { contract_id: CONTRACT, total_spent: 10, payment_rows: [] } });
  assert.equal(spine.lifecycle_stages[3].status, "discrepancy");
  assert.equal(spine.lifecycle_stages[3].amount, null);
  assert.equal(spine.lifecycle_stages[0].match_key, null);
  assert.equal(spine.lifecycle_stages[1].match_key, null);
});

test("a small real change never reads as zero percent", () => {
  const observations = [awardNotice("10000000"), registeredContract({ original: 10000000, current: 10004000 })];
  const delta = buildProcurementLifecycleSpine(object(observations), observations).value_delta;
  assert.equal(delta.change_amount, 4000);
  assert.equal(formatLifecyclePercent(delta.change_percent), "+<0.1%");
});
