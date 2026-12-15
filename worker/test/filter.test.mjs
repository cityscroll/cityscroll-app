// Pure unit tests for the lens-aware /nl sanitizer. No network, no API key — `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitize, LENSES, MAX_INPUT, MAX_CALLS_PER_DAY, encodeWatchFilter, prepareWatchFilter } from "../src/lib/filter.mjs";

test("money: canonical construction example normalizes", () => {
  const out = sanitize("money", {
    keywords: ["Affordable Housing", "Construction", "", "  x  ", "y", "z"],
    minAmount: 500000, months: 3, excludeSpecial: true, agency: null,
  });
  assert.deepEqual(out.keywords, ["affordable housing", "construction", "x", "y"]); // lowercased, trimmed, blanks dropped, capped at 4
  assert.equal(out.minAmount, 500000);
  assert.equal(out.months, 3);
  assert.equal(out.excludeSpecial, true);
  assert.equal(out.agency, null);
});

test("money: clamps junk / out-of-range (defense in depth)", () => {
  const out = sanitize("money", { keywords: "nope", minAmount: 5, months: 999, excludeSpecial: "yes", agency: "   " });
  assert.deepEqual(out.keywords, []);
  assert.equal(out.minAmount, null);
  assert.equal(out.months, null);
  assert.equal(out.excludeSpecial, true);
  assert.equal(out.agency, null);
});

test("land: only land fields; borough validated to the 5", () => {
  const out = sanitize("land", { keywords: ["housing"], boro: "brooklyn", status: "all", minAmount: 9999 /* not a land field */ });
  assert.deepEqual(Object.keys(out).sort(), ["attendance", "boro", "communityDistrict", "councilDistrict", "family", "filingEvidence", "futureAction", "keywords", "nearMe", "procedure", "regulatoryEffect", "stage", "status"]);
  assert.equal(out.boro, "Brooklyn"); // normalized to canonical casing
  assert.equal(out.status, "all");
  assert.equal(out.procedure, null);
  assert.equal(out.family, null);
  assert.equal(out.stage, null);
  assert.equal(out.filingEvidence, null);
  assert.deepEqual(out.keywords, ["housing"]);
  assert.equal(sanitize("land", { procedure: "elurp" }).procedure, "elurp");
  assert.equal(sanitize("land", { procedure: "ulurp-only" }).procedure, null);
  assert.equal(sanitize("land", { family: "acquisition" }).family, "acquisition");
  assert.equal(sanitize("land", { family: "major-concession" }).family, "major_concession");
  assert.equal(sanitize("land", { family: "dezoning" }).family, null);
  assert.equal(sanitize("land", { regulatoryEffect: "down-zone" }).regulatoryEffect, "downzone");
  assert.equal(sanitize("land", { regulatoryEffect: "unknown" }).regulatoryEffect, null);
  assert.equal(sanitize("land", { stage: "public_review" }).stage, "public_review");
  assert.equal(sanitize("land", { filingEvidence: "required" }).filingEvidence, "required");
  assert.equal(sanitize("land", { filingEvidence: "not-a-state" }).filingEvidence, null);
});

test("land: council + community district clamped", () => {
  const out = sanitize("land", { councilDistrict: "33", communityDistrict: "k02", nearMe: true });
  assert.equal(out.councilDistrict, "33");
  assert.equal(out.communityDistrict, "K02");
  assert.equal(out.nearMe, true);
  assert.equal(sanitize("land", { councilDistrict: "99" }).councilDistrict, null);
  assert.equal(sanitize("land", { communityDistrict: "ZZ9" }).communityDistrict, null);
});

test("land: a neighborhood is not a borough -> null", () => {
  assert.equal(sanitize("land", { boro: "Bushwick" }).boro, null);
});

test("people: lookupType constrained to role|person", () => {
  assert.equal(sanitize("people", { lookupType: "person" }).lookupType, "person");
  assert.equal(sanitize("people", { lookupType: "banana" }).lookupType, null);
  assert.deepEqual(Object.keys(sanitize("people", {})).sort(), ["examNumber", "interestArea", "interestLabel", "keywords", "lookupType", "subject_refs_all", "view"]);
  assert.equal(sanitize("people", { view: "guide" }).view, "guide");
  const area=sanitize("people", { view:"guide", interestArea:"public-safety", interestLabel:" Public  safety " });
  assert.equal(area.interestArea,"public-safety");
  assert.equal(area.interestLabel,"Public safety");
  assert.equal(sanitize("people", { interestArea:"other" }).interestArea,null);
});

