// Opt-in class census for three further DCAS 2026 index tabulations.
// Reuses the verified page census for the two retained openings and reads
// column-published classes on the three added openings. Prices are not awards.
// A trend, a winner, and responsiveness stay unsupported.

import { joinPinToBidNumber, normId } from "./bid_tabulations_join.mjs";
import {
  extractOpeningPages,
  reconcileBidClassCoverage,
} from "./bid_class_coverage.mjs";

export const BATCH_CALCULATION_VERSION = 1;

/** Openings this batch may add. Adjacent pins and other series stay out. */
export const BATCH_OPENING_IDS = ["85726B0004", "85726B0009", "85726B0014"];

const PILOT_PAPER = "85726B0012";
const PILOT_FALCON = "85725B0111";
const MAX_PAGES = 16;
const MAX_LINES = 80;
const MAX_CLASSES = 8;

function withheld(reason) {
  return {
    calculation_version: BATCH_CALCULATION_VERSION,
    status: "withheld",
    reason,
    publishable: false,
    use_source_records: true,
    accusation: null,
    comparison_supported: false,
    comparison: null,
    pilot_controls: null,
    openings: null,
  };
}

function sameBatchIds(ids) {
  const list = Array.isArray(ids) ? ids : [];
  if (list.length !== BATCH_OPENING_IDS.length) return false;
  const seen = new Set();
  for (let index = 0; index < list.length; index += 1) {
    const id = normId(list[index]);
    if (!id || seen.has(id) || !BATCH_OPENING_IDS.includes(id)) return false;
    seen.add(id);
  }
  return seen.size === BATCH_OPENING_IDS.length;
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

function pilotControlsHold(result) {
  if (!result || result.status !== "covered" || !Array.isArray(result.openings)) return false;
  const paper = result.openings.find((item) => item.opening_id === PILOT_PAPER);
  const falcon = result.openings.find((item) => item.opening_id === PILOT_FALCON);
  if (!paper || !falcon || paper.classes.length !== 2 || falcon.classes.length !== 1) return false;
  const first = paper.classes.find((item) => item.class_id === "1");
  const second = paper.classes.find((item) => item.class_id === "2");
  const only = falcon.classes[0];
  if (!first || !second || !only) return false;
  if (first.received !== 7 || first.priced !== 5) return false;
  if (second.received !== 7 || second.priced !== 7) return false;
  if (only.received !== 1 || only.priced !== 1) return false;
  if (only.priced_firms.length !== 1 || only.priced_firms[0] !== "MCGRATH MUNICIPAL EQUIPMENT LLC") return false;
  const classes = paper.classes.concat(falcon.classes);
  for (let index = 0; index < classes.length; index += 1) {
    if (classes[index].awarded !== null || classes[index].responsive !== null) return false;
  }
  return true;
}

function pilotSummary(result) {
  if (!result || !Array.isArray(result.openings)) {
    return { status: result?.status || "withheld", reason: result?.reason || null, openings: null };
  }
  return {
    status: result.status,
    reason: result.reason,
    openings: result.openings.map((opening) => ({
      opening_id: opening.opening_id,
      classes: (opening.classes || []).map((entry) => ({
        class_id: entry.class_id,
        received: entry.received,
        priced: entry.priced,
        priced_firms: entry.priced_firms,
      })),
    })),
  };
}

function normalizeCell(raw) {
  const collapsed = String(raw || "").replace(/[\s\u00a0]+/g, " ").trim();
  if (!collapsed) return "BLANK";
  if (collapsed === "NO BID" || collapsed === "BLANK" || collapsed === "CORRECTED") return collapsed;
  let body = collapsed;
  if (body.charCodeAt(0) === 36) body = body.slice(1).trim();
  if (!/^\d{1,3}(,\d{3})*\.\d{2}$/.test(body)) return null;
  return collapsed.charCodeAt(0) === 36 ? `$${body}` : body;
}

function headerColumns(line) {
  const columns = [];
  const pattern = /CLASS\s+(\d+)\b/g;
  let match = pattern.exec(line);
  while (match) {
    const rest = line.slice(match.index, match.index + 24);
    if (/\bAND\b/i.test(rest)) return { error: "merged_classes", columns: [] };
    columns.push({ class_id: match[1], start: match.index });
    if (columns.length > MAX_CLASSES) return { error: "merged_classes", columns: [] };
    match = pattern.exec(line);
  }
  return { error: null, columns };
}

/**
 * Read column-published classes from one opening's page text.
 * A NO BID, blank, or corrected cell is not a price. Empty pages are recorded
 * and are not treated as a class.
 * @param {string[]} pages
 */
export function extractColumnClasses(pages) {
  const classes = [];
  const blankPages = [];
  const errors = [];
  const list = Array.isArray(pages) ? pages : [];
  if (list.length > MAX_PAGES) {
    errors.push({ code: "missing_page", pages: list.length, page_count: MAX_PAGES });
    return { classes, blankPages, errors };
  }

  for (let index = 0; index < MAX_PAGES; index += 1) {
    if (index >= list.length) break;
    const page = index + 1;
    const lines = String(list[index] ?? "").replaceAll("\f", "").split("\n");
    if (lines.length > MAX_LINES) {
      errors.push({ code: "missing_page", page, detail: "line_cap" });
      continue;
    }
    let columns = [];
    let meaningful = false;
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex];
      if (!line.trim()) continue;
      const header = headerColumns(line);
      if (header.error) {
        meaningful = true;
        errors.push({ code: header.error, page, detail: line.trim() });
        columns = [];
        continue;
      }
      if (header.columns.length) {
        meaningful = true;
        columns = header.columns;
        for (let columnIndex = 0; columnIndex < columns.length; columnIndex += 1) {
          const column = columns[columnIndex];
          if (!classes.some((entry) => entry.class_id === column.class_id)) {
            classes.push({ class_id: column.class_id, label: `CLASS ${column.class_id}`, page, rows: [] });
          }
        }
        continue;
      }
      if (!columns.length) {
        meaningful = true;
        continue;
      }
      meaningful = true;
      let firmSlice = line.slice(0, columns[0].start);
      let leadingMark = "";
      const mark = /^(.*?)(\$)\s*$/.exec(firmSlice);
      if (mark) {
        firmSlice = mark[1];
        leadingMark = "$";
      }
      const firm = firmSlice.trim();
      if (!firm) {
        errors.push({ code: "unparsed_line", page, detail: line.trim() });
        continue;
      }
      for (let columnIndex = 0; columnIndex < columns.length; columnIndex += 1) {
        const column = columns[columnIndex];
        const end = columnIndex + 1 < columns.length ? columns[columnIndex + 1].start : line.length;
        let rawCell = line.slice(column.start, Math.max(column.start, end));
        if (columnIndex === 0 && leadingMark && !rawCell.includes("$")) rawCell = `${leadingMark}${rawCell}`;
        const cell = normalizeCell(rawCell);
        const entry = classes.find((item) => item.class_id === column.class_id);
        if (!cell) {
          errors.push({ code: "unparsed_line", page, detail: line.trim(), class_id: column.class_id });
          continue;
        }
        entry.rows.push({ firm, cell, page });
      }
    }
    if (!meaningful) blankPages.push(page);
  }

  for (let index = 0; index < classes.length; index += 1) {
    if (classes[index].rows.length === 0) {
      errors.push({ code: "empty_class", class_id: classes[index].class_id, page: classes[index].page });
    }
  }
  return { classes, blankPages, errors };
}

