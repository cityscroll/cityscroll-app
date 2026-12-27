import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import worker from "../src/worker.mjs";
import {
  CHANNEL_SCHEMA,
  GROUP_SCHEMA,
  RELEASE_SCHEMA,
  groupDerivationText,
  groupIdFor,
  groupKeyFor,
  releaseKeyFor,
} from "../src/lib/data_plane_manifest.mjs";
import { PRODUCTION_HEAD_SCHEMA } from "../src/lib/data_plane_production_head.mjs";

const ctx = { waitUntil() {}, passThroughOnException() {} };
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function makeBucket(entries) {
  const map = new Map(
    Object.entries(entries).map(([key, value]) => [
      key,
      typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value),
    ]),
  );
  return {
    async get(key) {
      const bytes = map.get(key);
      if (!bytes) return null;
      return {
        body: bytes,
        async arrayBuffer() {
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        },
        async json() {
          return JSON.parse(bytes.toString("utf8"));
        },
      };
    },
    async list({ prefix = "" } = {}) {
      const objects = [...map.keys()]
        .filter((key) => key.startsWith(prefix))
        .sort()
        .map((key) => ({ key }));
      return { objects };
    },
  };
}

function buildGateFixture() {
  const awardBody = '{"schema":"cityscroll.money_award_links.v1","rows":[]}\n';
  const awardSha = sha256(awardBody);
  const awardReleaseId = "20261227T120000Z-aaaaaaaaaaaa";
  const awardManifest = {
    schema: RELEASE_SCHEMA,
    dataset_id: "money-award-links",
    release_id: awardReleaseId,
    published_at: "2026-12-27T12:00:00.000Z",
    files: [
      {
        served_path: "data/money_award_links.json",
        object_key: `objects/${awardSha}`,
        sha256: awardSha,
        bytes: Buffer.byteLength(awardBody),
        content_type: "application/json; charset=utf-8",
      },
    ],
  };
  const awardManifestText = `${JSON.stringify(awardManifest)}\n`;
  const awardManifestSha = sha256(awardManifestText);

  const memberInputs = [
    {
      dataset_id: "money-award-links",
      release_id: awardReleaseId,
      manifest_key: releaseKeyFor("money-award-links", awardReleaseId),
      manifest_sha256: awardManifestSha,
      observed_at: "2026-12-27T12:00:00.000Z",
    },
  ];
  const producerCommit = "a".repeat(40);
  const derivationHash = sha256(groupDerivationText({
    groupName: "procurement",
    schemaMajor: 1,
    producerCommit,
    members: memberInputs,
  }));
  const groupId = groupIdFor({ derivationHash, members: memberInputs });
  const descriptor = {
    schema: GROUP_SCHEMA,
    group_name: "procurement",
    group_id: groupId,
    schema_major: 1,
    staged_at: "2026-12-27T12:00:00.000Z",
    derivation_hash: derivationHash,
    producer_commit: producerCommit,
    members: memberInputs,
  };

  // Public civic /data/* channel route fixtures
  const noticesBody = '{"schema":"cityscroll.open_notice_document_listings.v1","rows":[]}\n';
  const noticesSha = sha256(noticesBody);
  const agencyBody = '{"schema":"cityscroll.agency_relationships_data.v1","view":{"id":"aging"}}\n';
  const agencySha = sha256(agencyBody);

  // Public checkbook production head fixture (/data/releases/public/checkbook/head.json)
  const paymentsBody = '{"schema":"cityscroll.analytics_payments.v1","rows":[]}\n';
  const paymentsSha = sha256(paymentsBody);
  const paymentsBytes = Buffer.byteLength(paymentsBody);
  const paymentsManifest = JSON.stringify({
    dataset_id: "contracts-payments",
    schema: "cityscroll.analytics_payments.v1",
    observed_at: "2026-12-27T12:00:00.000Z",
    inputs: [],
    file: { sha256: paymentsSha, bytes: paymentsBytes },
  });
  const paymentsManifestSha = sha256(paymentsManifest);
  const paymentsReleaseId = `20261227T120000Z-${paymentsManifestSha.slice(0, 12)}`;
  const checkbookDescriptor = JSON.stringify({
    group_name: "checkbook",
    group_id: "checkbook-20261227T120000Z-gen1",
    schema_major: 1,
    producer_commit: "b".repeat(40),
    members: [
      {
        dataset_id: "contracts-payments",
        observed_at: "2026-12-27T12:00:00.000Z",
        release_id: paymentsReleaseId,
        manifest_sha256: paymentsManifestSha,
      },
    ],
  });
  const checkbookDescriptorSha = sha256(checkbookDescriptor);
  const checkbookHead = JSON.stringify({
    schema: PRODUCTION_HEAD_SCHEMA,
    namespace: "production",
    group_name: "checkbook",
    group_id: "checkbook-20261227T120000Z-gen1",
    version: 1,
    generation: 1,
    epoch: 1,
    writer: "test",
    holder: "test",
    operation: "publish",
    base_generation: 0,
    producer_commit: "b".repeat(40),
    descriptor_sha256: checkbookDescriptorSha,
    members: { "contracts-payments": paymentsReleaseId },
    observed_at: { "contracts-payments": "2026-12-27T12:00:00.000Z" },
    objects: [
      { sha256: paymentsSha, bytes: paymentsBytes },
      { sha256: paymentsManifestSha, bytes: Buffer.byteLength(paymentsManifest) },
      { sha256: checkbookDescriptorSha, bytes: Buffer.byteLength(checkbookDescriptor) },
    ],
    previous: null,
  });

  const channel = {
    schema: CHANNEL_SCHEMA,
    channel: "production",
    updated_at: "2026-12-27T12:00:00.000Z",
    datasets: {
      "open-notice-document-listings": { release_id: "20261227T120000Z-dddddddddddd" },
      "agency-relationships-data": { release_id: "20261227T120000Z-eeeeeeeeeeee" },
    },
    routes: {
      "data/open_notice_document_listings.json": {
        dataset_id: "open-notice-document-listings",
        release_id: "20261227T120000Z-dddddddddddd",
        object_key: `objects/${noticesSha}`,
        sha256: noticesSha,
        bytes: Buffer.byteLength(noticesBody),
        content_type: "application/json; charset=utf-8",
      },
      "agencies/aging/relationships-data.json": {
        dataset_id: "agency-relationships-data",
        release_id: "20261227T120000Z-eeeeeeeeeeee",
        object_key: `objects/${agencySha}`,
        sha256: agencySha,
        bytes: Buffer.byteLength(agencyBody),
        content_type: "application/json; charset=utf-8",
      },
    },
    groups: {
      procurement: {
        group_id: groupId,
        schema_major: 1,
        derivation_hash: derivationHash,
        activated_at: "2026-12-27T12:01:00.000Z",
        previous_group_id: null,
      },
    },
  };

  const bucket = makeBucket({
    "channels/production.json": JSON.stringify(channel),
    [groupKeyFor("procurement", groupId)]: JSON.stringify(descriptor),
    [releaseKeyFor("money-award-links", awardReleaseId)]: awardManifestText,
    [`objects/${awardSha}`]: awardBody,
    [`objects/${noticesSha}`]: noticesBody,
    [`objects/${agencySha}`]: agencyBody,
    "production/heads/checkbook.json": checkbookHead,
    [`production/objects/${checkbookDescriptorSha}`]: checkbookDescriptor,
    [`production/objects/${paymentsManifestSha}`]: paymentsManifest,
    [`production/objects/${paymentsSha}`]: paymentsBody,
  });

  return { bucket, groupId, noticesBody, agencyBody, paymentsBody };
}

