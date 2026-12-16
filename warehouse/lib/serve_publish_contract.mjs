/**
 * Shared refresh-to-publish Done contract for committed warehouse serve lookups.
 *
 * A serve is publishable only while its materialization timestamp is inside the
 * declared age window and every named field-case canary remains present.
 */

export const SERVE_LOOKUP_CONTRACTS = Object.freeze({
  ocp_awards: Object.freeze({
    id: "ocp_awards",
    label: "OCP awards",
    timestamp_field: "materialized_at",
    max_age_days: 30,
    canaries: Object.freeze([
      Object.freeze({ field: "request_id", value: "20260723031" }),
    ]),
  }),
  zap_projects: Object.freeze({
    id: "zap_projects",
    label: "ZAP projects",
    timestamp_field: "materialized_at",
    // Committed twin is the last-resort floor. Live freshness is ALERT_STATE
    // land:zap-lookup:v1 (36h KV clock) — do not force a daily git PR.
    max_age_days: 180,
    canaries: Object.freeze([
      Object.freeze({ field: "project_id", value: "2025Q0331" }),
      Object.freeze({ field: "project_id", value: "2026K0123" }),
    ]),
  }),
  zap_bbl: Object.freeze({
    id: "zap_bbl",
    label: "ZAP BBL",
    timestamp_field: "materialized_at",
    max_age_days: 30,
    canaries: Object.freeze([
      Object.freeze({ field: "project_id", value: "2022M0258" }),
    ]),
  }),
  doing_business: Object.freeze({
    id: "doing_business",
    label: "Doing Business",
    timestamp_field: "materialized_at",
    max_age_days: 180,
    canaries: Object.freeze([
      Object.freeze({ field: "organization_name", value: "CAMBA  INC" }),
    ]),
  }),
  city_record_pin_chain: Object.freeze({
    id: "city_record_pin_chain",
    label: "City Record PIN-chain",
    timestamp_field: "materialized_at",
    // No daily refresh workflow yet — match Doing Business until a publish loop lands.
    max_age_days: 180,
    canaries: Object.freeze([
      Object.freeze({ field: "pin", value: "07219P0148001R004" }),
      Object.freeze({ field: "request_id", value: "20260723031" }),
    ]),
  }),
  payroll_title: Object.freeze({
    id: "payroll_title",
    label: "Payroll title mart",
    timestamp_field: "materialized_at",
    // Fiscal-year publisher; weekly refresh loop keeps this well inside the window.
    max_age_days: 180,
    canaries: Object.freeze([
      Object.freeze({ field: "title_description", value: "POLICE OFFICER" }),
      Object.freeze({ field: "title_description", value: "FIREFIGHTER" }),
    ]),
  }),
  irs_eo_bmf_ny: Object.freeze({
    id: "irs_eo_bmf_ny",
    label: "IRS EO BMF New York",
    timestamp_field: "collected_at",
    max_age_days: 180,
    canaries: Object.freeze([
      Object.freeze({ field: "EIN", value: "263419217" }),
      Object.freeze({ field: "NAME", value: "VINCENT NASTA FOUNDATION INC" }),
    ]),
  }),
  nys_dol_contractor_registry: Object.freeze({
    id: "nys_dol_contractor_registry",
    label: "NYS DOL contractor registry",
    timestamp_field: "collected_at",
    max_age_days: 180,
    canaries: Object.freeze([
      Object.freeze({ field: "certificate_number", value: "24-637Y9-CR" }),
      Object.freeze({ field: "business_name", value: "ZHN CONTRACTING CORPORATION" }),
    ]),
  }),
  nyc_sca_prequalified_firms: Object.freeze({
    id: "nyc_sca_prequalified_firms",
    label: "NYC SCA prequalified firms",
    timestamp_field: "collected_at",
    max_age_days: 180,
    canaries: Object.freeze([
      Object.freeze({ field: "prequalified_vendor_name", value: "A + Choice Construction Inc." }),
    ]),
  }),
  dos_entities: Object.freeze({
    id: "dos_entities",
    label: "NYS DOS active entities vendor lookup",
    timestamp_field: "collected_at",
    max_age_days: 180,
    canaries: Object.freeze([]),
    min_active_vendor_population: 1000,
  }),
});

function normalized(value) {
  return value == null ? "" : String(value).trim();
}

function canaryLabel(canary) {
  return `${canary.field}=${JSON.stringify(canary.value)}`;
}

/** Rows used for canary presence: standard serve rows, register canary_rows, or DOS matches. */
export function extractServeRows(doc) {
  if (Array.isArray(doc?.rows)) return doc.rows;
  if (Array.isArray(doc?.canary_rows)) return doc.canary_rows;
  if (Array.isArray(doc?.matches)) {
    return doc.matches.flatMap((match) => (Array.isArray(match?.records) ? match.records : []));
  }
  return [];
}

/**
 * Return age/canary findings for one committed serve document.
 *
 * @param {object} doc
 * @param {object} contract one entry from SERVE_LOOKUP_CONTRACTS
 * @param {{now?: Date|string|number}} [opts]
 * @returns {string[]}
 */
