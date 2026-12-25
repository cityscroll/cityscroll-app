import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import { buildBrowseView, renderBrowseView } from "../site/browse_view.mjs";
import {
  CONNECTIONS_QUERY_KEYS,
  CONNECTIONS_TOOL,
  connectionsContextHref,
  projectResearchTools,
  renderResearchNavigation,
  researchFamilyIds,
  safeReturnPath,
} from "../site/research_discovery.mjs";
import {
  CONNECTION_HOLD_REASONS,
  CONNECTION_KINDS,
  CONNECTION_TRACE_SCHEMA,
  MAX_COMPARE_TOKENS,
  MAX_CONNECTION_GROUP_LIST,
  MAX_CONNECTION_LINKS,
  RESEARCH_CONNECTIONS_SCHEMA,
  compareTextSpans,
  connectionGraph,
  connectionHref,
  connectionLink,
  connectionSubjects,
  connectionsFromSearch,
  expectedActionCoverage,
  followConnections,
  recurringLanguageGroups,
  renderConnectionTrace,
  renderExpectedActionCoverage,
  renderRecurringLanguage,
  renderTextSpanComparison,
  requestProjectConnections,
  reverseConnection,
  roleOnDay,
  scopeWithoutConnection,
  splitPublishedAnswer,
} from "../site/research_connections.mjs";

const ROOT = join(import.meta.dirname, "..");
const PINNED_REL = "test/fixtures/research_connections/request_project_links.pinned.json";
const FIXTURE_REL = "test/fixtures/research_connections/connections.json";
const RECEIPT_REL = "test/fixtures/research_connections/replay_receipt.json";
const LIVE_REL = "site/data/community_board_request_project_links.json";
/** Pinned inputs: the replay refuses to run against any other bytes. */
const PINNED_SHA256 = "d4a60028d33a43646e3af5093871d0587a599b5ee74b0c1513dabd1c89e49078";
const FIXTURE_SHA256 = "f66b59a792c8eeaa0b7a18d424427b19e154bef8538504aa3f79074114a5ece3";
const COMMAND = "node --test test/research-connections.test.mjs && python3 test/functional/research_pivots.py";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const pinnedText = readFileSync(join(ROOT, PINNED_REL), "utf8");
const fixtureText = readFileSync(join(ROOT, FIXTURE_REL), "utf8");
const pinned = JSON.parse(pinnedText);
const fixture = JSON.parse(fixtureText);
const clone = (value) => JSON.parse(JSON.stringify(value));

const pinnedSource = () => requestProjectConnections(clone(pinned));
const pinnedGraph = () => connectionGraph(pinnedSource());
const fixtureGraph = () => connectionGraph({ links: clone(fixture.links) });

/** Conclusions the surface must never print about a link. */
const FORBIDDEN_COPY = /\b(authored|written by|controls|controlled by|owns|noncomplian\w*|non-complian\w*|violat\w*|failed to|fulfilled|funded by)\b/i;

/** Controls: what each pinned question must answer, stated before the run. */
const CONTROLS = Object.freeze([
  { id: "project_to_requests", from: "project:HWK876", direction: "in", links: 3, records: 3, boards: 2, value_rows: 1, amount: 58387416.35 },
  { id: "request_back_to_project", from: "request:405202716C", direction: "out", links: 1, records: 1, boards: 0, value_rows: 1, amount: 58387416.35 },
  { id: "second_request_back_to_project", from: "request:204202703CS", direction: "both", links: 1, records: 1, boards: 0, value_rows: 1, amount: 58387416.35 },
  { id: "reused_wording_project", from: "project:HWK614D", direction: "in", links: 2, records: 2, boards: 1, value_rows: 1, amount: 37317711.8 },
  { id: "site_operator_change", graph: "fixture", from: "site:example-shelter-12", direction: "out", links: 2, records: 2, boards: 0, value_rows: 0, amount: null },
  { id: "operator_reverse", graph: "fixture", from: "organization:operator-south", direction: "in", links: 1, records: 1, boards: 0, value_rows: 0, amount: null },
  { id: "sibling_either_side", graph: "fixture", from: "project:EX100B", direction: "both", links: 1, records: 1, boards: 0, value_rows: 2, amount: 800000 },
  { id: "purchase_lineage_reverse", graph: "fixture", from: "purchase:EX-2024-007", direction: "in", links: 1, records: 1, boards: 0, value_rows: 0, amount: null },
]);

