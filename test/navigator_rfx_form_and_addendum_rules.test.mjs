import assert from "node:assert/strict";
import test from "node:test";

import { buildSubjectDigest } from "../tools/refresh_open_procurement_documents.mjs";
import { rowMarkBefore, selectedFormOption } from "../warehouse/lib/form_marks.mjs";
import { projectNavigatorDocumentFacts, readNavigatorDocumentFacts } from "../warehouse/lib/navigator_rfx_document_facts.mjs";
import { createNavigatorObservationState } from "../warehouse/lib/navigator_rfx_documents.mjs";

const REQUIRED = [{ id: "not_required", label: "Not\\s+Required" }, { id: "required", label: "Required" }];

function textPage(text, page_number = 1) {
  return { page_number, text, ocr_required: false, ocr_attempted: false, method: "pdf_text_layer" };
}

function ocrPage(text, page_number = 1) {
  return { page_number, text, text_layer_text: "", ocr_required: false, ocr_attempted: true, method: "ocr" };
}

function read(pages, label = "Bid Booklet") {
  const list = (Array.isArray(pages) ? pages : [pages]).map((page) => (typeof page === "string" ? textPage(page) : page));
  const document = { document_id: "rules-1", label, official_url: "https://example.test/packet.pdf", page_count: list.length };
  const applied = list.filter((page) => page.method === "ocr").map((page) => page.page_number);
  return projectNavigatorDocumentFacts({
    document,
    extraction: {
      extraction_key: { sha256: "e".repeat(64), extractor: "x", pdf_library: "x", ontology_version: "x", rules_version: "x" },
      page_count: list.length,
      pages: list,
      ocr_applied_pages: applied,
    },
    state: createNavigatorObservationState(),
  }).projection;
}

const factOf = (pages, id, label) => read(pages, label).facts.find((fact) => fact.id === id);
const valueOf = (pages, id, label) => factOf(pages, id, label)?.value;
const eventOf = (pages, id, label = "Addendum 4") => read(pages, label).events.find((event) => event.id === id);

test("one checked box among one-per-option boxes is the only decidable option group", () => {
  assert.equal(selectedFormOption("☒ Required ☐ Not Required", REQUIRED), "required");
  assert.equal(selectedFormOption("☐ Required ■ Not Required", REQUIRED), "not_required");
  assert.equal(selectedFormOption("Required ☐ Not Required ☑", REQUIRED), "not_required");
  for (const span of [
    "☐ Required ☐ Not Required",
    "☒ Required ☒ Not Required",
    "Required x ☐ Not Required",
    "x Required ☐ Not Required",
    "■ □ Required ☐ Not Required",
    "☒ Required Not Required",
    "☒ Required Not Required ☐",
    "☐ Required □ Not Required ☒ Required",
    "☒ Required",
    "☒ Required ☐ Not Required if the bid is over $1,000,000",
    "",
  ]) assert.equal(selectedFormOption(span, REQUIRED), null, span);
});

test("a row mark is read only when one box stands before the label", () => {
  const state = (text) => rowMarkBefore(text, text.indexOf("Commercial"));
  assert.equal(state("MCS 90 ■ Commercial Auto Liability"), "checked");
  assert.equal(state("MCS 90 □ Commercial Auto Liability"), "unchecked");
  assert.equal(state("2. 3. ■ □ Commercial Auto Liability"), "ambiguous");
  assert.equal(state("3. ____ Ŷ Commercial Auto Liability"), "ambiguous");
  assert.equal(state("shall provide Commercial Auto Liability"), null);
});

