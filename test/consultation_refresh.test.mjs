import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { acquireConsultationSources, DOT_PILOT_SEEDS, materializeConsultations } from "../site/consultation_acquisition.mjs";
import { consultationRefreshDisabled, consultationRefreshExitCode, runConsultationRefresh } from "../tools/refresh_consultations.mjs";
import { currentConsultations } from "../site/consultation_documents.mjs";
import { consultationPages } from "../tools/lib/consultation_pages.mjs";
import { buildFirstClassFreshnessReport, productionFreshnessFindings } from "../tools/first_class_refresh.mjs";
import { withPinnedClock } from "./helpers/test_clock.mjs";
import {
  buildConsultationRepairObservations,
  repairObservationSet,
} from "../tools/repair_observations.mjs";

const DAY_ONE = "2026-09-14T00:00:00.000Z";
const DAY_TWO = "2026-09-15T00:00:00.000Z";
const TRANSPORT = { minOriginIntervalMs: 0, maxRetries: 0 };

// Every organizer page heads with its consultation's own title.
const ORGANIZER_PAGE = DOT_PILOT_SEEDS.map((record) => `<h1>${record.title}</h1>`).join("\n");

const response = (status, body = ORGANIZER_PAGE) => ({
  status,
  headers: { get: (name) => (name === "content-type" ? "text/html" : null) },
  body: new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      controller.close();
    },
  }),
});

async function goodMaterialization(asOf = DAY_ONE) {
  const result = await acquireConsultationSources({
    fetchImpl: async () => response(200),
    asOf,
    transportOptions: TRANSPORT,
  });
  return result.materialization;
}

test("A1 registration lists browse, search, and district dependents as a whole", async () => {
  const contract = JSON.parse(await (await import("node:fs/promises")).readFile("site/data/source_contracts.json", "utf8"));
  const row = contract.first_class_artifacts.find((entry) => entry.id === "public-consultations");
  assert.deepEqual(row.acquisition_command, ["node", "tools/refresh_consultations.mjs"]);
  assert.equal(row.normal_refresh_cadence_hours, 24);
  assert.deepEqual(row.dependent_materializers, [
    "tools/build_primary_documents.mjs",
    "tools/build_keyword_search_index.mjs",
    "tools/build_district_activity.mjs",
  ]);
});

test("A2 total source failure preserves the last-good artifact identically", async () => {
  await withPinnedClock(DAY_TWO, async () => {
    const previous = await goodMaterialization(DAY_ONE);
    const result = await acquireConsultationSources({
      previous,
      fetchImpl: async () => response(503, "busy"),
      asOf: DAY_TWO,
      transportOptions: TRANSPORT,
    });
    assert.equal(result.receipt.last_good_preserved, true);
    assert.equal(result.materialization.observed_at, DAY_ONE);
    assert.deepEqual(result.materialization, previous);
    assert.ok(result.observations.every((row) => row.failure));
    assert.ok(result.materialization.consultations.every((row) => row.channels.every((channel) => channel.open_now === false)));
  });
});

test("A2 partial-source failure retains last good and suppresses open-now on every channel", async () => {
  await withPinnedClock(DAY_TWO, async () => {
    const previous = await goodMaterialization(DAY_ONE);
    const failingUrl = DOT_PILOT_SEEDS[0].sources[0].url;
    let sawSuccess = false;
    let sawFailure = false;
    const result = await acquireConsultationSources({
      previous,
      fetchImpl: async (url) => {
        if (url === failingUrl) {
          sawFailure = true;
          return response(503, "busy");
        }
        sawSuccess = true;
        return response(200);
      },
      asOf: DAY_TWO,
      transportOptions: TRANSPORT,
    });
    assert.equal(sawSuccess, true);
    assert.equal(sawFailure, true);
    assert.ok(result.observations.some((row) => row.ok));
    assert.ok(result.observations.some((row) => !row.ok));
    assert.equal(result.receipt.blocking_failures, 1);
    assert.equal(result.receipt.last_good_preserved, true);
    assert.deepEqual(result.materialization, previous);
    assert.ok(result.materialization.consultations.every((row) => row.channels.every((channel) => channel.open_now === false)));
  });
});

