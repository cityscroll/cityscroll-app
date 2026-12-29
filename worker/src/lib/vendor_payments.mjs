/**
 * What the City paid one company, read from the published payment totals.
 *
 * The release holds 256 files of whole payee records. A payee's own address,
 * /data/vendor-payments/<slug>.json, is answered from the one file that holds
 * it, so one company is one small read and the bytes are the same for every
 * reader of the same release.
 */
const PREFIX = "data/vendor-payments/";
const DATASET = "vendor-payments";
const PAYEE_SCHEMA = "cityscroll.vendor_payments.v1";
const PAYEE_PATH = /^data\/vendor-payments\/([a-z0-9]+(?:-[a-z0-9]+)*)\.json$/;

/** The producer's payee key: upper case, "&" as AND, letters and digits only. */
export function vendorPaymentKey(name) {
  return String(name ?? "").toUpperCase().replaceAll("&", "AND").replace(/[^A-Z0-9]/g, "");
}

export function vendorPaymentSlug(name) {
  return String(name ?? "").toLowerCase().replaceAll("&", " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export function vendorPaymentPath(slug) {
  return `/${PREFIX}${slug}.json`;
}

export async function sha256Hex(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readMember(bucket, manifest, name) {
  const route = manifest?.routes?.[PREFIX + name];
  if (!route || route.dataset_id !== DATASET) return null;
  const blob = await bucket.get(route.object_key);
  if (!blob) throw new Error(`published payment totals are missing ${name}`);
  return { document: await blob.json(), route };
}

/** One payee's record as `{ text, document, sha256, release }`, or null when no payment was published under that name. */
export async function readVendorPaymentRecord(bucket, manifest, name) {
  const key = vendorPaymentKey(name);
  if (!key) return null;
  const member = await readMember(bucket, manifest, `shards/${(await sha256Hex(key)).slice(0, 2)}.json`);
  if (!member) return null;
  const { payees, ...header } = member.document;
  if (!payees || !Object.hasOwn(payees, key)) return null;
  const document = { ...header, schema: PAYEE_SCHEMA, ...payees[key] };
  const text = `${JSON.stringify(document)}\n`;
  return { text, document, sha256: await sha256Hex(text), release: `${DATASET}@${member.route.release_id}` };
}

/** Answers a payee address, or null when the path is not one or no release is published. */
export async function handleVendorPaymentRequest(request, env, servedPath, manifest) {
  const slug = PAYEE_PATH.exec(servedPath)?.[1];
  if (!slug || !manifest?.routes?.[`${PREFIX}index.json`]) return null;
  const record = await readVendorPaymentRecord(env.DATA_PLANE, manifest, slug);
  if (!record) {
    return Response.json(
      { error: "payee_not_found", message: "No City payment was published under this name in the fiscal years held." },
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
