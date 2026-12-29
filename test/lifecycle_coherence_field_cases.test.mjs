// Characterization tests for lifecycle rendering coherence — named after the
// public symptoms on two live field cases:
//   #notice/20260623008 (HNTB award) and #notice/20260617040 (IDA hearing, no PIN).
//
// Asserts: no transient-error strings, no literal "null" money, no contradictory
// gap registers when a later stage or no-PIN condition already rules the page.
//
// Fixtures mirror current api.cityscroll.org/contract-lifecycle payloads for those
// ids (sha-pinned shapes; re-fetch if the join model changes).
//
//   node --test test/lifecycle_coherence_field_cases.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { assembleLifecycle } from "../worker/src/lib/checkbook_lifecycle.mjs";
import {
  lifecyclePaymentRowsHTML,
  installPaymentRowsBridge,
} from "../site/payment_rows_ui.mjs";
import { officialSourceLink } from "../site/affordance_grammar.mjs";

// SPA bridge used by extracted lifecycleDollarsHTML.
installPaymentRowsBridge();

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");





// Wire payment-row island deps used by lifecycleDollarsHTML via global bridge.
globalThis.lifecycleMoney = lifecycleMoney;
globalThis.cleanText = cleanText;
installPaymentRowsBridge();

// Live-shaped fixture: HNTB award #notice/20260623008 (registered matched, payment was unknown)
const HNTB_NOTICE = {
  request_id: "20260623008",
  agency_name: "Transportation",
  type_of_notice_description: "Award",
  pin: "84124P0003001",
  vendor_name: "HNTB New York Engineering and Architecture, P.C.",
  contract_amount: "13533763",
  short_title: "TD/CSS for 21st Ave Bridge Over NYCTA-BMT Sea Beach Line (BIN 2-24371-0), Brooklyn",
  start_date: "2026-06-29",
};

const HNTB_LIFECYCLE_RAW = {
  pin: "84124P0003001",
  pin_strategy: "exact",
  ok: false,
  amendments: [],
  timeline: [
    {
      stage: "award",
      status: "matched",
      source: "city-record",
      date: "2026-06-29",
      detail: {
        request_id: "20260623008",
        agency: "Transportation",
        title: HNTB_NOTICE.short_title,
        pin: "84124P0003001",
        vendor: HNTB_NOTICE.vendor_name,
        amount: 13533763,
      },
    },
    { stage: "pending", status: "unmatched", source: "checkbook-contracts", date: null, detail: null },
    {
      stage: "registered",
      status: "matched",
      source: "checkbook-contracts",
      date: "2026-06-22",
      detail: {
        contract_id: "CT184120268807929",
        vendor: "HNTB NEW YORK ENGINEERING ARCHITECTURE AND LANDSCAPE ARCHITE",
        registration_date: "2026-06-22",
        original_amount: 13533763.08,
        current_amount: 13533763.08,
        spent_to_date: 0,
        start_date: "2024-10-11",
        end_date: "2032-10-10",
        duration: null,
        mwbe: "Non-M/WBE",
      },
    },
    // Healthy spending feed empty + registered spent 0 → verified $0 (not unavailable).
    {
      stage: "payment",
      status: "matched",
      source: "checkbook-spending",
      date: null,
      detail: {
        total_payments: null,
        total_spent: 0,
        latest_payment_date: null,
        latest_payment_amount: null,
        fiscal_year: null,
        derived_from: "registered",
        payment_state: "verified_zero",
      },
    },
  ],
};

// Live-shaped fixture: IDA hearing #notice/20260617040 — wrong-universe for contract modules.
const IDA_NOTICE = {
  request_id: "20260617040",
  agency_name: "Industrial Development Agency",
  type_of_notice_description: "Public Hearing",
  section_name: "Public Hearings and Meetings",
  pin: null,
  short_title: "NEW YORK CITY INDUSTRIAL DEVELOPMENT AGENCY - NOTICE OF PUBLIC HEARING - July 16th, 2026",
  start_date: "2026-07-02",
};

