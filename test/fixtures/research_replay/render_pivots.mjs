/**
 * Render the pinned replay cases into one HTML document for the functional
 * pivot browser check. The project case reads the pinned extract of published
 * request-to-project links; the procurement cohort is synthetic.
 */
import { createHash } from "node:crypto";
import {
  renderResearchReplayEntry,
  replayResearchQuery,
  researchReplayHref,
  researchReplayQueryFromSearch,
  researchReplayReceipt,
  researchReplayReference,
  verifyResearchReplayReference,
} from "../../../site/research_replay.mjs";
import { datasetsText, partitionTexts } from "./partitions.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const opts = { sha256 };
const [project, procurement] = JSON.parse(datasetsText()).datasets;
const all = partitionTexts();
const texts = (entry, releaseId) => Object.fromEntries(entry.releases
  .find((release) => release.release_id === releaseId).partitions
  .map((partition) => [partition.partition_id, all[partition.partition_id]]));
const query = (entry, releaseId, extra) => {
  const release = entry.releases.find((item) => item.release_id === releaseId);
  return { schema: "cityscroll.research_replay_query.v1", dataset_id: entry.dataset_id, release_id: releaseId, release_digest: release.release_digest, ...extra };
};
const projectRelease = project.releases[0].release_id;
const RELEASE_A = "20261001T060000Z-aaaaaaaaaaaa";
const projectQuery = query(project, projectRelease, {
  grain: "request",
  relation: { family: "request_names_project", direction: "in" },
  clocks: { as_of: "2026-09-30", known_as_of: "2026-09-30" },
  filters: [{ field: "entity_id", op: "eq", value: "project:HWK876" }],
});
const cohortQuery = query(procurement, RELEASE_A, {
  grain: "award",
  relation: { family: "class_awarded", direction: "out" },
  clocks: { as_of: "2026-10-31", known_as_of: "2026-10-31" },
  filters: [
    { field: "industry", op: "eq", value: "Construction Services" },
    { field: "award_method", op: "in", value: ["Competitive Sealed Bid"] },
  ],
});

/** Follow the shared URL the way a reader does, then replay the download. */
function entryFromUrl(entry, q, releaseId) {
  const href = researchReplayHref(entry.landing_path, q);
  const parsed = researchReplayQueryFromSearch(new URL(href, "https://cityscroll.org").searchParams);
  const replay = parsed.ok ? replayResearchQuery(entry, parsed.query, texts(entry, releaseId), opts) : parsed;
  return { replay, receipt: replay.ok ? researchReplayReceipt(replay, opts) : null };
}
const render = ({ replay, receipt }) => renderResearchReplayEntry(replay, receipt);

const cohort = entryFromUrl(procurement, cohortQuery, RELEASE_A);
const reference = researchReplayReference(cohort.receipt);
const refreshed = verifyResearchReplayReference(reference, structuredClone(procurement), texts(procurement, RELEASE_A), opts);
const withdrawn = procurement.releases.find((release) => release.status === "withdrawn");

const cases = {
  project_investigation: render(entryFromUrl(project, projectQuery, projectRelease)),
  procurement_cohort: render(cohort),
  cohort_after_refresh: render({ replay: refreshed, receipt: refreshed.ok ? researchReplayReceipt(refreshed.replay, opts) : null }),
  unavailable_release: render({ replay: replayResearchQuery(procurement, { ...cohortQuery, release_id: withdrawn.release_id, release_digest: withdrawn.release_digest }, texts(procurement, RELEASE_A), opts) }),
  restricted_field: render({ replay: replayResearchQuery(procurement, { ...cohortQuery, filters: [{ field: "evaluator_score", op: "eq", value: "9" }] }, texts(procurement, RELEASE_A), opts) }),
  tampered_reference: render({ replay: verifyResearchReplayReference({ ...reference, query_digest: "0".repeat(64) }, procurement, texts(procurement, RELEASE_A), opts) }),
};

const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Reproducible research queries</title>
<style>
body{font-family:system-ui,sans-serif;margin:1.5rem;line-height:1.4}
article{margin:0 0 1.5rem}
.research-replay{border:1px solid #ccc;padding:1rem;border-radius:8px;overflow-wrap:anywhere}
.research-replay pre{white-space:pre-wrap;overflow-wrap:anywhere}
.research-replay code{overflow-wrap:anywhere}
.research-replay a{display:inline-block;padding:.5rem 0;min-height:44px}
dt{font-weight:600}
</style></head><body>
<main id="research-replay-root">
<h1>Reproducible research queries</h1>
${Object.entries(cases).map(([id, body]) => `<article data-case="${id}">${body}</article>`).join("\n")}
</main></body></html>`;

process.stdout.write(html);
