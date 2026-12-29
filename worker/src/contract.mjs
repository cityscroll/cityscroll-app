// Dated lifecycle milestones for one contract. A stage is included only when a
// real calendar day is on the record. A missing stage is omitted. Omission is
// not a claim that the stage did not happen.

const DAY = /^(\d{4})-(\d{2})-(\d{2})/;

const MILESTONES = Object.freeze([
  Object.freeze({
    id: "solicitation",
    label: "Solicitation",
    fields: ["solicitation_publish_date", "solicitation_date"],
  }),
  Object.freeze({
    id: "public_comment",
    label: "Public comment",
    fields: ["public_comment_date", "comment_publish_date", "award_publish_date"],
  }),
  Object.freeze({
    id: "comptroller_pending",
    label: "Comptroller pending receipt",
    fields: ["received_date", "pending_received_date", "comptroller_received_date"],
  }),
  Object.freeze({
    id: "registered",
    label: "Registered",
    fields: ["registration_date", "registered_date"],
  }),
]);

function calendarDay(value) {
  const match = DAY.exec(String(value ?? "").trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  return match[0];
}

function pinKey(value) {
  return String(value ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

function firstDay(record, fields) {
  if (!record || typeof record !== "object") return null;
  for (const field of fields) {
    const day = calendarDay(record[field]);
    if (day) return day;
  }
  return null;
}

function milestoneList(record) {
  const listed = [];
  for (const milestone of MILESTONES) {
    const date = firstDay(record, milestone.fields);
    if (!date) continue;
    listed.push({ id: milestone.id, label: milestone.label, date });
  }
  if (Array.isArray(record?.milestones)) {
    for (const entry of record.milestones) {
      if (!entry || typeof entry !== "object") continue;
      const id = String(entry.id || entry.stage || "").trim();
      const known = MILESTONES.find((milestone) => milestone.id === id);
      const date = calendarDay(entry.date || entry.on);
      if (!known || !date || listed.some((item) => item.id === known.id)) continue;
      listed.push({ id: known.id, label: known.label, date });
    }
  }
  return listed;
}

function clockRows(document) {
  const rows = [];
  const pending = document?.pending_past_start;
  const strata = pending?.by_stratum && typeof pending.by_stratum === "object" ? Object.values(pending.by_stratum) : [];
  for (const stratum of strata) {
    if (Array.isArray(stratum?.top)) rows.push(...stratum.top);
  }
  if (Array.isArray(pending?.all?.top)) rows.push(...pending.all.top);
  for (const key of ["contracts", "linked_contracts", "milestone_rows"]) {
    if (Array.isArray(document?.[key])) rows.push(...document[key]);
  }
  return rows.filter((row) => row && typeof row === "object");
}

function identifiers(record) {
  if (!record || typeof record !== "object") return { pins: [], contractIds: [] };
  const pins = [
    record.pin, record.epin, record.e_pin, record.pin_epin,
    record.fields?.pin, record.fields?.epin, record.identity?.pin,
  ].map(pinKey).filter((pin) => pin.length >= 8);
  const contractIds = [
    record.contract_id, record.contractId, record.prime_contract_id,
    record.fields?.contract_id,
  ].map((value) => String(value ?? "").trim()).filter(Boolean);
  return { pins: [...new Set(pins)], contractIds: [...new Set(contractIds)] };
}

/**
 * Milestones linked to a contract inside a lifecycle-clock document.
 * Returns [] when nothing on the record is dated. Never invents a stage.
 */
export function milestonesForContract(document, query = {}) {
  const wanted = identifiers(query);
  if (!wanted.pins.length && !wanted.contractIds.length) {
    return milestoneList(query);
  }
  const matched = clockRows(document).filter((row) => {
    const rowIds = identifiers(row);
    return wanted.pins.some((pin) => rowIds.pins.includes(pin))
      || wanted.contractIds.some((id) => rowIds.contractIds.includes(id));
  });
  const merged = {};
  for (const row of matched) Object.assign(merged, row);
  const fromClock = milestoneList(merged);
  const fromRecord = milestoneList(query);
  const byId = new Map(fromRecord.map((item) => [item.id, item]));
  for (const item of fromClock) if (!byId.has(item.id)) byId.set(item.id, item);
  return MILESTONES.map((milestone) => byId.get(milestone.id)).filter(Boolean);
}

export const CONTRACT_MILESTONE_TITLE = "Dates on record";
export const CONTRACT_MILESTONE_NOTE = "Stages without a date on this record are left off. That does not mean they did not happen.";
