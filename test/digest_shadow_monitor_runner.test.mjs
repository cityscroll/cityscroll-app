import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { persistScheduleResult, replayOutbox } from "../tools/external_schedule_outbox.mjs";
import {
  DIGEST_SHADOW_DELIVERY_ISSUE_TITLE,
  runDigestShadowJob,
} from "../tools/digest_shadow_monitor.mjs";
import {
  DIGEST_SHADOW_MONITOR_OBSERVATION_SCHEMA,
  UNCHANGED_OBSERVATION,
} from "../tools/digest_shadow_monitor_observation.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";
import { withPinnedClock } from "./helpers/test_clock.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LETTER_RECEIPTS = JSON.parse(
  await readFile(join(ROOT, "test/fixtures/digest-shadow-monitor/letter-receipts.json"), "utf8"),
);

function fakeGithub() {
  const issues = [];
  const comments = new Map();
  return {
    issues,
    async listIssues() { return issues.filter((issue) => issue.state === "open"); },
    async listComments(number) { return comments.get(number) || []; },
    async createIssue(issue) {
      const created = { number: issues.length + 1, state: "open", ...issue };
      issues.push(created);
      return created;
    },
    async createComment(number, body) {
      const list = comments.get(number) || [];
      list.push({ body });
      comments.set(number, list);
    },
    async updateIssue(number, patch) {
      Object.assign(issues.find((issue) => issue.number === number), patch);
    },
  };
}

const DIGEST_SHADOW_JOB = {
  id: "digest-shadow-monitor",
  runner: "digest-shadow",
  issue_title: "Digest shadow run needs attention",
};

function runKey(now) {
  return now.toISOString().slice(0, 16).replace(/:/g, "-");
}

async function persistJobOutput(stateDir, now, output) {
  const key = runKey(now);
  if (output.intents) {
    for (const [index, intent] of output.intents.entries()) {
      await persistScheduleResult({
        stateDir,
        jobId: DIGEST_SHADOW_JOB.id,
        runKey: key,
        eventRunKey: `${key}-source-${index}`,
        now,
        result: intent.result,
        issue: intent.issue,
      });
    }
  } else {
    await persistScheduleResult({
      stateDir,
      jobId: DIGEST_SHADOW_JOB.id,
      runKey: key,
      now,
      result: output.result,
      issue: output.issue,
    });
  }
}

async function withDigestShadowEnv(env, run) {
  const keys = ["CITYSCROLL_ADMIN_KEY", "ADMIN_KEY", "CITYSCROLL_ADMIN_KEY_FILE", "CITYSCROLL_DIGEST_SHADOW_URL"];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, env);
  try { return await run(); } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function emptySourceReceipt(runDay = LETTER_RECEIPTS.unchanged_attention.run_day, ranAt = LETTER_RECEIPTS.unchanged_attention.ran_at) {
  const fixture = LETTER_RECEIPTS.unchanged_attention;
  return {
    summary: {
      status: fixture.status,
      run_day: runDay,
      ran_at: ranAt,
      ok: false,
      collapse_stage: fixture.collapse_stage,
      selection_funnel: { ...fixture.selection_funnel },
      redlines: structuredClone(fixture.redlines),
      observations: [],
      upstream_incidents: [],
    },
  };
}

function quietWatermarkReceipt(runDay = LETTER_RECEIPTS.quiet_watermark.run_day, candidates = LETTER_RECEIPTS.quiet_watermark.candidates) {
  return {
    summary: {
      status: "READY",
      run_day: runDay,
      ran_at: `${runDay}T10:00:31.209Z`,
      ok: true,
      collapse_stage: "watermark_fresh",
      selection_funnel: {
        source_candidates: candidates,
        delivery_authorized: candidates,
        lens_evaluated: candidates,
        watermark_fresh: 0,
        content_deduped: 0,
        owed_drained: 0,
        items: 0,
      },
      redlines: [],
      observations: [{
        code: "quiet_watermark",
        severity: "info",
        stage: "watermark_fresh",
        classification: "watermark exhaustion after backlog flush",
        reason: "watermark exhaustion after backlog flush",
        evidence: { source_candidates: candidates, watermark_fresh: 0, backlog_flush_day: "2026-09-07" },
      }],
      upstream_incidents: [],
    },
  };
}

