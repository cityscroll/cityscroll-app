import { handleDataPlaneRequest } from "./data_plane_origin.mjs";

// The data plane serves these files with `max-age=60`. A parsed copy is reused
// for that long without asking, then confirmed by its ETag (the content hash),
// so an unchanged file is never downloaded or parsed twice by one isolate.
const FRESH_MS = 60_000;

// binding -> path -> { etag, value, freshUntil, readOrder }. Only finished values
// are kept: a pending read belongs to the request that started it, and another
// request waiting on it can hang.
const parsedFiles = new WeakMap();
let nextReadOrder = 0;

function storeParsedFile(files, path, readOrder, entry) {
  const current = files.get(path);
  if (current && current.readOrder > readOrder) return current.value;
  files.set(path, { ...entry, readOrder });
  return entry.value;
}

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
 * Read a served `/data/*.json` file. This isolate reuses a parsed copy for 60
 * seconds, then confirms it by ETag. A response with no ETag, and a failed
 * read, are not kept. Callers share the returned value and must not modify it.
 * Returns null when the file cannot be read.
 */
export async function readSearchDataJson(env, path) {
  const binding = env?.DATA_PLANE || env?.ASSETS;
  if (!binding) return null;
  let files = parsedFiles.get(binding);
  if (!files) parsedFiles.set(binding, files = new Map());
  const held = files.get(path);
  if (held && Date.now() < held.freshUntil) return held.value;
  const readOrder = ++nextReadOrder;
  try {
    const response = await fetchDataFile(env, path, held ? { "if-none-match": held.etag } : {});
    if (held && response?.status === 304) {
      return storeParsedFile(files, path, readOrder, { ...held, freshUntil: Date.now() + FRESH_MS });
    }
    if (!response?.ok) return null;
    const value = await response.json();
    const etag = response.headers.get("etag");
    if (etag) return storeParsedFile(files, path, readOrder, { etag, value, freshUntil: Date.now() + FRESH_MS });
    return value;
  } catch {
    return null;
  }
}
