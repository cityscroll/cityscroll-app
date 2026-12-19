// Offline address-to-district resolver for the open-notice work-site reader.
//
// Chains the engine's committed snapshots; nothing here touches the network:
//   address text  -> parseAddressQuery / addressShardKey / resolveAddressFromShard
//                    (NYC DCP Property Address Directory snapshot, site/data/address-index)
//   BBL           -> lookupParcelPoint (MapPLUTO tax-lot point, site/data/parcel-geography)
//   point         -> resolveContractPlaceAssertion's point containment against the community-district
//                    boundary layer (full-fidelity polygons, data/geography/layers)
// Build and acquisition path only, never a resident read.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  addressShardKey,
  parseAddressQuery,
  resolveAddressFromShard,
} from "../../site/precomputed_address_geocoder.mjs";
import { lookupParcelPoint, parcelShardKey } from "../../site/parcel_geography.mjs";
import { loadCivicGeographyLayer } from "../../site/civic_geography.mjs";
import { GEOGRAPHY_NAVIGATION_LAYER_TYPES } from "../../site/geography_navigation_capability.mjs";
import { OPEN_NOTICE_WORK_SITE_SOURCE } from "../../site/open_notice_work_site.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export const ADDRESS_INDEX_DIR = "site/data/address-index";
export const PARCEL_GEOGRAPHY_DIR = "site/data/parcel-geography";
export const OFFLINE_ADDRESS_INDEX_DIR = "test/fixtures/geography/address-index";
export const OFFLINE_PARCEL_GEOGRAPHY_DIR = "test/fixtures/geography/parcel-geography";

function readJson(relative, root) {
  return JSON.parse(readFileSync(path.join(root, relative), "utf8"));
}

/**
 * Resolve the committed PAD and MapPLUTO snapshot directories. A hydrated live
 * directory wins; otherwise the compact committed offline snapshot is used.
 * Neither silently substitutes an empty resolver: both directories are returned
 * as requested and the manifest read fails with the stable local-input reason.
 */
export function resolveOfflineGeographyDirs({
  root = ROOT,
  addressDir = ADDRESS_INDEX_DIR,
  parcelDir = PARCEL_GEOGRAPHY_DIR,
  useFixtureFallback = true,
} = {}) {
  const resolvedAddressDir = useFixtureFallback
    && !existsSync(path.join(root, addressDir, "manifest.json"))
    && existsSync(path.join(root, OFFLINE_ADDRESS_INDEX_DIR, "manifest.json"))
    ? OFFLINE_ADDRESS_INDEX_DIR
    : addressDir;
  const resolvedParcelDir = useFixtureFallback
    && !existsSync(path.join(root, parcelDir, "manifest.json"))
    && existsSync(path.join(root, OFFLINE_PARCEL_GEOGRAPHY_DIR, "manifest.json"))
    ? OFFLINE_PARCEL_GEOGRAPHY_DIR
    : parcelDir;
  return { addressDir: resolvedAddressDir, parcelDir: resolvedParcelDir };
}

function readRequiredManifest(dir, reason, root) {
  const filePath = path.join(root, dir, "manifest.json");
  if (!existsSync(filePath)) {
    const error = new Error(reason);
    error.code = "ENOENT";
    error.path = filePath;
    error.reason = reason;
    throw error;
  }
  return JSON.parse(readFileSync(filePath, "utf8"));
}

/** Load the navigation boundary layers at full fidelity from the committed registry. */
export function loadFullBoundaryLayers({ root = ROOT } = {}) {
  const registry = readJson("site/data/geography/layer_registry.json", root);
  return GEOGRAPHY_NAVIGATION_LAYER_TYPES.map((type) => {
    const row = registry.layers.find((entry) => entry.type === type);
    if (!row) throw new Error(`boundary layer ${type} is not in the registry`);
    return loadCivicGeographyLayer(readJson(row.artifacts.full.path, root));
  });
}

