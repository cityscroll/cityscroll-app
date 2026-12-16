import assert from "node:assert/strict";
import test from "node:test";

import {
  FIRST_CLASS_REFRESH_ISSUE_MARKER,
  evaluateFirstClassRefreshHealth,
  loadManagedFirstClassRefreshIssues,
  reconcileFirstClassRefreshIssue,
  renderFirstClassRefreshIssue,
} from "../tools/first_class_refresh_health.mjs";

const asOf = "2026-09-22T12:00:00.000Z";
const run = (id, conclusion, createdAt) => ({
  id,
  run_number: id,
  event: "schedule",
  status: "completed",
  conclusion,
  created_at: createdAt,
  updated_at: createdAt,
  html_url: `https://github.example/actions/runs/${id}`,
});

test("one recent scheduled failure stays below the alert threshold", () => {
  const result = evaluateFirstClassRefreshHealth([
    run(2, "failure", "2026-09-22T06:40:00.000Z"),
    run(1, "success", "2026-09-21T06:40:00.000Z"),
  ], { asOf });
  assert.equal(result.healthy, true);
  assert.equal(result.consecutive_failures, 1);
});

test("a second consecutive scheduled failure alerts", () => {
  const result = evaluateFirstClassRefreshHealth([
    run(3, "failure", "2026-09-22T06:40:00.000Z"),
    run(2, "failure", "2026-09-21T06:40:00.000Z"),
    run(1, "success", "2026-09-20T06:40:00.000Z"),
  ], { asOf });
  assert.equal(result.healthy, false);
  assert.equal(result.consecutive_failures, 2);
  assert.match(result.reasons.join(" "), /2 consecutive/);
});

test("36 hours without a scheduled success alerts independently of the streak", () => {
  const result = evaluateFirstClassRefreshHealth([
    run(2, "failure", "2026-09-22T06:40:00.000Z"),
    run(1, "success", "2026-09-20T23:00:00.000Z"),
  ], { asOf });
  assert.equal(result.healthy, false);
  assert.match(result.reasons.join(" "), /no successful scheduled run for 37 hours/);
});

