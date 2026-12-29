// Executive signals for one registered contract, derived once.
//
// A signal is a short, checkable reading of fields the record already carries:
// how it was procured, how long after its start it was registered, how far its
// value moved from the original award, and how much of the current value has
// been paid. Every signal names the figures it was computed from so a reader
// (the web page, the Contracts API, the assistant tools) can show or verify
// them; nothing here estimates, infers a missing field, or fills an absence.
// An input that is missing, malformed or contradictory yields no signal.

export const CONTRACT_SIGNALS_SCHEMA = "cityscroll.procurement_contract_signals.v1";

/** Signal ids, in the order a reader sees them. */
export const CONTRACT_SIGNAL_IDS = Object.freeze([
  "procurement_method",
  "retroactive_registration",
  "value_change",
  "paid_share",
]);

/** A registration is retroactive only when it follows the contract start by more than this. */
export const RETROACTIVE_REGISTRATION_MIN_DAYS = 30;

const DAY_MS = 86_400_000;
const AVERAGE_MONTH_DAYS = 30.4375;

function finite(value) {
  if (value == null || value === "") return null;
  const number = typeof value === "number" ? value : Number(String(value).replace(/[$,]/g, ""));
  return Number.isFinite(number) ? number : null;
}

function utcDay(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value ?? ""));
  if (!match) return null;
  const stamp = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const check = new Date(stamp);
  // Reject a calendar day that rolled over (2024-02-31), never repair it.
  return check.getUTCFullYear() === Number(match[1]) && check.getUTCMonth() === Number(match[2]) - 1
    && check.getUTCDate() === Number(match[3]) ? { stamp, day: match[0] } : null;
}

function round(value, places) {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
}

/** The method the publisher states, when it is a sole-source award. Null otherwise. */
function soleSourceMethod(method) {
  const stated = String(method ?? "").replace(/\s+/g, " ").trim();
  return /\bsole[\s-]*source\b/i.test(stated) ? stated.slice(0, 120) : null;
}

/**
 * @param {object} input
 * @param {string|null} input.method the publisher's stated procurement method
 * @param {string|null} input.startDate contract start, YYYY-MM-DD
 * @param {string|null} input.registrationDate registration day, YYYY-MM-DD
 * @param {{original_amount:number,current_amount:number,change_percent:number|null}|null} input.valueDelta
 * @param {number|string|null} input.paidAmount paid total over the same contract scope
 * @param {number|string|null} input.currentAmount current registered total
 * @returns {Array<object>} zero or more signals, each `{ id, label, value, detail, basis }`
 */
export function deriveContractSignals({
  method = null,
  startDate = null,
  registrationDate = null,
  valueDelta = null,
  paidAmount = null,
  currentAmount = null,
} = {}) {
  const signals = [];

  const sole = soleSourceMethod(method);
  if (sole) {
    signals.push({
      id: "procurement_method",
      label: "Sole Source",
      value: "sole_source",
      detail: null,
      basis: { method: sole },
    });
  }

  const start = utcDay(startDate);
  const registered = utcDay(registrationDate);
  if (start && registered) {
    const days = Math.round((registered.stamp - start.stamp) / DAY_MS);
    if (days > RETROACTIVE_REGISTRATION_MIN_DAYS) {
      const months = round(days / AVERAGE_MONTH_DAYS, 1);
      signals.push({
        id: "retroactive_registration",
        label: "Retroactive reg.",
        value: months,
        detail: `${months} mo after start`,
        basis: { contract_start: start.day, registration_date: registered.day, days },
      });
    }
  }

  const percent = finite(valueDelta?.change_percent);
  const original = finite(valueDelta?.original_amount);
  const current = finite(valueDelta?.current_amount);
  if (percent != null && original != null && current != null && percent !== 0) {
    const abs = Math.abs(percent);
    const shown = abs >= 1 ? Math.round(abs) : round(abs, 1);
    if (shown > 0) {
      signals.push({
        id: "value_change",
        label: `${percent > 0 ? "+" : "−"}${shown}%`,
        value: percent,
        detail: "vs award",
        basis: { original_amount: original, current_amount: current },
      });
    }
  }

  const paid = finite(paidAmount);
  const total = finite(currentAmount);
  // A payment figure above the registered total is a discrepancy the Payments
  // stage reports; it is not a share of the contract that has been paid.
  if (paid != null && total != null && paid >= 0 && total > 0 && paid <= total) {
    const share = Math.round((paid / total) * 100);
    signals.push({
      id: "paid_share",
      label: `${share}% paid`,
      value: round((paid / total) * 100, 1),
      detail: null,
      basis: { paid_amount: paid, current_amount: total },
    });
  }

  return signals;
}

const COMMENT_AWARD_SECTION = "Public Comment on Contract Awards";

/**
 * A public-comment award notice whose proposed start is earlier than the
 * comment close. `daysBeforeCommentCloses` is the calendar gap between those
 * two published days. When `today` is set, the start must already be before
 * that day so the notice is not labelled as past while the start is still ahead.
 * @returns {{proposedStart:string, commentCloses:string, daysBeforeCommentCloses:number}|null}
 */
export function proposedStartBeforeCommentClose(notice, today = null) {
  const section = String(notice?.section_name || notice?.section || "");
  if (section !== COMMENT_AWARD_SECTION) return null;
  const start = utcDay(notice?.proposed_start_date || notice?.proposed_contract_start || notice?.parsed_proposed_start);
  const close = utcDay(notice?.comment_close_date || notice?.comment_deadline || notice?.comment_by_date);
  if (!start || !close || !(start.day < close.day)) return null;
  const asOf = today == null || today === "" ? null : utcDay(today);
  if (today != null && today !== "" && !asOf) return null;
  if (asOf && !(start.day < asOf.day)) return null;
  return {
    proposedStart: start.day,
    commentCloses: close.day,
    daysBeforeCommentCloses: Math.round((close.stamp - start.stamp) / DAY_MS),
  };
}

/** Notice chip for a start that is already past and still before comments close. */
export function proposedStartCommentChipHtml(notice, today) {
  const signal = proposedStartBeforeCommentClose(notice, today);
  if (!signal) return "";
  const n = signal.daysBeforeCommentCloses;
  const unit = n === 1 ? "day" : "days";
  return `<p class="signal-chip" role="status"><span class="tag">Proposed start already passed — ${n} ${unit} before comment closes</span></p>`;
}

/** True when a stored value is a well-formed signal list (possibly empty). */
export function isContractSignalList(value) {
  return Array.isArray(value) && value.every((entry) => (
    entry && CONTRACT_SIGNAL_IDS.includes(entry.id) && typeof entry.label === "string" && entry.label
  ));
}
