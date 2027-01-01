import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  LEADS_MAX_RESPONSE_BYTES,
  LEADS_OVERVIEW_MAX_BYTES,
  leadPageUrl,
  projectLeadDetail,
  projectLeadsOverview,
  validateLeadsDocument,
} from "../capabilities/leads.mjs";
import { RESEARCH_STRUCTURED_MAX_BYTES, researchResponseBytes } from "../capabilities/research_response_limits.mjs";

const fixture = readFileSync(new URL("./fixtures/leads/leads.json", import.meta.url));
const document = JSON.parse(fixture);
const timing = "short-deadlines";
const names = "names-in-both-registers";

function edited(edit) {
  const copy = structuredClone(document);
  edit(copy.leads, copy);
  return copy;
}

test("one file supplies the crossings, overview cards and evidence for three leads", () => {
  assert.ok(fixture.byteLength < 50_000);
  assert.equal(Object.keys(document.leads).length, 3);
  assert.equal(validateLeadsDocument(document), document);

  const overview = projectLeadsOverview(document);
  const timingCard = overview.leads[timing];
  assert.equal(overview.generated_at, "2026-11-12");
  assert.deepEqual(overview.record_kinds, document.record_kinds);
  assert.deepEqual(overview.mismatch_kinds, document.mismatch_kinds);
  assert.deepEqual(overview.crossings_planned, document.crossings_planned);
  assert.equal(timingCard.title, "8 notices left less than 5 days to comment");
  assert.equal(timingCard.page_url, "https://cityscroll.org/leads/short-deadlines");
  assert.equal(timingCard.count, 8);
  assert.equal(timingCard.out_of, 41);
  assert.equal(timingCard.out_of_label, "comment notices read");
  assert.deepEqual(timingCard.record_kinds, ["Notices", "Notices"]);
  assert.equal(timingCard.what_was_read[0].read_on, "2026-11-10");
  assert.equal(timingCard.ordinary_explanations[0], "A corrected notice may give a later deadline.");
  assert.equal(Object.hasOwn(timingCard, "receipts"), false);
  assert.equal(Object.hasOwn(timingCard, "cases"), false);
  assert.deepEqual(overview.leads[names].status_counts, {
    accepted: 6, candidate: 13, contradicted: 2, shared_name: 5,
  });

  const detail = projectLeadDetail(document, timing);
  assert.equal(detail.title, timingCard.title);
  assert.equal(detail.page_url, timingCard.page_url);
  assert.equal(detail.generated_at, overview.generated_at);
  assert.deepEqual(detail.parts[0], { label: "5 days or more", value: 29, tone: "neutral" });
  assert.equal(detail.rule.text, "Leave at least 5 days for comments.");
  assert.equal(detail.rule.citation, "Sample notice rule, § 3");
  assert.deepEqual(detail.does_not_show, ["Whether anyone tried to comment and could not."]);
  assert.deepEqual(detail.would_settle_it, ["The original notice and any correction."]);
  assert.deepEqual(detail.receipts, document.leads[timing].receipts);
  assert.deepEqual(detail.cases, document.leads[timing].cases);
  assert.equal(detail.oversight_indicator, "city_record_notice_timing");
  assert.deepEqual(detail.narratives, ["compare-deadlines-and-registration"]);
  detail.figures.minimum_days.value = 99;
  timingCard.what_was_read[0].read_on = null;
  assert.equal(projectLeadDetail(document, timing).title, "8 notices left less than 5 days to comment");
  assert.equal(projectLeadsOverview(document).leads[timing].what_was_read[0].read_on, "2026-11-10");
});

test("the parts must account for the whole denominator, including decimal amounts", () => {
  assert.throws(() => validateLeadsDocument(edited((leads) => { leads[timing].parts[0].value -= 1; })), /parts.*out_of/);
  const decimals = edited((leads) => {
    const lead = leads["orders-and-payments-differ"];
    lead.count = 0.1;
    lead.figures.count.value = 0.1;
    lead.out_of = 0.3;
    lead.parts[0].value = 0.2;
    lead.parts[1].value = 0.1;
  });
  assert.equal(validateLeadsDocument(decimals), decimals);
  decimals.leads["orders-and-payments-differ"].out_of = 0.30000000000000004;
  assert.throws(() => validateLeadsDocument(decimals), /parts.*out_of/);
});

