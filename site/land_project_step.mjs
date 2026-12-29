// The step a land use project has reached, from the City's own milestones as last
// read and stored. The project page and the project list both use it.

import { LAND_ULURP_PHASES } from "./land_phase_spine.mjs";

const text = (value) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
const endDay = (event) => text(event?.time?.value).slice(0, 10);
const phaseRank = (event) => LAND_ULURP_PHASES.indexOf(event?.phase_id);
// The letter that closes a file is office work, not a step of the review.
const isClosingLetter = (event) => /final letter sent|approval letter/i.test(`${event.source_title || ""} ${event.title}`);

/**
 * A step the City marks in progress is the current one, unless a later phase has
 * already finished. With none in progress, the last step completed is named as
 * completed. The next step's planned date is never given as a start.
 * @returns {{ state: "current"|"completed"|"listed", title: string, day: string|null }|null}
 */
export function landProjectStep(project) {
  const observed = project?.decision_path?.observed;
  if (!observed) return null;
  const steps = (Array.isArray(observed.events) ? observed.events : [])
    .filter((event) => event?.kind === "zap_milestone" && text(event.title) && !isClosingLetter(event));
  const completed = steps.filter((event) => /^completed?$/i.test(text(event.status)));
  const furthest = Math.max(-1, ...completed.map(phaseRank));
  const current = steps
    .filter((event) => /in progress/i.test(event.status || "") && phaseRank(event) >= furthest)
    .sort((a, b) => phaseRank(a) - phaseRank(b))
    .at(-1);
  if (current) return { state: "current", title: text(current.title), day: text(current.started_on).slice(0, 10) || null };
  const done = completed
    .filter((event) => event.time?.certainty === "actual" && endDay(event))
    .sort((a, b) => endDay(a).localeCompare(endDay(b)))
    .at(-1);
  if (done) return { state: "completed", title: text(done.title), day: endDay(done) };
  const listed = observed.current_phase || {};
  return text(listed.milestone)
    ? { state: "listed", title: text(listed.milestone), day: text(listed.since).slice(0, 10) || null }
    : null;
}