// Procurement no-PIN (still the correct universe for contract lifecycle gaps).
const PROCUREMENT_NO_PIN = {
  request_id: "20260101001",
  agency_name: "Citywide Administrative Services",
  type_of_notice_description: "Solicitation",
  section_name: "Procurement",
  pin: null,
  short_title: "Widgets for city agencies",
  start_date: "2026-01-01",
};

const PROCUREMENT_NO_PIN_LIFECYCLE = {
  pin: null,
  pin_strategy: "none",
  ok: false,
  amendments: [],
  timeline: [
    {
      stage: "solicitation",
      status: "matched",
      source: "city-record",
      date: "2026-01-01",
      detail: {
        request_id: "20260101001",
        agency: "Citywide Administrative Services",
        title: PROCUREMENT_NO_PIN.short_title,
        pin: null,
      },
    },
    { stage: "pending", status: "unknown", source: "checkbook-contracts", date: null, detail: null },
    { stage: "registered", status: "unknown", source: "checkbook-contracts", date: null, detail: null },
    { stage: "payment", status: "unknown", source: "checkbook-spending", date: null, detail: null },
  ],
};

const TRANSIENT = /Could not reach/i;
const LITERAL_NULL = /\bnull\b/;
const CLASS_A = /Not yet shown here/;

// ---------------------------------------------------------------------------
// 1. HNTB: no transient error; no null money; no pending gap when registered exists
// ---------------------------------------------------------------------------




// Named after the live symptom on #notice/20260623008: payments card + Follow-the-Dollars
// both showed "Not yet shown here — payments live in Checkbook NYC spending" while the same
// panel also showed Paid to date $0 (0%) with the normal-lag explanation.


// ---------------------------------------------------------------------------
// 2. Category-aware dispatch + procurement no-PIN coherence
// ---------------------------------------------------------------------------



// ---------------------------------------------------------------------------
// 3. Assembly coherence for the same shapes (precompute side)
// ---------------------------------------------------------------------------

test("assembleLifecycle: spending error never invents confident $0 (payment_state unavailable)", () => {
  const registered = [{
    id: "CT184120268807929",
    vendor: "HNTB",
    registered: "2026-06-22",
    original: 13533763.08,
    current: 13533763.08,
    spent: 0,
    start: "2024-10-11",
    end: "2032-10-10",
    mwbe: "Non-M/WBE",
  }];
  const result = assembleLifecycle(HNTB_NOTICE, [], registered, null, {
    pinStrategy: "exact",
    lookupStatus: { pending: "ok", registered: "ok", spending: "error" },
  });
  const pay = result.timeline.find((e) => e.stage === "payment");
  const pending = result.timeline.find((e) => e.stage === "pending");
  assert.equal(pay.status, "matched");
  assert.equal(pay.detail.payment_state, "unavailable");
  assert.equal(pay.detail.total_spent, null, "must not fall back to registered $0 on spending error");
  assert.equal(pending.status, "passed"); // registered present → pending superseded
  assert.equal(result.ok, true); // unavailable is resolved, still cacheable
});

test("assembleLifecycle: spending error + registered spent > 0 → from_registered (panels agree)", () => {
  const registered = [{
    id: "CT1-071-20258800377",
    vendor: "ACACIA",
    registered: "2024-07-22",
    original: 7397875,
    current: 7397875,
    spent: 4018484.1,
  }];
  const result = assembleLifecycle({
    request_id: "20240723114",
    agency_name: "Homeless Services",
    type_of_notice_description: "Award",
    pin: "07124N0022001",
    vendor_name: "Acacia Network Housing Inc.",
    contract_amount: "7397875",
    short_title: "NAE-Millennium Adult Family Facility",
    start_date: "2024-07-29",
  }, [], registered, null, {
    pinStrategy: "exact",
    lookupStatus: { pending: "ok", registered: "ok", spending: "error" },
  });
  const pay = result.timeline.find((e) => e.stage === "payment");
  assert.equal(pay.status, "matched");
  assert.equal(pay.detail.payment_state, "from_registered");
  assert.equal(pay.detail.total_spent, 4018484.1);
});

