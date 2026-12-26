import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import test from "node:test";

import { alertsHref } from "../site/alerts_context_carry.mjs";
import {
  buildFollowingViewModel,
  canonicalFollowingLens,
  canonicalFollowingScope,
  composeWatchRuleSentence,
  followingPreviewItemHtml,
  followingUrlFromWatch,
  isCitywideWatchScope,
  renderFollowingDocument,
  requestedFollowingTab,
  watchFromFollowingParams,
} from "../site/following_view.mjs";
import { packAttentionCopy } from "../site/watch_templates.mjs";

const templates = JSON.parse(readFileSync(new URL("../site/data/watch_templates.json", import.meta.url), "utf8"));

test("Following renders the public control center and a complete no-JavaScript form flow", () => {
  const view = buildFollowingViewModel({
    lens: "meetings",
    filter: {
      keywords: ["curb"],
      agency: "Transportation",
      borough: "Queens",
      dateWindow: "month",
    },
    frequency: "weekly",
    matchCount: 17,
    previewItems: [
      {
        id: "20260805001",
        title: "Queens curb redesign hearing",
        url: "https://cityscroll.org/#notice/20260805001",
        summary: "Transportation · event 2026-08-12",
      },
    ],
  }, templates);
  const html = renderFollowingDocument(view);
  assert.match(html, /class="ui-filter-chip following-scope-link/);
  assert.match(html, /class="ui-filter-chip following-scope-link on"[^>]*aria-pressed="true"[^>]*data-filter-href=/);
  assert.match(html, /class="ui-constellation-link following-record-link"/);
  const visible = html.replace(/<[^>]+>/g, " ");

  assert.match(html, /<h1[^>]*>Following<\/h1>/);
  assert.match(html, /Your watches/);
  assert.match(html, /Watch sets/);
  assert.match(html, /data-scope-axis="agency"[^>]*>Transportation/);
  assert.match(html, /data-scope-axis="borough"[^>]*>Queens/);
  assert.match(html, /data-scope-count="17"/);
  assert.match(html, /data-preview-id="20260805001"/);
  assert.match(html, /<form[^>]+method="get"[^>]+data-following-preview-form/);
  assert.match(html, /<form[^>]+method="post"[^>]+action="https:\/\/api\.cityscroll\.org\/subscribe"/);
  assert.match(html, /name="filter"[^>]+value="[^"]*curb/);
  assert.match(html, /name="freq"[^>]+value="weekly"/);
  assert.match(html, /following-cadence-card/);
  assert.match(html, /Daily when there are matches/);
  assert.match(html, /Weekly digest/);
  assert.match(html, /data-following-identity-rule/);
  assert.match(html, /Notify me when/);
  assert.match(html, /following-digitem|following-dig-title/);
  assert.doesNotMatch(html, /Click it to start the watch|We send one link first/);
  assert.doesNotMatch(html, /href="https:\/\/cityscroll\.org\/prefs"/);
  assert.doesNotMatch(html, /Email and privacy|Confirm first|double opt-in/i);
  assert.doesNotMatch(html, /href="https:\/\/api\.cityscroll\.org\/following/);
  assert.doesNotMatch(visible, /\b(?:facet|scope)\b|without JavaScript|server-rendered|static-first/i);
  assert.doesNotMatch(visible, /sources and limits|materialization|bounded default|not yet shown|not available/i);
  assert.match(html, /type="module" src="\/app\/following\.mjs"/);
  assert.match(html, /rel="stylesheet" href="\/brand\.css"/);
  assert.match(html, /rel="stylesheet" href="\/civic-documents\.css"/);
  assert.doesNotMatch(html, /<style>/);
  assert.doesNotMatch(html, /#f5f0e6|#7a1f1f|Georgia/);
  assert.match(html, /class="document-brand brand-lockup home"/);
});

test("Following demo permalinks prove the compact create journey", () => {
  const manifest = JSON.parse(readFileSync(new URL("../site/demo/demo-links.json", import.meta.url), "utf8"));
  const html = renderFollowingDocument(buildFollowingViewModel({}, templates));
  const builder = manifest.entries.find((entry) => entry.id === "alerts-builder");
  const carry = manifest.entries.find((entry) => entry.id === "alerts-context-carry-notice");
  assert.ok(builder && carry);
  assert.equal(builder.expectations.visible[1].selector, '[data-following-panel="create"]');
  assert.match(html, /data-following-panel="create"/);
  assert.match(html, /Follow what you care about/);
  assert.match(html, /data-following-choice-boundary/);
  assert.doesNotMatch(html, /data-following-subscribe-panel/);
  assert.equal(carry.expectations.visible[1].text, "Preview matches");
});

test("Following create flow presents preview-first CTA text", () => {
  const html = renderFollowingDocument(buildFollowingViewModel({}, templates));

  assert.match(html, /<button[^>]*class="following-form-action-preview"[^>]*>Preview matches<\/button>/);
  assert.doesNotMatch(html, /<button[^>]*>Create this watch<\/button>/);
  assert.match(html, /data-following-journey="choose"/);
  assert.doesNotMatch(html, /data-following-subscribe-form/);
  assert.match(html, /class="following-refinements"/);
  assert.match(html, /<summary[^>]*>Narrow it down<\/summary>/);
});

test("Following requested flow keeps one rule sentence and no confirmation step", () => {
  const html = renderFollowingDocument(buildFollowingViewModel({
    lens: "meetings",
    filter: { keywords: ["curb"] },
    requested: true,
  }, templates));

  assert.equal((html.match(/Notify me when/g) || []).length, 1);
  assert.doesNotMatch(html, /following-confirm-note|We send one link first|Click it to start the watch/);
  assert.match(html, /<button[^>]*>Update matches<\/button>/);
});

test("Following requested watch surface exposes create-watch submit state with summary", () => {
  const requestedHtml = renderFollowingDocument(buildFollowingViewModel({
    lens: "meetings",
    filter: {
      keywords: ["curb"],
      borough: "Queens",
      agency: "Transportation",
    },
    requested: true,
    frequency: "daily",
    matchCount: 7,
  }, templates));

  assert.match(requestedHtml, /<h2 id="following-subscribe-heading"[^>]*>Create this watch<\/h2>/);
  assert.match(requestedHtml, /<form[^>]+method="post"[^>]+data-following-subscribe-form/);
  assert.match(requestedHtml, /name="freq" value="daily"/);
  assert.match(requestedHtml, /name="email"/);
  assert.match(requestedHtml, /Notify me when new hearings and meetings mentioning/);
  assert.match(requestedHtml, /Notify me when new hearings and meetings mentioning 'curb' from Transportation are published in Queens\./);
  assert.match(requestedHtml, /data-following-preview-status/);
});

test("Following topic-place scope is shown as explicit one-line sections", () => {
  const html = renderFollowingDocument(buildFollowingViewModel({
    lens: "land",
    filter: { borough: "Queens" },
  }, templates));

  assert.match(html, /What do you want to follow\?/);
  assert.match(html, /Where\?/);
  assert.match(html, /Any place \/ borough/);
  assert.match(html, /<p class="following-scope-rail-label">Topic<\/p>/);
  assert.match(html, /<p class="following-scope-rail-label">Any place \/ borough<\/p>/);
});

test("Following names and guards the City Council District control", () => {
  const moneyHtml = renderFollowingDocument(buildFollowingViewModel({ lens: "money", filter: {} }, templates));
  assert.match(moneyHtml, /data-following-council-field hidden/);

  const districtHtml = renderFollowingDocument(buildFollowingViewModel({
    lens: "district",
    filter: { councilDistrict: "3" },
  }, templates));
  assert.match(districtHtml, /data-following-council-field>/);
  assert.match(districtHtml, /City Council District \(1–51\)/);
  assert.match(districtHtml, /Not a Community Board\. Boards are 1–18 in each borough; City Council Districts are 1–51 citywide\./);
  assert.match(districtHtml, /Notify me for City Council District 3, weekly digest\./);
});

test("Following keeps Community Board selection distinct and names the board", () => {
  const html = renderFollowingDocument(buildFollowingViewModel({
    lens: "meetings",
    filter: { communityBoard: "community-board:manhattan-cb-07" },
  }, templates));
  assert.match(html, /data-following-community-board-field>/);
  assert.match(html, /Community Board/);
  assert.match(html, /Manhattan Community Board 7/);
  assert.match(html, /Notify me when meetings for Manhattan Community Board 7 are published\./);
  assert.match(html, /\/near-you\/\?v=0&amp;lens=meetings&amp;boro=Manhattan&amp;cd=M07&amp;level=community_district&amp;id=M07&amp;parent=Manhattan/);
  assert.match(html, /data-following-lens="meetings"/);
});

test("Following board picker requires borough and serializes the exact board identity", () => {
  const parsed = watchFromFollowingParams(new URLSearchParams(
    "lens=meetings&boardBorough=Manhattan&boardNumber=7",
  ));
  assert.equal(parsed.filter.communityBoard, "community-board:manhattan-cb-07");
  const bare = watchFromFollowingParams(new URLSearchParams(
    "lens=meetings&boardNumber=7",
  ));
  assert.equal(bare.filter.communityBoard, undefined);
});

test("Following has a useful server-rendered empty state before personalization", () => {
  const html = renderFollowingDocument(buildFollowingViewModel({}, templates));

  assert.match(html, /data-personal-watch-list/);
  assert.match(html, /data-personal-state="unrecognized"/);
  assert.match(html, /Open a CityScroll email to see your watches/);
  assert.match(html, /data-following-create-recovery/);
  assert.match(
    html,
    /Save a topic, place, agency, or keyword\. We email matching public records when they appear\./,
  );
  assert.doesNotMatch(html, /Pick a topic or place to see matches|Pick a topic or place/);
  assert.doesNotMatch(html, /Choose a topic or place|Preview your filters first|Monday note even when nothing is new/);
});

test("Following leads with create flow; saved watches are secondary", () => {
  const empty = renderFollowingDocument(buildFollowingViewModel({}, templates));
  const createEmpty = empty.indexOf('id="create"');
  const personalEmpty = empty.indexOf('id="your-following"');
  const packsEmpty = empty.indexOf('id="packs"');
  assert.ok(
    createEmpty > 0 && personalEmpty > createEmpty && packsEmpty > personalEmpty,
    `empty order create=${createEmpty} personal=${personalEmpty} packs=${packsEmpty}`,
  );
  assert.match(empty, /data-following-layout="browse"/);
  assert.match(empty, /data-following-topic-scope/);
  assert.match(empty, /data-following-place-scope/);
  assert.doesNotMatch(empty, /<select name="lens"/);
  assert.doesNotMatch(empty, /<label>Borough<select name="boro"/);

  const createView = buildFollowingViewModel({
    lens: "mandates",
    filter: { agency_id: "parks-and-recreation", agency: "Parks and Recreation" },
    frequency: "weekly",
    requested: true,
    matchCount: 2,
    previewItems: [{ id: "m1", title: "Mandate row", url: "/agencies/parks-and-recreation/" }],
  }, templates);
  const midCreate = renderFollowingDocument(createView);
  const createMid = midCreate.indexOf('id="create"');
  const personalMid = midCreate.indexOf('id="your-following"');
  const workspace = midCreate.indexOf("data-following-workspace");
  assert.ok(
    createMid > 0 && workspace > createMid && personalMid > workspace,
    `mid-create order create=${createMid} workspace=${workspace} personal=${personalMid}`,
  );
  assert.match(midCreate, /data-following-layout="create-first"/);
  assert.match(midCreate, /data-following-personal-mode="demoted"/);
  assert.match(midCreate, /following-personal-details/);
  assert.match(midCreate, /name="lens"[^>]+value="mandates"/);
  assert.doesNotMatch(midCreate, /All your watches|Save a set of filters once|Monitor packs|District digests|One digest/);
  assert.doesNotMatch(midCreate, /Saved filters|What this watch follows|preview and each email use these same terms/i);
});

test("Following accepts legacy obligations lens and emits canonical mandates", () => {
  assert.equal(canonicalFollowingLens("obligations"), "mandates");
  assert.equal(canonicalFollowingLens("mandates"), "mandates");
  const parsed = watchFromFollowingParams(
    new URLSearchParams({
      lens: "obligations",
      filter: JSON.stringify({ agency_id: "parks-and-recreation", agency: "Parks and Recreation" }),
      freq: "weekly",
    }),
  );
  assert.equal(parsed.lens, "mandates");
  assert.equal(parsed.requested, true);
  const url = new URL(followingUrlFromWatch(parsed, { frequency: "weekly" }));
  assert.equal(url.searchParams.get("lens"), "mandates");
  assert.doesNotMatch(url.search, /lens=obligations/);
  const html = renderFollowingDocument(buildFollowingViewModel(parsed, templates));
  assert.match(html, /name="lens"[^>]+value="mandates"/);
  assert.match(html, /aria-pressed="true"[^>]*data-following-scope-value="mandates"/);
});

test("Following round-trips an exact mandate_id watch scope", () => {
  const filter = {
    agency_id: "homeless-services",
    agency: "Homeless Services",
    mandate_id: "66056-006",
  };
  const href = followingUrlFromWatch({ lens: "mandates", filter }, { frequency: "daily" });
  const parsed = watchFromFollowingParams(new URL(href).searchParams);
  assert.equal(parsed.lens, "mandates");
  assert.equal(parsed.frequency, "daily");
  assert.equal(parsed.filter.mandate_id, "66056-006");
  assert.equal(parsed.filter.agency_id, "homeless-services");
  const view = buildFollowingViewModel({
    ...parsed,
    requested: true,
    previewItems: [{
      id: "obligation:66056-006:2021-12-07",
      title: "Renegotiate shelter contracts",
      url: "/agencies/homeless-services/",
    }],
  }, templates);
  assert.ok(view.scopeSummary.some((chip) => chip.label === "66056-006" || /66056-006/.test(chip.label)));
  const html = renderFollowingDocument(view);
  assert.match(html, /name="lens"[^>]+value="mandates"/);
  assert.match(html, /66056-006/);
});

test("Following gives every visible heading a distinct navigation label", () => {
  const html = renderFollowingDocument(buildFollowingViewModel({}, templates));
  const headings = [...html.matchAll(/<h[1-3](?:\s[^>]*)?>([^<]+)<\/h[1-3]>/g)]
    .map((match) => match[1].trim());
  const duplicates = [...new Set(headings.filter((heading, index) => headings.indexOf(heading) !== index))];

  assert.deepEqual(duplicates, []);
});

test("contextual watch links open the server-rendered Following preview with the source-list count", () => {
  const href = alertsHref({
    lens: "meetings",
    filter: { agency: "Transportation", borough: "Queens" },
  }, { matchCount: 17, freq: "weekly" });
  const url = new URL(href);

  assert.equal(url.origin, "https://cityscroll.org");
  assert.equal(url.pathname, "/following");
  assert.equal(url.searchParams.get("lens"), "meetings");
  assert.equal(url.searchParams.get("count"), "17");
  assert.equal(url.searchParams.get("freq"), "weekly");
});

test("Following owns its enhancement island and unrelated routes do not load alerts.mjs", () => {
  const loader = readFileSync(new URL("../site/app/main.mjs", import.meta.url), "utf8");
  const following = readFileSync(new URL("../site/following/index.html", import.meta.url), "utf8");
  const home = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
  const people = readFileSync(new URL("../site/app/staffing.mjs", import.meta.url), "utf8");

  assert.doesNotMatch(loader, /import\("\.\/alerts\.mjs"\)/);
  assert.doesNotMatch(home, /app\/alerts\.mjs/);
  assert.match(following, /app\/following\.mjs/);
  assert.match(home, /href="\/following\/"[^>]*>[^<]*<strong[^>]*>Following/);
  assert.doesNotMatch(people, /location\.hash\s*=\s*carry\.alertsHref/);
});

test("Following cold transfer stays below the existing static-first ceiling", () => {
  const files = [
    "../site/following/index.html",
    "../site/app/following.mjs",
    "../site/scope_v0.mjs",
  ];
  const bytes = files.reduce((sum, path) => sum + gzipSync(readFileSync(new URL(path, import.meta.url))).length, 0);
  assert.ok(bytes <= 455_000, `Following cold transfer ${bytes} exceeds 455,000 bytes`);
});

test("composeWatchRuleSentence makes refine conjunction visible", () => {
  assert.equal(
    composeWatchRuleSentence("money", {
      keywords: ["housing"],
      agency: "Parks",
      borough: "Brooklyn",
    }),
    "Notify me when new contracts mentioning 'housing' from Parks are published in Brooklyn.",
  );
  assert.equal(
    composeWatchRuleSentence("money", {}),
    "Notify me when new contracts are published citywide.",
  );
  assert.equal(
    composeWatchRuleSentence("money", { procurement_id: "procurement:contract:CT101520271400806" }),
    "Notify me when this contract has a new public record.",
  );
  assert.equal(
    composeWatchRuleSentence("entity", { kind: "vendor", name: "BILLIG LAW PC" }),
    "Notify me when public records name the vendor BILLIG LAW PC.",
  );
  assert.equal(isCitywideWatchScope({ keywords: ["housing"] }), true);
  assert.equal(isCitywideWatchScope({ borough: "Queens" }), false);
  const citywideDaily = buildFollowingViewModel({
    lens: "money",
    filter: { keywords: ["housing"] },
    frequency: "daily",
    requested: true,
    matchCount: 0,
  }, templates);
  const citywideHtml = renderFollowingDocument(citywideDaily);
  assert.doesNotMatch(citywideHtml, /covers the whole city|Pick a place or choose weekly to cut noise/);
  assert.doesNotMatch(citywideHtml, /No new matches means no email\. That is on purpose\./);
  assert.doesNotMatch(citywideHtml, /data-msg-citywide-daily-warn|data-following-citywide-warn/);
});

test("Following preview items use digItem-shaped phase, next step, and deep link", () => {
  const html = followingPreviewItemHtml({
    id: "20260805001",
    title: "Queens curb redesign hearing",
    url: "https://cityscroll.org/notices/20260805001",
    summary: "Transportation · event 2026-08-12",
    phase: "Hearing / meeting",
    nextStep: "Event 2026-08-12",
  });
  assert.match(html, /following-digitem/);
  assert.match(html, /following-dig-phase[^>]*>Hearing \/ meeting/);
  assert.match(html, /Next step:/);
  assert.match(html, /Open on CityScroll/);
  const empty = renderFollowingDocument(buildFollowingViewModel({
    lens: "money",
    filter: { keywords: ["zzz-no-match"] },
    requested: true,
    matchCount: 0,
    previewItems: [],
  }, templates));
  assert.match(empty, /No matches now — still watch for new/);
});

test("Following pack cards explain rollup attention cost before commit", () => {
  const html = renderFollowingDocument(buildFollowingViewModel({}, templates));
  assert.match(html, /data-pack-attention/);
  assert.match(html, /one weekly email with \d+ sections/);
  assert.match(html, /Sample subject line: CityScroll: still watching/);
  const attention = packAttentionCopy({
    title: "Demo",
    watches: [{ label: "A" }, { label: "B" }],
  }, { frequency: "weekly" });
  assert.equal(attention.watchCount, 2);
  assert.match(attention.summary, /makes 2 watches\. You get one weekly email with 2 sections/);
  assert.equal(attention.sampleSubject, "CityScroll: still watching — 2 watches");
});

test("Following exposes surface tabs for manage-first promotion", () => {
  const html = renderFollowingDocument(buildFollowingViewModel({}, templates));
  assert.match(html, /data-following-tabs/);
  assert.match(html, /data-following-tab="watches"/);
  assert.match(html, /data-following-tab="create"/);
  assert.match(html, /data-following-personal-mode=/);
});

test("topic and place chips stay on Create a watch when existing watches would promote", () => {
  const landing = renderFollowingDocument(buildFollowingViewModel({}, templates));
  const topicHref = landing.match(
    /data-following-scope-axis="topic"[^>]*data-following-scope-value="mandates"[^>]*data-filter-href="([^"]+)"/,
  )?.[1];
  assert.ok(topicHref, "Mandates topic chip must publish a shareable href");
  const topicUrl = new URL(topicHref.replaceAll("&amp;", "&"));
  assert.equal(topicUrl.searchParams.get("lens"), "mandates");
  assert.equal(topicUrl.searchParams.get("filter"), "{}");
  assert.equal(topicUrl.searchParams.get("freq"), "daily");
  assert.equal(topicUrl.searchParams.get("step"), "choose");

  // Same URL the captain hit: existing watches make promotePersonalWhenWatches
  // reset with fallback "watches". The chip must still keep Create active.
  assert.equal(
    requestedFollowingTab({ search: topicUrl.search, hash: topicUrl.hash }, "watches"),
    "create",
    "empty-filter topic click must not bounce to Your watches",
  );

  const midCreate = renderFollowingDocument(buildFollowingViewModel({
    lens: "mandates",
    filter: {},
    frequency: "daily",
  }, templates));
  const placeHref = midCreate.match(
    /data-following-scope-axis="place"[^>]*data-following-scope-value="Queens"[^>]*data-filter-href="([^"]+)"/,
  )?.[1];
  assert.ok(placeHref, "Queens place chip must publish a shareable href");
  const placeUrl = new URL(placeHref.replaceAll("&amp;", "&"));
  assert.equal(placeUrl.searchParams.get("lens"), "mandates");
  assert.match(placeUrl.searchParams.get("filter") || "", /Queens/);
  assert.equal(
    requestedFollowingTab({ search: placeUrl.search, hash: placeUrl.hash }, "watches"),
    "create",
    "place click after a topic must stay in Create a watch",
  );

  // Zero existing watches: same URLs stay in create via the create fallback.
  assert.equal(requestedFollowingTab({ search: topicUrl.search }, "create"), "create");

  // Deep links to the other two tabs still win over a create-flow query.
  assert.equal(requestedFollowingTab({ search: "", hash: "#your-following" }, "create"), "watches");
  assert.equal(requestedFollowingTab({ search: "?tab=watches" }, "create"), "watches");
  assert.equal(requestedFollowingTab({ search: "?tab=packs" }, "create"), "packs");
  assert.equal(requestedFollowingTab({ search: "?tab=create" }, "watches"), "create");
  assert.equal(
    requestedFollowingTab({ search: topicUrl.search, hash: "#your-following" }, "create"),
    "watches",
  );
  // Bare /following with saved watches still opens Your watches.
  assert.equal(requestedFollowingTab({ search: "", hash: "" }, "watches"), "watches");
});

