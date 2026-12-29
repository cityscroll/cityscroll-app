/**
 * The State's yearly list of MTA contracts, read from the published release.
 *
 * The release holds 256 files of whole entries. An entry's own address,
 * /data/mta-yearly-contracts/<id>.json, is answered from the one file that
 * holds it, so the bytes are the same for every reader of the same release.
 */
import { MTA_CONTRACT_ENTRY_SCHEMA, mtaContractIndex, mtaEntryId } from "../../../capabilities/mta_contracts.mjs";
import { readPublished, sha256Hex } from "./vendor_payments.mjs";

const PREFIX = "data/mta-yearly-contracts/";
const DATASET = "mta-yearly-contracts";
const ENTRY_PATH = /^data\/mta-yearly-contracts\/([A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)\.json$/;

async function readEntry(bucket, manifest, id) {
  const name = `shards/${(await sha256Hex(id)).slice(0, 2)}.json`;
  const route = manifest?.routes?.[PREFIX + name];
  if (!route || route.dataset_id !== DATASET) return null;
  const blob = await bucket.get(route.object_key);
  if (!blob) throw new Error(`the published MTA contract list is missing ${name}`);
  const { entries, ...header } = await blob.json();
  if (!entries || !Object.hasOwn(entries, id)) return null;
  const text = `${JSON.stringify({ ...header, schema: MTA_CONTRACT_ENTRY_SCHEMA, ...entries[id] })}\n`;
  return { text, sha256: await sha256Hex(text), release: `${DATASET}@${route.release_id}` };
}

/** Answers an entry's address, or null when the path is not one or no release is published. */
export async function handleMtaContractRequest(request, env, servedPath, manifest) {
  const asked = ENTRY_PATH.exec(servedPath)?.[1];
  if (!asked || !manifest?.routes?.[`${PREFIX}index.json`]) return null;
  const record = await readEntry(env.DATA_PLANE, manifest, mtaEntryId(asked));
  if (!record) {
    return Response.json(
      { error: "mta_contract_not_found", message: "The State's list of MTA contracts has nothing under this number." },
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
  if (request.headers.get("if-none-match")?.split(",").some((tag) => tag.trim() === etag)) return new Response(null, { status: 304, headers });
  return new Response(request.method === "HEAD" ? null : record.text, { status: 200, headers });
}

/** One published entry by its id: `{ document, url, sha256 }` or null. */
export async function fetchMtaContractEntry(env, id) {
  const path = `/${PREFIX}${id}.json`;
  const response = await readPublished(env, path);
  if (!response) return null;
  const text = await response.text();
  return { document: JSON.parse(text), url: `https://api.cityscroll.org${path}`, sha256: await sha256Hex(text) };
}

let heldIndex = null;

/** The searchable list, held in the isolate and checked against the release on each call. */
export async function fetchMtaContractIndex(env) {
  const store = env?.DATA_PLANE;
  const known = heldIndex?.store === store ? heldIndex : null;
  const list = await readPublished(env, `/${PREFIX}list.json`, known ? { "if-none-match": known.etag } : {});
  if (!list) throw new Error("the published MTA contract list is missing");
  if (list.status === 304) return known.index;
  const companies = await readPublished(env, `/${PREFIX}companies.json`);
  if (!companies) throw new Error("the published MTA contract list has no companies");
  const index = mtaContractIndex(await list.json(), await companies.json());
  heldIndex = { store, etag: list.headers.get("etag"), index };
  return index;
}