test("public apex requests to /data/releases/procurement/* fail closed with 404 by default", async () => {
  const fx = buildGateFixture();
  const paths = [
    "/data/releases/procurement/head.json",
    "/data/releases/procurement/history.json",
    `/data/releases/procurement/${fx.groupId}/descriptor.json`,
    `/data/releases/procurement/${fx.groupId}/money_award_links.json`,
    `/data/releases/procurement/${fx.groupId}/planned_project_evidence.json`,
  ];
  const apexOrigins = ["https://cityscroll.org", "https://www.cityscroll.org"];

  for (const flagValue of [undefined, "false", "0", ""]) {
    const env = {
      DATA_PLANE_ENABLED: "true",
      DATA_PLANE_GROUP_READS: "true",
      DATA_PLANE_CHANNEL: "production",
      DATA_PLANE: fx.bucket,
      ...(flagValue === undefined ? {} : { DATA_PLANE_APEX_GROUP_READS: flagValue }),
    };

    for (const origin of apexOrigins) {
      for (const reqPath of paths) {
        for (const method of ["GET", "HEAD"]) {
          const res = await worker.fetch(new Request(`${origin}${reqPath}`, { method }), env, ctx);
          assert.equal(res.status, 404, `expected 404 for ${method} ${origin}${reqPath} with flag=${String(flagValue)}`);
          assert.equal(res.headers.get("cache-control"), "no-store");
          if (method === "GET") {
            const body = await res.json();
            assert.equal(body.error, "group_reads_disabled");
          }
        }
      }
    }
  }
});