function expectedCatchUpReceipt() {
  return {
    summary: {
      status: "READY",
      run_day: "2026-09-18",
      ran_at: "2026-09-18T10:10:53.838Z",
      ok: true,
      selection_funnel: {
        source_candidates: 116,
        delivery_authorized: 116,
        lens_evaluated: 116,
        watermark_fresh: 116,
        content_deduped: 12,
        owed_drained: 122,
        items: 122,
      },
      redlines: [],
      observations: [{
        code: "expected_catch_up_explosion",
        severity: "info",
        classification: "expected catch-up after owed backlog drain",
        reason: "expected catch-up after owed backlog drain",
        evidence: {
          selection_funnel: {
            source_candidates: 116,
            delivery_authorized: 116,
            lens_evaluated: 116,
            watermark_fresh: 116,
            content_deduped: 12,
            owed_drained: 122,
            items: 122,
          },
        },
      }],
      upstream_incidents: [],
    },
  };
}

test("A2 named assertion: letter-receipts unchanged attention comments once; a changed receipt still comments", async () => {
  await withPinnedClock("2026-09-10T12:00:00.000Z", async () => {
    await withTempDir("crol-digest-shadow-unchanged", async (stateDir) => {
      const github = fakeGithub();
      await github.createIssue({ title: DIGEST_SHADOW_JOB.issue_title, body: "prior finding" });
      const receipt = emptySourceReceipt();
      const observationPath = join(stateDir, "quiet-watermark-cycles.json");
      async function cycle(now) {
        return withDigestShadowEnv({
          CITYSCROLL_ADMIN_KEY: "probe-secret",
          CITYSCROLL_DIGEST_SHADOW_URL: "https://example.invalid/admin/digest-shadow",
        }, async () => {
          const output = await runDigestShadowJob(DIGEST_SHADOW_JOB, {
            stateDir,
            now,
            runKey: runKey(now),
            observationPath,
            async fetchImpl() {
              return { ok: false, status: 503, async json() { return receipt; } };
            },
          });
          await persistJobOutput(stateDir, now, output);
          return output;
        });
      }

      const first = await cycle(new Date("2026-09-10T10:10:00.000Z"));
      await replayOutbox({ stateDir, github, now: "2026-09-10T10:10:00.000Z" });
      const second = await cycle(new Date("2026-09-10T13:10:00.000Z"));
      await replayOutbox({ stateDir, github, now: "2026-09-10T13:10:00.000Z" });

      assert.equal(first.result.comment_written, true);
      assert.equal(second.result.comment_written, false);
      assert.equal(second.result.comment_suppressed, UNCHANGED_OBSERVATION);
      assert.equal((await github.listComments(1)).length, 1);
      const stored = JSON.parse(await readFile(observationPath, "utf8"));
      assert.equal(stored.schema, DIGEST_SHADOW_MONITOR_OBSERVATION_SCHEMA);
      assert.equal(stored.observations.length, 2);
      assert.equal(stored.observations[0].comment_written, true);
      assert.equal(stored.observations[1].comment_written, false);
      assert.equal(stored.observations[1].comment_suppressed, UNCHANGED_OBSERVATION);
      assert.equal(stored.observations[1].collapse_stage, "source_candidates");
      assert.equal(stored.observations[1].source_candidates, 0);
      assert.equal(stored.observations[1].finding_severity, "attention");
    });

    await withTempDir("crol-digest-shadow-changed", async (stateDir) => {
      const github = fakeGithub();
      await github.createIssue({ title: DIGEST_SHADOW_JOB.issue_title, body: "prior finding" });
      let receipt = emptySourceReceipt("2026-09-10", "2026-09-10T10:00:31.209Z");
      async function cycle(now) {
        const current = receipt;
        return withDigestShadowEnv({
          CITYSCROLL_ADMIN_KEY: "probe-secret",
          CITYSCROLL_DIGEST_SHADOW_URL: "https://example.invalid/admin/digest-shadow",
        }, async () => {
          const output = await runDigestShadowJob(DIGEST_SHADOW_JOB, {
            stateDir,
            now,
            runKey: runKey(now),
            async fetchImpl() {
              return { ok: false, status: 503, async json() { return current; } };
            },
          });
          await persistJobOutput(stateDir, now, output);
          return output;
        });
      }

      await cycle(new Date("2026-09-10T10:10:00.000Z"));
      await replayOutbox({ stateDir, github, now: "2026-09-10T10:10:00.000Z" });
      receipt = emptySourceReceipt("2026-09-11", "2026-09-11T10:00:22.000Z");
      await cycle(new Date("2026-09-11T10:10:00.000Z"));
      await replayOutbox({ stateDir, github, now: "2026-09-11T10:10:00.000Z" });
      assert.equal((await github.listComments(1)).length, 2);
    });
  });
});
test("a quiet watermark rehearsal opens no attention issue", async () => {
  await withTempDir("crol-digest-shadow-quiet", async (stateDir) => {
    const github = fakeGithub();
    const receipt = quietWatermarkReceipt();
    const output = await withDigestShadowEnv({
      CITYSCROLL_ADMIN_KEY: "probe-secret",
      CITYSCROLL_DIGEST_SHADOW_URL: "https://example.invalid/admin/digest-shadow",
    }, async () => {
      const now = new Date("2026-09-10T10:10:00.000Z");
      const ran = await runDigestShadowJob(DIGEST_SHADOW_JOB, {
        stateDir,
        now,
        runKey: runKey(now),
        async fetchImpl() {
          return { ok: true, status: 200, async json() { return receipt; } };
        },
      });
      await persistJobOutput(stateDir, now, ran);
      return ran;
    });
    await replayOutbox({ stateDir, github, now: "2026-09-10T10:10:00.000Z" });
    assert.equal(output.result.status, "healthy");
    assert.equal(output.result.finding_severity, "info");
    assert.equal(output.result.comment_written, false);
    assert.equal(output.intents[0].issue.mode, "close");
    assert.equal(github.issues.length, 0);
  });
});

