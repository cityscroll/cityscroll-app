/**
 * Serve bounded comment-window pages from the data-plane bucket.
 * This module does not call the network and does not invent a seed page.
 * A failed active generation returns the previous vintage when one is stored.
 */
import { createHash } from "node:crypto";

export const MANIFEST_SCHEMA = "cityscroll.comment_window_manifest.v1";

export function activeManifestKey(channel = "production") {
  return `${channel}/comment-windows/active.json`;
}

export function priorManifestKey(channel = "production") {
  return `${channel}/comment-windows/prior.json`;
}

export function pageObjectKey(sha256) {
  return `objects/${sha256}`;
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readObjectText(bucket, key) {
  if (!bucket || typeof bucket.get !== "function") return null;
  const object = await bucket.get(key);
  if (!object) return null;
  if (typeof object.text === "function") return object.text();
  if (typeof object.json === "function") return JSON.stringify(await object.json());
  return null;
}

function manifestUsable(manifest) {
  if (!manifest || manifest.schema !== MANIFEST_SCHEMA) return "bad_manifest";
  if (!Array.isArray(manifest.pages) || manifest.pages.length !== manifest.page_count) return "partial_page_set";
  if (!manifest.pages.length) return "partial_page_set";
  return null;
}

async function readManifest(bucket, key) {
  const text = await readObjectText(bucket, key);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function readVerifiedPage(bucket, manifest, pageIndex) {
  const problem = manifestUsable(manifest);
  if (problem) return { ok: false, reason: problem };
  const listed = manifest.pages.find((page) => page.index === pageIndex) || manifest.pages[pageIndex];
  if (!listed || listed.index !== pageIndex) return { ok: false, reason: "page_not_in_manifest" };
  const text = await readObjectText(bucket, pageObjectKey(listed.sha256));
  if (text == null) return { ok: false, reason: "page_object_missing" };
  const digest = sha256Hex(Buffer.from(text));
  if (digest !== listed.sha256) return { ok: false, reason: "bad_page_hash" };
  let rows = null;
  try {
    rows = JSON.parse(text);
  } catch {
    return { ok: false, reason: "bad_page_json" };
  }
  if (!Array.isArray(rows) || rows.length !== listed.count) return { ok: false, reason: "partial_page_set" };
  return { ok: true, rows, sha256: listed.sha256 };
}

/**
 * Read one immutable page. `env.DATA_PLANE` is the only source.
 * On failure the prior manifest is tried. Nothing is substituted from a fixture.
 */
export async function readCommentWindowPage(env, { page = 0 } = {}) {
  const channel = env?.DATA_PLANE_CHANNEL || "production";
  if (!env?.DATA_PLANE) {
    return {
      ok: false,
      status: 503,
      reason: "data_plane_unbound",
      vintage: null,
      prior_vintage: null,
      served: "none",
      rows: null,
    };
  }
  const active = await readManifest(env.DATA_PLANE, activeManifestKey(channel));
  const prior = await readManifest(env.DATA_PLANE, priorManifestKey(channel));
  const priorVintage = prior?.vintage || null;
  const activePage = await readVerifiedPage(env.DATA_PLANE, active, page);
  if (activePage.ok) {
    return {
      ok: true,
      status: 200,
      reason: null,
      vintage: active.vintage,
      prior_vintage: priorVintage,
      served: "active",
      content_sha256: active.content_sha256,
      sha256: activePage.sha256,
      rows: activePage.rows,
    };
  }
  const priorPage = await readVerifiedPage(env.DATA_PLANE, prior, page);
  if (priorPage.ok) {
    return {
      ok: true,
      status: 200,
      reason: activePage.reason,
      vintage: prior.vintage,
      prior_vintage: priorVintage,
      served: "prior",
      content_sha256: prior.content_sha256,
      sha256: priorPage.sha256,
      rows: priorPage.rows,
    };
  }
  return {
    ok: false,
    status: 503,
    reason: activePage.reason || "unavailable",
    vintage: null,
    prior_vintage: priorVintage,
    served: "none",
    rows: null,
  };
}
