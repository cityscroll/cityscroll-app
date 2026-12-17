/**
 * Served read path for fenced `production/heads/<group>.json` release heads.
 *
 * Keeps incumbent `channels/<channel>.json` routing untouched until a valid
 * Checkbook release head exists under `${channel}/heads/checkbook.json`, and
 * exposes bounded public readback routes under `/data/releases/public/` for
 * independent origin verification without changing the deployed Worker build.
 */

export const PRODUCTION_HEAD_SCHEMA = "cityscroll.release_group_head.v1";

const SHA256_RE = /^[a-f0-9]{64}$/;
const NO_STORE = {
  "cache-control": "no-store",
  "access-control-allow-origin": "*",
};

async function readR2Json(obj) {
  if (!obj) return null;
  try {
    if (typeof obj.arrayBuffer === "function") {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await obj.arrayBuffer());
      return JSON.parse(text);
    }
    if (typeof obj.text === "function") {
      return JSON.parse(await obj.text());
    }
    if (typeof obj.json === "function") {
      return await obj.json();
    }
    if (typeof obj.body === "string") {
      return JSON.parse(obj.body);
    }
    if (obj.body instanceof Uint8Array) {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(obj.body));
    }
  } catch {
    return null;
  }
  return null;
}

function isValidCheckbookHead(head, channel) {
  return Boolean(
    head &&
    typeof head === "object" &&
    !Array.isArray(head) &&
    head.schema === PRODUCTION_HEAD_SCHEMA &&
    head.namespace === channel &&
    head.group_name === "checkbook" &&
    typeof head.group_id === "string" &&
    head.group_id.length > 0 &&
    SHA256_RE.test(head.descriptor_sha256 || "") &&
    Number.isInteger(head.generation) &&
    head.generation >= 1 &&
    Number.isInteger(head.epoch) &&
    head.epoch >= 1 &&
    head.members &&
    typeof head.members === "object" &&
    typeof head.members["contracts-payments"] === "string",
  );
}

function ifNoneMatchMatches(request, etag) {
  const header = request.headers.get("if-none-match");
  return Boolean(header && header.split(",").map((tag) => tag.trim()).includes(etag));
}

function missingObjectResponse(details) {
  return Response.json(
    { error: "data_plane_object_missing", ...details },
    { status: 503, headers: NO_STORE },
  );
}

function notFoundResponse(error, extra = {}) {
  return Response.json({ error, ...extra }, { status: 404, headers: NO_STORE });
}

/**
 * Serve `data/analytics_payments.json` from `${channel}/heads/checkbook.json`
 * when a valid promoted head exists; otherwise return `null` so the caller
 * falls back cleanly to the channel manifest.
 */
export async function handleCheckbookProductionHeadDataRequest(request, env, servedPath) {
  if (servedPath !== "data/analytics_payments.json") return null;

  const channel = env.DATA_PLANE_CHANNEL || "production";
  const headObj = await env.DATA_PLANE.get(`${channel}/heads/checkbook.json`);
  if (!headObj) return null;

  const head = await readR2Json(headObj);
  if (!isValidCheckbookHead(head, channel)) return null;

  const releaseId = head.members["contracts-payments"];
  const descriptorObj = await env.DATA_PLANE.get(`${channel}/objects/${head.descriptor_sha256}`);
  const descriptor = await readR2Json(descriptorObj);
  const member = Array.isArray(descriptor?.members)
    ? descriptor.members.find((row) =>
      row?.dataset_id === "contracts-payments" &&
      row?.release_id === releaseId &&
      SHA256_RE.test(row?.manifest_sha256 || ""))
    : null;
  if (!descriptor || descriptor.group_name !== "checkbook" || descriptor.group_id !== head.group_id || !member) {
    return missingObjectResponse({ served_path: servedPath, group: "checkbook", generation: head.generation });
  }

  const manifestObj = await env.DATA_PLANE.get(`${channel}/objects/${member.manifest_sha256}`);
  const manifest = await readR2Json(manifestObj);
  const file = manifest?.file;
  if (
    !manifest ||
    manifest.dataset_id !== "contracts-payments" ||
    !SHA256_RE.test(file?.sha256 || "") ||
    !Number.isInteger(file?.bytes) ||
    file.bytes < 0
  ) {
    return missingObjectResponse({ served_path: servedPath, group: "checkbook", generation: head.generation });
  }

  const etag = `"${file.sha256}"`;
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    etag,
    "content-length": String(file.bytes),
    "cache-control": "public, max-age=60, stale-while-revalidate=300",
    "access-control-allow-origin": "*",
    "x-cityscroll-data-plane": "r2-group-head",
    "x-cityscroll-data-release": `contracts-payments@${member.release_id}`,
    "x-cityscroll-group-generation": String(head.generation),
    "x-cityscroll-group-epoch": String(head.epoch),
  });

  if (ifNoneMatchMatches(request, etag)) {
    return new Response(null, { status: 304, headers });
  }
  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }

  const blob = await env.DATA_PLANE.get(`${channel}/objects/${file.sha256}`);
  if (!blob) {
    return missingObjectResponse({ served_path: servedPath, group: "checkbook", generation: head.generation });
  }
  return new Response(blob.body, { status: 200, headers });
}

/**
 * Serve `/data/releases/public/checkbook/head.json` and referenced immutable
 * `/data/releases/public/checkbook/objects/<sha256>` blobs for independent
 * origin readback. Always returns a Response for matching paths so reads stay
 * inside the reserved release namespace and never fall through to Pages.
 */
export async function handlePublicGroupReleaseRead(request, env, servedPath) {
  if (!servedPath?.startsWith("data/releases/public/")) return null;

  const channel = env.DATA_PLANE_CHANNEL || "production";
  const headMatch = /^data\/releases\/public\/(checkbook)\/head\.json$/.exec(servedPath);
  if (headMatch) {
    const group = headMatch[1];
    const headObj = await env.DATA_PLANE.get(`${channel}/heads/${group}.json`);
    if (!headObj) return notFoundResponse("no_active_group", { group });
    const headers = new Headers({
      "content-type": "application/json; charset=utf-8",
      ...NO_STORE,
    });
    if (request.method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }
    return new Response(headObj.body, { status: 200, headers });
  }

  const objectPrefix = /^data\/releases\/public\/(checkbook)\/objects\/([^/]+)$/.exec(servedPath);
  if (!objectPrefix) return null;
  const [, group, sha256] = objectPrefix;
  if (!SHA256_RE.test(sha256)) {
    return new Response("Invalid object digest", { status: 400 });
  }

  const headObj = await env.DATA_PLANE.get(`${channel}/heads/${group}.json`);
  const head = await readR2Json(headObj);
  if (!head || head.group_name !== group) {
    return notFoundResponse("no_active_group", { group });
  }
  const referenced =
    sha256 === head.descriptor_sha256 ||
    (Array.isArray(head.objects) && head.objects.some((item) => item?.sha256 === sha256));
  if (!referenced) {
    return notFoundResponse("object_not_in_head", { group, sha256 });
  }

  const blob = await env.DATA_PLANE.get(`${channel}/objects/${sha256}`);
  if (!blob) {
    return missingObjectResponse({ group, sha256 });
  }
  const etag = `"${sha256}"`;
  const headers = new Headers({
    "content-type": "application/octet-stream",
    etag,
    "cache-control": "public, max-age=31536000, immutable",
    "access-control-allow-origin": "*",
  });
  if (ifNoneMatchMatches(request, etag)) {
    return new Response(null, { status: 304, headers });
  }
  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  return new Response(blob.body, { status: 200, headers });
}
