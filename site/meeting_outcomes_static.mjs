import { officialSourceDisclosure, officialSourceLink } from "./affordance_grammar.mjs";
import { buildAgendaProjectGroups, renderAgendaProjectGroups } from "./agenda_project_groups.mjs";
import { resolveMatterDestination } from "./legislative_matter_availability.mjs";
import { councilMatterFollowMarkup } from "./council_matter_watch.mjs";

export const MEETING_OUTCOMES_SNAPSHOT_SCHEMA = "cityscroll.meeting_outcomes_snapshot.v1";

function clean(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function esc(value) {
  return clean(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function safeHttps(value) {
  try {
    const url = new URL(clean(value));
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function outcomeBucket(value) {
  const text = clean(value).toLowerCase();
  if (/\b(approved|adopted|confirmed|favorably|passed)\b/.test(text)) return "approved";
  if (/\bre-?refer|\breferred\b/.test(text)) return "referred";
  if (/\b(hearing held|held by|deferred|laid over|postponed|tabled)\b/.test(text)) return "held";
  return "other";
}

function countOf(value) {
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

/**
 * Normalize publisher vote tallies. Live Legistar summaries use aye/nay;
 * older fixtures may use yes/no. Map both into the first-paint yes/no keys.
 * Retain a bounded by_person sample so roll-call chips paint before the live
 * enhancement fetch — never invent persons when the publisher omitted them.
 *
 * Recorded absences are carried as their own count and their own per-person
 * label. They were previously folded into the abstain tally, which reads to a
 * resident as "was there and declined to take a position" — a claim about a
 * member's participation that the source does not make.
 */
/**
 * A named roll call is retained only when it carries exact event and agenda-item
 * references. Unbound person rows are dropped so a vote is never presented as
 * traceable to an agenda item it cannot name.
 */
export function retainBoundRollCall(votes, { eventId = null, agendaItemId = null } = {}) {
  if (!votes || typeof votes !== "object") return votes;
  const personCount = Number(votes.person_count) || (Array.isArray(votes.by_person) ? votes.by_person.length : 0);
  if (!(personCount > 0)) return votes;
  const bound = Boolean(
    votes.event_id
      && votes.event_item_id
      && eventId
      && agendaItemId
      && String(votes.event_id) === String(eventId)
      && String(votes.event_item_id) === String(agendaItemId),
  );
  if (bound) return votes;
  const hasTally = [votes.result, votes.yes, votes.no, votes.abstain, votes.absent]
    .some((value) => value != null && value !== "");
  if (!hasTally) return null;
  return {
    ...votes,
    by_person: [],
    person_count: 0,
    vote_identity: votes.vote_identity === "roll_call" ? "tally_only" : (votes.vote_identity || "tally_only"),
    event_id: null,
    event_item_id: null,
  };
}

export function compactVotes(votes, { maxPeople = 12 } = {}) {
  const row = Array.isArray(votes) ? votes.at(-1) : (votes && typeof votes === "object" ? votes : null);
  if (!row) return null;
  const counts = row.counts || {};
  const yes = countOf(counts.yes ?? counts.aye);
  const no = countOf(counts.no ?? counts.nay);
  const abstain = countOf(counts.abstain);
  const absent = countOf(counts.absent);
  const recused = countOf(counts.recused);
  const nonVoting = countOf(counts.non_voting);
  const unknown = countOf(counts.unknown);
  const peopleIn = Array.isArray(row.by_person) ? row.by_person : [];
  const people = peopleIn
    .map((person) => {
      const personId = clean(person?.person_id || person?.PersonId || person?.VotePersonId);
      const personName = clean(person?.person_name || person?.PersonName || person?.VotePersonName);
      if (!personId || !personName) return null;
      const publisherLabel = clean(person?.vote_value || person?.VoteValueName || person?.VoteValue);
      return {
        person_id: personId,
        person_name: personName.slice(0, 80),
        vote_bucket: clean(person?.vote_bucket) || publisherLabel || null,
        // The publisher's own word for this row, so the page can show "Absent"
        // or "Bereavement" rather than a class name that flattens them.
        vote_value: publisherLabel || null,
        vote_participation: clean(person?.vote_participation) || null,
      };
    })
    .filter(Boolean)
    .slice(0, Math.max(0, Number(maxPeople) || 0));
  const voteIdentity = clean(row.vote_identity)
    || (people.length ? "roll_call" : null);
  const publishedValues = (Array.isArray(row.published_vote_values) ? row.published_vote_values : [])
    .map((entry) => ({
      vote_value: clean(entry?.vote_value),
      rows: countOf(entry?.rows) ?? 0,
    }))
    .filter((entry) => entry.vote_value);
  const result = {
    result: clean(row.result || row.action || row.vote_result) || null,
    yes,
    no,
    abstain,
    absent,
    recused,
    non_voting: nonVoting,
    unknown,
    published_vote_values: publishedValues,
    event_id: clean(row.event_id) || null,
    event_item_id: clean(row.event_item_id) || null,
    vote_identity: voteIdentity || null,
    person_count: people.length
      || (Number.isFinite(Number(row.person_count)) ? Number(row.person_count) : 0),
    by_person: people,
  };
  const hasTally = [result.result, result.yes, result.no, result.abstain, result.absent]
    .some((value) => value != null && value !== "");
  if (!hasTally && !people.length) return null;
  return result;
}

export function compactMeetingOutcomeRecord(record) {
  const requestId = clean(record?.request_id || record?.notice?.request_id);
  if (!requestId) return null;
  if (record?.join?.matched !== true) {
    return { request_id: requestId, snapshot_state: "absent" };
  }
  const event = record.council_event || {};
  const documents = (event.documents || []).map((doc) => ({
    name: clean(doc?.name || doc?.category || "Decision document"),
    url: safeHttps(doc?.url),
  })).filter((doc) => doc.url).slice(0, 8);
  const matters = new Map();
  for (const item of record.agenda_items || []) {
    for (const matter of item?.matters || []) {
      const id = clean(matter?.matter_id || matter?.matter_file);
      if (!id) continue;
      const key = clean(matter.matter_file || matter.matter_id);
      const prior = matters.get(key) || { actions: [], documents: [], item_actions: [] };
      const outcome = clean(matter.outcome || matter.passed || matter.status);
      if (outcome && !prior.actions.includes(outcome)) prior.actions.push(outcome);
      const matterDocuments = (matter.documents || []).map((doc) => ({
        name: clean(doc?.name || "Matter document"),
        url: safeHttps(doc?.url),
      })).filter((doc) => doc.url);
      // One meeting can take more than one action on one matter — a hearing and
      // a layover, or a hearing and an approval. Each is its own agenda item and
      // has its own roll call, or none. They are kept apart here so a vote taken
      // on one action is never shown against the other.
      const agendaItemId = clean(matter.agenda_item_id || item?.agenda_item_id);
      const eventId = clean(event.event_id) || null;
      const itemVotes = retainBoundRollCall(compactVotes(matter.votes), {
        eventId,
        agendaItemId,
      });
      if (agendaItemId && !prior.item_actions.some((row) => row.agenda_item_id === agendaItemId)) {
        prior.item_actions.push({
          agenda_item_id: agendaItemId,
          action: outcome || null,
          vote_state: itemVotes?.person_count > 0 ? "roll_call_recorded" : (itemVotes ? "tally_recorded" : "no_roll_call_recorded"),
          votes: itemVotes,
        });
      }
      matters.set(key, {
        ...prior,
        matter_id: clean(matter.matter_id) || null,
        matter_file: clean(matter.matter_file) || null,
        matter_url: safeHttps(matter.matter_url),
        title: clean(matter.title || item.title) || key,
        outcome: outcome || prior.outcome || null,
        votes: itemVotes || prior.votes || null,
        documents: [...prior.documents, ...matterDocuments]
          .filter((doc, index, rows) => rows.findIndex((other) => other.url === doc.url) === index)
          .slice(0, 6),
      });
    }
  }
  return {
    request_id: requestId,
    snapshot_state: "present",
    event: {
      event_id: clean(event.event_id) || null,
      name: clean(event.body_name || event.title) || "Council meeting",
      date: clean(event.event_date || event.start_time).slice(0, 10) || null,
      url: safeHttps(event.event_url),
      documents,
    },
    matters: [...matters.values()].slice(0, 40),
  };
}

export function buildMeetingOutcomesSnapshot(records, { generatedAt = new Date().toISOString() } = {}) {
  const byNotice = {};
  for (const record of records || []) {
    const compact = compactMeetingOutcomeRecord(record);
    if (compact) byNotice[compact.request_id] = compact;
  }
  const values = Object.values(byNotice);
  return {
    schema: MEETING_OUTCOMES_SNAPSHOT_SCHEMA,
    generated_at: generatedAt,
    delivery_tier: "inline-at-build",
    record_count: values.length,
    present_count: values.filter((row) => row.snapshot_state === "present").length,
    absent_count: values.filter((row) => row.snapshot_state === "absent").length,
    by_notice: byNotice,
  };
}

const UTC_MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function utcDateLabel(iso) {
  const parsed = Date.parse(iso || "");
  if (!Number.isFinite(parsed)) return null;
  const date = new Date(parsed);
  return `${UTC_MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
}

function staleOutcomesNote(snapshotOrRecord, record) {
  const freshness = snapshotOrRecord?.schema === MEETING_OUTCOMES_SNAPSHOT_SCHEMA
    ? snapshotOrRecord.freshness
    : (record?.freshness || null);
  if (freshness?.state !== "stale") return "";
  const generatedAt = snapshotOrRecord?.schema === MEETING_OUTCOMES_SNAPSHOT_SCHEMA
    ? snapshotOrRecord.generated_at
    : record?.snapshot_generated_at;
  const when = utcDateLabel(generatedAt);
  const whenText = when ? `on ${when}` : "earlier";
  return `<p class="note" data-meeting-outcomes-freshness="stale">These Council decision records were last refreshed ${esc(whenText)}. A newer refresh did not succeed, so this page shows that last copy.</p>`;
}

// `matterGeneration` names the published matter generation a caller holds (a
// test reading a frozen fixture, a build step reading a candidate artifact);
// production callers omit it and read the published index.
export function renderMeetingOutcomesFirstPaint(snapshotOrRecord, requestId, { lookup, matterGeneration } = {}) {
  const record = snapshotOrRecord?.schema === MEETING_OUTCOMES_SNAPSHOT_SCHEMA
    ? snapshotOrRecord.by_notice?.[clean(requestId)]
    : snapshotOrRecord;
  if (!record) return "";
  const staleNote = staleOutcomesNote(snapshotOrRecord, record);
  const staleAttr = staleNote ? ` data-meeting-outcomes-freshness="stale"` : "";
  if (record.snapshot_state !== "present") {
    return `<section class="meeting-outcomes-static" data-meeting-outcomes-first-paint="1" data-meeting-outcomes-state="absent"${staleAttr}>
      <div class="chain-h">Decision documents and outcomes</div>
      ${staleNote}
      <div class="note">No decision documents published for this meeting.</div>
    </section>`;
  }
  const event = record.event || {};
  const eventLink = event.url
    ? officialSourceLink({ href: event.url, label: event.name, className: "view meeting-source-link", escape: esc })
    : esc(event.name);
  const allDocuments = [
    ...(event.documents || []),
    ...(record.matters || []).flatMap((matter) => matter.documents || []),
  ].filter((doc, index, rows) => rows.findIndex((other) => other.url === doc.url) === index);
  const officialItems = [
    ...allDocuments.map((doc) => ({ href: doc.url, label: doc.name })),
    ...(record.matters || []).filter((matter) => matter.matter_url).map((matter) => ({
      href: matter.matter_url,
      label: matter.matter_file || matter.matter_id || "Meeting matter",
    })),
  ];
  const matters = (record.matters || []).map((matter) => {
    const label = clean(matter.outcome || matter.actions?.at(-1));
    const votes = matter.votes || null;
    const hasTally = votes && [votes.yes, votes.no, votes.abstain, votes.absent].some((n) => n != null);
    const people = Array.isArray(votes?.by_person) ? votes.by_person : [];
    const rollCall = votes?.vote_identity === "roll_call" || people.length > 0;
    // Absences are counted and named separately from abstentions. A member who
    // was not there did not abstain, and a tally that says otherwise is wrong
    // about that member rather than merely imprecise.
    const notVoting = [
      votes?.abstain ? `${votes.abstain} abstain` : "",
      votes?.absent ? `${votes.absent} absent` : "",
      votes?.recused ? `${votes.recused} recused` : "",
      votes?.non_voting ? `${votes.non_voting} not voting` : "",
    ].filter(Boolean).join(" · ");
    const tally = hasTally
      ? `<p class="meeting-sub">${votes.yes ?? "—"} yes · ${votes.no ?? "—"} no${notVoting ? ` · ${esc(notVoting)}` : ""}</p>`
      : "";
    const names = people.slice(0, 6).map((person) => esc(person.person_name)).filter(Boolean);
    const more = Math.max(0, (Number(votes?.person_count) || people.length) - names.length);
    const rollCallChip = rollCall && names.length
      ? `<p class="meeting-sub meeting-roll-call-static" data-vote-identity="roll_call" data-official-count="${esc(String(votes?.person_count || people.length))}">Roll call: ${names.join(", ")}${more > 0 ? ` (+${more} more)` : ""}</p>`
      : "";
    const vote = `${tally}${rollCallChip}`;
    const fileLabel = matter.matter_file || matter.matter_id;
    // The same availability rule every other matter surface uses: a published
    // local history, this matter's own official address, or plain text.
    const destination = resolveMatterDestination(matter, matterGeneration === undefined
      ? {}
      : { published: matterGeneration, lookup: matterGeneration });
    const file = destination.availability === "local_history"
      ? `<a class="meeting-file meeting-matter-link ui-constellation-link" href="${esc(destination.href)}" data-matter-id="${esc(matter.matter_id)}" data-matter-availability="local_history">${esc(fileLabel)}</a>`
      : destination.availability === "official_record"
        ? officialSourceLink({
          href: destination.href,
          label: fileLabel,
          className: "meeting-file meeting-matter-link",
          attributes: { "data-matter-id": matter.matter_id, "data-matter-availability": "official_record" },
          escape: esc,
          newTabLabel: "(opens in new tab)",
        })
        : `<span class="meeting-file" data-matter-availability="unavailable">${esc(fileLabel)}</span>`;
    const follow = councilMatterFollowMarkup({ lens: "meetings", matter_id: matter.matter_id }, {
      label: `Follow ${fileLabel}`,
      className: "matter-follow-link meeting-matter-follow",
    });
    return `<li class="meeting-matter" data-outcome-bucket="${outcomeBucket(label)}" data-matter-id="${esc(matter.matter_id)}">
      <div class="meeting-matter-main"><div>${file}<p class="meeting-title">${esc(matter.title)}</p>${vote}${follow}</div>
      ${label ? `<span class="meeting-badge meeting-badge--${outcomeBucket(label)}">${esc(label)}</span>` : ""}</div>
    </li>`;
  }).join("");
  // The same agenda, indexed by the land use projects its matters belong to.
  // It is an index over the list below, never a replacement for it: the agenda
  // itself is rendered whole either way, and an agenda the accepted bridge never
  // joined renders no group furniture at all.
  const projectGroups = renderAgendaProjectGroups(
    buildAgendaProjectGroups(record.matters, {
      ...(lookup !== undefined ? { lookup } : {}),
      ...(matterGeneration !== undefined ? { published: matterGeneration } : {}),
    }),
  );
  return `<section class="meeting-outcomes-static" data-meeting-outcomes-first-paint="1" data-meeting-outcomes-state="present"${staleAttr}>
    <div class="chain-h">Decision documents and outcomes</div>
    ${staleNote}
    <div class="note">Matched ${eventLink}${event.date ? ` · ${esc(event.date)}` : ""}</div>
    ${officialItems.length
      ? `<div class="meeting-event-docs"><span class="meeting-docs-lbl">Decision documents</span>${officialSourceDisclosure({ items: officialItems, label: "Open official meeting records", className: "meeting-source-disclosure", escape: esc })}</div>`
      : `<div class="note">No decision documents published for this meeting.</div>`}
    ${projectGroups}
    ${matters ? `<ol class="meeting-agenda">${matters}</ol>` : ""}
  </section>`;
}
