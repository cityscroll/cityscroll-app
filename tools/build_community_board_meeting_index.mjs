#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  fetchCommunityBoardSource,
  normalizeObservedReceipt,
  COMMUNITY_BOARD_SOURCE_RECORD_SCHEMA,
  sourceAdapterContract,
  communityBoardSourceAdapterId,
  evaluateBoardSourceAcquisitionInvariants,
} from "../site/community_board_source_adapters.mjs";
import { assertCalendarReaderReady, readCalendarPdf, summarizeScannedCalendarReads } from "./lib/pdf_calendar_text.mjs";
import { normalizeCommunityBoardMeeting } from "../site/meeting_object_contract.mjs";
import {
  attachMeetingDocuments,
  MEETING_DOCUMENT_SCHEMA,
} from "../site/meeting_document.mjs";
import { buildCommunityBoardInstitutionEdges } from "../site/community_board_institution_edges.mjs";
import { buildCommunityBoardMeetingIndexShardArtifacts } from "../site/community_board_meeting_index_shards.mjs";
import { readCommunityBoardMeetingIndex } from "./lib/community_board_meeting_index_io.mjs";
import { readRetainedCommunityBoardSnapshots } from "./acquire_community_board_retained_snapshot.mjs";
import { classifyCommunityBoardConveningBody } from "../site/community_board_full_board_lens.mjs";
import { dedupeSharedMeetingRows } from "../site/shared_meeting_read_model.mjs";
import { BOARD_WALLS, unreadableBoardFaults } from "../site/community_board_reads.mjs";
import {
  knownLinkedEventUrlsFromHearingContext,
  publisherIdentityOf,
  unionRetainedMeetingDetailRecords,
} from "../site/community_board_retained_meeting_details.mjs";

const ROOT = join(import.meta.dirname, "..");
const INVENTORY = join(ROOT, "site/data/non_council_outcome_sources/board_source_inventory.json");
const REGISTRY = join(ROOT, "site/data/non_council_outcome_sources/source_registry.json");
const COMMITTEE_REGISTRY = join(ROOT, "site/data/non_council_outcome_sources/community_board_committees.json");
const HEARING_CONTEXT = join(ROOT, "site/data/community_board_hearing_context.json");
const OUTPUT = join(ROOT, "site/data/community_board_meeting_index.json");
const SHARD_DIR = join(ROOT, "site/data/community_board_meeting_index");
const MEETING_GEOGRAPHY_BACKFILL_DIR = join(ROOT, "site/data/meeting-geography-backfill");
const INDEX_SCHEMA = "cityscroll.community_board_meeting_index.v1";
const JOIN_SCHEMA = "cityscroll.community_board_source_join.v1";
const JOIN_METHOD = "exact_board_date_publisher_identifier";

/**
 * Load compact memberships stamped by the meeting-geography backfill so newly
 * acquired board rows reuse the same precomputed parcel joins.
 */
export function loadMeetingGeographyMembershipIndex(publicDir = MEETING_GEOGRAPHY_BACKFILL_DIR) {
  const outcomesPath = join(publicDir, "per-id-outcomes.json");
  if (!existsSync(outcomesPath)) return new Map();
  try {
    const document = JSON.parse(readFileSync(outcomesPath, "utf8"));
    const map = new Map();
    for (const outcome of document?.outcomes || []) {
      if (!outcome?.meeting_id || !Array.isArray(outcome.memberships) || !outcome.memberships.length) {
        continue;
      }
      map.set(String(outcome.meeting_id), outcome.memberships);
    }
    return map;
  } catch {
    return new Map();
  }
}
const SOURCE_STATES = Object.freeze([
  "indexed",
  "checked-empty",
  "unsupported-format",
  "unavailable",
  "stale",
  "not-yet-checked",
]);
const SOURCE_ROLES = ["upcoming_meetings", "minutes"];
export const COMMUNITY_BOARD_SOURCE_STATES = SOURCE_STATES;

function readJson(path) { return JSON.parse(readFileSync(path, "utf8")); }
function readHearingContext(path = HEARING_CONTEXT) {
  if (!existsSync(path)) return { boards: [] };
  try {
    return readJson(path);
  } catch {
    return { boards: [] };
  }
}
function writeJson(path, value) { writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); }
function currentCodeRevision() {
  try {
    return process.env.CITYSCROLL_CODE_REVISION
      || execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim()
      || "unknown";
  } catch {
    return "unknown";
  }
}
function writeIndex(index) {
  const artifacts = buildCommunityBoardMeetingIndexShardArtifacts(index);
  mkdirSync(SHARD_DIR, { recursive: true });
  for (const entry of readdirSync(SHARD_DIR, { withFileTypes: true })) {
    if (entry.isFile() && /^shard-\d+\.json$/.test(entry.name)) rmSync(join(SHARD_DIR, entry.name));
  }
  writeJson(OUTPUT, artifacts.manifest);
  artifacts.shards.forEach((shard, index) => writeJson(join(SHARD_DIR, `shard-${String(index).padStart(3, "0")}.json`), shard));
}
function clean(value, max = 500) { return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max); }
function boardCommunityDistrict(board) {
  const match = clean(board?.id).match(/^([a-z]+)-cb-(\d{2})$/i);
  if (!match) return null;
  const prefix = { bronx: "X", brooklyn: "K", manhattan: "M", queens: "Q", "staten-island": "R" }[match[1].toLowerCase()];
  return prefix ? `${prefix}${match[2]}` : null;
}

