// A Git input the hosted refresh withholds because a pinned release is built
// from it, and that the warehouse data pull request delivers instead. That
// rail is the only one that can publish a release, so it acquires the input,
// and its owner command refuses the commit unless every release named here is
// pinned at the bytes rebuilt from that input. Pull request checks rebuild
// those releases from the committed input and compare them with the pins.
import {
  DISTRICT_ACTIVITY_PIN_DATASET,
  LAND_BUILDERS,
  LAND_LINKED_DATASETS,
  LOOKUP_TAIL_PIN,
  ORG_ENTITY_GEO_PIN,
  PUBLISHED_SOURCE_ARTIFACT_IDS,
  PUBLISHED_SOURCE_OWNER,
  RETAINED_PIN_ARTIFACT_IDS,
  RETAINED_PIN_DATASETS,
  RETAINED_PIN_OWNER,
  commandKey,
} from "./linked_release_generation.mjs";

export const HELD_INPUT_OWNER = "tools/release_held_inputs.mjs";

const BOARD_RELEASES = Object.freeze([
  "community-board-constellation-lookup",
  "people-organizations-read-model",
  "shared-meeting-read-model",
]);
const DOMAIN_RELEASES = Object.freeze(["district-activity", "process-conformance-lookup"]);

// One row per withheld input the warehouse data pull request delivers, with
// every pinned release built from it.
export const HELD_INPUT_RELEASES = Object.freeze([
  Object.freeze({
    artifact_id: "community-board-committees",
    path: "site/data/non_council_outcome_sources/community_board_committees.json",
    releases: BOARD_RELEASES,
  }),
  Object.freeze({
    artifact_id: "community-board-people",
    path: "site/data/community_board_people.json",
    releases: BOARD_RELEASES,
  }),
  Object.freeze({
    artifact_id: "contracts-open",
    path: "site/data/money_default_open.json",
    releases: Object.freeze(["agency-constellation-lookup"]),
  }),
  Object.freeze({
    artifact_id: "contracts-resident-snapshot",
    path: "site/data/money_resident_snapshot.json",
    releases: Object.freeze(["notice-context-lookup"]),
  }),
  Object.freeze({
    artifact_id: "meetings-domain",
    path: "site/data/meetings_domain_observations.json",
    releases: DOMAIN_RELEASES,
  }),
  Object.freeze({
    artifact_id: "rules-domain",
    path: "site/data/rules_domain_observations.json",
    releases: DOMAIN_RELEASES,
  }),
  Object.freeze({
    artifact_id: "staffing-hires",
    path: "site/data/staffing_default_hires.json",
    releases: Object.freeze(["people-organizations-read-model", "shared-meeting-read-model"]),
  }),
]);

// The entity intelligence lookup and its passport graph, and the two releases
// built from them in turn: the agency constellation, and the agency entity
// publication built from that constellation.
const ENTITY_RELEASES = Object.freeze([
  "agency-constellation-lookup",
  "agency-entity-publication",
  "entity-intelligence-lookup",
  "entity-intelligence-shards-passport-graph",
]);

// The board activity lookup lists what each community board did: its meetings,
// its budget requests, its decisions and the land use positions it recorded.
// The decisions and the land positions are tracked files, and the rebuild
// rewrites the land positions whenever a board position is observed.
const BOARD_ACTIVITY_RELEASES = Object.freeze(["community-board-activity-lookup"]);

