// Homepage noise-reduction + Following entry (site owner priority change).
// Masthead → Following entry → category tabs → content. No edition strip, no scenario grid.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  HOME_FOLLOWING_ONBOARDING_HREF,
  homeFollowingEntryHref,
} from "../site/home_following_entry.mjs";
import { canonicalFollowingScope, watchFromFollowingParams } from "../site/following_view.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const i18n = readFileSync(join(ROOT, "site/i18n.js"), "utf8");

test("i18n carries homepage CTA keys in English", () => {
  for (const key of [
    "home_cta_prompt", "home_cta_submit", "home_cta_topics", "home_cta_open_watches",
    "home_cta_active_now", "lang_switcher_label",
  ]) {
    assert.match(i18n, new RegExp(`${key}\\s*:`));
  }
  assert.match(i18n, /home_cta_prompt:\s*"New NYC contracts and RFPs by email every Monday\."/);
  assert.match(i18n, /home_cta_submit:\s*"Get weekly updates"/);
  assert.match(i18n, /home_cta_topics:\s*"Choose what to follow"/);
  assert.match(i18n, /home_cta_open_watches:\s*"Open your alerts"/);
});

test("homepage Following entry is generic onboarding without an email", () => {
  assert.equal(homeFollowingEntryHref(), HOME_FOLLOWING_ONBOARDING_HREF);
  assert.equal(homeFollowingEntryHref({}), HOME_FOLLOWING_ONBOARDING_HREF);
  assert.equal(homeFollowingEntryHref({ email: "reader@example.com" }), HOME_FOLLOWING_ONBOARDING_HREF);
  assert.equal(homeFollowingEntryHref({ lens: "money", filter: {} }), HOME_FOLLOWING_ONBOARDING_HREF);
  assert.doesNotMatch(HOME_FOLLOWING_ONBOARDING_HREF, /email=/);
  const watch = watchFromFollowingParams(new URL(HOME_FOLLOWING_ONBOARDING_HREF, "https://cityscroll.org").searchParams);
  assert.equal(watch.onboarding, true);
  assert.equal(watch.requested, false);
});

test("validated homepage context deep-links into the canonical Following scope", () => {
  const topic = homeFollowingEntryHref({ lens: "money", filter: { keywords: ["elevator"] } });
  const place = homeFollowingEntryHref({
    lens: "meetings",
    filter: { keywords: ["curb"], borough: "Queens" },
  });
  const agency = homeFollowingEntryHref({
    lens: "rules",
    filter: { agency: "Housing Preservation and Development" },
  });
  const record = homeFollowingEntryHref({
    lens: "meetings",
    filter: { agency: "Transportation" },
    noticeId: "20260716009",
  });
  const topicWatch = watchFromFollowingParams(new URL(topic, "https://cityscroll.org").searchParams);
  assert.deepEqual(
    canonicalFollowingScope(topicWatch),
    canonicalFollowingScope({ lens: "money", filter: { keywords: ["elevator"] } }),
  );
  const placeWatch = watchFromFollowingParams(new URL(place, "https://cityscroll.org").searchParams);
  assert.deepEqual(
    canonicalFollowingScope(placeWatch),
    canonicalFollowingScope({ lens: "meetings", filter: { keywords: ["curb"], borough: "Queens" } }),
  );
  const agencyWatch = watchFromFollowingParams(new URL(agency, "https://cityscroll.org").searchParams);
  assert.equal(agencyWatch.lens, "rules");
  assert.equal(agencyWatch.filter.agency, "Housing Preservation and Development");
  const recordWatch = watchFromFollowingParams(new URL(record, "https://cityscroll.org").searchParams);
  assert.equal(recordWatch.noticeId, "20260716009");
  assert.match(record, /notice=20260716009/);
  assert.doesNotMatch(record, /email=/);
});

test("invalid homepage context falls back to generic Following onboarding", () => {
  assert.equal(homeFollowingEntryHref({ lens: "not-a-lens", filter: { keywords: ["housing"] } }), HOME_FOLLOWING_ONBOARDING_HREF);
  assert.equal(homeFollowingEntryHref({ utm: "ad", foo: "bar" }), HOME_FOLLOWING_ONBOARDING_HREF);
  assert.equal(homeFollowingEntryHref({ lens: "money", noticeId: "!!" }), HOME_FOLLOWING_ONBOARDING_HREF);
  const scoped = homeFollowingEntryHref({
    lens: "money",
    filter: { keywords: ["elevator"] },
    email: "reader@example.com",
  });
  assert.doesNotMatch(scoped, /email=/);
  assert.notEqual(scoped, HOME_FOLLOWING_ONBOARDING_HREF);
});
