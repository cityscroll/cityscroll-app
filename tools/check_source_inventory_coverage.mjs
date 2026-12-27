#!/usr/bin/env node
// Read the source-contract register through the production validator and
// reconcile it with a versioned source-comparison ledger. A verified import
// receipt is the only way new facts become active. Absent, invalid and
// rollback generations leave the prior accepted facts untouched.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isRetiredAcquisitionPath, loadSourceContracts } from "./source_contracts.mjs";

export const EVIDENCE_SCHEMA = "nyc-source-evidence.v1";
export const EVIDENCE_SCHEMA_V0 = "nyc-source-evidence.v0";
export const LEDGER_SCHEMA = "cityscroll.source-comparison.v1";
export const REQUIRED_ASSERTIONS = Object.freeze([
  "forecasts-retained-unbound",
  "notice-identity-not-a-join-key",
  "catalog-only-never-bound",
]);
export const PINNED_COMPARISON = Object.freeze({
  pin_revision: "0a482b1160d3f95c903107b3475024565ae760f88f59a1a9e5ea3873393eda63",
  data_revision: "d89d5dc4d5792bf334b06c5cbf73a7bad3f91619",
  captured: "2026-12-12T00:00:00.000Z",
  counts: Object.freeze({ mirror: 2354, operations: 853, tables: 1132 }),
});

const ENTRY_STATUS = new Set(["live", "manual", "disabled", "gated"]);
const RELATIONS = new Set(["new-publication", "alias", "new-field", "dormant-reader"]);
const FORBIDDEN_ROLES = new Set(["term", "contract-identity"]);
const CITY_RECORD_ID = "dg92-zbpx";

function sha256(value) {
  return createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
}

function sameCounts(a, b) {
  return a && b && a.mirror === b.mirror && a.operations === b.operations && a.tables === b.tables;
}

export function normalizeEvidence(document) {
  if (!document || typeof document !== "object") {
    throw new Error("nyc source evidence is missing");
  }
  if (document.schema === EVIDENCE_SCHEMA_V0) {
    const entries = document.entries || document.registrations;
    return {
      schema: EVIDENCE_SCHEMA,
      upgraded_from: EVIDENCE_SCHEMA_V0,
      import_receipt: document.import_receipt,
      registrations: entries,
    };
  }
  if (document.schema !== EVIDENCE_SCHEMA) {
    throw new Error(`unsupported nyc source evidence schema: ${document.schema}`);
  }
  return {
    schema: document.schema,
    import_receipt: document.import_receipt,
    registrations: document.registrations,
  };
}

function fieldProblems(label, fields) {
  const problems = [];
  const list = Array.isArray(fields) ? fields : [];
  for (const field of list) {
    if (FORBIDDEN_ROLES.has(field.role)) problems.push(`${label}: ${field.name} cannot be ${field.role}`);
    if (field.name === "request_id" && field.role !== "notice-identity") {
      problems.push(`${label}: request_id is notice identity only`);
    }
    if ((field.name === "start_date" || field.name === "end_date") && field.role !== "publication-date") {
      problems.push(`${label}: ${field.name} is a publication date only`);
    }
  }
  return problems;
}

function consumerProblems(row) {
  const problems = [];
  const label = row?.id || "(missing id)";
  const list = Array.isArray(row?.consumers) ? row.consumers : [];
  let activating = false;
  for (const consumer of list) {
    if (consumer.activates_publication) activating = true;
    if (consumer.activates_publication && row.entry_status === "gated") {
      problems.push(`${label}: a gated publication cannot activate a consumer`);
    }
    if (consumer.path && !existsSync(new URL(`../${consumer.path}`, import.meta.url)) && !isRetiredAcquisitionPath(consumer.path)) {
      problems.push(`${label}: consumer path missing ${consumer.path}`);
    }
  }
  if (row?.entry_status === "live" && !activating) {
    problems.push(`${label}: live evidence needs a named activating consumer`);
  }
  return problems;
}