function runControl(control) {
  const graph = control.graph === "fixture" ? fixtureGraph() : pinnedGraph();
  const trace = followConnections(graph, { from: control.from, direction: control.direction });
  const boards = new Set(trace.groups.flatMap((group) => group.collections.map((entry) => entry.ref)));
  const own = trace.values.find((value) => value.ref === control.from) || trace.values[0] || null;
  return {
    trace,
    actual: {
      links: trace.counts.links,
      records: trace.counts.records,
      boards: boards.size,
      value_rows: trace.values.length,
      amount: own ? own.amount : null,
    },
  };
}

test("pinned inputs are the exact bytes this replay was written against", () => {
  assert.equal(sha256(pinnedText), PINNED_SHA256);
  assert.equal(sha256(fixtureText), FIXTURE_SHA256);
  assert.equal(pinned.pinned_extract.relations_kept, pinned.relations.length);
});

test("A3: pinned replay records inputs, rows compared, differences, verdict and cost", () => {
  const started = performance.now();
  const differences = [];
  for (const control of CONTROLS) {
    const { actual } = runControl(control);
    for (const key of ["links", "records", "boards", "value_rows", "amount"]) {
      if (actual[key] !== control[key]) differences.push({ control: control.id, field: key, expected: control[key], actual: actual[key] });
    }
  }
  const graph = fixtureGraph();
  const heldActual = Object.fromEntries(graph.held.map((entry) => [entry.reason, entry.count]));
  const adverse = Object.entries(fixture.expected_held).map(([reason, expected]) => ({
    case: reason,
    expected,
    actual: heldActual[reason] || 0,
    pass: (heldActual[reason] || 0) === expected,
  }));
  adverse.push(
    { case: "absent_input_unavailable", expected: "missing_connections_input", actual: connectionGraph(null).reason, pass: connectionGraph(null).reason === "missing_connections_input" },
    { case: "wrong_schema_fails_closed", expected: null, actual: requestProjectConnections({ schema: "other" }), pass: requestProjectConnections({ schema: "other" }) === null },
  );
  const oversize = connectionGraph({ links: new Array(MAX_CONNECTION_LINKS + 1).fill({}) }).reason;
  adverse.push({ case: "oversize_link_set_refused", expected: "too_many_links", actual: oversize, pass: oversize === "too_many_links" });
  for (const entry of adverse) {
    if (entry.expected !== entry.actual) differences.push({ control: entry.case, field: "held", expected: entry.expected, actual: entry.actual });
  }
  const elapsedMs = Math.round((performance.now() - started) * 1000) / 1000;
  const inputs = [
    { path: PINNED_REL, sha256: sha256(pinnedText), bytes: Buffer.byteLength(pinnedText), data: "published records, pinned extract" },
    { path: FIXTURE_REL, sha256: sha256(fixtureText), bytes: Buffer.byteLength(fixtureText), data: "synthetic fixture" },
  ];
  const receipt = {
    schema: "cityscroll.research_connections_replay.v1",
    command: COMMAND,
    data: "five reviewed request-to-project relations copied unchanged from the tracked artifact, plus a synthetic fixture for the other link kinds; no publisher is contacted",
    does_not_establish: [
      "that any request was funded, scoped into or delivered by the project it names",
      "who wrote a repeated passage, who controls a site, or whether a duty was met",
      "coverage of link kinds beyond the reviewed request-to-project relation in published data",
    ],
    inputs,
    input_digest: sha256(inputs.map((input) => input.sha256).join("\n")),
    pinned_source: pinned.pinned_extract,
    controls_compared: CONTROLS.length,
    rows_compared: CONTROLS.length + adverse.length,
    adverse_cases: adverse,
    differences,
    verdict: differences.length ? "fail" : "pass",
    cost: { elapsed_ms: elapsedMs, input_bytes: inputs.reduce((sum, input) => sum + input.bytes, 0), network_requests: 0, dollar_cost: 0 },
    resources: {
      links_normalized: pinnedGraph().counts.links + graph.counts.links,
      link_ceiling: MAX_CONNECTION_LINKS,
      group_list_ceiling: MAX_CONNECTION_GROUP_LIST,
      compare_token_ceiling: MAX_COMPARE_TOKENS,
    },
  };
  assert.deepEqual(differences, []);
  assert.equal(receipt.verdict, "pass");
  assert.ok(adverse.every((entry) => entry.pass));
  assert.ok(elapsedMs >= 0 && elapsedMs < 2000, `replay took ${elapsedMs} ms`);
  if (process.env.RESEARCH_CONNECTIONS_WRITE_RECEIPT === "1") {
    writeFileSync(join(ROOT, RECEIPT_REL), `${JSON.stringify(receipt, null, 2)}\n`);
  }
  const committed = JSON.parse(readFileSync(join(ROOT, RECEIPT_REL), "utf8"));
  const stable = ({ cost, ...rest }) => ({ ...rest, cost: { ...cost, elapsed_ms: null } });
  assert.deepEqual(stable(committed), stable(clone(receipt)));
  assert.equal(typeof committed.cost.elapsed_ms, "number");
});

