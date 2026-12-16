import { homedir } from "node:os";
import { join } from "node:path";

import { resolveCredentialSource } from "./credential_files.mjs";

export const COUNCIL_ACQUISITION_TOOL = "tools/acquire_upcoming_council_meetings.mjs";
export const ESTATE_LEGISTAR_TOKEN_BASENAME = "legistar-api.token";
export const ESTATE_LEGISTAR_TOKEN_FLAG = "CITYSCROLL_USE_ESTATE_LEGISTAR_TOKEN";

/**
 * Environment for one refresh child.
 *
 * The scheduled publisher sets the estate-token flag on the Council refresh
 * only. This attaches the home-relative estate file to that acquisition child
 * and to no other command. An explicit file or inline variable wins and is
 * left untouched. A missing, unreadable, blank, or group-readable file is not
 * attached, so the child keeps the last-known-good artifact. Hosted CI never
 * consults the file.
 */
export function councilAcquisitionChildEnv(command, env, requested, io = {}) {
  if (!requested || env?.GITHUB_ACTIONS === "true") return undefined;
  if (command?.[1] !== COUNCIL_ACQUISITION_TOOL) return undefined;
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