function hasRegistration(registrations, id) {
  for (const row of registrations) {
    if (row.id === id) return true;
  }
  return false;
}

function statusFlags(registrations) {
  let live = false;
  let manual = false;
  let disabled = false;
  let gated = false;
  for (const row of registrations) {
    if (row.entry_status === "live") live = true;
    if (row.entry_status === "manual") manual = true;
    if (row.entry_status === "disabled") disabled = true;
    if (row.entry_status === "gated") gated = true;
  }
  return { live, manual, disabled, gated };
}

function missingRequired(registrations) {
  const problems = [];
  const statuses = statusFlags(registrations);
  if (!hasRegistration(registrations, "sca-cip-forecast")) problems.push("missing registration sca-cip-forecast");
  if (!hasRegistration(registrations, "sca-cap-forecast")) problems.push("missing registration sca-cap-forecast");
  if (!hasRegistration(registrations, "icap-subcontracting-leads")) problems.push("missing registration icap-subcontracting-leads");
  if (!hasRegistration(registrations, "dycd-program-sites")) problems.push("missing registration dycd-program-sites");
  if (!hasRegistration(registrations, "mocs-people-restricted")) problems.push("missing registration mocs-people-restricted");
  return problems.concat(missingRequiredStatuses(statuses));
}

function missingRequiredStatuses(statuses) {
  const problems = [];
  if (!statuses.live) problems.push("trace is missing an live entry");
  if (!statuses.manual) problems.push("trace is missing an manual entry");
  if (!statuses.disabled) problems.push("trace is missing an disabled entry");
  if (!statuses.gated) problems.push("trace is missing an gated entry");
  return problems;
}

function registrationProblems(evidence, contractsById) {
  const problems = [];
  const registrations = evidence.registrations;
  if (!Array.isArray(registrations) || registrations.length === 0) {
    return ["registrations must be a non-empty array"];
  }
  const seen = new Set();
  for (const row of registrations) {
    const label = row?.id || "(missing id)";
    if (!row?.id || seen.has(row.id)) problems.push(`${label}: duplicate or missing id`);
    seen.add(row.id);
    if (!RELATIONS.has(row.relation)) problems.push(`${label}: relation ${row.relation}`);
    if (!ENTRY_STATUS.has(row.entry_status)) problems.push(`${label}: entry_status ${row.entry_status}`);
    if (row.entry_status === "live") {
      const contract = contractsById.get(row.contract_id);
      if (!contract || contract.status !== "live") {
        problems.push(`${label}: live evidence requires a live contract`);
      }
    }
    if (row.entry_status === "gated" && row.contract_id && contractsById.get(row.contract_id)?.status === "live") {
      problems.push(`${label}: gated evidence cannot point at a live contract`);
    }
    if (row.publisher_id === CITY_RECORD_ID && row.relation !== "alias") {
      problems.push(`${label}: a City Record publication is an alias of the existing acquisition`);
    }
    if (row.publisher_id === CITY_RECORD_ID && row.contract_id !== "city-record") {
      problems.push(`${label}: a City Record view cannot create a second acquisition`);
    }
    problems.push(...fieldProblems(label, row.field_provenance));
    problems.push(...consumerProblems(row));
  }
  problems.push(...missingRequired(registrations));
  return problems;
}

function receiptProblems(receipt, { requirePin = true } = {}) {
  const problems = [];
  if (!receipt || receipt.schema !== "nyc-source-evidence-import.v1") {
    problems.push("import receipt schema");
  }
  if (!receipt || receipt.ledger_schema !== LEDGER_SCHEMA) problems.push("ledger schema");
  if (!Array.isArray(receipt?.assertions) || !REQUIRED_ASSERTIONS.every((name) => receipt.assertions.includes(name))) {
    problems.push("import receipt is missing required assertions");
  }
  if (requirePin) {
    if (receipt?.pin_revision !== PINNED_COMPARISON.pin_revision) problems.push("pin revision drift");
    if (receipt?.data_revision !== PINNED_COMPARISON.data_revision) problems.push("data revision drift");
    if (receipt?.captured !== PINNED_COMPARISON.captured) problems.push("capture time drift");
    if (!sameCounts(receipt?.counts, PINNED_COMPARISON.counts)) problems.push("pinned counts drift");
  }
  if (receipt?.generation === "accepted" && receipt.activates_facts !== true) {
    problems.push("an accepted receipt must say that it activates facts");
  }
  if (receipt?.generation !== "accepted" && receipt?.activates_facts === true) {
    problems.push("only an accepted receipt may activate facts");
  }
  return problems;
}

