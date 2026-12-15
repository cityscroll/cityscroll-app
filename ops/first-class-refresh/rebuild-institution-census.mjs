/** Review DOE census acceptance independently of procurement publication. */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import {
  CROL_AWARD_PUBLICATION_POLICY,
  CROL_NOTICE_VALID_AMOUNT_MAX,
  crolAwardPublicationAsOf,
  crolAwardPublicationFloor,
  matchesCrolAwardPublication,
  parsePublisherDay,
  publisherAmount,
  publisherAwardDate,
} from "../../site/crol_notice_publication_policy.mjs";
import { combineSharedProcurementReadModel } from "../../site/procurement_read_model_shards.mjs";
import {
  PROCUREMENT_MANIFEST_DATASET,
  PROCUREMENT_MANIFEST_MEMBER_PATH,
  createHttpGroupTransport,
  resolveGroupCandidates,
} from "../../site/procurement_release_reader.mjs";
import {
  retainCheckbookCensusEvidence,
  verifyCheckbookCensusAcquisition,
  writeDoeCensusReceipt,
} from "../../warehouse/lib/checkbook_census_acquisition.mjs";
import { verifyCapturedCensusPages } from "../../warehouse/scripts/checkbook_contracts.mjs";
import { deriveFromModel } from "../../tools/build_shared_procurement_read_model.mjs";
import { DOE_AGENCY_PATTERN, checkReviewedCensus } from "../../tools/check_institution_source_census.mjs";
import { expandDatasetFiles, hashDatasetFiles } from "../../tools/lib/data_release_files.mjs";
import { resolveGroupDefinition, validateGroupDescriptor } from "../../tools/lib/data_release_group.mjs";
import { SPINE_SOURCE_PATH, fingerprintFromSourceCohort, sha256Bytes } from "../../tools/lib/procurement_index_coherence.mjs";
import { GROUP_SCHEMA, RECEIPT_SCHEMA } from "../../worker/src/lib/data_plane_manifest.mjs";

export const DOE_CENSUS_PATH = "warehouse/fixtures/authority-native-procurement/institution_source_census.v1.json";
const CHECKBOOK = "checkbook_contracts";
const PROTECTED = ["city_record+passport_public_contracts", "passport_public_contracts"];
const SOURCE_NAMES = new Set(["city_record", "passport_public_contracts", CHECKBOOK]);
const EVIDENCE_DIR = "warehouse/raw/checkbook-contracts/census";
const RELEASE_REGISTRY = "ops/first-class-refresh/r2-data-plane-datasets.json";
const isDigest = (value) => /^[a-f0-9]{64}$/.test(value);
const hashJson = (value) => sha256Bytes(Buffer.from(JSON.stringify(value)));

export function censusSourceCombination(row) {
  const names = row.source_systems?.length ? row.source_systems
    : (row.source_observation_refs || []).map((ref) => ref.split(":", 1)[0]);
  return [...new Set(names.filter((name) => SOURCE_NAMES.has(name)))].sort().join("+");
}

function censusSets(rows) {
  const sets = Object.fromEntries([...PROTECTED, CHECKBOOK].map((key) => [key, new Map()]));
  const ids = new Set();
  for (const row of rows) {
    if (!DOE_AGENCY_PATTERN.test(row.agency_name ?? "")) continue;
    const id = row.contract_id;
    const combination = censusSourceCombination(row);
    if (typeof id !== "string" || !id || id.trim() !== id || ids.has(id)) {
      throw new Error(`Ambiguous DOE Browse contract identity for ${id || "(missing ID)"}`);
    }
    if (!Object.hasOwn(sets, combination)) {
      throw new Error(`Unexpected DOE source combination for ${id}: ${combination || "(none)"}`);
    }
    sets[combination].set(id, row);
    ids.add(id);
  }
  return sets;
}

const difference = (left, right) => [...left.keys()].filter((id) => !right.has(id)).sort();
const utcDay = (instant) => new Date(instant).toISOString().slice(0, 10);
const identityFields = ["agency", "pin", "prime_vendor", "parent_contract_id"];