test("meetings: date and affected-area fields are constrained", () => {
  const meeting = sanitize("meetings", {
    when: "week",
    dateWindow: "month",
    borough: "queens",
    neighborhood: `  Long   Island City ${"x".repeat(100)}`,
    locationScope: "citywide-unlocated",
  });
  assert.equal(meeting.when, "week");
  assert.equal(meeting.dateWindow, "month");
  assert.equal(meeting.borough, "Queens");
  assert.equal(meeting.neighborhood.length, 80);
  assert.equal(meeting.locationScope, "citywide-unlocated");
  assert.equal(sanitize("meetings", { when: "someday", borough: "Bushwick" }).when, null);
  assert.equal(sanitize("meetings", { when: "someday", borough: "Bushwick" }).borough, null);
});

test("unknown lens falls back to money shape", () => {
  // money's field list is the general procurement-notice filter schema (see AGENTS.md's
  // "Alerts NL query" section for the inventory) — additive, so this list only ever grows.
  assert.deepEqual(Object.keys(sanitize("bogus", {})).sort(),
    ["agency", "category", "closingWeek", "connection_relation", "entity_refs_all", "excludeSpecial", "keywords", "maxAmount", "minAmount", "months", "name", "noticeType", "route", "tab"]);
});

test("money: procurement_id is exact canonical identity only", () => {
  assert.equal(
    sanitize("money", { procurement_id: "procurement:contract:CT101520271400806" }).procurement_id,
    "procurement:contract:CT101520271400806",
  );
  assert.equal(Object.hasOwn(sanitize("money", {}), "procurement_id"), false);
  assert.equal(Object.hasOwn(sanitize("money", { procurement_id: "notice:20260810001" }), "procurement_id"), false);
});

test("money: noticeType constrained to award|solicitation|null", () => {
  assert.equal(sanitize("money", { noticeType: "award" }).noticeType, "award");
  assert.equal(sanitize("money", { noticeType: "solicitation" }).noticeType, "solicitation");
  assert.equal(sanitize("money", { noticeType: "bigaward" }).noticeType, null, "old single-payload values no longer valid");
  assert.equal(sanitize("money", {}).noticeType, null);
});

test("money: typed route facets survive the saved-watch sanitizer", () => {
  const out = sanitize("money", {
    entity_refs_all: [
      "agency:id:housing-preservation-and-development",
      "agency:id:housing-preservation-and-development",
      "not-a-ref",
      "agency:id:bad ref",
    ],
    connection_relation: "published_by_agency",
  });
  assert.deepEqual(out.entity_refs_all, ["agency:id:housing-preservation-and-development"]);
  assert.equal(out.connection_relation, "published_by_agency");
  assert.equal(sanitize("money", { connection_relation: "unknown" }).connection_relation, null);
});

test("alerts: reuses money's full general schema, plus watchType/place for rezone watches", () => {
  const out = sanitize("alerts", {
    watchType: "rezone", place: "79 Rivington",
    keywords: ["education"], agency: "Education", minAmount: 200000, maxAmount: 900000,
    category: "Goods", months: 3, noticeType: "award", excludeSpecial: true,
  });
  assert.deepEqual(Object.keys(out).sort(),
    ["agency", "category", "closingWeek", "connection_relation", "entity_refs_all", "excludeSpecial", "keywords", "maxAmount", "minAmount", "months", "name", "noticeType", "place", "route", "tab", "watchType"]);
  assert.equal(out.watchType, "rezone");
  assert.equal(out.place, "79 Rivington");
  // A rezone watch has no dollar amount, agency, or deadline, but sanitize() clamps each
  // field independently — it doesn't know the fields are mutually exclusive by convention.
  assert.deepEqual(out.keywords, ["education"]);
  assert.equal(out.agency, "Education");
  assert.equal(out.minAmount, 200000);
  assert.equal(out.maxAmount, 900000);
  assert.equal(out.category, "Goods");
  assert.equal(out.months, 3);
  assert.equal(out.noticeType, "award");
  assert.equal(out.excludeSpecial, true);
  assert.equal(sanitize("alerts", { watchType: "bigaward" }).watchType, null, "old single-payload values no longer valid");
  assert.equal(sanitize("alerts", { watchType: "nope" }).watchType, null);
});

