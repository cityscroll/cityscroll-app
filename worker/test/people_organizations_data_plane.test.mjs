import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { CHANNEL_SCHEMA } from "../src/lib/data_plane_manifest.mjs";
import { handlePeopleOrganizations } from "../src/people_organizations.mjs";

const model = {
  schema: "cityscroll.people_organizations_read_model.v1",
  row_kinds: ["agency"],
  relation_states: ["published"],
  generated_at: "2026-12-22T00:00:00Z",
  counts: { agency: 1 },
  rows: [
    {
      kind: "agency",
      id: "agency:buildings",
      label: "Department of Buildings",
      href: "/agencies/buildings/",
      entity_ref: "agency:buildings",
      relation_state: "published",
      detail: "Buildings",
      search_text: "buildings",
    },
  ],
};

function dataPlaneEnv(body, { contentType = "application/json; charset=utf-8", channel = "people-org-regression" } = {}) {
  const bytes = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  const sha = createHash("sha256").update(bytes).digest("hex");
  const manifest = JSON.stringify({
    schema: CHANNEL_SCHEMA,
    channel,
    routes: {
      "data/people_organizations_read_model.json": {
        dataset_id: "people-organizations-read-model",
        release_id: "20261222T000000Z-peopleorgtest",
        object_key: `objects/${sha}`,
        sha256: sha,
        bytes: bytes.length,
        content_type: contentType,
      },
    },
  });
  const entries = new Map([
    [`channels/${channel}.json`, Buffer.from(manifest)],
    [`objects/${sha}`, bytes],
  ]);
  return {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_CHANNEL: channel,
    DATA_PLANE: {
      async get(key) {
        const value = entries.get(key);
        if (!value) return null;
        return { body: value, async json() { return JSON.parse(value.toString("utf8")); } };
      },
    },
  };
}

test("people organizations reads the data store when the public address returns HTML", async () => {
  const original = globalThis.fetch;
  let publicFetches = 0;
  globalThis.fetch = async (input) => {
    publicFetches += 1;
    const url = String(input?.url || input);
    assert.match(url, /cityscroll\.org\/data\/people_organizations_read_model\.json/);
    return new Response("<!doctype html><title>Pages</title>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  };
  try {
    const response = await handlePeopleOrganizations(
      new Request("https://api.cityscroll.org/people-organizations?id=agency:buildings"),
      dataPlaneEnv(model),
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /max-age=60/);
    const body = await response.json();
    assert.equal(body.availability, "available");
    assert.equal(body.person_or_organization.id, "agency:buildings");
    assert.equal(body.person_or_organization.label, "Department of Buildings");
    assert.equal(publicFetches, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test("a non-JSON data store response is unavailable and is not cached", async () => {
  const response = await handlePeopleOrganizations(
    new Request("https://api.cityscroll.org/people-organizations?id=agency:buildings"),
    dataPlaneEnv("<!doctype html>", {
      contentType: "text/html; charset=utf-8",
      channel: "people-org-html",
    }),
  );
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.equal(body.availability, "unavailable");
  assert.equal(body.person_or_organization, null);
});
