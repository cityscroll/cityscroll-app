import { homedir } from "node:os";
import { join } from "node:path";

import { resolveCredentialSource } from "./credential_files.mjs";

export const COUNCIL_ACQUISITION_TOOL = "tools/acquire_upcoming_council_meetings.mjs";
export const ROLL_CALL_SESSION_TOOL = "tools/build_official_roll_call_tranche.mjs";
export const ESTATE_LEGISTAR_TOKEN_BASENAME = "legistar-api.token";
export const ESTATE_LEGISTAR_TOKEN_FLAG = "CITYSCROLL_USE_ESTATE_LEGISTAR_TOKEN";

function legistarCredentialCommand(command) {
  if (command?.[1] === COUNCIL_ACQUISITION_TOOL) return true;
  return command?.[1] === ROLL_CALL_SESSION_TOOL && command.includes("--session");
}

/**
 * Environment for one refresh child.
 *
 * The scheduled publisher sets the estate-token flag on the Council refresh
 * and the full-session roll-call tranche. This attaches the home-relative
 * estate file to those children and to no other command. An explicit file or
 * inline variable wins and is left untouched. A missing, unreadable, blank,
 * or group-readable file is not attached, so the child keeps the
 * last-known-good artifact. Hosted CI never consults the file.
 */
export function councilAcquisitionChildEnv(command, env, requested, io = {}) {
  if (!requested || env?.GITHUB_ACTIONS === "true") return undefined;
  if (!legistarCredentialCommand(command)) return undefined;
  if (String(env.LEGISTAR_API_TOKEN_FILE || "").trim() || String(env.LEGISTAR_API_TOKEN || "").trim()) {
    return undefined;
  }
  const tokenFile = join(env.HOME || homedir(), ".config", "estate", ESTATE_LEGISTAR_TOKEN_BASENAME);
  const resolution = resolveCredentialSource({
    fileVars: ["LEGISTAR_API_TOKEN_FILE"],
    env: { LEGISTAR_API_TOKEN_FILE: tokenFile },
    requireOwnerOnly: true,
    readTextFile: io.readTextFile,
    statFile: io.statFile,
  });
  if (!resolution.value) return undefined;
  const child = { ...env, LEGISTAR_API_TOKEN_FILE: tokenFile };
  delete child[ESTATE_LEGISTAR_TOKEN_FLAG];
  return child;
}
