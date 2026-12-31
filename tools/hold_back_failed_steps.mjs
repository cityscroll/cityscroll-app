#!/usr/bin/env node
/**
 * Hold back what a failed rebuild step reads, and deliver the rest of a night.
 *
 * Until December 31, 2026 one failed step stopped a whole night: exam lists that were a day too old kept
 * rules, appointments, Council matters, parcels and land projects from being delivered. A step that fails
 * now keeps its previous output, and the datasets it reads go back to the copies the previous output was
 * built from. Inputs and outputs stay one generation. A step that reads a shared file holds that whole
 * file back.
 *
 *   --plan --receipt <rebuild receipt> [--keep <steps>] [--hold <datasets>] [--taken <datasets>]
 *                    print the steps to keep and the datasets to hold back after this pass. Both lists only
 *                    grow. `new` is false when the pass had no failure that was not already held back.
 *   --put-back <datasets> --worktree <dir>
 *                    put the committed copies back in the index and the tree. A release published before the
 *                    rebuild goes back to the committed one first; when the store refuses, nothing moves.
 *   --take-again <datasets> --from <tree> --worktree <dir>
 *                    stage them again as acquired, for a night that is refused whole and checked again after a
 *                    fix. One whose release went back stays back, and is printed.
 *
 * It runs no builder and no test, and asks no publisher.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DISTRICT_ACTIVITY_PIN_DATASET, LAND_GIT_PATHS, LAND_LINKED_DATASETS, RETAINED_PIN_DATASETS } from "./lib/linked_release_generation.mjs";
import { putBackPublishedRelease } from "./release_held_inputs.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = "ops/first-class-refresh/committed-read-models.json";
/** Every step waits for this one. It guards the night and writes nothing the others read. */
const GUARD = "publication-guard";
const DERIVED = "derived-json-build-boundary";
const DERIVED_MANIFEST = "warehouse/derived_json_build_manifest.json";
const DATA = "site/data";
const PROOF = "warehouse/receipts/proof";

const dataset = (id, paths, { reads = paths, releases = [] } = {}) => Object.freeze({ id, paths: Object.freeze(paths), reads: Object.freeze(reads), releases: Object.freeze(releases) });
const shared = (id) => dataset(id, [], { reads: RETAINED_PIN_DATASETS.filter((row) => row.dataset_id === id).map((row) => row.path) });

