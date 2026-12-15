// The wire contract for the bound row judge. Delivery consumes its decisions.
const PLACES = ["Bronx", "Brooklyn", "Manhattan", "Queens", "Staten Island", "Citywide"];
const CERTIFICATIONS = [null, "yes", "applying", "no"];
const PRIORITIES = ["work", "response", "location", "mwbe"];
const PROFILE_FIELDS = ["work", "places", "days", "priorities", "certification", "categories"];
const REQUEST_ID = /^\d{11}$/;
const BATCH_SIZE = 60;
const TIMEOUT_MS = 2_000;

function closed(value, fields) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key));
}

function list(value, max, valid) {
  return Array.isArray(value) && value.length <= max && Array.from(value).every(valid);
}

/** Keep a fixed property order for subscription identity. Preserve the submitted answers. */
export function canonicalWatchJudge(value) {
  if (!closed(value, ["floor", "profile"]) || !["possible", "strong"].includes(value.floor)) return null;
  const { floor, profile } = value;
  if (!closed(profile, PROFILE_FIELDS)) return null;
  const { work, places, days, priorities, certification, categories } = profile;
  if (typeof work !== "string" || work.length > 200) return null;
  if (!list(places, 6, (place) => PLACES.includes(place))) return null;
  if (!Number.isInteger(days) || days < 0 || days > 365) return null;
  if (!closed(priorities, PRIORITIES)) return null;
  const weights = PRIORITIES.map((key) => priorities[key]);
  if (!weights.every((n) => Number.isInteger(n) && n >= 0 && n <= 100)
      || weights.reduce((total, n) => total + n, 0) !== 100) return null;
  if (!CERTIFICATIONS.includes(certification)) return null;
  if (!list(categories, 20, (code) => typeof code === "string" && /^\d{1,3}$/.test(code))) return null;
  return {
    floor,
    profile: {
      work, places: [...places], days,
      priorities: Object.fromEntries(PRIORITIES.map((key) => [key, priorities[key]])),
      certification, categories: [...categories],
    },
  };
}

function projectRow(row) {
  const { request_id, short_title, agency_name, due_date } = row;
  const projected = { request_id, short_title, agency_name: agency_name ?? "", due_date: due_date ?? "" };
  for (const key of ["category_description", "selection_method_description"]) {
    if (typeof row[key] === "string") projected[key] = row[key];
  }
  return projected;
}

function readDecisions(answer, batch) {
  if (!answer || answer.ok === false || typeof answer.model !== "string" || !answer.model
      || !Array.isArray(answer.judged) || answer.judged.length !== batch.length
      || !Array.isArray(answer.kept) || answer.kept.length > batch.length) return null;

  const pending = new Set(batch.map((row) => row.request_id));
  const notes = new Map();
  for (const row of answer.judged) {
    if (!row || !pending.delete(row.request_id) || ![null, "strong", "possible", "weak"].includes(row.verdict)
        || (row.points !== null && !Number.isInteger(row.points)) || !Number.isInteger(row.checked)
        || (row.verdict === null ? row.note !== null : typeof row.note !== "string" || !row.note || row.note.length > 80)) return null;
    notes.set(row.request_id, row.note);
  }
  const kept = new Map();
  for (const id of answer.kept) {
    if (kept.has(id) || !notes.get(id)) return null;
    kept.set(id, notes.get(id));
  }
  return kept;
}

/** Return the kept rows in source order, or null if any batch failed. */
export async function judgeWatchRows(binding, choice, rows) {
  const judge = canonicalWatchJudge(choice);
  if (!judge || typeof binding?.judge !== "function") return null;

  // The judge's exact identifier is a City Record request ID. Other procurement
  // records and forecasts cannot be admitted by this service.
  const candidates = rows.filter((row) => typeof row.request_id === "string" && REQUEST_ID.test(row.request_id));
  const deadline = performance.now() + TIMEOUT_MS;
  let timedOut = false;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve(null);
    }, TIMEOUT_MS);
  });
  const batches = async () => {
    const keptRows = [];
    // Exercise the service even for an empty candidate set.
    for (let offset = 0; offset < Math.max(1, candidates.length); offset += BATCH_SIZE) {
      const source = candidates.slice(offset, offset + BATCH_SIZE);
      const batch = source.map(projectRow);
      const answer = await binding.judge({ ...judge, rows: batch });
      if (timedOut || performance.now() >= deadline) return null;
      const kept = readDecisions(answer, batch);
      if (!kept) return null;
      for (const row of source) {
        if (kept.has(row.request_id)) keptRows.push({ ...row, watch_judge_note: kept.get(row.request_id) });
      }
    }
    return keptRows;
  };
  try {
    return await Promise.race([batches(), timeout]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
