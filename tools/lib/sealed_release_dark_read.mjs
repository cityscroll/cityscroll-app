/**
 * Dark reads for the Checkbook and Land public release pilots.
 *
 * The manifest selector may ask for a sealed read. The bytes returned to the
 * caller are always the incumbent files. A missing selector, a flag that is
 * not "true", or a release that cannot be read keeps that incumbent response
 * and records the outcome. Nothing here publishes, locks, or edits a cron.
 *
 * Verify:
 *   node --test test/sealed_release_dark_read.test.mjs
 *
 * Reversal: leave the selector unpublished and SEALED_GROUP_READS unset.
 * The deployed revision keeps serving the incumbent. Revert this module to
 * remove the telemetry.
 */
import {
  SEALED_GROUP_READS_FLAG,
  SEALED_PILOTS,
  SealedReleaseError,
  inventoryDigest,
  readSealedRelease,
  sealedGroupReadsEnabled,
} from "./public_release_manifest.mjs";

export const SELECTOR_SCHEMA = "cityscroll.sealed_reader_selector.v1";
export const DARK_READ_TELEMETRY_SCHEMA = "cityscroll.sealed_release_dark_telemetry.v1";
export const READINESS_OBSERVATION_SCHEMA = "cityscroll.sealed_release_readiness_observation.v1";
export const DARK_INSTALL_SCHEMA = "cityscroll.sealed_release_dark_install.v1";
const PILOTS = Object.freeze(["checkbook", "land"]);
const COMMIT_RE = /^[0-9a-f]{40}$/;

export function interpretSelector(selector) {
  const pilots = { checkbook: "incumbent", land: "incumbent" };
  if (!selector || selector.schema !== SELECTOR_SCHEMA || selector.revision !== 1 || !selector.pilots || typeof selector.pilots !== "object") {
    return Object.freeze({ available: false, ...pilots });
  }
  for (const operation of PILOTS) {
    if (selector.pilots[operation] === "dark") pilots[operation] = "dark";
  }
  return Object.freeze({ available: true, ...pilots });
}

async function digestIncumbent(files) {
  const shards = [];
  for (const file of files || []) {
    const bytes = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes);
    const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((byte) => byte.toString(16).padStart(2, "0")).join("");
    shards.push({ path: file.path, bytes: bytes.byteLength, sha256 });
  }
  return inventoryDigest(shards);
}

function telemetryBase({ operation, appCommit, incumbentDigest }) {
  return {
    schema: DARK_READ_TELEMETRY_SCHEMA,
    operation,
    app_commit: appCommit,
    served: "incumbent",
    authoritative_writer: "incumbent",
    incumbent_digest: incumbentDigest,
    sealed_digest: null,
    mismatch: false,
    rolled_back: false,
    outcome: "incumbent",
    refusal: null,
    response_changed: false,
  };
}

export async function darkReadPilot({
  operation,
  incumbentFiles,
  selector,
  transport,
  now,
  appCommit,
  env = null,
  cache = undefined,
} = {}) {
  if (!SEALED_PILOTS[operation]) {
    throw new SealedReleaseError("operation", "operation is not a sealed pilot");
  }
  const incumbentDigest = await digestIncumbent(incumbentFiles);
  const base = telemetryBase({ operation, appCommit, incumbentDigest });
  const choice = interpretSelector(selector);
  if (choice[operation] !== "dark" || !sealedGroupReadsEnabled(env)) {
    return { telemetry: base, response: incumbentFiles };
  }
  let read;
  try {
    read = await readSealedRelease({
      operation,
      transport,
      now,
      appCommit,
      env,
      cache,
    });
  } catch (error) {
    return {
      telemetry: {
        ...base,
        outcome: "refused",
        refusal: error instanceof SealedReleaseError ? error.code : "unreadable",
      },
      response: incumbentFiles,
    };
  }
  if (read.status !== "read") return { telemetry: base, response: incumbentFiles };
  const mismatch = read.input_digest !== incumbentDigest;
  let outcome = "match";
  if (read.rolled_back) outcome = "rollback";
  else if (mismatch) outcome = "mismatch";
  return {
    telemetry: {
      ...base,
      sealed_digest: read.input_digest,
      mismatch,
      rolled_back: read.rolled_back === true,
      outcome,
      group_id: read.group_id,
      producer_commit: read.producer_commit,
    },
    response: incumbentFiles,
  };
}

export function darkReadInstallation({ appCommit, committedFlag = "false" } = {}) {
  if (!COMMIT_RE.test(String(appCommit || ""))) {
    throw new SealedReleaseError("app_pin", "app commit is not a commit");
  }
  if (committedFlag !== "false") {
    throw new SealedReleaseError("live_switch", "dark reads stay off in the committed configuration");
  }
  return Object.freeze({
    schema: DARK_INSTALL_SCHEMA,
    app_commit: appCommit,
    mode: "dark",
    authoritative: "incumbent",
    writes: false,
    cron_changed: false,
    route_defaults_changed: false,
    committed_flag: committedFlag,
    flag: SEALED_GROUP_READS_FLAG,
    pilots: PILOTS,
    reversal: "Leave the selector unpublished and SEALED_GROUP_READS unset. The deployed revision keeps serving the incumbent. Revert the dark-read module to remove telemetry.",
  });
}

/**
 * Run both pilots for one app revision. `readinessSink` receives one
 * observation. The sink is caller-owned; this function does not write.
 */
export async function deployDarkReads({
  incumbentByPilot,
  selector,
  transportFor,
  now,
  appCommit,
  env = null,
  readinessSink = null,
} = {}) {
  const installation = darkReadInstallation({ appCommit });
  const results = [];
  for (const operation of PILOTS) {
    results.push(await darkReadPilot({
      operation,
      incumbentFiles: incumbentByPilot?.[operation],
      selector,
      transport: transportFor(operation),
      now,
      appCommit,
      env,
    }));
  }
  const observation = {
    schema: READINESS_OBSERVATION_SCHEMA,
    gate: "sealed-release-dark-read",
    app_commit: appCommit,
    writes: false,
    served_incumbent: results.every((item) => item.telemetry.served === "incumbent" && item.response === incumbentByPilot[item.telemetry.operation]),
    pilots: results.map((item) => ({
      operation: item.telemetry.operation,
      outcome: item.telemetry.outcome,
      mismatch: item.telemetry.mismatch,
      rolled_back: item.telemetry.rolled_back,
      incumbent_digest: item.telemetry.incumbent_digest,
      sealed_digest: item.telemetry.sealed_digest,
      refusal: item.telemetry.refusal,
    })),
  };
  if (typeof readinessSink === "function") readinessSink(observation);
  return { installation, observation, results };
}
