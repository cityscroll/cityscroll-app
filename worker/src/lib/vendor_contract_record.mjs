/**
 * One company's contract record with the City, read from the published vendor
 * contract record. A name's address, /data/vendor-contract-record/<slug>.json,
 * is answered from the one shard that holds it.
 */
import { sha256Hex } from "./vendor_payments.mjs";
import {
  VENDOR_CONTRACT_RECORD_SCHEMA,
  isWithheldVendorName,
  vendorContractKey,
  vendorContractSlug,
} from "../../../capabilities/vendor_contract_record.mjs";

const PREFIX = "data/vendor-contract-record/";
const DATASET = "vendor-contract-record";
const RECORD_PATH = /^data\/vendor-contract-record\/([a-z0-9]+(?:-[a-z0-9]+)*)\.json$/;

function expandContractRow(columns, row) {
  const pairs = [];
  for (let index = 0; index < columns.length; index += 1) pairs.push([columns[index], row[index]]);
  return Object.fromEntries(pairs);
}

function namedContracts(columns, rows) {
  const contracts = [];
  for (const row of rows || []) contracts.push(Array.isArray(row) ? expandContractRow(columns, row) : row);
  return contracts;
}

/** One vendor's record out of a shard, with contracts as named fields. */
export function vendorContractDocument(shard, key) {
  const { vendors, contract_columns: columns, ...header } = shard;
  const vendor = vendors && Object.hasOwn(vendors, key) ? vendors[key] : null;
  if (!vendor || vendor.name_withheld || isWithheldVendorName(vendor.name)) return null;
  return {
    ...header,
    schema: VENDOR_CONTRACT_RECORD_SCHEMA,
    ...vendor,
    contract_list: namedContracts(columns, vendor.contract_list),
  };
}

async function readMember(bucket, manifest, name) {
  const route = manifest?.routes?.[PREFIX + name];
  if (!route || route.dataset_id !== DATASET) return null;
  const blob = await bucket.get(route.object_key);
  if (!blob) throw new Error(`published vendor contract record is missing ${name}`);
  return { document: await blob.json(), route };
}

/** One vendor's record as `{ text, document, sha256, release }`, or null when none was published under that name. */
export async function readVendorContractRecord(bucket, manifest, name) {
  const key = vendorContractKey(name);
  if (!key || isWithheldVendorName(name)) return null;
  const member = await readMember(bucket, manifest, `shards/${(await sha256Hex(key)).slice(0, 2)}.json`);
  if (!member) return null;
  const document = vendorContractDocument(member.document, key);
  if (!document) return null;
  const text = `${JSON.stringify(document)}\n`;
  return { text, document, sha256: await sha256Hex(text), release: `${DATASET}@${member.route.release_id}` };
}

/** Answers a vendor address, or null when the path is not one or no release is published. */
export async function handleVendorContractRecordRequest(request, env, servedPath, manifest) {
  const slug = RECORD_PATH.exec(servedPath)?.[1];
  if (!slug || !manifest?.routes?.[`${PREFIX}index.json`]) return null;
  const record = await readVendorContractRecord(env.DATA_PLANE, manifest, slug);
  if (!record) {
    return Response.json(
      { error: "vendor_not_found", message: "No vendor contract record was published under this name." },
      { status: 404, headers: { "cache-control": "public, max-age=60", "access-control-allow-origin": "*" } },
    );
  }
  const etag = `"${record.sha256}"`;
  const headers = new Headers({
    "content-type": "application/json",
    etag,
    "cache-control": "public, max-age=60, stale-while-revalidate=300",
    "access-control-allow-origin": "*",
    "x-cityscroll-data-plane": "r2",
    "x-cityscroll-data-release": record.release,
  });
  if (request.headers.get("if-none-match")?.split(",").some((tag) => tag.trim() === etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === "HEAD" ? null : record.text, { status: 200, headers });
}
