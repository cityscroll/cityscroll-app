import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { loadLandPage, landRecordCard, parseLandQuery } from "../../site/land_capability_page.mjs";
import { buildLandEventSpine, parseZapApiProject } from "../src/lib/zap_outcomes.mjs";
import "../../site/land_projects_attach.mjs";
import { handleLandSteps, LAND_STEPS_KV_KEY, refreshLandSteps } from "../src/land_steps.mjs";

const NOW = Date.parse("2026-12-29T09:00:00Z");
const request = new Request("https://api.cityscroll.org/land-steps");

// Fordham Landing South: the City's table still says community board referral.
function fordham() {
  const record = parseZapApiProject(JSON.parse(readFileSync(
    new URL("../../test/fixtures/zap_outcomes/scheduled_review_meeting_2025X0283.json", import.meta.url), "utf8",
  )));
  record.generated_at = "2026-12-29T08:02:58.496Z";
  record.open_data = {
    project_id: "2025X0283", project_name: "Fordham Landing South Rezoning", public_status: "In Public Review", borough: "Bronx",
    current_milestone: "EAS - Community Board Referral", current_milestone_date: "2026-10-02T00:00:00.000",
  };
  record.spine = buildLandEventSpine(record);
  return record;
}

function store(entries) {
  const values = new Map(entries);
  return {
    values,
    get: async (key) => values.get(key) ?? null,
    put: async (key, value) => { values.set(key, value); },
    list: async ({ prefix }) => ({ keys: [...values.keys()].filter((name) => name.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
  };
}
const withFordham = () => store([
  ["zap-outcome:v1:2025X0283", JSON.stringify(fordham())],
  ["zap-outcome:v1:2025X0283:attempt", "1"],
]);

test("the morning run writes the step of every stored project, and the route returns it", async () => {
  const kv = withFordham();
  assert.deepEqual(await refreshLandSteps({ ALERT_STATE: kv }, { nowMs: NOW }), {
    status: "success", projects: 1, generated_at: "2026-12-29T09:00:00.000Z",
  });
  kv.list = async () => { throw new Error("a prepared record must not be worked out again"); };
  const { steps } = await (await handleLandSteps(request, { ALERT_STATE: kv }, { nowMs: NOW })).json();
  assert.deepEqual(steps, { "2025X0283": {
    state: "current", title: "Review Session - Pre-Hearing Review / Post Referral", day: "2026-12-21",
    public_status: "In Public Review", read_at: "2026-12-29T08:02:58.496Z",
  } });
});

test("an old record is not served, and an empty store never replaces a good record", async () => {
  const kv = withFordham();
  kv.values.set(LAND_STEPS_KV_KEY, JSON.stringify({ generated_at: "2026-12-26T09:00:00.000Z", steps: { old: {} } }));
  const { steps } = await (await handleLandSteps(request, { ALERT_STATE: kv }, { nowMs: NOW })).json();
  assert.deepEqual(Object.keys(steps), ["2025X0283"]);
  const empty = store([[LAND_STEPS_KV_KEY, "kept"]]);
  assert.equal((await refreshLandSteps({ ALERT_STATE: empty }, { nowMs: NOW })).status, "failed");
  assert.equal(empty.values.get(LAND_STEPS_KV_KEY), "kept");
  assert.equal((await handleLandSteps(request, {})).status, 503);
});

test("the project list shows the step from the latest read, and a finished step as completed", async () => {
  const committed = [
    fordham().open_data,
    { project_id: "2022K0416", project_name: "Second", public_status: "In Public Review", borough: "Brooklyn", current_milestone: "EAS - Borough President Referral", current_milestone_date: "2026-10-06" },
  ];
  const readAsset = async (path) => (path.includes("catalog") ? Response.json({ projects: committed }) : new Response(null, { status: 404 }));
  const facts = async (readSteps) => {
    const { result } = await loadLandPage(parseLandQuery(""), { readAsset, readSteps });
    return Object.fromEntries(result.results.map((row) => [row.project_id, [landRecordCard(row).facts.at(-1), row.current_milestone_date]]));
  };
  assert.deepEqual(await facts(async () => ({ steps: {
    "2025X0283": { state: "current", title: "Review Session - Pre-Hearing Review / Post Referral", day: "2026-12-21", public_status: "In Public Review" },
    "2022K0416": { state: "completed", title: "City Planning Commission Vote", day: "2026-12-16", public_status: "In Public Review" },
  } })), {
    "2025X0283": ["In public review, City Planning Commission review session, before the hearing", "2026-12-21"],
    "2022K0416": ["In public review, City Planning Commission Vote completed", "2026-12-16"],
  });
  // Without the stored steps the committed list still serves.
  assert.equal((await facts(async () => { throw new Error("down"); }))["2022K0416"][1], "2026-10-06");
});
