/**
 * A miniature warehouse tree for the procurement producer.
 *
 * The tree holds the real source-contract and release-group registries and the
 * tracked MTA source file. Every command the producer's refresh graph spawns
 * exists in it as a small stub that calls back into this module, so the real
 * producer entry point, the real refresh graph and the real model builder run
 * with no publisher, no analytical catalog and no remote store:
 *
 *   - commands that contact a publisher or the catalog write a small, dated,
 *     well-formed materialization for the run instant in PRODUCER_FIXTURE_RUN_AT;
 *   - the award-links command runs the real builder in its offline fixture mode;
 *   - the model command applies the real builder's hydrated-input guard, then
 *     builds, seals and shards the model with the real builder functions.
 *
 * This file is also a small command line, so a test in another language can
 * make the same tree:
 *
 *   node test/helpers/procurement_producer_fixture.mjs --make-tree <dir> --pinned-at <iso>
 */
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildSharedProcurementReadModelShardArtifacts } from "../../site/procurement_read_model_shards.mjs";
import { buildMoneyAwardLinks } from "../../tools/build_money_award_links.mjs";
import { buildProcurementArtifacts } from "../../tools/build_shared_procurement_read_model.mjs";
import {
  AWARDS_SOURCE_PATH,
  MTA_SOURCE_PATH,
  READ_MODEL_PATH,
  SPINE_SOURCE_PATH,
} from "../../tools/lib/procurement_index_coherence.mjs";
import { R2_REGISTRY_PATH, readHydratedInput } from "../../tools/lib/procurement_release_input.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SELF = fileURLToPath(import.meta.url);

export const CHECKBOOK = "warehouse/scripts/checkbook_contracts.mjs";
export const PAYMENT_POPULATION = "warehouse/scripts/checkbook_payment_population.mjs";
export const AWARDS = "tools/build_ocp_warehouse_lookup.mjs";
export const NYCHA = "tools/acquire_nycha_awarded_contracts.mjs";
export const REGISTERED = "tools/build_analytical_registered_contracts.mjs";
export const PAYMENTS = "tools/build_analytical_payments.mjs";
export const LINKS = "tools/build_money_award_links.mjs";
export const MODEL = "tools/build_shared_procurement_read_model.mjs";
export const PRODUCER = "tools/rebuild_procurement_release_group.mjs";
export const STUBBED_COMMANDS = Object.freeze([
  CHECKBOOK, PAYMENT_POPULATION, AWARDS, NYCHA, REGISTERED, PAYMENTS, LINKS, MODEL,
]);

export const LINKS_PATH = "site/data/money_award_links.json";
export const MODEL_SHARD_DIR = "site/data/shared_procurement_read_model";
const REGISTERED_PATH = "site/data/analytics_registered_contracts.json";
const PAYMENTS_PATH = "site/data/analytics_payments.json";
const NYCHA_PATH = "site/data/nycha_awarded_contracts_snapshot.json";

