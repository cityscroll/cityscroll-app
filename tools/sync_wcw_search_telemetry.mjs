#!/usr/bin/env node

/**
 * Incremental private sync of production WCW search telemetry.
 *
 * Reads the ordered JSONL export from GET /admin/search-activity/export.jsonl
 * and appends new execution rows to a mode-0600 local JSONL mirror, keeping a
 * (received_at, execution_id) watermark in a mode-0600 state file. The mirror
 * retains private Desk fields for operator triage but never persists raw IP
 * addresses, visitor cookie values or session cookies, and never prints the
 * admin key or account labels.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const STATE_SCHEMA = "cityscroll.wcw_search_telemetry_sync.state.v1";
export const DEFAULT_BASE_URL = "https://api.cityscroll.org";
export const DEFAULT_EXPORT_PATH = "/admin/search-activity/export.jsonl";
export const DEFAULT_TRAFFIC_CLASS = "production";
export const DEFAULT_SURFACE = "wincitywork_live";
export const DEFAULT_LIMIT = 500;
export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_RETRIES = 3;
export const DEFAULT_RETRY_DELAY_MS = 200;
export const MAX_PAGES = 1_000;
export const DEFAULT_KEY_ENV = "ADMIN_KEY";

const USAGE = [
  "Usage: node tools/sync_wcw_search_telemetry.mjs [options]",
  "",
  "Options:",
  `  --key-env <name>        environment variable holding the admin key (default ${DEFAULT_KEY_ENV})`,
  "  --out <path>            output JSONL mirror path",
  "  --state <path>          watermark state path",
  `  --base-url <url>        API base URL (default ${DEFAULT_BASE_URL})`,
  `  --limit <n>             export page size (default ${DEFAULT_LIMIT})`,
  `  --timeout-ms <n>        per-request timeout (default ${DEFAULT_TIMEOUT_MS})`,
  `  --retries <n>           bounded request attempts (default ${DEFAULT_RETRIES})`,
  `  --retry-delay-ms <n>    backoff base in milliseconds (default ${DEFAULT_RETRY_DELAY_MS})`,
  "  --help                  show this help",
].join("\n");

export class SyncError extends Error {
  constructor(message) {
    super(message);
    this.name = "SyncError";
  }
}

export function defaultPaths(home = homedir()) {
  return {
    out: join(home, ".local", "state", "cityscroll", "wcw-search-executions.jsonl"),
    state: join(home, ".local", "state", "cityscroll", "wcw-search-executions.state.json"),
  };
}

function keyTokens(key) {
  const snake = String(key).replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  return {
    compact: snake.replace(/[^a-z0-9]/g, ""),
    tokens: snake.split(/[^a-z0-9]+/).filter(Boolean),
  };
}

export function isForbiddenTelemetryKey(key) {
  const { compact, tokens } = keyTokens(key);
  if (["ipaddress", "clientip", "remoteip", "cfconnectingip", "setcookie", "visitorid"].includes(compact)) return true;
  if (tokens.some((token) => token === "ip" || token === "cookie" || token === "cookies" || token === "forwarded")) return true;
  return tokens.includes("visitor") && tokens.includes("id");
}

export function sanitizeTelemetryRow(value) {
  if (Array.isArray(value)) return value.map(sanitizeTelemetryRow);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !isForbiddenTelemetryKey(key))
        .map(([key, item]) => [key, sanitizeTelemetryRow(item)]),
    );
  }
  return value;
}

function normalizeState(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new SyncError("state file does not contain a watermark object");
  }
  const received = value.last_received_at ?? null;
  const execution = value.last_execution_id ?? null;
  if (received !== null && typeof received !== "string") throw new SyncError("state watermark last_received_at is invalid");
  if (execution !== null && typeof execution !== "string") throw new SyncError("state watermark last_execution_id is invalid");
  return { last_received_at: received || null, last_execution_id: execution || null };
}

export function readState(statePath) {
  if (!existsSync(statePath)) return { last_received_at: null, last_execution_id: null };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(statePath, "utf8"));
  } catch {
    throw new SyncError("state file is not valid JSON");
  }
  return normalizeState(parsed);
}

function parseExistingRow(line) {
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    throw new SyncError("output file contains a line that is not valid JSON");
  }
  if (!row || typeof row !== "object" || typeof row.execution_id !== "string" || !row.execution_id) {
    throw new SyncError("output file contains a row without an execution_id");
  }
  return row;
}

export function readExistingOutput(outPath) {
  if (!existsSync(outPath)) return { text: "", ids: new Set() };
  const text = readFileSync(outPath, "utf8");
  const ids = new Set(
    text
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map(parseExistingRow)
      .map((row) => row.execution_id),
  );
  return { text, ids };
}

export function atomicWritePrivateFile(path, content) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  try {
    writeFileSync(temp, content, { encoding: "utf8", mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
    chmodSync(path, 0o600);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch {}
    throw error;
  }
}

function compareWatermarks(a, b) {
  const leftAt = typeof a?.last_received_at === "string" ? a.last_received_at : "";
  const rightAt = typeof b?.last_received_at === "string" ? b.last_received_at : "";
  if (leftAt !== rightAt) return leftAt < rightAt ? -1 : 1;
  const leftId = typeof a?.last_execution_id === "string" ? a.last_execution_id : "";
  const rightId = typeof b?.last_execution_id === "string" ? b.last_execution_id : "";
  if (leftId === rightId) return 0;
  return leftId < rightId ? -1 : 1;
}

function parseExportPage(text) {
  const rows = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      throw new SyncError("export response contained a line that is not valid JSON");
    }
    if (!row || typeof row !== "object" || Array.isArray(row)
      || typeof row.execution_id !== "string" || !row.execution_id) {
      throw new SyncError("export response contained a row without an execution_id");
    }
    rows.push(row);
  }
  return rows;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function requestExportPage({ url, key, timeoutMs, retries, retryDelayMs, fetchImpl, sleep }) {
  let lastError = null;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    let response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${key}`, Accept: "application/x-ndjson" },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      lastError = new SyncError(error?.name === "TimeoutError" ? "export request timed out" : "export request failed");
      if (attempt < retries) await sleep(retryDelayMs * attempt);
      continue;
    }
    if (response.status === 429 || response.status >= 500) {
      try { await response.text(); } catch {}
      lastError = new SyncError(`export request failed with HTTP ${response.status}`);
      if (attempt < retries) await sleep(retryDelayMs * attempt);
      continue;
    }
    if (!response.ok) throw new SyncError(`export request failed with HTTP ${response.status}`);
    try {
      const text = await response.text();
      return { response, text };
    } catch {
      lastError = new SyncError("export response could not be read");
      if (attempt < retries) await sleep(retryDelayMs * attempt);
    }
  }
  throw lastError || new SyncError("export request failed");
}

export async function syncWcwSearchTelemetry({
  baseUrl = DEFAULT_BASE_URL,
  adminKey,
  outPath,
  statePath,
  limit = DEFAULT_LIMIT,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  retries = DEFAULT_RETRIES,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
} = {}) {
  if (!adminKey) throw new SyncError("admin key is required");
  if (!outPath || !statePath) throw new SyncError("output and state paths are required");
  if (typeof fetchImpl !== "function") throw new SyncError("fetch is unavailable");

  const state = readState(statePath);
  const existing = readExistingOutput(outPath);
  const seenIds = new Set(existing.ids);
  const newLines = [];
  let watermark = { last_received_at: state.last_received_at, last_execution_id: state.last_execution_id };
  let cursorSince = state.last_received_at;
  let cursorAfterId = state.last_execution_id;
  let fetched = 0;
  let appended = 0;
  let skippedDupes = 0;

  for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
    const url = new URL(DEFAULT_EXPORT_PATH, baseUrl);
    url.searchParams.set("traffic_class", DEFAULT_TRAFFIC_CLASS);
    url.searchParams.set("surface", DEFAULT_SURFACE);
    if (cursorSince) url.searchParams.set("since", cursorSince);
    if (cursorAfterId) url.searchParams.set("after_id", cursorAfterId);
    url.searchParams.set("limit", String(limit));

    const { response, text } = await requestExportPage({
      url, key: adminKey, timeoutMs, retries, retryDelayMs, fetchImpl, sleep,
    });
    const rows = parseExportPage(text);
    fetched += rows.length;

    for (const raw of rows) {
      const row = sanitizeTelemetryRow(raw);
      const executionId = row.execution_id;
      if (seenIds.has(executionId)) {
        skippedDupes += 1;
        continue;
      }
      seenIds.add(executionId);
      newLines.push(JSON.stringify(row));
      appended += 1;
      if (typeof row.received_at === "string" && row.received_at) {
        const candidate = { last_received_at: row.received_at, last_execution_id: executionId };
        if (compareWatermarks(candidate, watermark) > 0) watermark = candidate;
      }
    }

    const hasMoreHeader = response.headers?.get?.("x-search-activity-has-more");
    const hasMore = hasMoreHeader != null ? hasMoreHeader.toLowerCase() === "true" : rows.length >= limit;
    if (!hasMore) break;
    const lastRow = rows.at(-1);
    if (!lastRow) throw new SyncError("export reported more pages without a cursor row");
    const nextSince = response.headers?.get?.("x-search-activity-next-since") || lastRow.received_at;
    const nextAfterId = response.headers?.get?.("x-search-activity-next-after-id") || lastRow.execution_id;
    if (typeof nextSince !== "string" || !nextSince || typeof nextAfterId !== "string" || !nextAfterId) {
      throw new SyncError("export reported more pages without a next cursor");
    }
    if (nextSince === cursorSince && nextAfterId === cursorAfterId) {
      throw new SyncError("export cursor did not advance");
    }
    cursorSince = nextSince;
    cursorAfterId = nextAfterId;
    if (pageIndex === MAX_PAGES - 1) throw new SyncError("export pagination exceeded the page bound");
  }

  let outputText = existing.text;
  if (newLines.length) {
    if (outputText && !outputText.endsWith("\n")) outputText += "\n";
    outputText += `${newLines.join("\n")}\n`;
  }
  atomicWritePrivateFile(outPath, outputText);

  const stateContent = `${JSON.stringify({
    schema: STATE_SCHEMA,
    last_received_at: watermark.last_received_at ?? null,
    last_execution_id: watermark.last_execution_id ?? null,
  })}\n`;
  atomicWritePrivateFile(statePath, stateContent);

  return { fetched, appended, skipped_dupes: skippedDupes, watermark };
}

export function parseCliArgs(argv = []) {
  const options = {};
  const positiveInt = (name, raw) => {
    if (!/^\d+$/.test(String(raw))) throw new SyncError(`${name} must be a positive integer`);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1) throw new SyncError(`${name} must be a positive integer`);
    return value;
  };
  const nonNegativeInt = (name, raw) => {
    if (!/^\d+$/.test(String(raw))) throw new SyncError(`${name} must be a non-negative integer`);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 0) throw new SyncError(`${name} must be a non-negative integer`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") return { help: true };
    const equalsAt = arg.indexOf("=");
    const flag = equalsAt >= 0 ? arg.slice(0, equalsAt) : arg;
    const inline = equalsAt >= 0 ? arg.slice(equalsAt + 1) : null;
    const takeValue = () => {
      if (inline !== null) return inline;
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new SyncError(`missing value for ${flag}`);
      index += 1;
      return next;
    };
    switch (flag) {
      case "--key-env": options.keyEnv = takeValue(); break;
      case "--out": options.out = takeValue(); break;
      case "--state": options.state = takeValue(); break;
      case "--base-url": options.baseUrl = takeValue(); break;
      case "--limit": options.limit = positiveInt(flag, takeValue()); break;
      case "--timeout-ms": options.timeoutMs = positiveInt(flag, takeValue()); break;
      case "--retries": options.retries = positiveInt(flag, takeValue()); break;
      case "--retry-delay-ms": options.retryDelayMs = nonNegativeInt(flag, takeValue()); break;
      default: throw new SyncError(`unknown option: ${flag}`);
    }
  }
  return options;
}

export async function main(argv = process.argv.slice(2), {
  env = process.env,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  log = console.log,
  logError = console.error,
} = {}) {
  let options;
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    logError(error.message);
    return 2;
  }
  if (options.help) {
    log(USAGE);
    return 0;
  }
  const keyEnv = options.keyEnv || DEFAULT_KEY_ENV;
  const adminKey = String(env[keyEnv] ?? "").trim();
  if (!adminKey) {
    logError(`${keyEnv} is not set; refusing to sync without an operator key`);
    return 2;
  }
  const paths = defaultPaths();
  try {
    const result = await syncWcwSearchTelemetry({
      baseUrl: options.baseUrl || DEFAULT_BASE_URL,
      adminKey,
      outPath: options.out || paths.out,
      statePath: options.state || paths.state,
      limit: options.limit ?? DEFAULT_LIMIT,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      retries: options.retries ?? DEFAULT_RETRIES,
      retryDelayMs: options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
      fetchImpl,
      sleep,
    });
    log(JSON.stringify({
      fetched: result.fetched,
      appended: result.appended,
      skipped_dupes: result.skipped_dupes,
      watermark: result.watermark,
    }));
    return 0;
  } catch (error) {
    logError(`sync failed: ${error instanceof Error ? error.message : "unknown error"}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code; });
}
