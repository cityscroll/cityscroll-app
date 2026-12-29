/**
 * Research reads that carry the cited evidence behind each public relation.
 *
 * The Data release has two halves. The research release holds the dated rows;
 * the evidence projection holds, for each token those rows carry, the two
 * public citations that support it. This module accepts both halves together
 * or neither, keeps them together through refresh and rollback, and hands a
 * read the evidence for the rows on its own page and no other.
 *
 * site/research_reads.mjs still answers the question: release, date,
 * direction, scope and cursor mean what they mean there. A read outside the
 * families of contracts/relation_evidence.v1.json passes through unchanged.
 *
 * This runs at build time or on a server. It loads the contract and the
 * validator from the repository, so no browser module may import it, and
 * site/_config.yml keeps it out of the published site.
 *
 * A digest shows that the bytes are the ones Data declared. It does not show
 * who sent them; the caller must take both halves from a trusted input.
 * Evidence states what two sources say. It does not establish that a request
 * was fulfilled, or that one record caused another.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";

import {
  RESEARCH_ATTACHMENT_KEY,
  attachResearchProjection,
  emptyResearchReadState,
  readResearchProjection,
  refreshResearchReads,
  rollbackResearchReads,
} from "./research_reads.mjs";
import { loadEvidenceContract, validateRelationEvidence } from "../tools/relations_handoff.mjs";

export const RELATION_READ_STATE_SCHEMA = "cityscroll.relation_read_state.v1";
export const RELATION_ATTACHMENT_SCHEMA = "cityscroll.relation_evidence_attachment.v1";

const loaded = loadEvidenceContract(join(import.meta.dirname, ".."));
if (!loaded.ok) throw new Error(`The relation evidence contract cannot be read: ${loaded.reason}`);
const CONTRACT = loaded.contract;

export const RELATION_FAMILIES = Object.freeze([...new Set(Object.values(CONTRACT.kinds))]);

/** Row fields the two directions of one relation must share, beyond those the evidence validator compares. */
const PAIRED_ROW_FIELDS = Object.freeze(["effective_to", "known_to", "version", "source_id", "root_id"]);

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const isRelationFamily = (id) => RELATION_FAMILIES.includes(id);
const refuse = (reason, detail = {}) => ({ ok: false, reason, ...detail });

/** The first key of a value that its counterpart in the contract's example release does not have. */
function unlistedKey(name, value, example) {
  const extra = Object.keys(value ?? {}).find((key) => !Object.hasOwn(example, key));
  return extra === undefined ? null : `${name}${extra}`;
}

/**
 * The first release field outside the published shape. The contract's example
 * release is that shape. Row fields are refused by the research reader itself.
 */
function unlistedReleaseField(release) {
  const example = CONTRACT.vector.release;
  const [family] = example.families;
  return unlistedKey("", release, example)
    ?? unlistedKey("history/", release.history, example.history)
    ?? unlistedKey("vintage/", release.vintage, example.vintage)
    ?? unlistedKey("verification/", release.verification, example.verification)
    ?? release.families.map((entry) => unlistedKey("families/", entry, family)).find(Boolean)
    ?? release.families.map((entry) => unlistedKey("families/coverage/", entry.coverage, family.coverage)).find(Boolean)
    ?? null;
}

function pairDifference(item, rowsById) {
  const [left, right] = item.row_ids.map((id) => rowsById.get(id));
  return PAIRED_ROW_FIELDS.find((field) => left[field] !== right[field]) ?? null;
}

function frozenEvidence(item) {
  return Object.freeze({
    ...item,
    row_ids: Object.freeze([...item.row_ids]),
    citations: Object.freeze(item.citations.map((cite) => Object.freeze({ ...cite }))),
  });
}

const isStanding = (row, knowledgeThrough) => row.known_to === null || row.known_to > knowledgeThrough;

/**
 * Check the evidence half against a release the research reader has admitted,
 * and index it by token. Nothing is kept unless every check holds. A release
 * with none of the contract's families and no projection has no evidence half.
 */
function admitCompanion(release, projection) {
  if (projection == null && !release.families.some((family) => isRelationFamily(family.id))) {
    return { ok: true, companion: null };
  }
  const field = unlistedReleaseField(release);
  if (field) return refuse("release_field_not_published", { field });
  const checked = validateRelationEvidence(projection, release, CONTRACT);
  if (!checked.ok) return checked;
  const rows = release.rows.filter((row) => isRelationFamily(row.family));
  // Each record names its own two rows, so any further row borrows a citation.
  if (rows.length !== projection.evidence.length * 2) {
    return refuse("row_not_in_evidence", { required: projection.evidence.length * 2, rows: rows.length });
  }
  const rowsById = new Map(rows.map((row) => [row.row_id, row]));
  const differences = projection.evidence.map((item) => pairDifference(item, rowsById));
  const unpaired = differences.findIndex((difference) => difference !== null);
  if (unpaired >= 0) return refuse("evidence_pair_mismatch", { evidence: unpaired, field: differences[unpaired] });
  const through = release.vintage.knowledge_through;
  return {
    ok: true,
    companion: Object.freeze({
      release_id: release.release_id,
      method_version: projection.method_version,
      content_sha256: projection.verification.content_sha256,
      records: new Map(projection.evidence.map((item) => [item.token, frozenEvidence(item)])),
      standing: new Set(rows.filter((row) => isStanding(row, through)).map((row) => row.value)),
    }),
  };
}