test("a marked bond line states whether performance and payment bonds are required", () => {
  const required = read("Bank Check made payable to DCAS PERFORMANCE AND PAYMENT BOND ☒ Required ☐ Not Required The Contractor shall obtain a bid bond");
  for (const id of ["performance-bond", "payment-bond"]) {
    const fact = required.facts.find((item) => item.id === id);
    assert.equal(fact.applicability, "required", id);
    assert.equal(fact.value, "Required", id);
    assert.equal(fact.excerpt, "PERFORMANCE AND PAYMENT BOND ☒ Required ☐ Not Required", id);
    assert.equal(fact.pdf_page, 1, id);
    assert.match(fact.excerpt_sha256, /^[a-f0-9]{64}$/);
  }
  const amount = factOf("PERFORMANCE AND PAYMENT BOND ☒ Required ☐ Not Required 100% Performance and Payment Bonds for the full amount of the bid shall be obtained by the selected vendor", "performance-bond");
  assert.equal(amount.value, "100% of Bid");
  assert.match(amount.excerpt, /100% Performance and Payment Bonds for the full amount of the bid$/);
  // The preprinted instruction stays on the form when the agency marks the bond as not required.
  const notRequired = "PERFORMANCE AND PAYMENT BOND ☐ Required ☒ Not Required 100% Performance and Payment Bonds for the full amount of the bid shall be obtained by the selected vendor";
  assert.equal(factOf(notRequired, "payment-bond").applicability, "not_applicable");
  for (const line of [
    "PERFORMANCE AND PAYMENT BOND ☐ Required ☐ Not Required 100% Performance and Payment Bonds for the full amount of the bid shall be obtained",
    "PERFORMANCE AND PAYMENT BOND Required x ☐ Not Required",
    "PERFORMANCE AND PAYMENT BOND ☒ Required ☒ Not Required",
  ]) {
    assert.equal(factOf(line, "performance-bond"), undefined, line);
    assert.equal(factOf(line, "payment-bond"), undefined, line);
  }
});

test("a marked bid security line states whether bid security is required", () => {
  const fact = factOf("TIME TBD BID SECURITY ☒ Required ☐ Not Required The Contractor shall obtain a bid bond", "bid-bond");
  assert.deepEqual([fact.applicability, fact.value, fact.basis], ["required", "Required", "marked option on the agency form"]);
  assert.equal(factOf("BID SECURITY ☐ Required ☒ Not Required", "bid-bond").applicability, "not_applicable");
  assert.equal(factOf("BID SECURITY ☐ Required ☐ Not Required", "bid-bond"), undefined);
  assert.equal(factOf("BID SECURITY x Required ☐ Not Required", "bid-bond"), undefined);
});

test("a marked pre-bid conference line states attendance, and the mixed-mark form states nothing", () => {
  const id = "pre-bid-conference-attendance";
  assert.equal(valueOf("PRE-BID CONFERENCE ☒ Mandatory ☐ Optional ☐ None PRE-BID CONFERENCE LOCATION Teams meeting", id), "Mandatory");
  assert.equal(valueOf("PRE-BID CONFERENCE ☐ Mandatory ☒ Optional ☐ None", id), "Optional");
  assert.equal(factOf("PRE-BID CONFERENCE ☐ Mandatory ☐ Optional ☒ None", id).applicability, "not_applicable");
  assert.equal(factOf("PRE-BID CONFERENCE Mandatory x Optional ☐ None PRE-BID CONFERENCE LOCATION Teams meeting", id), undefined);
  assert.equal(factOf("1. Pre-Bid Conference ☐ Mandatory Non-Mandatory A pre-bid conference shall be held remotely.", id), undefined);
});

test("an insurance row counts only when its own box is checked", () => {
  const rows = [
    ["insurance-commercial-general-liability", "Commercial General Liability § 3(A) $1,000,000.00 per occurrence"],
    ["insurance-commercial-auto-liability", "Commercial Auto Liability § 3(B) $1,000,000.00 per accident combined single limit"],
    ["insurance-professional-liability", "Professional Liability/Errors & Omissions $1,000,000.00 per claim § 3(C)"],
    ["insurance-workers-compensation", "Workers’ Compensation §2 Statutory amounts"],
    ["insurance-contractors-pollution-liability", "Contractors Pollution Liability $1,000,000 per occurrence"],
  ];
  for (const [id, row] of rows) {
    assert.ok(factOf(`proof of MCS 90 ■ ${row}`, id), `selected ${id}`);
    for (const mark of ["□", "☐", "■ □", "□ ■", "Ŷ"]) {
      assert.equal(factOf(`proof of MCS 90 ${mark} ${row}`, id), undefined, `${mark} ${id}`);
    }
  }
  const both = "□ Commercial General Liability § 3(A) $1,000,000.00 per occurrence ■ Commercial General Liability § 3(A) $2,000,000.00 per occurrence";
  assert.match(valueOf(both, "insurance-commercial-general-liability"), /^\$2,000,000\.00 per occurrence/);
  assert.equal(
    valueOf("Commercial General Liability insurance of not less than $1,000,000 per occurrence.", "insurance-commercial-general-liability"),
    "$1,000,000 per occurrence",
  );
});