test("A1: three requests across two boards reach one project and back; its budget is counted once", () => {
  const graph = pinnedGraph();
  const fromProject = followConnections(graph, { from: "project:HWK876", direction: "in" });
  assert.equal(fromProject.schema, CONNECTION_TRACE_SCHEMA);
  assert.equal(fromProject.state, "followed");
  const [group] = fromProject.groups;
  assert.equal(group.kind, "request_project");
  assert.equal(group.role, CONNECTION_KINDS.request_project.reverse);
  assert.equal(group.record_count, 3);
  assert.deepEqual(group.collections.map((entry) => entry.ref), ["community-board:brooklyn-cb-04", "community-board:queens-cb-05"]);
  assert.deepEqual(group.collections.map((entry) => entry.label), ["Brooklyn Community Board 4", "Queens Community Board 5"]);

  // One figure for the one project, however many requests reach it.
  assert.equal(fromProject.values.length, 1);
  assert.equal(fromProject.values[0].amount, 58387416.35);
  assert.equal(fromProject.values[0].counted, 1);
  assert.equal(fromProject.values[0].links_reaching, 3);
  const total = fromProject.values.reduce((sum, value) => sum + value.amount, 0);
  assert.equal(total, 58387416.35);
  assert.notEqual(total, 58387416.35 * 3);

  const html = renderConnectionTrace(fromProject, {
    hrefFor: (ref) => connectionHref("/browse/contracts/", { from: ref, return_to: "/browse/contracts/?project=HWK876" }),
    return_href: "/browse/contracts/?project=HWK876",
  });
  assert.equal(html.match(/\$58,387,416\.35/g).length, 1);
  assert.match(html, /Counted once across 3 links/);
  assert.match(html, /3 records across 2 boards/);
  assert.match(html, /Back to where you started/);
  assert.match(html, /Evidence: <a href="https:\/\/data\.cityofnewyork\.us\/d\/vn4m-mk4t">/);
  assert.match(html, /request 405202716C, board submission, publication 20260630/);
  assert.match(html, /answer published 2026-06-30/);
  assert.match(html, /project record 2026-06-23/);
  assert.doesNotMatch(html, FORBIDDEN_COPY);

  // And back: each request leads to the same single project.
  for (const entry of group.listed) {
    const back = reverseConnection(fromProject, entry.record.ref);
    assert.deepEqual(back, { from: entry.record.ref, direction: "both", kind: null });
    const fromRequest = followConnections(graph, back);
    assert.equal(fromRequest.counts.records, 1);
    assert.equal(fromRequest.groups[0].role, CONNECTION_KINDS.request_project.forward);
    assert.equal(fromRequest.groups[0].listed[0].record.ref, "project:HWK876");
    assert.equal(fromRequest.values.length, 1);
    assert.equal(fromRequest.values[0].amount, 58387416.35);
  }
  assert.equal(reverseConnection(fromProject, "request:NOT-REACHED"), null);
});