test("public civic /data/* endpoints and /data/releases/public/* stay 200 while apex procurement group reads are closed", async () => {
  const fx = buildGateFixture();
  const env = {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_GROUP_READS: "true",
    DATA_PLANE_APEX_GROUP_READS: "false",
    DATA_PLANE_CHANNEL: "production",
    DATA_PLANE: fx.bucket,
  };

  const noticesRes = await worker.fetch(
    new Request("https://cityscroll.org/data/open_notice_document_listings.json"),
    env,
    ctx,
  );
  assert.equal(noticesRes.status, 200);
  assert.equal(await noticesRes.text(), fx.noticesBody);

  const agencyRes = await worker.fetch(
    new Request("https://cityscroll.org/agencies/aging/relationships-data.json"),
    env,
    ctx,
  );
  assert.equal(agencyRes.status, 200);
  assert.equal(await agencyRes.text(), fx.agencyBody);

  const paymentsRes = await worker.fetch(
    new Request("https://cityscroll.org/data/analytics_payments.json"),
    env,
    ctx,
  );
  assert.equal(paymentsRes.status, 200);
  assert.equal(await paymentsRes.text(), fx.paymentsBody);

  const publicHeadRes = await worker.fetch(
    new Request("https://cityscroll.org/data/releases/public/checkbook/head.json"),
    env,
    ctx,
  );
  assert.equal(publicHeadRes.status, 200);
  const publicHead = await publicHeadRes.json();
  assert.equal(publicHead.group_name, "checkbook");
});

test("API host release-group reads and explicit opt-in apex flag keep their contract", async () => {
  const fx = buildGateFixture();
  const defaultEnv = {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_GROUP_READS: "true",
    DATA_PLANE_APEX_GROUP_READS: "false",
    DATA_PLANE_CHANNEL: "production",
    DATA_PLANE: fx.bucket,
  };

  const apiRes = await worker.fetch(
    new Request("https://api.cityscroll.org/data/releases/procurement/head.json"),
    defaultEnv,
    ctx,
  );
  assert.equal(apiRes.status, 200);
  assert.equal((await apiRes.json()).group_id, fx.groupId);

  const apiOffRes = await worker.fetch(
    new Request("https://api.cityscroll.org/data/releases/procurement/head.json"),
    { ...defaultEnv, DATA_PLANE_GROUP_READS: "false" },
    ctx,
  );
  assert.equal(apiOffRes.status, 404);
  assert.equal((await apiOffRes.json()).error, "group_reads_disabled");

  const optInApexRes = await worker.fetch(
    new Request("https://cityscroll.org/data/releases/procurement/head.json"),
    { ...defaultEnv, DATA_PLANE_APEX_GROUP_READS: "true" },
    ctx,
  );
  assert.equal(optInApexRes.status, 200);
  assert.equal((await optInApexRes.json()).group_id, fx.groupId);
});

test("wrangler.toml pins DATA_PLANE_APEX_GROUP_READS to false", () => {
  const wrangler = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  assert.match(wrangler, /^DATA_PLANE_APEX_GROUP_READS\s*=\s*"false"$/m);
});