test("issue reconciliation creates once, deduplicates, and closes on recovery", async () => {
  const failing = evaluateFirstClassRefreshHealth([
    run(3, "failure", "2026-09-22T06:40:00.000Z"),
    run(2, "failure", "2026-09-21T06:40:00.000Z"),
    run(1, "success", "2026-09-20T06:40:00.000Z"),
  ], { asOf });
  const calls = [];
  const request = async (method, path, body) => {
    calls.push({ method, path, body });
    return { number: 42, ...body };
  };
  const failures = failing.recent_failures.map((failedRun) => ({ run: failedRun, failingStep: "Refresh: Run acquisition" }));
  const created = await reconcileFirstClassRefreshIssue({ evaluation: failing, failures, request });
  assert.equal(created.action, "created");
  assert.equal(calls.length, 1);
  const openIssue = { number: 42, title: calls[0].body.title, body: calls[0].body.body };
  const duplicate = await reconcileFirstClassRefreshIssue({ evaluation: failing, failures, openIssue, request });
  assert.equal(duplicate.action, "unchanged");
  assert.equal(calls.length, 1);

  const recovered = evaluateFirstClassRefreshHealth([
    run(4, "success", "2026-09-22T11:00:00.000Z"),
    ...failing.recent_failures,
  ], { asOf });
  const closed = await reconcileFirstClassRefreshIssue({ evaluation: recovered, openIssue, request });
  assert.equal(closed.action, "closed");
  assert.equal(calls.at(-1).body.state, "closed");
  assert.match(calls.at(-1).body.body, new RegExp(FIRST_CLASS_REFRESH_ISSUE_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("issue discovery paginates past pull requests and unrelated issues", async () => {
  const markerIssue = { number: 42, body: FIRST_CLASS_REFRESH_ISSUE_MARKER };
  const pages = [
    Array.from({ length: 100 }, (_, index) => ({ number: 1000 + index, body: "unrelated" })),
    [{ number: 43, pull_request: {}, body: FIRST_CLASS_REFRESH_ISSUE_MARKER }, markerIssue],
  ];
  const paths = [];
  const issues = await loadManagedFirstClassRefreshIssues(async (_method, path) => {
    paths.push(path);
    return pages[paths.length - 1];
  });

  assert.deepEqual(paths, [
    "/issues?state=open&per_page=100&page=1",
    "/issues?state=open&per_page=100&page=2",
  ]);
  assert.deepEqual(issues, [markerIssue]);
});

test("unhealthy reconciliation keeps the newest issue and closes stale duplicates", async () => {
  const evaluation = evaluateFirstClassRefreshHealth([
    run(3, "failure", "2026-09-22T06:40:00.000Z"),
    run(2, "failure", "2026-09-21T06:40:00.000Z"),
    run(1, "success", "2026-09-20T06:40:00.000Z"),
  ], { asOf });
  const body = renderFirstClassRefreshIssue(evaluation);
  const calls = [];
  const result = await reconcileFirstClassRefreshIssue({
    evaluation,
    openIssues: [
      { number: 41, title: "Older", body: FIRST_CLASS_REFRESH_ISSUE_MARKER },
      { number: 42, title: "First-class dataset refresh needs attention", body },
    ],
    request: async (method, path, requestBody) => {
      calls.push({ method, path, body: requestBody });
      return requestBody;
    },
  });

  assert.equal(result.action, "deduplicated");
  assert.equal(result.issue_number, 42);
  assert.deepEqual(result.duplicate_issue_numbers, [41]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/issues/41");
  assert.equal(calls[0].body.state, "closed");
  assert.match(calls[0].body.body, /Superseded by #42/);
});

test("recovery closes every managed issue left by an earlier duplicate", async () => {
  const evaluation = evaluateFirstClassRefreshHealth([
    run(4, "success", "2026-09-22T11:00:00.000Z"),
  ], { asOf });
  const calls = [];
  const result = await reconcileFirstClassRefreshIssue({
    evaluation,
    openIssues: [
      { number: 41, body: FIRST_CLASS_REFRESH_ISSUE_MARKER },
      { number: 42, body: FIRST_CLASS_REFRESH_ISSUE_MARKER },
    ],
    request: async (method, path, body) => {
      calls.push({ method, path, body });
      return body;
    },
  });

  assert.equal(result.action, "closed");
  assert.equal(result.issue_number, 42);
  assert.deepEqual(result.closed_issue_numbers, [41, 42]);
  assert.deepEqual(calls.map((call) => call.path), ["/issues/41", "/issues/42"]);
  assert.ok(calls.every((call) => call.body.state === "closed"));
});

const outage = [
  run(3, "failure", "2026-09-22T06:40:00.000Z"),
  run(2, "failure", "2026-09-21T06:40:00.000Z"),
];
const repair = {
  ...run(4, "success", "2026-09-22T10:00:00.000Z"),
  event: "workflow_dispatch", head_branch: "main", display_title: "First-class dataset refresh (all)",
};

test("a newer all-tier repair closes the managed alert and identifies its evidence", async () => {
  const evaluation = evaluateFirstClassRefreshHealth([...outage, repair], { asOf });
  assert.equal(evaluation.healthy, true);
  assert.equal(evaluation.last_success.id, 4);
  assert.equal(evaluation.consecutive_failures, 0);
  const calls = [];
  await reconcileFirstClassRefreshIssue({
    evaluation, openIssue: { number: 42, body: FIRST_CLASS_REFRESH_ISSUE_MARKER },
    request: async (method, path, body) => calls.push({ method, path, body }),
  });
  assert.equal(calls[0].body.state, "closed");
  assert.match(calls[0].body.body, /manual/);
  assert.ok(calls[0].body.body.includes(repair.html_url));
});

test("incomplete, narrow, stale, off-main and superseded dispatches cannot recover a scheduled outage", () => {
  for (const patch of [
    { status: "in_progress" }, { conclusion: "failure" }, { head_branch: "topic" },
    { display_title: "First-class dataset refresh (tier1)" },
    { display_title: "First-class dataset refresh (tier2)" },
    { display_title: "First-class dataset refresh" },
    { created_at: outage[0].created_at },
    { created_at: "2026-09-22T06:00:00Z" },
    { updated_at: "2026-09-23T06:00:00Z" },
  ]) {
    const health = evaluateFirstClassRefreshHealth([...outage, { ...repair, ...patch }], { asOf });
    assert.equal(health.healthy, false, JSON.stringify(patch));
  }
  assert.equal(evaluateFirstClassRefreshHealth([...outage, repair], {
    asOf: "2026-09-23T22:00:00Z",
  }).healthy, false);
});

test("the watchdog verifies scope for a repair dispatched before tiered run titles", async () => {
  const { checkFirstClassRefreshHealth } = await import("../tools/first_class_refresh_health.mjs");
  for (const [tier, suffix] of [["all", ""], ["all", " --isolate-publication"], ["tier2", " --isolate-publication"], ["tier2", ""], [null, ""]]) {
    const changes = [];
    const fetchImpl = async (url, { method, body }) => {
      const { pathname, searchParams } = new URL(url);
      if (method === "PATCH") {
        changes.push(JSON.parse(body));
        return Response.json({});
      }
      if (pathname.endsWith("/runs")) {
        if (searchParams.get("event") === "schedule") return Response.json({ workflow_runs: outage });
        assert.equal(searchParams.get("branch"), "main");
        assert.equal(searchParams.get("event"), "workflow_dispatch");
        return Response.json({ workflow_runs: [{ ...repair, display_title: "First-class dataset refresh" }] });
      }
      if (pathname.endsWith("/jobs")) return Response.json({ jobs: [
        { id: 78, name: "Refresh due first-class datasets", conclusion: "success" },
      ] });
      if (pathname.endsWith("/jobs/78/logs")) return tier === null ? new Response("", { status: 410 })
        : new Response([
          '2026-09-22T10:00:00Z ##[group]Run set -o pipefail',
          `2026-09-22T10:00:00Z \x1b[36;1mtier="${tier}"\x1b[0m`,
          '2026-09-22T10:00:00Z node tools/first_class_refresh.mjs "$mode" --rail hosted --tier "$tier"' + suffix,
          '2026-09-22T10:00:00Z ##[endgroup]',
        ].join("\n"));
      assert.ok(pathname.endsWith("/issues"));
      return Response.json([{ number: 42, body: FIRST_CLASS_REFRESH_ISSUE_MARKER }]);
    };
    const outcome = await checkFirstClassRefreshHealth({ repository: "owner/repo", token: "test", fetchImpl, asOf });
    assert.equal(outcome.action, tier === "all" ? "closed" : "updated");
    assert.equal(changes.some(change => change.state === "closed"), tier === "all");
  }
});

test("a newer narrow legacy dispatch does not hide an older all-tier repair", async () => {
  const { checkFirstClassRefreshHealth } = await import("../tools/first_class_refresh_health.mjs");
  const legacyDispatches = [
    { ...repair, id: 5, run_number: 5, created_at: "2026-09-22T11:00:00.000Z", updated_at: "2026-09-22T11:00:00.000Z", display_title: "First-class dataset refresh" },
    { ...repair, display_title: "First-class dataset refresh" },
  ];
  const checkedRuns = [];
  const changes = [];
  const fetchImpl = async (url, { method, body }) => {
    const { pathname, searchParams } = new URL(url);
    if (method === "PATCH") {
      changes.push(JSON.parse(body));
      return Response.json({});
    }
    if (pathname.endsWith("/runs")) {
      if (searchParams.get("event") === "schedule") return Response.json({ workflow_runs: outage });
      return Response.json({ workflow_runs: legacyDispatches });
    }
    const runMatch = pathname.match(/\/actions\/runs\/(\d+)\/jobs$/);
    if (runMatch) {
      const runId = Number(runMatch[1]);
      checkedRuns.push(runId);
      return Response.json({ jobs: [
        { id: 70 + runId, name: "Refresh due first-class datasets", conclusion: "success" },
      ] });
    }
    const jobMatch = pathname.match(/\/actions\/jobs\/(\d+)\/logs$/);
    if (jobMatch) {
      const tier = Number(jobMatch[1]) === 75 ? "tier2" : "all";
      return new Response([
        "2026-09-22T10:00:00Z ##[group]Run set -o pipefail",
        `2026-09-22T10:00:00Z tier="${tier}"`,
        "2026-09-22T10:00:00Z node tools/first_class_refresh.mjs \"$mode\" --rail hosted --tier \"$tier\"",
        "2026-09-22T10:00:00Z ##[endgroup]",
      ].join("\n"));
    }
    assert.ok(pathname.endsWith("/issues"));
    return Response.json([{ number: 42, body: FIRST_CLASS_REFRESH_ISSUE_MARKER }]);
  };

  const outcome = await checkFirstClassRefreshHealth({ repository: "owner/repo", token: "test", fetchImpl, asOf });

  assert.equal(outcome.action, "closed");
  assert.deepEqual(checkedRuns, [5, 4]);
  assert.equal(changes.some((change) => change.state === "closed"), true);
});

test("an acquisition failure names its owners and separates blocked work from expected skips", async () => {
  const { refreshDiagnostics } = await import("../tools/first_class_refresh_health.mjs");
  const receipt = { schema: "cityscroll.first_class_refresh_receipt.v1", commands: [
    { kind: "acquisition", command: ["node", "tools/payments.mjs", "--secret=private"], status: "failed",
      source_contract_ids: ["checkbook-spending"], artifact_paths: ["site/data/analytics_payments.json"], exit_code: 1 },
    { kind: "owning-builder", command: ["node", "tools/build_primary_documents.mjs"], status: "failed",
      source_contract_ids: ["city-record"], artifact_paths: ["site/data/shared_meeting_read_model.json"], exit_code: 1 },
    { kind: "dependent-materializer", command: ["node", "tools/build_timing.mjs"], status: "skipped", blocked_by: "owning refresh" },
    { kind: "acquisition", command: ["node", "tools/warehouse.mjs"], status: "skipped", delivery_owner: "warehouse" },
    { kind: "acquisition", command: ["node", "tools/geography.mjs"], status: "skipped", retained_generation: true },
  ] };
  const annotations = [];
  const report = refreshDiagnostics({ ...receipt, status: "failed" }, null, null, line => annotations.push(line));
  assert.equal(annotations.length, 2);
  assert.match(annotations[0], /^::error file=tools\/payments.mjs,title=acquisition failed::analytics_payments.json/);
  assert.doesNotMatch(annotations.join(""), /private|warehouse|geography|build_timing/);
  assert.match(report, /2 direct failures/);
  assert.match(report, /checkbook-spending/);
  assert.match(report, /analytics_payments/);
  assert.match(report, /shared_meeting_read_model/);
  assert.match(report, /build_timing/);
  assert.doesNotMatch(report, /private|warehouse|geography/);
});

test("a non-required direct failure emits a warning annotation", async () => {
  const { refreshDiagnostics } = await import("../tools/first_class_refresh_health.mjs");
  const annotations = [];
  refreshDiagnostics({
    schema: "cityscroll.first_class_refresh_receipt.v1",
    status: "partial",
    commands: [{
      kind: "dependent-materializer",
      command: ["node", "tools/build_optional.mjs", "--private"],
      status: "failed",
      source_contract_ids: ["optional-source"],
      artifact_paths: ["site/data/optional.json"],
    }],
  }, null, null, line => annotations.push(line));
  assert.deepEqual(annotations, [
    "::warning file=tools/build_optional.mjs,title=dependent-materializer failed::optional.json",
  ]);
});

test("a failed manual attempt supplies diagnostics without changing the scheduled streak", async () => {
  const { checkFirstClassRefreshHealth } = await import("../tools/first_class_refresh_health.mjs");
  const { zipJsonFiles } = await import("../tools/lib/zip_json.mjs");
  const zip = zipJsonFiles([{ name: ".artifacts/first-class-refresh-receipt.json", json: {
    schema: "cityscroll.first_class_refresh_receipt.v1", commands: [{
      kind: "acquisition", command: ["node", "tools/exams.mjs"], status: "failed", exit_code: 1,
      source_contract_ids: ["annual-examination-schedule"], artifact_paths: ["site/data/staffing_exams.json"],
    }],
  } }]);
  for (const missing of [false, true]) {
    const changes = [];
    const fetchImpl = async (url, { method, body }) => {
      const { pathname, searchParams } = new URL(url);
      if (method === "PATCH") {
        changes.push(JSON.parse(body));
        return Response.json({});
      }
      if (pathname.endsWith("/runs")) {
        return Response.json({ workflow_runs: searchParams.get("event") === "schedule" ? outage
          : [{ ...repair, conclusion: "failure" }] });
      }
      if (pathname.endsWith("/jobs")) return Response.json({ jobs: [{ name: "Refresh", conclusion: "failure" }] });
      if (pathname.endsWith("/runs/4/artifacts")) return Response.json({ artifacts: [
        { id: 99, name: "first-class-refresh-receipts-4" },
      ] });
      if (pathname.endsWith("/artifacts/99/zip")) return missing ? new Response("", { status: 404 }) : new Response(zip);
      assert.ok(pathname.endsWith("/issues"));
      return Response.json([{ number: 42, body: FIRST_CLASS_REFRESH_ISSUE_MARKER }]);
    };
    const result = await checkFirstClassRefreshHealth({ repository: "owner/repo", token: "test", fetchImpl, asOf });
    assert.equal(result.action, "updated");
    assert.equal(changes.length, 1);
    assert.match(changes[0].body, /2 consecutive scheduled runs failed/);
    assert.ok(changes[0].body.includes(repair.html_url));
    assert.match(changes[0].body, missing ? /receipt unavailable/i : /staffing_exams/);
  }
});

test("only a matching successful output proves recovery, even when a different tool fails", async () => {
  const { refreshDiagnostics } = await import("../tools/first_class_refresh_health.mjs");
  const failed = (path) => ({ kind: "acquisition", status: "failed", artifact_paths: [path], command: ["node", "tools/build.mjs"] });
  const previous = { schema: "cityscroll.first_class_refresh_receipt.v1", commands: [failed("a.json"), failed("b.json"), failed("c.json")] };
  const current = { ...previous, commands: [
    { ...failed("a.json"), status: "succeeded" },
    { ...failed("b.json"), status: "skipped" },
    failed("d.json"),
  ], required_failure_paths: ["d.json"] };
  const report = refreshDiagnostics(current, null, previous);
  assert.match(report, /Required outputs affected.*d.json/);
  assert.match(report, /Succeeded on retry.*a.json/);
  assert.doesNotMatch(report, /b\.json|c\.json/);
});

test("rebuild diagnostics include verification failures even when every writer succeeded", async () => {
  const { refreshDiagnostics } = await import("../tools/first_class_refresh_health.mjs");
  const report = refreshDiagnostics({ schema: "cityscroll.first_class_refresh_receipt.v1", commands: [] }, {
    schema: "cityscroll.first_class_rebuild_receipt.v1",
    steps: [{ id: "writer", status: "succeeded" }],
    verification: { families: [
      { family: "site-node", status: "failed", reason: "private path" },
      { family: "worker", status: "succeeded" },
    ] },
  });
  assert.match(report, /site-node.*verification/);
  assert.doesNotMatch(report, /worker|private path/);
});