test("a catch-up explosion receipt is informational and records its observation kind", async () => {
  await withTempDir("crol-digest-shadow-catch-up", async (stateDir) => {
    const github = fakeGithub();
    const receipt = expectedCatchUpReceipt();
    const output = await withDigestShadowEnv({
      CITYSCROLL_ADMIN_KEY: "probe-secret",
      CITYSCROLL_DIGEST_SHADOW_URL: "https://example.invalid/admin/digest-shadow",
    }, async () => runDigestShadowJob(DIGEST_SHADOW_JOB, {
      stateDir,
      now: new Date("2026-09-18T10:10:00.000Z"),
      runKey: runKey(new Date("2026-09-18T10:10:00.000Z")),
      async fetchImpl() { return { ok: true, status: 200, async json() { return receipt; } }; },
    }));

    assert.equal(output.result.finding_severity, "info");
    assert.match(output.result.body, /expected catch-up after owed backlog drain/);
    assert.equal(output.result.comment_written, false);
    assert.equal(output.intents[0].issue.mode, "close");
    await persistJobOutput(stateDir, new Date("2026-09-18T10:10:00.000Z"), output);
    const stored = JSON.parse(await readFile(join(stateDir, "jobs", DIGEST_SHADOW_JOB.id, "quiet-watermark-cycles-2026-09-14.json"), "utf8"));
    assert.equal(stored.observations[0].observation_kind, "expected_catch_up_explosion");
    assert.equal(stored.observations[0].rehearsal_reason, "expected catch-up after owed backlog drain");
  });
});

test("a quiet watermark receipt records why the shadow issue did not page", async () => {
  await withTempDir("crol-digest-shadow-backlog-flush", async (stateDir) => {
    const github = fakeGithub();
    const receipt = quietWatermarkReceipt();
    const output = await withDigestShadowEnv({
      CITYSCROLL_ADMIN_KEY: "probe-secret",
      CITYSCROLL_DIGEST_SHADOW_URL: "https://example.invalid/admin/digest-shadow",
    }, async () => runDigestShadowJob(DIGEST_SHADOW_JOB, {
      stateDir,
      now: new Date("2026-09-10T10:10:00.000Z"),
      runKey: runKey(new Date("2026-09-10T10:10:00.000Z")),
      async fetchImpl() { return { ok: true, status: 200, async json() { return receipt; } }; },
    }));

    assert.equal(output.result.finding_severity, "info");
    assert.match(output.intents[0].issue.body, /watermark exhaustion after backlog flush/);
    await persistJobOutput(stateDir, new Date("2026-09-10T10:10:00.000Z"), output);
    const stored = JSON.parse(await readFile(join(stateDir, "jobs", DIGEST_SHADOW_JOB.id, "quiet-watermark-cycles-2026-09-14.json"), "utf8"));
    assert.equal(stored.observations[0].rehearsal_reason, "watermark exhaustion after backlog flush");
  });
});

