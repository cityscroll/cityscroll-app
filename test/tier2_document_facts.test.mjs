import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  extractTier2VerifiedFromPages,
  selectTier2ContextPages,
  verifyTier2Candidates,
} from "../warehouse/lib/tier2_document_facts.mjs";

const SAMPLE_PAGES = [
  {
    page_number: 1,
    text: "INVITATION FOR BIDS. Pre-Bid Conference will be held on December 3, 2026 at 10:00 AM via Microsoft Teams. Attendance is optional.",
  },
  {
    page_number: 2,
    text: "SCHEDULE A. M/WBE Participation Goal: 30% combined M/WBE participation is required on this contract. Commercial General Liability Insurance: $2,000,000 per occurrence. Bid Bond: Not applicable (0%).",
  },
  {
    page_number: 3,
    text: "General boilerplate appendix without procurement requirement terms.",
  },
  {
    page_number: 4,
    text: "Performance bond is required at 100% of contract price for all awards exceeding $100,000.",
  },
];

test("verifyTier2Candidates accepts verbatim-grounded facts and events with SHA-256 digests", () => {
  const result = verifyTier2Candidates({
    pages: SAMPLE_PAGES,
    candidates: {
      facts: [
        {
          id: "mwbe-goals",
          applicability: "required",
          value: "30%",
          basis: "Schedule A M/WBE goal",
          pdf_page: 2,
          excerpt: "M/WBE Participation Goal: 30% combined M/WBE participation is required on this contract.",
        },
        {
          id: "cgl-insurance",
          applicability: "required",
          value: "$2,000,000 per occurrence",
          pdf_page: 2,
          excerpt: "Commercial General Liability Insurance: $2,000,000 per occurrence.",
        },
        {
          id: "bid-bond",
          applicability: "not_applicable",
          value: "0% / Not applicable",
          pdf_page: 2,
          excerpt: "Bid Bond: Not applicable (0%).",
        },
      ],
      events: [
        {
          type: "pre_bid_conference",
          local: "2026-12-03T10:00:00",
          mode: "Microsoft Teams (optional)",
          pdf_page: 1,
          excerpt: "Pre-Bid Conference will be held on December 3, 2026 at 10:00 AM via Microsoft Teams.",
        },
      ],
    },
  });
  assert.equal(result.facts.length, 3);
  assert.equal(result.events.length, 1);
  assert.equal(result.rejected.length, 0);
  assert.equal(result.facts[0].role, "participation_plan");
  assert.equal(result.facts[0].locator, "tier2_verified_mwbe-goals");
  assert.match(result.facts[0].excerpt_sha256, /^[0-9a-f]{64}$/);
  assert.equal(result.events[0].timezone, "America/New_York");
});

test("verifyTier2Candidates rejects hallucinations, paraphrases, value mismatches, and duplicate Tier-1 ids", () => {
  const result = verifyTier2Candidates({
    pages: SAMPLE_PAGES,
    existingFactIds: new Set(["cgl-insurance"]),
    candidates: {
      facts: [
        {
          id: "mwbe-goals",
          applicability: "required",
          value: "35%", // disagrees with 30% in verbatim excerpt
          pdf_page: 2,
          excerpt: "M/WBE Participation Goal: 30% combined M/WBE participation is required on this contract.",
        },
        {
          id: "prevailing-wage",
          applicability: "required",
          value: "Labor Law 220",
          pdf_page: 2,
          excerpt: "Prevailing wages under NY Labor Law 220 are mandatory.", // hallucinated
        },
        {
          id: "cgl-insurance", // already extracted by Tier-1
          applicability: "required",
          value: "$2,000,000",
          pdf_page: 2,
          excerpt: "Commercial General Liability Insurance: $2,000,000 per occurrence.",
        },
        {
          id: "performance-bond",
          applicability: "not_applicable", // no negative marker in excerpt
          value: "Not required",
          pdf_page: 4,
          excerpt: "Performance bond is required at 100% of contract price for all awards exceeding $100,000.",
        },
        {
          id: "invented-id",
          applicability: "required",
          pdf_page: 1,
          excerpt: "INVITATION FOR BIDS. Pre-Bid Conference will be held on December 3, 2026 at 10:00 AM via Microsoft Teams.",
        },
      ],
      events: [
        {
          type: "pre_bid_conference",
          local: "2026-12-09T10:00:00", // date does not match December 3 in excerpt
          pdf_page: 1,
          excerpt: "Pre-Bid Conference will be held on December 3, 2026 at 10:00 AM via Microsoft Teams.",
        },
      ],
    },
  });
  assert.equal(result.facts.length, 0);
  assert.equal(result.events.length, 0);
  assert.equal(result.rejected.length, 6);
  const reasons = result.rejected.map((r) => r.reason);
  assert.ok(reasons.includes("mwbe_percentage_not_in_excerpt"));
  assert.ok(reasons.includes("excerpt_not_verbatim_on_page"));
  assert.ok(reasons.includes("already_extracted"));
  assert.ok(reasons.includes("negative_applicability_not_in_excerpt"));
  assert.ok(reasons.includes("unknown_fact_id"));
  assert.ok(reasons.includes("event_date_not_in_excerpt"));
});