test("no box state is read from an OCR page", () => {
  const form = [
    "PERFORMANCE AND PAYMENT BOND ☒ Required ☐ Not Required",
    "BID SECURITY ☒ Required ☐ Not Required",
    "PRE-BID CONFERENCE ☒ Mandatory ☐ Optional ☐ None",
    "M/WBE Requirements ☐ NO ☒ YES 20%",
    "■ Commercial General Liability § 3(A) $1,000,000.00 per occurrence",
    "■ Workers’ Compensation §2 Statutory amounts",
  ].join("\n");
  assert.ok(read(textPage(form)).facts.length >= 7);
  assert.deepEqual(read(ocrPage(form)).facts, []);
  // The box can also be missing from the OCR text.
  assert.deepEqual(read(ocrPage("Commercial General Liability § 3(A) $1,000,000.00 per occurrence")).facts, []);
  assert.equal(
    factOf(ocrPage("Commercial General Liability insurance of not less than $1,000,000 per occurrence."), "insurance-commercial-general-liability").text_source,
    "ocr",
  );
});

test("performance and payment bonds stated in a sentence or a Schedule A row", () => {
  const cases = [
    ["100% Performance and Payment Bonds for the full amount of the bid shall be obtained by the selected vendor", "100% of Bid", "required"],
    ["Performance and Payment Bonds • Performance and payment bonds are Not required. 13", "Not required", "not_applicable"],
    ["PERFORMANCE AND PAYMENT BONDS 100 % of Bid The Contractor shall obtain performance and payment bonds in the amount indicated to the right.", "100% of Bid", "required"],
    ["INFORMATION FOR BIDDERS 100% PERFORMANCE AND PAYMENT BONDS The Contractor shall obtain performance and payment bonds in the amount indicated to the right.", "100%", "required"],
    ["PERFORMANCE AND PAYMENT BONDS N/A The Contractor shall obtain performance and payment bonds in the amount indicated to the right.", "Not required", "not_applicable"],
    ["Payment Security REQUIRED Payment Bond 100% of the Contract Price Performance Security REQUIRED Performance Bond 100% of the Contract Price", "100% of Contract", "required"],
  ];
  for (const [text, value, applicability] of cases) {
    for (const id of ["performance-bond", "payment-bond"]) {
      const fact = factOf(text, id);
      assert.deepEqual([fact?.value, fact?.applicability], [value, applicability], `${id}: ${text}`);
    }
  }
  for (const text of [
    "19.2 If performance and payment bonds are not required, the bid security shall be retained by the City as security for the Contractor’s faithful performance of the Contract.",
    "19.1 If performance and payment bonds are required, the City shall retain the bid security.",
    "if no Performance and Payment bonds are required. The Comptroller will be notified",
    "The Contractor shall furnish surety company payment and performance bonds when required by the Contract",
    "On Contracts where one hundred (100%) percent performance bonds and payment bonds are executed, this Article 20 does not apply.",
    "PERFORMANCE AND PAYMENT BONDS See Article 3 The Contractor shall obtain performance and payment bonds in the amount indicated to the right.",
  ]) assert.equal(factOf(text, "performance-bond"), undefined, text);
});

test("bond statements that disagree inside one document publish nothing", () => {
  const pages = [
    textPage("Performance and payment bonds are required for all Task Orders issued pursuant to the terms and conditions of this contract.", 1),
    textPage("PERFORMANCE AND PAYMENT BONDS N/A The Contractor shall obtain performance and payment bonds in the amount indicated to the right.", 2),
  ];
  assert.equal(factOf(pages, "performance-bond"), undefined);
  assert.equal(valueOf(pages[1], "performance-bond"), "Not required");
});

test("bid security stated as not required", () => {
  const fact = factOf("Bid Bond • Bid bond (or bid security) is NOT required. Performance and Payment Bonds", "bid-bond");
  assert.deepEqual([fact.applicability, fact.value], ["not_applicable", "Not required"]);
  assert.equal(factOf("If a bid bond is not required. The bid security shall be retained", "bid-bond"), undefined);
  assert.equal(factOf(ocrPage("Total Bid price is less than $1M, no bid security is required"), "bid-bond"), undefined);
});

