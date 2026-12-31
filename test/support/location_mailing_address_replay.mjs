#!/usr/bin/env node
// Pinned replay for the rule that a mailing address does not place a notice.
//
// Runs the notice place derivation twice, offline, over the same frozen notice rows: once
// with the modules of a base revision and once with the current checkout. The rows are every
// notice-shaped row in the hand-labelled location corpora and the notice fixtures of this
// repository; each input file is recorded by content hash. A larger frozen file of notices
// (JSON lines, one notice per line) can be added with --notices.
//
//   node test/support/location_mailing_address_replay.mjs --base <revision> [--notices FILE] [--list-limit N] [--receipt FILE]
//
// Exit status is 0 only when no notice lost a borough that its own title names.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const COMMAND = "node test/support/location_mailing_address_replay.mjs --base <revision>";
const MODULES = ["site/location_derivation.mjs", "site/location_extract.mjs", "tools/lib/district_activity.mjs"];
const CORPUS_ROOTS = ["test/contract/fixtures", "test/fixtures", "ontology/fixtures"];
const HAND_LABELLED = new Set([
  "test/contract/fixtures/affected_area_golden.json",
  "test/contract/fixtures/property_location_golden.json",
]);
const LENSES = ["money", "matter", "meetings", "rules"];
const MAX_INPUT_BYTES = 8 * 1024 * 1024;

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || value === undefined) {
      console.error(`Usage: ${COMMAND} [--notices FILE] [--list-limit N] [--receipt FILE]`);
      process.exit(2);
    }
    args[key.slice(2)] = value;
  }
  return args;
}

const git = (args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 });
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const posix = (path) => path.split(sep).join("/");

/** A City Record notice row: an id, a title, and at least one other published column. */
function isNoticeRow(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    && (typeof value.request_id === "string" || typeof value.request_id === "number")
    && typeof value.short_title === "string"
    && (typeof value.agency_name === "string" || typeof value.additional_description_1 === "string");
}

function collectRows(value, out) {
  if (Array.isArray(value)) {
    for (const entry of value) collectRows(entry, out);
  } else if (value && typeof value === "object") {
    if (isNoticeRow(value)) out.push(value);
    else for (const entry of Object.values(value)) collectRows(entry, out);
  }
}

