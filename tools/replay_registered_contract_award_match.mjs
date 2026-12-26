#!/usr/bin/env node
/**
 * Pinned replay: the City Record match of every registered contract, under
 * the rule this repository used before and under the rule it ships now.
 *
 * Before, a registered contract was marked `exact` only when an award notice
 * published on or after 2025-01-01 carried its PIN. The registered population
 * starts at fiscal year 2025, which began on 2024-07-01, so a contract whose
 * award notice was published in 2024 was marked `none` although the notice was
 * in the input. Now every award notice with a PIN counts.
 *
 * The inputs are one published registered-contract file and one published
 * award lookup, frozen by SHA-256 in
 * test/pinned-replay/registered-contract-award-match-pin.json. They are read
 * from a cache outside the repository; a file missing from the cache is
 * fetched by its content hash, and bytes that do not match the pin are
 * refused. Both rules run over the same rows, offline. The command prints the
 * receipt and compares it with the committed one:
 *
 *   node tools/replay_registered_contract_award_match.mjs [--cache-dir DIR] [--write]
 *
 * It exits 0 when the verdict is a pass and the receipt equals
 * test/pinned-replay/registered-contract-award-match-receipt.json. `--write`
 * rewrites that file.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { classifyCheckbookCityRecordMatches } from "../warehouse/lib/checkbook_contracts.mjs";
import { normId } from "../worker/src/lib/passport_join.mjs";
import { hydrateContractsAwardsRelease } from "./hydrate_contracts_awards_release.mjs";
import { readAnalyticalProjectionDocument } from "./lib/analytical_projection_io.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PIN_PATH = "test/pinned-replay/registered-contract-award-match-pin.json";
export const RECEIPT_PATH = "test/pinned-replay/registered-contract-award-match-receipt.json";
export const RECEIPT_SCHEMA = "cityscroll.registered_contract_award_match_replay_receipt.v1";
export const COMMAND = "node tools/replay_registered_contract_award_match.mjs";
export const REGISTERED_DATASET = "analytics-registered-contracts";
export const AWARDS_DATASET = "ocp-awards-warehouse-lookup";
export const REGISTERED_MANIFEST = "site/data/analytics_registered_contracts.json";
export const AWARDS_LOOKUP = "site/data/ocp_awards_warehouse_lookup.json";

/** The first publication date the previous rule counted. */
export const PREVIOUS_RULE_FIRST_DATE = "2025-01-01";
/** The first day of fiscal year 2025, where the registered population starts. */
const FISCAL_YEAR_2025_FIRST_DATE = "2024-07-01";
const MATCHES = ["exact", "none", "cannot_evaluate_missing_pin"];
const EXAMPLES_PER_PERIOD = 2;

export const NOT_ESTABLISHED = Object.freeze([
  "That a notice and a contract with the same PIN are the same contract action. A PIN names a procurement, "
    + "which can cover a master agreement and the task orders registered under it years later, or several "
    + "vendors. The match says that an award notice with this PIN exists, as it did before this change.",
  "Anything about contracts with no PIN. They stay in cannot_evaluate_missing_pin under both rules.",
  "The counts of a later refresh. These are the counts of the pinned files; the published file takes the new "
    + "rule the next time it is built.",
  "That the City published no award notice for a contract still marked none. The match reads one award "
    + "lookup and compares PINs exactly.",
]);

const publicationDate = (award) => String(award?.start_date ?? "").slice(0, 10);
const nameKey = (value) => String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
const bump = (counts, key) => { counts[key] = (counts[key] || 0) + 1; };

/** The rule this change replaces, kept only as the other side of this replay. */
export function previousCityRecordMatch(row, awardsByPin) {
  const pin = normId(row?.pin);
  if (!pin) return "cannot_evaluate_missing_pin";
  // An award with no publication date counted under the previous rule.
  return (awardsByPin.get(pin) || []).some((award) => {
    const published = publicationDate(award);
    return !published || published >= PREVIOUS_RULE_FIRST_DATE;
  }) ? "exact" : "none";
}

function buckets(values) {
  const counts = Object.fromEntries(MATCHES.map((match) => [match, 0]));
  for (const value of values) bump(counts, value);
  return counts;
}

/** Where the latest award notice of a newly matched contract falls, newest first. */
const PERIODS = ["2024-07-01 to 2024-12-31", "2024-01-01 to 2024-06-30", "before 2024-01-01"];

function period(latestPublication) {
  if (latestPublication >= FISCAL_YEAR_2025_FIRST_DATE) return PERIODS[0];
  if (latestPublication >= "2024-01-01") return PERIODS[1];
  return PERIODS[2];
}

const byPeriodOrder = (record) => Object.fromEntries(
  PERIODS.filter((name) => name in record).map((name) => [name, record[name]]),
);

/**
 * Whether an award notice names the contract's vendor (first eight letters
 * and digits) or carries its registered amount. Measured to describe the
 * matches; the match itself reads the PIN and nothing else.
 */