function syntheticPage(classes) {
  const lines = [];
  for (let index = 0; index < classes.length; index += 1) {
    const entry = classes[index];
    lines.push(`CLASS AWARD ${entry.class_id}`);
    lines.push("Vendors                                   Response Price");
    for (let rowIndex = 0; rowIndex < entry.rows.length; rowIndex += 1) {
      const row = entry.rows[rowIndex];
      lines.push(`${row.firm}  ${row.cell}`);
    }
  }
  return lines.join("\n");
}

function tallyKey(classId, row) {
  const kind = row.response_kind ?? row.kind;
  const price = kind === "priced" ? (row.price_text ?? row.price ?? null) : null;
  return JSON.stringify([classId, row.firm, kind, price, row.page]);
}

function keysFor(classes, readKind) {
  const keys = [];
  const list = classes || [];
  for (let index = 0; index < list.length; index += 1) {
    const rows = list[index].rows || [];
    for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
      const row = rows[rowIndex];
      const shaped = readKind
        ? row
        : { firm: row.firm, kind: row.kind, price: row.price, page: row.page };
      keys.push(tallyKey(list[index].class_id, shaped));
    }
  }
  return keys;
}

function sameList(got, want) {
  if (got.length !== want.length) return false;
  for (let index = 0; index < got.length; index += 1) {
    if (!Object.is(got[index], want[index])) return false;
  }
  return true;
}

