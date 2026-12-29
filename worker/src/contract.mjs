// Dated lifecycle milestones for one contract. A stage is included only when a
// real calendar day is on the record. A missing stage is omitted. Omission is
// not a claim that the stage did not happen.

const DAY = /^(\d{4})-(\d{2})-(\d{2})/;

export const CONTRACT_MILESTONE_TITLE = "Dates on record";
export const CONTRACT_MILESTONE_NOTE = "Stages without a date on this record are left off. That does not mean they did not happen.";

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

function firstListedDay(record, left, right, third) {
  return calendarDay(record?.[left]) || calendarDay(record?.[right]) || calendarDay(record?.[third]);
}

function milestoneList(record) {
  if (!record || typeof record !== "object") return [];
  const listed = [];
  const solicitation = firstListedDay(record, "solicitation_publish_date", "solicitation_date", "solicitation_on");
  const comment = firstListedDay(record, "public_comment_date", "comment_publish_date", "award_publish_date");
  const pending = firstListedDay(record, "received_date", "pending_received_date", "comptroller_received_date");
  const registered = firstListedDay(record, "registration_date", "registered_date", "registered_on");
  if (solicitation) listed.push({ id: "solicitation", label: "Solicitation", date: solicitation });
  if (comment) listed.push({ id: "public_comment", label: "Public comment", date: comment });
  if (pending) listed.push({ id: "comptroller_pending", label: "Comptroller pending receipt", date: pending });
  if (registered) listed.push({ id: "registered", label: "Registered", date: registered });
  return listed;
}

function sameContract(row, pin, contractId) {
  if (!row || typeof row !== "object") return false;
  if (pin && pinKey(row.pin || row.epin) === pin) return true;
  if (contractId && String(row.contract_id || row.contractId || "").trim() === contractId) return true;
  return false;
}

function matchBounded(rows, pin, contractId) {
  const list = Array.isArray(rows) ? rows : [];
  for (let index = 0; index < 16; index += 1) {
    if (sameContract(list[index], pin, contractId)) return list[index];
  }
  return null;
}

function stratumTop(document, name) {
  return document?.pending_past_start?.by_stratum?.[name]?.top;
}

/**
 * Milestones linked to a contract inside a lifecycle-clock document.
 * Returns [] when nothing on the record is dated. Never invents a stage.
 * The published file keeps at most 25 rows in each stratum list. This read
 * uses the first 16 of each list.
 */
export function milestonesForContract(document, query = {}) {
  const pin = pinKey(query.pin || query.epin || query.fields?.pin);
  const contractId = String(query.contract_id || query.contractId || query.fields?.contract_id || "").trim();
  const fromRecord = milestoneList(query);
  if (!pin && !contractId) return fromRecord;
  const hit = matchBounded(stratumTop(document, "standard"), pin, contractId)
    || matchBounded(stratumTop(document, "council_or_borough_discretionary"), pin, contractId)
    || matchBounded(stratumTop(document, "master_agreement_pool"), pin, contractId)
    || matchBounded(document?.contracts, pin, contractId);
  if (!hit) return fromRecord;
  const fromClock = milestoneList(hit);
  if (!fromRecord.length) return fromClock;
  const havePending = fromRecord.some((item) => item.id === "comptroller_pending") || fromClock.some((item) => item.id === "comptroller_pending");
  const haveRegistered = fromRecord.some((item) => item.id === "registered") || fromClock.some((item) => item.id === "registered");
  const haveSolicitation = fromRecord.some((item) => item.id === "solicitation") || fromClock.some((item) => item.id === "solicitation");
  const haveComment = fromRecord.some((item) => item.id === "public_comment") || fromClock.some((item) => item.id === "public_comment");
  const merged = [];
  if (haveSolicitation) merged.push(fromRecord.find((item) => item.id === "solicitation") || fromClock.find((item) => item.id === "solicitation"));
  if (haveComment) merged.push(fromRecord.find((item) => item.id === "public_comment") || fromClock.find((item) => item.id === "public_comment"));
  if (havePending) merged.push(fromRecord.find((item) => item.id === "comptroller_pending") || fromClock.find((item) => item.id === "comptroller_pending"));
  if (haveRegistered) merged.push(fromRecord.find((item) => item.id === "registered") || fromClock.find((item) => item.id === "registered"));
  return merged.filter(Boolean);
}
