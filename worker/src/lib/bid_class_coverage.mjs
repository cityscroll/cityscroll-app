// Opt-in per-class census for two DCAS bid-tabulation openings.
// Counts stay unpublished unless the caller opts in and every page,
// class, firm, and source hash agrees. Two openings do not support a comparison.

import { buildBidNumberIndex, joinPinToBidNumber, normId } from "./bid_tabulations_join.mjs";

export const COVERAGE_CALCULATION_VERSION = 1;

/** Openings this calculation is allowed to census. */
export const BOUNDED_OPENING_IDS = ["85725B0111", "85726B0012"];

const MINIMUM_COMPARISON_OPENINGS = 3;

const SKIP_LINE = [
  /^NYC Department\b/i,
  /^Office of City\b/i,
  /^EPIN:/i,
  /^Bid Title:/i,
  /^Bid Opening Date:/i,
  /^Procurement Analyst\b/i,
  /^FOR INFORMATIONAL\b/i,
  /^Vendors\b/i,
  /^Response Price\b/i,
];

const PRICE_CELL = String.raw`(?:\$?\d{1,3}(?:,\d{3})*\.\d{2}|NO BID|BLANK|CORRECTED)`;
const ROW_LINE = new RegExp(`^(.+?)\\s{2,}(${PRICE_CELL})$`);

function sameIdSet(ids) {
  const got = [...ids].map((id) => normId(id)).sort();
  const want = [...BOUNDED_OPENING_IDS].sort();
  return got.length === want.length && got.every((id, i) => id === want[i]);
}

function responseKind(cell) {
  if (cell === "NO BID") return "no_bid";
  if (cell === "BLANK") return "blank";
  if (cell === "CORRECTED") return "corrected";
  return "priced";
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

  pages.forEach((raw, index) => {
    const page = index + 1;
    const lines = String(raw ?? "").split(/\r?\n/);
    let meaningful = false;
    for (const original of lines) {
      const line = original.trim();
      if (!line) continue;
      const classMatch = /^CLASS AWARD\s+(.+)$/.exec(line);
      if (classMatch) {
        meaningful = true;
        const token = classMatch[1].trim();
        if (!/^\d+$/.test(token)) {
          errors.push({ code: "merged_classes", page, detail: line });
          current = null;
          continue;
        }
        current = { class_id: token, label: line, page, rows: [] };
        classes.push(current);
        continue;
      }
      if (SKIP_LINE.some((pattern) => pattern.test(line))) {
        meaningful = true;
        continue;
      }
      const rowMatch = ROW_LINE.exec(line);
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
      const cell = rowMatch[2];
      const kind = responseKind(cell);
      current.rows.push({
        firm: rowMatch[1].trim(),
        response_kind: kind,
        price_text: kind === "priced" ? cell : null,
        response_text: cell,
        page,
      });
    }
    if (!meaningful) blankPages.push(page);
  });

  for (const entry of classes) {
    if (entry.rows.length === 0) {
      errors.push({ code: "empty_class", class_id: entry.class_id, page: entry.page });
    }
    const seen = new Set();
    for (const row of entry.rows) {
      if (seen.has(row.firm)) {
        errors.push({ code: "duplicate_firm", class_id: entry.class_id, firm: row.firm, page: row.page });
      }
      seen.add(row.firm);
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

function tallyKey(classId, row) {
  const kind = row.response_kind ?? row.kind;
  const price = kind === "priced" ? (row.price_text ?? row.price ?? null) : null;
  return JSON.stringify([classId, row.firm, kind, price, row.page]);
}

function tallyAgrees(extracted, tally) {
  const got = [];
  for (const entry of extracted.classes) {
    for (const row of entry.rows) {
      got.push(tallyKey(entry.class_id, row));
    }
  }
  const want = [];
  for (const entry of tally?.classes || []) {
    for (const row of entry.rows || []) {
      want.push(tallyKey(entry.class_id, row));
    }
  }
  const blankGot = extracted.blankPages.join(",");
  const blankWant = [...(tally?.blank_pages || [])].join(",");
  const classGot = extracted.classes.map((entry) => entry.class_id);
  const classWant = (tally?.classes || []).map((entry) => entry.class_id);
  return {
    rows: got.length === want.length && got.every((key, i) => key === want[i]),
    blanks: blankGot === blankWant,
    classes: classGot.length === classWant.length && classGot.every((id, i) => Object.is(id, classWant[i])),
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

  const joinIndex = buildBidNumberIndex(BOUNDED_OPENING_IDS);
  const results = [];
  for (const opening of openings) {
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
    base.classes = extracted.classes.map((entry) => classCensus(entry, trace));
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

  results.sort((a, b) => a.opening_id.localeCompare(b.opening_id));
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
