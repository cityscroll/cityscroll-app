/**
 * Parks meetings expectations follow the committed meetings artifact.
 *
 * The meetings snapshot keeps the 120 most recent City Record hearing and
 * meeting rows of a 180-day window. A Parks hearing is in it only while it is
 * among those rows, so a refresh can carry none. Tests bind the Parks meetings
 * status to whether the artifact holds a Parks row, so a refreshed snapshot
 * and the releases rebuilt from it agree with the same assertions.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const PARKS_AGENCY = /parks and recreation/i;

export function parksMeetingsWindow() {
  const meetings = JSON.parse(readFileSync(join(ROOT, "site/data/meetings_domain_observations.json"), "utf8"));
  const present = (meetings.rows || []).some((row) => PARKS_AGENCY.test(row.agency_name || ""));
  return { present, status: present ? "matched" : "empty" };
}
