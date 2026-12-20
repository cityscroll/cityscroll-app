import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import * as capability from "../capabilities/issue_portability.mjs";
import * as slicePath from "../site/board_document_issue_slice.mjs";
import * as emmonsPath from "../site/emmons_shelter_monitor_pack.mjs";
import { renderTrackedIssuePageHTML } from "../site/tracked_issue_location.mjs";

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/issue-portability/${name}`, import.meta.url), "utf8"));
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

const legacyFailure = fixture("legacy-failure.json");
const emmonsBaseline = fixture("emmons-baseline.json");
const emmonsDocuments = fixture("emmons-cb15-documents.json").documents;
const cb1 = fixture("brooklyn-cb1-daycare.json");
const third = fixture("empty-third-issue.json");

const EMMONS_LEAKS = /Emmons|CB15|Gold Star Inn|Comfort Inn|Sheepshead|brooklyn-cb-15|emmons-shelter/;

function buildFixtureIssue(spec, events = []) {
  return capability.buildTrackedIssue({
    issue: spec.issue,
    board: spec.board,
    anchors: spec.anchors,
    alias_sets: spec.alias_sets,
    events,
    watches: spec.watches,
    source_links: spec.source_links,
    location_evidence: spec.location_evidence,
    coverage_statements: spec.coverage_statements,
    presentation: spec.presentation,
  });
}

/** Replay one fixture issue end to end: config -> classifier -> history -> page. */
function replay(spec, documents) {
  const seed = buildFixtureIssue(spec);
  const config = capability.trackedIssueBoardDocumentConfig(seed, { board_label: spec.board_label });
  const slice = capability.classifyBoardDocumentIssueDocuments(documents, config);
  const events = capability.boardSliceToTrackedIssueEvents(slice, {
    issue_id: seed.id, board_id: seed.board.board_id, board_route: seed.board.route,
  });
  const pack = buildFixtureIssue(spec, events);
  return { config, slice, pack, sliceHtml: capability.renderBoardDocumentIssueSlice(slice), pageHtml: renderTrackedIssuePageHTML(pack) };
}

test("A3 old failure: an unconfigured second board silently became the Emmons/CB15 issue", () => {
  // Recorded from the pre-change module at the captured revision.
  assert.equal(legacyFailure.observed.normalized_config.issue_id, "emmons-shelter");
  assert.equal(legacyFailure.observed.normalized_config.board_id, "brooklyn-cb-15");
  assert.match(legacyFailure.observed.rendered_html, /What CB15 material says/);

  // The same input through the current adapter inherits nothing.
  const { config, documents } = legacyFailure.input;
  const normalized = slicePath.normalizeBoardDocumentIssueConfig(config);
  assert.equal(normalized.issue_id, null);
  assert.equal(normalized.board_id, null);
  assert.equal(normalized.configured, false);
  assert.deepEqual([...normalized.unconfigured_reasons], ["issue_id_missing", "board_id_missing"]);
  const slice = slicePath.classifyBoardDocumentIssueDocuments(documents, config);
  assert.equal(slice.hits.length, 0);
  const html = slicePath.renderBoardDocumentIssueSlice(slice);
  assert.doesNotMatch(html, EMMONS_LEAKS);
  assert.match(html, /data-configured="false"/);
  assert.doesNotMatch(slicePath.renderBoardDocumentIssueSlice({}), EMMONS_LEAKS);
});

test("A1 Emmons data renders unchanged through its compatibility adapters", () => {
  const slice = slicePath.classifyBoardDocumentIssueDocuments(emmonsDocuments, slicePath.EMMONS_BOARD_DOCUMENT_ISSUE_CONFIG);
  assert.equal(sha256(JSON.stringify(slice)), emmonsBaseline.board_slice_sha256);
  assert.equal(sha256(slicePath.renderBoardDocumentIssueSlice(slice)), emmonsBaseline.board_slice_html_sha256);
  assert.deepEqual(slice.hits.map((hit) => hit.action_type), emmonsBaseline.hit_action_types);
  assert.equal(sha256(JSON.stringify(emmonsPath.buildEmmonsShelterMonitorPack())), emmonsBaseline.monitor_pack_sha256);
  assert.equal(sha256(emmonsPath.renderEmmonsShelterMonitorPack()), emmonsBaseline.monitor_pack_html_sha256);
  // The committed resident capture manifest still binds the same document.
  const manifest = JSON.parse(source("docs/evidence/emmons-shelter-monitor-pack/capture-manifest.json"));
  assert.equal(manifest.captures.find((capture) => capture.surface === "desktop").sha256, emmonsBaseline.monitor_pack_html_sha256);
  // Pack and classifier draw on one alias source.
  const pack = emmonsPath.buildEmmonsShelterMonitorPack();
  assert.deepEqual(pack.aliases, slicePath.EMMONS_BOARD_DOCUMENT_ISSUE_CONFIG.aliases.flatMap((group) => [...group.terms]));
});

test("A1 a separate Brooklyn CB1 daycare fixture replays with its own documents and source-qualified actions", () => {
  const { slice, pack, sliceHtml, pageHtml } = replay(cb1, cb1.documents);
  assert.equal(slice.issue_id, "cb1-daycare-fixture");
  assert.equal(slice.board_id, "brooklyn-cb-01");
  assert.deepEqual(slice.hits.map((hit) => hit.document_id), cb1.expected.hits);
  assert.deepEqual(slice.hits.map((hit) => hit.action_type), cb1.expected.action_types);
  for (const excluded of Object.keys(cb1.expected.excluded)) assert.ok(!slice.hits.some((hit) => hit.document_id === excluded), excluded);
  assert.ok(slice.hits.every((hit) => hit.route.startsWith("/following/packs/cb1-daycare-fixture/board-documents/")));
  assert.deepEqual(pack.events.map((event) => [event.action_type, event.source_kind]), [
    ["mention", "minutes"], ["public_comment", "testimony"], ["formal_board_action", "resolution"],
  ]);
  assert.ok(pack.events.every((event) => event.canonical_href === "/community-boards/brooklyn-cb-01/"));
  assert.match(sliceHtml, /What Brooklyn CB1 material says/);
  assert.match(pageHtml, /Open Community Board 1/);
  assert.match(pageHtml, /data-tracked-issue-create-watches>Watch all two</);
  for (const html of [sliceHtml, pageHtml]) assert.doesNotMatch(html, EMMONS_LEAKS);
});

test("A2 a mention or testimony never becomes board approval", () => {
  const { slice } = replay(cb1, cb1.documents);
  const testimony = slice.hits.find((hit) => hit.document_id === "cb1-2026-06-09-testimony");
  assert.match(testimony.excerpt, /board approved/);
  assert.equal(testimony.action_type, "public_testimony");
  const asMinutes = capability.classifyBoardDocumentIssueDocuments(
    [{ ...cb1.documents[1], source_kind: "minutes" }],
    capability.trackedIssueBoardDocumentConfig(buildFixtureIssue(cb1)),
  );
  assert.equal(asMinutes.hits[0].action_type, "mention");
  const forged = { type: "board_document_hit", action_type: "formal_board_action", source_kind: "testimony", label: "forged", source_observation_ref: "fixture:forged", canonical_href: cb1.board.route };
  assert.throws(() => buildFixtureIssue(cb1, [forged]), /formal board action without a formal source kind/);
  assert.throws(() => buildFixtureIssue(cb1, [{ ...forged, source_kind: undefined }]), /formal source kind/);
});

test("A2 an absent issue or mismatched board cannot inherit Emmons, CB15, or hotel aliases", () => {
  // Mismatched board: a CB15 document never enters the CB1 issue, even when it carries the CB1 alias.
  const config = capability.trackedIssueBoardDocumentConfig(buildFixtureIssue(cb1));
  const crossBoard = capability.classifyBoardDocumentIssueDocuments([...emmonsDocuments, cb1.documents[4]], config);
  assert.equal(crossBoard.hits.length, 0);
  // Hotel aliases stay with Emmons: a CB1 passage naming them is not a CB1 hit.
  const hotel = capability.classifyBoardDocumentIssueDocuments([cb1.documents[3]], config);
  assert.equal(hotel.hits.length, 0);
  // And the Emmons config never admits CB1 rows.
  assert.equal(slicePath.classifyBoardDocumentIssueDocuments(cb1.documents, slicePath.EMMONS_BOARD_DOCUMENT_ISSUE_CONFIG).hits.length, 0);
  // Builder rejects missing or mismatched issue/board inputs instead of defaulting.
  assert.throws(() => buildFixtureIssue({ ...cb1, issue: {} }), /issue slug/);
  assert.throws(() => buildFixtureIssue({ ...cb1, board: {} }), /valid board_id/);
  assert.throws(() => buildFixtureIssue({ ...cb1, anchors: { ...cb1.anchors, board_ref: "community-board:brooklyn-cb-15" } }), /does not match board/);
  assert.throws(() => buildFixtureIssue({ ...cb1, watches: [{ ...cb1.watches[0], filter: { communityBoard: "community-board:brooklyn-cb-15" } }] }), /not this issue's board/);
  const emmonsEvent = emmonsPath.buildEmmonsShelterMonitorPack().events.find((event) => event.type === "board_document_hit");
  assert.throws(() => buildFixtureIssue(cb1, [emmonsEvent]), /another board route/);
  const emmonsSlice = slicePath.classifyBoardDocumentIssueDocuments(emmonsDocuments, slicePath.EMMONS_BOARD_DOCUMENT_ISSUE_CONFIG);
  assert.throws(() => capability.boardSliceToTrackedIssueEvents(emmonsSlice, { issue_id: "cb1-daycare-fixture", board_id: "brooklyn-cb-01", board_route: cb1.board.route }), /not cb1-daycare-fixture/);
});

test("A3 two concurrent configurations and an empty third: no cross-issue events, watch collisions, or hardwired board copy", async () => {
  const allDocuments = [...emmonsDocuments, ...cb1.documents];
  const [cb1Run, thirdRun] = [replay(cb1, allDocuments), replay(third, allDocuments)];
  const emmons = emmonsPath.buildEmmonsShelterMonitorPack();
  const emmonsSlice = slicePath.classifyBoardDocumentIssueDocuments(allDocuments, slicePath.EMMONS_BOARD_DOCUMENT_ISSUE_CONFIG);

  assert.deepEqual(capability.trackedIssueCollisions([emmons, cb1Run.pack, thirdRun.pack]), []);
  assert.deepEqual(emmonsSlice.hits.map((hit) => hit.action_type), emmonsBaseline.hit_action_types);
  assert.ok(emmonsSlice.hits.every((hit) => hit.board_id === "brooklyn-cb-15" && hit.issue_id === "emmons-shelter"));
  assert.deepEqual(cb1Run.slice.hits.map((hit) => hit.document_id), cb1.expected.hits);
  assert.equal(thirdRun.slice.hits.length, 0);
  assert.equal(thirdRun.pack.events.length, 0);
  assert.equal(thirdRun.slice.coverage.documents_searched, allDocuments.length);
  assert.match(thirdRun.sliceHtml, /What Community Board 3 material says/);
  assert.match(thirdRun.sliceHtml, /No retained Community Board 3 document matched/);
  for (const html of [thirdRun.sliceHtml, thirdRun.pageHtml]) assert.doesNotMatch(html, EMMONS_LEAKS);

  const childIds = [];
  const store = async (child) => { const fresh = !childIds.includes(child.child_id); childIds.push(child.child_id); return { created: fresh }; };
  const results = await Promise.all([emmons, cb1Run.pack, thirdRun.pack].map((pack) => capability.createTrackedIssueWatchChildren(pack, store)));
  assert.deepEqual(results.map((result) => result.created.length), [3, 2, 1]);
  assert.equal(new Set(childIds).size, childIds.length);

  // A deliberate collision is reported, not silently merged.
  const clash = buildFixtureIssue({ ...third, alias_sets: [{ id: "hotel", terms: ["gold star inn"] }] });
  assert.deepEqual(capability.trackedIssueCollisions([emmons, clash]).map((item) => item.kind), ["alias"]);
});

test("A3 both entry points return the same results from one implementation, imported in one direction", () => {
  for (const name of ["classifyBoardDocumentIssueDocuments", "normalizeBoardDocumentIssueConfig", "renderBoardDocumentIssueSlice", "BOARD_DOCUMENT_ISSUE_SLICE_SCHEMA", "BOARD_DOCUMENT_ACTION_TYPES", "BOARD_DOCUMENT_SOURCE_KINDS"]) {
    assert.equal(slicePath[name], capability[name], name);
  }
  assert.equal(emmonsPath.TRACKED_ISSUE_REGISTRY_SCHEMA, capability.TRACKED_ISSUE_REGISTRY_SCHEMA);
  for (const documents of [emmonsDocuments, cb1.documents, []]) {
    assert.deepEqual(
      slicePath.classifyBoardDocumentIssueDocuments(documents, slicePath.EMMONS_BOARD_DOCUMENT_ISSUE_CONFIG),
      capability.classifyBoardDocumentIssueDocuments(documents, slicePath.EMMONS_BOARD_DOCUMENT_ISSUE_CONFIG),
    );
  }
  const emmons = emmonsPath.buildEmmonsShelterMonitorPack();
  assert.equal(emmonsPath.validateTrackedIssueRegistry(emmons.registry), capability.validateTrackedIssueRegistry(emmons.registry));

  const capabilitySource = source("capabilities/issue_portability.mjs");
  assert.equal(/from\s+["'][^"']*site\//.test(capabilitySource), false, "the capability must not import site modules");
  assert.deepEqual(capabilitySource.match(/Emmons|CB15|Gold Star|brooklyn-cb-15|emmons-shelter/g), null, "the capability must not name an issue");
  for (const adapter of ["site/board_document_issue_slice.mjs", "site/emmons_shelter_monitor_pack.mjs"]) {
    const text = source(adapter);
    assert.match(text, /from "\.\.\/capabilities\/issue_portability\.mjs"/, adapter);
    for (const duplicated of ["function actionFor", "function excerptFor", "function boardIdentity", "function normalizeEvent", "function normalizeAlias", "const ACTION_LABELS", "const EVENT_TYPES"]) {
      assert.ok(!text.includes(duplicated), `${adapter} duplicates ${duplicated}`);
    }
  }
  assert.deepEqual(source("site/tracked_issue_location.mjs").match(/Emmons|CB15|emmons-shelter/g), null);
});

test("A4 classification stays in memory, one pass, with a bounded p95 on identical queries", () => {
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = () => { fetches += 1; throw new Error("issue portability must not fetch"); };
  try {
    const documents = [...emmonsDocuments, ...cb1.documents];
    const config = capability.trackedIssueBoardDocumentConfig(buildFixtureIssue(cb1));
    const reference = JSON.stringify(capability.classifyBoardDocumentIssueDocuments(documents, config));
    const samples = { capability: [], adapter: [] };
    for (let index = 0; index < 400; index += 1) {
      for (const [name, entry] of [["capability", capability], ["adapter", slicePath]]) {
        const started = performance.now();
        const result = entry.classifyBoardDocumentIssueDocuments(documents, config);
        samples[name].push(performance.now() - started);
        if (index === 0) assert.equal(JSON.stringify(result), reference, name);
      }
    }
    const p95 = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length * 0.95)];
    for (const [name, values] of Object.entries(samples)) assert.ok(p95(values) < 5, `${name} p95 ${p95(values).toFixed(3)}ms exceeds 5ms`);
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
