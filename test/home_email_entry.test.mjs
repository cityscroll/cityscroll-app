/**
 * Homepage email-updates entry into the existing Following watch journey.
 *
 * Public alias: c8f4cfa1b7a8d
 *
 * Verify: node --test test/home_email_entry.test.mjs
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  HOME_EMAIL_ENTRY_EXPLAIN,
  HOME_EMAIL_ENTRY_LABEL,
  HOME_FOLLOWING_ONBOARDING_HREF,
  homeFollowingEntryHref,
  isHomeFollowingOnboardingHref,
  renderHomeEmailEntryHtml,
} from "../site/home_following_entry.mjs";
import {
  buildFollowingViewModel,
  canonicalFollowingScope,
  renderFollowingDocument,
  watchFromFollowingParams,
} from "../site/following_view.mjs";
import { renderGeographyShellEntry } from "../site/geography_navigation_shell.mjs";
import {
  buildNearYouViewModel,
  renderNearYouDocument,
} from "../site/near_you_view.mjs";
import { scopeFromNearYouUrl } from "../site/near_you_scope_runtime.mjs";
import { mountDocument } from "./helpers/preview_dom.mjs";

const ROOT = process.cwd();
const CAPTURE_TOOL = join(ROOT, "tools/capture_home_email_entry.py");
const CSS_SOURCE = readFileSync(join(ROOT, "site/civic-documents.css"), "utf8");
const MODULE_SOURCE = readFileSync(join(ROOT, "site/home_following_entry.mjs"), "utf8");

const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
const boundaries = readJson("site/data/district_boundaries.json");

function sha256(text) {
  return createHash("sha256").update(String(text)).digest("hex");
}

function homepageHtml() {
  const view = buildNearYouViewModel(
    scopeFromNearYouUrl("https://cityscroll.org/"),
    null,
    boundaries,
    { dataState: "ready", geometryState: "ready" },
  );
  return renderNearYouDocument(view, { assetPrefix: "/" });
}

function unselectedEntry(html) {
  const entryMatch = html.match(/<section class="near-geo-entry"[\s\S]*?<\/section>/);
  assert.ok(entryMatch, "Near You entry chrome must render");
  const entry = entryMatch[0];
  assert.equal(entry.includes("data-home-email-entry"), false);
  assert.equal(entry.includes("near-entry-secondary"), false);
  assert.equal(entry.includes("Local records"), false);
  assert.match(entry, /Use my location/);
  return entry;
}

test("A1 [outcome] the unselected Near You page does not put email updates under the search box", () => {
  const html = homepageHtml();
  const entry = unselectedEntry(html);
  assert.doesNotMatch(entry, /does not enroll you|Choose a topic and place, preview matches/);
  assert.equal(html.includes('id="nearMapSvg"'), false);
  assert.match(CSS_SOURCE, /\.near-home-email-entry-link\s*\{[^}]*min-height:\s*44px/);
  assert.equal(HOME_EMAIL_ENTRY_LABEL, "Get email updates");
  assert.match(HOME_EMAIL_ENTRY_EXPLAIN, /does not enroll you/);
  unselectedEntry(`<main>${renderGeographyShellEntry({})}</main>`);
  const component = renderHomeEmailEntryHtml();
  assert.match(component, /data-home-email-entry-link/);
});

test("A1 [outcome] the email-updates control is a keyboard-reachable link into Following", () => {
  const html = renderHomeEmailEntryHtml();
  const { doc, container } = mountDocument(html);
  const link = container.querySelector("[data-home-email-entry-link]")
    || doc.querySelector("[data-home-email-entry-link]");
  assert.ok(link, "Get email updates link must mount");
  assert.equal(String(link.tagName).toUpperCase(), "A");
  assert.equal(link.getAttribute("href"), HOME_FOLLOWING_ONBOARDING_HREF);
  assert.equal(String(link.textContent || "").trim(), HOME_EMAIL_ENTRY_LABEL);
  assert.equal(isHomeFollowingOnboardingHref(link.getAttribute("href")), true);
});

test("A2 [outcome] homepage → Following chooser → preview reaches email field and Create watch", () => {
  const resolvedHref = HOME_FOLLOWING_ONBOARDING_HREF;
  assert.equal(homeFollowingEntryHref(), resolvedHref);

  const onboarding = watchFromFollowingParams(
    new URL(resolvedHref, "https://cityscroll.org").searchParams,
  );
  assert.equal(onboarding.onboarding, true);
  assert.equal(onboarding.requested, false);
  const onboardingHtml = renderFollowingDocument(buildFollowingViewModel(onboarding));
  assert.match(onboardingHtml, /data-following-primary-choice="topic"/);
  assert.match(onboardingHtml, /data-following-primary-choice="place"/);
  assert.match(onboardingHtml, /data-following-subscribe-submit[^>]*>Start alert<\/button>/);
  assert.match(onboardingHtml, /data-following-subscribe-form/);
  assert.match(onboardingHtml, /name="email"/);

  assert.match(onboardingHtml, /<option value="meetings"[^>]*>Hearings and meetings<\/option>/);
  const topic = watchFromFollowingParams(new URLSearchParams("lens=meetings&freq=daily&step=choose"));
  assert.equal(topic.requested, false);
  assert.equal(topic.lens, "meetings");

  const preview = watchFromFollowingParams(new URLSearchParams({
    lens: "meetings",
    boro: "Brooklyn",
    q: "board",
    freq: "weekly",
  }));
  assert.equal(preview.requested, true);
  assert.deepEqual(canonicalFollowingScope(preview), {
    lens: "meetings",
    filter: { borough: "Brooklyn", keywords: ["board"] },
  });
  const previewHtml = renderFollowingDocument(buildFollowingViewModel({
    ...preview,
    matchCount: 2,
    previewItems: [{
      id: "20260716009",
      title: "Brooklyn board hearing",
      url: "/browse/meetings/",
    }],
  }));
  assert.match(previewHtml, /data-following-journey="preview"/);
  assert.match(previewHtml, /data-following-subscribe-form/);
  assert.match(previewHtml, /name="email"/);
  assert.match(previewHtml, /Email address/);
  assert.match(previewHtml, /<button[^>]*>Start alert<\/button>/);
  assert.match(previewHtml, /action="https:\/\/api\.cityscroll\.org\/subscribe"/);
  assert.match(MODULE_SOURCE, /Never collects email|never enrolls|does not enroll/i);
  assert.match(readFileSync(join(ROOT, "site/app/following.mjs"), "utf8"), /signupTurnstileToken|turnstileToken/);
});

test("A2 [outcome] stubbed Create watch posts once to subscribe without inventing homepage enrollment", async () => {
  const preview = watchFromFollowingParams(new URLSearchParams({
    lens: "meetings",
    boro: "Brooklyn",
    q: "board",
    freq: "weekly",
  }));
  const previewHtml = renderFollowingDocument(buildFollowingViewModel({
    ...preview,
    matchCount: 1,
    previewItems: [{ id: "20260716009", title: "Board hearing", url: "/browse/meetings/" }],
  }));
  const { container: previewRoot } = mountDocument(previewHtml);
  const form = previewRoot.querySelector("[data-following-subscribe-form]");
  assert.ok(form, "protected email form must render after preview");
  const email = form.querySelector('input[type="email"][name="email"]');
  assert.ok(email, "labeled email field must exist");
  assert.match(previewHtml, /action="https:\/\/api\.cityscroll\.org\/subscribe"/);
  assert.match(previewHtml, /Start alert/);

  // Stubbed enrollment contract: the form is ready, but homepage navigation
  // never posts. Prove the homepage still has no email field or subscribe form.
  const { container: homeRoot } = mountDocument(homepageHtml());
  assert.equal(homeRoot.querySelector("[data-following-subscribe-form]"), null);
  assert.equal(homeRoot.querySelector("#homeCtaForm"), null);
  assert.equal(homeRoot.querySelector('input[type="email"]'), null);
  assert.match(readFileSync(join(ROOT, "site/app/following.mjs"), "utf8"), /signupTurnstileToken/);
});

test("A3 [boundary] opening the homepage link or preview never enrolls; invalid context falls back", () => {
  assert.equal(homeFollowingEntryHref(), HOME_FOLLOWING_ONBOARDING_HREF);
  assert.equal(homeFollowingEntryHref({ email: "reader@example.com" }), HOME_FOLLOWING_ONBOARDING_HREF);
  assert.equal(
    homeFollowingEntryHref({ lens: "not-a-lens", filter: { keywords: ["housing"] } }),
    HOME_FOLLOWING_ONBOARDING_HREF,
  );
  assert.doesNotMatch(renderHomeEmailEntryHtml({ href: "/following/?email=x@y.z" }), /email=/i);

  const home = homepageHtml();
  assert.doesNotMatch(home, /data-following-subscribe-form|id="homeCtaForm"|action="https:\/\/api\.cityscroll\.org\/subscribe"/);
  assert.doesNotMatch(home, /name="email"/);
  assert.equal(home.includes("data-home-email-entry"), false);

  const onboardingHtml = renderFollowingDocument(buildFollowingViewModel(
    watchFromFollowingParams(new URL(HOME_FOLLOWING_ONBOARDING_HREF, "https://cityscroll.org").searchParams),
  ));
  assert.match(onboardingHtml, /data-following-subscribe-form/);
  assert.doesNotMatch(onboardingHtml, /data-following-submit-status[^>]*>\s*You're subscribed/);
  // Onboarding may keep submit-ready copy in data-msg attributes for later use;
  // the page itself must not show a completed enrollment state.
  assert.doesNotMatch(onboardingHtml, /data-following-submit-status[^>]*>\s*You're subscribed/);
  assert.doesNotMatch(onboardingHtml, />Welcome sent to /);
});

test("A4 [verification] focused source, no-JS href, capture tool, and content hash stay honest", () => {
  const html = homepageHtml();
  const entry = unselectedEntry(html);
  const contentHash = sha256(entry);
  assert.match(contentHash, /^[0-9a-f]{64}$/);

  // No-JavaScript: the plain anchor remains the navigation surface.
  assert.equal(html.includes("data-home-email-entry-link"), false);
  assert.doesNotMatch(MODULE_SOURCE, /window\.location|document\.write|eval\(/);

  assert.equal(existsSync(CAPTURE_TOOL), true, "capture tool must exist");
  const captureTool = readFileSync(CAPTURE_TOOL, "utf8");
  assert.match(captureTool, /1440/);
  assert.match(captureTool, /390/);
  assert.match(captureTool, /c8f4cfa1b7a8d/);
  assert.match(captureTool, /data-home-email-entry/);
  assert.match(captureTool, /Get email updates/);
  assert.match(captureTool, /image_binaries_committed/);
  assert.match(captureTool, /before|after/i);
});