export function extractExplicitCommitteeFromTitle(title) {
  const raw = clean(title, 300);
  if (!raw) return null;
  // Plural "committees" signals a joint or multi-committee meeting; do not collapse to one body.
  if (/\bcommittees\b/i.test(raw)) return null;
  if (/\bfull\s+board\b/i.test(raw) && !/\bexecutive\s+committee\b/i.test(raw)) return null;

  const cleaned = raw
    .replace(/^(?:CANCELED|CANCELLED|RESCHEDULED|POSTPONED)\s*[:–—-]\s*/i, "")
    .replace(/^(?:(?:Manhattan|Brooklyn|Bronx|Queens|Staten\s+Island)\s+)?CB\s*\d+\s*(?:[:–—-]\s*|\s+)/i, "")
    .replace(/^Public\s+Hearing(?:\s+on\b[^&]+?)?\s*(?:&|and|\+)\s*/i, "");

  // Publisher pattern: "Committee Meeting: Arts and Culture" or "Committee Meeting – Public Safety"
  const colonMatch = cleaned.match(/^Committee\s+Meeting\s*[:–—-]\s*(.+?)$/i);
  if (colonMatch) {
    const body = colonMatch[1]
      .replace(/\s*[:–—-]\s*(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d+.*$/i, "")
      .replace(/\s+/g, " ")
      .replace(/^[-:–—,\s]+|[-:–—,\s]+$/g, "")
      .trim();
    if (!body || /\bPublic\s+Hearing\b/i.test(body)) return null;
    return /\bCommittee$/i.test(body) ? body : `${body} Committee`;
  }

  const match = cleaned.match(/^([A-Za-z0-9,&/()'"\u2018\u2019\-.\s]{2,110}?\bCommittee)\b/i);
  if (!match) return null;
  const name = match[1]
    .replace(/\s+/g, " ")
    .replace(/^[-:–—,\s]+|[-:–—,\s]+$/g, "")
    .trim();
  if (!name || /^Committee$/i.test(name) || /\bPublic\s+Hearing\b/i.test(name)) return null;
  return name;
}

export function classifyCommunityBoardProceedingForm(record) {
  const existing = clean(record?.proceeding_form, 60).toLowerCase();
  if (existing === "public_hearing" || existing === "special_meeting" || existing === "meeting") {
    return existing;
  }
  const title = clean(record?.title, 300);
  if (/\bpublic\s+hearings?\b/i.test(title)) return "public_hearing";
  if (/\bspecial\s+(?:board\s+|committee\s+|general\s+board\s+)?meeting\b/i.test(title)) {
    return "special_meeting";
  }
  if (record?.record_kind === "event") return "meeting";
  return null;
}

export function classifyCommunityBoardDocumentKind(record) {
  const existing = clean(record?.document_kind, 60).toLowerCase();
  if (existing) return existing;
  if (record?.record_kind !== "document") return null;
  const evidence = [
    record?.source_record_id,
    record?.record_id,
    record?.document_url,
    record?.record_url,
    record?.source_url,
    record?.title,
  ].filter(Boolean).join(" ");
  const hasAgenda = /\bagenda\b/i.test(evidence);
  const hasMinutes = /\bminutes\b/i.test(evidence);
  if (hasAgenda && hasMinutes) return "agenda_and_minutes";
  if (hasAgenda) return "agenda";
  if (hasMinutes) return "minutes";
  return "document";
}

function committeeFromRecord(record) {
  if (record?.committee?.name) return record.committee;
  if (record?.convening_body_id && record?.convening_body_label) {
    return {
      name: record.convening_body_label,
      href: record.committee?.url || null,
      publisher_identifier: record.convening_body_publisher_identifier || null,
    };
  }
  const titleCommittee = extractExplicitCommitteeFromTitle(record?.title);
  if (titleCommittee) {
    return {
      name: titleCommittee,
      href: null,
      publisher_identifier: null,
      source: "publisher_title",
    };
  }
  return null;
}
function sourceDescriptors(inventory, registry, retainedSnapshots = new Map()) {
  const boardNames = new Map((registry.sources || [])
    .filter((row) => row.body_type === "community_board")
    .map((row) => [row.body_id, row.name]));
  return (inventory.boards || []).flatMap((board) => {
    return SOURCE_ROLES.map((role) => {
      const source = role === "upcoming_meetings" ? board.upcoming : board.minutes;
      const retained = retainedSnapshots.get(`${board.id}:${role}`) || null;
      return {
        ...(source || {}),
        role,
        source_role: role,
        board_id: board.id,
        body_id: board.id,
        body_name: boardNames.get(board.id) || board.name,
        retained_snapshot: retained,
      };
    });
  });
}

/**
 * A retained snapshot stands in for the publisher fetch this build cannot make.
 * It carries the publisher's own records, the capture that holds them and the
 * time that capture was taken, so the role is read rather than skipped and the
 * observation date downstream is the capture's, never the build's.
 */
function retainedSnapshotResult(descriptor) {
  const snapshot = descriptor?.retained_snapshot;
  if (!snapshot) return null;
  return {
    records: (snapshot.source_records || []).map((record) => ({ ...record })),
    receipt: snapshot.observed_receipt,
  };
}

function retainedSnapshotProvenance(descriptor) {
  const snapshot = descriptor?.retained_snapshot;
  if (!snapshot?.retention) return null;
  return {
    service: snapshot.retention.service,
    service_name: snapshot.retention.service_name,
    snapshot_url: snapshot.retention.snapshot_url,
    captured_at: snapshot.retention.captured_at,
    content_sha256: snapshot.retention.content_sha256,
    retention_reason: snapshot.retention_reason || null,
  };
}

function sourceReceipt(descriptor, observedAt, result = null) {
  if (result?.receipt) return result.receipt;
  return normalizeObservedReceipt({
    observed_at: observedAt,
    status: "unknown",
    fetch_status: descriptor.verification?.fetchability === "browser_required" ? "browser-required" : null,
    // A source the publisher serves only to an interactive browser was never
    // "not checked": the build declined to read it for a stated reason, and a
    // reader deserves that reason rather than an unexplained blank.
    reason: descriptor.verification?.fetchability === "browser_required"
      ? "source_serves_browsers_only"
      : (descriptor.url ? "source_not_checked" : "no_explicit_source_observed"),
    parser: communityBoardSourceAdapterId(descriptor),
  }, descriptor);
}

function sourceState(descriptor, result, records, observedAt) {
  if (!descriptor.url) return "not-yet-checked";
  if (!sourceAdapterContract(descriptor)) return "unsupported-format";
  if (descriptor.status === "stale" || descriptor.verification?.status === "stale") return "stale";
  if (descriptor.verification?.fetchability === "browser_required" && !descriptor.retained_snapshot) return "unavailable";
  const receipt = result?.receipt || {};
  if (receipt.reason === "source_stale") return "stale";
  if (receipt.status !== "ok") return "unavailable";
  const expectedKind = descriptor.source_role === "minutes" ? "document" : "event";
  const materialized = records.filter((record) => record.record_kind === expectedKind && record.record_id && record.date);
  return materialized.length ? "indexed" : "checked-empty";
}

export { sourceState as classifyCommunityBoardSourceRole };

/** The day a source was last read successfully. A failed attempt leaves the earlier day standing. */
function lastReadAt(receipt, previous) {
  return receipt.status === "ok" ? receipt.observed_at : previous?.last_read_at ?? null;
}

/** The latest anti-bot page met here. A successful reading ends it; any other failure proves nothing. */
function measuredWall(receipt, previous) {
  if (receipt.status === "ok") return null;
  if (!BOARD_WALLS[receipt.reason]) return previous?.wall ?? null;
  return { measured_at: receipt.observed_at, fetch_status: receipt.fetch_status || null, reason: receipt.reason };
}

function previousRoleReceipt(index, descriptor) {
  const held = (index?.receipts || []).find((row) => (
    row.board_id === descriptor.board_id && row.role === descriptor.source_role && row.source_url === (descriptor.url || null)));
  if (!held || "last_read_at" in held) return held || null;
  // An index written before this date was kept still says when each held record was seen.
  const seen = (index.source_records_by_board?.[descriptor.board_id] || [])
    .filter((record) => record.source_role === descriptor.source_role && record.observed_receipt?.status === "ok")
    .map((record) => record.observed_receipt.observed_at).sort().at(-1);
  return { ...held, last_read_at: held.observed_receipt?.status === "ok" ? held.observed_receipt.observed_at : seen ?? null };
}

function sourceRoleReceipt(descriptor, result, records, observedAt, { previous = null, attempt = null } = {}) {
  const receipt = sourceReceipt(descriptor, observedAt, result);
  const state = sourceState(descriptor, result, records, observedAt);
  const materialized = records.filter((record) => (
    (descriptor.source_role === "minutes" ? record.record_kind === "document" : record.record_kind === "event")
      && record.record_id && record.date
  ));
  const invariants = evaluateBoardSourceAcquisitionInvariants({
    receipt,
    records,
    role: descriptor.source_role,
  });
  return {
    board_id: descriptor.board_id,
    role: descriptor.source_role,
    source_url: descriptor.url || null,
    adapter: communityBoardSourceAdapterId(descriptor),
    state,
    state_reason: receipt.reason || (state === "checked-empty" ? "no_explicit_records" : null),
    observed_receipt: receipt,
    retained_snapshot: retainedSnapshotProvenance(descriptor),
    last_read_at: lastReadAt(receipt, previous),
    wall: measuredWall(attempt || receipt, previous),
    inventory_receipt: descriptor.verification || null,
    record_count: records.length,
    materialized_record_count: materialized.length,
    // Presence and population stay separate so a 200 with nothing extractable
    // cannot pass as healthy on status alone.
    acquisition_invariants: invariants,
  };
}

/** Boards whose shortfall this repair owns; both invariants must hold. */
export const BOARD_MEETING_ACQUISITION_PRESENCE_POPULATION_BOARDS = Object.freeze([
  "bronx-cb-06",
  "bronx-cb-08",
  "manhattan-cb-02",
  "manhattan-cb-04",
  "manhattan-cb-10",
  "manhattan-cb-11",
  "manhattan-cb-12",
]);

/**
 * Assert presence and population for named board sources on an acquisition pass.
 * Every receipt still carries both readings; this gate fails closed for the
 * boards whose silent-empty responses previously hid the largest shortfall.
 *
 * A transport failure that retains last-known-good meetings is not that failure
 * mode: presence records the failed attempt, population records the retained
 * rows, and the index already discloses source_refresh=unavailable. Blocking
 * the whole refresh on that honest pair freezes production freshness while the
 * resident surface still has meetings to show.
 */
export function assertBoardSourceAcquisitionInvariants(receipts = [], {
  requiredBoardIds = BOARD_MEETING_ACQUISITION_PRESENCE_POPULATION_BOARDS,
  role = "upcoming_meetings",
} = {}) {
  const required = new Set(requiredBoardIds);
  const findings = [];
  for (const receipt of receipts) {
    if (role && receipt.role !== role) continue;
    if (!required.has(receipt.board_id)) continue;
    const invariants = receipt.acquisition_invariants || evaluateBoardSourceAcquisitionInvariants({
      receipt: receipt.observed_receipt,
      records: (receipt.materialized_record_count > 0)
        ? [{ record_kind: role === "minutes" ? "document" : "event", record_id: "materialized", date: "1970-01-01" }]
        : [],
      role: receipt.role || role,
    });
    const retainedPrevious = Number(receipt.retained_previous_records || 0) > 0;
    const honestRetain = !invariants.presence?.ok
      && invariants.population?.ok
      && retainedPrevious;
    if (honestRetain) continue;
    if (!invariants.presence?.ok || !invariants.population?.ok) {
      findings.push({
        board_id: receipt.board_id,
        role: receipt.role,
        presence: invariants.presence,
        population: invariants.population,
      });
    }
  }
  for (const boardId of required) {
    if (!receipts.some((receipt) => receipt.board_id === boardId && (!role || receipt.role === role))) {
      findings.push({
        board_id: boardId,
        role,
        presence: { ok: false, reason: "receipt_missing" },
        population: { ok: false, extractable_count: 0 },
      });
    }
  }
  if (findings.length) {
    const detail = findings.map((row) => (
      `${row.board_id}:${row.role} presence=${row.presence?.ok} population=${row.population?.ok}`
    )).join("; ");
    throw new Error(`board source acquisition invariants failed: ${detail}`);
  }
  return { ok: true, checked: required.size };
}

const BOARD_COVERAGE_STATES = Object.freeze(["indexed", "checked-empty", "unreadable", "not-registered"]);
export const COMMUNITY_BOARD_COVERAGE_STATES = BOARD_COVERAGE_STATES;

function boardCoverageState(sourceState) {
  if (sourceState === "indexed") return "indexed";
  if (sourceState === "checked-empty") return "checked-empty";
  if (sourceState === "unavailable" || sourceState === "stale" || sourceState === "unsupported-format") {
    return "unreadable";
  }
  return "not-registered";
}

/**
 * One coverage row per inventoried board, one entry per source role.
 *
 * The aggregate counts already say how much of the corpus is populated. They
 * cannot say why one named board is missing from it, so a question about that
 * board reads as though the lens holds no boards at all. These rows keep the
 * cases apart: a board whose source was read, a board whose source was read
 * and published nothing, a board whose published source could not be read, and
 * a board with no published source at all each keep their own state, reason,
 * source and observation date.
 */
function boardCoverageRows(inventory, receipts, materializedRows) {
  const receiptsByBoard = new Map();
  for (const receipt of receipts) {
    if (!receiptsByBoard.has(receipt.board_id)) receiptsByBoard.set(receipt.board_id, []);
    receiptsByBoard.get(receipt.board_id).push(receipt);
  }
  const meetingCounts = new Map();
  for (const row of materializedRows) {
    meetingCounts.set(row.board_id, (meetingCounts.get(row.board_id) || 0) + 1);
  }
  const roleCoverage = (boardReceipts, role) => {
    const receipt = boardReceipts.find((row) => row.role === role) || null;
    return {
      state: boardCoverageState(receipt?.state),
      source_role_state: receipt?.state || "not-yet-checked",
      reason: receipt?.state_reason || null,
      source_url: receipt?.source_url || null,
      observed_at: receipt?.observed_receipt?.observed_at || null,
      last_read_at: receipt?.last_read_at ?? null,
      wall: receipt?.wall ?? null,
      record_count: receipt?.materialized_record_count ?? 0,
      retained_snapshot: receipt?.retained_snapshot || null,
    };
  };
  return (inventory.boards || []).map((board) => {
    const boardReceipts = receiptsByBoard.get(board.id) || [];
    return {
      board_id: board.id,
      board_name: board.name,
      borough: board.borough,
      community_district: boardCommunityDistrict(board),
      meeting_record_count: meetingCounts.get(board.id) || 0,
      meetings: roleCoverage(boardReceipts, "upcoming_meetings"),
      minutes: roleCoverage(boardReceipts, "minutes"),
    };
  }).sort((left, right) => left.board_id.localeCompare(right.board_id));
}

function assertNoDuplicatePublisherIdentifiers(records) {
  const seen = new Map();
  for (const record of records) {
    const identifier = record.publisher_identifier || record.source_record_id || record.record_id;
    if (!identifier) continue;
    const key = `${record.board_id || record.body_id}:${record.source_role || "unknown"}:${identifier}`;
    const previous = seen.get(key);
    if (previous) {
      if (previous.record_url && previous.record_url === record.record_url) continue;
      throw new Error(`duplicate publisher identifier within board: ${key} (${previous.source_url} and ${record.source_url})`);
    }
    seen.set(key, record);
  }
}

function rootCauseReceipts({ allRecords, materializedRows, receipts, codeRevision }) {
  const roleReceipt = receipts.find((receipt) => (
    receipt.board_id === "brooklyn-cb-15" && receipt.role === "upcoming_meetings"
  ));
  if (!roleReceipt) return [];
  const candidates = allRecords
    .filter((record) => record.board_id === "brooklyn-cb-15" && record.source_role === "upcoming_meetings")
    .sort((left, right) => String(left.date).localeCompare(String(right.date)));
  const record = candidates.at(-1) || null;
  const row = record
    ? materializedRows.find((candidate) => candidate.source_record_id === record.source_record_id) || null
    : null;
  const conveningBody = row ? classifyCommunityBoardConveningBody(row) : "unknown";
  return [{
    schema: "cityscroll.community_board_meeting_root_cause_receipt.v1",
    board_id: "brooklyn-cb-15",
    source_role: "upcoming_meetings",
    source_url: roleReceipt.source_url,
    source_hash: roleReceipt.observed_receipt?.content_sha256 || null,
    code_revision: codeRevision,
    adapter: roleReceipt.adapter,
    extracted_row: record ? {
      source_record_id: record.source_record_id || record.record_id,
      date: record.date,
      title: record.title,
      start_at: record.start_at,
      address: record.address,
      mode: record.mode || null,
      record_url: record.record_url || null,
    } : null,
    classification: {
      source_state: roleReceipt.state,
      extraction: record ? "indexed" : "empty",
      convening_body: conveningBody,
      corpus_answer: conveningBody === "full_board"
        ? "full_board_meeting"
        : "no_full_board_meeting_recorded",
    },
    diagnostic_assertions: [
      { stage: "original", adapter: "html_pdf_v1", outcome: "empty", record_count: 0 },
      { stage: "adapter_only", adapter: "nyc_official_calendar_v1", outcome: "malformed", record_count: 36 },
      {
        stage: "corrected",
        adapter: roleReceipt.adapter,
        outcome: record ? "valid" : "empty",
        record_count: roleReceipt.materialized_record_count,
      },
    ],
  }];
}

export function materializeCommunityBoardMeetingRow(record, board, observedAt, options = {}) {
  const sourceRecordId = record.source_record_id || record.record_id;
  const sourceUrl = record.record_url || record.source_url;
  const provenance = {
    schema: "cityscroll.community_board_meeting_provenance.v1",
    source_url: sourceUrl,
    source_record_id: sourceRecordId,
    source_index_url: record.source_url,
    observed_receipt: record.observed_receipt || null,
    adapter: record.observed_receipt?.parser || "html_pdf_v1",
  };
  const resolvedCommittee = committeeFromRecord(record);
  const meeting = normalizeCommunityBoardMeeting({
    source_record_id: sourceRecordId,
    record_id: record.record_id,
    publisher_identifier: record.publisher_identifier || sourceRecordId,
    title: record.title,
    event_date: record.start_at || record.date,
    event_end: record.end_at || null,
    source_url: sourceUrl,
    source_receipt: record.observed_receipt,
    meeting_origin: record.observed_receipt?.parser === "nyc_official_calendar_v1"
      ? "official_community_board_calendar"
      : "community_board_source_observed",
    board_id: board.id,
    venue: record.address || record.venue_name || record.location_components ? {
      name: record.venue_name || null,
      address: record.address || null,
      mode: record.mode || (record.address ? "in-person" : "not-stated"),
      components: record.location_components || null,
    } : null,
    location_components: record.location_components || null,
    location_wrapper: record.location_wrapper || null,
    incidental_location_addresses: record.incidental_location_addresses || [],
    agenda_subject_places: record.agenda_subject_places || [],
    participation: record.participation,
    committee: resolvedCommittee,
    description: record.description,
    meeting_documents: record.meeting_documents || [],
    search_text: record.search_text,
    source_entry_evidence: record.source_entry_evidence,
  });
  const institutionEdges = buildCommunityBoardInstitutionEdges([{
    // The join's publisher-identifier evidence must come from an identity the
    // publisher stated. An official-calendar entry has none, and the record id
    // we derive for it restates the board and the date the join already checks
    // separately; letting that stand in promoted an edge whose own row
    // published no publisher identifier at all.
    meeting: { ...meeting, publisher_identifier: record.publisher_identifier || null },
    source_record: record,
  }], {
    asOf: observedAt,
    committeeRegistry: options.committeeRegistry || {},
    sourceDescriptor: options.sourceDescriptor || {},
    registered: options.registered,
    conflictingRecords: options.conflictingRecords || [],
  });
  const committeeHost = institutionEdges.find((edge) => (
    edge?.relation === "hosts_meeting"
      && edge?.institution_refs?.committee_ref
  ));
  const institutionRefs = committeeHost
    ? { ...meeting.institution_refs, committee_ref: committeeHost.institution_refs.committee_ref }
    : meeting.institution_refs;
  const geographyMemberships = options.meetingGeographyMemberships instanceof Map
    ? options.meetingGeographyMemberships.get(meeting.meeting_id)
    : null;
  return {
    ...meeting,
    record_kind: record.record_kind,
    record_id: record.record_id,
    record_url: record.record_url,
    date: record.date,
    start_at: record.start_at || null,
    end_at: record.end_at || null,
    title: record.title,
    category: record.category,
    format: record.format,
    publisher_identifier: record.publisher_identifier,
    publisher_identifiers: record.publisher_identifiers,
    source_entry_evidence: record.source_entry_evidence || null,
    source_role: record.source_role || "upcoming_meetings",
    observed_receipt: record.observed_receipt,
    source_record_id: sourceRecordId,
    board_id: board.id,
    board_name: board.name || board.body_name || board.id,
    committee: meeting.committee,
    ...(resolvedCommittee?.source ? { committee_source: resolvedCommittee.source } : {}),
    proceeding_form: classifyCommunityBoardProceedingForm(record),
    description: meeting.description,
    participation: meeting.participation,
    meeting_documents: meeting.meeting_documents,
    short_title: meeting.title,
    start_date: record.source_refresh?.status === "unavailable"
      ? record.observed_receipt?.observed_at || null
      : observedAt,
    ...(record.source_refresh ? { source_refresh: record.source_refresh } : {}),
    ...(record.detail_retention ? { detail_retention: record.detail_retention } : {}),
    ...(record.collection_visibility ? { collection_visibility: record.collection_visibility } : {}),
    ...(record.timing_status ? { timing_status: record.timing_status } : {}),
    ...(record.text_source ? { text_source: record.text_source } : {}),
    ...(record.ocr_pages ? { ocr_pages: record.ocr_pages } : {}),
    ...(record.scan_reading ? { scan_reading: record.scan_reading } : {}),
    ...(record.reminder_eligible === false ? { reminder_eligible: false } : {}),
    ...(Array.isArray(geographyMemberships) && geographyMemberships.length
      ? { location_memberships: geographyMemberships }
      : {}),
    type_of_notice_description: record.category || "Board meeting",
    section_name: "Community Board Meetings",
    meeting_join: {
      schema: JOIN_SCHEMA,
      status: "unknown",
      official: false,
      reason: "no_city_record_notice",
      board_id: board.id,
      meeting_date: record.date,
      source_url: sourceUrl,
      source_record_id: sourceRecordId,
      join: { matched: false, method: JOIN_METHOD, reason: "no_city_record_notice" },
      provenance,
    },
    source_provenance: provenance,
    affected_area: {
      scope: "local",
      boroughs: [board.borough],
      community_boards: [board.id],
      community_districts: [boardCommunityDistrict(board)].filter(Boolean),
      neighborhoods: [],
      addresses: [],
    },
    // Exact typed subjects are the shared scope identity. They do not assert
    // that the board-to-meeting edge is published; that still requires the
    // receipt-backed join above.
    entity_refs_all: [institutionRefs.board_ref, institutionRefs.committee_ref, meeting.meeting_id].filter(Boolean),
    institution_refs: institutionRefs,
    institution_edges: institutionEdges,
  };
}

async function enrichEventRecord(record, descriptor, fetchImpl, observedAt) {
  const adapter = communityBoardSourceAdapterId(descriptor);
  if (!record?.record_url || adapter !== "html_pdf_v1") return record;
  const detail = await fetchCommunityBoardSource({
    ...descriptor,
    url: record.record_url,
    role: "event_detail",
    source_role: "event_detail",
    event_detail: true,
    meeting_key: record.record_id || record.publisher_identifier,
    meeting_date: record.date,
  }, { fetchImpl, observedAt });
  const event = detail.records.find((row) => row.record_kind === "event") || null;
  const meetingId = `meeting:community_board:${record.publisher_identifier || record.record_id}`;
  const documents = detail.records
    // Event pages also expose navigational links to other event pages. They
    // are source records, not meeting attachments; only publisher documents
    // with an explicit file identity enter the shared meeting object.
    .filter((row) => row.record_kind === "document" && /\.(?:pdf|docx?|rtf)(?:$|[?#])/i.test(row.record_url || row.document_id || ""))
    .map((row) => ({ ...row, meeting_key: meetingId, meeting_id: meetingId }));
  return {
    ...record,
    ...(event ? {
      title: event.title || record.title,
      address: event.address || record.address,
      venue_name: event.venue_name || record.venue_name,
      start_at: event.start_at || record.start_at,
      end_at: event.end_at || record.end_at,
      description: event.description || record.description,
      participation: event.participation || record.participation,
      committee: event.committee || record.committee,
    } : {}),
    meeting_documents: documents,
    detail_receipt: detail.receipt || null,
  };
}

function asOfDayFrom(observedAt) {
  const day = String(observedAt || "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
}

function previousUpcomingEvents(previousIndex, boardId, sourceUrl) {
  return (previousIndex?.source_records_by_board?.[boardId] || [])
    .filter((record) => record.board_id === boardId
      && (record.source_role || "upcoming_meetings") === "upcoming_meetings"
      && record.record_kind === "event"
      && record.observed_receipt?.status === "ok"
      && (!sourceUrl || !record.source_url || record.source_url === sourceUrl));
}

async function acquireKnownLinkedEventRecords({
  descriptor,
  knownLinked,
  currentIdentities,
  fetchImpl,
  observedAt,
  committeeRegistry,
}) {
  const acquired = [];
  for (const linked of knownLinked) {
    if (linked.board_id !== descriptor.board_id) continue;
    if (currentIdentities.has(linked.source_url)) continue;
    const detail = await fetchCommunityBoardSource({
      ...descriptor,
      url: linked.source_url,
      role: "event_detail",
      source_role: "event_detail",
      event_detail: true,
      meeting_key: linked.source_url,
      meeting_date: linked.meeting_date,
    }, { fetchImpl, observedAt, committeeRegistry });
    const event = detail.records.find((row) => row.record_kind === "event" && row.record_id && row.date);
    if (!event || detail.receipt?.status !== "ok") continue;
    const meetingId = `meeting:community_board:${event.publisher_identifier || event.record_id}`;
    const documents = detail.records
      .filter((row) => row.record_kind === "document" && /\.(?:pdf|docx?|rtf)(?:$|[?#])/i.test(row.record_url || row.document_id || ""))
      .map((row) => ({ ...row, meeting_key: meetingId, meeting_id: meetingId }));
    acquired.push({
      ...event,
      source_role: "upcoming_meetings",
      source_url: descriptor.url || event.source_url || linked.source_url,
      linked_from: linked.linked_from,
      meeting_documents: documents,
      detail_receipt: detail.receipt || null,
    });
  }
  return acquired;
}

async function retainMeetingDetailsForUpcomingRole({
  descriptor,
  records,
  previousIndex,
  knownLinked,
  fetchImpl,
  observedAt,
  committeeRegistry,
  preservePrevious,
}) {
  if (descriptor.source_role !== "upcoming_meetings" || preservePrevious) return records;
  const asOfDay = asOfDayFrom(observedAt);
  const currentIdentities = new Set(records.map((record) => publisherIdentityOf(record)).filter(Boolean));
  const knownLinkedRecords = await acquireKnownLinkedEventRecords({
    descriptor,
    knownLinked,
    currentIdentities,
    fetchImpl,
    observedAt,
    committeeRegistry,
  });
  for (const record of knownLinkedRecords) {
    currentIdentities.add(publisherIdentityOf(record));
  }
  const previousRecords = previousUpcomingEvents(previousIndex, descriptor.board_id, descriptor.url)
    .filter((record) => !currentIdentities.has(publisherIdentityOf(record)));
  return unionRetainedMeetingDetailRecords({
    currentRecords: records,
    knownLinkedRecords,
    previousRecords,
    asOfDay,
  });
}

export async function buildCommunityBoardMeetingIndex({
  fetchImpl = fetch,
  observedAt = new Date().toISOString(),
  inventory = readJson(INVENTORY),
  registry = readJson(REGISTRY),
  committeeRegistry = readJson(COMMITTEE_REGISTRY),
  retainedSnapshots = readRetainedCommunityBoardSnapshots(),
  previousIndex = existsSync(OUTPUT) ? readCommunityBoardMeetingIndex(OUTPUT) : null,
  hearingContext = readHearingContext(),
  codeRevision = currentCodeRevision(),
  meetingGeographyMemberships = loadMeetingGeographyMembershipIndex(),
} = {}) {
  const boardById = new Map((inventory.boards || []).map((board) => [board.id, board]));
  const descriptors = sourceDescriptors(inventory, registry, retainedSnapshots);
  const knownLinked = knownLinkedEventUrlsFromHearingContext(hearingContext);
  const byBoard = {};
  const sourceRecordsByBoard = {};
  const receipts = [];
  let fetched = 0;
  let eventDetailsFetched = 0;
  const allRecords = [];
  for (const sourced of descriptors) {
    const contract = sourceAdapterContract(sourced);
    const previous = previousRoleReceipt(previousIndex, sourced);
    // A copy from an archive stands only until its board can be read, so the board is asked once
    // each time. What it answers is recorded, and the copy keeps its own date.
    const attempt = sourced.retained_snapshot && contract && sourced.url
      ? await fetchCommunityBoardSource(sourced, { fetchImpl, observedAt, extractPdfText: readCalendarPdf, committeeRegistry })
      : null;
    const opened = attempt?.receipt?.status === "ok" && attempt.records.length > 0;
    const descriptor = opened ? { ...sourced, retained_snapshot: null, verification: { ...sourced.verification, fetchability: "machine_fetchable" } } : sourced;
    const retained = opened ? null : retainedSnapshotResult(descriptor);
    const shouldFetch = !retained
      && Boolean(descriptor.url)
      && Boolean(contract)
      && descriptor.verification?.fetchability !== "browser_required";
    const result = opened ? attempt : retained || (shouldFetch
      ? await fetchCommunityBoardSource(descriptor, {
        fetchImpl,
        observedAt,
        extractPdfText: readCalendarPdf,
        committeeRegistry,
      })
      : { records: [], receipt: sourceReceipt(descriptor, observedAt) });
    if (shouldFetch || attempt) fetched += 1;
    let records = result.records.map((record) => {
      const enriched = {
        ...record,
        source_role: descriptor.source_role,
        source_url: record.source_url || descriptor.url || null,
      };
      const documentKind = classifyCommunityBoardDocumentKind(enriched);
      return documentKind ? { ...enriched, document_kind: documentKind } : enriched;
    });
    // A failed publisher read is not evidence of an empty calendar. Retain
    // only this exact board/source/role's successful observations, including
    // their dates and attachments. The failed attempt gets its own receipt.
    const preservePrevious = !retained && contract && descriptor.url && result.receipt?.status !== "ok";
    if (preservePrevious) {
      records = (previousIndex?.source_records_by_board?.[descriptor.board_id] || [])
        .filter((record) => record.board_id === descriptor.board_id
          && record.source_role === descriptor.source_role
          && record.source_url === descriptor.url
          && record.observed_receipt?.status === "ok")
        .map((record) => ({
          ...record,
          source_refresh: {
            status: "unavailable",
            observed_at: result.receipt.observed_at,
            receipt: result.receipt,
          },
        }));
    }
    if (descriptor.source_role === "upcoming_meetings" && !retained && !preservePrevious) {
      const enriched = [];
      for (const record of records) {
        const next = await enrichEventRecord(record, descriptor, fetchImpl, observedAt);
        if (next !== record) eventDetailsFetched += 1;
        enriched.push(next);
      }
      records = enriched;
      const beforeRetention = records.length;
      records = await retainMeetingDetailsForUpcomingRole({
        descriptor,
        records,
        previousIndex,
        knownLinked,
        fetchImpl,
        observedAt,
        committeeRegistry,
        preservePrevious,
      });
      eventDetailsFetched += Math.max(0, records.length - beforeRetention);
    }
    allRecords.push(...records);
    const roleReceipt = sourceRoleReceipt(descriptor, result, records, observedAt, { previous, attempt: opened ? null : attempt?.receipt });
    if (preservePrevious && records.length) roleReceipt.retained_previous_records = records.length;
    receipts.push(roleReceipt);
    if (records.length) {
      if (!sourceRecordsByBoard[descriptor.board_id]) sourceRecordsByBoard[descriptor.board_id] = [];
      sourceRecordsByBoard[descriptor.board_id].push(...records);
    }
    const board = boardById.get(descriptor.board_id);
    const meetingRows = records
      .filter((record) => descriptor.source_role === "upcoming_meetings")
      .filter((record) => record.record_kind === "event" && record.record_id && record.date)
      .map((record) => materializeCommunityBoardMeetingRow(record, board, observedAt, {
        committeeRegistry,
        sourceDescriptor: descriptor,
        registered: true,
        conflictingRecords: records,
        meetingGeographyMemberships,
      }));
    if (meetingRows.length) byBoard[descriptor.board_id] = [...(byBoard[descriptor.board_id] || []), ...meetingRows];
  }
  // Enforce only when the full named set is in the inventory. Focused fixture
  // inventories intentionally omit boards and must not trip this gate.
  const namedPresent = BOARD_MEETING_ACQUISITION_PRESENCE_POPULATION_BOARDS
    .every((boardId) => boardById.has(boardId));
  if (namedPresent) assertBoardSourceAcquisitionInvariants(receipts);
  return assembleCommunityBoardMeetingIndex({
    inventory,
    byBoard,
    sourceRecordsByBoard,
    allRecords,
    receipts,
    fetched,
    eventDetailsFetched,
    observedAt,
    codeRevision,
  });
}

/**
 * Assemble the index from already-observed source records.
 *
 * Kept separate from the fetch loop so the committed index can be re-derived
 * from its own committed source records — the projection changes far more often
 * than the observation does, and re-reading 59 publishers to restate a field is
 * neither necessary nor polite.
 */
export function assembleCommunityBoardMeetingIndex({
  inventory,
  byBoard,
  sourceRecordsByBoard,
  allRecords,
  receipts,
  fetched = 0,
  eventDetailsFetched = 0,
  observedAt,
  codeRevision = currentCodeRevision(),
  rootCauseReceipts: suppliedRootCauseReceipts = null,
}) {
  assertNoDuplicatePublisherIdentifiers(allRecords);
  const rows = Object.values(byBoard).flat().sort((left, right) => (
    String(left.event_date).localeCompare(String(right.event_date))
    || String(left.board_id).localeCompare(String(right.board_id))
    || String(left.source_record_id).localeCompare(String(right.source_record_id))
  ));
  const rawMinutes = allRecords.filter((record) => record.source_role === "minutes");
  const eventDocuments = rows.flatMap((row) => row.meeting_documents || []);
  const documentJoin = attachMeetingDocuments(rows, [...rawMinutes, ...eventDocuments], { asOf: observedAt });
  // Same canonical set the Meetings lens and district activity read. Tribe
  // Events clone URLs collapse here; source_records_by_board keeps every
  // observed publisher record.
  const materializedRows = dedupeSharedMeetingRows(documentJoin.meetings);
  const eventDocumentIds = new Set(eventDocuments.map((document) => document.document_id || document.record_id).filter(Boolean));
  const attachedEventDocuments = documentJoin.attached_documents.filter((document) => eventDocumentIds.has(document.document_id));
  const attachedMinutes = documentJoin.attached_documents.filter((document) => !eventDocumentIds.has(document.document_id));
  const institutionEdges = materializedRows.flatMap((row) => row.institution_edges || []);
  const rootCause = suppliedRootCauseReceipts || rootCauseReceipts({
    allRecords,
    materializedRows,
    receipts,
    codeRevision,
  });
  return {
    schema: INDEX_SCHEMA,
    generated_at: observedAt,
    code_revision: codeRevision,
    source_record_schema: COMMUNITY_BOARD_SOURCE_RECORD_SCHEMA,
    meeting_document_schema: MEETING_DOCUMENT_SCHEMA,
    policy: {
      source_inventory: "site/data/non_council_outcome_sources/board_source_inventory.json",
      source_urls_are_explicit: true,
      adapter_scope: "Explicit Schema.org Event records, NYC-hosted community-board calendar entries, public Google Calendar feeds, official agenda/calendar PDFs with a dated meeting identity, and public Airtable shared-view calendars",
      no_title_or_date_inference: true,
      unjoined_records_are_not_official: true,
      exact_join_method: JOIN_METHOD,
      source_role_states: SOURCE_STATES,
      event_and_minutes_roles_are_distinct: true,
    },
    coverage: {
      source_urls_checked: fetched,
      event_details_checked: eventDetailsFetched,
      boards_indexed: Object.keys(byBoard).length,
      records_indexed: materializedRows.length,
      minutes_documents_indexed: rawMinutes.length,
      minutes_documents_attached: attachedMinutes.length,
      minutes_documents_unlinked: rawMinutes.length - attachedMinutes.length,
      event_documents_indexed: eventDocuments.length,
      event_documents_attached: attachedEventDocuments.length,
      meeting_documents_indexed: documentJoin.documents.length,
      meeting_documents_attached: documentJoin.attached_documents.length,
      meeting_documents_unlinked: documentJoin.orphan_documents.length,
      minutes_documents_ambiguous: documentJoin.ambiguous_documents.length,
      institution_edges_materialized: institutionEdges.filter((edge) => edge?.status === "promoted" || edge?.status === "official").length,
      boards_in_inventory: inventory.boards.length,
      source_roles_total: receipts.length,
      source_roles_indexed: receipts.filter((row) => row.state === "indexed").length,
      source_roles_checked_empty: receipts.filter((row) => row.state === "checked-empty").length,
      source_roles_unsupported_format: receipts.filter((row) => row.state === "unsupported-format").length,
      source_roles_unavailable: receipts.filter((row) => row.state === "unavailable").length,
      source_roles_stale: receipts.filter((row) => row.state === "stale").length,
      source_roles_not_yet_checked: receipts.filter((row) => row.state === "not-yet-checked").length,
    },
    board_coverage: boardCoverageRows(inventory, receipts, materializedRows),
    institution_edges: institutionEdges,
    receipts,
    root_cause_receipts: rootCause,
    scanned_calendar_reads: summarizeScannedCalendarReads(allRecords),
    source_records_by_board: sourceRecordsByBoard,
    meeting_documents: documentJoin.documents,
    by_board: Object.fromEntries(Object.keys(byBoard).map((boardId) => [
      boardId,
      materializedRows.filter((row) => row.board_id === boardId),
    ])),
    rows: materializedRows,
  };
}

/**
 * Re-derive rows, institution edges and coverage from the committed index's own
 * source records, contacting no publisher.
 */
export function rematerializeCommunityBoardMeetingIndex({
  inventory = readJson(INVENTORY),
  registry = readJson(REGISTRY),
  committeeRegistry = readJson(COMMITTEE_REGISTRY),
  committed = readCommunityBoardMeetingIndex(OUTPUT),
  retainedSnapshots = readRetainedCommunityBoardSnapshots(),
  hearingContext = readHearingContext(),
  meetingGeographyMemberships = loadMeetingGeographyMembershipIndex(),
} = {}) {
  const boardById = new Map((inventory.boards || []).map((board) => [board.id, board]));
  const knownLinked = knownLinkedEventUrlsFromHearingContext(hearingContext);
  const knownLinkedIds = new Set(knownLinked.map((row) => row.source_url));
  // A board that has since been read keeps its own records, not the archive's copy.
  const standing = new Map([...retainedSnapshots].filter(([, snapshot]) => !(committed.receipts || []).some((row) => (
    row.board_id === snapshot.board_id && row.role === snapshot.source_role && row.state === "indexed" && !row.retained_snapshot))));
  const descriptors = sourceDescriptors(inventory, registry, standing);
  const sourceRecordsByBoard = mergeRetainedSourceRecords(
    committed.source_records_by_board || {},
    standing,
  );
  const asOfDay = asOfDayFrom(committed.generated_at);
  for (const [boardId, records] of Object.entries(sourceRecordsByBoard)) {
    const upcoming = records.filter((record) => (record.source_role || "upcoming_meetings") === "upcoming_meetings");
    const other = records.filter((record) => (record.source_role || "upcoming_meetings") !== "upcoming_meetings");
    const current = upcoming.filter((record) => !record.detail_retention?.omitted_from_upcoming);
    const retained = upcoming.filter((record) => record.detail_retention?.omitted_from_upcoming);
    const knownLinkedRecords = retained.filter((record) => knownLinkedIds.has(publisherIdentityOf(record)));
    const previousRecords = retained.filter((record) => !knownLinkedIds.has(publisherIdentityOf(record)));
    sourceRecordsByBoard[boardId] = [
      ...other.map((record) => {
        const documentKind = classifyCommunityBoardDocumentKind(record);
        return documentKind && !record.document_kind ? { ...record, document_kind: documentKind } : record;
      }),
      ...unionRetainedMeetingDetailRecords({
        currentRecords: current,
        knownLinkedRecords,
        previousRecords,
        asOfDay,
      }),
    ];
  }
  const receipts = descriptors.map((descriptor) => {
    const retained = retainedSnapshotResult(descriptor);
    const previous = previousRoleReceipt(committed, descriptor);
    // Nobody is asked here, so what the last reading measured stands.
    if (retained) return { ...sourceRoleReceipt(descriptor, retained, retained.records, committed.generated_at), wall: previous?.wall ?? null };
    const committedReceipt = (committed.receipts || []).find((row) => (
      row.board_id === descriptor.board_id && row.role === descriptor.source_role
    ));
    // A role the build never fetched has no observation to preserve, so its
    // receipt is re-derived from the descriptor rather than carried forward.
    if (!committedReceipt || committedReceipt.state === "not-yet-checked") {
      return sourceRoleReceipt(descriptor, null, [], committed.generated_at);
    }
    return { ...committedReceipt, retained_snapshot: committedReceipt.retained_snapshot ?? null, last_read_at: previous?.last_read_at ?? null, wall: previous?.wall ?? null };
  });
  const observedAt = committed.generated_at;
  const byBoard = {};
  const allRecords = [];
  for (const [boardId, records] of Object.entries(sourceRecordsByBoard)) {
    allRecords.push(...records);
    const board = boardById.get(boardId);
    const meetingRows = records
      .filter((record) => (record.source_role || "upcoming_meetings") === "upcoming_meetings")
      .filter((record) => record.record_kind === "event" && record.record_id && record.date)
      .map((record) => materializeCommunityBoardMeetingRow(record, board, observedAt, {
        committeeRegistry,
        sourceDescriptor: descriptors.find((descriptor) => descriptor.board_id === boardId
          && descriptor.source_role === (record.source_role || "upcoming_meetings")),
        registered: true,
        conflictingRecords: records,
        meetingGeographyMemberships,
      }));
    if (meetingRows.length) byBoard[boardId] = meetingRows;
  }
  return assembleCommunityBoardMeetingIndex({
    inventory,
    byBoard,
    sourceRecordsByBoard,
    allRecords,
    receipts,
    fetched: committed.coverage?.source_urls_checked || 0,
    eventDetailsFetched: committed.coverage?.event_details_checked || 0,
    observedAt,
    codeRevision: committed.code_revision || currentCodeRevision(),
    // Recompute diagnosis evidence when the read model is rematerialized so
    // a new assertion schema cannot remain trapped in a stale committed receipt.
    rootCauseReceipts: null,
  });
}

/**
 * Fold retained snapshots into the committed observations.
 *
 * The retained records replace that board role's committed records outright:
 * a capture is one observation of one page, so merging it record by record
 * would leave a stale entry behind with no observation to stand on.
 */
function mergeRetainedSourceRecords(committedByBoard, retainedSnapshots) {
  const merged = Object.fromEntries(Object.entries(committedByBoard)
    .map(([boardId, records]) => [boardId, [...records]]));
  for (const snapshot of retainedSnapshots.values()) {
    const kept = (merged[snapshot.board_id] || [])
      .filter((record) => (record.source_role || "upcoming_meetings") !== snapshot.source_role);
    const next = [...kept, ...(snapshot.source_records || [])];
    if (next.length) merged[snapshot.board_id] = next;
    else delete merged[snapshot.board_id];
  }
  return Object.fromEntries(Object.entries(merged).sort(([left], [right]) => left.localeCompare(right)));
}

const check = process.argv.includes("--check");
const rematerialize = process.argv.includes("--rematerialize");
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  if (check) {
    if (!existsSync(OUTPUT)) throw new Error("community board meeting index is missing");
    const index = readCommunityBoardMeetingIndex(OUTPUT);
    if (index.schema !== INDEX_SCHEMA || !index.coverage?.records_indexed) throw new Error("community board meeting index is invalid");
    if ((index.rows || []).some((row) => !Array.isArray(row.entity_refs_all)
      || !row.entity_refs_all.includes(row.meeting_id)
      || !row.entity_refs_all.includes(`community-board:${row.board_id}`))) {
      throw new Error("community board meeting rows are missing typed identity references");
    }
    console.log(`checked ${index.coverage.records_indexed} indexed meetings across ${index.coverage.boards_indexed} boards`);
  } else {
    if (!rematerialize) await assertCalendarReaderReady();
    const index = rematerialize
      ? rematerializeCommunityBoardMeetingIndex()
      : await buildCommunityBoardMeetingIndex();
    writeIndex(index);
    // determinism-lint: allow clock a listed board needs a refusal measured within the last week
    for (const fault of unreadableBoardFaults(index.board_coverage, Date.now())) console.warn(`unreadable boards: ${fault}`);
    console.log(`wrote ${index.coverage.records_indexed} indexed meetings across ${index.coverage.boards_indexed} boards`);
  }
}