// Committed artifacts are public. Node's ENOENT text includes the runner's
// absolute path, which the home-path gate rejects, so a missing local snapshot
// becomes a stable reason instead of that text.
export function sanitizePublicFailure(error) {
  const located = `${error?.path || ""}\n${error?.message || error || ""}`;
  const missingFile = error?.code === "ENOENT" || error?.code === "EACCES" || located.includes("ENOENT");
  if (missingFile || /\/(?:Users|home)\//.test(located)) {
    if (located.includes("address-index")) return "address_index_unavailable";
    if (located.includes("parcel-geography")) return "parcel_geography_unavailable";
    return "local_input_unavailable";
  }
  return String(error?.message || error || "unavailable").replace(/\s+/g, " ").slice(0, 180);
}

/**
 * Synchronous committed-snapshot geocoder with the contract the work-site reader injects:
 * `{ status: "matched", bbl, zip, borough, lon, lat, ... }`, `{ status: "ambiguous" }` or
 * `{ status: "unknown", reason }`. Never invents a point: a BBL without a published tax-lot
 * point is unknown, not a borough centre.
 */
export function createCommittedAddressGeocoder({
  root = ROOT,
  addressDir = ADDRESS_INDEX_DIR,
  parcelDir = PARCEL_GEOGRAPHY_DIR,
  useFixtureFallback = true,
} = {}) {
  const resolved = resolveOfflineGeographyDirs({
    root,
    addressDir,
    parcelDir,
    useFixtureFallback,
  });
  const effectiveAddressDir = resolved.addressDir;
  const effectiveParcelDir = resolved.parcelDir;
  const manifest = readRequiredManifest(effectiveAddressDir, "address_index_unavailable", root);
  const parcelManifest = readRequiredManifest(effectiveParcelDir, "parcel_geography_unavailable", root);
  const addressShards = new Map();
  const parcelShards = new Map();

  function addressShard(key) {
    if (!addressShards.has(key)) {
      const descriptor = manifest.shards?.[key];
      try {
        addressShards.set(key, descriptor?.file
          ? readJson(path.join(effectiveAddressDir, descriptor.file), root)
          : null);
      } catch {
        addressShards.set(key, null);
      }
    }
    return addressShards.get(key);
  }

  function parcelShard(key) {
    if (!parcelShards.has(key)) {
      try {
        parcelShards.set(key, readJson(path.join(effectiveParcelDir, `${key}.json`), root));
      } catch {
        parcelShards.set(key, null);
      }
    }
    return parcelShards.get(key);
  }

  function geocode(addressText) {
    const query = parseAddressQuery(addressText);
    if (query.status === "not_full_address") return { status: "unknown", reason: "not_full_address" };
    const shard = addressShard(addressShardKey(query.street, manifest.shard_count));
    const hit = resolveAddressFromShard(query, shard, manifest);
    if (hit.status !== "matched") {
      if (hit.reason === "ambiguous") {
        return { status: "ambiguous", reason: "ambiguous_address", candidate_count: hit.candidate_count ?? null };
      }
      return { status: "unknown", reason: hit.reason || "not_covered" };
    }
    const point = lookupParcelPoint(parcelShard(parcelShardKey(hit.bbl)), hit.bbl);
    if (!point) return { status: "unknown", reason: "parcel_point_unavailable", bbl: hit.bbl };
    return {
      status: "matched",
      bbl: hit.bbl,
      zip: hit.zip,
      borough: hit.borough,
      lon: point.lon,
      lat: point.lat,
      method: hit.method,
      source_version: hit.source_version,
      data_as_of: hit.data_as_of,
    };
  }

  geocode.sources = Object.freeze({
    address: {
      name: manifest.source?.name || "NYC Department of City Planning Property Address Directory",
      dataset_id: manifest.source?.dataset_id || null,
      version: manifest.source?.version || null,
      generated_at: manifest.generated_at || null,
    },
    parcel_point: {
      method: parcelManifest.point_method || null,
      coordinate_vintage: parcelManifest.coordinate_vintage || null,
      generated_at: parcelManifest.generated_at || null,
    },
  });
  return geocode;
}

/** The resolver record the artifact publishes, so a reader can see which snapshots answered. */
export function workSiteResolverSources({ geocode, layerData }) {
  const layer = (layerData || []).find((entry) => entry?.type === "community_district") || null;
  return {
    source: OPEN_NOTICE_WORK_SITE_SOURCE,
    ...geocode.sources,
    boundary: {
      type: "community_district",
      vintage: layer?.vintage?.id || null,
      geometry_fidelity: "full",
    },
  };
}
