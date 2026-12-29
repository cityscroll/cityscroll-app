// Characterization: matter-centric Council meeting outcomes (scan list).
// Replaces the N× four-stage lifecycle chain dump with summary chips, short
// titles, outcome badges, and progressive disclosure.
//
//   node --test test/meeting_view_readability.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { buildMeetingOutcomes } from "../worker/src/lib/meeting_outcomes.mjs";
import { buildPhaseViewForMatter } from "../site/meeting_phase_spine.mjs";
import { resolveMatterDestination } from "../site/legislative_matter_availability.mjs";
import { councilMatterFollowMarkup } from "../site/council_matter_watch.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = JSON.parse(
  readFileSync(join(ROOT, "test/contract/fixtures/meeting_outcomes.json"), "utf8"),
);


function fdate(s) { return s ? String(s).slice(0, 10) : ""; }
function cleanText(s) { return String(s || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(); }
function escUiHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}