test("assembleLifecycle: healthy empty spending + registered $0 → verified_zero", () => {
  const registered = [{
    id: "CT184120268807929",
    vendor: "HNTB",
    registered: "2026-06-22",
    original: 13533763.08,
    current: 13533763.08,
    spent: 0,
    start: "2024-10-11",
    end: "2032-10-10",
    mwbe: "Non-M/WBE",
  }];
  const result = assembleLifecycle(HNTB_NOTICE, [], registered, [], {
    pinStrategy: "exact",
    lookupStatus: { pending: "ok", registered: "ok", spending: "ok" },
  });
  const pay = result.timeline.find((e) => e.stage === "payment");
  assert.equal(pay.status, "matched");
  assert.equal(pay.detail.total_spent, 0);
  assert.equal(pay.detail.payment_state, "verified_zero");
  assert.equal(pay.detail.derived_from, "registered");
});

test("assembleLifecycle: spending transactions → paid state with summed total", () => {
  const registered = [{
    id: "CT1", vendor: "ACME", registered: "2025-04-01",
    original: 100, current: 100, spent: 40,
  }];
  const spending = [
    { amount: 25, date: "2025-05-01" },
    { amount: 15, date: "2025-06-01" },
  ];
  const result = assembleLifecycle(
    { request_id: "x", pin: "P1", type_of_notice_description: "Award", start_date: "2025-01-01", agency_name: "A", short_title: "T" },
    [], registered, spending,
    { pinStrategy: "exact", lookupStatus: { pending: "ok", registered: "ok", spending: "ok" } },
  );
  const pay = result.timeline.find((e) => e.stage === "payment");
  assert.equal(pay.detail.payment_state, "paid");
  assert.equal(pay.detail.total_spent, 40);
  assert.equal(pay.detail.total_payments, 2);
});


// Field case #notice/20240723114: Checkbook spending/pending unknown; PASSPort filled
// registered with spent_to_date $4.02M. Live symptom was payments card "unavailable"
// while Follow-the-Dollars showed $4.02M (54%). Both surfaces must use the join.
const MILLENNIUM_NOTICE = {
  request_id: "20240723114",
  agency_name: "Homeless Services",
  type_of_notice_description: "Award",
  pin: "07124N0022001",
  vendor_name: "Acacia Network Housing Inc.",
  contract_amount: "7397875",
  short_title: "NAE-Millennium Adult Family Facility+ Allowance - 100 Units",
  start_date: "2024-07-29",
};

const MILLENNIUM_LIFECYCLE_LIVE_SHAPE = {
  pin: "07124N0022001",
  pin_strategy: "exact",
  ok: false,
  amendments: [],
  timeline: [
    {
      stage: "award",
      status: "matched",
      source: "city-record",
      date: "2024-07-29T00:00:00.000",
      detail: {
        request_id: "20240723114",
        agency: "Homeless Services",
        title: MILLENNIUM_NOTICE.short_title,
        pin: "07124N0022001",
        vendor: MILLENNIUM_NOTICE.vendor_name,
        amount: 7397875,
      },
    },
    { stage: "pending", status: "unknown", source: "checkbook-contracts", date: null, detail: null },
    {
      stage: "registered",
      status: "matched",
      source: "passport-public-contracts",
      date: "2024-07-22",
      detail: {
        contract_id: "CT1-071-20258800377",
        vendor: "ACACIA NETWORK HOUSING INC",
        registration_date: "07/22/2024",
        original_amount: 7397875,
        current_amount: 7397875,
        spent_to_date: 4018484.1,
        start_date: "07/01/2024",
        end_date: "06/30/2025",
        duration: null,
        mwbe: null,
      },
    },
    // Payment never recovered pre-fix — detail null, status unknown.
    { stage: "payment", status: "unknown", source: "checkbook-spending", date: null, detail: null },
  ],
};