function agreesOnVendorOrAmount(row, awards) {
  const vendor = nameKey(row.prime_vendor);
  const amounts = [row.original_registered_amount, row.current_registered_amount]
    .map(Number).filter((amount) => Number.isFinite(amount) && amount > 0);
  return awards.some((award) => (vendor && nameKey(award.vendor_name) === vendor)
    || amounts.includes(Number(award.contract_amount)));
}

/** Run both rules over the same registered contracts and award notices. */
export function compareAwardMatchRules(rows, awards) {
  const sortedCounts = (counts) => Object.fromEntries(
    Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)),
  );
  const awardsByPin = new Map();
  let awardsWithPin = 0;
  let awardsBeforeWindow = 0;
  for (const award of awards) {
    const pin = normId(award?.pin);
    if (!pin) continue;
    awardsWithPin += 1;
    if (publicationDate(award) && publicationDate(award) < PREVIOUS_RULE_FIRST_DATE) awardsBeforeWindow += 1;
    if (!awardsByPin.has(pin)) awardsByPin.set(pin, []);
    awardsByPin.get(pin).push(award);
  }

  const after = classifyCheckbookCityRecordMatches(rows, awards);
  const before = rows.map((row) => previousCityRecordMatch(row, awardsByPin));
  const transitions = {};
  const byPeriod = {};
  const byFiscalYear = {};
  const byDocumentCode = {};
  const examples = {};
  const publishedAgainstPrevious = {};
  let changedWithLaterNotice = 0;
  let changedAgreeing = 0;
  let unchangedExact = 0;
  let unchangedExactAgreeing = 0;
  let changedOnShortPin = 0;

  rows.forEach((row, index) => {
    const was = before[index];
    const now = after[index].city_record_match;
    const published = MATCHES.includes(row.city_record_match) ? row.city_record_match : "not_published";
    bump(publishedAgainstPrevious, `${published} to ${was}`);
    const matching = awardsByPin.get(normId(row.pin)) || [];
    if (was === now) {
      if (now === "exact") {
        unchangedExact += 1;
        if (agreesOnVendorOrAmount(row, matching)) unchangedExactAgreeing += 1;
      }
      return;
    }
    bump(transitions, `${was} to ${now}`);
    const latest = matching.map(publicationDate).sort().at(-1) || "";
    if (!latest || latest >= PREVIOUS_RULE_FIRST_DATE) changedWithLaterNotice += 1;
    if (normId(row.pin).length < 8) changedOnShortPin += 1;
    if (agreesOnVendorOrAmount(row, matching)) changedAgreeing += 1;
    const bucket = period(latest);
    bump(byPeriod, bucket);
    bump(byFiscalYear, String(row.registration_fiscal_year ?? "not published"));
    bump(byDocumentCode, String(row.document_code ?? "not published"));
    (examples[bucket] ||= []).push({
      prime_contract_id: row.prime_contract_id,
      pin: row.pin,
      registration_date: row.registration_date ?? null,
      award_notices: matching
        .map((award) => ({ request_id: String(award.request_id), published: publicationDate(award) }))
        .sort((left, right) => left.published.localeCompare(right.published) || left.request_id.localeCompare(right.request_id)),
    });
  });

  const changed = Object.values(transitions).reduce((sum, count) => sum + count, 0);
  const onlyGainedMatches = Object.keys(transitions).every((key) => key === "none to exact");
  const pass = onlyGainedMatches && changedWithLaterNotice === 0 && changedOnShortPin === 0;
  return {
    compared: {
      unit: "registered contract, one row per prime_contract_id",
      contracts: rows.length,
      award_notices: awards.length,
      award_notices_with_a_pin: awardsWithPin,
      award_notices_published_before_2025_01_01: awardsBeforeWindow,
    },
    before: {
      rule: `exact when an award notice published on or after ${PREVIOUS_RULE_FIRST_DATE} carries the contract's PIN`,
      buckets: buckets(before),
    },
    after: {
      rule: "exact when any award notice in the lookup carries the contract's PIN",
      buckets: buckets(after.map((row) => row.city_record_match)),
    },
    differences: {
      contracts: changed,
      by_change: sortedCounts(transitions),
      by_latest_award_notice_publication: byPeriodOrder(byPeriod),
      by_registration_fiscal_year: sortedCounts(byFiscalYear),
      by_document_code: sortedCounts(byDocumentCode),
      with_an_award_notice_the_previous_rule_counted: changedWithLaterNotice,
      on_a_pin_shorter_than_eight_characters: changedOnShortPin,
      examples: byPeriodOrder(Object.fromEntries(Object.entries(examples).map(([bucket, list]) => [
        bucket,
        list.sort((left, right) => left.prime_contract_id.localeCompare(right.prime_contract_id)).slice(0, EXAMPLES_PER_PERIOD),
      ]))),
    },
    vendor_or_amount_agreement: {
      note: "Contracts where an award notice with the PIN names the same vendor (first eight letters and digits) "
        + "or the registered amount. Measured only; the match reads the PIN.",
      newly_exact: { contracts: changed, agreeing: changedAgreeing },
      exact_under_both_rules: { contracts: unchangedExact, agreeing: unchangedExactAgreeing },
    },
    published_file: {
      note: "The match the pinned registered-contract file carries, against the previous rule run here. They "
        + "differ only where the pinned award lookup is newer than the lookup the file was built with.",
      buckets: buckets(rows.map((row) => (MATCHES.includes(row.city_record_match) ? row.city_record_match : "cannot_evaluate_missing_pin"))),
      published_to_previous_rule: sortedCounts(publishedAgainstPrevious),
    },
    verdict: pass ? "pass" : "fail",
    verdict_rule: "Every difference is a contract going from none to exact, none of them has an award notice "
      + "the previous rule counted, and none is matched on a PIN shorter than eight characters.",
  };
}