function publicationById(publications, id) {
  const list = Array.isArray(publications) ? publications : [];
  for (const publication of list) {
    if (publication.id === id) return publication;
  }
  return null;
}

function assertionsPresent(named) {
  const list = Array.isArray(named) ? named : [];
  return list.includes("forecasts-retained-unbound")
    && list.includes("notice-identity-not-a-join-key")
    && list.includes("catalog-only-never-bound");
}

function rowProblems(rows, publications) {
  const problems = [];
  const list = Array.isArray(rows) ? rows : [];
  for (const row of list) {
    if (row.disposition === "bound-endpoint") {
      const publication = publicationById(publications, row.dataset);
      if (!publication || publication.disposition !== "bound") {
        problems.push(`catalog-only endpoint bound: ${row.dataset || row.index}`);
      }
    }
    if (row.disposition === "notice-index") {
      problems.push(...fieldProblems("notice", row.fields));
      if ((row.lineage || []).length !== 0) problems.push("notice index carries register lineage");
    }
    if (row.id === CITY_RECORD_ID && row.kind === "view" && row.disposition !== "derived-view") {
      problems.push("City Record view was not kept as a derived view");
    }
  }
  return problems;
}

function publicationProblems(publications) {
  const problems = [];
  const list = Array.isArray(publications) ? publications : [];
  for (const publication of list) {
    if (publication.disposition === "forecast" && (publication.lineage || []).length !== 0) {
      problems.push(`forecast ${publication.id} was merged into another publication`);
    }
    if (publication.id === CITY_RECORD_ID && publication.kind === "view") {
      problems.push("City Record view created a publication identity");
    }
  }
  return problems;
}

function ledgerProblems(ledger, receipt) {
  const problems = [];
  if (!ledger || ledger.schema !== LEDGER_SCHEMA) {
    problems.push("comparison ledger schema");
    return problems;
  }
  const pin = ledger.receipt?.pin;
  if (typeof pin !== "string" || !/^[a-f0-9]{64}$/.test(pin)) problems.push("ledger pin");
  if (receipt && pin !== receipt.pin_revision) problems.push("receipt pin does not match the ledger");
  if (receipt && !sameCounts(ledger.receipt?.counts, receipt.counts)) problems.push("receipt counts do not match the ledger");
  if (receipt && !assertionsPresent(ledger.receipt?.assertions)) {
    problems.push("ledger is missing a required assertion");
  }
  problems.push(...rowProblems(ledger.rows, ledger.publications));
  problems.push(...publicationProblems(ledger.publications));
  return problems;
}

function lineageNamesContract(lineage, contractId) {
  const list = Array.isArray(lineage) ? lineage : [];
  for (const link of list) {
    if (link.id === contractId) return true;
  }
  return false;
}

function matchRegistration(registrations, publication) {
  const list = Array.isArray(registrations) ? registrations : [];
  for (const row of list) {
    const ledgerIds = Array.isArray(row.ledger_ids) ? row.ledger_ids : [];
    if (row.publisher_id === publication.id || ledgerIds.includes(publication.id) || lineageNamesContract(publication.lineage, row.contract_id)) {
      return row;
    }
  }
  return null;
}

function traceHas(traced, registration) {
  for (const row of traced) {
    if (row.id === registration.id || row.id === registration.publisher_id) return true;
  }
  return false;
}