// Tracked files the warehouse data pull request commits that the hosted
// refresh does not list as withheld inputs, with the pinned releases built
// from them. The entity intelligence step reads the three domain snapshots
// and writes the lookup. The same step rewrites the tracked passport graph
// whenever the procurement vintage moves. Pull request checks rebuild agency
// pages, the search index and the agency entity publication from these
// releases, so a commit that carries one of these files ahead of a release
// fails them. Pull request checks rebuild the board activity lookup before
// they read it, so a pin left behind its two files fails nothing there: this
// table is the only place that notices.
//
// Three more lookups are rebuilt every night and had no publisher until
// December 30, 2026: Council matters, property sales by lot, and each board's
// budget requests. Files built from them were committed beside pins that still
// named the releases of early December.
export const REBUILT_INPUT_RELEASES = Object.freeze([
  Object.freeze({ path: "site/data/community_board_land_positions.json", releases: BOARD_ACTIVITY_RELEASES }),
  Object.freeze({ path: "site/data/community_board_resolution_pilot.json", releases: BOARD_ACTIVITY_RELEASES }),
  Object.freeze({ path: "site/data/meetings_domain_observations.json", releases: ENTITY_RELEASES }),
  Object.freeze({ path: "site/data/meeting_outcomes_snapshot.json", releases: Object.freeze(["legislative-matter-lookup"]) }),
  Object.freeze({ path: "site/data/people_domain_observations.json", releases: ENTITY_RELEASES }),
  Object.freeze({
    path: "site/data/procurement_evidence_capabilities.json",
    releases: Object.freeze(["community-board-budget-register", "community-board-budget-requests-lookup"]),
  }),
  Object.freeze({
    path: "site/data/property_domain_observations.json",
    releases: Object.freeze([...ENTITY_RELEASES, "property-cross-domain-lookup", "property-resident-snapshot"]),
  }),
  Object.freeze({ path: "site/data/rules_domain_observations.json", releases: ENTITY_RELEASES }),
  Object.freeze({ path: "worker/src/data/passport_ei_graph.json", releases: ENTITY_RELEASES }),
]);

// Every path the commit check reads, with the releases each one owes.
export const COMMIT_CHECK_ROWS = Object.freeze([...HELD_INPUT_RELEASES, ...REBUILT_INPUT_RELEASES]);

// Releases the commit check reads that the retained pin step does not
// publish. The owner command publishes each one from the rebuilt tree and
// advances its pin row, through the same publisher and under the same rules
// as that step. `vintage_field` names the recorded source age the release is
// published with. It is read from the release itself, or from `vintage_path`
// when the release carries no dated field of its own: the board constellation
// is dated by its minutes scorecard, not by the rosters it is rebuilt from.
// The board activity lookup carries the build time of its meeting index,
// which stands still when a land position is recorded, so it is dated by the
// land positions.
export const HELD_RELEASE_DATASETS = Object.freeze([
  Object.freeze({
    dataset_id: "agency-entity-publication",
    artifact_id: "agency-entity-publication",
    pin: LOOKUP_TAIL_PIN,
    path: "site/data/agency_entity_publication.json",
    vintage_field: "generated_at",
  }),
  Object.freeze({
    dataset_id: "community-board-activity-lookup",
    artifact_id: "community-board-activity-lookup",
    pin: LOOKUP_TAIL_PIN,
    path: "site/data/community_board_activity_lookup.json",
    vintage_path: "site/data/community_board_land_positions.json",
    vintage_field: "generated_at",
  }),
  Object.freeze({
    dataset_id: "community-board-budget-requests-lookup",
    artifact_id: "community-board-budget-requests-lookup",
    pin: LOOKUP_TAIL_PIN,
    path: "site/data/community_board_budget_requests_lookup.json",
    vintage_field: "generated_at",
  }),
  Object.freeze({
    dataset_id: "community-board-constellation-lookup",
    artifact_id: "community-board-constellation-lookup",
    pin: LOOKUP_TAIL_PIN,
    path: "site/data/community_board_constellation_lookup.json",
    vintage_path: "site/data/community_board_people.json",
    vintage_field: "observed_on",
  }),
  DISTRICT_ACTIVITY_PIN_DATASET,
  Object.freeze({
    dataset_id: "entity-intelligence-lookup",
    artifact_id: "entity-intelligence-lookup",
    pin: ORG_ENTITY_GEO_PIN,
    path: "site/data/entity_intelligence_lookup.json",
    vintage_field: "generated_at",
  }),
  Object.freeze({
    dataset_id: "entity-intelligence-shards-passport-graph",
    artifact_id: "entity-intelligence-shards-passport-graph",
    pin: LOOKUP_TAIL_PIN,
    path: "site/data/entity_intelligence_shards/passport_graph.json",
    vintage_field: "generated_at",
  }),
  Object.freeze({
    dataset_id: "legislative-matter-lookup",
    artifact_id: "legislative-matter-lookup",
    pin: LOOKUP_TAIL_PIN,
    path: "site/data/legislative_matter_lookup.json",
    vintage_field: "generated_at",
  }),
  Object.freeze({
    dataset_id: "notice-context-lookup",
    artifact_id: "notice-context-lookup",
    pin: LOOKUP_TAIL_PIN,
    path: "site/data/notice_context_lookup.json",
    vintage_field: "source_generated_at",
  }),
  Object.freeze({
    dataset_id: "process-conformance-lookup",
    artifact_id: "process-conformance-lookup",
    pin: LOOKUP_TAIL_PIN,
    path: "site/data/process_conformance_lookup.json",
    vintage_field: "as_of",
  }),
  Object.freeze({
    dataset_id: "property-cross-domain-lookup",
    artifact_id: "property-cross-domain-lookup",
    pin: LOOKUP_TAIL_PIN,
    path: "site/data/property_cross_domain_lookup.json",
    vintage_field: "generated_at",
  }),
]);

