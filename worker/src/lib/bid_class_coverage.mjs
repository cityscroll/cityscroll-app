// Opt-in per-class census for two DCAS bid-tabulation openings.
// Counts stay unpublished unless the caller opts in and every page,
// class, firm, and source hash agrees. Two openings do not support a comparison.
// Page text is read only through the 16-page ceiling; a longer sheet fails closed.

import { joinPinToBidNumber, normId } from "./bid_tabulations_join.mjs";

export const COVERAGE_CALCULATION_VERSION = 1;

/** Openings this calculation is allowed to census. */
export const BOUNDED_OPENING_IDS = ["85725B0111", "85726B0012"];

const MAX_CENSUS_PAGES = 16;
const MINIMUM_COMPARISON_OPENINGS = 3;

const SKIP_PREFIXES = [
  "NYC DEPARTMENT",
  "OFFICE OF CITY",
  "EPIN:",
  "BID TITLE:",
  "BID OPENING DATE:",
  "PROCUREMENT ANALYST",
  "FOR INFORMATIONAL",
  "VENDORS",
  "RESPONSE PRICE",
];

const CLASS_PREFIX = "CLASS AWARD ";

function sameIdSet(ids) {
  const list = Array.isArray(ids) ? ids : [];
  if (list.length !== BOUNDED_OPENING_IDS.length) return false;
  const first = normId(list[0]);
  const second = normId(list[1]);
  if (!first || first === second) return false;
  return BOUNDED_OPENING_IDS.includes(first) && BOUNDED_OPENING_IDS.includes(second);
}

function responseKind(cell) {
  if (cell === "NO BID") return "no_bid";
  if (cell === "BLANK") return "blank";
  if (cell === "CORRECTED") return "corrected";
  return "priced";
}

function isDigitCode(code) {
  return code >= 48 && code <= 57;
}

function isShortDigits(token) {
  const text = String(token || "");
  if (!text || text.length > 8) return false;
  for (let index = 0; index < 8; index += 1) {
    if (index >= text.length) return true;
    if (!isDigitCode(text.charCodeAt(index))) return false;
  }
  return false;
}

function isSkipLine(line) {
  const upper = line.toUpperCase();
  for (let index = 0; index < SKIP_PREFIXES.length; index += 1) {
    if (upper.startsWith(SKIP_PREFIXES[index])) return true;
  }
  return false;
}

function isDigitSpan(text, start, end) {
  if (end <= start || end - start > 16) return false;
  for (let index = 0; index < 16; index += 1) {
    if (start + index >= end) return true;
    if (!isDigitCode(text.charCodeAt(start + index))) return false;
  }
  return false;
}

function isPriceCell(cell) {
  if (cell === "NO BID" || cell === "BLANK" || cell === "CORRECTED") return true;
  let text = cell;
  if (text.charCodeAt(0) === 36) text = text.slice(1);
  const dot = text.lastIndexOf(".");
  if (dot <= 0 || text.length !== dot + 3) return false;
  if (!isDigitSpan(text, dot + 1, text.length)) return false;
  const dollars = text.slice(0, dot);
  if (!dollars.includes(",")) return dollars.length <= 12 && isDigitSpan(dollars, 0, dollars.length);
  const parts = dollars.split(",");
  if (parts.length < 2 || parts.length > 6) return false;
  if (parts[0].length < 1 || parts[0].length > 3 || !isDigitSpan(parts[0], 0, parts[0].length)) return false;
  for (let index = 1; index < 6; index += 1) {
    if (index >= parts.length) return true;
    if (parts[index].length !== 3 || !isDigitSpan(parts[index], 0, 3)) return false;
  }
  return false;
}

function splitFirmPrice(line) {
  const trimmed = line.trim();
  const gap = trimmed.lastIndexOf("  ");
  if (gap <= 0) return null;
  const firm = trimmed.slice(0, gap).trim();
  const cell = trimmed.slice(gap).trim();
  if (!firm || !cell || !isPriceCell(cell)) return null;
  return { firm, cell };
}

function hasFirm(rows, firm) {
  for (let index = 0; index < rows.length; index += 1) {
    if (rows[index].firm === firm) return true;
  }
  return false;
}

function classToken(line) {
  if (!line.startsWith(CLASS_PREFIX)) return null;
  return line.slice(CLASS_PREFIX.length).trim();
}

/**
 * Read class rows from already-extracted page text.
 * A page with no letters is blank. A NO BID, blank, or corrected cell is not a price.
 * @param {string[]} pages
 */
