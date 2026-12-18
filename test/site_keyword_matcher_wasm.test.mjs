import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  keywordTextMatches,
  matchKeywordDocument,
  resolveKeywordQuery,
  searchKeywordDocuments,
} from "../site/keyword_matcher.mjs";
import {
  PREFERENCE_PROVENANCE_LABEL,
  explainMatch,
  normalizePreferenceSet,
} from "../site/procurement_preference_set.mjs";
import { publicSitePayloadFiles } from "../tools/lib/public_site_payload.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SITE = path.join(ROOT, "site");

const CORPUS = Object.freeze([
  {
    object_ref: "procurement:81626S0021001",
    title: "Pesticides and Mosquito Control Products",
    summary: "Products used by the Health Department.",
    search_text: "Pesticides and Mosquito Control Products Health Department",
    source_observation_refs: ["notice:20260710020"],
  },
  {
    object_ref: "procurement:2026-edu-01",
    title: "Public Education Modernization RFP",
    summary: "Classroom technology upgrades across Brooklyn.",
    search_text: "Public Education Modernization RFP Brooklyn",
    source_observation_refs: ["notice:20260801001"],
  },
  {
    object_ref: "land_use_project:P2026K0001",
    title: "Community Rat Management Plan",
    summary: "Integrated rate strategy is not a rat hit, but city rats are.",
    search_text: "Community Rat Management Plan agency:id:health example.com 3.14",
    source_observation_refs: ["land:P2026K0001"],
  },
  {
    object_ref: "procurement:2026-rate-02",
    title: "Indirect Rate Implementation Services",
    summary: "Waterfront strategy and ratio study for accreditation.",
    search_text: "Indirect Rate Implementation Services strategy ratio",
    source_observation_refs: ["notice:20260802002"],
  },
]);

const RETIRED_REFERENCE = /keyword_matcher_wasm|kw_engine|__CITYSCROLL_KW_ENGINE__|SITE_KEYWORD_MATCHER_ENGINE/;

function siteSourceFiles(directory = SITE) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "data") continue;
      files.push(...siteSourceFiles(absolute));
    } else if (entry.isFile() && /\.(?:html|js|mjs)$/.test(entry.name)) {
      files.push(absolute);
    }
  }
  return files;
}

test("unconsumed browser WASM adapter and duplicate binary stay out of site and the published payload", () => {
  assert.equal(existsSync(path.join(SITE, "keyword_matcher_wasm.mjs")), false);
  assert.equal(existsSync(path.join(SITE, "keyword_matcher_wasm.wasm")), false);
  const payload = publicSitePayloadFiles(SITE);
  assert.deepEqual(
    payload.filter((file) => /keyword_matcher_wasm/.test(file.relativePath)),
    [],
    "the site build must not publish the retired adapter or duplicate binary",
  );
  assert.ok(payload.some((file) => file.relativePath === "keyword_matcher.mjs"));
});

test("shipped site source contains no reference to the retired browser adapter or its opt-ins", () => {
  const references = siteSourceFiles().flatMap((file) => {
    const source = readFileSync(file, "utf8");
    return RETIRED_REFERENCE.test(source)
      ? [path.relative(ROOT, file).split(path.sep).join("/")]
      : [];
  });
  assert.deepEqual(references, []);
});

test("worker keyword matcher keeps its own adapter and binary alongside the shared JS oracle", () => {
  const workerModule = readFileSync(
    new URL("../worker/src/lib/keyword_matcher_wasm.mjs", import.meta.url),
    "utf8",
  );
  assert.match(workerModule, /new URL\("\.\/keyword_matcher_wasm\.wasm", import\.meta\.url\)/);
  const workerBinary = readFileSync(
    new URL("../worker/src/lib/keyword_matcher_wasm.wasm", import.meta.url),
  );
  assert.ok(workerBinary.byteLength > 0);
  const oracleSource = readFileSync(new URL("../site/keyword_matcher.mjs", import.meta.url), "utf8");
  assert.match(oracleSource, /export function resolveKeywordQuery/);
  assert.match(oracleSource, /export function keywordTextMatches/);
  assert.match(oracleSource, /export function matchKeywordDocument/);
  assert.match(oracleSource, /export function searchKeywordDocuments/);
});