function classIds(classes) {
  const ids = [];
  for (let index = 0; index < classes.length; index += 1) ids.push(classes[index].class_id);
  return ids;
}

function censusFromVerified(extracted, trace) {
  return extracted.classes.map((entry) => {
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
  });
}

function openingAgrees(extracted, tally) {
  const want = tally?.classes || [];
  return {
    classes: sameList(classIds(extracted.classes), classIds(want)),
    blanks: extracted.blankPages.join(",") === [...(tally?.blank_pages || [])].join(","),
    rows: sameList(keysFor(extracted.classes, true), keysFor(want, false)),
  };
}

function verifiedAgrees(extracted, classes) {
  const keys = [];
  for (let index = 0; index < classes.length; index += 1) {
    const entry = classes[index];
    for (let rowIndex = 0; rowIndex < entry.rows.length; rowIndex += 1) {
      const row = entry.rows[rowIndex];
      keys.push(JSON.stringify([entry.class_id, row.firm, row.cell, row.page]));
    }
  }
  const got = [];
  for (let index = 0; index < extracted.classes.length; index += 1) {
    const entry = extracted.classes[index];
    for (let rowIndex = 0; rowIndex < entry.rows.length; rowIndex += 1) {
      const row = entry.rows[rowIndex];
      got.push(JSON.stringify([entry.class_id, row.firm, row.response_text, row.page]));
    }
  }
  return sameList(got, keys);
}

function orderOpenings(results) {
  return results.slice().sort((left, right) => left.opening_id.localeCompare(right.opening_id));
}

/**
 * Census the three added openings after the two retained openings still reconcile.
 * Without `enabled: true` nothing is published. Incomplete sheets are held.
 *
 * @param {object} packet three openings, the retained index, and the two-opening packet
 * @param {{ enabled?: boolean, recordedAt?: string }} [options]
 */