test("A1: reused wording sits beside different decisions with each publication date kept", () => {
  const source = pinnedSource();
  const groups = recurringLanguageGroups(source.wording.filter((item) => item.project === "project:HWK614D"));
  assert.equal(groups.length, 1);
  const [group] = groups;
  assert.equal(group.record_count, 2);
  assert.equal(group.distinct_decisions, 2);
  assert.deepEqual(group.members.map((member) => member.decision), [
    "Agency supports and can accommodate",
    "Agency does not support but can address the need alternatively",
  ]);
  for (const member of group.members) assert.deepEqual(member.dates, ["2026-05-12", "2026-06-30"]);
  const html = renderRecurringLanguage(groups);
  assert.match(html, /Same published wording in 2 records/);
  assert.match(html, /data-distinct-decisions="2"/);
  assert.match(html, /Published 2026-05-12 and 2026-06-30/);
  assert.match(html, /does not show who wrote it/);
  assert.doesNotMatch(html.replace(/does not show who wrote it/g, ""), FORBIDDEN_COPY);

  // The three HWK876 answers use different wording, so they form no group.
  assert.deepEqual(recurringLanguageGroups(source.wording.filter((item) => item.project === "project:HWK876")), []);
  assert.deepEqual(recurringLanguageGroups(null), []);
  assert.deepEqual(splitPublishedAnswer("no marker here"), { decision: null, wording: null });
});

test("A1: a dated role, a clause comparison and a duty with incomplete coverage", () => {
  const graph = fixtureGraph();
  const site = followConnections(graph, { from: "site:example-shelter-12", direction: "out" });
  const [north, south] = site.groups[0].listed.map((entry) => entry.link);
  assert.equal(roleOnDay(north, "2021-05-01"), "in_effect");
  assert.equal(roleOnDay(north, "2022-07-01"), "not_in_effect");
  assert.equal(roleOnDay(south, "2022-07-01"), "in_effect");
  assert.equal(roleOnDay(south, "2018-01-01"), "not_in_effect");
  assert.equal(roleOnDay(south, "not-a-day"), "unknown");
  const undated = connectionLink({ ...clone(fixture.links[0]), role: { label: "operator of record", from: "2019-01-01" } });
  assert.equal(roleOnDay(undated, "2030-01-01"), "unknown");
  const siteHtml = renderConnectionTrace(site);
  assert.match(siteHtml, /operator of record, 2019-01-01 through 2022-06-30/);
  assert.match(siteHtml, /from 2022-07-01, no end date published/);
  assert.match(siteHtml, /What the record says differs/);

  const diff = compareTextSpans(fixture.clause_diff.before, fixture.clause_diff.after);
  assert.equal(diff.state, "changed");
  assert.deepEqual(diff.spans.filter((span) => span.op !== "same"), [
    { op: "added", text: "and the community board" },
    { op: "removed", text: "thirty" },
    { op: "added", text: "sixty" },
  ]);
  assert.deepEqual(diff.counts, { same: 18, removed: 1, added: 5 });
  assert.equal(compareTextSpans("same text", "same text").state, "identical");
  assert.equal(compareTextSpans("", "x").reason, "missing_text_span");
  assert.equal(compareTextSpans(new Array(MAX_COMPARE_TOKENS + 2).join("w "), "w").reason, "text_span_too_long");
  const diffHtml = renderTextSpanComparison(diff, fixture.clause_diff);
  assert.match(diffHtml, /<del data-span="removed">thirty<\/del>/);
  assert.match(diffHtml, /<ins data-span="added">sixty<\/ins>/);
  assert.match(diffHtml, /1 words removed, 5 added, 18 unchanged/);

  const coverage = expectedActionCoverage(fixture.expected_action);
  assert.equal(coverage.state, "incomplete_coverage");
  assert.deepEqual(coverage.counts, { expected: 5, found: 3, not_found_in_retained_sources: 1, outside_retained_coverage: 1 });
  assert.deepEqual(coverage.periods.map((period) => [period.period, period.state]), [
    ["2023-Q3", "outside_retained_coverage"],
    ["2023-Q4", "found"],
    ["2024-Q1", "found"],
    ["2024-Q2", "not_found_in_retained_sources"],
    ["2024-Q3", "found"],
  ]);
  const dutyHtml = renderExpectedActionCoverage(coverage);
  assert.match(dutyHtml, /2024-Q2: not found in retained sources/);
  assert.match(dutyHtml, /limit of coverage, not a finding about the duty holder/);
  assert.doesNotMatch(dutyHtml, FORBIDDEN_COPY);
  assert.equal(expectedActionCoverage({ duty: "x" }).state, "unavailable");
  assert.equal(renderExpectedActionCoverage(expectedActionCoverage(null)), "");
});

