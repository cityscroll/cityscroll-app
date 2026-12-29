import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));

// tools/build_district_activity.mjs stamps each digest with the vintage of the
// district boundaries it joined against; a digest carrying an older vintage
// than the accepted boundaries was not built from them.
test("the committed district digests carry the accepted district boundary vintage", () => {
  const accepted = read("site/data/district_boundaries.json").boundary_vintage;
  assert.match(accepted, /^\d{4}-\d{2}-\d{2}$/);
  for (const path of ["site/data/community_district_digests.json", "site/data/district_weekly_digests.json"]) {
    assert.equal(read(path).boundary_vintage, accepted, path);
  }
});
