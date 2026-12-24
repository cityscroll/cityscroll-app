// A static config watch with no recipient can match rows but can never send.
// Such matches must not turn a queue run whose subscription fan-out is still
// in progress into a terminal "skipped" receipt with zero sends.
import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeDigestRun } from "../src/alerts.mjs";

const recipientless = (id) => ({
  watch: id,
  lens: "awards",
  email: null,
  found: 4,
  new: 2,
  action: "match",
  zeroMatch: false,
  sent: false,
  capped: false,
  dryRun: false,
});

const base = {
  ranAt: "2026-12-24T13:00:41.153Z",
  day: "2026-12-24",
  live: true,
  mode: "queue",
  sentThisRun: 0,
  sentToday: 0,
};

test("a continued fan-out stays queue_pending when only recipientless watches matched", () => {
  const receipt = summarizeDigestRun({
    ...base,
    results: [recipientless("awards-1m"), recipientless("rivington"), { mode: "queue", enqueued: 0, continued: true }],
  });
  assert.equal(receipt.skipped_reason, "queue_pending");
  assert.equal(receipt.matched, 2);
  assert.equal(receipt.sent, 0);
});

test("an enqueued fan-out stays queue_pending when only recipientless watches matched", () => {
  const receipt = summarizeDigestRun({
    ...base,
    enqueued: 690,
    results: [recipientless("awards-1m"), { mode: "queue", enqueued: 690 }],
  });
  assert.equal(receipt.skipped_reason, "queue_pending");
  assert.equal(receipt.enqueued, 690);
});

test("a capped watch with a recipient still reports capped during a continued fan-out", () => {
  const receipt = summarizeDigestRun({
    ...base,
    results: [
      { ...recipientless("awards-1m"), email: "watch@example.org", capped: true },
      { mode: "queue", enqueued: 0, continued: true },
    ],
  });
  assert.equal(receipt.skipped_reason, "capped");
});
