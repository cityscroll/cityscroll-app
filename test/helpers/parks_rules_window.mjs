/**
 * Parks rules expectations follow the committed rules artifact.
 *
 * Request 20260521021 (start 2026-06-01) is inside a 180-day window that
 * opens on 2026-06-01 and outside one that opens on 2026-06-02. Tests bind
 * the Parks rules status to whether that row is still in the artifact, so a
 * window roll-off and the committed file agree with the same assertions.
 *
 * Parks always has contracts, obligations and staffing. Rules and meetings
 * each add a matched category while their own snapshot holds a Parks row.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parksMeetingsWindow } from "./parks_meetings_window.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const PARKS_RULE_REQUEST_ID = "20260521021";
const PARKS_AGENCY = /parks and recreation/i;

export function parksRulesWindow() {
  const rules = JSON.parse(readFileSync(join(ROOT, "site/data/rules_domain_observations.json"), "utf8"));
  const parksRows = (rules.rows || []).filter((row) => PARKS_AGENCY.test(row.agency_name || ""));
  const present = parksRows.length > 0;
  const categories = 3 + Number(present) + Number(parksMeetingsWindow().present);
  return {
    rules,
    present,
    status: present ? "matched" : "empty",
    matchedCategories: categories,
    connectionCards: categories,
    issuedRuleCards: present ? 1 : 0,
  };
}

export function realRuleDocumentRow(rules) {
  const rows = rules?.rows || [];
  const pinned = rows.find((row) => row.request_id === PARKS_RULE_REQUEST_ID);
  if (pinned) return pinned;
  return [...rows].sort((left, right) => String(right.start_date || right.schedule?.starts_at || "")
    .localeCompare(String(left.start_date || left.schedule?.starts_at || "")))[0] || null;
}