export function reconcileBidClassBatch(packet, options = {}) {
  if (!options.enabled) return withheld("opt_in_required");
  const openings = Array.isArray(packet?.openings) ? packet.openings : [];
  if (!sameBatchIds(openings.map((opening) => opening?.opening_id))) {
    return withheld("unreconciled_population");
  }
  const pinnedIndex = packet?.release?.index_sha256;
  const observedIndex = packet?.observed_index_sha256 ?? pinnedIndex;
  if (!pinnedIndex || observedIndex !== pinnedIndex) return withheld("release_mismatch");
  if (!packet?.pilot) return withheld("pilot_required");

  const pilot = reconcileBidClassCoverage(packet.pilot, {
    enabled: true,
    recordedAt: options.recordedAt,
  });
  if (!pilot || pilot.status !== "covered") {
    return {
      ...withheld(pilot?.reason || "pilot_unreconciled"),
      pilot_controls: pilotSummary(pilot),
    };
  }
  if (pilot.release?.index_sha256 !== pinnedIndex) return withheld("release_mismatch");
  if (!pilotControlsHold(pilot)) return withheld("pilot_control_mismatch");

  const joinIndex = { exact: new Set(BATCH_OPENING_IDS) };
  const results = [];
  for (let index = 0; index < openings.length; index += 1) {
    const opening = openings[index];
    const openingId = normId(opening.opening_id);
    const hit = joinPinToBidNumber(openingId, joinIndex);
    const trace = {
      index_href: opening.index?.href || null,
      index_url: packet.release?.index_url || null,
      source_url: opening.index?.source_url || null,
    };
    const base = {
      opening_id: openingId,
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
      unresolved_classes: null,
      status: "not_covered",
      reason: null,
    };
    const pages = Array.isArray(opening.pages) ? opening.pages : [];
    const mentionsOpening = pages.some((page) => String(page).includes(openingId));
    if (!hit || hit.method !== "exact" || hit.bid_number !== openingId) {
      base.reason = "title_only_rejected";
      base.errors.push({ code: "title_only_rejected" });
    } else if (!indexRowAgrees(opening) || !mentionsOpening) {
      base.reason = "index_mismatch";
      base.errors.push({ code: "index_mismatch" });
    } else if (!opening.pdf?.sha256 || (opening.pdf?.observed_sha256 ?? opening.pdf.sha256) !== opening.pdf.sha256) {
      base.reason = "changed_pdf";
      base.errors.push({ code: "changed_pdf" });
    } else if (pages.length !== opening.pdf?.page_count) {
      base.reason = "missing_page";
      base.errors.push({ code: "missing_page", pages: pages.length, page_count: opening.pdf?.page_count ?? null });
    } else {
      const parsed = extractColumnClasses(pages);
      const verified = parsed.classes.length
        ? extractOpeningPages([syntheticPage(parsed.classes)])
        : { classes: [], blankPages: [], errors: [] };
      for (let classIndex = 0; classIndex < verified.classes.length; classIndex += 1) {
        const entry = verified.classes[classIndex];
        const source = parsed.classes[classIndex];
        for (let rowIndex = 0; rowIndex < entry.rows.length; rowIndex += 1) {
          const sourcePage = source?.rows[rowIndex]?.page;
          if (sourcePage) entry.rows[rowIndex].page = sourcePage;
        }
      }
      base.blank_pages = parsed.blankPages;
      base.classes = censusFromVerified(verified, trace);
      base.errors = parsed.errors.concat(verified.errors);
      if (!verifiedAgrees(verified, parsed.classes)) {
        base.errors.push({ code: "tally_mismatch" });
      }
      if (base.errors.length) {
        base.reason = base.errors[0].code;
      } else if (!opening.independent_tally) {
        base.reason = "tally_absent";
        base.errors.push({ code: "tally_absent" });
      } else {
        const agreement = openingAgrees(
          { classes: base.classes, blankPages: parsed.blankPages },
          opening.independent_tally,
        );
        if (!agreement.classes) {
          base.reason = "missing_class";
          base.errors.push({ code: "missing_class" });
        } else if (!agreement.blanks) {
          base.reason = "missing_page";
          base.errors.push({ code: "missing_page" });
        } else if (!agreement.rows) {
          base.reason = "tally_mismatch";
          base.errors.push({ code: "tally_mismatch" });
        } else {
          base.status = "covered";
          base.unresolved_classes = 0;
        }
      }
    }
    if (base.status !== "covered") base.unresolved_classes = base.classes.length;
    results.push(base);
  }

  const ordered = orderOpenings(results);
  const failing = ordered.find((opening) => opening.status !== "covered");
  const status = failing ? "not_covered" : "covered";
  return {
    calculation_version: BATCH_CALCULATION_VERSION,
    status,
    reason: failing ? failing.reason : null,
    publishable: status === "covered",
    use_source_records: status !== "covered",
    accusation: null,
    comparison_supported: false,
    comparison: status === "covered"
      ? {
        supported: false,
        covered_openings: ordered.length,
        pilot_openings: 2,
        reason: "trend_award_and_responsiveness_withheld",
      }
      : null,
    recorded_at: options.recordedAt || null,
    release: {
      index_url: packet.release?.index_url || null,
      index_sha256: pinnedIndex,
    },
    pilot_controls: pilotSummary(pilot),
    openings: ordered,
  };
}
