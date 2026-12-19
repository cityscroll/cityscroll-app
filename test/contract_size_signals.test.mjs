import assert from "node:assert/strict";
import test from "node:test";

import {
  CONTRACT_SIZE_BOUNDARIES_USD,
  CONTRACT_SIZE_TIERS,
  contractSizeSignalText,
  deriveContractSizeTier,
  normalizePacketEstimate,
  positiveContractUsd,
  projectContractSizeSignals,
} from "../site/contract_size_signals.mjs";
import {
  FEDERATED_SEARCH_CAPABILITY_REFERENCE,
  FEDERATED_SEARCH_LENS_IDS,
} from "../capabilities/federated_search.mjs";
import { federateUniversalSearch } from "../site/universal_search_federator.mjs";
import {
  contractSizeSignalLookupsFromArtifacts,
  handleSearch,
  resetContractSizeSignalLookupCacheForTests,
} from "../worker/src/search.mjs";

function procurementDocument(overrides = {}) {
  return {
    schema: "cityscroll.search_document.v1",
    object_ref: "procurement:PIN-SIGNALS-1",
    object_type: "procurement",
    domain: "contracts",
    canonical_href: "/procurements/procurement%3APIN-SIGNALS-1",
    title: "Construction inspection services",
    summary: "Public construction inspection solicitation.",
    search_text: "construction inspection services PIN-SIGNALS-1",
    source_family: "city_record_notice",
    source_observation_refs: ["notice:20261201001"],
    classification: { method: "fixture", basis: "contract size signal test" },
    provenance: {
      producer: "city_record_search_document.v1",
      browse_record: {
        request_id: "20261201001",
        pin: "PIN-SIGNALS-1",
        short_title: "Construction inspection services",
        type_of_notice_description: "Solicitation",
        source_system: "city_record",
      },
      lifecycle: { state: "open" },
    },
    ...overrides,
  };
}

function searchProvider(document) {
  const lenses = Object.fromEntries(FEDERATED_SEARCH_LENS_IDS.map((lens) => [lens, {
    async search() {
      const matched = lens === "notices";
      return {
        candidates: matched ? [{
          document,
          local_score: 1,
          match_fields: [{
            field: "title",
            matched_term: "construction",
            source_observation_ref: document.source_observation_refs[0],
          }],
        }] : [],
        coverage: {
          state: matched ? "matched" : "empty",
          indexed_count: matched ? 1 : 0,
          as_of: "2026-12-18T00:00:00Z",
          source: `fixture.${lens}`,
          method: "fixture_v1",
        },
      };
    },
  }]));
  return {
    capabilityReference: FEDERATED_SEARCH_CAPABILITY_REFERENCE,
    providerId: "worker-federated-search",
    execute(input) {
      return federateUniversalSearch({
        query: input.query,
        lenses,
        limit: input.limit,
        scope: input.scope,
      });
    },
  };
}