export function servePublishFindings(doc, contract, opts = {}) {
  const label = contract?.label || contract?.id || "warehouse serve lookup";
  const findings = [];
  const rows = extractServeRows(doc);

  if (!contract || !Number.isFinite(Number(contract.max_age_days))) {
    findings.push(`${label} has no finite max_age_days contract`);
  }
  if (contract?.min_active_vendor_population) {
    const { active_vendor_population: active, vendor_names_considered: considered } = doc?.coverage || {};
    if (!Number.isInteger(active) || active < contract.min_active_vendor_population
      || !Number.isInteger(considered) || considered < active) {
      findings.push(`${label} serve is below complete active-vendor coverage of at least ${contract.min_active_vendor_population} names`);
    }
  } else if (!Array.isArray(contract?.canaries) || contract.canaries.length === 0) {
    findings.push(`${label} has no named canaries`);
  }

  for (const canary of contract?.canaries || []) {
    const present = rows.some(
      (row) => normalized(row?.[canary.field]) === normalized(canary.value),
    );
    if (!present) findings.push(`${label} serve missing canary ${canaryLabel(canary)}`);
  }

  const timestampField = contract?.timestamp_field || "materialized_at";
  const stamped = Date.parse(String(doc?.[timestampField] || ""));
  const nowValue = opts.now instanceof Date ? opts.now.toISOString() : opts.now;
  const nowMs = Date.parse(String(nowValue || new Date().toISOString()));
  if (!Number.isFinite(stamped)) {
    findings.push(`${label} serve missing ${timestampField}`);
  } else if (!Number.isFinite(nowMs)) {
    findings.push(`${label} serve check received an invalid now value`);
  } else {
    const ageDays = (nowMs - stamped) / 86_400_000;
    if (ageDays > Number(contract.max_age_days)) {
      findings.push(
        `${label} serve age ${ageDays.toFixed(1)}d exceeds max ${contract.max_age_days}d`,
      );
    }
    if (ageDays < -1) findings.push(`${label} serve ${timestampField} is in the future`);
  }

  return findings;
}

export function assertServePublishLookup(doc, contract, opts = {}) {
  const findings = servePublishFindings(doc, contract, opts);
  if (findings.length) throw new Error(findings.join("; "));
  return true;
}

export function serveTwinFindings(siteDoc, workerDoc, contract) {
  const label = contract?.label || contract?.id || "warehouse serve lookup";
  const timestampField = contract?.timestamp_field || "materialized_at";
  const findings = [];
  if (!siteDoc || !workerDoc) return [`${label} serve twins are missing`];
  if (siteDoc.schema_version !== workerDoc.schema_version) {
    findings.push(`${label} serve twins disagree on schema_version`);
  }
  if (siteDoc[timestampField] !== workerDoc[timestampField]) {
    findings.push(`${label} serve twins disagree on ${timestampField}`);
  }
  if (JSON.stringify(siteDoc.rows) !== JSON.stringify(workerDoc.rows)) {
    findings.push(`${label} serve twins disagree on rows`);
  }
  return findings;
}

export function assertServePublishTwins(siteDoc, workerDoc, contract, opts = {}) {
  const findings = [
    ...serveTwinFindings(siteDoc, workerDoc, contract),
    ...servePublishFindings(siteDoc, contract, opts),
    ...servePublishFindings(workerDoc, contract, opts),
  ];
  if (findings.length) throw new Error(findings.join("; "));
  return true;
}

/**
 * Decide whether a rematerialized serve lookup may replace the committed twin.
 *
 * Full-catalog candidates publish, except when the caller supplies
 * sourceVintage and the candidate's vintage day is strictly older than the
 * committed full catalog. An older full catalog is retained rather than
 * published. A missing vintage on either side does not block a full catalog.
 *
 * When the candidate is degraded (empty, seed-sized, or otherwise below the
 * caller's isFullCatalog predicate) and a full catalog is already committed,
 * retain that last-good document instead of freezing the degraded snapshot
 * into git. When neither side is a full catalog, reject so the refresh fails
 * closed rather than publishing an empty live_fallback or verified_seed over
 * nothing.
 *
 * @param {object|null|undefined} existing committed serve document, if any
 * @param {object} candidate freshly built serve document
 * @param {{ isFullCatalog: (doc: object) => boolean, sourceVintage?: (doc: object) => (string|null), label?: string }} opts
 * @returns {{ action: "publish"|"retain"|"reject", reason: string, document: object|null }}
 */
export function decideWarehouseServePublish(existing, candidate, opts) {
  const label = opts?.label || "warehouse serve lookup";
  const isFullCatalog = opts?.isFullCatalog;
  if (typeof isFullCatalog !== "function") {
    throw new Error(`${label} decideWarehouseServePublish requires isFullCatalog`);
  }
  if (candidate && isFullCatalog(candidate)) {
    const sourceVintage = opts?.sourceVintage;
    if (typeof sourceVintage === "function" && existing && isFullCatalog(existing)) {
      const candidateDay = sourceVintage(candidate);
      const existingDay = sourceVintage(existing);
      if (candidateDay && existingDay && candidateDay < existingDay) {
        return {
          action: "retain",
          reason: "retained_last_good_full_catalog; refused older source snapshot",
          document: existing,
        };
      }
    }
    return { action: "publish", reason: "full_catalog_candidate", document: candidate };
  }
  if (existing && isFullCatalog(existing)) {
    return {
      action: "retain",
      reason: "retained_last_good_full_catalog; refused degraded rematerialization",
      document: existing,
    };
  }
  return {
    action: "reject",
    reason: `${label} rematerialization is degraded and no full-catalog last-good serve is committed`,
    document: null,
  };
}
