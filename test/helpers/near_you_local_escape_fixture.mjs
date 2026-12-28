// Compact frozen district-activity fixture for the Near You local recovery tests.
//
// The fixture is a reduction of site/data/district_activity.json at a pinned
// repository revision. `reduceDistrictActivity` is the only way the committed
// fixture is produced, so a test can re-derive it from the pinned blob and prove
// the retained rows are exactly the published ones.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { readHistoricalBlobByOid } from "../../ops/unit_history/git_history.mjs";

export const LOCAL_ESCAPE_FIXTURE_PATH = fileURLToPath(
  new URL("../fixtures/near_you_local_escape/district_activity.reduced.json", import.meta.url),
);
export const LOCAL_ESCAPE_SOURCE = Object.freeze({
  path: "site/data/district_activity.json",
  revision: "d886b385d647f4534df985f5922749a9414fab26",
  blob: "5deaa202fe578e09b58380d43755419dbb85ec60",
});

/** Neighborhoods whose published state each test exercises. */
export const LOCAL_ESCAPE_KEYS = Object.freeze([
  "geography:nta2020:BK1503",
  "geography:nta2020:MN0102",
  "geography:nta2020:BX0101",
]);
/** Community districts overlapping Kensington (BK1203), kept for wider-district previews. */
export const LOCAL_ESCAPE_DISTRICTS = Object.freeze(["K12", "K14"]);

const RECORD_FIELDS = Object.freeze(["id", "title", "agency", "type", "date", "status", "basis", "confidence", "basis_method", "route"]);
const GEO_FIELDS = Object.freeze(["key", "type", "id", "label", "relation", "method", "location_role", "basis", "confidence"]);

function pick(source, keys) {
  return Object.fromEntries(keys.filter((key) => source && key in source).map((key) => [key, source[key]]));
}

function reduceRecord(record, retainedKeys) {
  const out = pick(record, RECORD_FIELDS);
  const geographies = record?.place?.geographies;
  if (Array.isArray(geographies)) {
    out.place = {
      geographies: geographies
        .filter((row) => retainedKeys.has(row?.key))
        .map((row) => pick(row, GEO_FIELDS)),
    };
  }
  return out;
}

/** Reduce the full published activity to the rows these tests read. */
export function reduceDistrictActivity(full) {
  const geography = full.geography_items;
  const byKey = pick(geography.by_key, LOCAL_ESCAPE_KEYS);
  const districts = pick(full.district_items.by_level.community_district, LOCAL_ESCAPE_DISTRICTS);
  const retainedKeys = new Set([
    ...LOCAL_ESCAPE_KEYS,
    ...LOCAL_ESCAPE_DISTRICTS.map((code) => `geography:community_district:${code}`),
  ]);
  const idsFor = (lens) => [...new Set([
    ...Object.values(byKey).flatMap((row) => row?.[lens] || []),
    ...Object.values(districts).flatMap((row) => row?.[lens] || []),
  ].map(String))].sort();
  // Meetings is the lens under test; Sheepshead Bay's one Land project proves
  // that other-lens membership never becomes Meetings membership.
  const reduceLens = (source, ids) => Object.fromEntries(
    Object.entries(pick(source, ids)).map(([id, record]) => [id, reduceRecord(record, retainedKeys)]),
  );
  const records = {
    meetings: reduceLens(full.records.meetings, idsFor("meetings")),
    land: reduceLens(full.records.land, byKey["geography:nta2020:BK1503"]?.land || []),
  };
  return {
    schema: full.schema,
    boundary_vintage: full.boundary_vintage,
    built_at: full.built_at,
    lenses: full.lenses,
    district_items: {
      ...pick(full.district_items, ["schema", "boundary_vintage", "built_at", "lenses"]),
      by_level: { borough: {}, community_district: districts, council_district: {} },
      citywide: {},
      virtual: {},
      unlocated: {},
    },
    geography_items: {
      ...pick(geography, ["schema", "built_at", "lenses", "public_types", "coverage"]),
      definitions: pick(geography.definitions, LOCAL_ESCAPE_KEYS),
      by_key: byKey,
    },
    records,
  };
}

export function readLocalEscapeFixture() {
  return JSON.parse(readFileSync(LOCAL_ESCAPE_FIXTURE_PATH, "utf8"));
}

/** The pinned full snapshot, failing clearly when its historical object is missing. */
export function readPinnedDistrictActivity(cwd = fileURLToPath(new URL("../..", import.meta.url))) {
  const bytes = readHistoricalBlobByOid({
    root: cwd,
    oid: LOCAL_ESCAPE_SOURCE.blob,
    revision: LOCAL_ESCAPE_SOURCE.revision,
    path: LOCAL_ESCAPE_SOURCE.path,
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(bytes.toString("utf8"));
}