function replayInput(id, acquisition, modelTime, served = null) {
  const row = acquisition.rows.get(id);
  if (!row) throw new Error(`Missing exact registered expense source row for ${id}`);
  if (row.exact_key_status?.contract_id !== "exact" || row.exact_key_status?.pin === "ambiguous"
    || row.contract_id !== row.prime_contract_id || !row.prime_vendor || !DOE_AGENCY_PATTERN.test(row.agency ?? "")
    || row.date_ownership?.conflicting_start_date_observations
    || row.date_ownership?.conflicting_registration_date_observations
    || typeof row.status !== "string" || row.status.toLowerCase() !== "registered") {
    throw new Error(`Ambiguous join, agency mapping, or registered status for ${id}`);
  }
  if (served && (served.checkbook_source_contract_id !== id || served.checkbook_source_observations !== 1)) {
    throw new Error(`Ambiguous exact Checkbook observation join for ${id}`);
  }
  const date = publisherAwardDate(row);
  if (!date || !Number.isFinite(Date.parse(date.day)) || utcDay(date.day) !== date.day) {
    throw new Error(`Missing or invalid qualifying award day for ${id}`);
  }
  const amount = publisherAmount(row);
  return {
    award_date: date,
    amount: { value: amount, min_exclusive: 0, max_exclusive: CROL_NOTICE_VALID_AMOUNT_MAX, passes: amount !== null },
    window_utc: { lower_inclusive: crolAwardPublicationFloor(modelTime), upper_inclusive: crolAwardPublicationAsOf(modelTime) },
    eligible: matchesCrolAwardPublication(row, { now: modelTime }),
  };
}

function checkIdentity(id, first, second) {
  if (identityFields.some((field) => first[field] !== second[field])) {
    throw new Error(`Checkbook identity or agency correction requires review for ${id}`);
  }
}

function laterRegistration(value, before, after) {
  // A date-only registration on the baseline pull day cannot prove which
  // came first. Timestamped observations can be compared at full precision.
  if (/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    const instant = Date.parse(value);
    return instant > Date.parse(before) && instant <= Date.parse(after);
  }
  if (!/^(?:\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{4})$/.test(value)) return false;
  const day = parsePublisherDay(value);
  return Number.isFinite(Date.parse(day)) && utcDay(day) === day
    && day > utcDay(before) && day <= utcDay(after);
}

/** Compare all exact IDs, including substitutions that leave the count unchanged. */
export function replayDoeCensus({ before, after, reviewed, receipt }) {
  const baseline = censusSets(before.rows);
  const candidate = censusSets(after.rows);
  for (const [key, ids] of Object.entries(baseline)) {
    if (ids.size !== reviewed.doe_source_combinations[key]) {
      throw new Error(`The pinned DOE model disagrees with the reviewed ${key} population`);
    }
  }
  receipt.sets = { before: {}, after: {} };
  for (const [side, sets] of [["before", baseline], ["after", candidate]]) {
    for (const [key, rows] of Object.entries(sets)) {
      receipt.sets[side][key] = { count: rows.size, ids_sha256: hashJson([...rows.keys()].sort()) };
    }
  }
  const changes = [...PROTECTED, CHECKBOOK].map((key) => ({
    source_combination: key,
    added_contract_ids: difference(candidate[key], baseline[key]),
    removed_contract_ids: difference(baseline[key], candidate[key]),
  }));
  receipt.changes = changes;
  for (const change of changes.slice(0, PROTECTED.length)) {
    if (change.added_contract_ids.length || change.removed_contract_ids.length) {
      throw new Error(`Protected DOE contract ID set changed for ${change.source_combination}`);
    }
  }

  const oldAcquisition = before.acquisition;
  const newAcquisition = after.acquisition;
  if (!oldAcquisition || !newAcquisition) throw new Error("Missing reviewed or candidate Checkbook acquisition receipt");
  if (JSON.stringify(oldAcquisition.source.fiscal_years) !== JSON.stringify(newAcquisition.source.fiscal_years)
    || Date.parse(newAcquisition.source.started_at) < Date.parse(oldAcquisition.source.pulled_at)
    || Date.parse(after.modelTime) < Date.parse(before.modelTime)) {
    throw new Error("Checkbook fiscal-year coverage changed or acquisitions are out of order");
  }
  const movement = changes.at(-1);
  const allBeforeIds = new Set(before.rows.map((row) => row.contract_id));
  const allAfterIds = new Set(after.rows.map((row) => row.contract_id));
  for (const [id, served] of baseline[CHECKBOOK]) {
    if (!candidate[CHECKBOOK].has(id)) continue;
    const nextServed = candidate[CHECKBOOK].get(id);
    const old = replayInput(id, oldAcquisition, before.modelTime, served);
    const current = replayInput(id, newAcquisition, after.modelTime, nextServed);
    checkIdentity(id, oldAcquisition.rows.get(id), newAcquisition.rows.get(id));
    if (served.procurement_id !== nextServed.procurement_id) {
      throw new Error(`Canonical Checkbook identity correction requires review for ${id}`);
    }
    if (!old.eligible || !current.eligible) throw new Error(`Served Checkbook contract fails selector replay for ${id}`);
  }

  receipt.movements = [];
  for (const [direction, ids] of [["added", movement.added_contract_ids], ["removed", movement.removed_contract_ids]]) {
    const added = direction === "added";
    for (const id of ids) {
      if ((added ? allBeforeIds : allAfterIds).has(id)) {
        throw new Error(`Status, source, or agency correction requires review for ${id}`);
      }
      const current = replayInput(id, newAcquisition, after.modelTime, candidate[CHECKBOOK].get(id));
      const oldRow = oldAcquisition.rows.get(id);
      if (oldRow) {
        const old = replayInput(id, oldAcquisition, before.modelTime, baseline[CHECKBOOK].get(id));
        checkIdentity(id, oldRow, newAcquisition.rows.get(id));
        if (old.amount.passes && current.amount.passes && hashJson(old.award_date) === hashJson(current.award_date)
          && oldRow.registration_date === newAcquisition.rows.get(id).registration_date
          && old.eligible === !added && current.eligible === added) {
          receipt.movements.push({ contract_id: id, direction, cause: "window_crossing", before: old, after: current });
          continue;
        }
      } else if (added && current.eligible) {
        const registered = newAcquisition.rows.get(id).registration_date;
        if (laterRegistration(registered, oldAcquisition.source.pulled_at, newAcquisition.source.pulled_at)) {
          receipt.movements.push({
            contract_id: id, direction, cause: "new_registration",
            registration_date: registered, before: { exact_id_in_registered_acquisition: false },
            after: { exact_id_in_registered_acquisition: true, ...current },
          });
          continue;
        }
        throw new Error(`Registration date does not prove a later Checkbook registration for ${id}`);
      }
      throw new Error(`Unexplained DOE Checkbook-only ${direction} contract ${id}`);
    }
  }
}