function repositoryInputs() {
  const inputs = [];
  for (const root of CORPUS_ROOTS) {
    for (const entry of readdirSync(join(ROOT, root), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const path = join(entry.parentPath, entry.name);
      if (statSync(path).size > MAX_INPUT_BYTES) continue;
      const bytes = readFileSync(path);
      let parsed;
      try {
        parsed = JSON.parse(bytes.toString("utf8"));
      } catch {
        continue;
      }
      const rows = [];
      collectRows(parsed, rows);
      if (!rows.length) continue;
      const name = posix(relative(ROOT, path));
      inputs.push({ path: name, sha256: sha256(bytes), bytes: bytes.length, rows, hand_labelled: HAND_LABELLED.has(name) });
    }
  }
  return inputs.sort((a, b) => a.path.localeCompare(b.path));
}

function noticeFileInput(file) {
  const bytes = readFileSync(file);
  const rows = bytes.toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter(isNoticeRow);
  // The file is outside the repository: the receipt names it by content hash, not by path.
  return { path: `frozen notices file (${basename(file)}, not in the repository)`, sha256: sha256(bytes), bytes: bytes.length, rows, hand_labelled: false };
}

/** Write the base revision's modules to a scratch folder, importing everything else from this checkout. */
function materializeBase(base, dir) {
  const absolute = (fromModule, specifier) => {
    const target = posix(relative(ROOT, resolve(ROOT, dirname(fromModule), specifier)));
    return MODULES.includes(target)
      ? pathToFileURL(join(dir, basename(target))).href
      : pathToFileURL(join(ROOT, target)).href;
  };
  const blobs = {};
  for (const module of MODULES) {
    const source = git(["show", `${base}:${module}`]);
    blobs[module] = sha256(source);
    writeFileSync(
      join(dir, basename(module)),
      source.replace(/(\bfrom\s+|\bimport\s*\(\s*)(["'])(\.{1,2}\/[^"']+)\2/g, (_, lead, quote, specifier) =>
        `${lead}${quote}${absolute(module, specifier)}${quote}`),
    );
  }
  return blobs;
}

async function loadSide(derivationUrl, districtUrl) {
  const derivation = await import(derivationUrl);
  const district = await import(districtUrl);
  return {
    place(row, forLens) {
      const place = derivation.placeFromDerivations(row, { forLens });
      return {
        scope: place.scope,
        boroughs: [...(place.boroughs || [])].sort(),
        community_districts: [...(place.community_districts || [])].sort(),
        community_boards: [...(place.community_boards || [])].sort(),
        methods: place.derivation?.methods || [],
        role: place.derivation?.role || null,
      };
    },
    map(row) {
      const slots = district.moneyPlacementsFromRow(row, null) || [];
      return {
        boroughs: [...new Set(slots.map((slot) => slot.borough).filter(Boolean))].sort(),
        methods: [...new Set(slots.map((slot) => slot.method).filter(Boolean))],
      };
    },
    titlePlace(row) {
      // What the title alone gives: the same derivation over a row that has only its title.
      const { hits } = derivation.deriveLocationCandidates({ short_title: row.short_title }, { forLens: "matter" });
      return [...new Set(hits.filter((hit) => hit.role === "matter").flatMap((hit) => hit.boroughs))].sort();
    },
  };
}

const samePlace = (a, b) => JSON.stringify([a.scope, a.boroughs, a.community_districts, a.community_boards])
  === JSON.stringify([b.scope, b.boroughs, b.community_districts, b.community_boards]);
const short = (text, max = 110) => String(text || "").replace(/\s+/g, " ").trim().slice(0, max);

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.base) {
    console.error(`Usage: ${COMMAND} [--notices FILE] [--receipt FILE]`);
    process.exit(2);
  }
  const started = performance.now();
  const baseRevision = git(["rev-parse", `${args.base}^{commit}`]).trim();
  const inputs = repositoryInputs();
  if (args.notices) inputs.push(noticeFileInput(resolve(args.notices)));

  const scratch = mkdtempSync(join(tmpdir(), "location-replay-"));
  let receipt;
  try {
    const baseBlobs = materializeBase(baseRevision, scratch);
    const before = await loadSide(
      pathToFileURL(join(scratch, "location_derivation.mjs")).href,
      pathToFileURL(join(scratch, "district_activity.mjs")).href,
    );
    const after = await loadSide(
      pathToFileURL(join(ROOT, "site/location_derivation.mjs")).href,
      pathToFileURL(join(ROOT, "tools/lib/district_activity.mjs")).href,
    );

    const seen = new Set();
    const changed = [];
    const relabelled = [];
    const mapChanged = [];
    const lostTitle = [];
    const totals = { rows: 0, comparisons: 0, title_names_place: 0, title_names_place_changed: 0, lost_title_borough: 0, hand_labelled_rows: 0, hand_labelled_changed: 0 };
    const perInput = [];
    for (const input of inputs) {
      let compared = 0;
      for (const row of input.rows) {
        const key = `${row.request_id}\0${sha256(JSON.stringify(row))}`;
        if (seen.has(key)) continue;
        seen.add(key);
        compared += 1;
        totals.rows += 1;
        if (input.hand_labelled) totals.hand_labelled_rows += 1;
        const titleBoroughs = after.titlePlace(row);
        const titleBoroughsBefore = before.titlePlace(row);
        const titled = titleBoroughs.length > 0 || titleBoroughsBefore.length > 0;
        if (titled) totals.title_names_place += 1;
        let rowChanged = false;
        let lostTitleBorough = false;
        const losesTitleBorough = (was, now) =>
          titleBoroughsBefore.some((borough) => was.includes(borough) && !now.includes(borough));
        for (const lens of LENSES) {
          totals.comparisons += 1;
          const was = before.place(row, lens);
          const now = after.place(row, lens);
          if (losesTitleBorough(was.boroughs, now.boroughs)) lostTitleBorough = true;
          if (!samePlace(was, now)) {
            rowChanged = true;
            changed.push({ request_id: row.request_id, input: input.path, lens, agency: row.agency_name || null, title: short(row.short_title), title_names_place: titled, before: was, after: now });
          } else if (JSON.stringify(was.methods) !== JSON.stringify(now.methods)) {
            relabelled.push({ request_id: row.request_id, input: input.path, lens, title: short(row.short_title), place: now.boroughs, before_methods: was.methods, after_methods: now.methods });
          }
        }
        totals.comparisons += 1;
        const mapWas = before.map(row);
        const mapNow = after.map(row);
        if (losesTitleBorough(mapWas.boroughs, mapNow.boroughs)) lostTitleBorough = true;
        if (JSON.stringify(mapWas.boroughs) !== JSON.stringify(mapNow.boroughs)) {
          rowChanged = true;
          mapChanged.push({ request_id: row.request_id, input: input.path, agency: row.agency_name || null, title: short(row.short_title), title_names_place: titled, before: mapWas, after: mapNow });
        }
        if (rowChanged && titled) totals.title_names_place_changed += 1;
        if (lostTitleBorough) {
          totals.lost_title_borough += 1;
          lostTitle.push({ request_id: row.request_id, input: input.path, title: short(row.short_title), title_boroughs: titleBoroughsBefore });
        }
        if (rowChanged && input.hand_labelled) totals.hand_labelled_changed += 1;
      }
      perInput.push({ path: input.path, sha256: input.sha256, bytes: input.bytes, notice_rows: input.rows.length, compared, hand_labelled: input.hand_labelled });
    }

    const changedRows = [...new Set([...changed, ...mapChanged].map((entry) => `${entry.request_id}`))];
    const external = Boolean(args.notices);
    const limit = args["list-limit"] ? Number(args["list-limit"]) : external ? 40 : Infinity;
    const list = (entries) => entries.slice(0, limit);
    receipt = {
      schema: "cityscroll.location_mailing_address_replay.v1",
      command: `node test/support/location_mailing_address_replay.mjs --base ${baseRevision}${external ? " --notices <frozen notices file>" : ""}${args["list-limit"] ? ` --list-limit ${limit}` : ""}`,
      question: "Which notices change place when a mailing address stops counting as the place of the matter, and does any notice whose title names its place change?",
      base: { revision: baseRevision, modules: baseBlobs },
      candidate: { modules: Object.fromEntries(MODULES.map((module) => [module, sha256(readFileSync(join(ROOT, module)))])) },
      inputs: perInput,
      compared: {
        notices: totals.rows,
        lenses: LENSES,
        comparisons: totals.comparisons,
        note: "each notice is compared in four lenses of the place derivation and once in the map placement of money notices",
      },
      differences: {
        notices_that_changed_place: changedRows.length,
        place_changes_by_lens: Object.fromEntries(LENSES.map((lens) => [lens, changed.filter((entry) => entry.lens === lens).length])),
        map_placement_changes: mapChanged.length,
        same_place_new_method_name: relabelled.length,
        notices_whose_title_names_a_place: totals.title_names_place,
        of_those_lost_a_borough_the_title_names: totals.lost_title_borough,
        of_those_kept_the_title_place_and_lost_another_borough: totals.title_names_place_changed,
        lost_a_borough_the_title_names_listed: lostTitle,
        hand_labelled_notices: totals.hand_labelled_rows,
        of_those_changed_hand_labelled: totals.hand_labelled_changed,
        listed: Number.isFinite(limit) ? `first ${limit} of each list` : "all",
        place_changes: list(changed),
        map_placement_changes_listed: list(mapChanged),
        same_place_new_method_name_listed: list(relabelled),
      },
      run_time_ms: Math.round(performance.now() - started),
      verdict: totals.lost_title_borough === 0 ? "pass" : "fail",
      verdict_rule: "pass when no notice lost a borough that its own title names; a notice that keeps its title place may still lose a second borough that came from a mailing address",
      does_not_establish: [
        "that a notice which lost its place has no other place evidence a person could find; it is unplaced, or placed by its vendor's address labelled as the vendor's, until another method reads it",
        "which postal-form addresses are the site of the work: a line such as 'Site: 74 Eldert Lane, Brooklyn, NY 11208' is written like mail and is not read as the place by this rule",
        "anything about notices outside the frozen inputs listed here",
        "that the hand labels agree with either side: the labels score a different reader of the same rows, so this replay compares the two sides with each other only",
        "what the published map and lists show before the next scheduled data build runs with this code",
      ],
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  const text = `${JSON.stringify(receipt, null, 1)}\n`;
  if (args.receipt) writeFileSync(resolve(args.receipt), text);
  else process.stdout.write(text);
  process.exit(receipt.verdict === "pass" ? 0 : 1);
}

await main();
