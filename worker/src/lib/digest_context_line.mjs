// One history line for a digest item, and the quiet-week "still open" list.
// Both read only the row or a lookup the caller already holds. Nothing here
// fetches a publisher.

const REFUSED_BASES = new Set(["name_similarity", "shared_address", "repeated_phrase_only"]);

function text(value, max = 200) {
  const result = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return result ? result.slice(0, max) : "";
}

function yearOf(value) {
  if (Number.isInteger(value) && value >= 1900 && value <= 2100) return value;
  const day = text(value, 10);
  const match = day.match(/^(\d{4})-\d{2}-\d{2}$/);
  if (!match) return null;
  const year = Number(match[1]);
  return year >= 1900 && year <= 2100 ? year : null;
}

function amountOf(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (value == null || value === "") return null;
  const parsed = Number(String(value).replace(/[$,]/g, ""));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function earlierFacts(link) {
  const earlier = link.earlier && typeof link.earlier === "object" ? link.earlier : null;
  if (!earlier) return null;
  const year = yearOf(earlier.year ?? earlier.awarded_on ?? earlier.date);
  const vendor = text(earlier.vendor, 160);
  const amount = amountOf(earlier.amount);
  if (!year || !vendor || amount == null) return null;
  return { year, vendor, amount };
}

/** A purchase-lineage link the review admitted, with a year, vendor and amount. */
export function admittedEarlierPurchase(link) {
  if (!link || typeof link !== "object") return null;
  if (link.admitted !== true) return null;
  if (link.kind && link.kind !== "purchase_lineage") return null;
  if (link.direction === "out") return null;
  if (link.review?.status !== "verified") return null;
  const basis = text(link.basis, 40).toLowerCase();
  if (basis && REFUSED_BASES.has(basis)) return null;
  const source = text(link.evidence?.source, 200);
  const locator = text(link.evidence?.locator, 200);
  if (!source || !locator) return null;
  return earlierFacts(link);
}

function candidates(row, lookup) {
  const own = row?.purchase_lineage;
  const list = [];
  if (Array.isArray(own)) list.push(...own);
  else if (own && typeof own === "object") list.push(own);
  if (!list.length && lookup && typeof lookup === "object") {
    const keys = [row?.request_id, row?.procurement_id, row?.digest_id].filter(Boolean);
    for (const key of keys) {
      const found = lookup[key] ?? lookup.by_id?.[key];
      if (Array.isArray(found)) list.push(...found);
      else if (found) list.push(found);
    }
  }
  return list;
}

/**
 * The earlier purchase to mention, or null. An unverified or incomplete link
 * is silence: the caller prints no placeholder.
 */
export function earlierPurchaseForDigestItem(row, lookup = null) {
  for (const link of candidates(row, lookup)) {
    const admitted = admittedEarlierPurchase(link);
    if (admitted) return admitted;
  }
  return null;
}

function deadlineDay(row) {
  const raw = row?.due_date || row?.deadline_date || row?.application_end || row?.event_date || "";
  const day = String(raw).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : "";
}

function rowId(row, idField) {
  return row?.[idField] || row?.request_id || row?.procurement_id || row?.meeting_id || row?.exam_number || "";
}

/**
 * Items already sent on this alert that still have a deadline ahead.
 * Weekly mail only goes out on Monday, so a seen row is from an earlier week.
 */
export function stillOpenFromEarlierWeeks(rows, { seen, idField = "request_id", today = "" } = {}) {
  const todayDay = String(today).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(todayDay)) return [];
  const known = seen instanceof Set ? seen : new Set(seen || []);
  const items = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = String(rowId(row, idField) || "");
    if (!id || !known.has(id)) continue;
    const deadline = deadlineDay(row);
    if (!deadline || deadline <= todayDay) continue;
    const title = text(row.short_title || row.title || row.duty_text, 200);
    if (!title) continue;
    items.push({ title, deadline });
  }
  return items;
}