function startedReceipt({ runDay = "2026-10-23", ranAt = "2026-10-23T10:00:14.810Z", progressAt = null } = {}) {
  return {
    summary: {
      status: "STARTED",
      run_day: runDay,
      ran_at: ranAt,
      progress_at: progressAt || ranAt,
      ok: true,
      phase: "rebuild_queued",
      selection_funnel: {
        source_candidates: 0, delivery_authorized: 0, lens_evaluated: 0,
        watermark_fresh: 0, content_deduped: 0, owed_drained: 0, items: 0,
      },
      redlines: [],
      observations: [],
      upstream_incidents: [],
    },
  };
}

function readyHoldAttentionReceipt({ runDay = "2026-10-23", ranAt = "2026-10-23T10:00:14.810Z" } = {}) {
  return {
    summary: {
      status: "READY",
      run_day: runDay,
      ran_at: ranAt,
      ok: true,
      phase: "finalized",
      selection_funnel: {
        source_candidates: 439, delivery_authorized: 439, lens_evaluated: 439,
        watermark_fresh: 202, content_deduped: 58, owed_drained: 40, items: 40,
      },
      redlines: [],
      observations: [],
      upstream_incidents: [],
      hold: {
        source_status: "DARK_PERIOD",
        delivery_policy: "ALL_DIGESTS_HELD",
        pending_catch_up_status: "absent",
      },
    },
    hold: {
      source_status: "DARK_PERIOD",
      delivery_policy: "ALL_DIGESTS_HELD",
      pending_catch_up_status: "absent",
    },
    degraded_receipt: { attention_status: "open" },
  };
}

test("in-grace STARTED does not open an attention issue", async () => {
  await withTempDir("crol-digest-shadow-in-grace", async (stateDir) => {
    const github = fakeGithub();
    const receipt = startedReceipt();
    const now = new Date("2026-10-23T10:10:14.000Z");
    const output = await withDigestShadowEnv({
      CITYSCROLL_ADMIN_KEY: "probe-secret",
      CITYSCROLL_DIGEST_SHADOW_URL: "https://example.invalid/admin/digest-shadow",
    }, async () => runDigestShadowJob(DIGEST_SHADOW_JOB, {
      stateDir,
      now,
      runKey: runKey(now),
      async fetchImpl() {
        return { ok: false, status: 503, async json() { return receipt; } };
      },
    }));
    await persistJobOutput(stateDir, now, output);
    await replayOutbox({ stateDir, github, now: now.toISOString() });
    assert.equal(output.result.status, "watching");
    assert.equal(output.result.degraded_reason, "rehearsal-started-within-grace");
    assert.equal(output.result.fault_domain, null);
    assert.equal(output.result.comment_written, false);
    assert.deepEqual(output.intents, []);
    assert.equal(github.issues.length, 0);
  });
});

test("overdue STARTED opens a started-stall attention issue", async () => {
  await withTempDir("crol-digest-shadow-overdue", async (stateDir) => {
    const github = fakeGithub();
    const receipt = startedReceipt();
    const now = new Date("2026-10-23T10:25:00.000Z");
    const output = await withDigestShadowEnv({
      CITYSCROLL_ADMIN_KEY: "probe-secret",
      CITYSCROLL_DIGEST_SHADOW_URL: "https://example.invalid/admin/digest-shadow",
    }, async () => runDigestShadowJob(DIGEST_SHADOW_JOB, {
      stateDir,
      now,
      runKey: runKey(now),
      async fetchImpl() {
        return { ok: false, status: 503, async json() { return receipt; } };
      },
    }));
    await persistJobOutput(stateDir, now, output);
    await replayOutbox({ stateDir, github, now: now.toISOString() });
    assert.equal(output.result.status, "degraded");
    assert.equal(output.result.degraded_reason, "rehearsal-started-not-finished");
    assert.equal(output.result.fault_domain, "digest_build");
    assert.equal(output.intents[0].issue.mode, "open");
    assert.equal(github.issues.length, 1);
    assert.equal(github.issues[0].state, "open");
  });
});