/** What a night acquires: the files that carry each dataset, and any release published before the rebuild. */
export const NIGHT_DATASETS = Object.freeze([
  dataset("upcoming-council-meetings", [`${DATA}/upcoming_council_meetings.json`, `${DATA}/legistar_sources/verification_receipts/upcoming_council_meetings_latest.json`]),
  dataset("official-roll-call-session", [`${DATA}/people_domain_observations.json`, `${DATA}/official_roll_call_session.json`], { reads: [`${DATA}/people_domain_observations.json`, `${DATA}/official_roll_call_session.json`, `${DATA}/person_votes_lookup.json`] }),
  dataset("procurement-codes", [`${DATA}/procurement_codes`, `${DATA}/procurement_code_catalog_manifest.json`, "worker/src/data/nyc_commodity_l3_categories.json"]),
  dataset("city-record-pin-chain", [`${DATA}/city_record_pin_chain_warehouse_lookup.json`, "worker/src/data/city_record_pin_chain_warehouse_lookup.json"]),
  dataset("agency-procurement-history", [`${DATA}/agency_procurement_history.json`, `${PROOF}/checkbook_contracts_population_latest.json`, `${DATA}/procurement_evidence_capabilities.json`, `${DATA}/source_health_observations.json`],
    { reads: [`${DATA}/agency_procurement_history.json`, `${PROOF}/checkbook_contracts_population_latest.json`] }),
  dataset("staffing-exams", [`${DATA}/exam_sources`], { reads: [`${DATA}/exam_sources`, `${DATA}/staffing_exams.json`] }),
  dataset("rules-domain", [`${DATA}/rules_domain_observations.json`], { releases: [DISTRICT_ACTIVITY_PIN_DATASET] }),
  dataset("bsa-calendar", [`${DATA}/bsa_calendar.json`]),
  dataset("contracts-open", [`${DATA}/money_default_open.json`]),
  dataset("contracts-resident-snapshot", [`${DATA}/money_resident_snapshot.json`]),
  dataset("meetings-domain", [`${DATA}/meetings_domain_observations.json`]),
  dataset("staffing-hires", [`${DATA}/staffing_default_hires.json`]),
  dataset("community-board-people", [`${DATA}/community_board_people.json`]),
  dataset("community-board-committees", [`${DATA}/non_council_outcome_sources/community_board_committees.json`]),
  dataset("land-projects", [...LAND_GIT_PATHS.filter((file) => !file.endsWith("-release-pin.json")), `${DATA}/land-project-geometry`], {
    reads: [`${DATA}/land_default_ulurp.json`, `${DATA}/land-project-geometry`, ...LAND_LINKED_DATASETS.map((row) => row.path)],
    releases: LAND_LINKED_DATASETS,
  }),
  dataset("e-designation-project-digest", ["warehouse/fixtures/e-designations", `${DATA}/e_designation_project_digest.json`, `${PROOF}/e_designation_project_digest_latest.json`]),
  dataset("later-housing-activity", ["warehouse/fixtures/housing-project-activity", `${DATA}/later_housing_activity.json`, `${PROOF}/later_housing_activity_latest.json`]),
  dataset("neighborhood-gazetteer", [`${DATA}/neighborhood_gazetteer.json`, `${DATA}/neighborhood_gazetteer_receipt.json`]),
  dataset("tax-lien-sale-summary", [`${DATA}/tax_lien_sale_summary.json`, `${PROOF}/tax_lien_sale_calibration_latest.json`]),
  dataset("capital-project-beside-a-notice", [`${DATA}/procurement_project_context.json`]),
  dataset("open-contract-addresses", [`${DATA}/contract_action_address_locations.json`]),
  dataset("rule-adoption-timing", [`${DATA}/rules_adoption_lag_model.json`]),
  dataset("property-sale-timing", [`${DATA}/property_sources`, `${DATA}/property_disposition_timing_model.json`]),
  dataset("land-review-outcomes", [`${DATA}/zoning_statistics.json`, "worker/src/data/zoning_statistics.json", `${PROOF}/zap-zoning-statistics_latest.json`]),
  dataset("board-minutes", [`${DATA}/non_council_outcome_sources/verification_receipts/cb_minutes_publication_probes.json`, `${DATA}/non_council_outcome_sources/cb_minutes_gap_report.json`, `${DATA}/community_board_minutes_gap.json`, "site/community-boards/index.html"]),
  dataset("council-matters", [`${DATA}/meeting_outcomes_snapshot.json`]),
  // Read by another job during the day and copied in. The caller puts these back together.
  shared("community-board-budget-register"),
  shared("community-board-geography-lookup"),
  shared("meeting-geography-backfill"),
  shared("official-cfb-influence-lookup"),
  shared("person-hub-lookup"),
  dataset("property-domain", [`${DATA}/property_domain_observations.json`]),
]);

const byId = new Map(NIGHT_DATASETS.map((entry) => [entry.id, entry]));
const git = (root, args) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 1 << 28 });

