// Agency pages were built from files pinned on December 13 for as long as no
// job moved those pins, whatever production served.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import { PUBLISHED_ELSEWHERE, adoptServedReleases } from "../tools/adopt_served_releases.mjs";
import { RETAINED_PIN_DATASETS } from "../tools/lib/linked_release_generation.mjs";

const OLD = "20261213T151907Z-aaaaaaaaaaaa";
const NEW = "20261230T003841Z-bbbbbbbbbbbb";
const row = (id, release) => ({ dataset_id: id, release_id: release, files: [{ path: `site/data/${id}.json`, sha256: "0", bytes: 1 }] });
const pinText = `${JSON.stringify({ origin: "https://cityscroll.org", datasets: [row("a", OLD), row("b", NEW), row("c", OLD), row("d", OLD)] }, null, 2)}\n`;

test("a newer served release is pinned with its own hash and size, and nothing else moves", async () => {
  const served = {
    a: ['{"n":2}', `a@${NEW}`],
    b: ["{}", `b@${OLD}`],
    c: ["{}", `someone-else@${NEW}`],
  };
  const asked = [];
  const { text, rows } = await adoptServedReleases({
    pinText,
    datasets: ["a", "b", "c", "d"],
    fetchImpl: async (url) => {
      asked.push(String(url));
      const found = served[String(url).match(/data\/(.)\.json$/)[1]];
      return found ? new Response(found[0], { headers: { "x-cityscroll-data-release": found[1] } }) : new Response("no", { status: 503 });
    },
  });
  assert.equal(asked[0], "https://cityscroll.org/data/a.json");
  assert.deepEqual(rows.map(({ status }) => status), ["adopted", "current", "kept", "kept"]);
  const [a, ...others] = JSON.parse(text).datasets;
  assert.deepEqual(a, { dataset_id: "a", release_id: NEW, files: [{ path: "site/data/a.json", sha256: createHash("sha256").update('{"n":2}').digest("hex"), bytes: 7 }] });
  assert.deepEqual(others, JSON.parse(pinText).datasets.slice(1));
});

test("every listed dataset is a one-file row of the pin that no other step moves", () => {
  const pin = JSON.parse(readFileSync(new URL("../ops/first-class-refresh/lookup-tail-release-pin.json", import.meta.url), "utf8"));
  const moved = new Set(RETAINED_PIN_DATASETS.map((item) => item.dataset_id));
  for (const id of PUBLISHED_ELSEWHERE) {
    assert.equal(pin.datasets.find((item) => item.dataset_id === id)?.files.length, 1, id);
    assert.equal(moved.has(id), false, id);
  }
});