async function readCensusModel({ member, groupId, producerCommit, readBytes, acquisitionDigest, expectedModelSha }) {
  if (typeof groupId !== "string" || !groupId || !/^[a-f0-9]{40}$/.test(producerCommit)
    || !member?.release_id || !isDigest(member.manifest_sha256)) {
    throw new Error("Missing immutable DOE model release or producer identity");
  }
  const manifestBytes = await readBytes(PROCUREMENT_MANIFEST_MEMBER_PATH);
  const manifestSha = sha256Bytes(manifestBytes);
  if (expectedModelSha && manifestSha !== expectedModelSha) {
    throw new Error("Published DOE model bytes differ from the reviewed fingerprint");
  }
  const manifest = JSON.parse(Buffer.from(manifestBytes).toString("utf8"));
  const modelTime = manifest.generated_at;
  const cohort = manifest.source_cohort;
  const cohortDigest = fingerprintFromSourceCohort(cohort);
  if (!Number.isFinite(Date.parse(modelTime)) || Date.parse(member.observed_at) !== Date.parse(modelTime)
    || !cohortDigest || cohort.source_model_fingerprint !== cohortDigest
    || manifest.coherence_receipt?.source_model_fingerprint !== cohortDigest
    || manifest.publication?.policy !== CROL_AWARD_PUBLICATION_POLICY || manifest.publication.row_cap !== null
    || manifest.publication.as_of !== crolAwardPublicationAsOf(modelTime)
    || manifest.publication.floor !== crolAwardPublicationFloor(modelTime)
    || manifest.publication.amount_min_exclusive !== 0
    || manifest.publication.amount_max_exclusive !== CROL_NOTICE_VALID_AMOUNT_MAX) {
    throw new Error("DOE model has an invalid source seal or a different award publication selector");
  }
  const shards = [];
  const seen = new Set();
  for (const entry of manifest.shards ?? []) {
    if (seen.has(entry.path)) throw new Error("Duplicate DOE model shard");
    seen.add(entry.path);
    const shard = JSON.parse(Buffer.from(await readBytes(entry.path)).toString("utf8"));
    if (shard.rows?.length !== entry.row_count || shard.observations?.length !== entry.observation_count) {
      throw new Error(`DOE model shard coverage differs for ${entry.path}`);
    }
    shards.push(shard);
  }
  const model = combineSharedProcurementReadModel(manifest, shards);
  if (model.rows.length !== manifest.counts?.total || !model.rows.length) throw new Error("Partial DOE model population");
  const observations = new Map(model.observations.map((row) => [row.source_observation_ref, row]));
  const { browse } = deriveFromModel(model);
  const rows = browse.rows.map((row) => {
    if (censusSourceCombination(row) !== CHECKBOOK || !DOE_AGENCY_PATTERN.test(row.agency_name ?? "")) return row;
    const refs = row.source_observation_refs.filter((ref) => ref.startsWith(`${CHECKBOOK}:`));
    return {
      ...row,
      checkbook_source_observations: refs.length,
      checkbook_source_contract_id: observations.get(refs[0])?.snapshot?.contract_id,
    };
  });
  return {
    rows,
    modelTime,
    acquisitionDigest,
    binding: {
      group_id: groupId, release_id: member.release_id, producer_commit: producerCommit,
      generated_at: modelTime, input_sha256: cohortDigest, output_sha256: member.manifest_sha256,
      model_manifest_sha256: manifestSha, spine_sha256: cohort.sources.find(({ role }) => role === "spine").sha256,
    },
  };
}