test("an M/WBE goal needs a percentage tied to this contract", () => {
  const id = "mwbe-participation-goal";
  for (const [text, value] of [
    ["Mr. Washington reviewed the 30% M/WBE participation goal requirements for this contract.", "30%"],
    ["Answer: The project has a 30% disaggregated M/WBE goal, consisting of 15% Black American and 15% Hispanic American participation.", "30%"],
    ["Answer 36: The M/WBE utilization goal for this solicitation is 30% with the goal disaggregated as 16% for Black American M/WBEs", "30%"],
    ["the agency has established a minimum M/WBE participation goal of 30%. The Contractor shall be required", "30%"],
    ["Project Location: 29% Total M/WBE Goal % “M/WBE Utilization Plan”", "29%"],
  ]) assert.equal(valueOf(text, id), value, text);
  for (const text of [
    "In this example, the 20% M/WBE participation goal for this contract is shown in the Your M/WBE Subcontracts section.",
    "In this example, $1 million is allocated to the Subcontractor Dollar Amount which is 10% of the Proposal Amount and can count towards a Participation Goal if the subcontractor is M/WBE.",
    "The applicable M/WBE utilization goals are 16% for Black American M/WBEs and 14% for Hispanic American M/WBEs.",
    "Question: Is the 30% M/WBE participation goal for this project waived when the prime is certified?",
    "Proposals from New York State or City certified M/WBEs shall receive a point preference of 5% of the total technical points",
    "MWBE Subcontract Amount 30% of the Contract amount",
  ]) assert.equal(factOf(text, id), undefined, text);
});

test("an anticipated contract term needs its label", () => {
  const id = "period-of-performance";
  const fact = factOf("ANTICIPATED CONTRACT TERM: 2192 Consecutive Calendar Days from the Date of Written Notice to Proceed", id);
  assert.deepEqual([fact.value, fact.applicability], ["2192 Consecutive Calendar Days", "informational"]);
  assert.equal(valueOf("4. Anticipated Contract Term: May 1, 2027 - April 30, 2032 ( 5 Years)", id), "May 1, 2027 to April 30, 2032");
  assert.equal(valueOf("THE ANTICIPATED CONTRACT TERM IS: FROM: MARCH 1, 2027 TO: FEBRUARY 28, 2030 THE CITY RESERVES THE RIGHT", id), "MARCH 1, 2027 to FEBRUARY 28, 2030");
  for (const text of [
    "a minimum of thirty (30) days prior to the date of the Contractor’s intended use during the term of the Contract",
    "3 ESTIMATED AMOUNT / TERM OF CONTRACT: 3.1. The estimated amount of the Contract is Nine Million",
    "Anticipated Contract Term: May 1, 2032 - April 30, 2027",
  ]) assert.equal(factOf(text, id), undefined, text);
});

test("minimum experience counts only for the bidding firm", () => {
  const id = "experience-requirement";
  for (const [text, value] of [
    ["2) At the time of bid submission, the bidder shall have a minimum of two (2) years’ experience in manufacturing vehicles similar to that required by this specification.", "At least 2 years of experience required"],
    ["BIDDER SHALL HAVE A MINIMUM OF 1 YEAR EXPERIENCE PRODUCING OR REPRESENTING PRODUCERS.", "At least 1 year of experience required"],
    ["the bid may be rejected as being non-responsive. A. The Contractor shall have a minimum of three (3) years of experience performing similar work of comparable magnitude.", "At least 3 years of experience required"],
  ]) assert.equal(valueOf(text, id), value, text);
  for (const text of [
    "Firm specializing in performing the Work of this Section shall have a minimum of 3 years’ experience and shall have worked on 3 projects of similar size.",
    "D. Qualifications of Installer: 1. The Contractor shall have at least five (5) years' experience in the installation of the Work specified herein.",
    "A. Contractor: The Structural Steel Contractor shall have a minimum of three years comparable experience in installations of this type",
    "B. The Contractor shall have a minimum of five (5) years of construction experience in furnishing and installation.",
    "the bidder shall have a minimum of two (3) years’ experience in manufacturing vehicles.",
  ]) assert.equal(factOf(text, id), undefined, text);
});

test("sentence rules mark a value read by OCR and never let it replace a text-layer value", () => {
  const sentence = (years, word) => `At the time of bid submission, the bidder shall have a minimum of ${word} (${years}) years’ experience in similar work.`;
  assert.equal(factOf(ocrPage(sentence(2, "two")), "experience-requirement").text_source, "ocr");
  const both = factOf([ocrPage(sentence(9, "nine"), 1), textPage(sentence(2, "two"), 2)], "experience-requirement");
  assert.equal(both.value, "At least 2 years of experience required");
  assert.equal(both.text_source, undefined);
});

