import { handleDataPlaneRequest } from "./data_plane_origin.mjs";

// The data plane serves these files with `max-age=60`. A parsed copy is reused
// for that long without asking, then confirmed by its ETag (the content hash),
// so an unchanged file is never downloaded or parsed twice by one isolate.
const FRESH_MS = 60_000;

// binding -> path -> { etag, value, freshUntil }. Only finished values are kept:
// a pending read belongs to the request that started it, and another request
// waiting on it can hang.
const parsedFiles = new WeakMap();

async function fetchDataFile(env, path, headers) {
  try {
    const response = await handleDataPlaneRequest(new Request(`https://cityscroll.org${path}`, { headers }), env);
    if (response?.ok || response?.status === 304) return response;
  } catch {
    // Fall through to the static asset when the data plane is disabled or unavailable.
  }
  if (typeof env?.ASSETS?.fetch !== "function") return null;
  return env.ASSETS.fetch(new Request(`https://cityscroll-assets.invalid${path}`, { headers }));
}

/**
 * Read a served `/data/*.json` file, reusing this isolate's parsed copy while
 * its release is unchanged. Callers share the returned value and must not
 * modify it. Returns null when the file cannot be read.
 */
export async function readSearchDataJson(env, path) {
  const binding = env?.DATA_PLANE || env?.ASSETS;
  if (!binding) return null;
  let files = parsedFiles.get(binding);
  if (!files) parsedFiles.set(binding, files = new Map());
  const held = files.get(path);
  if (held && Date.now() < held.freshUntil) return held.value;
  try {
    const response = await fetchDataFile(env, path, held ? { "if-none-match": held.etag } : {});
    if (held && response?.status === 304) {
      files.set(path, { ...held, freshUntil: Date.now() + FRESH_MS });
      return held.value;
    }
    if (!response?.ok) return null;
    const value = await response.json();
    const etag = response.headers.get("etag");
    if (etag) files.set(path, { etag, value, freshUntil: Date.now() + FRESH_MS });
    return value;
  } catch {
    return null;
  }
}