function classify(evidence, ledger) {
  const facts = [];
  const isolated = [];
  const traced = [];
  for (const publication of ledger.publications || []) {
    const registration = matchRegistration(evidence.registrations, publication);
    const viewAlias = publication.id === CITY_RECORD_ID && (publication.kind === "view" || publication.disposition === "derived-view");
    if (viewAlias) {
      traced.push({
        id: publication.id,
        relation: "alias",
        entry_status: "live",
        disposition: "derived-view",
        activates: false,
        acquisition_created: false,
      });
      continue;
    }
    if (!registration) {
      isolated.push({ id: publication.id, reason: "unregistered" });
      continue;
    }
    const compatible = registration.entry_status === "live"
      ? publication.disposition === "bound"
      : registration.entry_status === "manual"
        ? publication.disposition === "bound" || publication.disposition === "extracted-input"
        : true;
    const activates = registration.entry_status === "live" && publication.disposition === "bound" && compatible;
    if (publication.disposition === "forecast" || publication.disposition === "catalog-only" || publication.disposition === "derived-view") {
      if (activates) {
        isolated.push({ id: publication.id, reason: "disposition cannot activate" });
        continue;
      }
    }
    const fact = {
      id: registration.id,
      publisher_id: registration.publisher_id,
      relation: viewAlias ? "alias" : registration.relation,
      entry_status: registration.entry_status,
      disposition: publication.disposition,
      contract_id: registration.contract_id,
      activates: Boolean(activates),
      acquisition_created: false,
    };
    facts.push(fact);
    traced.push(fact);
  }
  for (const row of ledger.rows || []) {
    if (row.disposition === "unsupported-write" || row.disposition === "duplicate") {
      isolated.push({
        id: row.dataset || row.id || row.index,
        reason: row.disposition,
        activates: false,
      });
    }
    if (row.id === CITY_RECORD_ID && row.kind === "view") {
      traced.push({
        id: CITY_RECORD_ID,
        relation: "alias",
        disposition: row.disposition,
        activates: false,
        acquisition_created: false,
      });
    }
  }
  for (const registration of evidence.registrations) {
    if (!traceHas(traced, registration)) {
      traced.push({
        id: registration.id,
        relation: registration.relation,
        entry_status: registration.entry_status,
        disposition: "not-in-ledger",
        activates: false,
        acquisition_created: false,
      });
    }
  }
  return { facts, isolated, traced };
}