test("an addendum's changed dates become the existing event types", () => {
  const due = eventOf("Section 1: Due Date Extension The Due Date has been extended to Wednesday, September 16, 2026, at 2PM EST.", "response-deadline");
  assert.deepEqual([due.type, due.local, due.timezone], ["response_deadline", "2026-09-16T14:00:00", "America/New_York"]);
  assert.equal(due.excerpt, "Due Date has been extended to Wednesday, September 16, 2026, at 2PM");

  const both = read("The Response Due Date and Bid Opening Date for this solicitation has been revised to Wednesday, October 28, 2026, at 2:00 PM.", "Addendum 3");
  assert.deepEqual(both.events.map((event) => [event.type, event.local]), [
    ["response_deadline", "2026-10-28T14:00:00"],
    ["bid_opening", "2026-10-28T14:00:00"],
  ]);
  assert.equal(both.evidence_role, "amendment");

  const moved = read("Please note that bid due date and time has been changed from12/23/2026 at 11 am to 01/04/2027 at 11 am and bid opening date and time has been changed from 12/23/2026 at 11.30 am to 01/04/2027 at 11.30 am", "Addendum 4");
  assert.deepEqual(moved.events.map((event) => event.local), ["2027-01-04T11:00:00", "2027-01-04T11:30:00"]);
});

test("a changed date with no stated time publishes the day and no assumed hour", () => {
  const event = eventOf("Section 1: Revised Question Deadline The Question Deadline for this solicitation has been revised to Wednesday, December 2, 2026.", "questions-deadline");
  assert.deepEqual([event.type, event.local], ["questions_deadline", "2026-12-02"]);
});

test("unchanged, requested, conditional and non-addendum sentences give no changed date", () => {
  for (const text of [
    "Except as otherwise stated below, the above referenced Invitation for Bids (“IFB”), remains unchanged.",
    "The Due Date of September 16, 2026, at 2PM remains unchanged.",
    "The deadline for submitting questions will not be extended.",
    "If the bid due date is extended to January 19, 2027, we ask that the question deadline be moved by the same amount.",
    "Question 5: The due date has been extended to January 19, 2027 at 2PM. Is that right?",
  ]) {
    const projection = read(text, "Addendum 4");
    assert.deepEqual(projection.events, [], text);
    assert.ok(projection.abstentions.every((item) => item.id === "unrecognized-template"), text);
  }
  assert.deepEqual(read("The Due Date has been extended to Wednesday, September 16, 2026, at 2PM EST.", "Bid Booklet").events, []);
});

