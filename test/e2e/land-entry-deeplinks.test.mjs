import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  landProjectHref,
  landProjectPath,
  landProjectUrl,
  legacyLandProjectHashId,
} from "../../site/land_project_route.mjs";

// The browser code that reads a Land deep link ships in the compiled application
// runtime. This file holds the public contract that runtime and every emitter
// share: the route module and the Land tab in the served shell.

// Fixture: real ZAP project 2023M0452 (Allen Street Mall Demapping), captured from NYC
// Open Data dataset hgx4-8ukb on 2026-07-27 and retained as a deterministic id.
const ALLEN_STREET_ID = "2023M0452";

test("a real ZAP project gets one canonical project address", () => {
  assert.equal(landProjectPath(ALLEN_STREET_ID), "/projects/2023M0452/");
  assert.equal(landProjectUrl(ALLEN_STREET_ID), "https://cityscroll.org/projects/2023M0452/");
  assert.equal(landProjectHref(ALLEN_STREET_ID), "/projects/2023M0452/");
});

test("local preview origins still project the canonical public Land address", () => {
  assert.equal(landProjectUrl(ALLEN_STREET_ID), "https://cityscroll.org/projects/2023M0452/");
  assert.equal(
    landProjectUrl(ALLEN_STREET_ID, "http://127.0.0.1:4173"),
    "http://127.0.0.1:4173/projects/2023M0452/",
  );
});

test("#land/<project_id> continues to resolve to that project", () => {
  assert.equal(legacyLandProjectHashId("#land/2023M0452"), ALLEN_STREET_ID);
  assert.equal(legacyLandProjectHashId("land/2023M0452?view=map"), ALLEN_STREET_ID);
  // The tab-level route carries no project id.
  assert.equal(legacyLandProjectHashId("#land"), null);
});

test("the served shell labels the Land tab and points it at the Zoning collection", () => {
  const shell = readFileSync(new URL("../../site/index.html", import.meta.url), "utf8");
  const landTab = shell.match(/<a class="tabbtn"[^>]*data-tab="land"[^>]*>(.*?)<\/a>/);
  assert.equal(landTab?.[1], "Land");
  assert.match(landTab[0], /href="\/browse\/zoning\/"/);
});

test("malformed land ids fail soft instead of throwing or naming a project", () => {
  for (const hash of ["#land/", "#land/not/a/project", "#land/%E0%A4%A", "#land/" + "x".repeat(81)]) {
    assert.equal(legacyLandProjectHashId(hash), null, hash);
  }
  assert.equal(landProjectPath(""), null);
  assert.equal(landProjectPath("x".repeat(81)), null);
  // An unusable id opens the Zoning collection instead of a broken project address.
  assert.equal(landProjectHref("not/a/project"), "/browse/zoning/");
});
