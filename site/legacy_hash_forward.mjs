import { migrateLegacyUrl } from "./route_migration.mjs";
import { matchSpaHashRoute } from "./spa_hash_routes.mjs";
import { legacyLandProjectHashId } from "./land_project_route.mjs";

function isRootIngressPath(pathname) {
  const normalized = String(pathname || "").replace(/\/+$/, "") || "/";
  return normalized === "/" || normalized === "/index.html";
}

// Place-context sync needs the destination document's i18n globals. On the
// Near You apex the hash forward replaces the document first; importing here
// would race a shell that does not ship i18n.js.
if (
  (globalThis.location?.search || globalThis.location?.hash?.includes("?"))
  && !isRootIngressPath(globalThis.location?.pathname)
) {
  import("/wincitywork/assets/application-runtime/chunks/place-context-DHJL3W7F.mjs");
}
if (globalThis.location?.hash || globalThis.location?.pathname?.startsWith("/browse/")) import("/wincitywork/assets/application-runtime/chunks/traversal-V4QW6545.mjs");

export function legacyForwardTarget(value) {
  const mapped = migrateLegacyUrl(value);
  return mapped.migrated ? mapped.target : null;
}

// Documents where a retired `#land/<id>` fragment can still arrive: the root
// ingress and the Land list, which once opened records in place.
const LAND_PROJECT_FORWARD_PATHS = new Set(["/", "/index.html", "/browse/zoning"]);

/** Query marker the project route reads to tell a forwarded retired address apart. */
export const LAND_PROJECT_FORWARD_PARAM = "via";
export const LAND_PROJECT_FORWARD_VALUE = "land-hash";

/**
 * Plan for a retired land-use project fragment. The browser replaces the
 * address at once with the project record page; that route serves the record
 * and drops the marker, and only for an id it cannot serve does it send the
 * reader to the retained application (see `handleLandProject` in pages_edge).
 */
export function landProjectForward(locationObject = globalThis.location) {
  if (!locationObject?.hash) return null;
  const pathname = String(locationObject.pathname || "").replace(/\/+$/, "") || "/";
  if (!LAND_PROJECT_FORWARD_PATHS.has(pathname)) return null;
  const search = String(locationObject.search || "");
  // The Land map keeps its selected project in the fragment.
  if (new URLSearchParams(search).get("view") === "map") return null;
  const id = legacyLandProjectHashId(locationObject.hash);
  if (!id) return null;
  const record = legacyForwardTarget(`https://cityscroll.org/${search}${locationObject.hash}`);
  if (!record) return null;
  const url = new URL(record, "https://cityscroll.org");
  url.searchParams.set(LAND_PROJECT_FORWARD_PARAM, LAND_PROJECT_FORWARD_VALUE);
  return { id, record, target: `${url.pathname}${url.search}` };
}

export function forwardLegacyFragment(locationObject = globalThis.location) {
  if (!locationObject?.hash) return false;
  const landProject = landProjectForward(locationObject);
  if (landProject) {
    locationObject.replace(landProject.target);
    return true;
  }
  // Legacy fragments are translated once at the root ingress. Canonical
  // documents own their own fragments and never re-enter the compatibility
  // runtime.
  const pathname = String(locationObject.pathname || "").replace(/\/+$/, "") || "/";
  if (pathname !== "/" && pathname !== "/index.html") return false;
  const target = legacyForwardTarget(locationObject.href);
  const current = `${locationObject.pathname}${locationObject.search}${locationObject.hash}`;
  if (target && target !== current) {
    locationObject.replace(target);
    return true;
  }
  // The Near You document is now served at `/`, but retained item and workspace
  // hashes still belong to the topic SPA. Send only registered hashes to its
  // dedicated directory document; an unknown fragment remains on Near You.
  // Pages canonicalizes /index.html to /, so that URL would re-enter this
  // branch indefinitely instead of reaching the topic application.
  if (globalThis.CROL_DISABLE_ROOT_HASH_BOOT || !matchSpaHashRoute(locationObject.hash)) return false;
  const spaTarget = `/app/${locationObject.search || ""}${locationObject.hash}`;
  if (spaTarget === current) return false;
  locationObject.replace(spaTarget);
  return true;
}

if (typeof window !== "undefined") {
  forwardLegacyFragment(window.location);
  window.addEventListener("hashchange", () => forwardLegacyFragment(window.location));
}
