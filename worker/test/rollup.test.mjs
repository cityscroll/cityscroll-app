// Account-level digest rollup: grouping, job fan-out, send decision, daylog kind.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isWatchActive,
  groupSubsByEmail,
  shouldRollup,
  buildDigestJobs,
  sectionWantsSend,
  rollupSendDecision,
  rollupSubject,
  rollupBodySections,
  digestCoverageSections,
  rollupTocEntries,
  rollupUpdatedCount,
  rollupSectionAnchorId,
  isQuietRollupSection,
  quietRollupSectionLine,
  toRollupDayLogEntry,
  accountLogId,
} from "../src/lib/rollup.mjs";
import { toDayLogEntry, buildDayLog } from "../src/lib/digest_ops.mjs";

const sub = (email, key, extra = {}) => ({
  key,
  email,
  lens: "money",
  filter: { keywords: ["x"] },
  freq: "daily",
  ...extra,
});

test("digestCoverageSections: delivered rollup includes quiet and weekly-skip, not paused or errors", () => {
  const covered = digestCoverageSections([
    { subKey: "sub:match", new: 1, action: "match" },
    { subKey: "sub:quiet", new: 0, action: "none" },
    { subKey: "sub:weekly", new: 0, skipped: "weekly" },
    { subKey: "sub:paused", new: 0, skipped: "paused" },
    { subKey: "sub:broken", new: 0, error: "failed" },
    { subKey: "sub:district", lens: "district", new: 0, action: "none" },
  ]).map((section) => section.subKey);
  assert.deepEqual(covered, ["sub:match", "sub:quiet", "sub:weekly"]);
});

test("isWatchActive: paused watches are inactive", () => {
  assert.equal(isWatchActive(sub("a@b.co", "sub:1")), true);
  assert.equal(isWatchActive(sub("a@b.co", "sub:1", { paused: false })), true);
  assert.equal(isWatchActive(sub("a@b.co", "sub:1", { paused: true })), false);
  assert.equal(isWatchActive(null), false);
});

test("isWatchActive: developer and e2e plus-tag addresses never receive real digests", () => {
  assert.equal(isWatchActive(sub("jamesca2ro+scope-watch-e2e-20260806@gmail.com", "sub:e2e")), false);
  assert.equal(isWatchActive(sub("reader@example.com", "sub:flag", { developer_test: true })), false);
  assert.equal(isWatchActive(sub("reader-real@example.com", "sub:real")), true);
  const jobs = buildDigestJobs([
    sub("jamesca2ro+scope-watch-e2e-20260806@gmail.com", "sub:e2e"),
    sub("reader-real@example.com", "sub:real"),
  ]);
  assert.deepEqual(jobs.map((job) => job.email), ["reader-real@example.com"]);
});

test("groupSubsByEmail: normalizes case and groups", () => {
  const map = groupSubsByEmail([
    sub("Ada@Example.com", "sub:1"),
    sub("ada@example.com", "sub:2"),
    sub("bob@example.com", "sub:3"),
  ]);
  assert.equal(map.size, 2);
  assert.equal(map.get("ada@example.com").length, 2);
  assert.equal(map.get("bob@example.com").length, 1);
});

test("shouldRollup: only when >1 active watch", () => {
  assert.equal(shouldRollup([sub("a@b.co", "sub:1")]), false);
  assert.equal(shouldRollup([sub("a@b.co", "sub:1"), sub("a@b.co", "sub:2")]), true);
  assert.equal(
    shouldRollup([
      sub("a@b.co", "sub:1"),
      sub("a@b.co", "sub:2", { paused: true }),
    ]),
    false,
  );
  assert.equal(
    shouldRollup([
      sub("a@b.co", "sub:1"),
      sub("a@b.co", "sub:2", { paused: true }),
      sub("a@b.co", "sub:3"),
    ]),
    true,
  );
});

test("buildDigestJobs: one rollup job per multi-watch email; single key otherwise", () => {
  const jobs = buildDigestJobs([
    sub("a@b.co", "sub:a1"),
    sub("a@b.co", "sub:a2"),
    sub("c@d.co", "sub:c1"),
    sub("e@f.co", "sub:e1", { paused: true }),
    sub("e@f.co", "sub:e2", { paused: true }),
  ]);
  assert.equal(jobs.length, 2);
  const rollup = jobs.find((j) => j.type === "rollup");
  const single = jobs.find((j) => j.type === "sub");
  assert.ok(rollup);
  assert.equal(rollup.email, "a@b.co");
  assert.deepEqual(rollup.keys.sort(), ["sub:a1", "sub:a2"]);
  assert.ok(single);
  assert.equal(single.key, "sub:c1");
});

test("sectionWantsSend + rollupSendDecision", () => {
  assert.equal(sectionWantsSend({ action: "none", new: 0 }), false);
  assert.equal(sectionWantsSend({ action: "match", new: 2 }), true);
  assert.equal(sectionWantsSend({ action: "heartbeat", new: 0 }), true);
  assert.equal(sectionWantsSend({ skipped: "weekly" }), false);

  const d = rollupSendDecision([
    { action: "none", new: 0, queryLabel: "quiet one" },
    { action: "match", new: 3, queryLabel: "construction" },
    { action: "heartbeat", new: 0, queryLabel: "education" },
  ]);
  assert.equal(d.wantSend, true);
  assert.equal(d.wantingCount, 2);
  assert.equal(d.totalNew, 3);
  assert.ok(d.labels.includes("construction"));

  // Quiet check-ins (heartbeat / weekly-empty) may trigger sending an email,
  // but must NOT be counted as watches with updates in the summary header.
  assert.equal(
    rollupUpdatedCount([
      { action: "match", new: 9, queryLabel: "rules" },
      { action: "match", new: 2, queryLabel: "money" },
      { action: "heartbeat", new: 0, queryLabel: "silent daily check-in" },
      { action: "weekly-empty", new: 0, queryLabel: "quiet weekly check-in" },
      { action: "none", new: 0, queryLabel: "quiet daily" },
      { skipped: "weekly", new: 0, queryLabel: "skipped weekly" },
    ]),
    2,
  );
  assert.equal(
    rollupUpdatedCount([
      { action: "heartbeat", new: 0, queryLabel: "only heartbeat" },
      { action: "weekly-empty", new: 0, queryLabel: "only weekly-empty" },
    ]),
    0,
  );
});