const LAND_OWNER = "tools/refresh_linked_land_generation.mjs";

// The installed steps that publish a release and advance its pin row, with
// the releases each one owns. Every one is a command an installed schedule
// runs with `--propose`.
export const PIN_PUBLISHING_STEPS = Object.freeze([
  Object.freeze({ owner: RETAINED_PIN_OWNER, datasets: RETAINED_PIN_DATASETS }),
  Object.freeze({ owner: HELD_INPUT_OWNER, datasets: HELD_RELEASE_DATASETS }),
  Object.freeze({ owner: LAND_OWNER, datasets: LAND_LINKED_DATASETS }),
]);

// Every release an installed step publishes, with the step that owns it. The
// step publishes a release and advances its pin row in one pull request. No
// other job writes a pin, and a tree that is not that pull request's holds
// the generation main pins. A second publisher would therefore put the
// earlier generation back until the pull request merged, and then publish the
// new one again under an id no pin names. So a release listed here has that
// step as its only publisher, and the publisher's registry pass leaves each
// one out (tools/publish_data_release.mjs).
export function pinOwnedReleases() {
  return new Map(PIN_PUBLISHING_STEPS.flatMap((step) => step.datasets.map((row) => [row.dataset_id, step.owner])));
}

// A schedule that only mentions an input in a comment does not acquire it.
// The installed schedules are shell and Python, so a comment is a line that
// starts with `#`.
function withoutComments(scheduledText) {
  return scheduledText.replace(/^[ \t]*#.*$/gm, "");
}

// The warehouse publisher selects a dataset for the shared refresh command by
// id, so its acquisition script is never spelled out in the schedule. The id
// counts only as a whole token.
function namedInSchedules(id, scheduledText) {
  return new RegExp(`(^|[^a-z0-9-])${id}($|[^a-z0-9-])`).test(scheduledText);
}

function scriptScheduled(command, scheduledText) {
  const script = command?.[1];
  return Boolean(script) && scheduledText.includes(script);
}

function landCommandScheduled(command, scheduledText) {
  if (!scheduledText.includes(LAND_OWNER)) return false;
  const key = commandKey(command);
  return LAND_BUILDERS.some((builder) => commandKey(["node", ...builder]) === key);
}

function ownerCommandScheduled(id, scheduledText) {
  if (scheduledText.includes(PUBLISHED_SOURCE_OWNER) && PUBLISHED_SOURCE_ARTIFACT_IDS.includes(id)) return true;
  return scheduledText.includes(RETAINED_PIN_OWNER) && RETAINED_PIN_ARTIFACT_IDS.includes(id);
}

function commandScheduled(command, scheduledCommands, scheduledText) {
  return scheduledCommands.has(commandKey(command)) || landCommandScheduled(command, scheduledText);
}

// A command an installed schedule names by script runs for every artifact
// that declares the same command, whichever artifact's declaration named it.
function scheduledCommandKeys(artifacts, scheduledText) {
  const commands = artifacts.flatMap((artifact) => [artifact.acquisition_command, artifact.builder_command]);
  return new Set(commands.filter((command) => scriptScheduled(command, scheduledText)).map(commandKey));
}

function heldInputRow(input, artifact, { scheduledCommands, scheduledText, produced }) {
  const owned = produced.has(artifact.id) ||
    commandScheduled(artifact.acquisition_command, scheduledCommands, scheduledText) ||
    ownerCommandScheduled(artifact.id, scheduledText) ||
    namedInSchedules(artifact.id, scheduledText);
  return {
    id: artifact.id,
    path: input.path,
    feeds: [...input.feeds],
    cadence_hours: artifact.normal_refresh_cadence_hours,
    hard_maximum_age_hours: artifact.hard_maximum_age_hours,
    acquisition: (artifact.acquisition_command || []).slice(1).join(" "),
    owner: owned ? "scheduled" : "orphaned",
  };
}

/**
 * Compare every input the hosted refresh withholds with what the installed
 * warehouse schedules acquire. The hosted run puts such an input back and
 * waits for the rail that publishes its pinned release. An input no installed
 * schedule acquires is withheld on every run and delivered by none, so it
 * ages without a failure anywhere. An input is scheduled when those schedules
 * name its acquisition command, select it by id, or run an owner command
 * that names it, outside a comment. Rows keep the order of the withheld
 * inputs they were given.
 */
export function classifyHeldInputs({ artifacts, heldInputs, scheduledText, producerIds = [] }) {
  const byId = new Map(artifacts.map((artifact) => [artifact.id, artifact]));
  const running = withoutComments(scheduledText);
  const context = {
    scheduledCommands: scheduledCommandKeys(artifacts, running),
    scheduledText: running,
    produced: new Set(producerIds),
  };
  const rows = [];
  for (const input of heldInputs) {
    const artifact = byId.get(input.artifact_id);
    if (artifact) rows.push(heldInputRow(input, artifact, context));
  }
  return rows;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Where an installed schedule starts an owner command with `--propose`.
function proposalStarts(owner, scheduledText) {
  const started = new RegExp(`${escapeRegExp(owner)}"?,?\\s+"?--propose\\b`, "g");
  return Array.from(scheduledText.matchAll(started), (match) => match.index);
}

// Whether the command that starts at `start` runs for every release its owner
// lists: nothing up to the end of its last continued line narrows it with
// `--only`. A run narrowed to one release publishes that release and no other.
function runsForEveryRelease(scheduledText, start) {
  const command = scheduledText.slice(start).match(/(?:.*\\\n)*.*/)[0];
  return !/\s--only\s/.test(`${command} `);
}

function proposesEveryRelease(owner, scheduledText) {
  return proposalStarts(owner, scheduledText).some((start) => runsForEveryRelease(scheduledText, start));
}

function ownedReleases(step) {
  return step.datasets.map((row) => [row.dataset_id, step.owner]);
}

function installedPublishers(steps, scheduledText) {
  const installed = steps.filter((step) => proposesEveryRelease(step.owner, scheduledText));
  return new Map(installed.flatMap(ownedReleases));
}

function releasesFedBy(input) {
  return input.feeds.map((datasetId) => [datasetId, input.path]);
}

function filesOf(pairs, datasetId) {
  return [...new Set(pairs.filter(([id]) => id === datasetId).map(([, path]) => path))];
}

/**
 * Compare every pinned release built from a tracked file with the installed
 * steps that publish a release and advance its pin. Pull request checks
 * restore the release its pin names, so a tracked file that moves while no
 * installed step publishes the release leaves the pin on the old bytes, with
 * no failure anywhere. `inputs` are tracked files with the releases each one
 * feeds, as `GATED_PIN_INPUTS`, `deriveRebuildPinnedInputs` and the commit
 * check list them. A release has a publisher when an installed schedule runs
 * a step that owns it for all that step's releases, outside a comment. Rows
 * and the files in each keep the order in which `inputs` first names them.
 */
export function classifyRebuiltReleases({ inputs, scheduledText, steps = PIN_PUBLISHING_STEPS }) {
  const publishers = installedPublishers(steps, withoutComments(scheduledText));
  const pairs = inputs.flatMap(releasesFedBy);
  const releases = [...new Set(pairs.map(([datasetId]) => datasetId))];
  return releases.map((datasetId) => ({
    dataset_id: datasetId,
    built_from: filesOf(pairs, datasetId),
    publisher: publishers.get(datasetId) || null,
  }));
}
