import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  NAV,
  createNavigator,
  replayNavigationWithUrlWrites,
} from "../site/navigation_controller.mjs";


test("of three quick navigations A, B, A only the last is applied", () => {
  const got = replayNavigationWithUrlWrites([
    ["begin", "#a"],
    ["begin", "#b"],
    ["begin", "#a"],
    ["advance", 1],
    ["advance", 2],
    ["advance", 3],
    ["advance", 3],
    ["advance", 3],
    ["advance", 3],
  ]);
  assert.deepEqual(got.log, [
    "1:resolving",
    "1:superseded",
    "2:resolving",
    "2:superseded",
    "3:resolving",
    "3:loading",
    "3:rendering",
    "3:focusing",
    "3:settled",
  ]);
  assert.deepEqual(got.settled, ["3:#a"]);
  assert.deepEqual(got.refused, [3, 4]);
  assert.equal(got.settledRoute, "#a");
});

test("a late step from a superseded navigation is refused and fires no settled listener", () => {
  const nav = createNavigator();
  const settled = [];
  nav.onSettled((route, id) => settled.push(`${id}:${route}`));
  const first = nav.begin("#people");
  nav.begin("#money");
  assert.equal(nav.state(first), NAV.SUPERSEDED);
  assert.equal(nav.advance(first), false);
  assert.deepEqual(settled, []);
});

test("URL write while applying is refused; nested suppressions release in order", () => {
  const midApply = replayNavigationWithUrlWrites([
    ["begin", "#land"],
    ["advance", 1],
    ["advance", 1],
    ["write-url", "#land?x=1"],
    ["advance", 1],
    ["write-url", "#land?x=1"],
    ["advance", 1],
  ]);
  assert.deepEqual(midApply.refused, [3]);
  assert.deepEqual(midApply.urlWrites, ["#land?x=1"]);

  const nested = replayNavigationWithUrlWrites([
    ["suppress-url-writes"],
    ["suppress-url-writes"],
    ["release-url-writes"],
    ["write-url", "#x"],
    ["release-url-writes"],
    ["write-url", "#x"],
  ]);
  assert.deepEqual(nested.refused, [3]);
  assert.deepEqual(nested.urlWrites, ["#x"]);
});

test("releasing a suppression that was never taken is refused", () => {
  const got = replayNavigationWithUrlWrites([["release-url-writes"]]);
  assert.deepEqual(got.refused, [0]);
  assert.deepEqual(got.urlWrites, []);
});

test("navigation still applies while URL writes are suppressed", () => {
  const got = replayNavigationWithUrlWrites([
    ["begin", "#people"],
    ["advance", 1],
    ["advance", 1],
    ["advance", 1],
    ["advance", 1],
    ["suppress-url-writes"],
    ["begin", "#money"],
    ["advance", 2],
    ["advance", 2],
    ["advance", 2],
    ["advance", 2],
    ["write-url", "#people?q=clerk"],
    ["release-url-writes"],
    ["write-url", "#money?agency=DOT"],
  ]);
  assert.deepEqual(got.settled, ["1:#people", "2:#money"]);
  assert.deepEqual(got.refused, [11]);
  assert.deepEqual(got.urlWrites, ["#money?agency=DOT"]);
});



