// Characterization for deterministic pair features + conventional matcher v2.
//
// Uses compact synthetic pair fixtures to verify feature extraction, scoring,
// policy routing, alias registry lookup, and pipeline metrics without committed
// offline evaluation corpora.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  FEATURES_VERSION,
  extractDba,
  extractFeatures,
} from "../../entity_resolution/features/index.mjs";
import {
  MATCHERS_VERSION,
  scorePair,
} from "../../entity_resolution/matchers/index.mjs";
import {
  POLICIES_VERSION,
  lookupAlias,
  routeDecision,
} from "../../entity_resolution/policies/index.mjs";
import { isCandidatePair } from "../../entity_resolution/eval/blockers/token_v0.mjs";

const cases = [
  {
    id: "syn-pin-truncation",
    entity_type: "vendor",
    label: "same",
    left: { display_name: "HNTB New York Engineering and Architecture, P.C.", attrs: { pin: "84124P0003001" } },
    right: { display_name: "HNTB NEW YORK ENGINEERING ARCHITECTURE AND LANDSCAPE ARCHITE", attrs: { pin: "84124P0003001" } },
  },
  {
    id: "syn-pin-epin",
    entity_type: "procurement",
    label: "same",
    left: { display_name: "Bridge Design Services", attrs: { pin: "84124P0003001" } },
    right: { display_name: "Bridge Design Registration", attrs: { epin: "841-24-P0003-001" } },
  },
  {
    id: "syn-stem-camba",
    entity_type: "vendor",
    label: "same",
    left: { display_name: "CAMBA, Inc." },
    right: { display_name: "CAMBA Incorporated" },
  },
  {
    id: "syn-legal-form-trap",
    entity_type: "vendor",
    label: "different",
    left: { display_name: "Harbor Builders Inc." },
    right: { display_name: "Harbor Builders LLC" },
  },
  {
    id: "syn-pin-conflict-trap",
    entity_type: "procurement",
    label: "different",
    left: { display_name: "Park Reconstruction", attrs: { pin: "84624B0001001" } },
    right: { display_name: "Park Reconstruction", attrs: { pin: "84624B0009999" } },
  },
  {
    id: "syn-overlap-trap",
    entity_type: "vendor",
    label: "different",
    left: { display_name: "Metro Civic Engineering Group LLC" },
    right: { display_name: "Metro Civic Construction Group LLC" },
  },
  {
    id: "syn-agency-doitt",
    entity_type: "agency",
    label: "same",
    left: { display_name: "Department of Information Technology and Telecommunications" },
    right: { display_name: "Office of Technology and Innovation" },
  },
  {
    id: "syn-agency-sbs",
    entity_type: "agency",
    label: "same",
    left: { display_name: "Department of Business Services" },
    right: { display_name: "Department of Small Business Services" },
  },
  {
    id: "syn-agency-da-same",
    entity_type: "agency",
    label: "same",
    left: { display_name: "District Attorney - Kings County" },
    right: { display_name: "District Attorney Kings County" },
  },
  {
    id: "syn-agency-da-diff",
    entity_type: "agency",
    label: "different",
    left: { display_name: "Bronx District Attorney" },
    right: { display_name: "Queens District Attorney" },
  },
  {
    id: "syn-typo-sub",
    entity_type: "vendor",
    label: "same",
    left: { display_name: "Manhattan Mechanical Services LLC" },
    right: { display_name: "Manhattan Mechanicol Services LLC" },
  },
  {
    id: "syn-typo-ins",
    entity_type: "vendor",
    label: "same",
    left: { display_name: "Hudson River Environmental Corp." },
    right: { display_name: "Hudson River Environmentall Corp." },
  },
  {
    id: "syn-typo-trans",
    entity_type: "vendor",
    label: "same",
    left: { display_name: "Atlantic Structural Engineering PC" },
    right: { display_name: "Atlantic Structrual Engineering PC" },
  },
  {
    id: "syn-truncation",
    entity_type: "vendor",
    label: "same",
    left: { display_name: "Northeast Municipal Infrastructure Consultants Inc." },
    right: { display_name: "Northeast Municipal Infrastructure Consult" },
  },
  {
    id: "syn-abbrev",
    entity_type: "vendor",
    label: "same",
    left: { display_name: "Queens Engineering Services Inc." },
    right: { display_name: "Queens Eng Svcs Inc." },
  },
  {
    id: "syn-alias-pipeline",
    entity_type: "vendor",
    label: "same",
    left: { display_name: "Summit Security Group LLC" },
    right: { display_name: "Summit Security" },
  },
  {
    id: "syn-unsafe-short",
    entity_type: "vendor",
    label: "different",
    left: { display_name: "Apex Corp" },
    right: { display_name: "Apox Corp" },
  },
  {
    id: "syn-unsafe-dir",
    entity_type: "vendor",
    label: "different",
    left: { display_name: "North Supply LLC" },
    right: { display_name: "South Supply LLC" },
  },
];