test("A2 microsoft_form soft failure rematerializes and keeps the scheduled producer green", async () => {
  await withPinnedClock(DAY_TWO, async () => {
    const previous = await goodMaterialization(DAY_ONE);
    const softUrl = DOT_PILOT_SEEDS
      .flatMap((row) => row.sources)
      .find((item) => item.role === "microsoft_form").url;
    const root = mkdtempSync(join(tmpdir(), "consultation-soft-"));
    try {
      mkdirSync(join(root, "site/data"), { recursive: true });
      const output = join(root, "site/data/consultations.json");
      writeFileSync(output, `${JSON.stringify(previous, null, 2)}\n`);
      const result = await runConsultationRefresh({
        root,
        asOf: DAY_TWO,
        fetchImpl: async (url) => (url === softUrl ? response(503, "busy") : response(200)),
        transportOptions: TRANSPORT,
      });
      assert.equal(result.status, "succeeded");
      assert.equal(result.receipt.blocking_failures, 0);
      assert.equal(result.receipt.soft_failures, 1);
      assert.equal(result.receipt.last_good_preserved, false);
      assert.equal(result.materialization.observed_at, DAY_TWO);
      assert.equal(consultationRefreshExitCode(result), 0);
      assert.equal(JSON.parse(readFileSync(output, "utf8")).observed_at, DAY_TWO);
      assert.ok(result.materialization.consultations.every((row) => row.channels.every((channel) => channel.open_now === false)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// On 2026-12-30 the hosted refresh read the invitations again and kept
// yesterday's pages beside them, so its own check called every page stale.
test("a new reading rewrites the pages that print when it was read", async () => {
  await withPinnedClock(DAY_TWO, async () => {
    const root = mkdtempSync(join(tmpdir(), "consultation-pages-"));
    try {
      mkdirSync(join(root, "site/data"), { recursive: true });
      const result = await runConsultationRefresh({ root, asOf: DAY_TWO, fetchImpl: async () => response(200), transportOptions: TRANSPORT });
      const pages = consultationPages(currentConsultations(result.materialization));
      assert.ok(pages.length > DOT_PILOT_SEEDS.length);
      for (const [path, page] of pages) assert.equal(readFileSync(join(root, "site", path, "index.html"), "utf8"), page, path);
      for (const { id } of DOT_PILOT_SEEDS) {
        assert.match(readFileSync(join(root, "site/consultations", id, "index.html"), "utf8"), new RegExp(`We last read this invitation on <time datetime="${DAY_TWO}">`));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("A2 retry exhaustion retains last good after the transport budget is spent", async () => {
  await withPinnedClock(DAY_TWO, async () => {
    const previous = await goodMaterialization(DAY_ONE);
    let attempts = 0;
    const result = await acquireConsultationSources({
      previous,
      fetchImpl: async () => {
        attempts += 1;
        return response(503, "busy");
      },
      asOf: DAY_TWO,
      transportOptions: { minOriginIntervalMs: 0, maxRetries: 2 },
    });
    const sourceCount = DOT_PILOT_SEEDS.reduce((count, row) => count + row.sources.length, 0);
    assert.equal(attempts, sourceCount * (2 + 1));
    assert.ok(result.observations.every((row) => row.receipt?.retries === 2));
    assert.equal(result.receipt.last_good_preserved, true);
    assert.deepEqual(result.materialization, previous);
  });
});

test("A2 kill switch leaves the retained artifact untouched on disk", async () => {
  await withPinnedClock(DAY_TWO, async () => {
    assert.equal(consultationRefreshDisabled({ env: { CITYSCROLL_CONSULTATIONS_REFRESH: "off" }, root: "/does-not-exist" }), true);
    const root = mkdtempSync(join(tmpdir(), "consultation-kill-"));
    try {
      mkdirSync(join(root, "site/data"), { recursive: true });
      const output = join(root, "site/data/consultations.json");
      const retained = await goodMaterialization(DAY_ONE);
      const serialized = `${JSON.stringify(retained, null, 2)}\n`;
      writeFileSync(output, serialized);
      let calls = 0;
      const result = await runConsultationRefresh({
        root,
        asOf: DAY_TWO,
        env: { CITYSCROLL_CONSULTATIONS_REFRESH: "disabled" },
        fetchImpl: async () => {
          calls += 1;
          return response(200);
        },
      });
      assert.equal(calls, 0);
      assert.equal(result.status, "skipped");
      assert.equal(result.receipt.kill_switch, true);
      assert.equal(readFileSync(output, "utf8"), serialized);
      assert.deepEqual(result.materialization, retained);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("A2 failed sources expose source-specific repair evidence for authenticated Desk", async () => {
  await withPinnedClock(DAY_TWO, async () => {
    const previous = await goodMaterialization(DAY_ONE);
    const result = await acquireConsultationSources({
      previous,
      fetchImpl: async () => response(503, "busy"),
      asOf: DAY_TWO,
      transportOptions: TRANSPORT,
    });
    const contract = {
      id: "public-consultations",
      owner: "New York City public agencies and community boards",
      code_references: [{ path: "site/consultation_acquisition.mjs" }],
    };
    const rows = buildConsultationRepairObservations({
      observations: result.observations,
      contract,
      codeRevision: "a".repeat(40),
      observedAt: DAY_TWO,
    });
    assert.ok(rows.length >= 1);
    assert.ok(rows.every((row) => row.condition.id === "source-retrieval-failed"));
    assert.ok(rows.every((row) => row.source.contract_id === "public-consultations"));
    assert.equal(new Set(rows.map((row) => row.source.id)).size, rows.length);
    const set = repairObservationSet(rows, { observedAt: DAY_TWO, sourceVintage: DAY_ONE });
    assert.equal(set.consumer, "authenticated desk");
    assert.equal(set.visibility, "private");
    assert.equal(set.counts.repair, rows.length);
  });
});

test("A3 the scheduled producer fails visibly on a degraded acquisition and stays green on success or kill switch", async () => {
  await withPinnedClock(DAY_TWO, async () => {
    const root = mkdtempSync(join(tmpdir(), "consultation-exit-"));
    try {
      mkdirSync(join(root, "site/data"), { recursive: true });
      const output = join(root, "site/data/consultations.json");
      const retained = await goodMaterialization(DAY_ONE);
      writeFileSync(output, `${JSON.stringify(retained, null, 2)}\n`);

      // Every publisher source failed; the last verified materialization is
      // preserved byte-identically, and the run still reports failure so the
      // aging artifact cannot hide behind a green scheduled run.
      const degraded = await runConsultationRefresh({
        root,
        asOf: DAY_TWO,
        fetchImpl: async () => response(503, "busy"),
        transportOptions: TRANSPORT,
      });
      assert.equal(degraded.status, "degraded");
      assert.equal(degraded.receipt.last_good_preserved, true);
      assert.equal(readFileSync(output, "utf8"), `${JSON.stringify(retained, null, 2)}\n`);
      assert.equal(consultationRefreshExitCode(degraded), 1);

      // A clean acquisition keeps the scheduled producer green.
      const succeeded = await runConsultationRefresh({
        root,
        asOf: DAY_TWO,
        fetchImpl: async () => response(200),
        transportOptions: TRANSPORT,
      });
      assert.equal(succeeded.status, "succeeded");
      assert.equal(consultationRefreshExitCode(succeeded), 0);

      // The kill switch is an intentional skip, not a failure.
      const skipped = await runConsultationRefresh({
        root,
        asOf: DAY_TWO,
        env: { CITYSCROLL_CONSULTATIONS_REFRESH: "off" },
        fetchImpl: async () => response(200),
      });
      assert.equal(skipped.status, "skipped");
      assert.equal(consultationRefreshExitCode(skipped), 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// The vintage that aged out and blocked every Pages deploy from 2026-09-29,
// and the instant a deploy actually refused to publish it (run 36611318361:
// "site/data/consultations.json: stale first-class artifact"). This dataset
// and every other first-class dataset refresh through the same scheduled
// first-class-refresh workflow, so this replays the deploy-blocking vintage
// through the production gate directly rather than through a dedicated
// workflow of its own.
const EXPIRED_VINTAGE = "2026-09-22T17:22:12.050Z";
const DEPLOY_REFUSAL_INSTANT = "2026-09-29T19:39:35Z";
const CONSULTATIONS_ARTIFACT_PATH = "site/data/consultations.json";

test("A4 the production freshness gate refuses the expired 2026-09-22 vintage and accepts a refreshed one", () => {
  const registry = JSON.parse(readFileSync(new URL("../site/data/source_contracts.json", import.meta.url)));
  const entry = registry.first_class_artifacts.find((artifact) => artifact.id === "public-consultations");
  assert.ok(entry, "the freshness registry declares the public-consultations artifact");
  const root = mkdtempSync(join(tmpdir(), "consultations-freshness-"));
  try {
    mkdirSync(join(root, "site/data"), { recursive: true });

    // The artifact exactly as it stood when deploys began failing.
    writeFileSync(
      join(root, CONSULTATIONS_ARTIFACT_PATH),
      `${JSON.stringify(materializeConsultations({ asOf: EXPIRED_VINTAGE }), null, 2)}\n`,
    );
    const expired = buildFirstClassFreshnessReport(registry, { root, now: DEPLOY_REFUSAL_INSTANT });
    const expiredSurface = expired.surfaces.find((surface) => surface.public_artifact_path === CONSULTATIONS_ARTIFACT_PATH);
    assert.equal(expiredSurface.freshness_state, "stale");
    assert.equal(expiredSurface.age_hours > Number(entry.hard_maximum_age_hours), true);
    const expiredFindings = productionFreshnessFindings(expired).filter((finding) => finding.startsWith(`${CONSULTATIONS_ARTIFACT_PATH}:`));
    assert.deepEqual(expiredFindings, [`${CONSULTATIONS_ARTIFACT_PATH}: stale first-class artifact (vintage ${EXPIRED_VINTAGE})`]);

    // The same observation cycle re-run at the deploy-refusal instant passes it.
    writeFileSync(
      join(root, CONSULTATIONS_ARTIFACT_PATH),
      `${JSON.stringify(materializeConsultations({ asOf: DEPLOY_REFUSAL_INSTANT }), null, 2)}\n`,
    );
    const refreshed = buildFirstClassFreshnessReport(registry, { root, now: DEPLOY_REFUSAL_INSTANT });
    const refreshedSurface = refreshed.surfaces.find((surface) => surface.public_artifact_path === CONSULTATIONS_ARTIFACT_PATH);
    assert.equal(refreshedSurface.freshness_state, "fresh");
    assert.equal(refreshedSurface.population_count, 4);
    assert.deepEqual(
      productionFreshnessFindings(refreshed).filter((finding) => finding.startsWith(`${CONSULTATIONS_ARTIFACT_PATH}:`)),
      [],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const SHELL_PAGE = "<h1>Page not found</h1>";
const pageFor = (url) => {
  const round = DOT_PILOT_SEEDS.find((record) => record.sources.some((item) => item.url === url));
  return `<h1>${round.title.replace("&", "&amp;")} Program</h1>`;
};

test("an organizer page that no longer names its consultation does not count as a read", async () => {
  await withPinnedClock(DAY_TWO, async () => {
    const previous = await goodMaterialization(DAY_ONE);
    const gone = DOT_PILOT_SEEDS[2].sources.find((item) => item.role === "organizer_invitation").url;
    const result = await acquireConsultationSources({
      previous,
      fetchImpl: async (url) => response(200, url === gone ? SHELL_PAGE : pageFor(url)),
      asOf: DAY_TWO,
      transportOptions: TRANSPORT,
    });
    const row = result.observations.find((item) => item.url === gone);
    assert.equal(row.failure, "consultation_not_named_on_page");
    assert.equal(row.blocks_refresh, true);
    assert.equal(result.materialization.observed_at, DAY_ONE);
    const read = await acquireConsultationSources({ previous, fetchImpl: async (url) => response(200, pageFor(url)), asOf: DAY_TWO, transportOptions: TRANSPORT });
    assert.equal(read.receipt.failures, 0);
    assert.equal(read.materialization.observed_at, DAY_TWO);
  });
});

test("extended consultations refresh CB14 and Bloomingdale Formstack surveys directly", async () => {
  const root = mkdtempSync(join(tmpdir(), "consultation-extended-"));
  try {
    mkdirSync(join(root, "site/data"), { recursive: true });
    const fetchImpl = async (url) => {
      if (url.includes("cb14brooklyn.com")) return response(200, "<h1>Community Budget Recommendations Survey</h1>");
      if (url.includes("formstack.com")) {
        return response(200, '<script>FSForm.render({formResponse:{"error":{"type":"formClosed"},"form":{"id":"6220403"}}})</script>');
      }
      return response(200, ORGANIZER_PAGE);
    };
    const result = await runConsultationRefresh({ root, asOf: DAY_TWO, fetchImpl, transportOptions: TRANSPORT });
    assert.equal(result.status, "succeeded");
    const written = JSON.parse(readFileSync(join(root, "site/data/consultations.json"), "utf8"));
    assert.equal(written.observed_at, DAY_TWO);
    assert.equal(written.extended_consultations.length, 2);
    const cb14 = written.extended_consultations.find((row) => row.id === "cb14-community-budget-fy2028");
    const bloomingdale = written.extended_consultations.find((row) => row.id === "bloomingdale-library-and-housing");
    assert.equal(cb14.observed_at, DAY_TWO);
    assert.equal(bloomingdale.observed_at, DAY_TWO);
    assert.equal(bloomingdale.lifecycle.current, "form_closed");
    assert.equal(bloomingdale.lifecycle.response_action, "removed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