function assetEnvironment({ procurementDocuments, openSolicitations }) {
  return {
    ASSETS: {
      async fetch(request) {
        const pathname = new URL(request.url).pathname;
        if (pathname === "/data/procurement_documents.json") {
          return new Response(JSON.stringify(procurementDocuments ?? {}), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (pathname === "/data/money_open_solicitations.json") {
          return new Response(JSON.stringify(openSolicitations ?? { notices: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    },
  };
}

test("statutory size tiers honor the $100K, $1.5M M/WBE ceiling, and $5M boundaries", () => {
  assert.equal(deriveContractSizeTier({ amount_usd: 100_000 }), CONTRACT_SIZE_TIERS.SMALL_FAST_TRACK);
  assert.equal(deriveContractSizeTier({ amount_usd: 100_000.01 }), CONTRACT_SIZE_TIERS.MID_COMPETITIVE);
  assert.equal(deriveContractSizeTier({ amount_usd: 1_500_000 }), CONTRACT_SIZE_TIERS.MID_COMPETITIVE);
  assert.equal(
    deriveContractSizeTier({
      amount_usd: 1_500_000,
      selection_method: "M/WBE Noncompetitive Small Purchase",
    }),
    CONTRACT_SIZE_TIERS.MWBE_SMALL_PURCHASE,
  );
  assert.equal(
    deriveContractSizeTier({
      amount_usd: 1_500_000.01,
      selection_method: "M/WBE Noncompetitive Small Purchase",
    }),
    CONTRACT_SIZE_TIERS.MID_COMPETITIVE,
  );
  assert.equal(deriveContractSizeTier({ amount_usd: 4_999_999.99 }), CONTRACT_SIZE_TIERS.MID_COMPETITIVE);
  assert.equal(deriveContractSizeTier({ amount_usd: 5_000_000 }), CONTRACT_SIZE_TIERS.MAJOR);
  assert.equal(deriveContractSizeTier({ amount_usd: 5_000_000.01 }), CONTRACT_SIZE_TIERS.MAJOR);
  assert.equal(
    deriveContractSizeTier({ selection_method: "Micropurchase" }),
    CONTRACT_SIZE_TIERS.SMALL_FAST_TRACK,
  );
  assert.equal(
    deriveContractSizeTier({ selection_method: "Small Purchase - Written" }),
    CONTRACT_SIZE_TIERS.SMALL_FAST_TRACK,
  );
  assert.equal(
    deriveContractSizeTier({ selection_method: "M/WBE Noncompetitive Small Purchase" }),
    CONTRACT_SIZE_TIERS.MWBE_SMALL_PURCHASE,
  );
  assert.equal(CONTRACT_SIZE_BOUNDARIES_USD.small_fast_track_max_usd, 100_000);
  assert.equal(CONTRACT_SIZE_BOUNDARIES_USD.mwbe_small_purchase_max_usd, 1_500_000);
  assert.equal(CONTRACT_SIZE_BOUNDARIES_USD.major_min_usd, 5_000_000);
});

test("unknown, zero, negative, and malformed amounts never derive a tier or point amount", () => {
  for (const amount of [null, undefined, 0, -1, "", "0", "TBD", "$0", "1e6", "12,34", NaN, Infinity]) {
    assert.equal(positiveContractUsd(amount), null, String(amount));
    assert.equal(deriveContractSizeTier({ amount_usd: amount }), null, String(amount));
  }
  const fields = projectContractSizeSignals(procurementDocument());
  for (const key of [
    "selection_method",
    "amount_usd",
    "amount_period",
    "packet_estimate",
    "size_tier",
    "mwbe_goal_pct",
    "bid_bond",
  ]) {
    assert.equal(Object.hasOwn(fields, key), false, key);
  }
});

test("search cards copy historical award amounts and selection methods with full-term period", () => {
  const document = procurementDocument({
    provenance: {
      producer: "contract_award_search_document.v1",
      browse_record: {
        request_id: "20030520019",
        pin: "02EA43001R0X00",
        short_title: "Aerial Mosquito Control",
        contract_amount: "4294050",
        selection_method_description: "Competitive Sealed Bid",
      },
    },
  });
  const fields = projectContractSizeSignals(document);
  assert.equal(fields.selection_method, "Competitive Sealed Bid");
  assert.equal(fields.amount_usd, 4_294_050);
  assert.equal(fields.amount_period, "full_term");
  assert.equal(fields.size_tier, CONTRACT_SIZE_TIERS.MID_COMPETITIVE);
  assert.equal(Object.hasOwn(fields, "packet_estimate"), false);
});

test("published solicitation budgets and subject digests populate optional size signals", () => {
  const lookups = {
    subjectDigests: {
      "notice:20261201001": {
        rfp_id: "38912",
        estimated_value_usd: 750_000,
        estimated_value_source_ref: "https://passport.cityofnewyork.us/page.aspx/en/bpm/process_manage_extranet/38912#epv",
        packet_estimate: {
          min_usd: 350_000,
          max_usd: 500_000,
          page: 3,
          source_ref: "https://example.test/packet.pdf#page=3",
        },
        mwbe_goal_pct: 30,
        bid_bond: "required",
      },
    },
  };
  const fields = projectContractSizeSignals(procurementDocument({
    provenance: {
      producer: "city_record_search_document.v1",
      browse_record: {
        request_id: "20261201001",
        pin: "PIN-SIGNALS-1",
        selection_method_description: "Competitive Sealed Bids",
      },
    },
  }), lookups);
  assert.equal(fields.amount_usd, 750_000);
  assert.equal(fields.amount_period, "full_term");
  assert.equal(fields.selection_method, "Competitive Sealed Bids");
  assert.equal(fields.size_tier, CONTRACT_SIZE_TIERS.MID_COMPETITIVE);
  assert.deepEqual(fields.packet_estimate, {
    min_usd: 350_000,
    max_usd: 500_000,
    source_ref: "https://example.test/packet.pdf#page=3",
  });
  assert.equal(fields.mwbe_goal_pct, 30);
  assert.equal(fields.bid_bond, "required");
});

test("packet estimate ranges stay ranges unless both ends share one tier; missing provenance omits them", () => {
  const rangeOnly = projectContractSizeSignals(procurementDocument({
    source_observation_refs: ["notice:20261201001"],
    provenance: {
      producer: "city_record_search_document.v1",
      browse_record: {
        request_id: "20261201001",
        selection_method_description: "Small Purchase - Written",
      },
    },
  }), {
    subjectDigests: {
      "notice:20261201001": {
        packet_estimate: {
          min_usd: 350_000,
          max_usd: 500_000,
          source_ref: "https://example.test/packet.pdf#page=3",
        },
      },
    },
  });
  assert.equal(Object.hasOwn(rangeOnly, "amount_usd"), false);
  assert.deepEqual(rangeOnly.packet_estimate, {
    min_usd: 350_000,
    max_usd: 500_000,
    source_ref: "https://example.test/packet.pdf#page=3",
  });
  assert.equal(rangeOnly.size_tier, CONTRACT_SIZE_TIERS.SMALL_FAST_TRACK);

  const crossing = normalizePacketEstimate({
    min_usd: 4_000_000,
    max_usd: 6_000_000,
    source_ref: "https://example.test/packet.pdf#page=4",
  });
  assert.deepEqual(crossing, {
    min_usd: 4_000_000,
    max_usd: 6_000_000,
    source_ref: "https://example.test/packet.pdf#page=4",
  });
  assert.equal(deriveContractSizeTier({ packet_estimate: crossing }), null);
  assert.equal(normalizePacketEstimate({ min_usd: 10, max_usd: 20 }), null);
  assert.equal(normalizePacketEstimate({ min_usd: 20, max_usd: 10, source_ref: "x" }), null);

  const unknownBudget = projectContractSizeSignals(procurementDocument({
    provenance: {
      producer: "shared_procurement_search_document.v1",
      browse_record: {
        request_id: "20261201001",
        solicitation_budget: {
          meaning: "solicitation_budget",
          origin: "missing",
          amount_usd: null,
          raw: null,
          source_ref: "https://example.test/page#epv",
        },
      },
    },
  }));
  assert.equal(Object.hasOwn(unknownBudget, "amount_usd"), false);
  assert.equal(contractSizeSignalText(null), null);
});

test("evidence-only City Record solicitations carry notice fields and digest signals", async () => {
  const { materializeCityRecordSearchDocument } = await import("../site/city_record_search_producers.mjs");
  const document = materializeCityRecordSearchDocument({
    request_id: "20261117005",
    title: "NYC Educational Construction Fund RFP",
    section: "Procurement",
    notice_type: "Solicitation",
    selection_method: "Competitive Sealed Proposals",
    contract_amount: null,
    due_date: "2026-12-25T15:00:00.000Z",
  }, { nowMs: Date.parse("2026-12-18T12:00:00.000Z") });
  assert.equal(document.object_type, "unclassified");
  assert.equal(document.provenance.notice_fields.selection_method, "Competitive Sealed Proposals");
  const fields = projectContractSizeSignals(document, {
    subjectDigests: {
      "notice:20261117005": {
        estimated_value_usd: 500_000,
        mwbe_goal_pct: 15,
        bid_bond: "not_applicable",
      },
    },
  });
  assert.equal(fields.selection_method, "Competitive Sealed Proposals");
  assert.equal(fields.amount_usd, 500_000);
  assert.equal(fields.size_tier, CONTRACT_SIZE_TIERS.MID_COMPETITIVE);
  assert.equal(fields.mwbe_goal_pct, 15);
  assert.equal(fields.bid_bond, "not_applicable");
});

test("served procurement manifests build notice-id and rfp-id lookups", () => {
  const lookups = contractSizeSignalLookupsFromArtifacts({
    procurementDocuments: {
      subject_digests: {
        "notice:20261201001": {
          rfp_id: "38912",
          estimated_value_usd: 2_000_000,
          mwbe_goal_pct: null,
          bid_bond: "not_applicable",
        },
      },
    },
    openSolicitations: {
      notices: [{ request_id: "20261201001", selection_method_description: "Request for Proposals" }],
    },
  });
  assert.equal(lookups.subjectDigests["notice:20261201001"].estimated_value_usd, 2_000_000);
  assert.equal(lookups.subjectDigests["20261201001"].rfp_id, "38912");
  assert.equal(lookups.digestsByRfpId["38912"].estimated_value_usd, 2_000_000);
  assert.equal(lookups.openNotices["20261201001"].selection_method_description, "Request for Proposals");
});

test("/search projects contract size fields on top-level results and lane cards", async () => {
  resetContractSizeSignalLookupCacheForTests();
  const document = procurementDocument({
    provenance: {
      producer: "city_record_search_document.v1",
      browse_record: {
        request_id: "20261201001",
        pin: "PIN-SIGNALS-1",
        short_title: "Construction inspection services",
        selection_method_description: "Competitive Sealed Bids",
        type_of_notice_description: "Solicitation",
        source_system: "city_record",
      },
      lifecycle: { state: "open" },
    },
  });
  const env = assetEnvironment({
    procurementDocuments: {
      subject_digests: {
        "notice:20261201001": {
          rfp_id: "38912",
          estimated_value_usd: 750_000,
          estimated_value_source_ref: "https://example.test/navigator/38912#epv",
          packet_estimate: {
            min_usd: 350_000,
            max_usd: 500_000,
            page: 3,
            source_ref: "https://example.test/packet.pdf#page=3",
          },
          mwbe_goal_pct: 30,
          bid_bond: "required",
        },
      },
    },
    openSolicitations: {
      notices: [{
        request_id: "20261201001",
        selection_method_description: "Competitive Sealed Bids",
      }],
    },
  });
  const response = await handleSearch(
    new Request("https://api.cityscroll.org/search?q=construction"),
    env,
    { federatedProvider: searchProvider(document) },
  );
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.results.length, 1);
  const card = payload.results[0];
  for (const target of [card, payload.lanes.find((lane) => lane.id === "contracts").cards[0]]) {
    assert.equal(target.selection_method, "Competitive Sealed Bids");
    assert.equal(target.amount_usd, 750_000);
    assert.equal(target.amount_period, "full_term");
    assert.equal(target.size_tier, CONTRACT_SIZE_TIERS.MID_COMPETITIVE);
    assert.deepEqual(target.packet_estimate, {
      min_usd: 350_000,
      max_usd: 500_000,
      source_ref: "https://example.test/packet.pdf#page=3",
    });
    assert.equal(target.mwbe_goal_pct, 30);
    assert.equal(target.bid_bond, "required");
  }
});

test("/search strictly omits contract size fields when amounts are unknown", async () => {
  resetContractSizeSignalLookupCacheForTests();
  const document = procurementDocument();
  const response = await handleSearch(
    new Request("https://api.cityscroll.org/search?q=construction"),
    assetEnvironment({
      procurementDocuments: { subject_digests: { "notice:20261201001": { estimated_value_usd: null, packet_estimate: null, mwbe_goal_pct: null, bid_bond: null } } },
      openSolicitations: { notices: [{ request_id: "20261201001" }] },
    }),
    { federatedProvider: searchProvider(document) },
  );
  assert.equal(response.status, 200);
  const payload = await response.json();
  for (const target of [payload.results[0], payload.lanes.find((lane) => lane.id === "contracts").cards[0]]) {
    for (const key of [
      "selection_method",
      "amount_usd",
      "amount_period",
      "packet_estimate",
      "size_tier",
      "mwbe_goal_pct",
      "bid_bond",
    ]) {
      assert.equal(Object.hasOwn(target, key), false, key);
    }
  }
});
