/**
 * Remaining procurement-group compatibility. Fixture citations only.
 * The incumbent bytes stay the response. The selector is not advanced.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { inventoryDigest } from "../tools/lib/public_release_manifest.mjs";
import {
  PACKET_MONEY_SCHEMA,
  comparePacketPublishers,
  observeProcurementCompatibility,
  packetCompatibilityInstallation,
  projectPacketMoney,
} from "../tools/lib/packet_release_compatibility.mjs";

const NOW = Date.parse("2026-12-16T15:00:00.000Z");
const APP = "a".repeat(40);
const now = () => NOW;
const GROUP = "20261216T150000Z-abcdefabcdef";
const PREVIOUS = "20261215T150000Z-abcdefabcdef";
const sha = (text) => createHash("sha256").update(text).digest("hex");

function money(amount) {
  return {
    solicitation_budget: { amount_usd: amount, page: 4, source_ref: "packet:bid-book#p4" },
    packet_estimate: { low_usd: 1000, high_usd: 2500, page: 9, source_ref: "packet:estimate#p9" },
    lot: "lot-1",
    controls: ["document", "lot"],
    provenance: { publisher: "mocs", source_ref: "packet:bid-book#p4" },
    personal_budget_usd: 400,
  };
}

function publishers(leftAmount, rightAmount, extra = {}) {
  return {
    publishers: [
      { id: "mocs", ...money(leftAmount), provenance: { publisher: "mocs", source_ref: "packet:bid-book#p4" } },
      { id: "city-record", ...money(rightAmount), provenance: { publisher: "city-record", source_ref: "packet:bid-book#p4" }, ...extra },
    ],
  };
}

function view(groupId, digest, observedAt = "2026-12-16T12:00:00.000Z") {
  const file = { path: "shared_procurement_read_model.json", sha256: sha(groupId), bytes: 12 };
  return {
    schema: "cityscroll.procurement_group_descriptor.v1",
    group_id: groupId,
    schema_major: 1,
    derivation_hash: "d".repeat(64),
    input_digest: digest,
    members: [
      { dataset_id: "shared-procurement-read-model", source_policy_id: "contracts-procurement-rows", observed_at: observedAt, files: [file] },
      { dataset_id: "money-award-links", source_policy_id: "contracts-award-links", observed_at: observedAt, files: [{ path: "money_award_links.json", sha256: sha("links"), bytes: 8 }] },
    ],
  };
}

function responseFor(body, { status = 200, groupId = null, digest = null, bytes = null } = {}) {
  const raw = JSON.stringify(body);
  const headers = new Map();
  if (groupId) headers.set("x-cityscroll-data-group", groupId);
  if (digest) headers.set("x-cityscroll-data-sha256", digest);
  if (bytes != null) headers.set("content-length", String(bytes));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers.get(name) ?? null },
    async json() { return body; },
    async arrayBuffer() { return new TextEncoder().encode(raw).buffer; },
  };
}

function transportFor(current, previous = null, { failOnce = false } = {}) {
  let failed = false;
  const hits = [];
  const transport = async (path) => {
    hits.push(path);
    if (failOnce && !failed && path.endsWith("/descriptor.json")) {
      failed = true;
      return responseFor({ error: "busy" }, { status: 503 });
    }
    if (path.endsWith("/head.json")) {
      return responseFor({
        schema: "cityscroll.procurement_group_head.v1",
        group_id: GROUP,
        previous_group_id: previous ? PREVIOUS : null,
      });
    }
    const groupId = path.includes(PREVIOUS) ? PREVIOUS : GROUP;
    const body = groupId === PREVIOUS ? previous : current;
    return responseFor(body, { groupId });
  };
  return { transport, hits };
}

test("a cited positive solicitation budget stays separate from a packet estimate", () => {
  const projected = projectPacketMoney(money(18500.5));
  assert.equal(projected.schema, PACKET_MONEY_SCHEMA);
  assert.equal(projected.solicitation_budget.amount_usd, 18500.5);
  assert.equal(projected.solicitation_budget.meaning, "solicitation_budget");
  assert.deepEqual(projected.packet_estimate, {
    low_usd: 1000, high_usd: 2500, page: 9, source_ref: "packet:estimate#p9", meaning: "packet_estimate",
  });
  assert.equal(projected.award_amount_usd, null);
  assert.equal(projected.bound_usd, null);
  assert.equal(projected.personal_budget_usd, 400);
  assert.equal(projected.published_solicitation_value_usd, 18500.5);
  assert.equal(projectPacketMoney({ ...money(0), solicitation_budget: { amount_usd: 0, page: 1, source_ref: "x" } }).solicitation_budget, null);
  assert.equal(projectPacketMoney({ ...money(10), packet_estimate: { low_usd: 10, high_usd: 4, page: 1, source_ref: "e" } }).packet_estimate, null);
  assert.equal(projectPacketMoney({ ...money(10), packet_estimate: { low_usd: 1, high_usd: 2, page: 0, source_ref: "e" } }).packet_estimate, null);
});

test("publisher comparison keeps ambiguous lots, missing controls and provenance apart", () => {
  const agreed = comparePacketPublishers(publishers(18500.5, 18500.5));
  assert.equal(agreed.outcome, "match");
  assert.equal(agreed.projected.award_amount_usd, null);
  const disagreed = comparePacketPublishers(publishers(100, 200));
  assert.equal(disagreed.outcome, "mismatch");
  assert.equal(disagreed.projected, null);
  const lots = comparePacketPublishers(publishers(100, 100, { lot: "lot-2" }));
  assert.equal(lots.outcome, "ambiguous_lots");
  const controls = comparePacketPublishers(publishers(100, 100, { controls: ["document"] }));
  assert.equal(controls.outcome, "missing_controls");
  const provenance = comparePacketPublishers(publishers(100, 100, { provenance: { publisher: "city-record" } }));
  assert.equal(provenance.outcome, "provenance");
});

test("a disabled procurement read serves the incumbent and does not advance the selector", async () => {
  const incumbent = [{ path: "shared_procurement_read_model.json", bytes: Buffer.from("{\"rows\":[]}") }];
  const selector = Object.freeze({ schema: "cityscroll.sealed_reader_selector.v1", revision: 1, pilots: { checkbook: "incumbent", land: "incumbent" } });
  const seen = transportFor(view(GROUP, "ab".repeat(32)));
  const observed = await observeProcurementCompatibility({
    incumbentFiles: incumbent,
    transport: seen.transport,
    now,
    appCommit: APP,
    packet: publishers(10, 10),
    selector,
  });
  assert.equal(observed.outcome, "incumbent");
  assert.equal(observed.fetched, false);
  assert.equal(observed.selector_advanced, false);
  assert.equal(observed.response, incumbent);
  assert.equal(seen.hits.length, 0);
  assert.equal(packetCompatibilityInstallation({ appCommit: APP }).selector_advanced, false);
  assert.throws(() => packetCompatibilityInstallation({ appCommit: APP, committedFlag: "true" }), /off/);
});

test("cache-cold and warm reads keep one app SHA across a release change", async () => {
  const incumbent = [{ path: "note.json", bytes: Buffer.from("same") }];
  const digest = await inventoryDigest([{ path: "note.json", bytes: 4, sha256: sha("same") }]);
  const current = view(GROUP, digest);
  const seen = transportFor(current);
  const cache = new Map();
  const first = await observeProcurementCompatibility({
    incumbentFiles: incumbent, transport: seen.transport, now, appCommit: APP, env: { PROCUREMENT_GROUP_READS: "true" }, cache,
  });
  const coldCalls = seen.hits.length;
  const second = await observeProcurementCompatibility({
    incumbentFiles: incumbent, transport: seen.transport, now, appCommit: APP, env: { PROCUREMENT_GROUP_READS: "true" }, cache,
  });
  assert.equal(first.outcome, "match");
  assert.equal(first.cache, "cold");
  assert.equal(second.cache, "warm");
  assert.equal(second.app_commit, first.app_commit);
  assert.ok(seen.hits.length > coldCalls);
  const other = await inventoryDigest([{ path: "note.json", bytes: 4, sha256: sha("other") }]);
  const changed = await observeProcurementCompatibility({
    incumbentFiles: incumbent,
    transport: transportFor(view(GROUP, other)).transport,
    now,
    appCommit: APP,
    env: { PROCUREMENT_GROUP_READS: "true" },
  });
  assert.equal(changed.outcome, "mismatch");
  assert.equal(changed.app_commit, APP);
  assert.equal(changed.response, incumbent);
  assert.equal(changed.mismatch, true);
});

test("a stale current group falls back, a refusal stays incumbent, and one transport failure retries", async () => {
  const incumbent = [{ path: "note.json", bytes: Buffer.from("prev") }];
  const digest = await inventoryDigest([{ path: "note.json", bytes: 4, sha256: sha("prev") }]);
  const stale = view(GROUP, "f".repeat(64), "2026-01-01T00:00:00.000Z");
  const previous = view(PREVIOUS, digest, "2026-12-16T12:00:00.000Z");
  const fallback = await observeProcurementCompatibility({
    incumbentFiles: incumbent,
    transport: transportFor(stale, previous).transport,
    now,
    appCommit: APP,
    env: { PROCUREMENT_GROUP_READS: "true" },
  });
  assert.equal(fallback.outcome, "stale_fallback");
  assert.equal(fallback.rolled_back, true);
  assert.equal(fallback.group_id, PREVIOUS);
  assert.equal(fallback.response, incumbent);

  const refused = await observeProcurementCompatibility({
    incumbentFiles: incumbent,
    transport: async () => responseFor({}, { status: 404 }),
    now,
    appCommit: APP,
    env: { PROCUREMENT_GROUP_READS: "true" },
  });
  assert.equal(refused.outcome, "refused");
  assert.equal(refused.response, incumbent);

  const retry = transportFor(view(GROUP, digest), null, { failOnce: true });
  const recovered = await observeProcurementCompatibility({
    incumbentFiles: incumbent,
    transport: retry.transport,
    now,
    appCommit: APP,
    env: { PROCUREMENT_GROUP_READS: "true" },
  });
  assert.equal(recovered.outcome, "match");
  assert.equal(recovered.retried, true);
});

test("a sealed group without both procurement policies is refused", async () => {
  const incumbent = [{ path: "note.json", bytes: Buffer.from("x") }];
  const broken = view(GROUP, "a".repeat(64));
  broken.members = broken.members.filter((member) => member.dataset_id === "shared-procurement-read-model");
  const observed = await observeProcurementCompatibility({
    incumbentFiles: incumbent,
    transport: transportFor(broken).transport,
    now,
    appCommit: APP,
    env: { PROCUREMENT_GROUP_READS: "true" },
  });
  assert.equal(observed.outcome, "refused");
  assert.equal(observed.refusal, "domain_dependency");
  assert.deepEqual(observed.domain_dependencies, ["contracts-award-links", "contracts-procurement-rows"]);
});
