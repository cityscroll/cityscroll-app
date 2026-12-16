#!/usr/bin/env node
/**
 * Deterministic bare-record and civic graph-binding scorecard.
 *
 * Measures sparse/dead-end entity surfaces across committed and hydrated
 * CityScroll artifacts without network access or side effects.
 *
 * Usage:
 *   node tools/audit_bare_records.mjs
 *   node tools/audit_bare_records.mjs --json
 *   node tools/audit_bare_records.mjs --check [--max-browse-dead-pills 0]
 * The default Browse limit is zero.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BROWSE_GROUPS } from "../site/browse_view.mjs";
import { evaluateMandateNodeWorthiness } from "../site/mandate_document.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const SCORECARD_SCHEMA = "cityscroll.bare_record_scorecard.v1";

function readJsonIfExists(filePath) {
  if (!existsSync(filePath)) return null;
  return JSON.parse(readFileSync(filePath, "utf8"));
}

// Release hydration restores gitignored lookups before required checks. The
// scorecard gate reads those bytes. The committed data-health page cannot,
// because its check compares the page to a clean tree.
function gitIgnored(root, filePath) {
  const relative = path.relative(root, filePath);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return false;
  const result = spawnSync("git", ["check-ignore", "-q", "--", relative], { cwd: root });
  if (result.error) throw new Error(`git check-ignore failed for ${relative}: ${result.error.message}`);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`git check-ignore failed for ${relative} (status ${result.status})`);
}

function readScorecardInput(root, filePath, committedOnly) {
  if (committedOnly && gitIgnored(root, filePath)) return null;
  return readJsonIfExists(filePath);
}

function roundRate(numerator, denominator) {
  if (!denominator || denominator <= 0) return 0;
  return Number((numerator / denominator).toFixed(4));
}

function browseSelfLoop(child) {
  const route = typeof child?.route === "string" ? child.route.trim() : "";
  if (!route || route.includes("/")) return false;
  if (route === "#" || route === "#/") return true;
  const id = String(child?.id || "").trim();
  return Boolean(id) && route === `#${id}`;
}

export function auditBrowseGroups(groups = BROWSE_GROUPS) {
  const list = Array.isArray(groups) ? groups : [];
  let totalPills = 0;
  const deadPills = [];
  const selfLoops = [];
  for (const group of list) {
    const children = Array.isArray(group?.children) ? group.children : [];
    for (const child of children) {
      totalPills += 1;
      const hasDestination = Boolean(
        (typeof child?.route === "string" && child.route.trim()) ||
          (typeof child?.facet === "string" && child.facet.trim()),
      );
      const pill = {
        group_id: String(group?.id || ""),
        child_id: String(child?.id || ""),
        label: String(child?.label || ""),
      };
      if (!hasDestination) deadPills.push(pill);
      else if (browseSelfLoop(child)) selfLoops.push(pill);
    }
  }
  return {
    available: true,
    group_count: list.length,
    total_pills: totalPills,
    dead_pill_count: deadPills.length,
    dead_pill_rate: roundRate(deadPills.length, totalPills),
    dead_pills: deadPills,
    self_loop_count: selfLoops.length,
    self_loops: selfLoops,
  };
}

export function auditParcels(doc) {
  if (!doc || typeof doc !== "object" || !doc.by_bbl || typeof doc.by_bbl !== "object") {
    return {
      available: false,
      reason: "site/data/property_cross_domain_lookup.json not hydrated",
    };
  }
  const entries = Object.values(doc.by_bbl);
  let singleSectionCount = 0;
  let singleRecordCount = 0;
  let withAgencyNameCount = 0;
  let withLandProjectsCount = 0;
  let withLl48Count = 0;

  for (const row of entries) {
    const notices = Array.isArray(row?.property_notices) ? row.property_notices : [];
    const projects = Array.isArray(row?.land_projects) ? row.land_projects : [];
    const ll48List = Array.isArray(row?.ll48)
      ? row.ll48
      : row?.ll48 && typeof row.ll48 === "object" && Object.keys(row.ll48).length > 0
        ? [row.ll48]
        : [];

    const activeSections =
      (notices.length > 0 ? 1 : 0) +
      (projects.length > 0 ? 1 : 0) +
      (ll48List.length > 0 ? 1 : 0);
    const totalRecords = notices.length + projects.length + ll48List.length;

    if (activeSections <= 1) singleSectionCount += 1;
    if (totalRecords <= 1) singleRecordCount += 1;
    if (projects.length > 0) withLandProjectsCount += 1;
    if (ll48List.length > 0) withLl48Count += 1;
    if (notices.some((n) => typeof n?.agency_name === "string" && n.agency_name.trim().length > 0)) {
      withAgencyNameCount += 1;
    }
  }

  return {
    available: true,
    generated_at: doc.generated_at || null,
    parcel_count: entries.length,
    single_section_count: singleSectionCount,
    single_section_rate: roundRate(singleSectionCount, entries.length),
    single_record_count: singleRecordCount,
    single_record_rate: roundRate(singleRecordCount, entries.length),
    with_agency_name_count: withAgencyNameCount,
    with_land_projects_count: withLandProjectsCount,
    with_ll48_count: withLl48Count,
  };
}

export function auditVendors(footprintDoc, dosDoc) {
  if (!footprintDoc || !Array.isArray(footprintDoc.rows)) {
    return {
      available: false,
      reason: "site/data/vendor_footprint_coverage.json missing or malformed",
    };
  }
  const rows = footprintDoc.rows;
  let singleEligibleCount = 0;
  let unlinkedCount = 0;
  let multiEligibleCount = 0;

  for (const raw of rows) {
    const parts = String(raw || "").split("|");
    const linked = Number.parseInt(parts[1] || "0", 10) || 0;
    const eligible = Number.parseInt(parts[2] || "0", 10) || 0;
    if (eligible <= 1) singleEligibleCount += 1;
    else multiEligibleCount += 1;
    if (linked <= 0) unlinkedCount += 1;
  }

  const dosAvailable = Boolean(dosDoc?.matches && typeof dosDoc.matches === "object");
  const dosMatches = dosAvailable ? Object.values(dosDoc.matches) : [];
  let dosOneMatchCount = 0;
  let dosSeveralMatchesCount = 0;
  let dosNoMatchCount = 0;
  for (const m of dosMatches) {
    if (m?.status === "one_match" && Array.isArray(m.records) && m.records.length === 1) {
      dosOneMatchCount += 1;
    } else if (m?.status === "several_matches") {
      dosSeveralMatchesCount += 1;
    } else if (m?.status === "no_match") {
      dosNoMatchCount += 1;
    }
  }

  // The serving projection contains linkable stems. The acquisition counts
  // describe names and include outcomes that never appear in that projection.
  const coverage = dosDoc?.coverage;
  return {
    available: true,
    generated_at: footprintDoc.generated_at || null,
    vendor_count: rows.length,
    single_eligible_contract_count: singleEligibleCount,
    single_eligible_contract_rate: roundRate(singleEligibleCount, rows.length),
    multi_eligible_contract_count: multiEligibleCount,
    unlinked_award_vendor_count: unlinkedCount,
    dos_lookup_available: dosAvailable,
    dos_entry_count: dosAvailable ? dosMatches.length : null,
    dos_one_match_count: dosAvailable ? dosOneMatchCount : null,
    dos_name_population: coverage?.active_vendor_population ?? null,
    dos_names_considered: coverage?.vendor_names_considered ?? null,
    dos_name_one_match_count: coverage?.outcomes?.one_match ?? null,
    dos_several_matches_count: coverage?.outcomes?.several_matches ?? (dosSeveralMatchesCount || null),
    dos_no_match_count: coverage?.outcomes?.no_match ?? (dosNoMatchCount || null),
  };
}

export function auditCommunityBoardCensus(doc) {
  if (!doc || typeof doc !== "object" || !doc.summary) {
    return {
      available: false,
      reason: "community_board_graph_census.json missing or malformed",
    };
  }
  const summary = doc.summary;
  const totalSlots = Number(summary.board_dimension_slots || 0);
  const modeled = Number(summary.grounded_slots_already_modeled || 0);
  const discarded = Number(summary.source_present_but_discarded_slots || 0);
  const unresolved = Number(summary.unresolved_slots || 0);
  return {
    available: true,
    observed_on: doc.observed_on || null,
    board_count: Number(summary.board_count || 0),
    dimension_count: Number(summary.dimension_count || 0),
    board_dimension_slots: totalSlots,
    grounded_slots_already_modeled: modeled,
    modeled_rate: roundRate(modeled, totalSlots),
    source_present_but_discarded_slots: discarded,
    discarded_rate: roundRate(discarded, totalSlots),
    unresolved_slots: unresolved,
    unresolved_rate: roundRate(unresolved, totalSlots),
  };
}

export function auditMandateBacklinks(doc) {
  if (!doc || typeof doc !== "object" || !doc.counts) {
    return {
      available: false,
      reason: "notice_mandate_backlinks_lookup.json missing or malformed",
    };
  }
  return {
    available: true,
    generated_at: doc.generated_at || null,
    linked_notice_count: Number(doc.counts.notices || 0),
    linked_edge_count: Number(doc.counts.edges || 0),
    by_relation: { ...(doc.counts.by_relation || {}) },
  };
}

export function auditCouncilLandMatters(doc) {
  if (!doc || typeof doc !== "object") {
    return {
      available: false,
      reason: "council_land_matter_links.json missing or malformed",
    };
  }
  const matters = doc.matters && typeof doc.matters === "object" ? Object.keys(doc.matters).length : 0;
  const projects = doc.projects && typeof doc.projects === "object" ? Object.keys(doc.projects).length : 0;
  return {
    available: true,
    generated_at: doc.generated_at || null,
    linked_matter_count: matters,
    linked_project_count: projects,
  };
}

function countByGrounding(items) {
  const counts = { built: 0, partial: 0, gap: 0, other: 0 };
  for (const item of Array.isArray(items) ? items : []) {
    const g = String(item?.grounding || "").toLowerCase();
    if (g === "built" || g === "partial" || g === "gap") counts[g] += 1;
    else counts.other += 1;
  }
  return counts;
}

export function auditOntologyGrounding(doc) {
  if (!doc || typeof doc !== "object") {
    return {
      available: false,
      reason: "ontology/registry.v0.json missing or malformed",
    };
  }
  const objectTypes = Array.isArray(doc.object_types) ? doc.object_types : [];
  const linkTypes = Array.isArray(doc.link_types) ? doc.link_types : [];
  const objCounts = countByGrounding(objectTypes);
  const linkCounts = countByGrounding(linkTypes);
  return {
    available: true,
    version: doc.version || null,
    object_type_count: objectTypes.length,
    object_types_by_grounding: objCounts,
    object_built_rate: roundRate(objCounts.built, objectTypes.length),
    link_type_count: linkTypes.length,
    link_types_by_grounding: linkCounts,
    link_built_rate: roundRate(linkCounts.built, linkTypes.length),
  };
}

export function auditRulesRulemakingStitch(doc) {
  if (!doc || !Array.isArray(doc.rows)) {
    return {
      available: false,
      reason: "site/data/rules_domain_observations.json missing or malformed",
    };
  }
  const rows = doc.rows;
  const multiRows = rows.filter(
    (row) => row?.rulemaking_join?.matched && (row?.rulemaking_join?.notice_count || 0) > 1,
  );
  const subjects = new Set(multiRows.map((row) => row.rulemaking_subject_ref).filter(Boolean));
  return {
    available: true,
    retrieved_at: doc.retrieved_at || null,
    row_count: rows.length,
    multi_notice_row_count: multiRows.length,
    multi_notice_rate: roundRate(multiRows.length, rows.length),
    distinct_multi_notice_subjects: subjects.size,
  };
}

export function auditMandateWorthiness(obligationsDoc, backlinksDoc) {
  if (!obligationsDoc || !obligationsDoc.by_agency || typeof obligationsDoc.by_agency !== "object") {
    return {
      available: false,
      reason: "obligations lookup not supplied",
    };
  }
  const rows = Object.values(obligationsDoc.by_agency).flatMap((bucket) =>
    Array.isArray(bucket?.obligations) ? bucket.obligations : [],
  );
  let worthyCount = 0;
  let inlineOnlyCount = 0;
  for (const row of rows) {
    const res = evaluateMandateNodeWorthiness(row, {
      backlinksLookup: backlinksDoc,
      obligationsLookup: obligationsDoc,
    });
    if (res.worthy) worthyCount += 1;
    else inlineOnlyCount += 1;
  }
  return {
    available: true,
    generated_at: obligationsDoc.generated_at || null,
    total_obligations: rows.length,
    worthy_count: worthyCount,
    worthy_rate: roundRate(worthyCount, rows.length),
    inline_only_count: inlineOnlyCount,
    inline_only_rate: roundRate(inlineOnlyCount, rows.length),
  };
}

export function buildBareRecordScorecard({
  root = REPO_ROOT,
  browseGroups = BROWSE_GROUPS,
  agencyObligations = null,
  committedOnly = false,
} = {}) {
  const dataDir = path.join(root, "site", "data");
  const read = (filePath) => readScorecardInput(root, filePath, committedOnly);
  const propertyCrossDomain = read(path.join(dataDir, "property_cross_domain_lookup.json"));
  const vendorFootprint = read(path.join(dataDir, "vendor_footprint_coverage.json"));
  const dosLookup = read(path.join(dataDir, "dos_entities_vendor_lookup.json"));
  const cbCensus = read(path.join(dataDir, "non_council_outcome_sources", "community_board_graph_census.json"));
  const mandateBacklinks = read(path.join(dataDir, "notice_mandate_backlinks_lookup.json"));
  const rulesDomain = read(path.join(dataDir, "rules_domain_observations.json"));
  const councilLandMatters = read(path.join(dataDir, "council_land_matter_links.json"));
  const ontology = read(path.join(root, "ontology", "registry.v0.json"));

  return {
    schema: SCORECARD_SCHEMA,
    families: {
      browse: auditBrowseGroups(browseGroups),
      parcels: auditParcels(propertyCrossDomain),
      vendors: auditVendors(vendorFootprint, dosLookup),
      community_boards: auditCommunityBoardCensus(cbCensus),
      mandate_backlinks: auditMandateBacklinks(mandateBacklinks),
      mandate_worthiness: auditMandateWorthiness(agencyObligations, mandateBacklinks),
      rules_rulemaking_stitch: auditRulesRulemakingStitch(rulesDomain),
      council_land_matters: auditCouncilLandMatters(councilLandMatters),
      ontology: auditOntologyGrounding(ontology),
    },
  };
}

export function evaluateScorecardChecks(scorecard, thresholds = {}) {
  const failures = [];
  if (!scorecard || scorecard.schema !== SCORECARD_SCHEMA) {
    failures.push("invalid scorecard schema");
    return { ok: false, failures };
  }
  const f = scorecard.families || {};

  for (const required of ["browse", "vendors", "community_boards", "mandate_backlinks", "council_land_matters", "ontology"]) {
    if (!f[required]?.available) {
      failures.push(`required family '${required}' is unavailable: ${f[required]?.reason || "missing"}`);
    }
  }

  const maxBrowseDeadPills = thresholds.maxBrowseDeadPills ?? 0;
  if (!Number.isInteger(maxBrowseDeadPills) || maxBrowseDeadPills < 0) {
    failures.push("maxBrowseDeadPills must be a nonnegative integer");
  } else if (f.browse?.available && f.browse.dead_pill_count > maxBrowseDeadPills) {
    failures.push(
      `browse.dead_pill_count=${f.browse.dead_pill_count} exceeds max=${maxBrowseDeadPills}`,
    );
  }
  if (f.browse?.available && Number(f.browse.self_loop_count) > 0) {
    failures.push(`browse.self_loop_count=${f.browse.self_loop_count} exceeds max=0`);
  }

  if (f.community_boards?.available && Number.isFinite(thresholds.maxCbDiscardedSlots)) {
    if (f.community_boards.source_present_but_discarded_slots > thresholds.maxCbDiscardedSlots) {
      failures.push(
        `community_boards.source_present_but_discarded_slots=${f.community_boards.source_present_but_discarded_slots} exceeds max=${thresholds.maxCbDiscardedSlots}`,
      );
    }
  }

  if (f.parcels?.available && Number.isFinite(thresholds.maxParcelSingleSectionRate)) {
    if (f.parcels.single_section_rate > thresholds.maxParcelSingleSectionRate) {
      failures.push(
        `parcels.single_section_rate=${f.parcels.single_section_rate} exceeds max=${thresholds.maxParcelSingleSectionRate}`,
      );
    }
  }

  if (f.ontology?.available) {
    if (f.ontology.object_type_count <= 0) failures.push("ontology.object_type_count must be > 0");
    if (f.ontology.link_type_count <= 0) failures.push("ontology.link_type_count must be > 0");
  }

  return { ok: failures.length === 0, failures };
}

export function formatScorecardText(scorecard) {
  const f = scorecard.families;
  const lines = [
    `Bare-Record & Graph-Binding Scorecard (${scorecard.schema})`,
    `- Browse pills: ${f.browse.total_pills} total, ${f.browse.dead_pill_count} dead (${(f.browse.dead_pill_rate * 100).toFixed(1)}%)`,
  ];
  if (f.parcels.available) {
    lines.push(
      `- Parcels: ${f.parcels.parcel_count} BBLs, ${f.parcels.single_section_count} single-section (${(f.parcels.single_section_rate * 100).toFixed(1)}%), ${f.parcels.single_record_count} single-record (${(f.parcels.single_record_rate * 100).toFixed(1)}%), ${f.parcels.with_agency_name_count} with agency_name`,
    );
  } else {
    lines.push(`- Parcels: unavailable (${f.parcels.reason})`);
  }
  if (f.vendors.available) {
    lines.push(
      `- Vendors: ${f.vendors.vendor_count} indexed, ${f.vendors.single_eligible_contract_count} single-contract (${(f.vendors.single_eligible_contract_rate * 100).toFixed(1)}%), DOS linked stems=${f.vendors.dos_one_match_count ?? "unavailable"} several matches=${f.vendors.dos_several_matches_count ?? "unavailable"}`,
    );
  }
  if (f.community_boards.available) {
    lines.push(
      `- Community Boards: ${f.community_boards.grounded_slots_already_modeled}/${f.community_boards.board_dimension_slots} modeled, ${f.community_boards.source_present_but_discarded_slots} discarded, ${f.community_boards.unresolved_slots} unresolved`,
    );
  }
  if (f.mandate_backlinks.available) {
    lines.push(
      `- Mandate backlinks: ${f.mandate_backlinks.linked_notice_count} notices, ${f.mandate_backlinks.linked_edge_count} edges`,
    );
  }
  if (f.mandate_worthiness?.available) {
    lines.push(
      `- Mandate node-worthiness: ${f.mandate_worthiness.worthy_count}/${f.mandate_worthiness.total_obligations} linked (${(f.mandate_worthiness.worthy_rate * 100).toFixed(2)}%), ${f.mandate_worthiness.inline_only_count} inline-only`,
    );
  }
  if (f.rules_rulemaking_stitch?.available) {
    lines.push(
      `- Rules multi-stage stitch: ${f.rules_rulemaking_stitch.multi_notice_row_count}/${f.rules_rulemaking_stitch.row_count} rows (${(f.rules_rulemaking_stitch.multi_notice_rate * 100).toFixed(1)}%) across ${f.rules_rulemaking_stitch.distinct_multi_notice_subjects} rulemakings`,
    );
  }
  if (f.council_land_matters.available) {
    lines.push(
      `- Council land-matter bridges: ${f.council_land_matters.linked_matter_count} matters -> ${f.council_land_matters.linked_project_count} ZAP projects`,
    );
  }
  if (f.ontology.available) {
    const o = f.ontology.object_types_by_grounding;
    const l = f.ontology.link_types_by_grounding;
    lines.push(
      `- Ontology grounding: ${f.ontology.object_type_count} objects (${o.built} built, ${o.partial} partial, ${o.gap} gap); ${f.ontology.link_type_count} links (${l.built} built, ${l.partial} partial, ${l.gap} gap)`,
    );
  }
  return lines.join("\n");
}

function parseArgs(argv) {
  const opts = {
    json: false,
    check: false,
    root: REPO_ROOT,
    thresholds: {},
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--check") opts.check = true;
    else if (arg === "--root" && argv[i + 1]) {
      opts.root = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--max-browse-dead-pills" && argv[i + 1]) {
      opts.thresholds.maxBrowseDeadPills = Number(argv[i + 1]);
      i += 1;
    } else if (arg === "--max-cb-discarded-slots" && argv[i + 1]) {
      opts.thresholds.maxCbDiscardedSlots = Number(argv[i + 1]);
      i += 1;
    } else if (arg === "--max-parcel-single-section-rate" && argv[i + 1]) {
      opts.thresholds.maxParcelSingleSectionRate = Number(argv[i + 1]);
      i += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const scorecard = buildBareRecordScorecard({ root: opts.root });
  const evaluation = evaluateScorecardChecks(scorecard, opts.thresholds);
  const output = opts.json
    ? JSON.stringify({ ...scorecard, check: evaluation }, null, 2)
    : formatScorecardText(scorecard);
  process.stdout.write(`${output}\n`);
  if (opts.check && !evaluation.ok) {
    process.stderr.write(`bare-record scorecard check failed:\n- ${evaluation.failures.join("\n- ")}\n`);
    process.exit(1);
  }
}
