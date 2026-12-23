/** Shared HTTP error classification, anti-bot fail-closed detection, and retry backoff for Checkbook NYC API collectors. */

export const DEFAULT_CHECKBOOK_ATTEMPTS = 3;
export const DEFAULT_MAX_BACKOFF_MS = 60_000;
export const RETRYABLE_CHECKBOOK_HTTP_STATUSES = Object.freeze([
  403, 408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524,
]);

const ANTI_BOT_MARKERS = Object.freeze([
  "_incapsula_resource",
  "incapsula incident",
  "captcha",
  "verify you are human",
  "cf-turnstile",
  "recaptcha",
  "hcaptcha",
  "altcha",
  "challenge-platform",
  "just a moment",
  "attention required! | cloudflare",
]);

const RETRYABLE_NETWORK_CODES = Object.freeze([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
  "ECONNREFUSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function headerGet(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    const value = headers.get(name);
    return value == null ? null : String(value);
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && value != null) return String(value);
  }
  return null;
}

function headerText(headers) {
  if (!headers) return "";
  const parts = [];
  if (typeof headers.forEach === "function") {
    headers.forEach((value, key) => parts.push(`${key}: ${value}`));
    return parts.join("\n");
  }
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) {
      if (value != null) parts.push(`${key}: ${value}`);
    }
  }
  return parts.join("\n");
}

/**
 * Return true when an HTTP 403/503 response appears to be an anti-bot/CAPTCHA
 * challenge page. Callers must fail closed immediately without retrying.
 */
export function isAntiBotChallenge(status, body = "", headers = null) {
  const code = Number(status);
  if (code !== 403 && code !== 503) return false;
  const hay = `${String(body ?? "")}\n${headerText(headers)}`.toLowerCase();
  return ANTI_BOT_MARKERS.some((marker) => hay.includes(marker));
}

/**
 * Parse an HTTP Retry-After header value into milliseconds, clamped to [0, maxBackoffMs].
 * Supports numeric delta-seconds and HTTP-date strings (when finite `nowMs` is supplied).
 */
export function parseRetryAfterMs(headerValue, { nowMs = null, maxBackoffMs = DEFAULT_MAX_BACKOFF_MS } = {}) {
  if (headerValue == null) return null;
  const raw = String(headerValue).trim();
  if (!raw) return null;
  const cap = Number.isFinite(maxBackoffMs) && maxBackoffMs >= 0 ? maxBackoffMs : DEFAULT_MAX_BACKOFF_MS;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const seconds = Number(raw);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(cap, Math.round(seconds * 1_000));
  }
  if (!Number.isFinite(nowMs)) return null;
  const parsedMs = Date.parse(raw);
  if (!Number.isFinite(parsedMs)) return null;
  return Math.min(cap, Math.max(0, parsedMs - nowMs));
}

/**
 * Build a structured Error for a non-OK Checkbook HTTP response, preserving
 * the exact message prefix while classifying anti-bot challenges and Retry-After.
 */
export function checkbookHttpError(message, response, body = "", { nowMs = null, maxBackoffMs = DEFAULT_MAX_BACKOFF_MS } = {}) {
  const status = Number(response?.status);
  const headers = response?.headers ?? null;
  const antiBotChallenge = isAntiBotChallenge(status, body, headers);
  const retryAfterMs = parseRetryAfterMs(headerGet(headers, "retry-after"), { nowMs, maxBackoffMs });
  const contentType = headerGet(headers, "content-type") || null;
  const error = new Error(
    antiBotChallenge ? `${message} (anti-bot challenge; refusing to retry)` : message,
  );
  error.httpStatus = status;
  error.retryAfterMs = retryAfterMs;
  error.antiBotChallenge = antiBotChallenge;
  error.contentType = contentType;
  return error;
}

/** Return true only for retryable transient Checkbook HTTP or transport failures. */
export function isRetryableCheckbookError(error) {
  if (!error || error.antiBotChallenge === true) return false;
  if (Number.isInteger(error.httpStatus)) {
    return RETRYABLE_CHECKBOOK_HTTP_STATUSES.includes(error.httpStatus);
  }
  if (error.httpStatus == null) {
    if (error.name === "AbortError" || error.name === "TimeoutError" || error instanceof TypeError) {
      return true;
    }
    const code = error.code || error.cause?.code;
    return typeof code === "string" && RETRYABLE_NETWORK_CODES.includes(code);
  }
  return false;
}

/** Exponential retry backoff respecting any Retry-After floor and capped at maxBackoffMs. */
export function checkbookRetryDelayMs({
  attempt,
  baseDelayMs = 1_200,
  retryAfterMs = null,
  maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
} = {}) {
  const cap = Number.isFinite(maxBackoffMs) && maxBackoffMs >= 0 ? maxBackoffMs : DEFAULT_MAX_BACKOFF_MS;
  const base = Math.max(0, Number(baseDelayMs) || 0);
  const exp = Math.max(0, (Number(attempt) || 1) - 1);
  const exponential = base * (2 ** exp);
  const floor = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : 0;
  return Math.min(cap, Math.max(floor, exponential));
}

const defaultSleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Wrap a fetch implementation so one request is retried on transient Checkbook
 * HTTP or transport failures. A successful response is returned untouched. A
 * non-OK response is read and classified: anti-bot challenges and exhausted or
 * non-retryable failures throw the structured error instead of returning.
 */
export function retryingCheckbookFetch({
  fetchImpl = fetch,
  sleep = defaultSleep,
  now = () => Date.now(),
  baseDelayMs = 1_200,
  maxAttempts = DEFAULT_CHECKBOOK_ATTEMPTS,
  warn = (message) => console.warn(message),
} = {}) {
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error("maxAttempts must be a positive integer");
  return async function checkbookFetchWithRetry(url, init) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const response = await fetchImpl(url, init);
        if (response.ok) return response;
        const body = await response.text();
        throw checkbookHttpError(`Checkbook HTTP ${response.status}`, response, body, { nowMs: now() });
      } catch (error) {
        if (attempt >= maxAttempts || !isRetryableCheckbookError(error)) throw error;
        warn(`${error.message} (attempt ${attempt}/${maxAttempts}); retrying the same request`);
        await sleep(checkbookRetryDelayMs({ attempt, baseDelayMs, retryAfterMs: error.retryAfterMs }));
      }
    }
  };
}

/**
 * Split an optional `--page-retries <n>` flag out of a CLI argument list.
 * Returns the remaining arguments and the validated attempt count (or null).
 */
export function takePageRetriesArg(argv) {
  const index = argv.indexOf("--page-retries");
  if (index < 0) return { argv: [...argv], pageRetries: null };
  const pageRetries = Number(argv[index + 1]);
  if (!Number.isInteger(pageRetries) || pageRetries < 1 || pageRetries > 10) {
    throw new Error("--page-retries must be 1..10");
  }
  return { argv: [...argv.slice(0, index), ...argv.slice(index + 2)], pageRetries };
}
