/**
 * Reproduce the public relations an investigation cited, with their evidence.
 *
 * site/research_replay.mjs already turns a pinned query into a URL, a compact
 * reference and a receipt, and refuses what it cannot reproduce. This module
 * gives it the relation families of contracts/relation_evidence.v1.json:
 *
 *   - the rows come from the verified pair that site/relations_reads.mjs holds,
 *     never from a second copy;
 *   - the Data Hub entry must offer those exact bytes as an approved partition;
 *   - each member of the population comes back with its citation references.
 *
 * The steps are the ones every replay takes. Check the question with
 * relationReplayQuery, hand relationReplayPartitions to replayResearchQuery,
 * and turn the result into a receipt and a reference with relationReplayReceipt.
 * verifyRelationReplayReference goes back from a reference to its receipt.
 *
 * A member is one relation, named by its evidence token, so its two reciprocal
 * rows count once. A reference names one release and is answered from that
 * release or refused. The held pair is the active release or the one before it.
 *
 * This runs at build time or on a server. The reads module loads the contract
 * from the repository, so no browser module may import this one, and
 * site/_config.yml keeps it out of the published site.
 *
 * A receipt shows which records a population held and which sources they cite.
 * It does not establish that a source is right, that the release covers every
 * relation, or that one record caused another.
 */
import { createHash } from "node:crypto";

import { RELATION_FAMILIES, readRelationProjection } from "./relations_reads.mjs";
import { MAX_RESEARCH_PACKAGE_BYTES } from "./research_package.mjs";
import {
  RESEARCH_REPLAY_REFERENCE_SCHEMA,
  normalizeResearchReplayQuery,
  researchReplayQueryFromSearch,
  researchReplayReceipt,
  researchReplayReference,
  verifyResearchReplayReference,
} from "./research_replay.mjs";
import { RESEARCH_READ_LIMITS } from "./research_reads.mjs";

export const RELATION_REPLAY_REFERENCE_SCHEMA = "cityscroll.relation_replay_reference.v1";
export const RELATION_REPLAY_RECEIPT_SCHEMA = "cityscroll.relation_replay_receipt.v1";

/** The one grain: a relation, keyed by the evidence token both of its rows carry. */
export const RELATION_REPLAY_GRAIN = Object.freeze({ id: "relation", key: "value" });

/**
 * The columns of a relation partition, all public. `endpoint_id` repeats the
 * row's own record. A filter on it names the only records whose citations the
 * reader asked for, so a relation can belong while its other end stays out.
 */
export const RELATION_REPLAY_FIELDS = Object.freeze([
  "row_id", "relation_family", "direction", "entity_id", "counterpart_id", "endpoint_id",
  "effective_from", "effective_to", "known_from", "known_to", "signal_state",
  "value", "kind", "release_content_sha256", "evidence_sha256",
]);

const REFERENCE_FIELDS = Object.freeze(["schema", "replay", "release_content_sha256", "evidence_sha256"]);
const QUERY_FIELDS = Object.freeze(["schema", "dataset_id", "release_id", "release_digest", "grain", "relation", "clocks", "filters"]);
const RELATION_QUERY_FIELDS = Object.freeze(["family", "direction"]);
const CLOCK_FIELDS = Object.freeze(["as_of", "known_as_of"]);
const FILTER_FIELDS = Object.freeze(["field", "op", "value"]);
const SITE = "https://cityscroll.org";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const refuse = (reason, detail = {}) => ({ ok: false, reason, ...detail });
const listOf = (value) => (Array.isArray(value) ? value : []);
const extraKey = (value, allowed) => Object.keys(value ?? {}).find((key) => !allowed.includes(key)) ?? null;

/** Both halves of a release the read state still holds, or null. */
function heldRelease(state, releaseId) {
  const pairs = [[state?.reads?.active, state?.active], [state?.reads?.previous, state?.previous]];
  const pair = pairs.find(([generation, companion]) => generation && companion && generation.release_id === releaseId);
  return pair ? { generation: pair[0], companion: pair[1] } : null;
}

function partitionRow(row, { generation, companion }) {
  return {
    row_id: row.row_id,
    relation_family: row.family,
    direction: row.direction,
    entity_id: row.entity_id,
    counterpart_id: row.counterpart_id,
    endpoint_id: row.entity_id,
    effective_from: row.effective_from,
    effective_to: row.effective_to,
    known_from: row.known_from,
    known_to: row.known_to,
    // The evidence contract admits a relation or refuses the release; it holds none back.
    signal_state: "admitted",
    value: row.value,
    kind: companion.records.get(row.value).kind,
    release_content_sha256: generation.content_sha256,
    evidence_sha256: companion.content_sha256,
  };
}

function heldPartitionText(held) {
  const rows = held.generation.rows.filter((row) => RELATION_FAMILIES.includes(row.family));
  return rows.map((row) => `${JSON.stringify(partitionRow(row, held))}\n`).join("");
}

/**
 * The partition file of one held release: one JSON object per relation row, in
 * the release's own order. Every row names the digests of both halves, so the
 * file's digest, and the release digest over it, pin the evidence as well.
 */
