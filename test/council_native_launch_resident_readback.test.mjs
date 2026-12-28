import test from "node:test";
import assert from "node:assert/strict";
import { collectReadback, surfaces } from "../tools/council_native_launch_resident_readback.mjs";

const IDS = ["meetings", "search", "now", "canonical-detail", "ics", "watch-preview"];
const CODE_REV = "a".repeat(40);
const DATA_REV = "b".repeat(64);

test("collectReadback builds a six-surface resident-surface read-back envelope", async () => {
  const byUrl = new Map(surfaces().map((surface) => [surface.url, surface]));
  const fetchImpl = async (url) => {
    const surface = byUrl.get(url);
    assert.ok(surface, `unexpected url ${url}`);
    if (surface.id === "watch-preview") {
      throw new Error("simulated network timeout");
    }
    const isJson = surface.id === "meetings" || surface.id === "search";
    const body = isJson
      ? JSON.stringify({ surface: surface.id, text: surface.needles.join(" ") })
      : `prefix ${surface.needles.join(" ")} ${"x".repeat(800)}`;
    return {
      status: 200,
      headers: { get: () => (isJson ? "application/json" : "text/html") },
      text: async () => body,
    };
  };

  const envelope = await collectReadback({
    fetchImpl,
    now: new Date("2026-09-23T12:00:00.000Z"),
    sourceRevision: CODE_REV,
    dataRevision: DATA_REV,
  });

  assert.equal(envelope.schema, "cityscroll.resident_surface_presence_readback.v1");
  assert.deepEqual(envelope.proceeding, {
    event_day: "2026-09-23",
    event_id: "22691",
    meeting_id: "meeting:nyc_legistar_events:22691",
  });
  assert.match(envelope.revisions.code, /^[0-9a-f]{40}$/);
  assert.match(envelope.revisions.data, /^[0-9a-f]{64}$/);
  assert.deepEqual(envelope.surfaces.map((entry) => entry.id), IDS);
  for (const entry of envelope.surfaces) {
    assert.equal(typeof entry.found, "boolean");
    assert.ok(!Number.isNaN(Date.parse(entry.read_at)));
    assert.match(entry.url, /^https:\/\//);
    assert.equal(entry.revisions.code, envelope.revisions.code);
    assert.equal(entry.revisions.data, envelope.revisions.data);
    if (entry.measurement_state === "measured") {
      assert.equal(entry.found, true);
      assert.ok(entry.seen?.excerpt.length <= 600);
    }
    if (entry.measurement_state === "not_measured") {
      assert.equal(entry.found, false);
      assert.match(entry.not_measured_reason, /simulated network timeout/);
    }
  }
});

test("Now read-back measures the rendered page rather than the source feed", () => {
  const now = surfaces().find((surface) => surface.id === "now");
  assert.equal(now.url, "https://cityscroll.org/now/");
  assert.deepEqual(now.needles, ["22691", "2026-09-23", "Committee on Contracts", "/meetings/meeting%3Anyc_legistar_events%3A22691"]);
});