test("verified READY closes the matching monitor-owned incident even on HTTP 503 hold attention", async () => {
  await withTempDir("crol-digest-shadow-ready-close", async (stateDir) => {
    const github = fakeGithub();
    await github.createIssue({ title: DIGEST_SHADOW_JOB.issue_title, body: "prior STARTED finding" });
    const now = new Date("2026-10-23T10:25:00.000Z");
    const output = await withDigestShadowEnv({
      CITYSCROLL_ADMIN_KEY: "probe-secret",
      CITYSCROLL_DIGEST_SHADOW_URL: "https://example.invalid/admin/digest-shadow",
    }, async () => runDigestShadowJob(DIGEST_SHADOW_JOB, {
      stateDir,
      now,
      runKey: runKey(now),
      async fetchImpl() {
        return { ok: false, status: 503, async json() { return readyHoldAttentionReceipt(); } };
      },
    }));
    await persistJobOutput(stateDir, now, output);
    await replayOutbox({ stateDir, github, now: now.toISOString() });
    assert.equal(output.result.status, "healthy");
    assert.equal(output.result.degraded_reason, null);
    assert.equal(output.result.fault_domain, null);
    assert.equal(output.intents[0].issue.mode, "close");
    assert.equal(github.issues[0].state, "closed");
  });
});

test("a READY rehearsal with a pending recovery hold states that delivery is blocked", async () => {
  await withTempDir("crol-digest-shadow-recovery-hold", async (stateDir) => {
    const github = fakeGithub();
    const now = new Date("2026-10-23T13:30:00.000Z");
    const receipt = readyHoldAttentionReceipt();
    receipt.hold = {
      source_status: "READY",
      delivery_policy: "ALL_DIGESTS_ELIGIBLE",
      pending_catch_up_status: "pending",
      catch_up_required: true,
      recovery_of: { decision_id: "2026-10-21:HOLD_ALL_DARK_PERIOD" },
    };
    const output = await withDigestShadowEnv({
      CITYSCROLL_ADMIN_KEY: "probe-secret",
      CITYSCROLL_DIGEST_SHADOW_URL: "https://example.invalid/admin/digest-shadow",
    }, async () => runDigestShadowJob(DIGEST_SHADOW_JOB, {
      stateDir,
      now,
      runKey: runKey(now),
      async fetchImpl() {
        return { ok: false, status: 503, async json() { return receipt; } };
      },
    }));
    await persistJobOutput(stateDir, now, output);
    await replayOutbox({ stateDir, github, now: now.toISOString() });
    assert.equal(output.intents[0].issue.mode, "open");
    assert.match(output.result.body, /Effective delivery state: blocked by recovery hold 2026-10-21:HOLD_ALL_DARK_PERIOD/);
    assert.match(output.result.body, /rehearsal delivery policy is ALL_DIGESTS_ELIGIBLE/);
    assert.equal(github.issues[0].state, "open");
    assert.match(github.issues[0].body, /blocked by recovery hold/);
  });
});

test("READY close is idempotent on repeat processing", async () => {
  await withTempDir("crol-digest-shadow-ready-idempotent", async (stateDir) => {
    const github = fakeGithub();
    await github.createIssue({ title: DIGEST_SHADOW_JOB.issue_title, body: "prior STARTED finding" });
    async function cycle(now) {
      return withDigestShadowEnv({
        CITYSCROLL_ADMIN_KEY: "probe-secret",
        CITYSCROLL_DIGEST_SHADOW_URL: "https://example.invalid/admin/digest-shadow",
      }, async () => {
        const output = await runDigestShadowJob(DIGEST_SHADOW_JOB, {
          stateDir,
          now,
          runKey: runKey(now),
          async fetchImpl() {
            return { ok: false, status: 503, async json() { return readyHoldAttentionReceipt(); } };
          },
        });
        await persistJobOutput(stateDir, now, output);
        await replayOutbox({ stateDir, github, now: now.toISOString() });
        return output;
      });
    }
    await cycle(new Date("2026-10-23T10:25:00.000Z"));
    await cycle(new Date("2026-10-23T13:10:00.000Z"));
    assert.equal(github.issues[0].state, "closed");
    assert.equal(github.issues.filter((issue) => issue.title === DIGEST_SHADOW_JOB.issue_title).length, 1);
  });
});