test("verifyTier2Candidates rejects domain-keyword mismatches, Schedule B example text, and Q&A header dates", () => {
  const pages = [
    {
      page_number: 1,
      text: "For example, if the M/WBE Participation Goals are set at 20 percent unspecified, and the vendor has not identified any subcontractors. Questions and Answers #5 11/30/2026.",
    },
    {
      page_number: 2,
      text: "All insurance must comply with Article 22 of the City of New York Standard Construction Contract and Schedule A. OCH will monitor Community Hiring progress.",
    },
  ];
  const result = verifyTier2Candidates({
    pages,
    candidates: {
      facts: [
        {
          id: "mwbe-goals",
          applicability: "required",
          value: "20%",
          pdf_page: 1,
          excerpt: "the M/WBE Participation Goals are set at 20 percent unspecified, and the vendor has not identified any subcontractors.",
        },
        {
          id: "mwbe-goals",
          applicability: "required",
          value: "Community Hiring Goal",
          pdf_page: 2,
          excerpt: "OCH will monitor Community Hiring progress.",
        },
        {
          id: "bid-bond",
          applicability: "required",
          value: "Required",
          pdf_page: 2,
          excerpt: "All insurance must comply with Article 22 of the City of New York Standard Construction Contract and Schedule A.",
        },
      ],
      events: [
        {
          type: "response_deadline",
          local: "2026-11-30T23:59:59",
          pdf_page: 1,
          excerpt: "Questions and Answers #5 11/30/2026.",
        },
      ],
    },
  });
  assert.equal(result.facts.length, 0);
  assert.equal(result.events.length, 0);
  const reasons = result.rejected.map((r) => r.reason);
  assert.ok(reasons.includes("example_or_template_text"));
  assert.ok(reasons.includes("domain_keyword_not_in_excerpt"));
  assert.ok(reasons.includes("event_keyword_not_in_excerpt"));
});

test("selectTier2ContextPages ranks high-signal pages first and extractTier2VerifiedFromPages caches by SHA-256", async () => {
  const selected = selectTier2ContextPages(SAMPLE_PAGES, { maxPages: 2 });
  assert.deepEqual(selected.map((p) => p.page_number), [1, 2]);

  const cacheDir = mkdtempSync(path.join(os.tmpdir(), "tier2-cache-"));
  try {
    let fetchCalls = 0;
    const fakeFetch = async () => {
      fetchCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          message: {
            content: JSON.stringify({
              facts: [
                {
                  id: "mwbe-goals",
                  applicability: "required",
                  value: "30%",
                  pdf_page: 2,
                  excerpt: "M/WBE Participation Goal: 30% combined M/WBE participation is required on this contract.",
                },
              ],
              events: [],
            }),
          },
        }),
      };
    };

    const first = await extractTier2VerifiedFromPages({
      sha256: "b".repeat(64),
      label: "Bid Booklet",
      pages: SAMPLE_PAGES,
      ollamaUrl: "http://127.0.0.1:11434",
      model: "qwen2.5:7b",
      cacheDir,
      fetchImpl: fakeFetch,
    });
    assert.equal(fetchCalls, 1);
    assert.equal(first.modelCalls, 1);
    assert.equal(first.cacheHit, false);
    assert.equal(first.facts.length, 1);

    const second = await extractTier2VerifiedFromPages({
      sha256: "b".repeat(64),
      label: "Bid Booklet",
      pages: SAMPLE_PAGES,
      ollamaUrl: "http://127.0.0.1:11434",
      model: "qwen2.5:7b",
      cacheDir,
      fetchImpl: fakeFetch,
    });
    assert.equal(fetchCalls, 1);
    assert.equal(second.modelCalls, 0);
    assert.equal(second.cacheHit, true);
    assert.equal(second.facts.length, 1);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