/** Historical exact sets come from the reviewed published model, even in a shard-free checkout. */
export async function readPublishedDoeBaseline({ review, modelSha, modelTime, transport }) {
  if (!review?.release_group || !review.model_release || !isDigest(modelSha) || !Number.isFinite(Date.parse(modelTime))) {
    throw new Error("Missing pinned DOE census review release");
  }
  const [candidate] = await resolveGroupCandidates({
    transport, pinnedGroupId: review.release_group, verifyBytes: true,
    // Evaluate the immutable baseline at its own vintage.
    now: () => Date.parse(modelTime),
  });
  const group = await candidate.open();
  const member = group.view.members.find((entry) => entry.dataset_id === PROCUREMENT_MANIFEST_DATASET);
  if (member?.release_id !== review.model_release || Date.parse(member.observed_at) !== Date.parse(modelTime)) {
    throw new Error("Published model release or vintage does not match the DOE review");
  }
  return readCensusModel({
    member, groupId: group.groupId, producerCommit: group.view.producer_commit, readBytes: group.readBytes,
    acquisitionDigest: review.checkbook_acquisition_sha256, expectedModelSha: modelSha,
  });
}

function loadCensusEvidence(directory, digest, label) {
  if (!isDigest(digest)) throw new Error(`Missing ${label} digest`);
  let bytes;
  try {
    bytes = gunzipSync(readFileSync(join(directory, `${digest}.json.gz`)));
  } catch {
    throw new Error(`Missing or unreadable ${label} ${digest}`);
  }
  if (sha256Bytes(bytes) !== digest) throw new Error(`Invalid ${label} digest`);
  return JSON.parse(bytes);
}

function bindAcquisition(snapshot, evidence, label) {
  const acquisition = verifyCheckbookCensusAcquisition(evidence);
  if (acquisition.source.pulled_at !== snapshot.modelTime) throw new Error(`Wrong pull in ${label} Checkbook acquisition receipt`);
  snapshot.acquisition = acquisition;
  return {
    ...snapshot.binding,
    acquisition_sha256: snapshot.acquisitionDigest,
    normalized_contracts_sha256: acquisition.normalized_sha256,
    acquisition: acquisition.source,
    observed_rows: acquisition.observed_rows,
    coverage: acquisition.coverage,
    verification: acquisition.verification,
  };
}

function readCandidateStageReceipt(root, stageReceiptPath) {
  let stage;
  try {
    stage = JSON.parse(readFileSync(resolve(root, stageReceiptPath)));
  } catch (error) {
    throw new Error("Missing or unreadable procurement staging receipt for the DOE census candidate", { cause: error });
  }
  if (stage?.schema !== RECEIPT_SCHEMA || stage.kind !== "stage" || stage.status !== "staged") {
    throw new Error("Missing successful procurement staging receipt for the DOE census candidate");
  }
  return stage;
}

