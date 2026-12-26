const attribution = new Set([
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
  "utm_id", "gclid", "fbclid",
]);

// Keep every application parameter, including order and duplicate values.
// Remove only attribution fields, before rendering as well as keying links.
export function publicDocumentUrl(request) {
  const url = new URL(request.url);
  const kept = url.search.slice(1).split("&").filter((pair) => {
    const equals = pair.indexOf("=");
    const name = equals === -1 ? pair : pair.slice(0, equals);
    return !attribution.has(name.toLowerCase());
  });
  url.search = kept.join("&");
  return url;
}

export function publicDocumentCache(request, url) {
  if (!["GET", "HEAD"].includes(request.method) || request.headers.has("Cookie")
      || request.headers.has("Authorization") || request.headers.has("Range")
      || !globalThis.caches?.default) return null;
  const key = new URL(url);
  if (/^\/(near-you|following)\/$/.test(key.pathname)) key.pathname = key.pathname.slice(0, -1);
  const cache = globalThis.caches.default;
  const req = new Request(key, { method: "GET" });
  return {
    async read() {
      const hit = await cache.match(req).catch(() => null);
      if (!hit || hit.status !== 200 || hit.headers.has("Set-Cookie")) return null;
      return request.method === "HEAD" ? new Response(null, { headers: hit.headers }) : hit;
    },
    async write(response, ctx) {
      if (request.method !== "GET" || response.status !== 200 || response.headers.has("Set-Cookie")
          || !/^public\b/i.test(response.headers.get("Cache-Control") || "")) return;
      const pending = cache.put(req, response.clone()).catch(() => {});
      if (typeof ctx.waitUntil === "function") ctx.waitUntil(pending);
      else await pending;
    },
  };
}
