/**
 * Which side owns a unit that is moving to the data plane.
 *
 * The data plane keeps one switch per acquisition source and one per residual
 * release family. This module is the Worker's half of the same table: a unit
 * named here is one the data plane runs or publishes, so the Worker stops
 * acquiring it or starts reading its release. A unit that is not named stays
 * with the incumbent, which is how every unit starts.
 *
 * Both variables are comma-separated lists in `[vars]`. An unknown name is
 * ignored and reported, so a typo leaves the incumbent running instead of
 * leaving a source with no owner. Clearing a variable returns every unit in it
 * to the incumbent on the next deploy.
 */

export const DATA_PLANE_ACQUIRERS_VAR = "DATA_PLANE_ACQUIRERS";
export const DATA_PLANE_RESIDUAL_FAMILIES_VAR = "DATA_PLANE_RESIDUAL_FAMILIES";

export const MORNING_ACQUISITION_CRON = "0 8 * * *";
export const PASSPORT_ACQUISITION_CRON = "0 12 * * *";

/** Acquisition source -> the Worker cron window that runs it today. */
export const ACQUIRER_SOURCE_CRONS = Object.freeze({
  "council-calendar": MORNING_ACQUISITION_CRON,
  "land-upcoming-hearings": MORNING_ACQUISITION_CRON,
  "passport-public": PASSPORT_ACQUISITION_CRON,
  "staffing-exams": MORNING_ACQUISITION_CRON,
  "zap-lookup": MORNING_ACQUISITION_CRON,
});

export const ACQUIRER_SOURCES = Object.freeze([
  "council-calendar",
  "land-upcoming-hearings",
  "passport-public",
  "staffing-exams",
  "zap-lookup",
]);

export const RESIDUAL_RELEASE_FAMILIES = Object.freeze([
  "attachments-history",
  "buildings-dob-parcels",
  "fiscal-subsidies",
  "geography-boundaries",
  "staffing-payroll-exams",
]);

function parseOwned(value, known) {
  const names = String(value ?? "")
    .split(/[\s,]+/)
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  // `known` is already in name order, so the owned list needs no sorting.
  const owned = known.filter((name) => names.includes(name));
  const unknown = [...new Set(names.filter((name) => !known.includes(name)))];
  return { owned, unknown };
}

/** Acquisition sources the data plane runs, plus any name it does not know. */
export function dataPlaneAcquirers(env) {
  return parseOwned(env?.[DATA_PLANE_ACQUIRERS_VAR], ACQUIRER_SOURCES);
}

/** Residual release families the Worker reads from the data plane. */
export function dataPlaneResidualFamilies(env) {
  return parseOwned(env?.[DATA_PLANE_RESIDUAL_FAMILIES_VAR], RESIDUAL_RELEASE_FAMILIES);
}

/**
 * True when the Worker still acquires this source. A source the module does
 * not know is never handed over, so the answer for it is always true.
 */
export function workerAcquires(env, source) {
  return !dataPlaneAcquirers(env).owned.includes(source);
}

/** The sources the Worker runs in one cron window, in a stable order. */
export function workerAcquisitionPlan(env, cron) {
  const { owned } = dataPlaneAcquirers(env);
  return ACQUIRER_SOURCES.filter((source) => ACQUIRER_SOURCE_CRONS[source] === cron && !owned.includes(source));
}

/** True when the Worker reads this residual family from its release head. */
export function readsResidualFamilyFromDataPlane(env, family) {
  return dataPlaneResidualFamilies(env).owned.includes(family);
}

/** One loggable line of state for a scheduled run. */
export function describeAcquisitionOwnership(env, cron) {
  const { owned, unknown } = dataPlaneAcquirers(env);
  return {
    cron,
    worker: workerAcquisitionPlan(env, cron),
    data_plane: owned.filter((source) => ACQUIRER_SOURCE_CRONS[source] === cron),
    unknown,
  };
}
