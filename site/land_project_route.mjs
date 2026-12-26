/** ZAP project ids the server-rendered project document accepts. */
export const LAND_PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{3,31}$/;

/**
 * Canonical land-use project record route (`/projects/<id>/`).
 *
 * Every land-use link a hub page emits goes here; the retired `#land/<id>`
 * hash forms forward to it (see `legacy_hash_forward.mjs`).
 */
export function landProjectPath(projectId) {
  const id = String(projectId ?? "").trim();
  return LAND_PROJECT_ID_PATTERN.test(id) ? `/projects/${encodeURIComponent(id)}/` : null;
}

export function landProjectUrl(projectId, origin = "https://cityscroll.org") {
  const path = landProjectPath(projectId);
  return path ? new URL(path, origin).toString() : null;
}

/** Project id carried by a retired `#land/<id>` fragment, or null. */
export function legacyLandProjectHashId(hash) {
  const raw = String(hash ?? "").replace(/^#/, "");
  const match = raw.match(/^land\/([^?&#]+)(?:\?.*)?$/);
  if (!match) return null;
  let id = "";
  try { id = decodeURIComponent(match[1]); } catch { return null; }
  return landProjectPath(id) ? id : null;
}

/** Project record href for an emitter; an unusable id opens the Land list instead. */
export function landProjectHref(projectId) {
  return landProjectPath(projectId) || "/browse/zoning/";
}