const IMPORT = /(?:from|import\(|import)\s*["'](\.[^"']+\.m?js)["']/g;

/**
 * How code names a file: with its extension, or as a folder. `manifest.json` alone says nothing, so its folder
 * counts. A built page is named in full, because `/exams/` alone is the address other pages link to.
 */
const names = (file) => {
  const base = path.basename(file);
  if (/^site\/(?!data\/)/.test(file)) return file.replace(/\/index\.html$/, "");
  if (/^(manifest|index)\.[a-z]+$/.test(base)) return `${path.basename(path.dirname(file))}/`;
  return path.extname(base) ? base : `(?:data/${base}|${base}/)`;
};
const mention = (files) => new RegExp(`(?<![A-Za-z0-9_-])(?:${files.map(names).join("|")})`);

/**
 * The night's datasets behind each step: those its builder or a module it imports names, those behind each
 * derived file it names, and those behind an earlier step it waits for. A name that is only mentioned counts
 * too. That holds back too much rather than too little, and the checks still compare every page with what it
 * is built from. The step that writes every derived file reads them all, so waiting for it says nothing about
 * which of its files are read; their names do.
 */
export function stepDatasets(registry, root = ROOT, datasets = NIGHT_DATASETS) {
  const manifest = path.join(root, DERIVED_MANIFEST);
  const families = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")).generated_families : [];
  const marks = [
    ...datasets.map((entry) => ({ dataset: entry.id, test: mention(entry.reads) })),
    ...families.map((family) => ({ family, test: mention(family.output_paths) })),
  ];
  const marked = (text) => marks.filter((mark) => mark.test.test(text));
  const files = new Map();
  const source = (file) => {
    if (!files.has(file)) {
      const absolute = path.join(root, file);
      const text = existsSync(absolute) ? readFileSync(absolute, "utf8") : "";
      files.set(file, { marks: marked(text), imports: Array.from(text.matchAll(IMPORT), ([, target]) => path.join(path.dirname(file), target)) });
    }
    return files.get(file);
  };
  // A derived file can be made from another, so what is behind one is behind the next.
  const follow = (tools, found = new Set(), seen = new Set()) => {
    const next = tools.filter((file) => !seen.has(file));
    next.forEach((file) => seen.add(file));
    next.map(source).forEach((read) => { take(read.marks, found, seen); follow(read.imports, found, seen); });
    return found;
  };
  const take = (list, found, seen) => list.filter((mark) => !seen.has(mark)).forEach((mark) => {
    seen.add(mark);
    if (mark.dataset) found.add(mark.dataset);
    else { take(marked(mark.family.source_paths.join("\n")), found, seen); follow([mark.family.generator], found, seen); }
  });
  const steps = new Map();
  registry.rebuild_sequence.forEach((step) => {
    const found = new Set((step.after || []).filter((id) => id !== GUARD && id !== DERIVED).flatMap((id) => Array.from(steps.get(id) || [])));
    if (step.id === DERIVED) take(marks.filter((mark) => mark.family), found, new Set());
    steps.set(step.id, follow([step.command[0], ...(step.covers || [])], found));
  });
  return steps;
}

/** Whether the night changed a dataset. One that did not move has nothing to hold back. */
export function movedDatasets(root, { taken = [], datasets = NIGHT_DATASETS } = {}) {
  const changed = git(root, ["diff", "--cached", "--name-only", "HEAD"]).stdout.split("\n").filter(Boolean);
  const pinRow = (text, id) => { try { return JSON.parse(text).datasets.find((row) => row.dataset_id === id)?.release_id; } catch { return null; } };
  return datasets.filter((entry) => taken.includes(entry.id)
    || changed.some((file) => entry.paths.some((own) => file === own || file.startsWith(`${own}/`)))
    || entry.releases.some((row) => changed.includes(row.pin)
      && pinRow(git(root, ["show", `:${row.pin}`]).stdout, row.dataset_id) !== pinRow(git(root, ["show", `HEAD:${row.pin}`]).stdout, row.dataset_id)))
    .map((entry) => entry.id);
}

/**
 * What the next pass keeps and holds back. Neither list ever loses an entry, so a night can only settle or
 * run out of passes. A step whose own input could not be acquired counts as failed. One that waited for a
 * failed step does not: it runs in the next pass. `unread` names the inputs nobody could read. They are on
 * their old copy already, so there is nothing to put back, and they are held back like the others.
 *
 * A dataset and a step can share a name: the exam lists and the step that builds from them are both
 * `staffing-exams`. So a step waited only when what blocked it is an earlier step of the receipt that did
 * not succeed. On December 31, 2026 the exam step was read as waiting for itself, nothing was held back,
 * and the 31 steps behind it stopped the night. A later step missing that same input waits as well: once
 * the step of that name keeps its previous output the input is the previous copy, and the rebuild no
 * longer counts it missing (`inputsStillMissing`).
 */
export function planHoldBack(receipt, { keep = [], hold = [], reads, moved }) {
  const unfinished = new Set();
  const failed = [];
  for (const step of receipt.steps) {
    const waited = unfinished.has(step.blocked_by);
    if (step.status === "failed" || (step.status === "skipped" && step.blocked_by && !waited)) failed.push(step);
    if (step.status !== "succeeded") unfinished.add(step.id);
  }
  const fresh = failed.filter((step) => !keep.includes(step.id));
  const behind = fresh.map((step) => ({
    step: step.id,
    reason: step.reason || (step.blocked_by ? `its input ${step.blocked_by} was not acquired` : `exit ${step.exit_code}`),
    datasets: [...(reads.get(step.id) || [])].filter((id) => moved.includes(id)),
    unread: !step.reason && step.blocked_by ? [step.blocked_by] : [],
  }));
  return {
    new: fresh.length > 0,
    keep: [...new Set([...keep, ...fresh.map((step) => step.id)])],
    hold: [...new Set([...hold, ...behind.flatMap((row) => row.datasets)])],
    unread: [...new Set(behind.flatMap((row) => row.unread))],
    failed: behind,
  };
}

const entriesOf = (ids) => ids.map((id) => {
  if (!byId.has(id)) throw new Error(`unknown dataset: ${id}`);
  return byId.get(id);
});

/** Put the committed copy of each dataset back in the index and the tree. */
export function putBackDatasets({ worktree, ids, putBackRelease = putBackPublishedRelease }) {
  const entries = entriesOf(ids);
  // The store first. While it still serves the night's release, the committed files would describe another.
  for (const release of entries.flatMap((entry) => entry.releases)) {
    const result = putBackRelease({ worktree, dataset: release });
    if (result.status === "kept") throw new Error(`the release of ${release.dataset_id} could not be put back: ${result.reason}`);
    if (result.status === "put_back" && git(worktree, ["add", "-u", "--", release.pin]).status !== 0) throw new Error(`${release.pin} could not be staged`);
  }
  for (const file of entries.flatMap((entry) => entry.paths)) {
    const committed = git(worktree, ["ls-tree", "-r", "--name-only", "HEAD", "--", file]).stdout.trim();
    // A folder can hold files the night added. They leave the index, and the caller clears them from the tree.
    if (git(worktree, ["reset", "--quiet", "HEAD", "--", file]).status !== 0) throw new Error(`${file} could not be put back`);
    if (committed && git(worktree, ["checkout", "--quiet", "HEAD", "--", file]).status !== 0) throw new Error(`${file} could not be put back`);
  }
}

/** Stage the night's own copy again. A release that went back cannot be served again from here. */
export function takeDatasetsAgain({ worktree, ids, tree }) {
  const entries = entriesOf(ids);
  for (const file of entries.filter((entry) => !entry.releases.length).flatMap((entry) => entry.paths)) {
    if (!git(worktree, ["ls-tree", "-r", "--name-only", tree, "--", file]).stdout.trim()) continue;
    if (git(worktree, ["checkout", "--quiet", tree, "--", file]).status !== 0) throw new Error(`${file} could not be staged again`);
  }
  return entries.filter((entry) => entry.releases.length).map((entry) => entry.id);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const value = (flag) => { const at = process.argv.indexOf(flag); return at > 0 ? process.argv[at + 1] : null; };
  const list = (flag) => (value(flag) || "").split(",").map((id) => id.trim()).filter(Boolean);
  const worktree = path.resolve(value("--worktree") || process.cwd());
  if (process.argv.includes("--plan") && value("--receipt")) {
    const registry = JSON.parse(readFileSync(path.join(worktree, REGISTRY), "utf8"));
    const receipt = JSON.parse(readFileSync(path.resolve(value("--receipt")), "utf8"));
    console.log(JSON.stringify(planHoldBack(receipt, {
      keep: list("--keep"), hold: list("--hold"), reads: stepDatasets(registry, worktree), moved: movedDatasets(worktree, { taken: list("--taken") }),
    })));
  } else if (list("--take-again").length && value("--from")) {
    console.log(takeDatasetsAgain({ worktree, ids: list("--take-again"), tree: value("--from") }).join(","));
  } else if (list("--put-back").length) {
    putBackDatasets({ worktree, ids: list("--put-back") });
  } else {
    throw new Error("usage: --plan --receipt <file> [--keep <steps>] [--hold <datasets>] [--taken <datasets>] | --put-back <datasets> | --take-again <datasets> --from <tree>");
  }
}