test("rollupSubject: multi-watch with matches", () => {
  assert.match(
    rollupSubject({ totalNew: 5, totalForecasts: 0, labels: ["a", "b"] }),
    /5 new — 2 watches/,
  );
  assert.match(
    rollupSubject({ totalNew: 0, totalForecasts: 0, labels: ["a", "b"], quiet: true }),
    /still watching — 2 watches/,
  );
});

test("rollupSubject: catch-up names the last digest date on a multi-watch send", () => {
  const subject = rollupSubject({
    totalNew: 12,
    totalForecasts: 0,
    labels: ["a", "b"],
    watchCount: 2,
    catchUp: true,
    sinceDate: "Aug 5",
  });
  assert.match(subject, /catching up/i);
  assert.match(subject, /12 new/);
  assert.match(subject, /since your last digest on Aug 5/);
  assert.match(subject, /2 watches/);
});

test("rollupSubject: multi-watch account with only one wanting label still says N watches", () => {
  // Production incident shape: 4 active watches, only shelter matched → labels.length === 1.
  // Subject must not collapse to the single-watch form naming only that label.
  const subject = rollupSubject({
    totalNew: 1,
    totalForecasts: 0,
    labels: ["contract money — about “shelter” · awards only"],
    watchCount: 4,
  });
  assert.match(subject, /1 new — 4 watches/);
  assert.doesNotMatch(subject, /shelter/);
});

test("rollupBodySections: keeps quiet and weekly sections, drops errors", () => {
  const body = rollupBodySections([
    { queryLabel: "a", action: "match", new: 1 },
    { queryLabel: "b", action: "none", new: 0 },
    { queryLabel: "c", skipped: "weekly", new: 0 },
    { queryLabel: "d", error: "boom", new: 0 },
  ]);
  assert.equal(body.length, 3);
  assert.deepEqual(body.map((s) => s.queryLabel), ["a", "b", "c"]);
});

test("rollup TOC + quiet one-line helpers", () => {
  assert.equal(rollupSectionAnchorId("Hearings & meetings", 2), "watch-2-hearings-meetings");
  assert.equal(quietRollupSectionLine("Hearings", "no new matches"), "Hearings — no new matches");
  assert.equal(isQuietRollupSection({ new: 0, forecasts: 0 }), true);
  assert.equal(isQuietRollupSection({ new: 2, forecasts: 0 }), false);
  assert.equal(isQuietRollupSection({ skipped: "weekly" }), true);

  const toc = rollupTocEntries([
    { label: "Construction", new: 3, forecasts: 0 },
    { label: "Hearings", new: 0, forecasts: 0 },
    { label: "Weekly park", skipped: "weekly", new: 0 },
  ]);
  assert.equal(toc.length, 3);
  assert.equal(toc[0].quiet, false);
  assert.match(toc[0].statusLabel, /3 new/);
  assert.equal(toc[1].quiet, true);
  assert.equal(toc[1].statusLabel, "no new matches");
  assert.match(toc[2].statusLabel, /weekly/i);
});

test("toRollupDayLogEntry: kind=rollup and sendUnits=1", () => {
  const e = toRollupDayLogEntry({
    sub: "account:ab***",
    emailRedacted: "ab***@ex.com",
    new: 4,
    noticeIds: ["1", "2"],
    sent: true,
    sections: [
      { sub: "sub:1", lens: "money", queryLabel: "x", new: 2, action: "match" },
      { sub: "sub:2", lens: "entity", queryLabel: "y", new: 2, action: "match" },
    ],
  }, { day: "2026-07-31" });
  assert.equal(e.kind, "rollup");
  assert.equal(e.sendUnits, 1);
  assert.equal(e.sent, true);
  assert.equal(e.sections.length, 2);
  assert.equal(e.noticeCount, 4);
});

test("buildDayLog includes rollup entries via toDayLogEntry fallback shape", () => {
  // Single-path daylog still uses toDayLogEntry; rollup uses toRollupDayLogEntry
  // then is pushed into the same entries array by the caller.
  const single = toDayLogEntry({
    sub: "sub:1",
    new: 1,
    noticeIds: ["n1"],
    sent: true,
    action: "match",
    emailRedacted: "a***@b.co",
  }, { day: "2026-07-31" });
  assert.equal(single.kind, "subscription");

  const rollup = toRollupDayLogEntry({
    sub: "account:a***",
    new: 2,
    noticeIds: ["n1", "n2"],
    sent: true,
    emailRedacted: "a***@b.co",
    sections: [],
  }, { day: "2026-07-31" });

  const log = buildDayLog({
    day: "2026-07-31",
    results: [],
  });
  log.entries = [single, rollup];
  assert.equal(log.entries.filter((x) => x.kind === "rollup").length, 1);
  assert.equal(log.entries.filter((x) => x.kind === "subscription").length, 1);
});

test("accountLogId uses the full address so accounts cannot collide", () => {
  assert.equal(accountLogId("alice@example.com"), "account:alice@example.com");
  assert.equal(accountLogId("alicia@example.com"), "account:alicia@example.com");
  assert.match(accountLogId(""), /account:/);
});