function writeJson(root, relative, value) {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function spineAt(at, serial) {
  return {
    schema: "cityscroll.procurement_spine_sources.v1",
    generated_at: at,
    sources: { checkbook_contracts: { pulled_at: at, population_backed: true } },
    rows: {
      passport_contracts: [],
      checkbook_contracts: [{
        contract_id: `CT185720260000${serial}`,
        prime_contract_id: `CT185720260000${serial}`,
        purpose: "Fixture street resurfacing services",
        award_method: "Competitive Sealed Bid",
        pin: `8572026000${serial}`,
        prime_vendor: "Fixture Paving Company",
        agency: "Department of Transportation",
        status: "Registered",
        current: 1250000,
        original: 1250000,
        spent: 0,
        start: at.slice(0, 10),
        registered: at.slice(0, 10),
      }],
    },
  };
}

function analyticalManifest(at) {
  return {
    schema: "cityscroll.analytical_projection.v1",
    generated_at: at,
    snapshot_date: at.slice(0, 10),
    population_definition: "fixture",
    shards: [],
  };
}

/**
 * The inputs a warehouse tree holds after its pinned cohorts were hydrated and
 * before any producer ran: an older spine, awards and analytical projections.
 */
export function writeWarehouseTree(root, { pinnedAt }) {
  for (const relative of ["site/data/source_contracts.json", R2_REGISTRY_PATH, MTA_SOURCE_PATH]) {
    mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    cpSync(path.join(REPO, relative), path.join(root, relative));
  }
  writeJson(root, SPINE_SOURCE_PATH, spineAt(pinnedAt, 1));
  writeJson(root, AWARDS_SOURCE_PATH, { materialized_at: pinnedAt, source_snapshot: { snapshot_date: pinnedAt.slice(0, 10) }, rows: [] });
  writeJson(root, REGISTERED_PATH, analyticalManifest(pinnedAt));
  writeJson(root, PAYMENTS_PATH, analyticalManifest(pinnedAt));
  const helper = pathToFileURL(SELF).href;
  for (const relative of STUBBED_COMMANDS) {
    const file = path.join(root, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `import { runFixtureCommand } from ${JSON.stringify(helper)};\nawait runFixtureCommand(${JSON.stringify(relative)}, ${JSON.stringify(root)});\n`);
  }
  // The producer entry point is the real one, pointed at this tree.
  const producer = pathToFileURL(path.join(REPO, PRODUCER)).href;
  writeFileSync(path.join(root, PRODUCER), `import { main } from ${JSON.stringify(producer)};\nmain([...process.argv.slice(2), "--source-dir", ${JSON.stringify(root)}]);\n`);
  return root;
}

function buildModel(root) {
  const spineBytes = readFileSync(path.join(root, SPINE_SOURCE_PATH));
  const awardsBytes = readFileSync(path.join(root, AWARDS_SOURCE_PATH));
  const mtaBytes = readFileSync(path.join(root, MTA_SOURCE_PATH));
  const { model } = buildProcurementArtifacts(JSON.parse(spineBytes), JSON.parse(awardsBytes), {
    spineBytes,
    awardsBytes,
    mtaBytes,
    nativeFixtures: { fixtures: [] },
    mtaSources: JSON.parse(mtaBytes),
    retainedFamilies: null,
  });
  const artifacts = buildSharedProcurementReadModelShardArtifacts(model);
  rmSync(path.join(root, MODEL_SHARD_DIR), { recursive: true, force: true });
  artifacts.manifest.shards.forEach((descriptor, index) => {
    writeJson(root, path.join("site/data", descriptor.path), artifacts.shards[index]);
  });
  writeJson(root, READ_MODEL_PATH, artifacts.manifest);
}

/** What one stubbed command does. Called by the stub files in the tree. */
export async function runFixtureCommand(relative, root) {
  const at = process.env.PRODUCER_FIXTURE_RUN_AT;
  if (!at) throw new Error("PRODUCER_FIXTURE_RUN_AT is required");
  if (process.env.PRODUCER_FIXTURE_LOG) appendFileSync(process.env.PRODUCER_FIXTURE_LOG, `${relative}\n`);
  const failing = String(process.env.PRODUCER_FIXTURE_FAIL || "").split(",").filter(Boolean);
  if (failing.includes(relative)) {
    console.error(`fixture failure: ${relative}`);
    process.exit(1);
  }
  if (relative === CHECKBOOK) {
    // A publisher that answers without a new observation leaves the seed as it was.
    if (process.env.PRODUCER_FIXTURE_CHECKBOOK === "unchanged") return;
    writeJson(root, SPINE_SOURCE_PATH, spineAt(at, Number(process.env.PRODUCER_FIXTURE_SERIAL || 2)));
  } else if (relative === AWARDS) {
    writeJson(root, AWARDS_SOURCE_PATH, { materialized_at: at, source_snapshot: { snapshot_date: at.slice(0, 10) }, rows: [] });
  } else if (relative === NYCHA) {
    cpSync(path.join(REPO, "test/fixtures/award-links/nycha_snapshot_live.json"), path.join(root, NYCHA_PATH));
  } else if (relative === REGISTERED) {
    writeJson(root, REGISTERED_PATH, analyticalManifest(at));
  } else if (relative === PAYMENTS) {
    writeJson(root, PAYMENTS_PATH, analyticalManifest(at));
  } else if (relative === LINKS) {
    writeJson(root, LINKS_PATH, await buildMoneyAwardLinks({ fixture: true, now: new Date(at) }));
  } else if (relative === MODEL) {
    // The real builder's first act: a stale receipt throws, and a tree that
    // still holds a hydrated group derives from it instead of rebuilding.
    if (readHydratedInput(root)) {
      if (process.env.PRODUCER_FIXTURE_LOG) appendFileSync(process.env.PRODUCER_FIXTURE_LOG, "derived-from-hydrated-group\n");
      return;
    }
    buildModel(root);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  const argv = process.argv.slice(2);
  const value = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
  const dir = value("--make-tree");
  const pinnedAt = value("--pinned-at");
  if (!dir || !pinnedAt) {
    console.error("usage: procurement_producer_fixture.mjs --make-tree <dir> --pinned-at <iso>");
    process.exit(2);
  }
  if (existsSync(path.join(dir, "site"))) {
    console.error(`${dir} already holds a tree`);
    process.exit(2);
  }
  writeWarehouseTree(path.resolve(dir), { pinnedAt });
}
