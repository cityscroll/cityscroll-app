// Read a published stem-keyed relationship release. The release is built
// offline by tools/build_nys_vendor_relationship_release.mjs from the
// Department of State resolution and the paged lobbyist and fundraising
// reports. This module does not normalize names or sort rows.

export const RELATIONSHIP_RELEASE_SCHEMA = "cityscroll.nys_vendor_relationship_release.v1";
export const RELATIONSHIP_RELEASE_PATH = "/data/nys_vendor_relationship_release.json";
export const NEWLY_FORMED_WINDOW_DAYS = 122;

export const NYS_LOBBYING_SOURCE = Object.freeze({
  name: "NY State lobbyist bi-monthly reports",
  url: "https://data.ny.gov/d/t9kf-dqbc",
  dataset_id: "t9kf-dqbc",
});

export const NYC_FUNDRAISING_SOURCE = Object.freeze({
  name: "NYC lobbyist fundraising and political consulting reports",
  url: "https://data.cityofnewyork.us/d/7arw-dbem",
  dataset_id: "7arw-dbem",
});

export const DOS_SOURCE = Object.freeze({
  name: "NY Department of State active corporations",
  url: "https://data.ny.gov/d/n9v6-gdp6",
  dataset_id: "n9v6-gdp6",
});

/** Return the release row for one already-normalized vendor stem. */
export function lookupRelationship(release, key) {
  if (!release || release.schema !== RELATIONSHIP_RELEASE_SCHEMA) return null;
  if (typeof key !== "string" || key.length === 0) return null;
  const table = release.by_stem;
  if (!table || typeof table !== "object") return null;
  const row = table[key];
  return row && typeof row === "object" ? row : null;
}

export function sharedAddressHref(address) {
  const key = String(address || "").replace(/\s+/g, " ").trim();
  if (!key) return "";
  return `/browse/lobbying-awards/?shared_address=${encodeURIComponent(key)}`;
}
