// CS-10 · Verify the deployed MCP endpoint externally.
//
// Only the explicitly selected post-deployment check contacts the public
// endpoint. A normal file run and the fast glob both stay offline. The
// CS10_SKIP_LIVE_CANARY override always takes precedence. The card's
// negative rule ("do not exercise watch creation
// ...") and boundary rule ("no fetch override, no handleMcp() import, no
// fixture environment, no local Worker dispatch") are asserted below against
// this file's and the canary's own source text, not just against one run's
// behavior.
//
// The local halves of the canary extensions run in BOTH branches, before the
// environment switch: the transport-failure classifier (a pure function that
// lives in capabilities/evidence_classification.mjs so it is importable
// without the pinned MCP SDK), the no-local-handler boundary scans, and the
// generated-catalog checks behind the discovery reads. A suite whose content
// sits only inside the live branch is a hole whose size cannot be read from a
// passing count; the switch now gates only claims that genuinely require the
// deployed endpoint.
//
// Card: cityscroll-engineering/live-remote-mcp-canary
// Verify: CITYSCROLL_LIVE_CHECK=mcp node --test test/live_mcp_canary.test.mjs

import "../tools/test_network.cjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

import {
  classifyLiveTransportFailure,
  scanSourceForHandleMcpImport,
} from "../capabilities/evidence_classification.mjs";
import { CONTRACT_AVAILABILITY } from "../capabilities/contracts.mjs";
import { LAND_PROJECT_AVAILABILITY } from "../capabilities/land_projects.mjs";
import {
  NOTICE_GET_CAPABILITY_REFERENCE,
  buildNoticeCitation,
  validateNoticeGetOutput,
} from "../capabilities/notice_get.mjs";

import { comparePaymentLookup, readLivePaymentLookups } from "../tools/live_payment_lookup.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const CANARY_SOURCE_PATH = resolve(ROOT, "tools/verify_live_remote_mcp_canary.mjs");
const canarySource = readFileSync(CANARY_SOURCE_PATH, "utf8");
const thisFileSource = readFileSync(resolve(import.meta.dirname, "live_mcp_canary.test.mjs"), "utf8");

