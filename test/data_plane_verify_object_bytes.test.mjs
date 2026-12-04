import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { VERIFY_REREADS_ON_MISMATCH, verifyObjectBytes } from "../tools/lib/data_release_group.mjs";

const good = Buffer.from("the exact bytes of one content-addressed object");
const entry = {
  object_key: "objects/example",
  sha256: createHash("sha256").update(good).digest("hex"),
  bytes: good.byteLength,
};

/** A store whose reads of the object follow a script; the last step repeats. */
function scriptedStore(steps) {
  const reads = [];
  return {
    reads,
    async getBytes(key) {
      const step = steps[Math.min(reads.length, steps.length - 1)];
      reads.push(key);
      return step;
    },
  };
}

const truncated = good.subarray(0, 10);
const flipped = Buffer.from(good);
flipped[0] ^= 0xff;

test("a good read passes on the first read with no re-read", async () => {
  const store = scriptedStore([good]);
  const result = await verifyObjectBytes(store, [entry]);
  assert.deepEqual(result.problems, []);
  assert.equal(store.reads.length, 1);
});

test("one bad read (corrupt or short) is re-read and passes", async () => {
  for (const bad of [flipped, truncated]) {
    const store = scriptedStore([bad, good]);
    const result = await verifyObjectBytes(store, [entry]);
    assert.deepEqual(result.problems, [], "a single bad transfer does not fail the object");
    assert.equal(store.reads.length, 2);
  }
});

test("two bad reads in a row still pass on the third read", async () => {
  const store = scriptedStore([flipped, truncated, good]);
  const result = await verifyObjectBytes(store, [entry]);
  assert.deepEqual(result.problems, []);
  assert.equal(store.reads.length, 1 + VERIFY_REREADS_ON_MISMATCH);
});

test("a read that is always wrong fails after the re-reads and reports expected against received", async () => {
  const store = scriptedStore([truncated]);
  const result = await verifyObjectBytes(store, [entry]);
  assert.equal(store.reads.length, 1 + VERIFY_REREADS_ON_MISMATCH);
  assert.equal(result.problems.length, 1);
  const [problem] = result.problems;
  assert.equal(problem.object_key, entry.object_key);
  assert.equal(problem.problem, "digest_mismatch");
  assert.match(problem.detail, new RegExp(`expected ${entry.bytes} bytes sha256 ${entry.sha256}`));
  assert.match(problem.detail, /received 10 bytes sha256 [0-9a-f]{64} on read 3 of 3/);
});

test("right digest but wrong declared length stays a strict length_mismatch", async () => {
  const store = scriptedStore([good]);
  const result = await verifyObjectBytes(store, [{ ...entry, bytes: entry.bytes + 1 }]);
  assert.equal(store.reads.length, 1 + VERIFY_REREADS_ON_MISMATCH);
  assert.equal(result.problems[0].problem, "length_mismatch");
  assert.match(result.problems[0].detail, new RegExp(`expected ${entry.bytes + 1} bytes`));
});

test("a missing object fails at once without re-reads", async () => {
  const store = scriptedStore([null]);
  const result = await verifyObjectBytes(store, [entry]);
  assert.equal(store.reads.length, 1);
  assert.deepEqual(result.problems, [{ object_key: entry.object_key, problem: "missing" }]);
});

test("re-reads are configurable and zero re-reads restores the single-read behavior", async () => {
  const store = scriptedStore([flipped, good]);
  const result = await verifyObjectBytes(store, [entry], 1, { rereads: 0 });
  assert.equal(result.problems.length, 1);
  assert.equal(store.reads.length, 1);
});