export function readPin(pinPath = path.join(ROOT, PIN_PATH)) {
  const pin = JSON.parse(readFileSync(pinPath, "utf8"));
  const datasets = Object.fromEntries((pin.datasets || []).map((dataset) => [dataset.dataset_id, dataset]));
  for (const id of [REGISTERED_DATASET, AWARDS_DATASET]) {
    if (!datasets[id]?.files?.length) throw new Error(`${PIN_PATH} does not pin ${id}`);
  }
  return { pin, datasets };
}

/** The receipt for the pinned files under `inputRoot`, which must already hold the pinned bytes. */
export function replayPinnedInputs(inputRoot, pinPath = path.join(ROOT, PIN_PATH)) {
  const { datasets } = readPin(pinPath);
  const started = performance.now();
  const projection = readAnalyticalProjectionDocument(path.join(inputRoot, REGISTERED_MANIFEST));
  const lookup = JSON.parse(readFileSync(path.join(inputRoot, AWARDS_LOOKUP), "utf8"));
  const report = compareAwardMatchRules(projection.rows, lookup.rows);
  const input = (id) => ({ dataset_id: id, release_id: datasets[id].release_id, files: datasets[id].files });
  return {
    schema: RECEIPT_SCHEMA,
    command: COMMAND,
    inputs: {
      pin: PIN_PATH,
      registered_contracts: {
        ...input(REGISTERED_DATASET),
        snapshot_date: projection.snapshot_date ?? null,
        rows: projection.rows.length,
      },
      award_notices: {
        ...input(AWARDS_DATASET),
        source: "NYC Open Data, Recent Contract Awards (qyyg-4tf5)",
        source_snapshot_date: lookup.source_snapshot?.snapshot_date ?? null,
        rows: lookup.rows.length,
      },
    },
    ...report,
    run_milliseconds: Math.round(performance.now() - started),
    does_not_establish: NOT_ESTABLISHED,
  };
}

/** The receipt without the one value that differs between two runs on the same input. */
export const comparable = (receipt) => ({ ...receipt, run_milliseconds: null });

function parseArgs(argv) {
  const args = {
    cacheDir: process.env.PINNED_REPLAY_CACHE_DIR || path.join(os.homedir(), ".cache", "cityscroll", "pinned-replay"),
    write: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--cache-dir" && argv[index + 1]) args.cacheDir = path.resolve(argv[++index]);
    else if (argv[index] === "--write") args.write = true;
    else throw new Error(`unknown or incomplete argument: ${argv[index]}\nUsage: ${COMMAND} [--cache-dir DIR] [--write]`);
  }
  return args;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const pinPath = path.join(ROOT, PIN_PATH);
  // Freeze the inputs by content hash. A file already in the cache with the
  // pinned bytes is used as it is, and nothing is fetched for it.
  for (const datasetId of [REGISTERED_DATASET, AWARDS_DATASET]) {
    await hydrateContractsAwardsRelease({ root: args.cacheDir, pinPath, disposableTree: true, datasetId });
  }
  const receipt = replayPinnedInputs(args.cacheDir, pinPath);
  const text = `${JSON.stringify(receipt, null, 2)}\n`;
  process.stdout.write(text);
  const receiptPath = path.join(ROOT, RECEIPT_PATH);
  if (args.write) {
    writeFileSync(receiptPath, text);
    console.error(`wrote ${RECEIPT_PATH}`);
  } else {
    const committed = existsSync(receiptPath) ? JSON.parse(readFileSync(receiptPath, "utf8")) : null;
    if (!committed || JSON.stringify(comparable(committed)) !== JSON.stringify(comparable(receipt))) {
      console.error(`the replay differs from ${RECEIPT_PATH}; run again with --write after reading the difference`);
      return 1;
    }
    console.error(`same as ${RECEIPT_PATH}`);
  }
  return receipt.verdict === "pass" ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    console.error(error?.message || error);
    process.exitCode = 1;
  });
}
