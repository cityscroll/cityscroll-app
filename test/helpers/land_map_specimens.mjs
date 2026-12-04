// Demonstrative Land projects, chosen by rule from the committed artifacts.
//
// The Default Land snapshot rotates with each refresh, so a literal project id
// in a test becomes a failure the day that project leaves the window. A rule
// names the shape a test needs, picks the first project of that shape in
// project-id order, and the test asserts the property on whichever project it
// finds. When a shape has no member in the committed snapshot the selector
// returns null and the caller states what it covers instead.
import { readFileSync } from "node:fs";

const read = (rel) => JSON.parse(readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8"));

export function landMapSpecimens({
  landDefault = read("site/data/land_default_ulurp.json"),
  mapPoints = read("site/data/land_project_map_points.json"),
} = {}) {
  const ids = landDefault.projects.map((project) => project.project_id).sort();
  const withMethod = (method) => ids.find((id) => mapPoints.points?.[id]?.method === method) ?? null;
  const unmapped = ids.filter((id) => Object.hasOwn(mapPoints.unmapped || {}, id));
  return Object.freeze({
    // A project placed from one parcel centroid.
    single_bbl: withMethod("single_bbl_centroid"),
    // A project placed from several parcel centroids by an anchor.
    multi_bbl: withMethod("multi_bbl_anchor"),
    // A project that stays off the map, whatever the reason.
    unmapped: unmapped[0] ?? null,
    // A project that stays off the map because it retains no BBL at all; null
    // while no project in the snapshot has that shape.
    no_retained_bbl: unmapped.find((id) => mapPoints.unmapped[id]?.reason === "no_retained_bbl") ?? null,
    unmapped_reason: (id) => mapPoints.unmapped?.[id]?.reason ?? null,
  });
}

// Tests that name a specimen by role. `no_retained_bbl` here means "an
// unmapped project": the rule above picks a real one, and a test that cares
// about the exact reason reads it from the artifact with `unmapped_reason`.
const specimens = landMapSpecimens();
export const LAND_PROJECT_MAP_POINT_SPECIMENS = Object.freeze({
  single_bbl: specimens.single_bbl,
  multi_bbl: specimens.multi_bbl,
  no_retained_bbl: specimens.unmapped,
});
export const landUnmappedReason = specimens.unmapped_reason;
export const landNoRetainedBblSpecimen = specimens.no_retained_bbl;