test("money: closingWeek and entity route fields clamp", () => {
  const close = sanitize("money", { closingWeek: true, noticeType: "solicitation" });
  assert.equal(close.closingWeek, true);
  const route = sanitize("money", { route: "agency", name: "Parks and Recreation", tab: "forecast" });
  assert.equal(route.route, "agency");
  assert.equal(route.name, "Parks and Recreation");
  assert.equal(route.tab, "forecast");
  assert.equal(sanitize("money", { route: "dossier" }).route, null);
});

test("rules/property/meetings: process stages clamp to known rails", () => {
  assert.equal(sanitize("rules", { process: "public_process" }).process, "public_process");
  assert.equal(sanitize("property", { process: "hearing" }).process, "hearing");
  assert.equal(sanitize("meetings", { process: "agenda", when: "week" }).process, "agenda");
  assert.equal(sanitize("rules", { process: "mystery" }).process, null);
});

test("alerts: the general case (no watchType) keeps ANY combination of the general schema's fields", () => {
  const out = sanitize("alerts", {
    keywords: ["Education", "Sanitation", "", "x", "y", "z"], agency: "Parks and Recreation",
    minAmount: 200000, months: 3, noticeType: "award",
  });
  assert.equal(out.watchType, null);
  assert.deepEqual(out.keywords, ["education", "sanitation", "x", "y"]);
  assert.equal(out.agency, "Parks and Recreation");
  assert.equal(out.minAmount, 200000);
  assert.equal(out.months, 3);
  assert.equal(out.noticeType, "award");
});

test("place_role survives the Following/subscribe sanitizer for every domain that carries it, and clamps junk", () => {
  for (const lens of ["money", "land", "property", "rules", "meetings"]) {
    for (const role of ["venue", "matter", "affected_area"]) {
      assert.equal(sanitize(lens, { place_role: role }).place_role, role, `${lens}/${role}`);
    }
    // Never fabricate a subjective-geography role through the watch sanitizer either.
    assert.equal("place_role" in sanitize(lens, { place_role: "outer_borough" }), false, lens);
    assert.equal("place_role" in sanitize(lens, {}), false, lens);
  }
  // A lens with no place-role evidence never claims to carry the constraint.
  assert.equal("place_role" in sanitize("people", { place_role: "venue" }), false);
});

test("limits + lens registry are sane", () => {
  assert.ok(MAX_INPUT > 0 && MAX_INPUT <= 2000);
  assert.ok(MAX_CALLS_PER_DAY > 0 && MAX_CALLS_PER_DAY <= 1000);
  assert.ok(Object.keys(LENSES).length >= 7, "all lenses registered");
  assert.ok(Array.isArray(LENSES.obligations), "mandates free-watch lens registered");
});

test("obligations: free-watch fields survive sanitize; junk is dropped", () => {
  const out = sanitize("obligations", {
    agency_id: "parks-and-recreation",
    agency: "Parks and Recreation",
    deliverable_type: "report",
    windowDays: 90,
    keywords: ["noise"],
    minAmount: 9999,
  });
  assert.deepEqual(out, {
    agency_id: "parks-and-recreation",
    agency: "Parks and Recreation",
    mandate_id: null,
    deliverable_type: "report",
    windowDays: 90,
  });
  assert.equal(sanitize("obligations", { agency_id: "../evil", deliverable_type: "banana", windowDays: 999 }).agency_id, null);
  assert.equal(sanitize("obligations", { deliverable_type: "rulemaking" }).deliverable_type, "rulemaking");
  assert.equal(sanitize("obligations", { windowDays: 0 }).windowDays, null);
  assert.equal(sanitize("obligations", { windowDays: "30" }).windowDays, 30);
});

