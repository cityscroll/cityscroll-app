import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const noticeRouteSource = readFileSync(new URL("../site/notice_subject_client.mjs", import.meta.url), "utf8");


test("notice detail keeps utility controls separate from the single action rail", () => {
  const showNotice = noticeRouteSource.slice(noticeRouteSource.indexOf("async function showNotice"));
  assert.doesNotMatch(showNotice, /id="nics"/);
  assert.doesNotMatch(showNotice, /noticeParticipation/);
  // How-to-respond leads (after the action rail) without a second set of primary CTAs.
  // buildApply(r,false) hydrates the #napply mount once ensureMoneyHistory() resolves
  // (a cold-import dependency must not be called, or gate Notice readiness, before it
  // does), but the mount point itself is positioned inline, ahead of contract lifecycle.
  assert.match(showNotice, /buildApply\(r,false\)/);
  const applyMountAt = showNotice.indexOf('id="napply"');
  const lifecycleAt = showNotice.indexOf('id="nlifecycle"');
  assert.ok(applyMountAt > 0 && lifecycleAt > applyMountAt, "response path appears before contract lifecycle");
});