const goldCase = (id) => cases.find((row) => row.id === id);

function scoreGold(id) {
  const row = goldCase(id);
  const features = extractFeatures(row.left, row.right, {
    entityType: row.entity_type,
  });
  return { features, score: scorePair(row.left, row.right, features) };
}

test("feature and matcher versions identify scoped authority-key scoring", () => {
  assert.equal(FEATURES_VERSION, "pair_features_v2");
  assert.equal(MATCHERS_VERSION, "conventional_v2");
  assert.equal(POLICIES_VERSION, "conservative_v1");
});

test("HNTB truncation is same through shared PIN hard evidence", () => {
  const { features, score } = scoreGold("syn-pin-truncation");
  assert.equal(features.pin_epin_equal, true);
  assert.ok(features.token_jaccard > 0);
  assert.ok(features.length_ratio > 0 && features.length_ratio <= 1);
  assert.equal(score.decision, "same");
  assert.equal(score.method, "scoped_authority_key_equal_v1");
  assert.equal(score.confidence, 0.995);
});

test("PIN and EPIN share one identifier family", () => {
  const row = goldCase("syn-pin-epin");
  const { features, score } = scoreGold("syn-pin-epin");
  assert.deepEqual(features.shared_pin_epin, [row.left.attrs.pin]);
  assert.equal(features.pin_epin_equal, true);
  assert.equal(score.decision, "same");
});

test("CAMBA legal suffix variants are same through vendor stem", () => {
  const { features, score } = scoreGold("syn-stem-camba");
  assert.equal(features.stem_equal, true);
  assert.equal(features.left_stem, "CAMBA");
  assert.equal(score.decision, "same");
  assert.equal(score.method, "vendor_stem_equal_v0");
});

test("different-entity traps do not auto-same", () => {
  const legalFormTrap = scoreGold("syn-legal-form-trap");
  assert.equal(legalFormTrap.features.legal_form_conflict, true);
  assert.equal(legalFormTrap.score.decision, "different");

  const procurementTrap = scoreGold("syn-pin-conflict-trap");
  assert.equal(procurementTrap.features.pin_epin_conflict, true);
  assert.equal(procurementTrap.score.decision, "different");

  const overlapTrap = scoreGold("syn-overlap-trap");
  assert.equal(overlapTrap.score.decision, "unresolved");
});

function evaluateSyntheticCases(rows, { usePolicy = false } = {}) {
  const candidateIds = new Set(
    rows
      .filter((row) => isCandidatePair(row.left, row.right, row.entity_type))
      .map((row) => row.id),
  );
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let unresolved = 0;
  let sameTotal = 0;
  let sameCandidate = 0;

  for (const row of rows) {
    if (row.label === "same") {
      sameTotal += 1;
      if (candidateIds.has(row.id)) sameCandidate += 1;
    }
    let decision = "unresolved";
    if (candidateIds.has(row.id)) {
      const features = extractFeatures(row.left, row.right, { entityType: row.entity_type });
      const scored = scorePair(row.left, row.right, features, { entityType: row.entity_type });
      decision = usePolicy
        ? routeDecision(scored, { left: row.left, right: row.right, entityType: row.entity_type }).decision
        : scored.decision;
    }
    if (decision === "unresolved") unresolved += 1;
    if (decision === "same") {
      if (row.label === "same") tp += 1;
      else fp += 1;
    } else if (row.label === "same") {
      fn += 1;
    }
  }

  return {
    precision: tp + fp > 0 ? tp / (tp + fp) : 1,
    recall: sameTotal > 0 ? tp / sameTotal : 1,
    candidate_recall: sameTotal > 0 ? sameCandidate / sameTotal : 1,
    unresolved_rate: rows.length > 0 ? unresolved / rows.length : 0,
    false_merge: fp,
    false_split: fn,
  };
}

test("built-in matcher yields numeric metrics while preserving candidate recall", () => {
  const metrics = evaluateSyntheticCases(cases, { usePolicy: false });
  for (const key of ["precision", "recall", "unresolved_rate", "false_merge", "false_split"]) {
    assert.equal(typeof metrics[key], "number", `${key} must be numeric`);
  }
  // Matcher-only: no false merges ever.
  assert.equal(metrics.precision, 1);
  assert.equal(metrics.false_merge, 0);
  assert.equal(metrics.candidate_recall, 1);
  // Matcher-only leaves alias/DBA/successor cases unresolved (false splits).
  // The pipeline (policy + alias registry) resolves those.
  assert.ok(metrics.false_split > 0, "matcher-only should leave alias cases unresolved");
  assert.ok(metrics.recall < 1, "matcher-only recall should be below 1 for alias strata");
});

