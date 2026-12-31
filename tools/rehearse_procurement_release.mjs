#!/usr/bin/env node
/**
 * Off-production rehearsal of the procurement release group.
 *
 * Stages a cohort from a checkout's materialized procurement files into a local
 * content-addressed store on a non-production channel, promotes it, and reads
 * it back through the three things that must agree: the Worker's group route
 * (every registered file, digest and length against the descriptor), the Pages
 * procurement document, and the contracts API. It then stages and promotes a
 * second, distinguishable cohort, rolls the whole group back, and rolls forward
 * again, asserting after every step that the route head, the Pages document
 * and the contracts API name the same group id and that no committed copy and
 * no publisher was consulted.
 *
 * It never touches a remote bucket and refuses the production channel.
 *
 *   node tools/rehearse_procurement_release.mjs --source-root . --scratch-dir <dir> \
 *     [--channel staging] [--anchor-id <procurement id>] [--receipt-out <file>]
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants as fsConstants, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import edgeWorker from "../site/pages_edge.mjs";
import { handleContractsAnalysis } from "../worker/src/contracts.mjs";
import { handleDataPlaneRequest } from "../worker/src/lib/data_plane_origin.mjs";
import { createCloudflareR2ApiStore, createLocalObjectStore } from "./publish_data_release.mjs";
import { localStoreBucket } from "./hydrate_procurement_release.mjs";
import { withCheckoutServedFiles } from "./lib/checkout_served_files.mjs";
import {
  promoteReleaseGroup,
  rollbackReleaseGroup,
  stageReleaseGroup,
} from "./lib/data_release_group.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY_PATH = "ops/first-class-refresh/r2-data-plane-datasets.json";
const ORIGIN = "https://api.cityscroll.org";
const GROUP_HEADER = "x-procurement-data-group";
const MANIFEST_DOC = "site/data/shared_procurement_read_model.json";
const LINKS_DOC = "site/data/money_award_links.json";
const SHARD_DIR = "site/data/shared_procurement_read_model";

/**
 * The Worker's bucket interface (`get`, `list`) over a store's byte reads, so the
 * group route can be exercised against a remote bucket without a Worker. `list`
 * only serves the promotion-receipt lookup for a group that is neither active
 * nor the head's predecessor, which the rehearsal never asks for.
 */
function storeBucket(store) {
  return {
    async get(key) {
      const bytes = await store.getBytes(key);
      if (!bytes) return null;
      return {
        body: bytes,
        async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
        async json() { return JSON.parse(bytes.toString("utf8")); },
      };
    },
    async list() { return { objects: [] }; },
  };
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function assertCondition(condition, message) {
  if (!condition) throw new Error(`rehearsal check failed: ${message}`);
}

function gitHead(cwd) {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" });
  const sha = result.status === 0 ? result.stdout.trim() : "";
  return /^[a-f0-9]{40}$/.test(sha) ? sha : "0".repeat(40);
}

/** A second cohort for the same app commit: the first cohort's bytes, produced one run later. */
function materializeSecondRun({ sourceRoot, runRoot, vintage }) {
  rmSync(runRoot, { recursive: true, force: true });
  mkdirSync(path.join(runRoot, "site/data"), { recursive: true });
  cpSync(path.join(sourceRoot, SHARD_DIR), path.join(runRoot, SHARD_DIR), { recursive: true, mode: fsConstants.COPYFILE_FICLONE });
  const manifest = JSON.parse(readFileSync(path.join(sourceRoot, MANIFEST_DOC), "utf8"));
  const links = JSON.parse(readFileSync(path.join(sourceRoot, LINKS_DOC), "utf8"));
  writeFileSync(path.join(runRoot, MANIFEST_DOC), `${JSON.stringify({ ...manifest, generated_at: vintage })}\n`);
  writeFileSync(path.join(runRoot, LINKS_DOC), `${JSON.stringify({ ...links, generated_at: vintage })}\n`);
  cpSync(path.join(sourceRoot, "site/data/source_contracts.json"), path.join(runRoot, "site/data/source_contracts.json"));
}

const PROJECTION_DOC = "data/analytics_registered_contracts.json";
const PROJECTION_PARTS = "data/analytics_registered_contracts";

/**
 * The contracts API's analytical projection is a published file, so the store must answer for it: the rehearsal
 * channel names the checkout's copy of the document and of every part beside it.
 */
function projectionPaths(sourceRoot) {
  const parts = path.join(sourceRoot, "site", PROJECTION_PARTS);
  const names = existsSync(parts) ? readdirSync(parts, { recursive: true }) : [];
  const paths = [[PROJECTION_DOC, "contracts-registered"]];
  for (const name of names) {
    if (String(name).endsWith(".json")) paths.push([`${PROJECTION_PARTS}/${String(name).split(path.sep).join("/")}`, "contracts-registered"]);
  }
  return paths;
}

/** Refuse every outbound read, and keep its address: the contracts API reads the store and nothing else. */
function refusingFetch(seen) {
  return async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    seen.push(`${url.origin}${url.pathname}`);
    throw new Error(`rehearsal refuses to reach ${url.origin}${url.pathname}`);
  };
}

