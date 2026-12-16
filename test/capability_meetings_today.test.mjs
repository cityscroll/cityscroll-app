import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("meetings capability payloads pass the same NYC today the edge renderer uses", () => {
  const source = readFileSync(new URL("../tools/capability_ui_route_matrix.mjs", import.meta.url), "utf8");
  const start = source.indexOf('route: "/browse/meetings/"');
  const end = source.indexOf('route: "/browse/property/"');
  assert.ok(start > 0 && end > start);
  const block = source.slice(start, end);
  assert.equal(block.match(/meetingsCurrentNycDay\(new Date\(\)\)/g)?.length, 2);
  assert.equal(block.match(/buildMeetingsResult\([\s\S]*?\{ today \}\)/g)?.length, 2);
});