test("pipeline (matcher + policy + alias registry) closes all false splits", () => {
  const metrics = evaluateSyntheticCases(cases, { usePolicy: true });
  assert.equal(metrics.precision, 1);
  assert.equal(metrics.false_merge, 0);
  assert.equal(metrics.false_split, 0);
  assert.equal(metrics.recall, 1);
  assert.equal(metrics.candidate_recall, 1);
});

test("agency rename pairs resolve same without merging distinct DA offices", () => {
  for (const id of ["syn-agency-doitt", "syn-agency-sbs", "syn-agency-da-same"]) {
    const { features, score } = scoreGold(id);
    assert.equal(features.stem_equal, true, `${id} must share agency canonical stem`);
    assert.equal(score.decision, "same", `${id} must score same`);
  }
  const boroughTrap = scoreGold("syn-agency-da-diff");
  assert.equal(boroughTrap.features.stem_equal, false);
  assert.equal(boroughTrap.score.decision, "different");
});

test("typo proximity catches substitution, insertion, and transposition variants", () => {
  for (const id of ["syn-typo-sub", "syn-typo-ins", "syn-typo-trans"]) {
    const { features, score } = scoreGold(id);
    assert.equal(features.typo_proximity.close, true, `${id} must detect typo proximity`);
    assert.equal(score.decision, "same", `${id} must score same`);
    assert.equal(score.method, "vendor_typo_proximity_v1");
  }
});

test("stem truncation catches field-length truncation", () => {
  const { features, score } = scoreGold("syn-truncation");
  assert.equal(features.stem_truncation, true);
  assert.equal(score.decision, "same");
  assert.equal(score.method, "vendor_truncation_v1");
});

test("abbreviation expansion catches center/cntr", () => {
  const { features, score } = scoreGold("syn-abbrev");
  assert.ok(features.abbreviation_matches > 0);
  assert.equal(score.decision, "same");
  assert.equal(score.method, "vendor_abbreviation_v1");
});

test("unsafe-granularity different traps do not false-merge via proximity", () => {
  for (const id of ["syn-unsafe-short", "syn-unsafe-dir"]) {
    const { score } = scoreGold(id);
    assert.notEqual(score.decision, "same", `${id} must not be predicted same`);
  }
});

test("DBA extraction parses DBA/FKA/AKA notation", () => {
  const dba = extractDba("Northstar Consulting DBA Northstar Partners");
  assert.equal(dba.primary, "Northstar Consulting");
  assert.equal(dba.alias, "Northstar Partners");
  assert.equal(dba.separator, "DBA");

  const none = extractDba("Plain Vendor Name LLC");
  assert.equal(none, null);
});

test("alias registry lookup resolves reviewed alias pairs", () => {
  const entry = lookupAlias("Summit Security Group LLC", "Summit Security");
  assert.ok(entry, "alias-003 should resolve");
  assert.equal(entry.label, "verified_alias");
});

test("alias registry lookup resolves successor pairs across legal-form change", () => {
  const entry = lookupAlias(
    "Metropolitan Building Services Inc.",
    "Metropolitan Building Services LLC",
  );
  assert.ok(entry, "alias-002 should resolve");
  assert.equal(entry.label, "successor");
});

test("policy routes matcher-same to auto_link", () => {
  const routed = routeDecision(
    { decision: "same", confidence: 0.985, method: "vendor_stem_equal_v0" },
    {},
  );
  assert.equal(routed.decision, "same");
  assert.equal(routed.auto_link, true);
});

test("policy routes unresolved without registry match to no auto-link", () => {
  const routed = routeDecision(
    { decision: "unresolved", confidence: 0.6, method: "vendor_similarity_v0" },
    { left: { display_name: "Unknown A" }, right: { display_name: "Unknown B" }, entityType: "vendor" },
  );
  assert.equal(routed.decision, "unresolved");
  assert.equal(routed.auto_link, false);
});

test("policy overrides legal-form-conflict different with alias registry successor", () => {
  const routed = routeDecision(
    { decision: "different", confidence: 0.97, method: "vendor_legal_form_conflict_v0" },
    {
      left: { display_name: "Metropolitan Building Services Inc." },
      right: { display_name: "Metropolitan Building Services LLC" },
      entityType: "vendor",
    },
  );
  assert.equal(routed.decision, "same");
  assert.equal(routed.auto_link, true);
  assert.equal(routed.alias_label, "successor");
});

test("policy never overrides hard-id-conflict different", () => {
  const routed = routeDecision(
    { decision: "different", confidence: 0.995, method: "hard_id_conflict_v0" },
    {
      left: { display_name: "Some Vendor" },
      right: { display_name: "Some Vendor" },
      entityType: "vendor",
    },
  );
  assert.equal(routed.decision, "different");
  assert.equal(routed.auto_link, false);
});