export function extractOpeningPages(pages) {
  const classes = [];
  const blankPages = [];
  const errors = [];
  let current = null;
  const list = Array.isArray(pages) ? pages : [];
  if (list.length > MAX_CENSUS_PAGES) {
    errors.push({ code: "missing_page", pages: list.length, page_count: MAX_CENSUS_PAGES });
    return { classes, blankPages, errors };
  }

  for (let index = 0; index < 16; index += 1) {
    if (index >= list.length) break;
    const page = index + 1;
    const lines = String(list[index] ?? "").split("\n");
    let meaningful = false;
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex].trim();
      if (!line) continue;
      const token = classToken(line);
      if (token !== null) {
        meaningful = true;
        if (!isShortDigits(token)) {
          errors.push({ code: "merged_classes", page, detail: line });
          current = null;
          continue;
        }
        current = { class_id: token, label: line, page, rows: [] };
        classes.push(current);
        continue;
      }
      if (isSkipLine(line)) {
        meaningful = true;
        continue;
      }
      const rowMatch = splitFirmPrice(line);
      if (!rowMatch) {
        meaningful = true;
        errors.push({ code: "unparsed_line", page, detail: line });
        continue;
      }
      meaningful = true;
      if (!current) {
        current = { class_id: null, label: null, page, rows: [] };
        classes.push(current);
      }
      if (hasFirm(current.rows, rowMatch.firm)) {
        errors.push({
          code: "duplicate_firm",
          class_id: current.class_id,
          firm: rowMatch.firm,
          page,
        });
      }
      const kind = responseKind(rowMatch.cell);
      current.rows.push({
        firm: rowMatch.firm,
        response_kind: kind,
        price_text: kind === "priced" ? rowMatch.cell : null,
        response_text: rowMatch.cell,
        page,
      });
    }
    if (!meaningful) blankPages.push(page);
  }

  for (let index = 0; index < classes.length; index += 1) {
    if (classes[index].rows.length === 0) {
      errors.push({
        code: "empty_class",
        class_id: classes[index].class_id,
        page: classes[index].page,
      });
    }
  }

  return { classes, blankPages, errors };
}

function classCensus(entry, trace) {
  const priced = entry.rows.filter((row) => row.response_kind === "priced");
  const excluded = entry.rows.filter((row) => row.response_kind !== "priced");
  return {
    class_id: entry.class_id,
    label: entry.label,
    page: entry.page,
    received: entry.rows.length,
    priced: priced.length,
    awarded: null,
    responsive: null,
    priced_firms: priced.map((row) => row.firm),
    excluded_firms: excluded.map((row) => ({ firm: row.firm, response_kind: row.response_kind })),
    rows: entry.rows.map((row) => ({ ...row, ...trace })),
  };
}

function censusClasses(classes, trace) {
  const out = [];
  for (let index = 0; index < classes.length; index += 1) {
    out.push(classCensus(classes[index], trace));
  }
  return out;
}

function tallyKey(classId, row) {
  const kind = row.response_kind ?? row.kind;
  const price = kind === "priced" ? (row.price_text ?? row.price ?? null) : null;
  return JSON.stringify([classId, row.firm, kind, price, row.page]);
}

function keysForClass(entry) {
  const rows = entry?.rows || [];
  const keys = [];
  for (let index = 0; index < rows.length; index += 1) {
    keys.push(tallyKey(entry.class_id, rows[index]));
  }
  return keys;
}

function collectKeys(classes) {
  let keys = [];
  const list = classes || [];
  for (let index = 0; index < list.length; index += 1) {
    keys = keys.concat(keysForClass(list[index]));
  }
  return keys;
}

function classIds(classes) {
  const ids = [];
  const list = classes || [];
  for (let index = 0; index < list.length; index += 1) {
    ids.push(list[index].class_id);
  }
  return ids;
}

function sameList(got, want) {
  if (got.length !== want.length) return false;
  for (let index = 0; index < got.length; index += 1) {
    if (!Object.is(got[index], want[index])) return false;
  }
  return true;
}

function tallyAgrees(extracted, tally) {
  const wantClasses = tally?.classes || [];
  const blankGot = extracted.blankPages.join(",");
  const blankWant = [...(tally?.blank_pages || [])].join(",");
  return {
    rows: sameList(collectKeys(extracted.classes), collectKeys(wantClasses)),
    blanks: blankGot === blankWant,
    classes: sameList(classIds(extracted.classes), classIds(wantClasses)),
  };
}

function withheld(reason) {
  return {
    calculation_version: COVERAGE_CALCULATION_VERSION,
    status: "withheld",
    reason,
    publishable: false,
    use_source_records: true,
    accusation: null,
    comparison_supported: false,
    comparison: null,
    openings: null,
  };
}

function indexCell(html, label) {
  const match = new RegExp(`data-label="${label}">([^<]*)<`).exec(html);
  return match ? match[1] : null;
}

function indexRowAgrees(opening) {
  const html = String(opening.index?.row_html || "");
  const href = opening.index?.href;
  return html.includes(`>${opening.opening_id}</a>`)
    && Boolean(href)
    && html.includes(`href="${href}"`)
    && indexCell(html, "Bid Title") === opening.index?.title
    && indexCell(html, "Bid Opening Date") === opening.index?.opening_date;
}

function boundedJoinIndex() {
  return { exact: new Set(BOUNDED_OPENING_IDS) };
}

function orderTwo(results) {
  if (results.length === 2 && results[0].opening_id.localeCompare(results[1].opening_id) > 0) {
    const first = results[0];
    results[0] = results[1];
    results[1] = first;
  }
  return results;
}