export function relationPartitionText(state, releaseId) {
  const held = heldRelease(state, releaseId);
  return held ? heldPartitionText(held) : null;
}

/**
 * The partition texts to replay a release with, keyed as the Data Hub entry
 * names them. A relation release has one partition, so a second one stays
 * missing and the replay refuses it. A release not held here gives none.
 */
export function relationReplayPartitions(state, datasetEntry, releaseId) {
  const held = heldRelease(state, releaseId);
  if (!held) return {};
  const release = listOf(datasetEntry?.releases).find((item) => item?.release_id === releaseId);
  const id = listOf(release?.partitions)[0]?.partition_id;
  return typeof id === "string" ? { [id]: heldPartitionText(held) } : {};
}

const unlistedFilterField = (filters) => {
  const extra = filters.map((filter) => extraKey(filter, FILTER_FIELDS)).find(Boolean);
  return extra ?? filters.map((filter) => filter?.field).find((field) => !RELATION_REPLAY_FIELDS.includes(field)) ?? null;
};

/**
 * Check a question before it is replayed. It may use only the published
 * columns: there is no score, rank or threshold to ask for. An unlisted field
 * is refused here because the existing check would drop it without a word.
 */
export function relationReplayQuery(query) {
  const field = extraKey(query, QUERY_FIELDS)
    ?? extraKey(query?.relation, RELATION_QUERY_FIELDS)
    ?? extraKey(query?.clocks, CLOCK_FIELDS)
    ?? unlistedFilterField(listOf(query?.filters));
  if (field) return refuse("field_not_published", { field });
  const checked = normalizeResearchReplayQuery(query);
  if (!checked.ok) return checked;
  return RELATION_FAMILIES.includes(checked.query.relation.family) ? checked : refuse("relation_family_unsupported");
}

/** Every page of one record at the query's cut. The reader bounds a record to 200 rows. */
function readPages(state, query) {
  const pages = [readRelationProjection(state, query)];
  while (pages.at(-1).read.next_cursor) {
    pages.push(readRelationProjection(state, { ...query, cursor: pages.at(-1).read.next_cursor }));
  }
  return pages;
}

/**
 * Read the members' evidence through the relation reader, which refuses
 * withdrawn evidence and leaves out a relation whose knowledge interval ended.
 */
function readEvidence(state, held, { query, member_ids: memberIds }) {
  const members = new Set(memberIds);
  const rows = held.generation.rows.filter((row) => row.family === query.relation.family
    && row.direction === query.relation.direction && members.has(row.value));
  const pages = [...new Set(rows.map((row) => row.entity_id))].flatMap((entityId) => readPages(state, {
    release_id: query.release_id,
    family: query.relation.family,
    direction: query.relation.direction,
    entity_id: entityId,
    effective_on: query.clocks.as_of,
    known_on: query.clocks.known_as_of,
    limit: RESEARCH_READ_LIMITS.maxPageSize,
  }));
  const refused = pages.find((page) => !page.read.ok);
  if (refused) return refuse(refused.read.reason);
  return { ok: true, records: new Map(pages.flatMap((page) => Object.entries(page.evidence.records))) };
}

/** The existing replay does not read `known_to`; the reader does. Its answer decides membership. */
function withoutSuperseded(replay, records) {
  const memberIds = replay.member_ids.filter((token) => records.has(token));
  const superseded = replay.member_ids.length - memberIds.length;
  if (superseded === 0) return replay;
  // Reasons are listed in name order, and every reason of the existing replay comes before this one.
  const exclusions = [...replay.exclusions, { reason: "superseded", count: superseded }];
  return { ...replay, member_ids: memberIds, member_ids_digest: sha256(memberIds.join("\n")), exclusions };
}

const filterValues = (filter) => (Array.isArray(filter.value) ? filter.value : [filter.value]);
const inEndpointScope = (scopes, recordId) => scopes.every((filter) => filterValues(filter).includes(recordId));

/** Where one end of a relation is documented. The excerpt is named by digest, not copied. */
function citationReference(item, cite) {
  const place = Object.hasOwn(cite, "page") ? { page: cite.page } : { row: cite.row };
  return {
    token: item.token,
    endpoint: cite.endpoint,
    record_id: cite.endpoint === "out" ? item.out_id : item.in_id,
    source_url: cite.source_url,
    ...place,
    published_on: cite.published_on,
    excerpt_sha256: cite.content_sha256,
  };
}

const itemReferences = (item) => item.citations.map((cite) => citationReference(item, cite));

function citationReferences(replay, records) {
  const scopes = replay.query.filters.filter((filter) => filter.field === "endpoint_id");
  const all = replay.member_ids.flatMap((token) => itemReferences(records.get(token)));
  return {
    citations: all.filter((cite) => inEndpointScope(scopes, cite.record_id)),
    excluded_citations: all.filter((cite) => !inEndpointScope(scopes, cite.record_id))
      .map(({ token, endpoint }) => ({ token, endpoint, reason: "endpoint_filtered_out" })),
  };
}

