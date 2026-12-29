/**
 * What the City reported about one capital project, read from the published
 * histories.
 *
 * The release holds 256 files of whole project records. A project's own
 * address, /data/capital-project-history/<FMS id>.json, is answered from the
 * one file that holds it, so the bytes are the same for every reader of the
 * same release.
 */
import { sha256Hex } from "./vendor_payments.mjs";

const PREFIX = "data/capital-project-history/";
const DATASET = "capital-project-history";
const PROJECT_SCHEMA = "cityscroll.capital_project_history.v1";
const PROJECT_PATH = /^data\/capital-project-history\/([A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)\.json$/;

/** The producer's address for a budget number: upper case, anything but letters and digits as one hyphen. */
export function capitalProjectSlug(id) {
  return String(id ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "");
}

async function readMember(bucket, manifest, name) {
  const route = manifest?.routes?.[PREFIX + name];
  if (!route || route.dataset_id !== DATASET) return null;
  const blob = await bucket.get(route.object_key);
  if (!blob) throw new Error(`published capital project histories are missing ${name}`);
  return { document: await blob.json(), route };
}

/** One project's record as `{ text, document, sha256, release }`, or null when the City reported none under that number. */
export async function readCapitalProjectRecord(bucket, manifest, id) {
  const slug = capitalProjectSlug(id);
  if (!slug) return null;
  const member = await readMember(bucket, manifest, `shards/${(await sha256Hex(slug)).slice(0, 2)}.json`);
  if (!member) return null;
  const { projects, ...header } = member.document;
  if (!projects || !Object.hasOwn(projects, slug)) return null;
  const document = { ...header, schema: PROJECT_SCHEMA, ...projects[slug] };
  const text = `${JSON.stringify(document)}\n`;
  return { text, document, sha256: await sha256Hex(text), release: `${DATASET}@${member.route.release_id}` };
}

/** Answers a project address, or null when the path is not one or no release is published. */
export async function handleCapitalProjectRequest(request, env, servedPath, manifest) {
  const slug = PROJECT_PATH.exec(servedPath)?.[1];
  if (!slug || !manifest?.routes?.[`${PREFIX}index.json`]) return null;
  const record = await readCapitalProjectRecord(env.DATA_PLANE, manifest, slug);
  if (!record) {
    return Response.json(
      { error: "project_not_found", message: "The City's capital project reports have no project under this number." },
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
