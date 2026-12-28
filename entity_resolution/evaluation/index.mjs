// entity_resolution/evaluation — package slot for authority, shadow, and coverage helpers.

export {
  AUTHORITY_LABEL,
  AUTHORITY_VERSION,
  buildAuthorityReport,
  computeAuthorityMetrics,
  deriveAuthorityCases,
  latestSourceRecords,
  loadSourceRecords,
  predictAuthorityCases,
} from "./authority.mjs";

/** Representative source_records rows for authority-harness characterization. */
export const AUTHORITY_FIXTURE_V0_PATH =
  "entity_resolution/eval/fixtures/source_records_authority_v0.jsonl";

export {
  DEFAULT_COMPONENT_SAMPLE_SIZE,
  ENTITY_COMPONENT_SCHEMA_VERSION,
  buildEntityComponentReport,
} from "./entity_components.mjs";

export {
  DEFAULT_MONITOR_WINDOW_DAYS,
  DEFAULT_SOURCE_STALE_AFTER_DAYS,
  SHADOW_MONITOR_SCHEMA_VERSION,
  SHADOW_MONITOR_VERSION,
  buildShadowMonitorReceipt,
  compareShadowMonitorReceipts,
} from "./shadow_monitoring.mjs";

export {
  ADAPTER_READY_STATUSES,
  COVERED_STATUSES,
  DEFAULT_STALE_AFTER_DAYS,
  LIVE_OBSERVATION_STATUSES,
  POPULATED_STATUSES,
  classifyLiveObservation,
  emitCoverageHonestyCards,
  findCoverageHonestyViolations,
  isAdapterReadyFromRow,
  measureLiveCoverage,
  measurementNow,
  observationAgeDays,
  recomputeMeasurement,
  resolveLiveObservation,
  validateSourceCoverageMatrix,
} from "./source_coverage_honesty.mjs";