test("A2: unverified links, refused conclusions and private attributes never reach the output", () => {
  const graph = fixtureGraph();
  assert.equal(graph.counts.offered, fixture.links.length);
  assert.equal(graph.counts.links, 6);
  assert.deepEqual(Object.fromEntries(graph.held.map((entry) => [entry.reason, entry.count])), fixture.expected_held);
  for (const entry of graph.held) assert.ok(CONNECTION_HOLD_REASONS.includes(entry.reason), entry.reason);
  assert.ok(graph.links.every((link) => !link.id.startsWith("held-")));

  const serialized = JSON.stringify(graph);
  for (const leaked of ["internal reviewer remark", "example.invalid", "private_note", "contact_email", "score", "Example Holdings", "EX-2019-003"]) {
    assert.ok(!serialized.includes(leaked), leaked);
  }

  // Following every record never prints a refused conclusion.
  for (const subject of connectionSubjects(graph)) {
    const html = renderConnectionTrace(followConnections(graph, { from: subject.ref }));
    assert.match(html, /Unverified or unsupported links not shown: 7/);
    assert.doesNotMatch(
      html.replace(/A shared address alone links nothing\./g, "").replace(/not a finding about the duty holder/g, ""),
      FORBIDDEN_COPY,
    );
    assert.doesNotMatch(html, /Example Holdings|internal reviewer/);
  }

  // The same link is admitted only when reviewed, and a role only when admitted.
  const candidate = clone(fixture.links.find((link) => link.id === "held-unverified"));
  assert.deepEqual(connectionLink(candidate), { held: true, reason: "unverified_relationship" });
  assert.equal(connectionLink({ ...candidate, review: { status: "verified" } }).held, undefined);
  const role = clone(fixture.links.find((link) => link.id === "held-role"));
  assert.equal(connectionLink(role).reason, "role_not_admitted");
  assert.equal(connectionLink({ ...role, basis: "name_similarity" }).reason, "name_similarity_is_not_a_relation");
  assert.equal(connectionLink({ ...role, from: role.to }).reason, "missing_endpoint");

  // A request-to-project relation with no review date is not a link.
  const unreviewed = clone(pinned);
  delete unreviewed.relations[0].review.reviewed_on;
  const partial = connectionGraph(requestProjectConnections(unreviewed));
  assert.equal(partial.counts.links, pinned.relations.length - 1);
  assert.deepEqual(partial.held, [{ reason: "unverified_relationship", count: 1 }]);
  // Review prose stays out of the public trace.
  assert.ok(!JSON.stringify(pinnedGraph()).includes("agency_evidence"));
});