export function replayInventoryGeneration({ registry, generation, ledger = null, receipt = null, previous = null, requirePin = false }) {
  const evidence = normalizeEvidence(registry.nyc_source_evidence || registry);
  const contractsById = new Map((registry.contracts || []).map((contract) => [contract.id, contract]));
  const structural = [
    ...registrationProblems(evidence, contractsById),
    ...receiptProblems(receipt || evidence.import_receipt, { requirePin }),
  ];
  if (generation === "rollback") {
    const restored = previous?.generation === "accepted" ? previous.facts : null;
    return {
      available: Boolean(restored),
      generation: "rollback",
      activated: false,
      facts: restored,
      isolated: restored ? [] : [{ reason: "rollback without an accepted generation" }],
      problems: structural,
      readback: {
        available: Boolean(restored),
        generation: "rollback",
        pin_revision: previous?.readback?.pin_revision ?? null,
        restored: true,
      },
    };
  }
  if (generation === "absent" || ledger == null && generation !== "accepted") {
    return {
      available: false,
      generation: "absent",
      activated: false,
      facts: previous?.facts ?? null,
      isolated: [],
      problems: structural,
      readback: { available: false, generation: "absent", pin_revision: null },
    };
  }
  if (generation === "invalid" || (ledger && ledgerProblems(ledger, receipt || evidence.import_receipt).length)) {
    const problems = [...structural, ...ledgerProblems(ledger, receipt || evidence.import_receipt)];
    return {
      available: false,
      generation: "invalid",
      activated: false,
      facts: previous?.facts ?? null,
      isolated: [{ reason: "invalid ledger", ledger_schema: ledger?.schema ?? null }],
      problems,
      readback: { available: false, generation: "invalid", pin_revision: ledger?.receipt?.pin ?? null },
    };
  }
  if (structural.length && generation === "accepted" && !ledger) {
    return {
      available: false,
      generation: "invalid",
      activated: false,
      facts: null,
      isolated: [],
      problems: structural,
      readback: { available: false, generation: "invalid", pin_revision: evidence.import_receipt?.pin_revision ?? null },
    };
  }
  const classified = ledger
    ? classify(evidence, ledger)
    : {
        facts: evidence.registrations.filter((row) => row.entry_status === "live").map((row) => ({
          id: row.id,
          publisher_id: row.publisher_id,
          relation: row.relation,
          entry_status: row.entry_status,
          disposition: "pinned",
          contract_id: row.contract_id,
          activates: true,
          acquisition_created: false,
        })),
        isolated: [],
        traced: evidence.registrations.map((row) => ({
          id: row.id,
          relation: row.relation,
          entry_status: row.entry_status,
          disposition: "pinned",
          activates: row.entry_status === "live",
          acquisition_created: false,
        })),
      };
  const activates = classified.facts.some((fact) => fact.activates) || (!ledger && evidence.import_receipt.generation === "accepted");
  return {
    available: true,
    generation: "accepted",
    activated: Boolean(activates) && evidence.import_receipt.activates_facts === true,
    facts: classified.facts,
    isolated: classified.isolated,
    problems: structural,
    readback: {
      available: true,
      generation: "accepted",
      pin_revision: ledger?.receipt?.pin ?? evidence.import_receipt.pin_revision,
      counts: ledger?.receipt?.counts ?? evidence.import_receipt.counts,
      assertions: ledger?.receipt?.assertions ?? evidence.import_receipt.assertions,
      traced: classified.traced,
      content_sha256: sha256(classified.traced),
    },
  };
}

export function checkSourceInventoryCoverage(registry = loadSourceContracts()) {
  const replay = replayInventoryGeneration({
    registry,
    generation: "accepted",
    requirePin: true,
  });
  replay.readback = {
    ...replay.readback,
    unavailable_acquisitions: [],
  };
  return {
    ok: replay.problems.length === 0 && replay.activated === true,
    contract_errors: [],
    unavailable_acquisitions: [],
    replay,
  };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function main() {
  const ledgerFlag = process.argv.indexOf("--ledger");
  const generationFlag = process.argv.indexOf("--generation");
  try {
    if (ledgerFlag === -1) {
      const result = checkSourceInventoryCoverage();
      process.stdout.write(`${JSON.stringify({
        ok: result.ok,
        generation: result.replay.generation,
        activated: result.replay.activated,
        problems: [...result.contract_errors, ...result.replay.problems],
        traced: result.replay.readback.traced?.map((row) => ({
          id: row.id,
          entry_status: row.entry_status,
          relation: row.relation,
          activates: row.activates,
        })),
        readback: {
          pin_revision: result.replay.readback.pin_revision,
          counts: result.replay.readback.counts,
          assertions: result.replay.readback.assertions,
        },
      })}\n`);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    const ledger = readJson(process.argv[ledgerFlag + 1]);
    const generation = generationFlag === -1 ? "accepted" : process.argv[generationFlag + 1];
    const registry = loadSourceContracts();
    const replay = replayInventoryGeneration({
      registry,
      generation,
      ledger: generation === "absent" ? null : ledger,
      receipt: registry.nyc_source_evidence.import_receipt,
      previous: generation === "rollback"
        ? { generation: "accepted", facts: [{ id: "prior", activates: true }], readback: { pin_revision: PINNED_COMPARISON.pin_revision } }
        : null,
    });
    process.stdout.write(`${JSON.stringify({
      available: replay.available,
      generation: replay.generation,
      activated: replay.activated,
      problems: replay.problems,
      isolated: replay.isolated,
      readback: replay.readback,
    })}\n`);
    if (!replay.available && generation === "accepted") process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`Source inventory coverage unavailable. ${error.message}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