test("a changed date that contradicts itself is an abstention with a reason", () => {
  const weekday = read("DATE: November 25, 2026 RE: ADDENDUM # 9 The Due Date has been extended to Wednesday, January 20, 2026, at 10AM EST.", "Addendum 9 85624B0007");
  assert.deepEqual(weekday.events, []);
  const [abstention] = weekday.abstentions;
  assert.equal(weekday.abstentions.length, 1);
  assert.equal(abstention.id, "response-deadline-changed-date");
  assert.match(abstention.reason, /weekday and date disagree.*Wednesday.*January 20, 2026 is a Tuesday/);
  assert.match(abstention.excerpt, /January 20, 2026/);
  assert.equal(abstention.creates_task, false);

  const replaced = read("bid due date and time has been changed from12/16/2026 at 11 am to 12/23/2023 at 11 am", "Addendum 2");
  assert.deepEqual(replaced.events, []);
  assert.match(replaced.abstentions[0].reason, /earlier than the date it replaces/);

  const stale = read("Date: December 4, 2026 The due date is hereby extended to January 14, 2026 at 2:00PM.", "Addendum 5");
  assert.deepEqual(stale.events, []);
  assert.match(stale.abstentions[0].reason, /earlier than the notice's own date/);

  const two = read("The Due Date has been extended to October 1, 2026, at 2PM. The Due Date has been extended to October 8, 2026, at 2PM.", "Addendum 5");
  assert.deepEqual(two.events, []);
  assert.match(two.abstentions[0].reason, /more than one changed date/);
});

test("wording an addendum deletes is not a changed date", () => {
  const projection = read("Addendum Number 2 is hereby amended by deleting the phrase \"Please note that bid opening date and time has been changed from12/16/2026 at 12.00 pm to 12/23/2023 at 12.00 pm\" and replacing it with \"Please note that bid opening date and time has been changed from12/16/2026 at 12.00 pm to 12/23/2026 at 12.00 pm.\"", "Addendum 3");
  assert.deepEqual(projection.events.map((event) => [event.type, event.local]), [["bid_opening", "2026-12-23T12:00:00"]]);
  assert.deepEqual(projection.abstentions, []);
});

test("a changed date keeps its OCR mark and follows document precedence", () => {
  const sentence = (day) => `The Response Due Date and Bid Opening Date for this solicitation has been revised to October ${day}, 2026, at 2:00 PM.`;
  const row = (label, page) => {
    const projection = read(page, label);
    return { label, document_id: label, official_url: `https://example.test/${label}.pdf`, page_count: 1, facts: projection.facts, events: projection.events };
  };
  const booklet = row("Bid Booklet", textPage("Bid Opening Date: October 1, 2026 Time: 2:00 PM"));
  const scanned = row("Addendum 3", ocrPage(sentence(28)));
  const typed = row("Addendum 3", textPage(sentence(21)));
  assert.ok(scanned.events.every((event) => event.text_source === "ocr"));
  const opening = (rows) => buildSubjectDigest({ subject: { rfp_id: "1" }, rows }).bid_opening_local;
  assert.equal(opening([booklet, scanned]), "2026-10-28T14:00:00");
  assert.equal(opening([scanned, typed]), "2026-10-21T14:00:00");
  assert.equal(opening([row("Addendum 4", textPage(sentence(30))), scanned]), "2026-10-30T14:00:00");

  const misread = read(ocrPage("The Due Date has been extended to Wednesday, January 20, 2026, at 10AM"), "Addendum 9");
  assert.deepEqual(misread.events, []);
  assert.equal(misread.abstentions.find((item) => item.id === "response-deadline-changed-date").text_source, "ocr");
});

test("the direct reader keeps every new item page-cited", () => {
  const projection = readNavigatorDocumentFacts({
    document: { document_id: "rules-2", label: "Addendum 1", page_count: 2 },
    pages: [textPage("General information.", 1), textPage("Bid bond (or bid security) is NOT required. The due date has been extended to Thursday, December 3, 2026, at 10AM EST.", 2)],
    pageCount: 2,
  });
  assert.deepEqual([...projection.facts, ...projection.events].map((item) => [item.id, item.pdf_page]), [["bid-bond", 2], ["response-deadline", 2]]);
});

const abstentionOf = (projection, id) => projection.abstentions.find((item) => item.id === `${id}-changed-date`);

test("an older rule cannot publish an addendum date earlier than the notice itself", () => {
  const fifth = read("Citywide Procurement Date: December 4, 2026 To: All Prospective Bidders Re: Addendum #5 to EPIN: 85625P0005 Section 1: Bid Due Date Extension The Bid Due Date for 85625P0005 for RFP Civil Service Examination is hereby extended to January 14, 2026 at 2:00PM. The David N.", "Addendum 5 85625P0005(1)");
  const third = read("Citywide Procurement Date: December 2, 2026 To: All Prospective Bidders Re: Addendum #3 to EPIN: 85625P0004 Section 1: Bid Due Date Extension The bid due date for 85625P0004-RFP Appraisal of Real Estate is hereby extended to January 6, 2026 at 2:00PM. The David N.", "Addendum 3 85625P0004");
  for (const projection of [fifth, third]) {
    assert.deepEqual(projection.events, []);
    assert.match(abstentionOf(projection, "response-deadline").reason, /earlier than the notice's own date/);
  }
  const corrected = read("Citywide Procurement Date: December 4, 2026 The Bid Due Date for 85625P0005 for RFP Civil Service Examination is hereby extended to January 14, 2027 at 2:00PM.", "Addendum 5 85625P0005-CORRECTION");
  assert.equal(corrected.events[0].local, "2027-01-14T14:00:00");
});

test("an older rule does not read a date from wording the addendum deletes", () => {
  const projection = read("Correction of typographical error: Addendum Number 2 issued on 12/16/2026 is hereby amended by deleting the phrase \"Please note that bid due date and time has been changed from12/16/2026 at 11 am is being revised to 12/23/2023 at 11 am and bid opening date and time has been changed from from12/16/2026 at 11.30am to 12/23/2023 at 11.30 am\" and replacing it with \"Please note that bid due date and time has been changed from12/16/2026 at 11 am to 12/23/2026 at 11 am and bid opening date and time has been changed from from12/16/2026 at 11.30am to 12/23/2026 at 11.30 am.\"", "Addendum 3");
  assert.deepEqual(projection.events.map((event) => [event.id, event.local]), [
    ["response-deadline", "2026-12-23T11:00:00"],
    ["bid-opening", "2026-12-23T11:30:00"],
  ]);
  assert.deepEqual(projection.abstentions, []);
});

test("every older event rule is checked in an addendum and left alone in a base document", () => {
  const cases = [
    ["pre-bid-conference", "Pre-Bid Conference: December 2, 2026 at 10:00 AM"],
    ["site-visit", "Site Visit: December 3, 2026 at 9:00 AM"],
    ["questions-deadline", "Questions due: December 1, 2026 at 3:00 PM"],
    ["response-deadline", "Bid date is December 8, 2026. Bid due is by 2:00 PM."],
    ["bid-opening", "Bid Opening Date: December 9, 2026 Time: 2:00 PM"],
  ];
  for (const [id, sentence] of cases) {
    assert.equal(eventOf(`Date: November 20, 2026 ${sentence}`, id)?.type, id.replaceAll("-", "_"), id);
    const early = read(`Date: December 20, 2026 ${sentence}`, "Addendum 4");
    assert.deepEqual(early.events, [], id);
    assert.match(abstentionOf(early, id).reason, /earlier than the notice's own date/, id);
    assert.equal(read(`Date: December 20, 2026 ${sentence}`, "Bid Booklet").events.length, 1, id);
  }
  const weekday = read("Bid Opening Date: January 20, 2026 Time: 10:00 AM (Wednesday)", "Postponement Notice");
  assert.deepEqual(weekday.events, []);
  assert.match(abstentionOf(weekday, "bid-opening").reason, /weekday and date disagree/);
  const replaced = read("The bid due date of December 16, 2026 has been changed to December 2, 2026 at 11:00 AM.", "Addendum 4");
  assert.deepEqual(replaced.events, []);
  assert.match(abstentionOf(replaced, "response-deadline").reason, /earlier than the date it replaces/);
});

test("the notice's own date is read from its heading, not from another event's label", () => {
  const next = [
    textPage("Citywide Procurement Date: December 4, 2026 Re: Addendum #5", 1),
    textPage("The Bid Due Date for this solicitation is hereby extended to January 14, 2026 at 2:00PM.", 2),
  ];
  assert.deepEqual(read(next, "Addendum 5").events, []);
  const labelled = "Addendum #: 1 Bid Opening Date: January 20, 2027 Time: 10:30 AM Questions due: January 5, 2027 at 3:00 PM";
  assert.deepEqual(read(labelled, "Addendum 1").events.map((event) => event.local).sort(), ["2027-01-05T15:00:00", "2027-01-20T10:30:00"]);
  const issued = read("NOTICE TO PROSPECTIVE BIDDERS - ISSUED August 18, 2026 Site Visit: August 3, 2026 at 9:00 AM", "Addendum 1");
  assert.deepEqual(issued.events, []);
});

test("an explicit change outranks a restated date in the same addendum", () => {
  const text = "Bid Opening Date: December 1, 2026 Time: 2:00 PM The Bid Opening Date for this solicitation has been revised to Wednesday, December 16, 2026, at 2:00 PM.";
  assert.equal(eventOf(text, "bid-opening").local, "2026-12-16T14:00:00");
});

test("OCR text cannot supply a date the text layer contradicts", () => {
  const projection = read([
    ocrPage("The Bid Due Date for this solicitation is hereby extended to January 14, 2027 at 2:00PM.", 1),
    textPage("Date: December 4, 2026 The Bid Due Date for this solicitation is hereby extended to January 14, 2026 at 2:00PM.", 2),
  ], "Addendum 5");
  assert.deepEqual(projection.events, []);
  assert.match(abstentionOf(projection, "response-deadline").reason, /notice's own date/);
});

test("a site visit sentence in an addendum keeps the weekday, the hour, and no attendance duty", () => {
  const text = "Section 1: Site Visit Location and Time A site visit will be held on Wednesday, October 14, 2026, 9:00AM at 198 East 161st, Bronx NY 10451. All interested bidders are encouraged to attend.";
  const event = eventOf(text, "site-visit", "Addendum 1 85626B0010");
  assert.equal(event.type, "site_visit");
  assert.equal(event.local, "2026-10-14T09:00:00");
  assert.match(event.excerpt, /A site visit will be held on Wednesday, October 14, 2026, 9:00AM/);
  assert.equal(event.mode, null);
  assert.equal(factOf(text, "pre-bid-conference-attendance", "Addendum 1 85626B0010"), undefined);

  const wrongDay = read("Date: October 1, 2026 A site visit will be held on Thursday, October 14, 2026, 9:00AM at 198 East 161st, Bronx NY 10451.", "Addendum 1 85626B0010");
  assert.deepEqual(wrongDay.events, []);
  assert.match(abstentionOf(wrongDay, "site-visit").reason, /weekday and date disagree/);

  const early = read("Date: November 1, 2026 A site visit will be held on Wednesday, October 14, 2026, 9:00AM at 198 East 161st, Bronx NY 10451.", "Addendum 1 85626B0010");
  assert.deepEqual(early.events, []);
  assert.match(abstentionOf(early, "site-visit").reason, /earlier than the notice's own date/);
});

test("a Schedule A length on a pre-bid slide is the contract term and not a wage fact", () => {
  const first = factOf("Schedule A – 1,641 consecutive calendar days (~4.5 years)", "period-of-performance", "NR-107 Pre-Bid Presentation Slides");
  assert.equal(first.value, "1,641 consecutive calendar days");
  assert.match(first.excerpt, /1,641 consecutive calendar days/);

  const secondText = "Scope of Work – Schedule Prevailing Wage Schedule A – 1,137 consecutive calendar days (~ 4 years)";
  const second = factOf(secondText, "period-of-performance", "PS-318 Pre-Bid Presentation Slides");
  assert.equal(second.value, "1,137 consecutive calendar days");
  assert.equal(factOf(secondText, "labor-law", "PS-318 Pre-Bid Presentation Slides"), undefined);
});

test("an obligation to comply with prevailing wage is required, and a rate used as a markup is not", () => {
  const text = "For this contract, contractors and subcontractors are obligated to comply with prevailing wage requirements under the NYS Labor Law";
  const fact = factOf(text, "labor-law");
  assert.equal(fact.applicability, "required");
  assert.match(fact.value, /prevailing wage/);
  assert.match(fact.excerpt, /obligated to comply with prevailing wage requirements/);
  assert.equal(factOf("The agreed upon amount may be expressed as a percentage markup over the relevant prevailing wage rate or any other clear, objective, and legal compensation arrangement.", "labor-law"), undefined);
});

test("questions due by a day name that day and the address, not the proposal date on the same line", () => {
  const text = "Important Deadlines: Questions are due by 9/30/2026 – Please send all questions to name@dcas.nyc.gov Proposal Due Date is on 10/21/2026 at 11:00 AM";
  const projection = read(text, "Pre-Bid Presentation Slides");
  const questions = projection.events.find((event) => event.type === "questions_deadline");
  assert.equal(questions.local, "2026-09-30");
  assert.equal(questions.local.includes("T"), false);
  assert.deepEqual(projection.events.map((event) => event.type), ["questions_deadline"]);
  const channel = projection.facts.find((fact) => fact.id === "questions-channel");
  assert.equal(channel.value, "name@dcas.nyc.gov");
  assert.match(channel.excerpt, /name@dcas\.nyc\.gov/);
});

test("agreeing to Schedule B or filing its waiver is the participation-plan fact, and it is conditional", () => {
  const text = "The bidder must submit the approved waiver determination or otherwise agree to the Participations Goals as stated in the Schedule B (Parts I and II) as part of a responsive bid submission.";
  const fact = factOf(text, "mwbe-utilization-plan", "Sealed Subcontractors List (BIDS Form)");
  assert.equal(fact.role, "participation_plan");
  assert.equal(fact.applicability, "conditional");
  assert.match(fact.excerpt, /Participations Goals as stated in the Schedule B/);
});

test("a contract term beside form underscores keeps all of its digits", () => {
  assert.equal(
    valueOf("Period of Performance (term of Article 6 of Agreement ____1095_____ Consecutive Calendar Days Contract) Material Length of warranty", "period-of-performance"),
    "1095 Consecutive Calendar Days",
  );
  assert.equal(valueOf("Period of Performance (term of contract) 730 Consecutive Calendar Days", "period-of-performance"), "730 Consecutive Calendar Days");
});