// Field case #notice/20230728114 — Urban Resource Institute / MOCJ FJC case management.
// Verified against Checkbook: single Prime Vendor row, spending txs sum to spent_to_date
// ($344,117.23), no sibling contract ids under this PIN. 57% of current is complete data
// (committed ceiling after amendment from $1.22M → $608k), not missing fiscal-year slices.
const URI_NOTICE = {
  request_id: "20230728114",
  agency_name: "Mayor's Office of Criminal Justice",
  type_of_notice_description: "Award",
  pin: "00222P0004003",
  vendor_name: "Urban Resource Institute",
  contract_amount: "1217316",
  short_title: "Family Justice Center - Case Mngt",
  start_date: "2023-08-03",
};

const URI_LIFECYCLE = {
  pin: "00222P0004003",
  pin_strategy: "exact",
  ok: true,
  amendments: [{
    contract_id: "CT100220248801490",
    original_amount: 1217316,
    current_amount: 608658,
    delta: 608658 - 1217316,
    date: "2023-07-27",
  }],
  timeline: [
    {
      stage: "award",
      status: "matched",
      source: "city-record",
      date: "2023-08-03",
      detail: {
        request_id: "20230728114",
        agency: "Mayor's Office of Criminal Justice",
        title: URI_NOTICE.short_title,
        pin: "00222P0004003",
        vendor: URI_NOTICE.vendor_name,
        amount: 1217316,
      },
    },
    { stage: "pending", status: "passed", source: "checkbook-contracts", date: null, detail: null },
    {
      stage: "registered",
      status: "matched",
      source: "checkbook-contracts",
      date: "2023-07-27",
      detail: {
        contract_id: "CT100220248801490",
        vendor: "URBAN RESOURCE INSTITUTE",
        registration_date: "2023-07-27",
        original_amount: 1217316,
        current_amount: 608658,
        spent_to_date: 344117.23,
        start_date: "2023-07-01",
        end_date: "2024-06-30",
        duration: null,
        mwbe: null,
      },
    },
    {
      stage: "payment",
      status: "matched",
      source: "checkbook-spending",
      date: null,
      detail: {
        total_payments: 7,
        total_spent: 344117.23,
        latest_payment_date: null,
        latest_payment_amount: 82821.3,
        fiscal_year: "2025",
        payment_state: "paid",
        payment_rows: [
          { document_id: "DOC-7", payee: "URBAN RESOURCE INSTITUTE", amount: 82821.3, date: "2025-01-15", fiscal_year: "2025", contract_id: "CT100220248801490" },
          { document_id: "DOC-6", payee: "URBAN RESOURCE INSTITUTE", amount: 50000, date: "2024-11-01", fiscal_year: "2025", contract_id: "CT100220248801490" },
        ],
        payment_rows_shown: 2,
        payment_rows_capped: true,
      },
    },
  ],
};



// Same notice as a pre-fix cache shape (payment unknown + PASSPort spent) — finding-2
// coherence: must show $344k, not unavailable.

test("assembleLifecycle: no PIN marks Checkbook stages not_applicable (not unknown)", () => {
  const result = assembleLifecycle({
    request_id: "20260617040",
    agency_name: "Industrial Development Agency",
    type_of_notice_description: "Solicitation",
    start_date: "2026-07-02",
    short_title: IDA_NOTICE.short_title,
    pin: null,
  }, [], [], [], {
    pinStrategy: "none",
    lookupStatus: { pending: "skip", registered: "skip", spending: "skip" },
  });
  for (const stage of ["pending", "registered", "payment"]) {
    const e = result.timeline.find((t) => t.stage === stage);
    assert.equal(e.status, "not_applicable", stage);
  }
  assert.equal(result.ok, true);
  assert.equal(result.pin, null);
});

// ---------------------------------------------------------------------------
// 4. money formatting helpers
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// 4. Entity resolution: HNTB truncation is same firm; true mismatch still warns
// ---------------------------------------------------------------------------




// ---------------------------------------------------------------------------
// 5. Source coherence: unmatched pending names the distinct pending dataset
// ---------------------------------------------------------------------------

