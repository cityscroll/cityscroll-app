import assert from "node:assert/strict";
import test from "node:test";

import { jsonLayout, mergeJsonTexts, mergeJsonValues } from "../tools/merge_refresh_json.mjs";

test("a value only one side changed keeps that side's value, and a shared change keeps the refresh's", () => {
  const ancestor = { vintage: "old", built_at: "a", rows: [1, 2], gone: true };
  const base = { vintage: "new", built_at: "b", rows: [1, 2], gone: true, added_by_base: 1 };
  const data = { vintage: "old", built_at: "c", rows: [1, 3] };
  assert.deepEqual(mergeJsonValues(base, ancestor, data), {
    vintage: "new",
    built_at: "c",
    rows: [1, 3],
    added_by_base: 1,
  });
});

test("arrays both sides resized are taken from the refresh", () => {
  assert.deepEqual(mergeJsonValues([1, 2, 3], [1, 2], [1]), [1]);
  assert.deepEqual(mergeJsonValues([9, 2], [1, 2], [1, 8]), [9, 8]);
});

test("the merge is written in the refresh file's own layout", () => {
  const ancestor = '{"a":1,"b":1}\n';
  const base = '{\n  "a": 2,\n  "b": 1\n}\n';
  const data = '{"a":1,"b":3}\n';
  assert.equal(mergeJsonTexts(base, ancestor, data), '{"a":2,"b":3}\n');
  assert.equal(mergeJsonTexts(data, ancestor, '{\n  "a": 1,\n  "b": 3\n}'), '{\n  "a": 1,\n  "b": 3\n}');
});

test("a file that is not JSON, or whose layout JSON.stringify cannot reproduce, is not merged", () => {
  assert.equal(mergeJsonTexts("x", "{}", "{}\n"), null);
  assert.equal(jsonLayout('{"a": 1}\n'), null);
  assert.equal(mergeJsonTexts("{}", "{}", '{"a": 1}\n'), null);
});
