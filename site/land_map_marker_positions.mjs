/**
 * Rendered Land Map marker positions.
 *
 * The compiled application runtime paints the same viewBox and radius.
 * Offline measurement reads this module so the density receipt does not
 * depend on a raw application source file.
 */

import {
  NYC_BOUNDS,
  bboxToViewBox,
  defaultViewBox,
  projectLonLat,
} from "./map_exploration.mjs";

const MIN_MAP_SPAN_LON = (NYC_BOUNDS.maxLon - NYC_BOUNDS.minLon) * 0.3;
const MIN_MAP_SPAN_LAT = (NYC_BOUNDS.maxLat - NYC_BOUNDS.minLat) * 0.3;

export function landMapViewBox(bounds) {
  if (!bounds) return defaultViewBox();
  const widen = (min, max, minimum) => {
    const short = minimum - (max - min);
    if (short <= 0) return [min, max];
    const centre = (min + max) / 2;
    return [centre - minimum / 2, centre + minimum / 2];
  };
  const [minLon, maxLon] = widen(bounds.minLon, bounds.maxLon, MIN_MAP_SPAN_LON);
  const [minLat, maxLat] = widen(bounds.minLat, bounds.maxLat, MIN_MAP_SPAN_LAT);
  return bboxToViewBox([minLon, minLat, maxLon, maxLat], 0.06);
}

export function landMapMarkerPositions(model) {
  const viewBox = landMapViewBox(model?.bounds);
  const width = Number(String(viewBox).split(/\s+/)[2]) || 1000;
  const radius = Math.max(1.2, width / 90);
  const positions = (model?.markers || []).map((marker) => {
    const [x, y] = projectLonLat(marker.lon, marker.lat);
    return Object.freeze({ projectId: marker.projectId, x, y });
  });
  return Object.freeze({ viewBox, radius, positions: Object.freeze(positions) });
}
