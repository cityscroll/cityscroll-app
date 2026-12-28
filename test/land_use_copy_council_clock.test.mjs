/**
 * Land-use participation copy + Council statutory-clock coherence.
 *
 * Specimens: acquisition 2026R0127, completed mixed-action 2023M0213,
 * early-stage rezoning 2026K0123 (Filed vs Noticed + Notice after CEQR).
 * Verify: node --test test/land_use_copy_council_clock.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  buildLandProjectState,
  daysLeftFromDeadline,
  detectCompletedPhaseAfterCurrent,
  landDetailCoherenceReport,
  resolveLandPublicStatus,
  selectNextLandHearing,
  selectNextLandPhase,
  coherentStatutoryDue,
} from "../site/land_detail_coherence.mjs";
import {
  landParticipationGuideHeadingKey,
  landParticipationStepsMissingKey,
  normalizeLandUseActionType,
} from "../site/land_use_action_type.mjs";
import { buildLandPhaseView } from "../site/land_phase_spine.mjs";
import {
  addCalendarDays,
  buildUlurpPipelinePosition,
  buildUlurpStatutoryClockView,
  resolveStatutoryPhaseStart,
} from "../site/ulurp_statutory_clock.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function dayTime(value, basis = "actual_end", certainty = "actual") {
  return { value, precision: "day", basis, certainty };
}

function makeEvents(projectId, milestones, extra = []) {
  return {
    schema_version: 1,
    project_id: projectId,
    events: [
      ...milestones.map((m, idx) => ({
        id: `zap-milestone:${projectId}-${idx + 1}`,
        kind: "zap_milestone",
        title: m.title,
        detail: m.status,
        status: m.status,
        outcome: m.outcome ?? null,
        time: m.time,
      })),
      ...extra,
    ],
  };
}

const SYNTHETIC_FIXTURES = {
  "2026R0127": (() => {
    const milestones = [
      { id: "m1", title: "Land Use Application Filed", status: "Completed", outcome: null, time: dayTime("2026-04-16") },
      { id: "m2", title: "Land Use Application Filed", status: "Completed", outcome: null, time: dayTime("2026-05-01") },
      { id: "m3", title: "Application Reviewed at City Planning Commission Review Session", status: "Completed", outcome: "Certified", time: dayTime("2026-05-11", "review_meeting") },
      { id: "m4", title: "Community Board Review", status: "Completed", outcome: "Waiver of Recommendation", time: dayTime("2026-05-26") },
      { id: "m5", title: "Borough President Review", status: "Completed", outcome: "Favorable", time: dayTime("2026-06-25") },
      { id: "m6", title: "Review Session - Pre-Hearing Review / Post Referral", status: "Completed", outcome: "To Public Hearing", time: dayTime("2026-06-29", "review_meeting") },
      { id: "m7", title: "City Planning Commission Review", status: "Completed", outcome: "Hearing Closed", time: dayTime("2026-07-01", "review_meeting") },
      { id: "m8", title: "Post Hearing Follow-Up / Future Votes", status: "Completed", outcome: null, time: dayTime("2026-07-27", "review_meeting") },
      { id: "m9", title: "City Planning Commission Vote", status: "Completed", outcome: "Approval", time: dayTime("2026-07-29", "review_meeting") },
      { id: "m10", title: "City Council Review", status: "In Progress", outcome: null, time: dayTime("2026-07-31", "actual_start") },
      { id: "m11", title: "Mayoral Review", status: "Not Started", outcome: null, time: dayTime("2026-09-24", "planned_completion", "planned") },
    ];
    return {
      project_id: "2026R0127",
      public_status: "In Public Review",
      certified_referred: "2026-05-11",
      actions: [{ action: "PQ", ulurp_number: "C260330PQR", status: "Certified" }],
      open_data: {
        project_id: "2026R0127",
        public_status: "Noticed",
        project_status: "Active",
        actions: "PQ",
        ulurp_non: "ULURP",
      },
      milestones,
      spine: makeEvents("2026R0127", milestones),
    };
  })(),
  "2023M0213": (() => {
    const milestones = [
      { id: "m1", title: "CEQR Fee Paid", status: "Completed", outcome: null, time: dayTime("2024-12-20") },
      { id: "m2", title: "Land Use Application Filed", status: "Completed", outcome: null, time: dayTime("2025-08-05") },
      { id: "m3", title: "Application Reviewed at City Planning Commission Review Session", status: "Completed", outcome: "Certified", time: dayTime("2025-12-15", "review_meeting") },
      { id: "m4", title: "Community Board Review", status: "Completed", outcome: "Disapproved With Modifications", time: dayTime("2026-02-23") },
      { id: "m5", title: "Borough President Review", status: "Completed", outcome: "Multiple Borough President Recommendations", time: dayTime("2026-03-25") },
      { id: "m6", title: "City Planning Commission Vote", status: "Completed", outcome: "Approval", time: dayTime("2026-05-13", "review_meeting") },
      { id: "m7", title: "City Council Review", status: "Completed", outcome: "Adopted with Modifications", time: dayTime("2026-07-16") },
      { id: "m8", title: "Request for Appeals Board Review", status: "Completed", outcome: "No Appeal", time: dayTime("2026-07-21") },
      { id: "m9", title: "Approval Letter Sent to Responsible Agency", status: "In Progress", outcome: null, time: dayTime("2026-07-22", "actual_start") },
    ];
    return {
      project_id: "2023M0213",
      public_status: "Completed",
      certified_referred: "2025-12-15",
      actions: [{ action: "ZM" }, { action: "ZR" }, { action: "ZS" }],
      open_data: {
        project_id: "2023M0213",
        public_status: "In Public Review",
        project_status: "Active",
        actions: "ZM; ZR; ZS",
        ulurp_non: "ULURP",
      },
      milestones,
      spine: makeEvents("2023M0213", milestones),
    };
  })(),
  "2026K0123": (() => {
    const milestones = [
      { id: "m1", title: "Land Use Application Filed", status: "Completed", outcome: null, time: dayTime("2026-06-30") },
      { id: "m2", title: "Land Use Fee Paid", status: "Completed", outcome: null, time: dayTime("2026-07-02") },
      { id: "m3", title: "Land Use Application Filed", status: "In Progress", outcome: null, time: dayTime("2026-08-04", "actual_start") },
      { id: "m4", title: "Application Reviewed at City Planning Commission Review Session", status: "Not Started", outcome: null, time: dayTime("2026-09-08", "review_meeting") },
      { id: "m5", title: "Environmental Assessment Statement Filed", status: "Not Started", outcome: null, time: dayTime("2026-09-13", "planned_completion", "planned") },
      { id: "m6", title: "CEQR Fee Paid", status: "Not Started", outcome: null, time: dayTime("2026-09-20", "planned_completion", "planned") },
      { id: "m7", title: "City Planning Commission Review", status: "Not Started", outcome: null, time: dayTime("2026-12-02", "review_meeting") },
      { id: "m8", title: "City Planning Commission Vote", status: "Not Started", outcome: null, time: dayTime("2026-12-12", "review_meeting") },
      { id: "m9", title: "Community Board Review", status: "Not Started", outcome: null, time: dayTime("2027-02-24", "planned_completion", "planned") },
      { id: "m10", title: "Borough President Review", status: "Not Started", outcome: null, time: dayTime("2027-03-31", "planned_completion", "planned") },
      { id: "m11", title: "City Council Review", status: "Not Started", outcome: null, time: dayTime("2027-06-15", "planned_completion", "planned") },
      { id: "m12", title: "Request for Appeals Board Review", status: "Not Started", outcome: null, time: dayTime("2027-06-21", "planned_completion", "planned") },
    ];
    return {
      project_id: "2026K0123",
      public_status: "Noticed",
      certified_referred: null,
      actions: [{ action: "ZM" }, { action: "ZR" }],
      open_data: {
        project_id: "2026K0123",
        public_status: "Filed",
        project_status: "Active",
        actions: "UK; ZM; ZR; EAS",
        current_milestone: "ZM - Review Filed Land Use Application",
      },
      milestones,
      spine: makeEvents("2026K0123", milestones),
    };
  })(),
};

function loadLive(id) {
  return SYNTHETIC_FIXTURES[id] || null;
}

test("1 acquisition project does not get this-rezoning participation copy", () => {
  const acquisition = { actions: [{ action: "PQ" }], project_id: "2026R0127" };
  const type = normalizeLandUseActionType(acquisition);
  assert.equal(type.primary, "acquisition");
  assert.equal(type.is_rezoning, false);
  assert.equal(landParticipationGuideHeadingKey(acquisition), "land_guide_heading");
  assert.equal(landParticipationStepsMissingKey(acquisition), "next_action_land_steps_missing");

  const live = loadLive("2026R0127");
  if (live) {
    assert.equal(normalizeLandUseActionType(live).primary, "acquisition");
    assert.equal(landParticipationGuideHeadingKey(live), "land_guide_heading");
  }
});

test("2 genuine rezoning may still use rezoning wording", () => {
  const rezoning = { actions: "ZM,ZR" };
  assert.equal(normalizeLandUseActionType(rezoning).is_rezoning, true);
  assert.equal(landParticipationGuideHeadingKey(rezoning), "land_guide_heading_rezoning");
  assert.equal(
    landParticipationStepsMissingKey(rezoning),
    "next_action_land_steps_missing_rezoning",
  );

  const specialPermit = { actions: [{ action: "ZS" }] };
  assert.equal(normalizeLandUseActionType(specialPermit).primary, "special_permit");
  assert.equal(landParticipationGuideHeadingKey(specialPermit), "land_guide_heading");

  const demap = { actions: "MM" };
  assert.equal(normalizeLandUseActionType(demap).primary, "mapping");
});

test("3 a 50-day clock yields a deadline consistent with its start", () => {
  const start = "2026-07-31";
  const due = addCalendarDays(start, 50);
  assert.equal(due, "2026-09-19");
  const check = coherentStatutoryDue({ startDate: start, dueDate: due, windowDays: 50 });
  assert.equal(check.ok, true);
  assert.equal(check.due_date, due);

  const live = loadLive("2026R0127");
  if (!live) return;
  const clock = buildUlurpStatutoryClockView(live);
  const council = clock.phases.find((p) => p.phase_id === "city_council");
  assert.equal(council.start_date, "2026-07-31");
  assert.equal(council.start_basis, "milestone_actual_start");
  assert.equal(council.days, 50);
  assert.equal(council.due_date, "2026-09-19");
  assert.equal(council.deadline_certainty, "statutory");
  assert.equal(council.deadline_basis, "phase_window");
  // Nov 27 is the outer cumulative envelope — not the phase deadline.
  assert.equal(council.outer_bound_due_date, "2026-11-27");
  assert.notEqual(council.due_date, council.outer_bound_due_date);
});

test("4 days-left is computed from the same displayed deadline", () => {
  const live = loadLive("2026R0127");
  if (!live) return;
  const clock = buildUlurpStatutoryClockView(live);
  const view = buildLandPhaseView(live.spine, {
    open_data: live.open_data,
    public_status: live.public_status,
    project_id: live.project_id,
  });
  const pos = buildUlurpPipelinePosition({
    phaseView: view,
    clock,
    publicStatus: live.public_status,
    today: "2026-08-17",
  });
  assert.equal(pos.due_date, "2026-09-19");
  assert.equal(pos.days_left, daysLeftFromDeadline(pos.due_date, "2026-08-17"));
  assert.equal(pos.days_left, 33);
  assert.equal(pos.window_days, 50);
  // Impossible prior UI: 50-day clock with ~101 days left from Nov 27.
  assert.ok(pos.days_left <= pos.window_days);
});

test("5 past deadline cannot produce positive days-left", () => {
  assert.equal(daysLeftFromDeadline("2026-08-01", "2026-08-17"), -16);
  assert.ok(daysLeftFromDeadline("2026-08-01", "2026-08-17") < 0);
  assert.equal(daysLeftFromDeadline("2026-08-17", "2026-08-17"), 0);
  assert.equal(daysLeftFromDeadline(null, "2026-08-17"), null);
});

test("6 estimated / outer-bound deadlines are not presented as statutory phase facts", () => {
  // Certified only — later phases lack a start, so due_date stays null (fail closed).
  const record = {
    project_id: "FIXTURE-EST",
    public_status: "In Public Review",
    certified_referred: "2026-05-11",
    milestones: [
      {
        id: "cert",
        title: "Application Reviewed at City Planning Commission Review Session",
        status: "Completed",
        outcome: "Certified",
        time: { value: "2026-05-11", basis: "review_meeting", certainty: "actual" },
      },
    ],
  };
  const clock = buildUlurpStatutoryClockView(record);
  const council = clock.phases.find((p) => p.phase_id === "city_council");
  assert.equal(council.deadline_certainty, "insufficient");
  assert.equal(council.due_date, null);
  assert.equal(council.outer_bound_due_date, addCalendarDays("2026-05-11", 200));
});

test("7 missing/insufficient timing data fails closed — no invented statutory deadline", () => {
  const start = resolveStatutoryPhaseStart(
    { public_status: "In Public Review", milestones: [] },
    "city_council",
  );
  assert.equal(start, null);

  const bad = coherentStatutoryDue({
    startDate: "2026-07-31",
    dueDate: "2026-11-27",
    windowDays: 50,
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, "due_exceeds_window");
  assert.equal(bad.due_date, null);

  const before = coherentStatutoryDue({
    startDate: "2026-07-21",
    dueDate: "2026-07-08",
    windowDays: 5,
  });
  assert.equal(before.ok, false);
  assert.equal(before.reason, "due_before_start");
});

test("8 phase-spine stages reflect stages applicable to the project/action type", () => {
  const live = loadLive("2026R0127");
  if (!live) return;
  const view = buildLandPhaseView(live.spine, {
    open_data: live.open_data,
    public_status: live.public_status,
    project_id: live.project_id,
  });
  const ids = view.phases.map((p) => p.id);
  assert.ok(ids.includes("city_council"));
  assert.ok(ids.includes("mayoral_appeals"));
  // Acquisition never entered CEQR / pre-cert — omit empty future pre-review slots.
  assert.ok(!ids.includes("environmental"));
  assert.ok(!ids.includes("pre_certification"));
  assert.equal(view.current.phase_id, "city_council");
  assert.equal(view.next?.phase_id, "mayoral_appeals");
});

test("page coherence: completed project resolves one public_status and no past next hearing", () => {
  const live = loadLive("2023M0213");
  if (!live) return;
  const listRow = { project_id: "2023M0213", public_status: "In Public Review" };
  const status = resolveLandPublicStatus(listRow, live);
  assert.equal(status.public_status, "Completed");
  assert.equal(status.disagreement, true);

  const view = buildLandPhaseView(live.spine, {
    open_data: live.open_data,
    public_status: status.public_status,
    project_id: live.project_id,
  });
  assert.equal(view.current.phase_id, "mayoral_appeals");
  assert.equal(view.next, null);
  assert.equal(view.current.in_public_review, false);

  const hearings = [{ event_date: "2026-02-04", agency: "Community Board" }];
  assert.equal(selectNextLandHearing(hearings, "2026-08-17"), null);

  const backwards = selectNextLandPhase(
    [
      { id: "pre_certification", state: "future" },
      { id: "mayoral_appeals", state: "current" },
    ],
    "mayoral_appeals",
  );
  assert.equal(backwards, null);

  const clock = buildUlurpStatutoryClockView(live);
  const mayor = clock.phases.find((p) => p.phase_id === "mayoral_appeals");
  assert.equal(mayor.status, "completed");
  assert.equal(mayor.due_date, null);

  const report = landDetailCoherenceReport({
    listRow,
    outcomeRecord: live,
    phaseView: view,
    hearings,
    clock,
    today: "2026-08-17",
  });
  assert.equal(report.public_status, "Completed");
  assert.equal(report.next_hearing, null);
  assert.equal(report.next_phase, null);
  assert.equal(report.coherent, true);
});

test("i18n English strings no longer hardcode rezoning for the generic land guide", () => {
  const i18n = readFileSync(join(ROOT, "site/i18n.js"), "utf8");
  assert.match(i18n, /land_guide_heading:\s*"How to participate in this land-use review"/);
  assert.match(i18n, /land_guide_heading_rezoning:\s*"How to participate in this rezoning"/);
  assert.match(
    i18n,
    /next_action_land_steps_missing:\s*"No participation steps are published for this land-use review yet\."/,
  );
  assert.match(i18n, /land_pipeline_clock_in_progress:/);
  assert.match(i18n, /land_spine_phase_overlap_notice:/);
});

test("2026K0123: Filed vs Noticed are one public_status dimension — resolve to portal Noticed", () => {
  const live = loadLive("2026K0123");
  assert.ok(live, "expected 2026K0123 live API fixture");
  const listRow = { project_id: "2026K0123", public_status: "Filed", project_status: "Active" };
  assert.equal(live.public_status, "Noticed");
  assert.equal(live.open_data?.public_status, "Filed");

  const status = resolveLandPublicStatus(listRow, live);
  // Same ZAP public_status enum; Open Data lags. One reader-facing value.
  assert.equal(status.dimension, "public_status");
  assert.equal(status.dimension_note, "single_zap_public_status_enum");
  assert.equal(status.public_status, "Noticed");
  assert.equal(status.source, "zap_outcomes.public_status");
  assert.equal(status.disagreement, true);
  assert.ok(status.source_lag);

  const project = buildLandProjectState({
    listRow,
    outcomeRecord: live,
    buildLandPhaseView,
  });
  assert.equal(project.public_status, "Noticed");
  assert.equal(project.phase_view?.current?.public_status, "Noticed");
  // Participation + timeline must share this single resolved value — never two
  // "Public status" labels for Filed vs Noticed.
  assert.equal(project.public_status_dimension, "public_status");
});

test("2026K0123: Notice after CEQR cannot read completed; explained overlap only", () => {
  const live = loadLive("2026K0123");
  assert.ok(live, "expected 2026K0123 live API fixture");
  const listRow = { project_id: "2026K0123", public_status: "Filed" };
  const status = resolveLandPublicStatus(listRow, live);
  const view = buildLandPhaseView(live.spine, {
    open_data: live.open_data,
    public_status: status.public_status,
    project_id: live.project_id,
  });

  assert.equal(view.current.phase_id, "pre_application");
  assert.equal(view.next?.phase_id, "environmental");

  const notice = view.phases.find((p) => p.id === "pre_certification");
  assert.ok(notice);
  assert.equal(notice.state, "overlap");
  assert.notEqual(notice.state, "passed");
  assert.equal(notice.overlap?.permitted, true);
  assert.equal(notice.overlap?.label_key, "land_spine_phase_overlap_notice");

  const order = detectCompletedPhaseAfterCurrent(view);
  assert.equal(order.ok, true);
  assert.deepEqual(order.violations, []);

  // Regression: a synthetic "passed" Notice after current must fail the invariant.
  const broken = {
    ...view,
    phases: view.phases.map((p) =>
      p.id === "pre_certification" ? { ...p, state: "passed", overlap: null } : p
    ),
  };
  const brokenOrder = detectCompletedPhaseAfterCurrent(broken);
  assert.equal(brokenOrder.ok, false);
  assert.equal(brokenOrder.violations[0]?.reason, "completed_after_current_unexplained");

  const report = landDetailCoherenceReport({
    listRow,
    outcomeRecord: live,
    phaseView: view,
    today: "2026-08-17",
  });
  assert.equal(report.coherent, true);
  assert.equal(report.public_status, "Noticed");
});