test("unrelated upstream issue title stays open when digest attention closes", async () => {
  await withTempDir("crol-digest-shadow-unrelated", async (stateDir) => {
    const github = fakeGithub();
    await github.createIssue({ title: DIGEST_SHADOW_JOB.issue_title, body: "prior digest finding" });
    await github.createIssue({ title: "Unrelated scheduler alert", body: "leave me alone" });
    const now = new Date("2026-10-23T10:25:00.000Z");
    const output = await withDigestShadowEnv({
      CITYSCROLL_ADMIN_KEY: "probe-secret",
      CITYSCROLL_DIGEST_SHADOW_URL: "https://example.invalid/admin/digest-shadow",
    }, async () => runDigestShadowJob(DIGEST_SHADOW_JOB, {
      stateDir,
      now,
      runKey: runKey(now),
      async fetchImpl() {
        return { ok: true, status: 200, async json() { return readyHoldAttentionReceipt(); } };
      },
    }));
    await persistJobOutput(stateDir, now, output);
    await replayOutbox({ stateDir, github, now: now.toISOString() });
    assert.equal(github.issues.find((issue) => issue.title === DIGEST_SHADOW_JOB.issue_title).state, "closed");
    assert.equal(github.issues.find((issue) => issue.title === "Unrelated scheduler alert").state, "open");
  });
});

test("a changed finding is not suppressed as unchanged-observation", async () => {
  await withTempDir("crol-digest-shadow-changed-finding", async (stateDir) => {
    const github = fakeGithub();
    await github.createIssue({ title: DIGEST_SHADOW_JOB.issue_title, body: "prior finding" });
    let report = {
      ...emptySourceReceipt("2026-10-23", "2026-10-23T10:00:14.810Z"),
      findings: ["shadow READY receipt missing"],
    };
    async function cycle(now) {
      const current = report;
      return withDigestShadowEnv({
        CITYSCROLL_ADMIN_KEY: "probe-secret",
        CITYSCROLL_DIGEST_SHADOW_URL: "https://example.invalid/admin/digest-shadow",
      }, async () => {
        const output = await runDigestShadowJob(DIGEST_SHADOW_JOB, {
          stateDir,
          now,
          runKey: runKey(now),
          async fetchImpl() {
            return { ok: false, status: 503, async json() { return current; } };
          },
        });
        await persistJobOutput(stateDir, now, output);
        await replayOutbox({ stateDir, github, now: now.toISOString() });
        return output;
      });
    }
    const first = await cycle(new Date("2026-10-23T13:10:00.000Z"));
    report = {
      ...emptySourceReceipt("2026-10-23", "2026-10-23T10:00:14.810Z"),
      findings: ["terminal delivery receipt missing"],
    };
    const second = await cycle(new Date("2026-10-23T15:12:00.000Z"));
    assert.equal(first.result.comment_written, true);
    assert.equal(second.result.comment_written, true);
    assert.equal(second.result.comment_suppressed, null);
    assert.equal(second.result.fault_domain, "digest_delivery");
    assert.ok((await github.listComments(1)).length >= 2);
  });
});

