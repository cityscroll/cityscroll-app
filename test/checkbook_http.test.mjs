import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_CHECKBOOK_ATTEMPTS,
  DEFAULT_MAX_BACKOFF_MS,
  RETRYABLE_CHECKBOOK_HTTP_STATUSES,
  checkbookHttpError,
  checkbookRetryDelayMs,
  isAntiBotChallenge,
  isRetryableCheckbookError,
  parseRetryAfterMs,
} from "../warehouse/lib/checkbook_http.mjs";

describe("Checkbook HTTP resilience helper", () => {
  it("detects anti-bot and CAPTCHA challenge pages only on 403/503", () => {
    const markers = [
      "<html><script src='/_Incapsula_Resource?SWJIYLWA=1'></script></html>",
      "Incapsula incident ID: 123456-7890",
      "Please complete the CAPTCHA to continue",
      "Verify you are human before proceeding",
      "<div class='cf-turnstile'></div>",
      "<script src='https://www.google.com/recaptcha/api.js'></script>",
      "<div class='hcaptcha'></div>",
      "<altcha-widget></altcha-widget>",
      "/cdn-cgi/challenge-platform/scripts/jsd/main.js",
      "<title>Just a moment...</title>",
      "<title>Attention Required! | Cloudflare</title>",
    ];
    for (const body of markers) {
      assert.equal(isAntiBotChallenge(403, body), true, body);
      assert.equal(isAntiBotChallenge(503, body), true, body);
      assert.equal(isAntiBotChallenge(200, body), false, body);
      assert.equal(isAntiBotChallenge(429, body), false, body);
    }
    assert.equal(isAntiBotChallenge(403, "Forbidden"), false);
    assert.equal(isAntiBotChallenge(403, ""), false);
    assert.equal(isAntiBotChallenge(403, "", new Headers({ "x-info": "normal" })), false);
    assert.equal(isAntiBotChallenge(403, "", { "x-challenge": "cf-turnstile" }), true);
    assert.equal(isAntiBotChallenge(200, "<response><status><result>success</result></status></response>"), false);
  });

  it("classifies retryable HTTP statuses and transient transport errors", () => {
    assert.equal(DEFAULT_CHECKBOOK_ATTEMPTS, 3);
    assert.deepEqual(
      RETRYABLE_CHECKBOOK_HTTP_STATUSES,
      [403, 408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524],
    );
    for (const status of [403, 429, 500, 502, 503, 504, 522]) {
      const err = checkbookHttpError(
        `Checkbook HTTP ${status} for FY2026 offset 1`,
        { status, headers: new Headers() },
        "temporary error",
      );
      assert.equal(isRetryableCheckbookError(err), true, `HTTP ${status}`);
      assert.equal(err.antiBotChallenge, false);
      assert.equal(err.httpStatus, status);
      assert.equal(err.message, `Checkbook HTTP ${status} for FY2026 offset 1`);
    }

    for (const status of [400, 401, 404, 422]) {
      const err = checkbookHttpError(
        `Checkbook HTTP ${status} for FY2026 offset 1`,
        { status, headers: {} },
        "bad request",
      );
      assert.equal(isRetryableCheckbookError(err), false, `HTTP ${status}`);
    }

    const challenge = checkbookHttpError(
      "Checkbook HTTP 403 for FY2026 offset 1",
      { status: 403, headers: new Headers({ "content-type": "text/html" }) },
      "<html>_Incapsula_Resource</html>",
    );
    assert.equal(challenge.antiBotChallenge, true);
    assert.equal(challenge.contentType, "text/html");
    assert.match(challenge.message, /^Checkbook HTTP 403 for FY2026 offset 1 \(anti-bot challenge; refusing to retry\)$/);
    assert.equal(isRetryableCheckbookError(challenge), false);

    const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
    const timeoutErr = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const fetchTypeErr = new TypeError("fetch failed");
    const resetErr = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    const nestedErr = Object.assign(new Error("fetch failed"), { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });
    for (const err of [abortErr, timeoutErr, fetchTypeErr, resetErr, nestedErr]) {
      assert.equal(isRetryableCheckbookError(err), true, err.message);
    }

    assert.equal(isRetryableCheckbookError(new Error("Checkbook returned failure for FY2026 offset 1")), false);
    assert.equal(isRetryableCheckbookError(null), false);
  });

  it("parses Retry-After and computes bounded exponential backoff", () => {
    const nowMs = Date.parse("2026-12-23T00:00:00.000Z");
    assert.equal(parseRetryAfterMs("5", { nowMs }), 5_000);
    assert.equal(parseRetryAfterMs("120", { nowMs }), DEFAULT_MAX_BACKOFF_MS);
    assert.equal(parseRetryAfterMs("Wed, 23 Dec 2026 00:00:10 GMT", { nowMs }), 10_000);
    assert.equal(parseRetryAfterMs("Wed, 23 Dec 2026 00:00:10 GMT"), null);
    assert.equal(parseRetryAfterMs("Wed, 22 Dec 2026 23:59:50 GMT", { nowMs }), 0);
    assert.equal(parseRetryAfterMs("not-a-date", { nowMs }), null);
    assert.equal(parseRetryAfterMs(null, { nowMs }), null);

    const err = checkbookHttpError(
      "Checkbook HTTP 429 for FY2026 offset 1",
      { status: 429, headers: new Headers({ "retry-after": "7" }) },
      "",
      { nowMs },
    );
    assert.equal(err.retryAfterMs, 7_000);

    assert.equal(checkbookRetryDelayMs({ attempt: 1, baseDelayMs: 1_200 }), 1_200);
    assert.equal(checkbookRetryDelayMs({ attempt: 2, baseDelayMs: 1_200 }), 2_400);
    assert.equal(checkbookRetryDelayMs({ attempt: 3, baseDelayMs: 1_200 }), 4_800);
    assert.equal(checkbookRetryDelayMs({ attempt: 1, baseDelayMs: 1_200, retryAfterMs: 7_000 }), 7_000);
    assert.equal(checkbookRetryDelayMs({ attempt: 10, baseDelayMs: 5_000, retryAfterMs: 90_000 }), DEFAULT_MAX_BACKOFF_MS);
  });
});
