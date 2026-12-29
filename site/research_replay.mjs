/**
 * Reproducible research queries over permitted Data Hub partitions.
 *
 * A small, versioned query names one Data-owned dataset release by its ID and
 * digest, its two clocks, its filters, its grain and its relation direction.
 * The same query travels three ways:
 *
 *   - a stable scoped URL a reader can share,
 *   - a compact reference that rides in an Investigation research package,
 *   - a downloadable receipt with an offline SQL recipe.
 *
 * Replaying the query over the release's approved immutable partitions
 * reconstructs the exact population: member IDs, exclusions, denominator and
 * citation. Nothing here copies a source payload into the application, reads a
 * clock, or contacts a publisher; the caller hands in the dataset entry, the
 * partition text it downloaded and a SHA-256 function. A query that names a
 * release the entry no longer offers is refused. It is never answered from the
 * latest release instead.
 */
import {
  MAX_RESEARCH_PACKAGE_BYTES,
  RESEARCH_REPLAY_REFERENCE_SCHEMA,
  normalizeResearchReplayReference,
} from "./research_package.mjs";

export { RESEARCH_REPLAY_REFERENCE_SCHEMA };
export const DATA_HUB_DATASET_SCHEMA = "cityscroll.data_hub_dataset.v1";
export const RESEARCH_REPLAY_QUERY_SCHEMA = "cityscroll.research_replay_query.v1";
export const RESEARCH_REPLAY_RECEIPT_SCHEMA = "cityscroll.research_replay_receipt.v1";
export const RESEARCH_REPLAY_RECEIPT_VERSION = 1;
export const RESEARCH_REPLAY_OWNER = "data";
export const RESEARCH_REPLAY_DIRECTIONS = Object.freeze(["out", "in"]);
export const RESEARCH_REPLAY_FILTER_OPS = Object.freeze(["eq", "in"]);
export const RESEARCH_REPLAY_SIGNAL_STATES = Object.freeze(["admitted", "held"]);

/** Query keys of the scoped URL. A return to scope drops them. */
export const RESEARCH_REPLAY_QUERY_KEYS = Object.freeze([
  "rq_dataset", "rq_release", "rq_digest", "rq_grain", "rq_rel", "rq_dir", "rq_f", "as_of", "known_as_of",
]);

/** Shared resource and publication limits. Past a limit the work is refused, never truncated. */
export const RESEARCH_REPLAY_LIMITS = Object.freeze({
  maxPartitions: 16,
  maxPartitionRows: 40000,
  maxFilters: 8,
  maxFilterValues: 12,
  maxListedMembers: 200,
  maxReceiptBytes: MAX_RESEARCH_PACKAGE_BYTES,
});

/** Columns every partition row carries; dataset-declared dimensions add to them. */
const CORE_ROW_FIELDS = Object.freeze([
  "row_id", "relation_family", "direction", "entity_id", "counterpart_id",
  "effective_from", "effective_to", "known_from", "signal_state",
]);
const SHA256_RE = /^[a-f0-9]{64}$/;
const TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/;
const FIELD_RE = /^[a-z][a-z0-9_]{0,39}$/;
const VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9 _.:\/-]{0,119}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const RELEASE_ID_RE = /^\d{8}T\d{6}Z-[a-f0-9]{12}$/;

function freeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freeze(child);
  return Object.freeze(value);
}

function refuse(reason, extra = {}) {
  return freeze({ ok: false, reason, ...extra });
}

function text(value, max = 500) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function token(value) {
  return typeof value === "string" && TOKEN_RE.test(value) ? value : null;
}

function day(value) {
  if (typeof value !== "string" || !DAY_RE.test(value)) return null;
  return Number.isFinite(Date.parse(`${value}T00:00:00Z`)) ? value : null;
}