test("READY plus missing delivery ledger keeps the delivery incident open", async () => {
  await withTempDir("crol-digest-shadow-ready-delivery-open", async (stateDir) => {
    const github = fakeGithub();
    await github.createIssue({ title: DIGEST_SHADOW_JOB.issue_title, body: "prior STARTED finding" });
    const now = new Date("2026-10-23T15:12:00.000Z");
    const report = {
      ...readyHoldAttentionReceipt(),
      findings: ["terminal delivery receipt missing"],
    };
    const output = await withDigestShadowEnv({
      CITYSCROLL_ADMIN_KEY: "probe-secret",
      CITYSCROLL_DIGEST_SHADOW_URL: "https://example.invalid/admin/digest-shadow",
    }, async () => runDigestShadowJob(DIGEST_SHADOW_JOB, {
      stateDir,
      now,
      runKey: runKey(now),
      async fetchImpl() {
        return { ok: false, status: 503, async json() { return report; } };
      },
    }));
    await persistJobOutput(stateDir, now, output);
    await replayOutbox({ stateDir, github, now: now.toISOString() });
    assert.equal(output.result.status, "degraded");
    assert.equal(output.result.degraded_reason, "delivery-receipt-fault");
    assert.equal(output.result.fault_domain, "digest_delivery");
    assert.equal(
      github.issues.find((issue) => issue.title === DIGEST_SHADOW_JOB.issue_title).state,
      "closed",
      "READY closes the build/STARTED incident",
    );
    const delivery = github.issues.find((issue) => issue.title === DIGEST_SHADOW_DELIVERY_ISSUE_TITLE);
    assert.ok(delivery, "delivery incident must exist");
    assert.equal(delivery.state, "open");
    assert.ok(output.intents.some((row) => row.issue.title === DIGEST_SHADOW_DELIVERY_ISSUE_TITLE && row.issue.mode === "open"));
    assert.ok(output.intents.some((row) => row.issue.title === DIGEST_SHADOW_JOB.issue_title && row.issue.mode === "close"));
  });
});

test("a 10:25 READY run with delivery null does not close an open delivery incident", async () => {
  await withTempDir("crol-digest-shadow-ready-no-delivery-leave-open", async (stateDir) => {
    const github = fakeGithub();
    await github.createIssue({ title: DIGEST_SHADOW_JOB.issue_title, body: "prior STARTED finding" });
    await github.createIssue({ title: DIGEST_SHADOW_DELIVERY_ISSUE_TITLE, body: "prior delivery finding" });
    const now = new Date("2026-10-23T10:25:00.000Z");
    const report = {
      ...readyHoldAttentionReceipt(),
      delivery: null,
      findings: [],
    };
    const output = await withDigestShadowEnv({
      CITYSCROLL_ADMIN_KEY: "probe-secret",
      CITYSCROLL_DIGEST_SHADOW_URL: "https://example.invalid/admin/digest-shadow",
    }, async () => runDigestShadowJob(DIGEST_SHADOW_JOB, {
      stateDir,
      now,
      runKey: runKey(now),
      async fetchImpl() {
        return { ok: false, status: 503, async json() { return report; } };
      },
    }));
    await persistJobOutput(stateDir, now, output);
    await replayOutbox({ stateDir, github, now: now.toISOString() });
    assert.equal(output.result.status, "healthy");
    assert.equal(github.issues.find((issue) => issue.title === DIGEST_SHADOW_JOB.issue_title).state, "closed");
    assert.equal(
      github.issues.find((issue) => issue.title === DIGEST_SHADOW_DELIVERY_ISSUE_TITLE).state,
      "open",
      "morning READY without a TERMINAL delivery receipt must leave delivery attention open",
    );
    assert.equal(
      output.intents.some((row) => row.issue.title === DIGEST_SHADOW_DELIVERY_ISSUE_TITLE),
      false,
    );
  });
});

test("READY plus a TERMINAL delivery for today closes the delivery incident", async () => {
  await withTempDir("crol-digest-shadow-ready-terminal-close", async (stateDir) => {
    const github = fakeGithub();
    await github.createIssue({ title: DIGEST_SHADOW_JOB.issue_title, body: "prior STARTED finding" });
    await github.createIssue({ title: DIGEST_SHADOW_DELIVERY_ISSUE_TITLE, body: "prior delivery finding" });
    const now = new Date("2026-10-23T15:12:00.000Z");
    const report = {
      ...readyHoldAttentionReceipt(),
      findings: [],
      delivery: {
        schema: "cityscroll.digest-terminal-delivery-receipt.v1",
        day: "2026-10-23",
        status: "TERMINAL",
        accepted_sends: 1,
        enqueued: 0,
      },
    };
    const output = await withDigestShadowEnv({
      CITYSCROLL_ADMIN_KEY: "probe-secret",
      CITYSCROLL_DIGEST_SHADOW_URL: "https://example.invalid/admin/digest-shadow",
    }, async () => runDigestShadowJob(DIGEST_SHADOW_JOB, {
      stateDir,
      now,
      runKey: runKey(now),
      async fetchImpl() {
        return { ok: true, status: 200, async json() { return report; } };
      },
    }));
    await persistJobOutput(stateDir, now, output);
    await replayOutbox({ stateDir, github, now: now.toISOString() });
    assert.equal(output.result.status, "healthy");
    assert.equal(github.issues.find((issue) => issue.title === DIGEST_SHADOW_JOB.issue_title).state, "closed");
    assert.equal(github.issues.find((issue) => issue.title === DIGEST_SHADOW_DELIVERY_ISSUE_TITLE).state, "closed");
    assert.ok(output.intents.some((row) => (
      row.issue.title === DIGEST_SHADOW_DELIVERY_ISSUE_TITLE && row.issue.mode === "close"
    )));
  });
});