async function readBack({ label, bucket, channel, expectedGroupId, anchorId, anchorHeading, fetchStub, assetsServed, fetchSeen }) {
  const env = {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_GROUP_READS: "true",
    DATA_PLANE_CHANNEL: channel,
    DATA_PLANE: bucket,
  };
  const route = (requestPath) => handleDataPlaneRequest(new Request(`${ORIGIN}${requestPath}`), env);

  // 1. The Worker route: head, descriptor, then every registered file by GET.
  const headResponse = await route("/data/releases/procurement/head.json");
  assertCondition(headResponse.status === 200, `${label}: head answered ${headResponse.status}`);
  const head = await headResponse.json();
  assertCondition(head.group_id === expectedGroupId, `${label}: head names ${head.group_id}, expected ${expectedGroupId}`);
  const descriptorResponse = await route(head.descriptor_path);
  assertCondition(descriptorResponse.status === 200, `${label}: descriptor answered ${descriptorResponse.status}`);
  const descriptor = await descriptorResponse.json();
  assertCondition(descriptor.group_id === expectedGroupId, `${label}: descriptor names another group`);
  let filesChecked = 0;
  let bytesChecked = 0;
  for (const member of descriptor.members) {
    for (const file of member.files) {
      const response = await route(`/data/releases/procurement/${expectedGroupId}/${file.path}`);
      assertCondition(response.status === 200, `${label}: ${file.path} answered ${response.status}`);
      assertCondition(response.headers.get("x-cityscroll-data-group") === expectedGroupId, `${label}: ${file.path} names another group`);
      const body = Buffer.from(await response.arrayBuffer());
      assertCondition(body.byteLength === file.bytes, `${label}: ${file.path} length differs from the descriptor`);
      assertCondition(sha256(body) === file.sha256, `${label}: ${file.path} digest differs from the descriptor`);
      filesChecked += 1;
      bytesChecked += body.byteLength;
    }
  }

  // 2. The Pages procurement document, reading the group over the same route.
  const assetsBefore = assetsServed.length;
  const pagesEnv = {
    PROCUREMENT_GROUP_READS: "true",
    PROCUREMENT_GROUP_TRANSPORT: (requestPath) => route(requestPath),
    ASSETS: { async fetch(request) { assetsServed.push(new URL(request.url).pathname); return new Response("missing", { status: 404 }); } },
  };
  const page = await edgeWorker.fetch(new Request(`https://cityscroll.org/procurements/${encodeURIComponent(anchorId)}/`), pagesEnv);
  const pageText = await page.text();
  assertCondition(page.status === 200, `${label}: the procurement page answered ${page.status}`);
  assertCondition(page.headers.get(GROUP_HEADER) === expectedGroupId, `${label}: the Pages document names ${page.headers.get(GROUP_HEADER)}`);
  assertCondition(!anchorHeading || pageText.includes(anchorHeading), `${label}: the procurement page lacks "${anchorHeading}"`);
  assertCondition(assetsServed.length === assetsBefore, `${label}: the Pages route consulted a committed copy`);

  // 3. The contracts API, reading the manifest from the group in process.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchStub;
  let api;
  try {
    api = await handleContractsAnalysis(
      new Request(`${ORIGIN}/contracts/analysis?group_by=agency&limit=5`),
      { ...env, PROCUREMENT_GROUP_READS: "true" },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assertCondition(api.status === 200, `${label}: the contracts API answered ${api.status}`);
  assertCondition(api.headers.get(GROUP_HEADER) === expectedGroupId, `${label}: the contracts API names ${api.headers.get(GROUP_HEADER)}`);
  assertCondition(!fetchSeen.some((entry) => /shared_procurement_read_model/.test(entry)), `${label}: the contracts API read the manifest outside the group`);

  return {
    label,
    group_id: expectedGroupId,
    previous_group_id: head.previous_group_id ?? null,
    route: { files_verified: filesChecked, bytes_verified: bytesChecked, derivation_hash: descriptor.derivation_hash },
    pages_document: { status: page.status, group: page.headers.get(GROUP_HEADER), body_sha256: sha256(pageText) },
    contracts_api: { status: api.status, group: api.headers.get(GROUP_HEADER) },
  };
}

export async function rehearseProcurementRelease({
  sourceRoot = ROOT,
  scratchDir,
  channel = "staging",
  anchorId = null,
  anchorHeading = null,
  producerCommit = gitHead(sourceRoot),
  now = () => new Date(),
  store: remoteStore = null,
  verifyBytes = true,
} = {}) {
  if (!scratchDir) throw new Error("scratchDir is required");
  if (channel === "production") throw new Error("the rehearsal never runs on the production channel");
  const source = path.resolve(sourceRoot);
  const scratch = path.resolve(scratchDir);
  if (scratch === source || scratch.startsWith(`${source}${path.sep}`)) {
    throw new Error("scratchDir must be outside the checkout");
  }
  const registry = JSON.parse(readFileSync(path.join(source, REGISTRY_PATH), "utf8"));
  const manifest = JSON.parse(readFileSync(path.join(source, MANIFEST_DOC), "utf8"));
  const index = manifest.procurement_shard_by_id || {};
  const anchor = anchorId || Object.keys(index)[0];
  assertCondition(anchor && index[anchor], `anchor ${anchor} is not in the manifest's shard index`);

  const lockDir = path.join(scratch, "locks");
  const store = remoteStore || createLocalObjectStore(path.join(scratch, "store"));
  const bucket = remoteStore ? storeBucket(remoteStore) : localStoreBucket(path.join(scratch, "store"));
  // A remote rehearsal must prove it never moved the production pointer.
  const productionPointerSha = async () => {
    const bytes = remoteStore ? await store.getBytes("channels/production.json") : null;
    return bytes ? sha256(bytes) : null;
  };
  const productionBefore = await productionPointerSha();
  const fetchSeen = [];
  const assetsServed = [];
  const fetchStub = refusingFetch(fetchSeen);
  const writer = "procurement-rehearsal";
  const common = { bucket: withCheckoutServedFiles(bucket, channel, source, projectionPaths(source)), channel, anchorId: anchor, anchorHeading, fetchStub, assetsServed, fetchSeen };
  const promote = (groupId) => promoteReleaseGroup({
    store, groupName: "procurement", groupId, channel, lockDir, now, appCommit: producerCommit, writer, verifyBytes,
  });
  const steps = [];

  // Cohort A: the checkout's materialized procurement files.
  const stagedA = await stageReleaseGroup({ store, rootDir: source, registry, groupName: "procurement", producerCommit, now });
  const promotedA = await promote(stagedA.group_id);
  steps.push({ step: "stage_and_promote_a", staged: stagedA, promoted: promotedA });
  steps.push({ step: "readback_a", ...await readBack({ label: "a", expectedGroupId: stagedA.group_id, ...common }) });

  // Cohort B: a later run of the same dataset pair, same app commit.
  const vintageB = now().toISOString();
  const runB = path.join(scratch, "run-b");
  materializeSecondRun({ sourceRoot: source, runRoot: runB, vintage: vintageB });
  const stagedB = await stageReleaseGroup({ store, rootDir: runB, registry, groupName: "procurement", producerCommit, now });
  assertCondition(stagedB.group_id !== stagedA.group_id, "the second cohort is not distinguishable from the first");
  const promotedB = await promote(stagedB.group_id);
  steps.push({ step: "stage_and_promote_b", staged: stagedB, promoted: promotedB });
  steps.push({ step: "readback_b", ...await readBack({ label: "b", expectedGroupId: stagedB.group_id, ...common }) });

  // Whole-group rollback to A, then roll forward to B, with the app unchanged.
  const rolledBack = await rollbackReleaseGroup({ store, groupName: "procurement", channel, lockDir, now, writer });
  steps.push({ step: "rollback_to_a", receipt: rolledBack });
  steps.push({ step: "readback_after_rollback", ...await readBack({ label: "rollback", expectedGroupId: stagedA.group_id, ...common }) });
  const rolledForward = await promote(stagedB.group_id);
  steps.push({ step: "roll_forward_to_b", receipt: rolledForward });
  steps.push({ step: "readback_after_roll_forward", ...await readBack({ label: "roll-forward", expectedGroupId: stagedB.group_id, ...common }) });

  const productionAfter = await productionPointerSha();
  assertCondition(productionBefore === productionAfter, "the production channel pointer changed during the rehearsal");
  assertCondition(assetsServed.length === 0, "a committed copy was consulted while a group answered");
  assertCondition(fetchSeen.length === 0, `unexpected network reads: ${fetchSeen.join(", ")}`);

  return {
    schema: "cityscroll.procurement_release_rehearsal.v1",
    ok: true,
    channel,
    store_kind: store.kind,
    store_identity: store.kind === "r2-api" ? `r2:<account>:${store.bucketName}` : null,
    production_pointer_sha256: productionBefore,
    production_pointer_unchanged: remoteStore ? true : null,
    app_commit: producerCommit,
    anchor_procurement_id: anchor,
    group_a: stagedA.group_id,
    group_b: stagedB.group_id,
    vintage_b: vintageB,
    committed_copy_reads: assetsServed.length,
    non_projection_network_reads: fetchSeen.length,
    steps,
  };
}

function parseCli(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--source-root") opts.sourceRoot = argv[++i];
    else if (arg === "--scratch-dir") opts.scratchDir = argv[++i];
    else if (arg === "--channel") opts.channel = argv[++i];
    else if (arg === "--anchor-id") opts.anchorId = argv[++i];
    else if (arg === "--anchor-heading") opts.anchorHeading = argv[++i];
    else if (arg === "--receipt-out") opts.receiptOut = argv[++i];
    else if (arg === "--r2-api-bucket") opts.r2ApiBucket = argv[++i];
    else if (arg === "--token-file") opts.tokenFile = argv[++i];
    else if (arg === "--account-id") opts.accountId = argv[++i];
    else if (arg === "--skip-verify-bytes") opts.verifyBytes = false;
    else throw new Error(`unknown argument ${arg}`);
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { receiptOut, r2ApiBucket, tokenFile, accountId, ...opts } = parseCli(process.argv.slice(2));
  if (r2ApiBucket) {
    // Credentials stay in process: the token is read from its file and the
    // account id from the argument or CLOUDFLARE_ACCOUNT_ID; neither is printed.
    const apiToken = tokenFile ? readFileSync(tokenFile, "utf8").trim() : (process.env.CLOUDFLARE_API_TOKEN || "").trim();
    opts.store = createCloudflareR2ApiStore({
      accountId: accountId || process.env.CLOUDFLARE_ACCOUNT_ID, bucketName: r2ApiBucket, apiToken,
    });
  }
  rehearseProcurementRelease(opts).then((receipt) => {
    const text = `${JSON.stringify(receipt, null, 2)}\n`;
    if (receiptOut) writeFileSync(receiptOut, text);
    process.stdout.write(`${JSON.stringify({ ok: receipt.ok, channel: receipt.channel, group_a: receipt.group_a, group_b: receipt.group_b, steps: receipt.steps.map((s) => s.step) }, null, 2)}\n`);
  }).catch((error) => {
    console.error(error?.stack || error);
    process.exitCode = 1;
  });
}
