#!/usr/bin/env node
// Publish award context for the authorities whose solicitations the City Record prints but whose
// awards it does not, from the State procurement reports the collector already caches.
//
// Usage:
//   node warehouse/scripts/abo_awards.mjs --registry-sources      # collect (the only fetch path)
//   node tools/build_authority_award_context.mjs                  # cache -> site/data/authority_award_context.json
//   node tools/build_authority_award_context.mjs --fixture        # offline: committed fixture rows, writes under .artifacts
//   node tools/build_authority_award_context.mjs --out <file>     # write somewhere else
//
// This builder never fetches. An incomplete cache, a file with no authority, or a file over its
// byte bound exits non-zero before anything is written, so the last good file stays.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AWARD_SOURCE_REGISTRY } from "../worker/src/lib/external_award.mjs";
import { ABO_STAGE_DIR, readCachedRegistrySources } from "../warehouse/scripts/abo_awards.mjs";
import {
  AUTHORITY_AWARD_CONTEXT_MAX_BYTES,
  buildAuthorityAwardContext,
} from "./lib/authority_award_context.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const AUTHORITY_AWARD_CONTEXT_OUT = path.join(ROOT, "site", "data", "authority_award_context.json");
const FIXTURE = path.join(ROOT, "test", "fixtures", "authority-award-context", "source_rows.json");

function flag(name) {
  const index = process.argv.indexOf(name);
  return index > 0 && process.argv[index + 1] ? process.argv[index + 1] : null;
}

async function main() {
  const fixture = process.argv.includes("--fixture");
  let sources;
  let generatedAt;
  if (fixture) {
    const body = JSON.parse(await readFile(FIXTURE, "utf8"));
    sources = body.sources;
    generatedAt = body.generated_at;
  } else {
    const stageDir = flag("--stage-dir") ? path.resolve(flag("--stage-dir")) : ABO_STAGE_DIR;
    sources = await readCachedRegistrySources({ stageDir });
    generatedAt = new Date().toISOString();
  }
  const built = buildAuthorityAwardContext({ sources }, { registry: AWARD_SOURCE_REGISTRY, generatedAt });
  if (!built.count) throw new Error("no mapped authority has report rows; keeping the last good file");
  const rendered = `${JSON.stringify(built, null, 1)}\n`;
  const bytes = Buffer.byteLength(rendered);
  if (bytes > AUTHORITY_AWARD_CONTEXT_MAX_BYTES) {
    throw new Error(`authority award context is ${bytes} bytes, over its ${AUTHORITY_AWARD_CONTEXT_MAX_BYTES}-byte bound`);
  }
  const outFlag = flag("--out");
  const out = outFlag
    ? path.resolve(outFlag)
    : fixture
      ? path.join(ROOT, ".artifacts", "authority_award_context.fixture.json")
      : AUTHORITY_AWARD_CONTEXT_OUT;
  await mkdir(path.dirname(out), { recursive: true });
  await writeFile(out, rendered);
  for (const authority of built.authorities) {
    const latest = authority.fiscal_years[0];
    console.log(`${authority.authority_name} (${authority.dataset_id}) fiscal_year_end=${latest.fiscal_year_end_date} report_rows=${latest.report_rows} awards=${latest.awards.count} contract_amount_total=${latest.contract_amount.total}`);
  }
  console.log(`wrote ${path.relative(ROOT, out)} (${bytes} bytes) authorities=${built.count} mapped_sources=${built.population.mapped_sources}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