function relationState(reads, active, previous, withdrawn) {
  return Object.freeze({ schema: RELATION_READ_STATE_SCHEMA, reads, active, previous, withdrawn });
}

/** No verified release. Every read against it is refused. */
export function emptyRelationReadState() {
  return relationState(emptyResearchReadState(), null, null, new Set());
}

const currentState = (state) => (state?.schema === RELATION_READ_STATE_SCHEMA ? state : emptyRelationReadState());

function servingRelease({ reads: { active } }) {
  return active ? { release_id: active.release_id, vintage: active.vintage, row_count: active.row_count } : null;
}

/** The research reader's own refused read, with a reason only this module can give. */
function withdrawnRefusal(current) {
  const refused = readResearchProjection(emptyResearchReadState());
  return { ...refused, status: "refused", reason: "evidence_withdrawn", serving: servingRelease(current) };
}

/** Keep both halves of the last verified release and record why a newer one was refused. */
function keepPrior(current, receipt, refused) {
  const { ok: _ok, reason, ...detail } = refused;
  const candidate = receipt.candidate_release_id;
  const reads = current.reads.active
    ? Object.freeze({ ...current.reads, refusal: Object.freeze({ reason, candidate_release_id: candidate }) })
    : current.reads;
  return {
    state: Object.freeze({ ...current, reads }),
    receipt: { ...receipt, status: "refused", reason, serving: servingRelease(current), detail },
  };
}

/**
 * Offer both halves of a candidate release. Either both become active or the
 * last verified pair keeps serving with its own vintage.
 *
 * A token the outgoing release held and the new one no longer supports is
 * withdrawn. A refused candidate withdraws nothing, because it is not verified.
 */
export function refreshRelationReads(state, { release, projection } = {}) {
  const current = currentState(state);
  const step = refreshResearchReads(current.reads, release, { sha256 });
  if (step.receipt.status === "refused") {
    return { state: Object.freeze({ ...current, reads: step.state }), receipt: { ...step.receipt, detail: {} } };
  }
  if (step.receipt.status === "unchanged" && projection?.release_id === current.active?.release_id
    && projection?.verification?.content_sha256 === current.active?.content_sha256) {
    return { state: current, receipt: { ...step.receipt, detail: {} } };
  }
  const admitted = admitCompanion(release, projection);
  if (!admitted.ok) return keepPrior(current, step.receipt, admitted);
  // One release has one evidence half. A second one needs a new release.
  if (step.receipt.status === "unchanged") return keepPrior(current, step.receipt, refuse("evidence_changed_for_release"));
  const { companion } = admitted;
  const outgoing = [...(current.active?.records.keys() ?? [])];
  const withdrawn = new Set(outgoing.filter((token) => !companion?.standing.has(token)));
  return {
    state: relationState(step.state, companion, current.active, withdrawn),
    receipt: { ...step.receipt, detail: {} },
  };
}

/** Return both halves to the previous release. Evidence withdrawn since then stays withdrawn. */
export function rollbackRelationReads(state) {
  const current = currentState(state);
  const step = rollbackResearchReads(current.reads);
  if (step.receipt.status !== "rolled_back") return { state: current, receipt: step.receipt };
  return { state: relationState(step.state, current.previous, null, current.withdrawn), receipt: step.receipt };
}

/**
 * Count relations and the independent roots behind them across any reads. The
 * two directions of a relation are one relation, and sources that share a root
 * are one root.
 */
export function countRelations(reads) {
  const rows = reads.flatMap((read) => read.rows);
  return {
    relations: new Set(rows.map((row) => row.value)).size,
    independent_roots: new Set(rows.map((row) => row.root_id)).size,
  };
}

/**
 * Answer one research question and, for a relation family, return the evidence
 * for the rows on that page.
 *
 * Which rows are known and effective at the cut is the research reader's
 * decision. A row an earlier release still shows as standing, but whose
 * evidence was withdrawn later, refuses the page so the caller starts again
 * on the active release.
 */
export function readRelationProjection(state, query, options = {}) {
  const current = currentState(state);
  const read = readResearchProjection(current.reads, query, options);
  if (!read.ok || !isRelationFamily(read.cut.family)) return { read, evidence: null };
  const companion = [current.active, current.previous].find((held) => held?.release_id === read.release.release_id);
  const through = read.freshness.knowledge_through;
  if (read.rows.some((row) => current.withdrawn.has(row.value) && isStanding(row, through))) {
    return { read: withdrawnRefusal(current), evidence: null };
  }
  return {
    read,
    evidence: {
      schema: RELATION_ATTACHMENT_SCHEMA,
      method_version: companion.method_version,
      content_sha256: companion.content_sha256,
      ...countRelations([read]),
      records: Object.fromEntries(read.rows.map((row) => [row.value, companion.records.get(row.value)])),
    },
  };
}

/**
 * Attach a read to an existing payload through the research extension. For a
 * relation family the extension gains one key, `evidence`, whose records are
 * keyed by the token in each row's value. Any other read attaches exactly the
 * bytes it did before.
 */
export function attachRelationProjection(payload, { read, evidence }, { surface } = {}) {
  const attached = attachResearchProjection(payload, read, { surface });
  if (!evidence) return attached;
  return { ...attached, [RESEARCH_ATTACHMENT_KEY]: { ...attached[RESEARCH_ATTACHMENT_KEY], evidence } };
}
