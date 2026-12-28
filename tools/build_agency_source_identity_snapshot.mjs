#!/usr/bin/env node
/**
 * Regenerate or verify the CI-K1 agency source-identity regression snapshot.
 *
 *   node tools/build_agency_source_identity_snapshot.mjs --write   # refresh fixture
 *   node tools/build_agency_source_identity_snapshot.mjs --check   # CI gate
 *
 * The fixture under test/fixtures/agency_source_identity_compatibility/ is
 * the committed byte/shape receipt for agency routes, subject refs, scopes,
 * follows, property disposition keys, person-leader keys, staffing agency
 * refs, and all 59 Community Board body ids. Drift is a failure, never an
 * auto-advance.
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildAgencySourceIdentitySnapshot } from "./lib/agency_source_identity_snapshot.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE_PATH = join(
  ROOT,
  "test/fixtures/agency_source_identity_compatibility/snapshot.v1.json",
);

const sha256 = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function compactSnapshotReceipt(snapshot) {
  const { contract, scope_hrefs: scopeHrefs, follow_hrefs: followHrefs } = snapshot;
  return {
    schema: snapshot.schema,
    representation: "compact_digest_receipt.v1",
    generated_from: snapshot.generated_from,
    contract_schema: contract.schema,
    contract_method: contract.method,
    counts: {
      routes: contract.routes.count,
      subject_refs: contract.subject_refs.count,
      route_alias_of: contract.route_alias_of.length,
      identity_corrections: contract.identity_corrections.corrections.length,
      identity_states: contract.identity_states.counts,
      community_boards: contract.community_boards.count,
      scope_hrefs: Object.keys(scopeHrefs).length,
      follow_hrefs: Object.keys(followHrefs).length,
    },
    guard_rails: contract.guard_rails,
    digests: {
      contract_sha256: sha256(contract),
      scope_hrefs_sha256: sha256(scopeHrefs),
      follow_hrefs_sha256: sha256(followHrefs),
    },
    specimens: {
      scope_hrefs: {
        "agency:id:sanitation": scopeHrefs["agency:id:sanitation"] || null,
      },
      follow_hrefs: {
        "agency:id:sanitation": followHrefs["agency:id:sanitation"] || null,
      },
    },
  };
}

const mode = process.argv.includes("--check") ? "check" : "write";
const snapshot = buildAgencySourceIdentitySnapshot({ root: ROOT });
const serialized = `${JSON.stringify(compactSnapshotReceipt(snapshot), null, 2)}\n`;

if (mode === "write") {
  writeFileSync(FIXTURE_PATH, serialized);
  console.log(`wrote ${FIXTURE_PATH}`);
} else {
  let current = "";
  try {
    current = readFileSync(FIXTURE_PATH, "utf8");
  } catch {
    console.error(`missing fixture: ${FIXTURE_PATH}`);
    process.exit(1);
  }
  if (current !== serialized) {
    console.error("agency source-identity snapshot drift detected; run --write and review the diff");
    process.exit(1);
  }
  console.log("agency source-identity snapshot unchanged");
}
