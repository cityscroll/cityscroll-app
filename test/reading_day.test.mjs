// 2026-12-30: one answer about payments printed "read 2026-12-29" and "December
// 28, 2026" for the same reading, and a third date without saying what it dated.
import assert from "node:assert/strict";
import test from "node:test";

import { readingDay } from "../capabilities/reading_day.mjs";
import { formatVendorPaymentsBlock } from "../capabilities/vendor_payments.mjs";

const figures = { payments: 1, amount_usd: "10.00" };
const year = (fiscalYear, complete, readAt) => ({ fiscal_year: fiscalYear, complete, read_at: readAt, ...figures, by_agency: [{ agency: "Parks", ...figures }] });

test("a late evening reading keeps its New York day", () => {
  assert.equal(readingDay("2026-12-29T04:37:28.000Z"), "December 28, 2026");
  assert.equal(readingDay("2026-12-28"), "December 28, 2026");
});

test("a payment answer says which year each reading dates", () => {
  const finished = year(2026, true, "2026-12-26T03:47:34.023Z");
  const text = formatVendorPaymentsBlock({
    name: "AECOM", slug: "aecom", source: { name: "Checkbook NYC" }, related_payees: [],
    lead_year: { ...finished, agency_count: 1 }, by_year: [year(2027, false, "2026-12-29T04:37:28.000Z"), finished, year(2025, true, "2026-12-26T03:47:34.023Z")],
  });
  assert.match(text, /Fiscal 2027 so far: \$10\.00 in 1 payment, read December 28, 2026\./);
  assert.match(text, /Source: Checkbook NYC\. Fiscal 2026 was read December 25, 2026\./);
  assert.doesNotMatch(text, /2026-12-2/);
});
