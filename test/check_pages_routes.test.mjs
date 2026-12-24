import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { overlappingRules, routesProblems } from "../tools/check_pages_routes.mjs";

test("the committed Pages route table passes wrangler's deploy-time rules", () => {
  assert.deepEqual(routesProblems(JSON.parse(readFileSync("site/_routes.json", "utf8"))), []);
});

test("a rule covered by a splat in the same list is an overlap (the #3900 table)", () => {
  assert.deepEqual(overlappingRules(["/meetings", "/meetings/", "/meetings/*"]), [["/meetings/*", "/meetings/"]]);
  const problems = routesProblems({ version: 1, include: ["/meetings/", "/meetings/*"], exclude: [] });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /include: "\/meetings\/" overlaps "\/meetings\/\*"/);
});

test("the bare path beside its splat is not an overlap, as in wrangler", () => {
  assert.deepEqual(overlappingRules(["/vendors", "/vendors/*"]), []);
});

test("edge cases match wrangler: nested splats, the root splat, identical copies, look-alike names", () => {
  assert.deepEqual(overlappingRules(["/a/*", "/a/b/*"]), [["/a/*", "/a/b/*"]]);
  assert.deepEqual(overlappingRules(["/*", "/a"]), [["/*", "/a"]]);
  assert.deepEqual(overlappingRules(["/a/*", "/a/*"]), []);
  assert.deepEqual(overlappingRules(["/a/*", "/ab"]), []);
});

test("include and exclude are checked separately", () => {
  assert.deepEqual(routesProblems({ version: 1, include: ["/a/*"], exclude: ["/a/b"] }), []);
  assert.equal(routesProblems({ version: 1, include: ["/x"], exclude: ["/a/*", "/a/b"] }).length, 1);
});

test("the other deploy-time rules: an include, the counts, the length and the leading slash", () => {
  assert.match(routesProblems({ version: 1, include: [], exclude: [] }).join(), /at least one include/);
  const many = Array.from({ length: 101 }, (_, i) => `/r${i}`);
  assert.match(routesProblems({ version: 1, include: many, exclude: [] }).join(), /101 rules/);
  assert.match(routesProblems({ version: 1, include: ["/" + "a".repeat(100)], exclude: [] }).join(), /longer than 100/);
  assert.match(routesProblems({ version: 1, include: ["nope"], exclude: [] }).join(), /does not start with/);
  assert.match(routesProblems({ include: ["/a"] }).join(), /include and exclude arrays/);
});