test("A4: absent, malformed and unknown inputs fail closed instead of reading as no relationship", () => {
  for (const input of [undefined, null, "x", {}, { links: "many" }]) {
    const graph = connectionGraph(input);
    assert.equal(graph.schema, RESEARCH_CONNECTIONS_SCHEMA);
    assert.equal(graph.state, "unavailable");
    assert.equal(graph.counts.links, null);
    assert.deepEqual(connectionSubjects(graph), []);
    const trace = followConnections(graph, { from: "project:HWK876" });
    assert.equal(trace.state, "unavailable");
    assert.equal(trace.counts.links, null);
    assert.match(renderConnectionTrace(trace), /Connections are not available: missing connections input\./);
  }
  assert.equal(followConnections(null, { from: "project:HWK876" }).reason, "missing_connections_input");
  const graph = pinnedGraph();
  assert.equal(followConnections(graph, {}).reason, "missing_origin");
  assert.equal(followConnections(graph, { from: "project:HWK876", direction: "sideways" }).reason, "unsupported_direction");
  assert.equal(followConnections(graph, { from: "project:HWK876", kind: "nope" }).reason, "unsupported_kind");
  // The project has no outward link: asking only outward is a held state, not a zero.
  const none = followConnections(graph, { from: "project:HWK876", direction: "out" });
  assert.equal(none.state, "no_documented_link");
  assert.equal(none.counts.links, null);
  assert.match(renderConnectionTrace(none), /That describes this set only\./);
  assert.equal(renderConnectionTrace(null), "");
  assert.equal(requestProjectConnections(null), null);
  assert.equal(requestProjectConnections({ schema: pinned.schema }), null);
});

