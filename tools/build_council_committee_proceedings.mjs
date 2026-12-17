#!/usr/bin/env node
/**
 * Deterministically build site/data/council_committee_proceedings.json across
 * all active NYC Council committees from committed upcoming Legistar meetings
 * while retaining exact City Record proceeding receipts.
 *
 * Usage:
 *   node tools/build_council_committee_proceedings.mjs
 *   node tools/build_council_committee_proceedings.mjs --check
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UPCOMING_PATH = path.join(ROOT, "site/data/upcoming_council_meetings.json");
const OUT_PATH = path.join(ROOT, "site/data/council_committee_proceedings.json");

const FULL_COUNCIL_BODY_ID = "1";

function clean(value, max = 400) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function exactDigits(value) {
  const s = clean(value, 40);
  return /^\d+$/.test(s) ? s : "";
}

export function buildCouncilCommitteeProceedings({ existing = null, upcomingMeetings = null } = {}) {
  const prior = existing && typeof existing === "object" ? existing : {};
  const priorRows = Array.isArray(prior.rows) ? prior.rows : [];
  const upcomingList = Array.isArray(upcomingMeetings?.meetings) ? upcomingMeetings.meetings : [];

  const byKey = new Map();

  // Retain existing City-Record and verified Legistar exact_event_body_id receipts first.
  for (const row of priorRows) {
    const bodyId = exactDigits(row?.body_id);
    const eventId = exactDigits(row?.event_id);
    if (!bodyId || bodyId === FULL_COUNCIL_BODY_ID || !eventId) continue;
    if (row?.request_id || (row?.join_method === "exact_event_body_id" && row?.source_system === "nyc_legistar_events")) {
      byKey.set(`${bodyId}:${eventId}`, row);
    }
  }

  for (const meeting of upcomingList) {
    const bodyId = exactDigits(meeting?.governing_body?.body_id);
    const eventId = exactDigits(meeting?.identity?.event_id);
    const meetingId = clean(meeting?.meeting_id, 160);
    const eventDate = clean(meeting?.date, 32);
    const legistarUrl = clean(meeting?.url, 500);
    const committeeName = clean(meeting?.governing_body?.name, 240);
    if (!bodyId || bodyId === FULL_COUNCIL_BODY_ID || !eventId || !eventDate) continue;
    if (meeting?.identity?.source_system !== "nyc_legistar_events") continue;

    const key = `${bodyId}:${eventId}`;
    if (byKey.has(key)) continue;

    const matchedRequestId = exactDigits(meeting?.city_record_notice?.request_id) || null;
    const resolvedMeetingId = matchedRequestId
      ? `meeting:city_record:${matchedRequestId}`
      : meetingId || `meeting:nyc_legistar_events:${eventId}`;
    const observedAt = clean(meeting?.source_receipt?.observed_at, 80)
      || clean(upcomingMeetings?.generated_at, 80)
      || clean(prior.generated_at, 80)
      || null;

    byKey.set(key, {
      body_id: bodyId,
      committee_id: `committee:${bodyId}`,
      committee_name: committeeName || `Committee ${bodyId}`,
      meeting_id: resolvedMeetingId,
      request_id: matchedRequestId,
      event_id: eventId,
      event_body_id: bodyId,
      event_date: eventDate,
      join_method: "exact_event_body_id",
      source_system: "nyc_legistar_events",
      source_record_id: eventId,
      source_field: "eventbodyid",
      source_value: bodyId,
      source_url: matchedRequestId
        ? `https://a856-cityrecord.nyc.gov/RequestDetail/${matchedRequestId}`
        : legistarUrl || null,
      legistar_event_url: legistarUrl || null,
      source_receipt: `legistar:event:${eventId}:eventbodyid`,
      observed_at: observedAt,
    });
  }

  const rows = [...byKey.values()].sort(
    (left, right) =>
      Number(left.body_id) - Number(right.body_id)
      || String(left.event_date || "").localeCompare(String(right.event_date || ""))
      || Number(left.event_id) - Number(right.event_id),
  );

  return {
    schema: prior.schema || "cityscroll.council_committee_proceedings.v1",
    source_contract: prior.source_contract || "cityscroll.council_committee_proceeding_source_contract.v1",
    generated_at: clean(upcomingMeetings?.generated_at, 80) || clean(prior.generated_at, 80) || null,
    negative_rule:
      prior.negative_rule
      || "Never mint a Council committee, meeting, chair, or land-use matter edge from a display name, a City Council publisher label, or a nearby meeting date.",
    rows,
    gaps: Array.isArray(prior.gaps) ? prior.gaps : [],
  };
}

function main(argv = process.argv.slice(2)) {
  const check = argv.includes("--check");
  const existing = existsSync(OUT_PATH) ? JSON.parse(readFileSync(OUT_PATH, "utf8")) : null;
  const upcomingMeetings = existsSync(UPCOMING_PATH) ? JSON.parse(readFileSync(UPCOMING_PATH, "utf8")) : null;
  const artifact = buildCouncilCommitteeProceedings({ existing, upcomingMeetings });
  const serialized = `${JSON.stringify(artifact, null, 2)}\n`;
  const committees = new Set(artifact.rows.map((r) => r.body_id)).size;
  if (check) {
    const current = existsSync(OUT_PATH) ? readFileSync(OUT_PATH, "utf8") : "";
    if (current !== serialized) {
      throw new Error("site/data/council_committee_proceedings.json is stale; rebuild with node tools/build_council_committee_proceedings.mjs");
    }
    console.log(`council committee proceedings check ok (committees=${committees} rows=${artifact.rows.length})`);
    return;
  }
  writeFileSync(OUT_PATH, serialized);
  console.log(`wrote ${path.relative(ROOT, OUT_PATH)} committees=${committees} rows=${artifact.rows.length}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
