import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { isForbiddenTelemetryKey, sanitizeTelemetryRow } from "../tools/sync_wcw_search_telemetry.mjs";

const TOOL_PATH = fileURLToPath(new URL("../tools/sync_wcw_search_telemetry.mjs", import.meta.url));
const ADMIN_KEY = "test-admin-key-do-not-print-9f3a";
const FULL_LABEL = "maria.ortiz@bodega-supply.test";
const OTHER_LABEL = "owner@other-bodega.test";
const VISITOR_COOKIE_VALUE = "v1_cookievalue0123456789abcdefghijklmnopqrstuvwxyzAB";

function runCli(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [TOOL_PATH, ...args], {
      env: { PATH: process.env.PATH || "", HOME: env.HOME || "", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
}

function makeRow(id, at, overrides = {}) {
  return {
    schema: "cityscroll.search_activity.export_line.v1",
    execution_id: id,
    received_at: at,
    occurred_at: at,
    traffic_class: "production",
    surface: "wincitywork_live",
    visitor_id: VISITOR_COOKIE_VALUE,
    subscriber_id: "sub_test_1",
    account_label: FULL_LABEL,
    search_session_id: "sess_a",
    seq_index: 0,
    query_raw: "bodega cat",
    query_normalized: "bodega cat",
    active_filters_json: "{}",
    outcome: "matched",
    total_count: 3,
    interaction_count: 0,
    interactions: [],
    ...overrides,
  };
}

const ROWS = [
  makeRow("exec_a0", "2026-12-01T15:00:00.000Z", {
    interaction_count: 1,
    interactions: [{
      event_id: "evt_a0_click",
      execution_id: "exec_a0",
      search_session_id: "sess_a",
      occurred_at: "2026-12-01T15:00:10.000Z",
      traffic_class: "production",
      action: "click_notice",
      notice_id: "n-1",
      rank_position: 1,
      dwell_ms: 2500,
    }],
  }),
  makeRow("exec_a1", "2026-12-01T15:01:00.000Z", { seq_index: 1, query_raw: "bodega cat pest" }),
  makeRow("exec_tie_a", "2026-12-01T15:02:00.000Z", { search_session_id: "sess_b" }),
  makeRow("exec_tie_b", "2026-12-01T15:02:00.000Z", { search_session_id: "sess_b" }),
  makeRow("exec_z0", "2026-12-01T15:03:00.000Z", { account_label: OTHER_LABEL, query_raw: "window washing" }),
];

function sendJsonl(res, rows, { hasMore = false, nextSince, nextAfterId } = {}) {
  const headers = {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "X-Search-Activity-Count": String(rows.length),
    "X-Search-Activity-Has-More": hasMore ? "true" : "false",
  };
  if (nextSince !== undefined) headers["X-Search-Activity-Next-Since"] = nextSince;
  if (nextAfterId !== undefined) headers["X-Search-Activity-Next-After-Id"] = nextAfterId;
  res.writeHead(200, headers);
  res.end(rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
}

async function startMockServer(handler) {
  const requests = [];
  const server = createServer((req, res) => {
    const requestUrl = new URL(req.url, "http://127.0.0.1");
    requests.push({
      url: req.url,
      pathname: requestUrl.pathname,
      params: requestUrl.searchParams,
      headers: req.headers,
    });
    handler(req, res, { requestUrl, requests });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function paginatedExportHandler(rows) {
  return (req, res, { requestUrl }) => {
    if (req.headers.authorization !== `Bearer ${ADMIN_KEY}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end('{"error":"unauthorized"}');
      return;
    }
    if (requestUrl.pathname !== "/admin/search-activity/export.jsonl") {
      res.writeHead(404);
      res.end();
      return;
    }
    const traffic = requestUrl.searchParams.get("traffic_class");
    const surface = requestUrl.searchParams.get("surface");
    if (traffic !== "production" || surface !== "wincitywork_live") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end('{"error":"unsupported-filter"}');
      return;
    }
    const limit = Number(requestUrl.searchParams.get("limit") || "500");
    const since = requestUrl.searchParams.get("since");
    const afterId = requestUrl.searchParams.get("after_id");
    let filtered = rows;
    if (since && afterId) {
      filtered = rows.filter((row) => row.received_at > since
        || (row.received_at === since && row.execution_id > afterId));
    } else if (since) {
      filtered = rows.filter((row) => row.received_at >= since);
    }
    const page = filtered.slice(0, limit);
    const hasMore = filtered.length > limit;
    const last = page.at(-1);
    sendJsonl(res, page, hasMore
      ? { hasMore: true, nextSince: last.received_at, nextAfterId: last.execution_id }
      : { hasMore: false, nextSince: last?.received_at, nextAfterId: last?.execution_id });
  };
}

function collectKeys(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, out);
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      collectKeys(item, out);
    }
  }
  return out;
}

test("fails closed when ADMIN_KEY or the named key variable is missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wcw-sync-"));
  try {
    const out = join(dir, "out.jsonl");
    const state = join(dir, "state.json");
    const missing = await runCli(["--out", out, "--state", state, "--base-url", "http://127.0.0.1:9"], { HOME: dir });
    assert.notEqual(missing.status, 0);
    assert.equal(missing.stdout, "");
    assert.match(missing.stderr, /ADMIN_KEY is not set/);
    assert.equal(existsSync(out), false);
    assert.equal(existsSync(state), false);

    const custom = await runCli(["--key-env", "WCW_SYNC_KEY", "--out", out, "--state", state], { HOME: dir });
    assert.notEqual(custom.status, 0);
    assert.equal(custom.stdout, "");
    assert.match(custom.stderr, /WCW_SYNC_KEY is not set/);
    assert.equal(existsSync(out), false);
    assert.equal(existsSync(state), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cursor pagination walks every row once and re-runs dedupe idempotently", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wcw-sync-"));
  const out = join(dir, "wcw-search-executions.jsonl");
  const state = join(dir, "wcw-search-executions.state.json");
  const server = await startMockServer(paginatedExportHandler(ROWS));
  try {
    const first = await runCli([
      "--out", out, "--state", state, "--base-url", server.baseUrl,
      "--limit", "2", "--retry-delay-ms", "1",
    ], { HOME: dir, ADMIN_KEY });
    assert.equal(first.status, 0, first.stderr);
    const summary = JSON.parse(first.stdout.trim());
    assert.deepEqual(summary, {
      fetched: 5,
      appended: 5,
      skipped_dupes: 0,
      watermark: {
        last_received_at: ROWS.at(-1).received_at,
        last_execution_id: ROWS.at(-1).execution_id,
      },
    });

    const lines = readFileSync(out, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(lines.map((row) => row.execution_id), ROWS.map((row) => row.execution_id));
    const savedState = JSON.parse(readFileSync(state, "utf8"));
    assert.equal(savedState.last_received_at, ROWS.at(-1).received_at);
    assert.equal(savedState.last_execution_id, ROWS.at(-1).execution_id);

    assert.equal(server.requests.length, 3);
    for (const request of server.requests) {
      assert.equal(request.pathname, "/admin/search-activity/export.jsonl");
      assert.equal(request.params.get("traffic_class"), "production");
      assert.equal(request.params.get("surface"), "wincitywork_live");
      assert.equal(request.headers.authorization, `Bearer ${ADMIN_KEY}`);
      assert.ok(!request.url.includes(ADMIN_KEY), "the admin key never rides the URL");
    }
    assert.equal(server.requests[0].params.get("since"), null);
    assert.equal(server.requests[0].params.get("after_id"), null);
    assert.equal(server.requests[1].params.get("since"), ROWS[1].received_at);
    assert.equal(server.requests[1].params.get("after_id"), ROWS[1].execution_id);
    assert.equal(server.requests[2].params.get("since"), ROWS[3].received_at);
    assert.equal(server.requests[2].params.get("after_id"), ROWS[3].execution_id);
  } finally {
    await server.close();
  }

  const replayRows = [...ROWS, makeRow("exec_z1", "2026-12-01T15:04:00.000Z")];
  const replayServer = await startMockServer((req, res, { requestUrl }) => {
    if (req.headers.authorization !== `Bearer ${ADMIN_KEY}`) {
      res.writeHead(401);
      res.end();
      return;
    }
    assert.equal(requestUrl.searchParams.get("since"), ROWS.at(-1).received_at);
    assert.equal(requestUrl.searchParams.get("after_id"), ROWS.at(-1).execution_id);
    sendJsonl(res, replayRows, {
      hasMore: false,
      nextSince: replayRows.at(-1).received_at,
      nextAfterId: replayRows.at(-1).execution_id,
    });
  });
  try {
    const second = await runCli([
      "--out", out, "--state", state, "--base-url", replayServer.baseUrl,
      "--limit", "2", "--retry-delay-ms", "1",
    ], { HOME: dir, ADMIN_KEY });
    assert.equal(second.status, 0, second.stderr);
    const summary = JSON.parse(second.stdout.trim());
    assert.equal(summary.fetched, 6);
    assert.equal(summary.appended, 1);
    assert.equal(summary.skipped_dupes, 5);
    assert.deepEqual(summary.watermark, {
      last_received_at: replayRows.at(-1).received_at,
      last_execution_id: "exec_z1",
    });
    const lines = readFileSync(out, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(lines.map((row) => row.execution_id), replayRows.map((row) => row.execution_id));
    assert.equal(new Set(lines.map((row) => row.execution_id)).size, lines.length);
    assert.equal(replayServer.requests.length, 1);
  } finally {
    await replayServer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("output and state are mode 0600 and no IP, cookie or visitor fields persist", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wcw-sync-"));
  const out = join(dir, "wcw-search-executions.jsonl");
  const state = join(dir, "wcw-search-executions.state.json");
  mkdirSync(dir, { recursive: true });
  writeFileSync(out, "", { mode: 0o644 });
  writeFileSync(state, `${JSON.stringify({ last_received_at: null, last_execution_id: null })}\n`, { mode: 0o644 });
  chmodSync(out, 0o644);
  chmodSync(state, 0o644);

  const dirtyRow = makeRow("exec_dirty", "2026-12-01T15:00:00.000Z", {
    ip: "198.51.100.77",
    client_ip: "198.51.100.77",
    remoteIp: "198.51.100.77",
    ip_address: "198.51.100.77",
    cookie: "cs_session=secret-session-value",
    set_cookie: "cs_visitor=raw-cookie-value",
    cs_visitor_cookie: "raw-cookie-value",
    interaction_count: 1,
    interactions: [{
      event_id: "evt_dirty",
      execution_id: "exec_dirty",
      search_session_id: "sess_a",
      occurred_at: "2026-12-01T15:00:20.000Z",
      traffic_class: "production",
      action: "pogo_back",
      ip: "198.51.100.77",
      cookie: "cs_visitor=raw-cookie-value",
    }],
  });
  const server = await startMockServer((req, res) => {
    sendJsonl(res, [dirtyRow], { hasMore: false });
  });
  try {
    const result = await runCli([
      "--out", out, "--state", state, "--base-url", server.baseUrl, "--retry-delay-ms", "1",
    ], { HOME: dir, ADMIN_KEY });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(statSync(out).mode & 0o777, 0o600);
    assert.equal(statSync(state).mode & 0o777, 0o600);

    const raw = readFileSync(out, "utf8");
    for (const forbidden of ["198.51.100.77", "secret-session-value", "raw-cookie-value", VISITOR_COOKIE_VALUE]) {
      assert.ok(!raw.includes(forbidden), `mirror does not persist ${forbidden}`);
    }
    const lines = raw.trimEnd().split("\n");
    assert.equal(lines.length, 1);
    const saved = JSON.parse(lines[0]);
    assert.equal(saved.account_label, FULL_LABEL);
    assert.equal(saved.subscriber_id, "sub_test_1");
    assert.equal(saved.search_session_id, "sess_a");
    assert.equal(saved.seq_index, 0);
    assert.equal(saved.interactions.length, 1);
    assert.equal(saved.interactions[0].action, "pogo_back");
    assert.equal("visitor_id" in saved, false);
    const keys = collectKeys(saved);
    for (const key of keys) {
      assert.equal(isForbiddenTelemetryKey(key), false, `forbidden key ${key} is not persisted`);
    }
    assert.ok(!keys.some((key) => ["ip", "cookie", "cookies", "set_cookie", "visitor_id", "cs_visitor_cookie"].includes(key)));
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prints only aggregate counts and never the admin key or account labels", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wcw-sync-"));
  const out = join(dir, "wcw-search-executions.jsonl");
  const state = join(dir, "wcw-search-executions.state.json");
  const rows = [
    makeRow("exec_a0", "2026-12-01T15:00:00.000Z"),
    makeRow("exec_z0", "2026-12-01T15:03:00.000Z", { account_label: OTHER_LABEL }),
  ];
  const server = await startMockServer((req, res) => {
    sendJsonl(res, rows, { hasMore: false });
  });
  try {
    const result = await runCli([
      "--out", out, "--state", state, "--base-url", server.baseUrl, "--retry-delay-ms", "1",
    ], { HOME: dir, ADMIN_KEY });
    assert.equal(result.status, 0, result.stderr);
    const combined = `${result.stdout}\n${result.stderr}`;
    for (const secret of [ADMIN_KEY, FULL_LABEL, OTHER_LABEL]) {
      assert.ok(!combined.includes(secret), `stdout/stderr never prints ${secret}`);
    }
    const summary = JSON.parse(result.stdout.trim());
    assert.deepEqual(Object.keys(summary).sort(), ["appended", "fetched", "skipped_dupes", "watermark"]);
    assert.deepEqual(Object.keys(summary.watermark).sort(), ["last_execution_id", "last_received_at"]);
    assert.equal(result.stdout.trim().split("\n").length, 1);
  } finally {
    await server.close();
  }

  const failingOut = join(dir, "failed.jsonl");
  const failingState = join(dir, "failed.state.json");
  const failingServer = await startMockServer((req, res) => {
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "read-failed", account_label: FULL_LABEL, key: ADMIN_KEY }));
  });
  try {
    const failed = await runCli([
      "--out", failingOut, "--state", failingState, "--base-url", failingServer.baseUrl,
      "--retries", "1", "--retry-delay-ms", "1",
    ], { HOME: dir, ADMIN_KEY });
    assert.notEqual(failed.status, 0);
    assert.equal(failed.stdout, "");
    assert.equal(failed.stderr.trim(), "sync failed: export request failed with HTTP 503");
    const combined = `${failed.stdout}\n${failed.stderr}`;
    for (const secret of [ADMIN_KEY, FULL_LABEL]) assert.ok(!combined.includes(secret));
    assert.equal(existsSync(failingOut), false);
    assert.equal(existsSync(failingState), false);
  } finally {
    await failingServer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sanitizeTelemetryRow keeps private Desk fields and strips nested IP and cookie fields", () => {
  const sanitized = sanitizeTelemetryRow({
    execution_id: "exec_1",
    account_label: FULL_LABEL,
    subscriber_id: "sub_1",
    search_session_id: "sess_1",
    seq_index: 2,
    visitor_id: "v1_x",
    ip: "198.51.100.1",
    cookie: "cs_session=x",
    interactions: [{ event_id: "evt_1", action: "click_notice", clientIp: "198.51.100.1", cs_visitor_cookie: "v1_y" }],
  });
  assert.deepEqual(sanitized, {
    execution_id: "exec_1",
    account_label: FULL_LABEL,
    subscriber_id: "sub_1",
    search_session_id: "sess_1",
    seq_index: 2,
    interactions: [{ event_id: "evt_1", action: "click_notice" }],
  });
});