/**
 * Census the bounded openings. Without `enabled: true` the result is withheld
 * and the caller keeps the source records. Awarded and responsive stay null:
 * a response price is not an award and not a responsiveness finding.
 *
 * @param {object} packet retained page text, index rows, hashes, and an independent tally
 * @param {{ enabled?: boolean, recordedAt?: string }} [options]
 */
export function reconcileBidClassCoverage(packet, options = {}) {
  if (!options.enabled) return withheld("opt_in_required");
  const openings = Array.isArray(packet?.openings) ? packet.openings : [];
  if (!sameIdSet(openings.map((opening) => opening?.opening_id))) {
    return withheld("unreconciled_population");
  }
  const pinnedIndex = packet?.release?.index_sha256;
  const observedIndex = packet?.observed_index_sha256 ?? pinnedIndex;
  if (!pinnedIndex || observedIndex !== pinnedIndex) return withheld("release_mismatch");

  const joinIndex = boundedJoinIndex();
  const results = [];
  for (let index = 0; index < openings.length; index += 1) {
    const opening = openings[index];
    const hit = joinPinToBidNumber(opening.opening_id, joinIndex);
    const trace = {
      index_href: opening.index?.href || null,
      index_url: packet.release?.index_url || null,
      source_url: opening.index?.source_url || null,
    };
    const base = {
      opening_id: normId(opening.opening_id),
      join: hit && hit.method === "exact" ? hit : null,
      index: {
        title: opening.index?.title || null,
        opening_date: opening.index?.opening_date || null,
        href: opening.index?.href || null,
        source_url: opening.index?.source_url || null,
      },
      pdf: {
        sha256: opening.pdf?.sha256 || null,
        bytes: opening.pdf?.bytes ?? null,
        page_count: opening.pdf?.page_count ?? null,
      },
      classes: [],
      blank_pages: [],
      errors: [],
      status: "not_covered",
      reason: null,
    };

    if (!hit || hit.method !== "exact" || hit.bid_number !== normId(opening.opening_id)) {
      base.reason = "title_only_rejected";
      base.errors.push({ code: "title_only_rejected" });
      results.push(base);
      continue;
    }
    if (!indexRowAgrees(opening)) {
      base.reason = "index_mismatch";
      base.errors.push({ code: "index_mismatch" });
      results.push(base);
      continue;
    }
    const observedPdf = opening.pdf?.observed_sha256 ?? opening.pdf?.sha256;
    if (!opening.pdf?.sha256 || observedPdf !== opening.pdf.sha256) {
      base.reason = "changed_pdf";
      base.errors.push({ code: "changed_pdf" });
      results.push(base);
      continue;
    }
    const pages = Array.isArray(opening.pages) ? opening.pages : [];
    if (pages.length !== opening.pdf?.page_count) {
      base.reason = "missing_page";
      base.errors.push({ code: "missing_page", pages: pages.length, page_count: opening.pdf?.page_count ?? null });
      results.push(base);
      continue;
    }

    const extracted = extractOpeningPages(pages);
    base.blank_pages = extracted.blankPages;
    base.classes = censusClasses(extracted.classes, trace);
    base.errors = extracted.errors;
    if (extracted.errors.length) {
      base.reason = extracted.errors[0].code;
      results.push(base);
      continue;
    }
    const tally = opening.independent_tally;
    if (!tally) {
      base.reason = "tally_absent";
      base.errors.push({ code: "tally_absent" });
      results.push(base);
      continue;
    }
    const agreement = tallyAgrees(extracted, tally);
    if (!agreement.classes) {
      base.reason = "missing_class";
      base.errors.push({ code: "missing_class" });
      results.push(base);
      continue;
    }
    if (!agreement.blanks) {
      base.reason = "missing_page";
      base.errors.push({ code: "missing_page" });
      results.push(base);
      continue;
    }
    if (!agreement.rows) {
      base.reason = "tally_mismatch";
      base.errors.push({ code: "tally_mismatch" });
      results.push(base);
      continue;
    }
    base.status = "covered";
    base.reason = null;
    results.push(base);
  }

  orderTwo(results);
  const failing = results.find((opening) => opening.status !== "covered");
  const coveredCount = results.filter((opening) => opening.status === "covered").length;
  const status = failing ? "not_covered" : "covered";
  return {
    calculation_version: COVERAGE_CALCULATION_VERSION,
    status,
    reason: failing ? failing.reason : null,
    publishable: status === "covered",
    use_source_records: status !== "covered",
    accusation: null,
    comparison_supported: false,
    comparison: status === "covered"
      ? {
        supported: false,
        covered_openings: coveredCount,
        minimum_openings: MINIMUM_COMPARISON_OPENINGS,
        reason: "fewer_than_three_like_for_like_openings",
      }
      : null,
    recorded_at: options.recordedAt || null,
    release: {
      index_url: packet.release?.index_url || null,
      index_sha256: pinnedIndex,
    },
    openings: results,
  };
}
