#!/usr/bin/env node
// Pinned replay for the rule that a line labelled School, Site, Premises, Project Location or
// Development is read as the place of the work.
//
// Runs the notice place derivation twice, offline, over the same frozen notice rows: once
// with the modules of a base revision and once with the current checkout. The rows are every
// notice-shaped row in the hand-labelled location corpora and the notice fixtures of this
// repository; each input file is recorded by content hash. A larger frozen file of notices
// (JSON lines, one notice per line) can be added with --notices.
//
//   node test/support/location_labelled_site_line_replay.mjs --base <revision> [--notices FILE] [--list-limit N] [--receipt FILE]
//
// Exit status is 0 only when every change of place comes from a labelled school or site line,
// no notice lost a borough it had, and no notice whose Location line gives an agency office
// gained a place.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const COMMAND = "node test/support/location_labelled_site_line_replay.mjs --base <revision>";
const MODULES = ["site/location_derivation.mjs", "site/location_extract.mjs", "site/location_evidence_tier.mjs", "tools/lib/district_activity.mjs"];
const SITE_METHOD = "matter_site_line";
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
        addresses: (place.addresses || []).map((entry) => entry.label || entry),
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
  };
}

const samePlace = (a, b) => JSON.stringify([a.scope, a.boroughs, a.community_districts, a.community_boards, a.addresses])
  === JSON.stringify([b.scope, b.boroughs, b.community_districts, b.community_boards, b.addresses]);