test("every numeric figure in prose comes from a declared placeholder", () => {
  for (const title of [
    "{count} notices left less than 5 days to comment",
    "{count} notices left less than ５ days to comment",
    "{count} notices left less than {missing} days to comment",
    "{count} notices left less than {{minimum_days}} days to comment",
  ]) {
    assert.throws(() => validateLeadsDocument(edited((leads) => { leads[timing].title_template = title; })), /title_template/);
  }
  assert.throws(() => validateLeadsDocument(edited((leads) => { leads[timing].figures.count.value += 1; })), /figures.count/);
  assert.throws(() => validateLeadsDocument(edited((leads) => { leads[timing].rule.text = "Leave at least 5 days."; })), /rule.text/);
  assert.throws(() => validateLeadsDocument(edited((leads) => { leads[timing].ordinary_explanations = ["A later file lists 2 dates."]; })), /ordinary_explanations/);
});

test("a name-match count cannot lose its label", () => {
  assert.throws(() => validateLeadsDocument(edited((leads) => {
    delete leads[names].status_counts.candidate;
    leads[names].status_counts.unlabelled = 13;
  })), /status_counts.*candidate/);
  assert.throws(() => validateLeadsDocument(edited((leads) => { delete leads[names].status_counts; })), /status_counts/);
});

test("the two record kinds and mismatch kind must belong to their declared sets", () => {
  assert.throws(() => validateLeadsDocument(edited((leads) => {
    leads[timing].record_kinds = ["Bids", "Releases"];
  })), /record_kinds/);
  assert.throws(() => validateLeadsDocument(edited((leads, file) => { file.record_kinds[0] = "Bids"; })), /record_kinds/);
  assert.throws(() => validateLeadsDocument(edited((leads) => { leads[timing].mismatch_kind = "Fraud"; })), /mismatch_kind/);
});

test("invalid dates, receipts, source links and unavailable case paths are refused", () => {
  assert.throws(() => projectLeadsOverview(edited((leads, file) => { file.generated_at = "2026-02-29"; })), /generated_at/);
  assert.throws(() => validateLeadsDocument(edited((leads) => { leads[timing].receipts[0].sha256 = "ab"; })), /receipts/);
  assert.throws(() => validateLeadsDocument(edited((leads) => { leads[timing].what_was_read[0].url = "javascript:alert(1)"; })), /what_was_read/);
  assert.throws(() => validateLeadsDocument(edited((leads) => { leads[timing].cases.file = "../somewhere.json"; })), /cases.file/);
  assert.throws(() => validateLeadsDocument(edited((leads) => { leads[timing].cases.available = false; })), /cases.file/);
});

test("a reserved oversight slug belongs to its original indicator", () => {
  assert.throws(() => projectLeadDetail(edited((leads) => {
    leads[timing].oversight_indicator = "award_method_drift";
  }), timing), /oversight_indicator/);
  assert.throws(() => validateLeadsDocument(edited((leads) => { delete leads[timing].oversight_indicator; })), /oversight_indicator/);
  assert.throws(() => leadPageUrl("foo/bar"), /slug/);
  assert.equal(projectLeadDetail(document, "missing-lead"), null);
  assert.equal(projectLeadDetail(document, "constructor"), null);
});

test("both serialized forms are bounded in UTF-8 bytes without dropping evidence", () => {
  assert.equal(LEADS_MAX_RESPONSE_BYTES, RESEARCH_STRUCTURED_MAX_BYTES);
  assert.ok(researchResponseBytes(projectLeadsOverview(document)) <= LEADS_OVERVIEW_MAX_BYTES);
  assert.ok(researchResponseBytes(projectLeadDetail(document, timing)) <= LEADS_MAX_RESPONSE_BYTES);
  const wideOverview = "é".repeat(LEADS_OVERVIEW_MAX_BYTES / 2);
  assert.throws(() => projectLeadsOverview(edited((leads) => {
    leads[timing].ordinary_explanations = [wideOverview];
  })), /response.*budget/);
  const wideDetail = "é".repeat(LEADS_MAX_RESPONSE_BYTES / 2);
  const largeDetail = edited((leads) => { leads[timing].would_settle_it = [wideDetail]; });
  assert.equal(projectLeadsOverview(largeDetail).leads[timing].count, 8);
  assert.throws(() => projectLeadDetail(largeDetail, timing), /response.*budget/);
});