test("a changed fault domain from build to delivery is a new observation", async () => {
  await withTempDir("crol-digest-shadow-build-to-delivery", async (stateDir) => {
    const github = fakeGithub();
    const overdueStarted = startedReceipt();
    let report = overdueStarted;
    async function cycle(now, status = 503, ok = false) {
      const current = report;
      return withDigestShadowEnv({
        CITYSCROLL_ADMIN_KEY: "probe-secret",
        CITYSCROLL_DIGEST_SHADOW_URL: "https://example.invalid/admin/digest-shadow",
      }, async () => {
        const output = await runDigestShadowJob(DIGEST_SHADOW_JOB, {
          stateDir,
          now,
          runKey: runKey(now),
          async fetchImpl() {
            return { ok, status, async json() { return current; } };
          },
        });
        await persistJobOutput(stateDir, now, output);
        await replayOutbox({ stateDir, github, now: now.toISOString() });
        return output;
      });
    }
    const first = await cycle(new Date("2026-10-23T10:25:00.000Z"));
    assert.equal(first.result.fault_domain, "digest_build");
    assert.equal(first.result.status, "degraded");
    assert.equal(github.issues.find((issue) => issue.title === DIGEST_SHADOW_JOB.issue_title).state, "open");

    report = {
      ...readyHoldAttentionReceipt(),
      findings: ["terminal delivery receipt missing"],
    };
    const second = await cycle(new Date("2026-10-23T15:12:00.000Z"));
    assert.equal(second.result.fault_domain, "digest_delivery");
    assert.equal(second.result.status, "degraded");
    assert.equal(second.result.comment_written, true);
    assert.equal(second.result.comment_suppressed, null);
    assert.equal(github.issues.find((issue) => issue.title === DIGEST_SHADOW_JOB.issue_title).state, "closed");
    assert.equal(github.issues.find((issue) => issue.title === DIGEST_SHADOW_DELIVERY_ISSUE_TITLE).state, "open");
  });
});

test("READY with delivery fault leaves unrelated incidents untouched", async () => {
  await withTempDir("crol-digest-shadow-delivery-unrelated", async (stateDir) => {
    const github = fakeGithub();
    await github.createIssue({ title: DIGEST_SHADOW_JOB.issue_title, body: "prior STARTED finding" });
    await github.createIssue({ title: "Unrelated scheduler alert", body: "leave me alone" });
    const now = new Date("2026-10-23T15:12:00.000Z");
    const report = {
      ...readyHoldAttentionReceipt(),
      findings: ["terminal delivery receipt missing"],
    };
    const output = await withDigestShadowEnv({
      CITYSCROLL_ADMIN_KEY: "probe-secret",
      CITYSCROLL_DIGEST_SHADOW_URL: "https://example.invalid/admin/digest-shadow",
    }, async () => runDigestShadowJob(DIGEST_SHADOW_JOB, {
      stateDir,
      now,
      runKey: runKey(now),
      async fetchImpl() {
        return { ok: false, status: 503, async json() { return report; } };
      },
    }));
    await persistJobOutput(stateDir, now, output);
    await replayOutbox({ stateDir, github, now: now.toISOString() });
    assert.equal(github.issues.find((issue) => issue.title === DIGEST_SHADOW_JOB.issue_title).state, "closed");
    assert.equal(github.issues.find((issue) => issue.title === DIGEST_SHADOW_DELIVERY_ISSUE_TITLE).state, "open");
    assert.equal(github.issues.find((issue) => issue.title === "Unrelated scheduler alert").state, "open");
  });
});