const TEXT_FIELDS = ["additional_description_1", "additional_description_2", "additional_description_3", "other_info_1", "other_info_2", "other_info_3"];
const textOf = (row) => TEXT_FIELDS.map((field) => row[field]).filter(Boolean).join(" ").replace(/<[^>]+>/g, " ").replace(/&nbsp;|\u00a0/g, " ").replace(/\s+/g, " ");
const SITE_LABEL_SEEN_RE = /(?:^|[^A-Za-z\s])\s*(?:School|SCHOOL|Site|SITE|Premises|PREMISES|Project Location|PROJECT LOCATION|Development|DEVELOPMENT)(?: (?:Name|Address(?:es)?|Location))?\s*:/;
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

    const { streetIdentity } = await import(pathToFileURL(join(ROOT, "site/location_extract.mjs")).href);
    // A notice whose "Location:" line gives an agency office: the office Environmental Protection
    // prints, or the address the notice itself asks bidders to write to. Found here by its text,
    // independently of the reader under test.
    const agencyOfficeLocation = (row) => {
      const request = streetIdentity(row.address_to_request);
      for (const match of textOf(row).matchAll(/\bLocation\s*:\s*([^:]{0,90})/gi)) {
        const street = streetIdentity(match[1]);
        if (street && (street === "59-17|junction boulevard" || street === request)) return true;
      }
      return false;
    };

    const seen = new Set();
    const gained = [];
    const changed = [];
    const relabelled = [];
    const mapChanged = [];
    const lostBorough = [];
    const notFromSiteLine = [];
    const officeRowsGained = [];
    const totals = { rows: 0, comparisons: 0, unplaced_before: 0, site_label_rows: 0, site_label_rows_read: 0, agency_office_rows: 0, hand_labelled_rows: 0, hand_labelled_changed: 0 };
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
        const office = agencyOfficeLocation(row);
        if (office) totals.agency_office_rows += 1;
        const labelled = SITE_LABEL_SEEN_RE.test(textOf(row));
        if (labelled) totals.site_label_rows += 1;
        let rowChanged = false;
        let rowGained = false;
        let readBySiteLine = false;
        for (const lens of LENSES) {
          totals.comparisons += 1;
          const was = before.place(row, lens);
          const now = after.place(row, lens);
          if (lens === "money" && was.scope === "unlocated") totals.unplaced_before += 1;
          if (now.methods.includes(SITE_METHOD)) readBySiteLine = true;
          const entry = { request_id: row.request_id, input: input.path, lens, agency: row.agency_name || null, title: short(row.short_title), before: was, after: now };
          if (was.boroughs.some((borough) => !now.boroughs.includes(borough))) lostBorough.push(entry);
          if (!samePlace(was, now)) {
            rowChanged = true;
            if (!now.methods.includes(SITE_METHOD)) notFromSiteLine.push(entry);
            if (was.boroughs.length === 0 && now.boroughs.length > 0) {
              rowGained = true;
              gained.push(entry);
            } else changed.push(entry);
          } else if (JSON.stringify(was.methods) !== JSON.stringify(now.methods)) {
            relabelled.push({ request_id: row.request_id, input: input.path, lens, title: short(row.short_title), place: now.boroughs, before_methods: was.methods, after_methods: now.methods });
          }
        }
        totals.comparisons += 1;
        const mapWas = before.map(row);
        const mapNow = after.map(row);
        if (JSON.stringify(mapWas) !== JSON.stringify(mapNow)) {
          const entry = { request_id: row.request_id, input: input.path, agency: row.agency_name || null, title: short(row.short_title), before: mapWas, after: mapNow };
          if (mapWas.boroughs.some((borough) => !mapNow.boroughs.includes(borough))) lostBorough.push({ ...entry, lens: "map" });
          if (JSON.stringify(mapWas.boroughs) !== JSON.stringify(mapNow.boroughs)) {
            rowChanged = true;
            if (mapWas.boroughs.length === 0) rowGained = true;
            if (!mapNow.methods.includes(SITE_METHOD)) notFromSiteLine.push({ ...entry, lens: "map" });
          }
          mapChanged.push(entry);
        }
        if (labelled && readBySiteLine) totals.site_label_rows_read += 1;
        if (office && rowGained) officeRowsGained.push({ request_id: row.request_id, input: input.path, title: short(row.short_title) });
        if (rowChanged && input.hand_labelled) totals.hand_labelled_changed += 1;
      }
      perInput.push({ path: input.path, sha256: input.sha256, bytes: input.bytes, notice_rows: input.rows.length, compared, hand_labelled: input.hand_labelled });
    }

    const ids = (entries) => [...new Set(entries.map((entry) => `${entry.request_id}`))];
    // One entry for a notice whose change is the same in several lenses.
    const byNotice = (entries) => {
      const grouped = new Map();
      for (const { lens, ...entry } of entries) {
        const key = JSON.stringify([entry.request_id, entry.input, entry.before, entry.after]);
        if (!grouped.has(key)) grouped.set(key, { ...entry, lenses: [] });
        grouped.get(key).lenses.push(lens);
      }
      return [...grouped.values()];
    };
    const external = Boolean(args.notices);
    const limit = args["list-limit"] ? Number(args["list-limit"]) : external ? 40 : Infinity;
    const list = (entries) => entries.slice(0, limit);
    const pass = lostBorough.length === 0 && notFromSiteLine.length === 0 && officeRowsGained.length === 0;
    receipt = {
      schema: "cityscroll.location_labelled_site_line_replay.v1",
      command: `node test/support/location_labelled_site_line_replay.mjs --base ${baseRevision}${external ? " --notices <frozen notices file>" : ""}${args["list-limit"] ? ` --list-limit ${limit}` : ""}`,
      question: "Which notices gain a place when a line labelled School, Site, Premises, Project Location or Development is read as the place of the work, and does any notice whose Location line gives an agency office gain one?",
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
        notices_that_gained_a_borough: ids(gained).length,
        notices_that_gained_a_borough_listed: ids(gained),
        notices_already_placed_that_changed: ids(changed).filter((id) => !ids(gained).includes(id)).length,
        gains_by_lens: Object.fromEntries(LENSES.map((lens) => [lens, gained.filter((entry) => entry.lens === lens).length])),
        map_placement_changes: mapChanged.length,
        same_place_new_method_name: relabelled.length,
        notices_with_no_place_before_in_the_money_lens: totals.unplaced_before,
        notices_with_a_labelled_school_or_site_line: totals.site_label_rows,
        of_those_read_as_a_place: totals.site_label_rows_read,
        notices_whose_location_line_gives_an_agency_office: totals.agency_office_rows,
        of_those_gained_a_place: officeRowsGained.length,
        of_those_gained_a_place_listed: officeRowsGained,
        lost_a_borough: lostBorough.length,
        lost_a_borough_listed: list(byNotice(lostBorough)),
        changed_by_another_method: notFromSiteLine.length,
        changed_by_another_method_listed: list(byNotice(notFromSiteLine)),
        hand_labelled_notices: totals.hand_labelled_rows,
        of_those_changed_hand_labelled: totals.hand_labelled_changed,
        listed: Number.isFinite(limit) ? `first ${limit} of each list` : "all",
        gains: list(byNotice(gained)),
        other_place_changes: list(byNotice(changed)),
        map_placement_changes_listed: list(mapChanged),
        same_place_new_method_name_listed: list(relabelled),
      },
      run_time_ms: Math.round(performance.now() - started),
      verdict: pass ? "pass" : "fail",
      verdict_rule: "pass when every change of place carries the labelled-line method, no notice lost a borough it had, and no notice whose Location line gives an agency office gained a place",
      does_not_establish: [
        "that the school or site a line names is where all of the work is: a notice can list one site of several",
        "the place of a notice whose site line names a facility and prints no borough, address or ZIP code; it stays unplaced until the name can be looked up",
        "anything about a bare Location line that is not under a school or site line: it is left unread, so a program address or a borough given that way still places nothing",
        "that a ZIP code read for a borough is free of publisher typing errors; a borough or postal city written beside it wins when they disagree",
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