export async function rebuildInstitutionCensus({
  root, stageReceiptPath,
  transport,
  evidenceDir = process.env.CITYSCROLL_DOE_CENSUS_EVIDENCE_DIR || join(root, EVIDENCE_DIR),
}) {
  const receipt = {
    selector: CROL_AWARD_PUBLICATION_POLICY,
    status: "pending_human_review",
    candidate_group_id: null,
  };
  try {
    const staged = readCandidateStageReceipt(root, stageReceiptPath);
    receipt.candidate_group_id = staged.group_id ?? null;
    const descriptor = validateGroupDescriptor({ ...staged, schema: GROUP_SCHEMA }, { groupName: "procurement" });
    const census = JSON.parse(readFileSync(join(root, DOE_CENSUS_PATH)));
    checkReviewedCensus(census);
    const reviewed = census.doe_missing_record_census;
    const review = reviewed.re_review;
    const snapshot = census.existing_snapshot;
    receipt.reviewed_group_id = review.release_group;
    const member = descriptor.members.find((entry) => entry.dataset_id === PROCUREMENT_MANIFEST_DATASET);
    const registry = JSON.parse(readFileSync(join(root, RELEASE_REGISTRY)));
    const definition = resolveGroupDefinition(registry, "procurement");
    const model = definition.members.find((entry) => entry.dataset_id === PROCUREMENT_MANIFEST_DATASET);
    const files = hashDatasetFiles(expandDatasetFiles(root, model.paths));
    if (hashJson(files.map(({ entry }) => entry)) !== member?.manifest_sha256) {
      throw new Error("Candidate DOE model bytes differ from the staging receipt");
    }
    const modelFiles = new Map(files.map(({ servedPath, bytes }) => [servedPath.slice("data/".length), bytes]));
    const spineBytes = readFileSync(join(root, SPINE_SOURCE_PATH));
    const checkbook = JSON.parse(spineBytes).sources?.checkbook_contracts;
    const after = await readCensusModel({
      member,
      groupId: descriptor.group_id, producerCommit: descriptor.producer.commit,
      readBytes: (path) => {
        const file = modelFiles.get(path);
        if (!file) throw new Error(`Missing candidate model file ${path}`);
        return file;
      },
      acquisitionDigest: checkbook?.census_acquisition_sha256,
    });
    receipt.after = after.binding;
    if (after.binding.spine_sha256 !== sha256Bytes(spineBytes) || checkbook?.pulled_at !== after.modelTime
      || checkbook?.population_backed !== true) {
      throw new Error("Candidate Checkbook spine does not match the model seal and vintage");
    }
    let evidence;
    if (checkbook.census_capture_sha256 != null) {
      const captureDigest = checkbook.census_capture_sha256;
      receipt.after.capture_sha256 = captureDigest;
      const capture = loadCensusEvidence(evidenceDir, captureDigest, "candidate Checkbook census capture");
      if (capture.source?.pulled_at !== after.modelTime || capture.normalized_sha256 !== checkbook.population?.sha256) {
        throw new Error("Candidate Checkbook census capture differs from its sealed spine");
      }
      evidence = await verifyCapturedCensusPages(capture, { signal: AbortSignal.timeout(15 * 60_000) });
    } else {
      evidence = loadCensusEvidence(evidenceDir, after.acquisitionDigest, "candidate Checkbook acquisition receipt");
    }
    Object.assign(receipt.after, bindAcquisition(after, evidence, "candidate"));
    if (checkbook.population?.sha256 !== after.acquisition.normalized_sha256) {
      throw new Error("Candidate Checkbook acquisition population digest differs from its sealed spine");
    }
    if (checkbook.census_capture_sha256 != null) {
      receipt.after.acquisition_sha256 = retainCheckbookCensusEvidence(evidenceDir, evidence);
    }
    if (!isDigest(review.checkbook_acquisition_sha256)) {
      throw new Error("Missing reviewed Checkbook acquisition receipt digest for the pinned release");
    }
    const signal = AbortSignal.timeout(120_000);
    const before = await readPublishedDoeBaseline({
      review, modelSha: snapshot.artifacts.shared_read_model.sha256, modelTime: snapshot.generated_at,
      transport: transport ?? createHttpGroupTransport({
        fetchImpl: (url, options) => fetch(url, { ...options, signal }),
      }),
    });
    receipt.before = before.binding;
    const reviewedEvidence = loadCensusEvidence(evidenceDir, before.acquisitionDigest, "reviewed Checkbook acquisition receipt");
    Object.assign(receipt.before, bindAcquisition(before, reviewedEvidence, "reviewed"));
    replayDoeCensus({ before, after, reviewed, receipt });
    receipt.status = "accepted";
    return receipt;
  } catch (error) {
    // The stage receipt cannot establish whether the caller activated the group.
    const group = receipt.candidate_group_id ? ` for staged procurement release group ${receipt.candidate_group_id}` : "";
    const message = `DOE census acceptance step pending review${group}. `
      + `This check does not change procurement publication. Reason: ${error.message}`;
    receipt.pending_human_review = { reason: error.message, message };
    throw new Error(message);
  } finally {
    writeDoeCensusReceipt(root, receipt);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const root = process.cwd();
    const args = process.argv.slice(2);
    if (args.length === 0) {
      checkReviewedCensus(JSON.parse(readFileSync(join(root, DOE_CENSUS_PATH))));
    } else if (args.length === 2 && args[0] === "--stage-receipt") {
      await rebuildInstitutionCensus({ root, stageReceiptPath: args[1] });
      console.log("DOE census replay accepted");
    } else {
      throw new Error("Usage: node ops/first-class-refresh/rebuild-institution-census.mjs [--stage-receipt PATH]");
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
