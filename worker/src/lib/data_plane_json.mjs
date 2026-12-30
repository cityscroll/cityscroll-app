// In-process read of a dataset that now lives in the R2 data store.
// A Worker must not fetch https://cityscroll.org/data/... for these files:
// Cloudflare does not send a same-zone subrequest back through the Worker,
// so the public address answers from Pages as HTML and response.json() throws.

function pathnameOf(publicUrl) {
  try {
    return new URL(publicUrl).pathname;
  } catch {
    return String(publicUrl || "");
  }
}

/**
 * Read one JSON dataset through handleDataPlaneRequest.
 * A 304 returns { status: 304, payload: null } and does not parse a body.
 * Any other non-JSON or unsuccessful response throws a clear error, whose
 * `status` is the status the data store answered with, or null without one.
 * With `keepBytes`, the answer also carries `bytes`, the exact bytes parsed.
 */
export async function readDataPlaneJson(env, publicUrl, { ifNoneMatch, keepBytes = false } = {}) {
  const { handleDataPlaneRequest } = await import("./data_plane_origin.mjs");
  const path = pathnameOf(publicUrl);
  const headers = new Headers({ Accept: "application/json" });
  if (ifNoneMatch) headers.set("If-None-Match", ifNoneMatch);
  const response = await handleDataPlaneRequest(new Request(publicUrl, { headers }), env);
  if (response?.status === 304) {
    return { status: 304, payload: null, etag: response.headers.get("etag"), response };
  }
  if (!response?.ok) {
    throw Object.assign(new Error(`data store read unavailable (${response?.status || "no data plane"}) for ${path}`), { status: response?.status ?? null });
  }
  const type = response.headers.get("content-type") || "";
  if (/\btext\/html\b/i.test(type) || (type && !/json/i.test(type))) {
    throw new Error(`data store read expected JSON for ${path}, got ${type || "an empty content type"}`);
  }
  try {
    if (keepBytes) {
      const bytes = await response.arrayBuffer();
      const payload = JSON.parse(new TextDecoder().decode(bytes));
      return { status: response.status, payload, etag: response.headers.get("etag"), response, bytes };
    }
    const payload = await response.json();
    return { status: response.status, payload, etag: response.headers.get("etag"), response };
  } catch (error) {
    throw new Error(`data store read expected JSON for ${path}: ${error?.message || error}`);
  }
}