test("shared JS oracle preserves aliases, synonym expansion, exclusions, and offset evidence", () => {
  const mosquito = resolveKeywordQuery("mosquitos");
  assert.deepEqual(mosquito.canonical_tokens, ["mosquito"]);
  const evidence = matchKeywordDocument(CORPUS[0], mosquito);
  assert.ok(evidence);
  assert.equal(evidence.field, "title");
  assert.equal(evidence.source_identifier, "notice:20260710020");
  assert.equal(
    evidence.snippet.text.slice(evidence.snippet.mark_start, evidence.snippet.mark_end),
    "Mosquito",
  );

  const school = resolveKeywordQuery("school");
  assert.deepEqual(school.canonical_tokens, ["school"]);
  assert.deepEqual(school.expansion_tokens, ["education"]);
  assert.deepEqual(
    searchKeywordDocuments(CORPUS, school).map((row) => row.object_ref),
    ["procurement:2026-edu-01"],
  );

  const alias = resolveKeywordQuery("ida");
  assert.deepEqual(alias.structured_filters, {
    agency: "Industrial Development Agency",
    agency_id: "industrial-development-agency",
  });
  assert.equal(alias.alias?.receipt, "reviewed_agency_alias_v1");
  assert.equal(keywordTextMatches("IDA public hearing", resolveKeywordQuery("tidal")), false);

  const preferences = normalizePreferenceSet({
    capabilityKeywords: ["mosquitos"],
    exclusions: { keywords: ["asbestos"], agencies: ["Department of Transportation"] },
  });
  const matched = explainMatch({
    record: {
      short_title: "Mosquito control supplies",
      agency_name: "Department of Health and Mental Hygiene",
    },
    preferences,
  });
  const keywordReason = matched.reasons.find((reason) => reason.field === "capability_keywords");
  assert.equal(keywordReason.satisfied, true);
  assert.equal(keywordReason.provenance, PREFERENCE_PROVENANCE_LABEL);
  assert.match(keywordReason.wording, /mosquitos/);

  const excluded = explainMatch({
    record: {
      short_title: "Asbestos abatement services",
      agency_name: "Department of Transportation",
    },
    preferences,
  });
  assert.equal(excluded.eligible, false);
  assert.equal(excluded.excluded_by?.field, "exclusions.agencies");
  assert.deepEqual(
    excluded.reasons.filter((reason) => reason.field.startsWith("exclusions.")).map((reason) => reason.field),
    ["exclusions.agencies", "exclusions.keywords"],
  );
});

test("fault injection: offline fetch and blocked WASM leave explainMatch and JS matching identical", () => {
  const preferences = normalizePreferenceSet({
    capabilityKeywords: ["school"],
    exclusions: { keywords: ["asbestos"] },
  });
  const record = {
    short_title: "School construction bid",
    additional_description_1: "Education services award",
    agency_name: "Department of Education",
  };
  const baselineExplanation = explainMatch({ record, preferences });
  const baselineSearch = searchKeywordDocuments(CORPUS, resolveKeywordQuery("school"));
  const baselineText = keywordTextMatches(record.short_title, resolveKeywordQuery("schools"));

  const originalFetch = globalThis.fetch;
  const originalWebAssembly = Object.getOwnPropertyDescriptor(globalThis, "WebAssembly");
  const originalEngineEnv = process.env.SITE_KEYWORD_MATCHER_ENGINE;
  let fetchAttempts = 0;
  try {
    globalThis.fetch = async () => {
      fetchAttempts += 1;
      throw new Error("offline fault injection");
    };
    Object.defineProperty(globalThis, "WebAssembly", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    process.env.SITE_KEYWORD_MATCHER_ENGINE = "wasm";

    const explanation = explainMatch({ record, preferences });
    assert.equal(explanation instanceof Promise, false, "the browser consumer remains synchronous");
    assert.deepEqual(explanation, baselineExplanation);
    assert.deepEqual(searchKeywordDocuments(CORPUS, resolveKeywordQuery("school")), baselineSearch);
    assert.equal(keywordTextMatches(record.short_title, resolveKeywordQuery("schools")), baselineText);
    assert.equal(fetchAttempts, 0, "local preference matching must not issue a network request");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWebAssembly) Object.defineProperty(globalThis, "WebAssembly", originalWebAssembly);
    else delete globalThis.WebAssembly;
    if (originalEngineEnv === undefined) delete process.env.SITE_KEYWORD_MATCHER_ENGINE;
    else process.env.SITE_KEYWORD_MATCHER_ENGINE = originalEngineEnv;
  }
});