test("mandates: mandate_id is exact-id only with legacy subject-ref compatibility", () => {
  assert.equal(sanitize("mandates", { mandate_id: "66056-006" }).mandate_id, "66056-006");
  assert.equal(sanitize("mandates", { mandate_id: "mandate:66056-006" }).mandate_id, "66056-006");
  assert.equal(sanitize("mandates", { mandate_id: "obligation:66056-006" }).mandate_id, "66056-006");
  // Compound storage keys are not graph subjects — rejected.
  assert.equal(sanitize("mandates", { mandate_id: "obligation:66056-006:2026-09-01" }).mandate_id, null);
  assert.equal(sanitize("mandates", { mandate_id: "duty about elevators" }).mandate_id, null);
  assert.equal(sanitize("mandates", { mandate_id: "../evil" }).mandate_id, null);
  assert.equal(sanitize("obligations", { mandate_id: "cross-bridge-obligation-001" }).mandate_id, "cross-bridge-obligation-001");
});

test("meetings: exact matter_ref is source-qualified Council identity only", () => {
  assert.equal(
    sanitize("meetings", { matter_ref: "legistar:nyc:matter:79200", matter_scope_version: 1 }).matter_ref,
    "legistar:nyc:matter:79200",
  );
  assert.equal(sanitize("meetings", { matter_id: "79200" }).matter_ref, "legistar:nyc:matter:79200");
  assert.equal(sanitize("meetings", { matter_ref: "legistar:nyc:matter:79200", keywords: ["all"] }).matter_ref, "invalid");
});

test("legal_code: provision_id is exact Administrative Code identity only", () => {
  assert.equal(
    sanitize("legal_code", { provision_id: "nyc-administrative-code:16-120" }).provision_id,
    "nyc-administrative-code:16-120",
  );
  assert.equal(sanitize("legal_code", { provision_id: "§ 16-120" }).provision_id, "nyc-administrative-code:16-120");
  assert.equal(sanitize("legal_code", { provision_id: "not-a-section" }).provision_id, undefined);
  assert.equal(sanitize("legal_code", { provision_id: "nyc-administrative-code:16-120", keywords: ["housing"] }).keywords, undefined);
});

// w12-12: digest deep-links. Before, a digest item's link carried nothing about the watch
// that surfaced it — a click landed on the plain notice view with no sign of why it matched.
// encodeWatchFilter() is what a notice link's ?w= param is built from.
test("encodeWatchFilter: the education watch (keyword-only) round-trips through sanitize()", () => {
  const w = encodeWatchFilter("money", { keywords: ["education"] });
  assert.equal(w, encodeURIComponent(JSON.stringify({ lens: "money", filter: { keywords: ["education"] } })));
  assert.deepEqual(JSON.parse(decodeURIComponent(w)), { lens: "money", filter: { keywords: ["education"] } });
});

test("encodeWatchFilter: a multi-filter watch carries every non-empty field, dropping null/false/empty ones", () => {
  const w = encodeWatchFilter("money", {
    keywords: ["education"], agency: "Education", minAmount: 200000, maxAmount: null,
    category: null, months: 3, noticeType: "award", excludeSpecial: false,
  });
  const decoded = JSON.parse(decodeURIComponent(w));
  assert.deepEqual(decoded, {
    lens: "money",
    filter: { keywords: ["education"], agency: "Education", minAmount: 200000, months: 3, noticeType: "award" },
  });
});

test("encodeWatchFilter: an amount-only bigaward watch still round-trips (minAmount alone is signal)", () => {
  const w = encodeWatchFilter("money", { minAmount: 1000000 });
  assert.deepEqual(JSON.parse(decodeURIComponent(w)), { lens: "money", filter: { minAmount: 1000000 } });
});

test("encodeWatchFilter: nothing worth carrying (empty filter, or an unregistered lens) -> null", () => {
  assert.equal(encodeWatchFilter("money", {}), null);
  assert.equal(encodeWatchFilter("money", { keywords: [], agency: null }), null);
  assert.equal(encodeWatchFilter("bogus-lens", { keywords: ["x"] }), null);
  assert.equal(encodeWatchFilter(null, { keywords: ["x"] }), null);
});