/** Stable JSON body of a relation receipt. */
export function relationReplayReceiptJson(receipt) {
  return receipt?.schema === RELATION_REPLAY_RECEIPT_SCHEMA ? `${JSON.stringify(receipt, null, 2)}\n` : null;
}

function relationReceipt(base, held, cited) {
  // The offline recipe is left out: it does not know when a relation stopped being known.
  const { offline_recipe: _recipe, receipt_version: _version, ...shared } = base;
  return {
    ...shared,
    schema: RELATION_REPLAY_RECEIPT_SCHEMA,
    evidence: {
      release_content_sha256: held.generation.content_sha256,
      evidence_sha256: held.companion.content_sha256,
      method_version: held.companion.method_version,
    },
    ...cited,
  };
}

/** The replayed file must be the held release's own, also when the caller downloaded it. */
function replayedHeldRows(replay, held) {
  const [partition, ...others] = replay.release.partitions;
  return others.length === 0 && partition.sha256 === sha256(heldPartitionText(held));
}

/**
 * Turn a replay of a relation query into its receipt and reference. The
 * reference names the release, the query and both digests. Its `replay` part
 * is the reference an Investigation package already accepts, and its count is
 * the existing replay's: it still includes a relation the receipt lists as
 * superseded.
 */
export function relationReplayReceipt(state, replay, { path = null } = {}) {
  if (!replay?.ok) return refuse(replay?.reason ?? "replay_absent");
  const asked = relationReplayQuery(replay.query);
  if (!asked.ok) return asked;
  if (replay.grain.id !== RELATION_REPLAY_GRAIN.id || replay.grain.key !== RELATION_REPLAY_GRAIN.key) return refuse("query_grain_unsupported");
  const held = heldRelease(state, replay.query.release_id);
  if (!held) return refuse("release_not_retained");
  if (!replayedHeldRows(replay, held)) return refuse("partition_not_from_held_release");
  const evidence = readEvidence(state, held, replay);
  if (!evidence.ok) return evidence;
  const population = withoutSuperseded(replay, evidence.records);
  const page = { path: path ?? new URL(replay.dataset.landing_path, SITE).pathname, sha256 };
  const base = researchReplayReceipt(population, page);
  const counted = researchReplayReceipt(replay, page);
  if (!base || !counted) return refuse("package_too_large", { limit: MAX_RESEARCH_PACKAGE_BYTES });
  const receipt = relationReceipt(base, held, citationReferences(population, evidence.records));
  const bytes = Buffer.byteLength(relationReplayReceiptJson(receipt));
  if (bytes > MAX_RESEARCH_PACKAGE_BYTES) return refuse("package_too_large", { limit: MAX_RESEARCH_PACKAGE_BYTES, required: bytes });
  const compact = researchReplayReference(counted);
  if (!compact) return refuse("reference_too_long");
  return {
    ok: true,
    receipt,
    reference: {
      schema: RELATION_REPLAY_REFERENCE_SCHEMA,
      replay: compact,
      release_content_sha256: held.generation.content_sha256,
      evidence_sha256: held.companion.content_sha256,
    },
  };
}

/**
 * The compact part of either reference shape. A package carries the compact
 * part alone; its release digest still covers both halves.
 */
function compactReference(value) {
  if (value?.schema === RESEARCH_REPLAY_REFERENCE_SCHEMA) return value;
  if (value?.schema !== RELATION_REPLAY_REFERENCE_SCHEMA || extraKey(value, REFERENCE_FIELDS)) return null;
  return value.replay ?? null;
}

/** The first way a rebuilt reference differs from the one that was given. */
function referenceDifference(given, compact, rebuilt) {
  if (given !== compact && given.release_content_sha256 !== rebuilt.release_content_sha256) return "release_content_digest_mismatch";
  if (given !== compact && given.evidence_sha256 !== rebuilt.evidence_sha256) return "evidence_digest_mismatch";
  return compact.scoped_href === rebuilt.replay.scoped_href ? null : "reference_tampered";
}

/**
 * Rebuild the receipt a reference stands for. The existing check settles
 * tampering, licensing, availability and the population.
 */
export function verifyRelationReplayReference(state, datasetEntry, value) {
  const compact = compactReference(value);
  if (!compact) return refuse("reference_invalid");
  const partitions = relationReplayPartitions(state, datasetEntry, compact.release_id);
  const checked = verifyResearchReplayReference(compact, datasetEntry, partitions, { sha256 });
  if (!checked.ok) {
    const unheld = checked.reason === "partition_missing" && !heldRelease(state, compact.release_id);
    return unheld ? refuse("release_not_retained") : checked;
  }
  // A page that moved since the reference was made does not change what it cites.
  const rebuilt = relationReplayReceipt(state, checked.replay, { path: new URL(compact.scoped_href, SITE).pathname });
  if (!rebuilt.ok) return rebuilt;
  const reason = referenceDifference(value, compact, rebuilt.reference);
  return reason ? refuse(reason) : rebuilt;
}
