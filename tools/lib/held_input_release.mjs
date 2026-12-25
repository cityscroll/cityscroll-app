// A Git input the hosted refresh withholds because a pinned release is built
// from it, and that the warehouse data pull request delivers instead. That
// rail is the only one that can publish a release, so it acquires the input,
// and its owner command refuses the commit unless every release named here is
// pinned at the bytes rebuilt from that input. Pull request checks rebuild
// those releases from the committed input and compare them with the pins.
import {
  LAND_BUILDERS,
  PUBLISHED_SOURCE_ARTIFACT_IDS,
  PUBLISHED_SOURCE_OWNER,
  RETAINED_PIN_ARTIFACT_IDS,
  RETAINED_PIN_OWNER,
  commandKey,
} from "./linked_release_generation.mjs";

export const HELD_INPUT_OWNER = "tools/release_held_inputs.mjs";
export const HELD_INPUT_RELEASES = Object.freeze([
  Object.freeze({
    artifact_id: "contracts-open",
    path: "site/data/money_default_open.json",
    releases: Object.freeze(["agency-constellation-lookup"]),
  }),
]);

const LAND_OWNER = "tools/refresh_linked_land_generation.mjs";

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
 * that names it. Rows keep the order of the withheld inputs they were given.
 */
export function classifyHeldInputs({ artifacts, heldInputs, scheduledText, producerIds = [] }) {
  const byId = new Map(artifacts.map((artifact) => [artifact.id, artifact]));
  const context = {
    scheduledCommands: scheduledCommandKeys(artifacts, scheduledText),
    scheduledText,
    produced: new Set(producerIds),
  };
  const rows = [];
  for (const input of heldInputs) {
    const artifact = byId.get(input.artifact_id);
    if (artifact) rows.push(heldInputRow(input, artifact, context));
  }
  return rows;
}