test("encodeWatchFilter: an unsanitary/malicious filter is clamped through sanitize() first, same as any /nl output", () => {
  const w = encodeWatchFilter("money", { keywords: ["education"], minAmount: "'; DROP TABLE notices; --", agency: { toString: () => "nope" } });
  assert.deepEqual(JSON.parse(decodeURIComponent(w)), { lens: "money", filter: { keywords: ["education"] } });
});

test("money judge has bounded admission and keeps its profile private in links", async () => {
  const { request, refusals } = (await import("./fixtures/watch_row_judge.json", { with: { type: "json" } })).default;
  const { subscriptionKey } = await import("../src/lib/subscriptions.mjs");
  const { alertsFixUrl } = await import("../src/lib/search_health.mjs");
  const { applyWatchPatch } = await import("../src/lib/prefs.mjs");
  const judge = { floor: request.floor, profile: request.profile };
  const plain = { keywords: ["repairs"], minRemainingDays: 14 };
  const prepared = prepareWatchFilter("money", { ...plain, judge });
  assert.ok(prepared.ok);
  assert.deepEqual(prepared.filter.judge, judge);
  assert.deepEqual(sanitize("money", { judge }).judge, judge);
  assert.equal(prepareWatchFilter("people", { judge }).reason, "judge-unsupported-lens");

  const withJudge = (next) => ({ email: "profile@example.com", lens: "money", filter: { ...prepared.filter, judge: next } });
  const reordered = { ...judge, profile: Object.fromEntries(Object.entries(judge.profile).reverse()) };
  reordered.profile.priorities = Object.fromEntries(Object.entries(judge.profile.priorities).reverse());
  assert.equal(await subscriptionKey(withJudge(judge)), await subscriptionKey(withJudge(reordered)));
  assert.notEqual(await subscriptionKey(withJudge(judge)),
    await subscriptionKey(withJudge({ ...judge, profile: { ...judge.profile, days: 15 } })));
  assert.deepEqual(applyWatchPatch(withJudge(judge), { keywords: ["roofing"] }).record.filter.judge, judge);

  const link = encodeWatchFilter("money", { ...plain, judge });
  assert.equal(link, encodeWatchFilter("money", plain));
  assert.deepEqual(JSON.parse(decodeURIComponent(link)).filter, plain);
  const fix = alertsFixUrl("money", { ...plain, judge }, "weekly");
  assert.equal(fix, alertsFixUrl("money", plain, "weekly"));
  assert.deepEqual(JSON.parse(new URLSearchParams(new URL(fix).hash.split("?")[1]).get("filter")), plain);

  const invalid = [
    null, [], false, { ...judge, extra: 1 }, { floor: judge.floor },
    ...refusals.map(({ floor, profilePatch }) => ({
      floor: floor ?? judge.floor, profile: { ...judge.profile, ...profilePatch },
    })),
    ...[
      { work: "x".repeat(201) }, { work: 1 }, { places: Array(7).fill("Queens") }, { places: "Queens" },
      { days: -1 }, { days: 1.5 }, { days: "14" }, { categories: Array(21).fill("007") },
      { categories: [7] }, { categories: ["1234"] }, { categories: [""] },
      { priorities: { work: 101, response: -1, location: 0, mwbe: 0 } },
      { priorities: { work: 40.5, response: 24.5, location: 20, mwbe: 15 } },
      { priorities: { ...judge.profile.priorities, extra: 0 } },
    ].map((patch) => ({ ...judge, profile: { ...judge.profile, ...patch } })),
  ];
  for (const value of invalid) {
    assert.equal(prepareWatchFilter("money", { judge: value }).reason, "judge-invalid", JSON.stringify(value));
    assert.equal(applyWatchPatch(withJudge(judge), { filter: { judge: value } }).reason, "judge-invalid");
  }

  for (const days of [0, 365]) {
    const profile = {
      ...judge.profile, days, work: "x".repeat(200), categories: Array(20).fill("007"),
      places: ["Bronx", "Brooklyn", "Manhattan", "Queens", "Staten Island", "Citywide"],
      priorities: { work: 100, response: 0, location: 0, mwbe: 0 },
    };
    for (const certification of [null, "yes", "no", "applying"]) {
      const bounded = { floor: "strong", profile: { ...profile, certification } };
      assert.deepEqual(prepareWatchFilter("money", { judge: bounded }).filter.judge, bounded);
    }
  }
});