// Always-on offline guard: discovery reads must use the published MCP wire
// argument names (snake_case). PR #2073 initially called get_contract /
// get_land_project with capability-layer camelCase keys; the live tools
// correctly rejected those calls as missing required fields.
test("A0: discovery-read argument keys match the published MCP input schemas", () => {
  const catalog = JSON.parse(readFileSync(resolve(ROOT, "site/data/mcp_tool_catalog.json"), "utf8"));
  const byName = new Map(catalog.tools.map((tool) => [tool.name, tool]));

  const contractSchema = byName.get("get_contract")?.input_schema;
  const landSchema = byName.get("get_land_project")?.input_schema;
  assert.ok(contractSchema?.properties?.procurement_id, "catalog must declare get_contract.procurement_id");
  assert.ok(landSchema?.properties?.project_id, "catalog must declare get_land_project.project_id");
  assert.equal(Object.hasOwn(contractSchema.properties, "procurementId"), false);
  assert.equal(Object.hasOwn(landSchema.properties, "projectId"), false);

  assert.match(
    canarySource,
    /tool:\s*["']get_contract["'][\s\S]*?arguments:\s*\{\s*procurement_id:/,
    "canary get_contract must send procurement_id (MCP wire name), not procurementId",
  );
  assert.match(
    canarySource,
    /tool:\s*["']get_land_project["'][\s\S]*?arguments:\s*\{\s*project_id:/,
    "canary get_land_project must send project_id (MCP wire name), not projectId",
  );
  assert.doesNotMatch(
    canarySource,
    /tool:\s*["']get_contract["'][\s\S]*?arguments:\s*\{\s*procurementId:/,
  );
  assert.match(canarySource, /request_id:\s*["']20260824035["']/);
  assert.match(canarySource, /request_id:\s*["']cs10-canary-missing["']/);
  assert.doesNotMatch(
    canarySource,
    /tool:\s*["']get_land_project["'][\s\S]*?arguments:\s*\{\s*projectId:/,
  );
});

// Local half of the transport classifier: three distinct inputs must produce
// three distinct classes — network error, HTTP 429, and Cloudflare denial
// recognized from its challenge marker — which is what recording them
// separately on the live run requires.
test("A4: transport failures classify as network, Cloudflare denial, or HTTP 429 (local half)", () => {
  const cases = [
    { error: new TypeError("fetch failed"), response: null, expected: "network_error" },
    { error: new Error("HTTP 429 from MCP ping"), response: { status: 429, bodyText: "" }, expected: "http_429" },
    { error: new Error("Forbidden"), response: { status: 403, bodyText: "cf-ray challenge-platform" }, expected: "cloudflare_denial" },
  ];
  const seenClasses = new Set();
  for (const { error, response, expected } of cases) {
    const classified = classifyLiveTransportFailure(error, response);
    assert.equal(classified.class, expected, JSON.stringify(classified));
    seenClasses.add(classified.class);
  }
  assert.equal(seenClasses.size, 3, "three distinct inputs must produce three distinct classes");
});

// Local half of the boundary rule, including the separately asserted clause:
// live claims must not replace fetch with a local handler. The self-check
// regexes below quote the exact forbidden identifiers, so the boundary
// patterns run against the canary implementation's source only; both files
// are checked for a direct handleMcp() import, which is a real,
// non-self-referential structural check.
test("A4: live claims cannot replace fetch with a local handler (local half)", () => {
  assert.equal(scanSourceForHandleMcpImport(canarySource).imports, false, "canary must never import handleMcp()");
  assert.equal(scanSourceForHandleMcpImport(thisFileSource).imports, false, "test must never import handleMcp()");
  assert.doesNotMatch(canarySource, /from\s+["'][^"']*worker\/src\//, "must never import a Worker module");
  assert.doesNotMatch(canarySource, /from\s+["'][^"']*\bcapabilities\/(?!evidence_classification\.mjs)/, "must never import a capability provider module");
  assert.doesNotMatch(canarySource, /createRemoteMcpFixtureEnv|remote_mcp_fixture\.mjs/, "must never open a fixture environment");
  assert.doesNotMatch(canarySource, /StreamableHTTPClientTransport\s*\([^)]*\{\s*fetch\s*:/s, "must never override the transport's fetch");

  // No substitution seam exists: runLiveMcpCanary's entire options surface
  // names endpoint addresses. A fetch, transport, or handler parameter would
  // be the seam a test could use to swap a local handler in for live claims.
  const options = canarySource.match(/runLiveMcpCanary\((\{[^)]*\})\s*=\s*\{\}\)/);
  assert.ok(options, "runLiveMcpCanary must expose an options object");
  assert.match(options[1], /mcpEndpoint/);
  assert.match(options[1], /healthEndpoint/);
  assert.doesNotMatch(
    options[1],
    /\b(fetch|transport|handler|requestInit|handleMcp)\b/,
    "options surface must not offer a transport substitution seam",
  );
  // And the live-claim call site invokes the canary with no arguments at all,
  // so the run uses the unmodified default transport.
  assert.match(
    thisFileSource,
    /const receipt = await runLiveMcpCanary\(\);/,
    "the live run must call runLiveMcpCanary with no arguments",
  );
});

// Local half of the discovery reads: the three tools the live branch calls
// must stay registered in the generated deployed inventory as unauthenticated
// public reads, and the availability membership the live branch checks is the
// capability contracts' own closed vocabulary, not a restated list.
test("A4: discovery reads target registered public read tools with a closed availability vocabulary (local half)", () => {
  const catalog = JSON.parse(readFileSync(resolve(ROOT, "site/data/mcp_tool_catalog.json"), "utf8"));
  const byName = new Map(catalog.tools.map((tool) => [tool.name, tool]));
  for (const tool of ["get_contract", "get_land_project", "retrieve_cited_passages"]) {
    const registered = byName.get(tool);
    assert.ok(registered, `${tool} must stay registered in the generated catalog`);
    assert.equal(registered.operation_class, "read", `${tool} must stay a read-only tool`);
    assert.equal(registered.authority_class, "public_read", `${tool} must stay an unauthenticated public read`);
  }
  assert.deepEqual([...CONTRACT_AVAILABILITY], ["available", "not_yet_public", "unavailable"]);
  assert.deepEqual([...LAND_PROJECT_AVAILABILITY], ["available", "not_yet_public", "unavailable"]);
});

// Local half of the notice-citation canary: keep the exact specimen and the
// deliberate miss fixture runnable without public DNS. The live branch below
// repeats these same assertions against tools/call and retains its receipt;
// this fixture closes the gap where a green offline sweep could otherwise
// leave the citation and null-absence checks entirely unexecuted.
test("A5: notice citation and missing-notice assertions run against fixtures (local half)", () => {
  const requestId = "20260824035";
  const available = {
    capability_reference: NOTICE_GET_CAPABILITY_REFERENCE,
    availability: "available",
    notice: {
      request_id: requestId,
      start_date: "2026-08-28T00:00:00.000",
    },
    source: "materialized",
    generated_at: "2026-08-28T11:00:00.000Z",
    stale: false,
    citation: buildNoticeCitation({
      request_id: requestId,
      start_date: "2026-08-28T00:00:00.000",
    }, requestId),
    error: null,
  };
  assert.deepEqual(available.citation, {
    schema: "cityscroll.notice_get.citation.v1",
    publisher: "NYC City Record",
    request_id: requestId,
    publication_date: "2026-08-28",
    cityscroll_url: "https://cityscroll.org/notices/20260824035/",
    official_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20260824035",
  });
  assert.deepEqual(validateNoticeGetOutput(available, { requestId }), available);

  const missing = {
    capability_reference: NOTICE_GET_CAPABILITY_REFERENCE,
    availability: "not_yet_public",
    notice: null,
    source: "public-source",
    generated_at: null,
    stale: null,
    citation: null,
    error: "not-found",
  };
  assert.deepEqual(validateNoticeGetOutput(missing, { requestId: "cs10-canary-missing" }), missing);
  assert.throws(
    () => validateNoticeGetOutput({ ...missing, citation: {} }, { requestId: "cs10-canary-missing" }),
    {
      name: "TypeError",
      message: "non-available notice.get output cannot carry a citation",
    },
    "the missing-notice fixture must reject a fabricated citation",
  );
});

// Local half of the payment reads: the comparison itself must refuse a wrong
// amount, a running year given as the lead, and an answer that never came.
test("A13: a payment lookup agrees with the published record or the check fails (local half)", () => {
  const catalog = JSON.parse(readFileSync(resolve(ROOT, "site/data/mcp_tool_catalog.json"), "utf8"));
  const registered = catalog.tools.find((tool) => tool.name === "get_vendor_payments");
  assert.equal(registered?.authority_class, "public_read");
  assert.ok(registered.input_schema.properties.company);

  const finished = { fiscal_year: 2026, complete: true, payments: 2, amount_usd: "9.00" };
  const running = { fiscal_year: 2027, complete: false, payments: 1, amount_usd: "4.00" };
  const record = { by_year: [{ ...running, by_agency: [] }, { ...finished, by_agency: [] }] };
  const answer = (year) => ({ availability: "available", measure: { id: "money_paid" }, payments: { lead_year: { ...year, agency_count: 1 } } });
  assert.equal(comparePaymentLookup("A", answer(finished), record).matches_record, true);
  assert.equal(comparePaymentLookup("A", answer({ ...finished, amount_usd: "9.01" }), record).matches_record, false);
  assert.equal(comparePaymentLookup("A", answer(running), record).matches_record, false);
  assert.equal(comparePaymentLookup("A", null, record).matches_record, false);
  assert.equal(comparePaymentLookup("A", null, null).matches_record, false);
});

if (process.env.CS10_SKIP_LIVE_CANARY || process.env.CITYSCROLL_LIVE_CHECK !== "mcp") {
  test("CS-10 live MCP canary skipped: offline test run", () => {});
} else {
  const { EVIDENCE_CLASSES, EXECUTION_ENVIRONMENTS } = await import("../capabilities/evidence_classification.mjs");
  const { runLiveMcpCanary } = await import("../tools/verify_live_remote_mcp_canary.mjs");

  // One live network round trip for every assertion below — the card's Implementation
  // section lists initialize, tools/list, ping, one bounded static read, one bounded
  // database-backed read, and one deliberately invalid call, all in one session.
  const receipt = await runLiveMcpCanary();

  test("A1: test traffic crosses public DNS and reaches the deployed Worker", () => {
    assert.equal(receipt.network_observation.transport, "public-internet");
    assert.equal(receipt.network_observation.dns_resolved, true);
    assert.equal(receipt.network_observation.response_status, 200);
    assert.equal(receipt.protocol.raw_ping.response_status, 200);
    // A plausible cf-ray header is itself evidence the response actually
    // transited Cloudflare's edge, not a local or fixture handler.
    assert.match(receipt.server_identity.cf_ray || "", /^[0-9a-f]{16}-[A-Z]{3}$/i);
  });

  test("A2: the receipt reports an unmodified transport", () => {
    assert.equal(receipt.client.fetch_overridden, false);
    assert.equal(receipt.network_observation.fetch_override, false);
    assert.equal(receipt.network_observation.transport_intercepted, false);
  });

  test("A3: initialize negotiates the production protocol successfully", () => {
    assert.equal(typeof receipt.protocol.negotiated_version, "string");
    assert.match(receipt.protocol.negotiated_version, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(receipt.protocol.sdk_ping.well_formed_result, true);
    assert.equal(receipt.protocol.raw_ping.well_formed_jsonrpc_result, true);
  });

  test("A4: tools/list matches the generated deployed inventory", () => {
    assert.equal(receipt.tool_inventory_drift.matches, true, JSON.stringify(receipt.tool_inventory_drift));
    assert.deepEqual(receipt.tool_inventory_drift.missing_from_live, []);
    assert.deepEqual(receipt.tool_inventory_drift.unexpected_on_live, []);
    assert.deepEqual(receipt.tool_inventory_drift.drifted_tools, []);
    assert.ok(receipt.tool_inventory_drift.generated_tool_count > 0);
    assert.equal(receipt.tool_inventory_drift.generated_tool_count, receipt.tool_inventory_drift.live_tool_count);
  });

  test("A5: read calls return valid structured capability envelopes", () => {
    assert.equal(receipt.reads.length, 4);
    for (const read of receipt.reads) {
      assert.equal(read.envelope_well_formed, true, `${read.tool} envelope was not well-formed`);
      assert.equal(read.is_error, false, `${read.tool} returned a tool error`);
    }
    const staticRead = receipt.reads.find((read) => read.role === "static_read");
    const databaseRead = receipt.reads.find((read) => read.role === "database_backed_read");
    assert.ok(staticRead, "static read is missing");
    assert.ok(databaseRead, "database-backed read is missing");
    assert.equal(staticRead.tool, "get_meeting");
    assert.equal(databaseRead.tool, "search_notices");
    assert.equal(databaseRead.store_access, "worker-d1.notice-search");
    const noticeCitationRead = receipt.reads.find((read) => read.role === "notice_citation_read");
    const missingNoticeRead = receipt.reads.find((read) => read.role === "missing_notice_read");
    assert.ok(noticeCitationRead, "notice citation read is missing");
    assert.ok(missingNoticeRead, "missing notice read is missing");
    assert.equal(noticeCitationRead.tool, "get_notice");
    assert.equal(noticeCitationRead.citation_matches_expected, true, JSON.stringify(noticeCitationRead));
    assert.equal(missingNoticeRead.tool, "get_notice");
    assert.equal(missingNoticeRead.no_citation_fabricated, true, JSON.stringify(missingNoticeRead));
  });

  test("A6: the receipt records an actual deployed Git commit", () => {
    assert.equal(receipt.deployment.commit_shape_valid, true);
    assert.equal(receipt.deployment.health_response_status, 200);
    // Never trust a self-reported commit on its own: it must resolve to a real
    // object in this checkout's own git history.
    assert.equal(receipt.deployment.commit_verified_in_git_history, true, `reported commit ${receipt.deployment.commit} is not a known object in this repository's history`);
    // The deploy workflow waits for the endpoint to serve the commit it just
    // deployed before this run starts, and names that commit here. A receipt
    // describing any other deployment is not evidence about this one.
    const expectedCommit = process.env.CS10_EXPECTED_COMMIT;
    if (expectedCommit) {
      assert.equal(
        String(receipt.deployment.commit).toLowerCase(),
        expectedCommit.toLowerCase(),
        `live endpoint reports commit ${receipt.deployment.commit}, not the deployed commit ${expectedCommit}`,
      );
    }
  });

  test("A7: a deliberately invalid tool call fails without server exception or data leakage", () => {
    assert.equal(receipt.invalid_call.is_error, true);
    assert.equal(receipt.invalid_call.response_looks_like_a_leak, false);
    // The failure travelled as an ordinary JSON-RPC result, not a transport-level crash.
    assert.equal(receipt.network_observation.response_status, 200);
  });

  test("A8: the deploy workflow runs this canary as a required, non-skippable post-deploy gate", () => {
    const workflow = readFileSync(resolve(ROOT, ".github/workflows/deploy-worker.yml"), "utf8");
    const smokeJobIndex = workflow.indexOf("\n  smoke:");
    assert.ok(smokeJobIndex >= 0, "deploy-worker.yml must define a post-deploy smoke job");
    const smokeJob = workflow.slice(smokeJobIndex);
    assert.match(smokeJob, /node --test test\/live_mcp_canary\.test\.mjs/, "the smoke job must run the CS-10 canary");
    assert.doesNotMatch(smokeJob, /CS10_SKIP_LIVE_CANARY/, "the smoke job must not skip the canary it exists to run");
    const canaryStepIndex = smokeJob.indexOf("test/live_mcp_canary.test.mjs");
    const stepText = smokeJob.slice(Math.max(0, canaryStepIndex - 400), canaryStepIndex + 40);
    assert.doesNotMatch(stepText, /continue-on-error:\s*true/, "the canary step must not be allowed to fail silently");
  });

  test("A9: local protocol tests remain fast and independent of the network", () => {
    const ciWorkflow = readFileSync(resolve(ROOT, ".github/workflows/ci.yml"), "utf8");
    const stepIndex = ciWorkflow.indexOf("name: Site unit tests");
    assert.ok(stepIndex >= 0, "expected a 'Site unit tests' step in ci.yml");
    const nextStepIndex = ciWorkflow.indexOf("- name:", stepIndex);
    const stepBlock = ciWorkflow.slice(stepIndex, nextStepIndex > -1 ? nextStepIndex : undefined);
    assert.match(
      stepBlock,
      /(?:run: node --test test\/\*\.test\.mjs|test\/\*\.test\.mjs[\s\S]*node --test\b[^\n]*"\$\{shard_files\[@\]\}")/,
      "expected the existing fast test/*.test.mjs sweep in ci.yml",
    );
    assert.match(stepBlock, /CS10_SKIP_LIVE_CANARY:\s*"true"/, "the fast sweep must tell the live canary to no-op");

    // CS-06's local interop test names the same production URL, but only as a
    // placeholder for its overridden, in-process transport — confirm it still
    // dispatches to handleMcp() in-process rather than the network.
    const localInteropSource = readFileSync(resolve(ROOT, "worker/test/mcp_streamable_http_interop.test.mjs"), "utf8");
    assert.equal(scanSourceForHandleMcpImport(localInteropSource).imports, true, "the local protocol interop test must stay fixture-only, dispatching to handleMcp() in-process");
  });

  test("A10: the receipt is classified external_live_endpoint, not cloudflare_os_deployed", () => {
    assert.equal(receipt.evidence_class, "external_live_endpoint");
    assert.notEqual(receipt.evidence_class, "cloudflare_os_deployed");
    assert.ok(EVIDENCE_CLASSES.includes(receipt.evidence_class));
    assert.ok(EXECUTION_ENVIRONMENTS.includes(receipt.execution_environment));
  });

  test("A11: discovery reads exercise unauthenticated contract, land, and cited tools with cited links", () => {
    assert.equal(receipt.discovery_reads.length, 3);
    const contract = receipt.discovery_reads.find((read) => read.role === "contract_read");
    const land = receipt.discovery_reads.find((read) => read.role === "land_read");
    const cited = receipt.discovery_reads.find((read) => read.role === "cited_read");
    assert.ok(contract);
    assert.ok(land);
    assert.ok(cited);
    assert.equal(contract.tool, "get_contract");
    assert.equal(land.tool, "get_land_project");
    assert.equal(cited.tool, "retrieve_cited_passages");
    assert.equal(contract.envelope_well_formed, true, JSON.stringify(contract));
    assert.equal(land.envelope_well_formed, true, JSON.stringify(land));
    assert.equal(cited.envelope_well_formed, true, JSON.stringify(cited));
    assert.equal(contract.is_error, false);
    assert.equal(land.is_error, false);
    assert.equal(cited.is_error, false);
    assert.ok(CONTRACT_AVAILABILITY.includes(contract.availability));
    assert.ok(LAND_PROJECT_AVAILABILITY.includes(land.availability));
    assert.ok(Array.isArray(cited.cited_links));
    for (const link of cited.cited_links) {
      assert.match(link, /^https?:\/\//i);
    }
  });

  test("A13: the payment lookup answers three companies with the figures on the public record", async (t) => {
    const reads = await readLivePaymentLookups();
    assert.equal(reads.length, 3);
    for (const read of reads) {
      t.diagnostic(`${read.company}: ${JSON.stringify(read.answered)}`);
      assert.equal(read.measure, "money_paid");
      assert.equal(read.answered?.complete, true);
      assert.equal(read.matches_record, true, JSON.stringify(read));
    }
  });

  test("A12: the live run recorded no transport failure", () => {
    assert.equal(receipt.network_observation.transport_failure, null);
  });

  test("negative rule: the canary never exercises watch creation or preview", () => {
    for (const source of [canarySource, thisFileSource]) {
      assert.doesNotMatch(source, /callTool\(\{\s*name:\s*["'](?:create_watch|preview_watch)["']/s);
    }
    for (const read of [...receipt.reads, ...receipt.discovery_reads]) {
      assert.notEqual(read.tool, "create_watch");
      assert.notEqual(read.tool, "preview_watch");
    }
    assert.equal(receipt.status, "pass");
  });
}