test("addressing keeps the record, direction and originating scope, and refuses foreign returns", () => {
  assert.deepEqual([...CONNECTIONS_QUERY_KEYS], ["cx_from", "cx_dir", "cx_kind", "cx_return"]);
  const href = connectionHref("/browse/contracts/?agency=transportation&as_of=2026-06-30", {
    from: "project:HWK876",
    direction: "in",
    kind: "request_project",
    return_to: "/browse/contracts/?agency=transportation&as_of=2026-06-30",
  });
  assert.match(href, /^\/browse\/contracts\/\?agency=transportation&as_of=2026-06-30&cx_from=project%3AHWK876&cx_dir=in&cx_kind=request_project&cx_return=/);
  assert.match(href, /#research-connections$/);
  assert.deepEqual(connectionsFromSearch(href), {
    from: "project:HWK876",
    direction: "in",
    kind: "request_project",
    return_to: "/browse/contracts/?agency=transportation&as_of=2026-06-30",
    invalid: [],
  });
  assert.equal(scopeWithoutConnection(href.replace(/#.*$/, "")), "/browse/contracts/?agency=transportation&as_of=2026-06-30");
  assert.deepEqual(
    connectionsFromSearch("?cx_from=bad ref&cx_dir=up&cx_kind=nope&cx_return=https://example.com/").invalid,
    ["cx_from", "cx_dir", "cx_kind", "cx_return"],
  );
  assert.equal(connectionHref("/browse/contracts/", { from: "nope" }), null);
  assert.equal(connectionHref("/browse/contracts/", { from: "project:X1", kind: "nope" }), null);
  assert.equal(connectionHref("https://example.com/", { from: "project:X1" }), null);
  for (const bad of ["//example.com/", "https://example.com/", "javascript:alert(1)", "/a b", "", null]) {
    assert.equal(safeReturnPath(bad), null, String(bad));
  }
  assert.equal(connectionsContextHref({ path: "/browse/contracts/", subject: "project:X1", returnTo: "//evil.example/" }),
    "/browse/contracts/?cx_from=project%3AX1&cx_dir=both#research-connections");
  assert.doesNotMatch(renderConnectionTrace(followConnections(pinnedGraph(), { from: "project:HWK876" }), { return_href: "//evil.example/" }), /evil\.example/);
});

test("More tools offers the pivot only for a named record and leaves existing families unchanged", () => {
  assert.ok(!researchFamilyIds().includes(CONNECTIONS_TOOL.id));
  const without = projectResearchTools({ surface: "notice", evidencePath: "/agencies/x/", evidenceClaimId: "c1" });
  assert.deepEqual(without.tools.map((tool) => tool.id), ["evidence"]);
  const withPivot = projectResearchTools({
    surface: "browse",
    evidencePath: "/agencies/x/",
    evidenceClaimId: "c1",
    asOfSupported: true,
    asOfPath: "/agencies/x/",
    connectionsPath: "/browse/contracts/",
    connectionsSubject: "project:HWK876",
    connectionsReturnTo: "/browse/contracts/?agency=transportation",
  });
  assert.deepEqual(withPivot.eligible.map((tool) => tool.id), ["evidence", "connections", "asOf"]);
  assert.match(renderResearchNavigation(withPivot, { translate: null }), /data-research-tool="connections"[^>]*href="\/browse\/contracts\/\?cx_from=project%3AHWK876/);
  assert.deepEqual(projectResearchTools({ connectionsPath: "/browse/contracts/" }).tools, []);
  assert.deepEqual(
    projectResearchTools({ requireConnections: true }).ineligible.map((tool) => tool.id),
    ["connections"],
  );
});

test("Browse renders the trace only from links the caller supplies and returns to the scope", () => {
  const source = pinnedSource();
  const rows = { notices: [] };
  const search = "agency=transportation&cx_from=project:HWK876&cx_dir=in";

  // Old read: no links supplied, same query. Nothing is rendered and nothing breaks.
  const plain = buildBrowseView("contracts", rows, new URLSearchParams("agency=transportation"));
  const old = buildBrowseView("contracts", rows, new URLSearchParams(search));
  assert.equal(plain.connections, null);
  assert.equal(old.connections, null);
  assert.deepEqual(old.liveOnlyFilters, plain.liveOnlyFilters);
  assert.doesNotMatch(renderBrowseView(old), /research-connections|data-more-tools-region/);
  assert.equal(
    renderBrowseView(buildBrowseView("contracts", { ...rows, connections: source }, new URLSearchParams("agency=transportation"))),
    renderBrowseView(plain),
  );

  const view = buildBrowseView("contracts", { ...rows, connections: source }, new URLSearchParams(search));
  assert.equal(view.connections.trace.state, "followed");
  assert.equal(view.connections.scopeHref, "/browse/contracts/?agency=transportation");
  const html = renderBrowseView(view);
  assert.match(html, /id="research-connections"/);
  assert.equal(html.match(/\$58,387,416\.35/g).length, 1);
  assert.match(html, /<a href="\/browse\/contracts\/\?agency=transportation">Back to where you started<\/a>/);
  assert.match(html, /data-connection-follow="request:405202716C" href="\/browse\/contracts\/\?agency=transportation&amp;cx_from=request%3A405202716C/);

  // Malformed links: the reader who asked sees an unavailable state, never an empty success.
  const broken = buildBrowseView("contracts", { ...rows, connections: { links: "x" } }, new URLSearchParams(search));
  assert.equal(broken.connections.trace.state, "unavailable");
  assert.match(renderBrowseView(broken), /Connections are not available/);

  // An invalid selection is not followed.
  const invalid = buildBrowseView("contracts", { ...rows, connections: source }, new URLSearchParams("cx_from=project:HWK876&cx_dir=up"));
  assert.equal(invalid.connections, null);
});

test("population signal: the tracked artifact still has a project reached from more than one request", () => {
  // The tracked artifact is rebuilt from committed inputs, so named records are
  // asserted only against the pinned extract above. Here: properties of the set.
  const livePath = join(ROOT, LIVE_REL);
  if (!existsSync(livePath)) return;
  const liveText = readFileSync(livePath, "utf8");
  const source = requestProjectConnections(JSON.parse(liveText));
  assert.ok(source, "tracked artifact keeps the reviewed link schema");
  const graph = connectionGraph(source);
  assert.equal(graph.state, "available");
  assert.ok(graph.counts.links >= 1);
  const shared = connectionSubjects(graph).filter((subject) => subject.ref.startsWith("project:") && subject.in > 1);
  for (const subject of shared) {
    const trace = followConnections(graph, { from: subject.ref, direction: "in" });
    assert.equal(trace.values.filter((value) => value.ref === subject.ref).length, 1);
  }
  if (sha256(liveText) !== pinned.pinned_extract.source_sha256) {
    console.log(`signal: tracked link artifact has moved since the pinned extract (${graph.counts.links} links, ${shared.length} shared projects)`);
  }
});