test("compact Following create journey reaches a Brooklyn rezoning preview with fewer first-page decisions", () => {
  const empty = renderFollowingDocument(buildFollowingViewModel({}, templates));
  assert.match(empty, /data-following-journey="choose"/);
  assert.match(empty, /data-following-primary-start/);
  assert.match(empty, /<summary>More topics<\/summary>/);
  assert.match(empty, /<summary>Need a starting point\?<\/summary>/);
  assert.match(empty, /data-following-suggestions-disclosure>/);
  assert.match(empty, /data-following-packs-disclosure/);
  assert.doesNotMatch(empty, /following-cadence-card/);
  assert.doesNotMatch(empty, /data-following-subscribe-form/);
  assert.doesNotMatch(empty, /name="email"/);
  assert.match(empty, /class="following-form-action-preview"[^>]*>Preview matches<\/button>/);
  assert.doesNotMatch(empty, /data-following-next-action/);

  const zoningHref = empty.match(
    /data-following-scope-value="land"[^>]*data-filter-href="([^"]+)"/,
  )?.[1];
  assert.ok(zoningHref, "Zoning must stay on the compact topic rail");
  const zoningUrl = new URL(zoningHref.replaceAll("&amp;", "&"));
  assert.equal(zoningUrl.searchParams.get("lens"), "land");
  assert.equal(zoningUrl.searchParams.get("step"), "choose");
  const zoning = watchFromFollowingParams(zoningUrl.searchParams);
  assert.equal(zoning.requested, false);
  assert.equal(zoning.lens, "land");

  const zoningHtml = renderFollowingDocument(buildFollowingViewModel(zoning, templates));
  assert.match(zoningHtml, /data-following-journey="choose"/);
  assert.doesNotMatch(zoningHtml, /data-following-subscribe-form/);
  const brooklynHref = zoningHtml.match(
    /data-following-scope-value="Brooklyn"[^>]*data-filter-href="([^"]+)"/,
  )?.[1];
  assert.ok(brooklynHref, "Brooklyn must remain a place choice after Zoning");
  const brooklyn = watchFromFollowingParams(new URL(brooklynHref.replaceAll("&amp;", "&")).searchParams);
  assert.equal(brooklyn.requested, false);
  assert.equal(brooklyn.filter.boro, "Brooklyn");

  const preview = watchFromFollowingParams(new URLSearchParams({
    lens: "land",
    boro: "Brooklyn",
    q: "rezoning",
    freq: "weekly",
  }));
  assert.equal(preview.requested, true);
  assert.deepEqual(canonicalFollowingScope(preview), {
    lens: "land",
    filter: { boro: "Brooklyn", keywords: ["rezoning"] },
  });
  const previewHtml = renderFollowingDocument(buildFollowingViewModel({
    ...preview,
    matchCount: 3,
    previewItems: [{ id: "2026K0123", title: "Brooklyn rezoning", url: "/browse/zoning/" }],
  }, templates));
  assert.match(previewHtml, /data-following-journey="preview"/);
  assert.match(previewHtml, /data-following-subscribe-form/);
  assert.match(previewHtml, /name="email"/);
  assert.match(previewHtml, /following-cadence-card/);
  assert.match(previewHtml, /<button[^>]*>Create watch<\/button>/);
  assert.match(previewHtml, /data-preview-id="2026K0123"/);
  assert.doesNotMatch(previewHtml, /data-following-suggestions/);
});