function httpsHref(value) {
  try {
    const url = new URL(String(value ?? ""));
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function localPath(value) {
  const path = String(value ?? "").trim();
  return path.startsWith("/") && !path.startsWith("//") && !/[\\\s]/.test(path) ? path : null;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}

function canonicalJson(value) {
  return JSON.stringify(canonical(value));
}

function byteLength(value) {
  return new TextEncoder().encode(value).byteLength;
}

function esc(value) {
  return String(value ?? "").replace(/[<>&"']/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

/** One canonical line per partition; the release digest is the SHA-256 of these lines. */
export function researchReplayPartitionLine(partition) {
  return `${partition.partition_id}\t${partition.sha256}\t${partition.row_count}`;
}

/**
 * Validate one Data Hub dataset entry. Fields carry an access class; only
 * public fields may be filtered, selected or downloaded. Partitions outside
 * approval stay listed only as a withheld count.
 */
export function normalizeDataHubDataset(entry) {
  if (entry?.schema !== DATA_HUB_DATASET_SCHEMA) return refuse("dataset_schema_invalid");
  if (entry.owner !== RESEARCH_REPLAY_OWNER) return refuse("dataset_owner_invalid");
  const datasetId = token(entry.dataset_id);
  const title = text(entry.title, 200);
  const citation = text(entry.citation, 600);
  if (!datasetId || !title || !citation) return refuse("dataset_identity_invalid");
  const fields = Array.isArray(entry.fields) ? entry.fields : [];
  const publicFields = [];
  const restrictedFields = [];
  for (const field of fields) {
    if (!FIELD_RE.test(field?.name || "")) return refuse("dataset_field_invalid");
    if (field.access === "public") publicFields.push(field.name);
    else if (field.access === "restricted") restrictedFields.push(field.name);
    else return refuse("dataset_field_access_invalid");
  }
  for (const core of CORE_ROW_FIELDS) {
    if (!publicFields.includes(core)) return refuse("dataset_core_field_missing", { field: core });
  }
  const grains = (Array.isArray(entry.grains) ? entry.grains : []).map((grain) => ({
    id: token(grain?.id),
    key: publicFields.includes(grain?.key) ? grain.key : null,
    label: text(grain?.label, 120),
  }));
  if (!grains.length || grains.some((grain) => !grain.id || !grain.key || !grain.label)) return refuse("dataset_grain_invalid");
  const relations = (Array.isArray(entry.relations) ? entry.relations : []).map((relation) => ({
    family: token(relation?.family),
    label: text(relation?.label, 160),
    directions: Array.isArray(relation?.directions)
      ? relation.directions.filter((direction) => RESEARCH_REPLAY_DIRECTIONS.includes(direction))
      : [],
    denominator: text(relation?.denominator, 300),
  }));
  if (!relations.length || relations.some((relation) => !relation.family || !relation.label || !relation.directions.length || !relation.denominator)) {
    return refuse("dataset_relation_invalid");
  }
  const releases = [];
  for (const release of Array.isArray(entry.releases) ? entry.releases : []) {
    const releaseId = typeof release?.release_id === "string" && RELEASE_ID_RE.test(release.release_id) ? release.release_id : null;
    if (!releaseId || !SHA256_RE.test(release?.release_digest || "")) return refuse("dataset_release_invalid");
    const clocks = {
      effective_through: day(release.clocks?.effective_through),
      knowledge_through: day(release.clocks?.knowledge_through),
      materialized_at: Number.isFinite(Date.parse(release.clocks?.materialized_at || ""))
        ? new Date(release.clocks.materialized_at).toISOString() : null,
    };
    if (!clocks.effective_through || !clocks.knowledge_through || !clocks.materialized_at) return refuse("dataset_release_clocks_invalid");
    const partitions = Array.isArray(release.partitions) ? release.partitions : [];
    if (!partitions.length || partitions.length > RESEARCH_REPLAY_LIMITS.maxPartitions) return refuse("dataset_partition_count_invalid");
    const normalizedPartitions = [];
    for (const partition of partitions) {
      const partitionId = token(partition?.partition_id);
      const rowCount = Number.isInteger(partition?.row_count) && partition.row_count >= 0 ? partition.row_count : null;
      if (!partitionId || !SHA256_RE.test(partition?.sha256 || "") || rowCount == null) return refuse("dataset_partition_invalid");
      const href = httpsHref(partition.href);
      normalizedPartitions.push({
        partition_id: partitionId,
        sha256: partition.sha256,
        row_count: rowCount,
        href,
        approved: partition.approved === true && Boolean(href),
      });
    }
    releases.push({
      release_id: releaseId,
      status: release.status === "verified" ? "verified" : "withdrawn",
      release_digest: release.release_digest,
      clocks,
      partitions: normalizedPartitions,
    });
  }
  if (!releases.length) return refuse("dataset_release_missing");
  return freeze({
    ok: true,
    dataset: {
      schema: DATA_HUB_DATASET_SCHEMA,
      dataset_id: datasetId,
      title,
      owner: RESEARCH_REPLAY_OWNER,
      public_fields: publicFields,
      restricted_fields: restrictedFields,
      grains,
      relations,
      releases,
      methods: (Array.isArray(entry.methods) ? entry.methods : []).map((item) => text(item, 400)).filter(Boolean).slice(0, 12),
      limitations: (Array.isArray(entry.limitations) ? entry.limitations : []).map((item) => text(item, 400)).filter(Boolean).slice(0, 12),
      citation,
      source_pages: (Array.isArray(entry.source_pages) ? entry.source_pages : [])
        .map((page) => ({ label: text(page?.label, 160), href: httpsHref(page?.href) }))
        .filter((page) => page.label && page.href)
        .slice(0, 12),
      landing_path: localPath(entry.landing_path) || "/browse/",
    },
  });
}

function normalizeFilters(filters, { reason = "query_filter_invalid" } = {}) {
  if (filters == null) return { filters: [] };
  if (!Array.isArray(filters) || filters.length > RESEARCH_REPLAY_LIMITS.maxFilters) return { reason };
  const result = [];
  for (const filter of filters) {
    const field = typeof filter?.field === "string" && FIELD_RE.test(filter.field) ? filter.field : null;
    const op = RESEARCH_REPLAY_FILTER_OPS.includes(filter?.op) ? filter.op : null;
    if (!field || !op) return { reason };
    const values = op === "in" ? filter.value : [filter.value];
    if (!Array.isArray(values) || !values.length || values.length > RESEARCH_REPLAY_LIMITS.maxFilterValues) return { reason };
    if (values.some((value) => typeof value !== "string" || !VALUE_RE.test(value) || value.includes("|") || value.includes("~"))) return { reason };
    result.push({ field, op, value: op === "in" ? [...new Set(values)].sort() : values[0] });
  }
  result.sort((a, b) => a.field.localeCompare(b.field) || a.op.localeCompare(b.op));
  return { filters: result };
}

/**
 * Validate a query on its own terms. The dataset is not consulted here, so a
 * query read from a URL or a package is checked the same way before replay.
 */
export function normalizeResearchReplayQuery(query) {
  if (query?.schema !== RESEARCH_REPLAY_QUERY_SCHEMA) return refuse("query_schema_invalid");
  const datasetId = token(query.dataset_id);
  const releaseId = typeof query.release_id === "string" && RELEASE_ID_RE.test(query.release_id) ? query.release_id : null;
  const releaseDigest = SHA256_RE.test(query.release_digest || "") ? query.release_digest : null;
  if (!datasetId) return refuse("query_dataset_missing");
  // The release is named exactly; a missing pin is never read as "latest".
  if (!releaseId || !releaseDigest) return refuse("query_release_unpinned");
  const grain = token(query.grain);
  const family = token(query.relation?.family);
  const direction = RESEARCH_REPLAY_DIRECTIONS.includes(query.relation?.direction) ? query.relation.direction : null;
  if (!grain || !family || !direction) return refuse("query_shape_invalid");
  const asOf = day(query.clocks?.as_of);
  const knownAsOf = day(query.clocks?.known_as_of);
  if (!asOf || !knownAsOf) return refuse("query_clocks_invalid");
  const { filters, reason } = normalizeFilters(query.filters);
  if (reason) return refuse(reason);
  return freeze({
    ok: true,
    query: {
      schema: RESEARCH_REPLAY_QUERY_SCHEMA,
      dataset_id: datasetId,
      release_id: releaseId,
      release_digest: releaseDigest,
      grain,
      relation: { family, direction },
      clocks: { as_of: asOf, known_as_of: knownAsOf },
      filters,
    },
  });
}

/** Stable scoped URL that carries the whole query in readable keys. */
export function researchReplayHref(path, queryValue) {
  const base = localPath(path);
  const normalized = normalizeResearchReplayQuery(queryValue);
  if (!base || !normalized.ok) return null;
  const { query } = normalized;
  const url = new URL(base, "https://cityscroll.org");
  for (const key of RESEARCH_REPLAY_QUERY_KEYS) url.searchParams.delete(key);
  url.searchParams.set("rq_dataset", query.dataset_id);
  url.searchParams.set("rq_release", query.release_id);
  url.searchParams.set("rq_digest", query.release_digest);
  url.searchParams.set("rq_grain", query.grain);
  url.searchParams.set("rq_rel", query.relation.family);
  url.searchParams.set("rq_dir", query.relation.direction);
  for (const filter of query.filters) {
    url.searchParams.append("rq_f", `${filter.field}~${filter.op}~${filter.op === "in" ? filter.value.join("|") : filter.value}`);
  }
  url.searchParams.set("as_of", query.clocks.as_of);
  url.searchParams.set("known_as_of", query.clocks.known_as_of);
  return `${url.pathname}${url.search}#research-replay`;
}

/** Read a scoped URL back into a query. Anything malformed fails closed. */
export function researchReplayQueryFromSearch(search) {
  const params = search instanceof URLSearchParams ? search : new URLSearchParams(String(search ?? ""));
  if (!params.get("rq_dataset")) return refuse("query_absent");
  const filters = [];
  for (const raw of params.getAll("rq_f")) {
    const [field, op, ...rest] = raw.split("~");
    const value = rest.join("~");
    if (!field || !op || !value) return refuse("query_filter_invalid");
    filters.push({ field, op, value: op === "in" ? value.split("|") : value });
  }
  return normalizeResearchReplayQuery({
    schema: RESEARCH_REPLAY_QUERY_SCHEMA,
    dataset_id: params.get("rq_dataset"),
    release_id: params.get("rq_release"),
    release_digest: params.get("rq_digest"),
    grain: params.get("rq_grain"),
    relation: { family: params.get("rq_rel"), direction: params.get("rq_dir") },
    clocks: { as_of: params.get("as_of"), known_as_of: params.get("known_as_of") },
    filters,
  });
}

/**
 * Match a query to the dataset entry: the named release must still be offered
 * and verified with the same digest, and every filter must name a public field.
 */
export function resolveResearchReplay(datasetEntry, queryValue) {
  const dataset = datasetEntry?.ok === true ? datasetEntry : normalizeDataHubDataset(datasetEntry);
  if (!dataset.ok) return dataset;
  const normalized = normalizeResearchReplayQuery(queryValue);
  if (!normalized.ok) return normalized;
  const { query } = normalized;
  const entry = dataset.dataset;
  if (query.dataset_id !== entry.dataset_id) return refuse("query_dataset_mismatch");
  const release = entry.releases.find((item) => item.release_id === query.release_id);
  if (!release || release.status !== "verified") return refuse("release_unavailable", { release_id: query.release_id });
  if (release.release_digest !== query.release_digest) return refuse("release_digest_mismatch");
  for (const filter of query.filters) {
    if (entry.restricted_fields.includes(filter.field)) return refuse("restricted_field", { field: filter.field });
    if (!entry.public_fields.includes(filter.field)) return refuse("query_field_unknown", { field: filter.field });
    if (filter.field === "signal_state") {
      const values = filter.op === "in" ? filter.value : [filter.value];
      if (values.some((value) => value !== "admitted")) return refuse("held_signal_requested");
    }
  }
  const grain = entry.grains.find((item) => item.id === query.grain);
  const relation = entry.relations.find((item) => item.family === query.relation.family);
  if (!grain) return refuse("query_grain_unsupported");
  if (!relation || !relation.directions.includes(query.relation.direction)) return refuse("query_relation_unsupported");
  if (query.clocks.as_of > release.clocks.effective_through || query.clocks.known_as_of > release.clocks.knowledge_through) {
    return refuse("query_clock_outside_release");
  }
  return freeze({ ok: true, dataset: entry, release, query, grain, relation });
}

function parsePartition(textValue, partition, dataset, sha256) {
  if (typeof textValue !== "string") return refuse("partition_missing", { partition_id: partition.partition_id });
  if (sha256(textValue) !== partition.sha256) return refuse("partition_digest_mismatch", { partition_id: partition.partition_id });
  const lines = textValue.split("\n").filter((line) => line.length);
  if (lines.length !== partition.row_count) return refuse("partition_row_count_mismatch", { partition_id: partition.partition_id });
  const rows = [];
  for (const line of lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      return refuse("partition_row_invalid", { partition_id: partition.partition_id });
    }
    if (!row || typeof row !== "object" || Array.isArray(row)) return refuse("partition_row_invalid", { partition_id: partition.partition_id });
    for (const key of Object.keys(row)) {
      if (dataset.restricted_fields.includes(key)) return refuse("restricted_field", { field: key, partition_id: partition.partition_id });
      if (!dataset.public_fields.includes(key)) return refuse("partition_field_undeclared", { field: key, partition_id: partition.partition_id });
    }
    if (!RESEARCH_REPLAY_SIGNAL_STATES.includes(row.signal_state)) return refuse("partition_row_invalid", { partition_id: partition.partition_id });
    rows.push(row);
  }
  return { ok: true, rows };
}

function matchesFilter(row, filter) {
  const value = row[filter.field] == null ? null : String(row[filter.field]);
  return filter.op === "in" ? filter.value.includes(value) : value === filter.value;
}

/**
 * Replay a query over downloaded partition text. Every partition of the named
 * release must be present, approved and match its digest; the release digest
 * is recomputed from the partitions. Rows are cohort members when they belong
 * to the relation and direction and pass every filter; clocks and held signals
 * then exclude members, counted by reason.
 */
export function replayResearchQuery(datasetEntry, queryValue, partitionTexts = {}, { sha256 } = {}) {
  if (typeof sha256 !== "function") return refuse("digest_unchecked");
  const resolved = resolveResearchReplay(datasetEntry, queryValue);
  if (!resolved.ok) return resolved;
  const { dataset, release, query, grain, relation } = resolved;
  if (release.partitions.some((partition) => !partition.approved)) return refuse("partition_not_approved");
  if (sha256(release.partitions.map(researchReplayPartitionLine).join("\n")) !== release.release_digest) {
    return refuse("release_digest_mismatch");
  }
  const totalRows = release.partitions.reduce((sum, partition) => sum + partition.row_count, 0);
  if (totalRows > RESEARCH_REPLAY_LIMITS.maxPartitionRows) return refuse("resource_limit", { limit: "maxPartitionRows" });
  const rows = [];
  for (const partition of release.partitions) {
    const parsed = parsePartition(partitionTexts?.[partition.partition_id], partition, dataset, sha256);
    if (!parsed.ok) return parsed;
    rows.push(...parsed.rows);
  }
  const cohort = rows.filter((row) => row.relation_family === relation.family
    && row.direction === query.relation.direction
    && query.filters.every((filter) => matchesFilter(row, filter)));
  const exclusions = new Map();
  const excludedKeys = new Set();
  const memberKeys = new Set();
  const exclude = (reason, key) => {
    exclusions.set(reason, (exclusions.get(reason) || 0) + 1);
    excludedKeys.add(key);
  };
  for (const row of cohort) {
    const key = row[grain.key] == null ? null : String(row[grain.key]);
    if (!key) { exclude("missing_grain_key", `row:${row.row_id}`); continue; }
    if (row.signal_state === "held") { exclude("held_signal", key); continue; }
    if (!day(row.known_from) || row.known_from > query.clocks.known_as_of) { exclude("not_yet_known", key); continue; }
    if (!day(row.effective_from) || row.effective_from > query.clocks.as_of
      || (row.effective_to != null && (!day(row.effective_to) || row.effective_to <= query.clocks.as_of))) {
      exclude("outside_effective_window", key);
      continue;
    }
    memberKeys.add(key);
  }
  const memberIds = [...memberKeys].sort();
  const denominatorKeys = new Set(cohort.map((row) => (row[grain.key] == null ? `row:${row.row_id}` : String(row[grain.key]))));
  return freeze({
    ok: true,
    dataset,
    release,
    query,
    grain,
    relation,
    rows_read: rows.length,
    denominator: { rule: relation.denominator, rows: cohort.length, count: denominatorKeys.size },
    member_ids: memberIds,
    member_ids_digest: sha256(memberIds.join("\n")),
    exclusions: [...exclusions.entries()].map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => a.reason.localeCompare(b.reason)),
  });
}

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** Offline DuckDB recipe over the downloaded partitions. It reproduces the member list. */
export function researchReplaySqlRecipe(resolved) {
  if (!resolved?.ok) return null;
  const { release, query, grain, relation } = resolved;
  const files = release.partitions.map((partition) => sqlLiteral(`${partition.partition_id}.jsonl`)).join(", ");
  const where = [
    `relation_family = ${sqlLiteral(relation.family)}`,
    `direction = ${sqlLiteral(query.relation.direction)}`,
    ...query.filters.map((filter) => (filter.op === "in"
      ? `CAST(${filter.field} AS VARCHAR) IN (${filter.value.map(sqlLiteral).join(", ")})`
      : `CAST(${filter.field} AS VARCHAR) = ${sqlLiteral(filter.value)}`)),
    `${grain.key} IS NOT NULL`,
    "signal_state = 'admitted'",
    `CAST(known_from AS DATE) <= DATE ${sqlLiteral(query.clocks.known_as_of)}`,
    `CAST(effective_from AS DATE) <= DATE ${sqlLiteral(query.clocks.as_of)}`,
    `(effective_to IS NULL OR CAST(effective_to AS DATE) > DATE ${sqlLiteral(query.clocks.as_of)})`,
  ];
  return [
    `-- ${query.dataset_id} release ${query.release_id}`,
    `-- release digest ${query.release_digest}; check each file's SHA-256 before running.`,
    `SELECT DISTINCT CAST(${grain.key} AS VARCHAR) AS member_id`,
    `FROM read_json_auto([${files}], format = 'newline_delimited')`,
    `WHERE ${where.join("\n  AND ")}`,
    "ORDER BY member_id;",
  ].join("\n");
}

/**
 * Versioned, downloadable receipt for one replay. Partition links and the SQL
 * recipe are separate sections. Members are listed in full up to a bound and
 * always identified by digest; no source row is copied.
 */
export function researchReplayReceipt(replay, { path = null, sha256 } = {}) {
  if (!replay?.ok || typeof sha256 !== "function") return null;
  const { dataset, release, query, grain, relation } = replay;
  const scopedHref = researchReplayHref(path || dataset.landing_path, query);
  const listed = replay.member_ids.length <= RESEARCH_REPLAY_LIMITS.maxListedMembers;
  const receipt = {
    schema: RESEARCH_REPLAY_RECEIPT_SCHEMA,
    receipt_version: RESEARCH_REPLAY_RECEIPT_VERSION,
    query,
    query_digest: sha256(canonicalJson(query)),
    scoped_href: scopedHref,
    dataset: { dataset_id: dataset.dataset_id, title: dataset.title, owner: dataset.owner },
    release: { release_id: release.release_id, release_digest: release.release_digest, clocks: release.clocks },
    grain: { id: grain.id, key: grain.key, label: grain.label },
    relation: { family: relation.family, label: relation.label, direction: query.relation.direction },
    denominator: replay.denominator,
    members: {
      count: replay.member_ids.length,
      ids_digest: replay.member_ids_digest,
      ids: listed ? replay.member_ids : null,
      listed,
    },
    exclusions: replay.exclusions,
    methods: dataset.methods,
    limitations: dataset.limitations,
    citation: dataset.citation,
    source_pages: dataset.source_pages,
    downloads: {
      partitions: release.partitions.map(({ partition_id, href, sha256: digest, row_count }) => ({ partition_id, href, sha256: digest, row_count })),
    },
    offline_recipe: { dialect: "duckdb", sql: researchReplaySqlRecipe(replay) },
  };
  const json = `${JSON.stringify(canonical(receipt), null, 2)}\n`;
  return byteLength(json) <= RESEARCH_REPLAY_LIMITS.maxReceiptBytes ? freeze(receipt) : null;
}

/** Stable JSON body of a receipt for download. */
export function researchReplayReceiptJson(receipt) {
  return receipt?.schema === RESEARCH_REPLAY_RECEIPT_SCHEMA ? `${JSON.stringify(canonical(receipt), null, 2)}\n` : null;
}

/** Compact reference an Investigation research package may carry. */
export function researchReplayReference(receipt) {
  if (receipt?.schema !== RESEARCH_REPLAY_RECEIPT_SCHEMA) return null;
  return normalizeResearchReplayReference({
    schema: RESEARCH_REPLAY_REFERENCE_SCHEMA,
    dataset_id: receipt.dataset.dataset_id,
    release_id: receipt.release.release_id,
    release_digest: receipt.release.release_digest,
    query_digest: receipt.query_digest,
    scoped_href: receipt.scoped_href,
    member_count: receipt.members.count,
    member_ids_digest: receipt.members.ids_digest,
  });
}

/**
 * Check a reference against a fresh replay of the query its URL carries. A
 * tampered reference, a changed population or a different release fails.
 */
export function verifyResearchReplayReference(referenceValue, datasetEntry, partitionTexts, { sha256 } = {}) {
  const reference = normalizeResearchReplayReference(referenceValue);
  if (!reference) return refuse("reference_invalid");
  const search = new URL(reference.scoped_href, "https://cityscroll.org").searchParams;
  const parsed = researchReplayQueryFromSearch(search);
  if (!parsed.ok) return parsed;
  if (typeof sha256 !== "function") return refuse("digest_unchecked");
  if (sha256(canonicalJson(parsed.query)) !== reference.query_digest) return refuse("reference_tampered");
  if (parsed.query.release_id !== reference.release_id || parsed.query.release_digest !== reference.release_digest
    || parsed.query.dataset_id !== reference.dataset_id) return refuse("reference_tampered");
  const replay = replayResearchQuery(datasetEntry, parsed.query, partitionTexts, { sha256 });
  if (!replay.ok) return replay;
  if (replay.member_ids.length !== reference.member_count || replay.member_ids_digest !== reference.member_ids_digest) {
    return refuse("reference_population_changed");
  }
  return freeze({ ok: true, replay });
}

const REFUSAL_COPY = Object.freeze({
  release_unavailable: "The release this query names is no longer offered. It is not answered from a newer release.",
  release_digest_mismatch: "The release does not match the digest the query names.",
  restricted_field: "This query names a field that is not published.",
  held_signal_requested: "This query asks for records that are held from publication.",
  reference_tampered: "This reference does not match the query it carries.",
  reference_invalid: "This reference is not a valid query reference.",
  reference_population_changed: "Replaying this reference gives a different population.",
  partition_digest_mismatch: "A downloaded file does not match its published digest.",
  partition_missing: "A file of this release is missing.",
  query_absent: "No query was given.",
});

/**
 * Contextual Data Hub dataset entry for one query: what the query asked, what
 * it found and what it leaves out, then partition downloads and the offline
 * recipe as separate sections. A refused replay renders its reason only.
 */
export function renderResearchReplayEntry(result, receipt = null) {
  if (!result?.ok || !receipt) {
    const reason = result?.reason || "query_absent";
    const copy = REFUSAL_COPY[reason] || "This query cannot be reproduced.";
    return `<section class="research-replay" data-research-replay="1" data-state="unavailable" data-reason="${esc(reason)}" id="research-replay">` +
      `<h2>Reproduce this query</h2><p>${esc(copy)}</p></section>`;
  }
  const filters = receipt.query.filters.length
    ? receipt.query.filters.map((filter) => `${filter.field} ${filter.op === "in" ? "is one of" : "is"} ${filter.op === "in" ? filter.value.join(", ") : filter.value}`).join("; ")
    : "none";
  const exclusions = receipt.exclusions.length
    ? `<ul>${receipt.exclusions.map((item) => `<li data-exclusion="${esc(item.reason)}">${esc(item.reason.replace(/_/g, " "))}: ${item.count}</li>`).join("")}</ul>`
    : "<p>No exclusions.</p>";
  const members = receipt.members.listed
    ? `<ol class="research-replay-members">${receipt.members.ids.map((id) => `<li>${esc(id)}</li>`).join("")}</ol>`
    : `<p>${receipt.members.count} members; the list is in the downloaded receipt digest.</p>`;
  const json = researchReplayReceiptJson(receipt);
  const receiptName = `${receipt.dataset.dataset_id}-${receipt.query_digest.slice(0, 12)}.json`;
  const partitions = receipt.downloads.partitions.map((partition) => (
    `<li><a href="${esc(partition.href)}" data-partition="${esc(partition.partition_id)}" rel="noopener">${esc(partition.partition_id)}</a> · ${partition.row_count} rows · SHA-256 <code>${esc(partition.sha256)}</code></li>`
  )).join("");
  return `<section class="research-replay" data-research-replay="1" data-state="supported" data-member-count="${receipt.members.count}" data-release="${esc(receipt.release.release_id)}" data-direction="${esc(receipt.relation.direction)}" id="research-replay">` +
    `<h2>Reproduce this query</h2>` +
    `<p>${esc(receipt.dataset.title)} · release ${esc(receipt.release.release_id)}</p>` +
    `<dl>` +
    `<dt>Release digest</dt><dd><code>${esc(receipt.release.release_digest)}</code></dd>` +
    `<dt>Clocks</dt><dd>Facts as of ${esc(receipt.query.clocks.as_of)} · known by ${esc(receipt.query.clocks.known_as_of)} · materialized ${esc(receipt.release.clocks.materialized_at)}</dd>` +
    `<dt>Filters</dt><dd>${esc(filters)}</dd>` +
    `<dt>Grain</dt><dd>${esc(receipt.grain.label)}</dd>` +
    `<dt>Relation</dt><dd>${esc(receipt.relation.label)} · direction ${esc(receipt.relation.direction)}</dd>` +
    `<dt>Denominator</dt><dd>${receipt.denominator.count} (${esc(receipt.denominator.rule)})</dd>` +
    `<dt>Members</dt><dd>${receipt.members.count}</dd>` +
    `</dl>` +
    members +
    `<h3>Excluded</h3>${exclusions}` +
    `<h3>Method</h3><ul>${receipt.methods.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>` +
    `<h3>Limitations</h3><ul>${receipt.limitations.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>` +
    `<h3>Cite</h3><p class="research-replay-citation">${esc(receipt.citation)}</p>` +
    `<ul class="research-replay-sources">${receipt.source_pages.map((page) => `<li><a href="${esc(page.href)}" rel="noopener">${esc(page.label)}</a></li>`).join("")}</ul>` +
    `<p><a class="act" data-replay-share href="${esc(receipt.scoped_href)}">Link to this query</a> ` +
    `<a class="act" data-replay-receipt download="${esc(receiptName)}" href="data:application/json;charset=utf-8,${esc(encodeURIComponent(json))}">Download query receipt</a></p>` +
    `<section class="research-replay-downloads" data-replay-downloads="1"><h3>Approved partitions</h3><ul>${partitions}</ul></section>` +
    `<section class="research-replay-recipe" data-replay-recipe="1"><h3>Offline SQL recipe</h3><pre><code>${esc(receipt.offline_recipe.sql)}</code></pre></section>` +
    `</section>`;
}
