/**
 * Official influence edges: eLobbyist targets + CFB campaign finance recipients
 * bound to the person hub (uvw5-9znb / Legistar PersonId).
 *
 * Gates (repository flywheel): usefulness ≥ 30% AND reviewed precision ≥ 95%.
 * Only exact unique person-name keys become public edges. Source-null stays null.
 */

import { DatabaseSync } from "node:sqlite";
import {
  parseLobbyTargets,
  parseTypedLobbyTargets,
  isPersonShapedLobbyTarget,
} from "../entity_resolution/officials/lobby_targets.mjs";
import {
  resolvePersonName,
  personNameKeys,
} from "../entity_resolution/officials/person_name.mjs";
import {
  orgKeyPreferringVendorStem,
} from "../entity_resolution/officials/org_resolve.mjs";
import { personHubNameIndex } from "./person_hub.mjs";
import { officialEntityId } from "../entity_resolution/officials/index.mjs";

export const LOBBY_SOURCE = "fmf3-knd8";
export const CFB_SOURCE = "rjkp-yttg";
export const INFLUENCE_SCHEMA_VERSION = 1;
export const LOBBY_SCHEMA_VERSION = 2;
export const LOBBY_ORGANIZATION_LIMIT = 200;
export const INFLUENCE_USEFULNESS_THRESHOLD = 0.3;
export const INFLUENCE_PRECISION_FLOOR = 0.95;

export { parseTypedLobbyTargets };

const clean = (value, max = 400) =>
  String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

const money = (value) => {
  if (value == null || value === "") return null;
  const n = Number(String(value).replace(/[$,]/g, ""));
  return Number.isFinite(n) ? n : null;
};

/**
 * Mechanical precision review for exact unique name-key joins.
 *
 * Resolution already required a unique hub key. Review accepts when:
 *  - match_key is one of the hub person's name keys (primary), or
 *  - lobby-stripped target keys share a hub key, or
 *  - CFB/raw target keys share a hub key.
 * Soft similarity never promotes a join.
 */
export function reviewPersonNameJoin({ target_display, hub_name, match_key }) {
  const hubKeys = new Set(personNameKeys(hub_name));
  if (!hubKeys.size) {
    return { label: "reject", reason: "empty_hub_keys" };
  }
  const mk = clean(match_key);
  if (mk && hubKeys.has(mk)) {
    return { label: "same", reason: "unique_hub_match_key" };
  }
  // Lobby free-text often wraps the person name ("NYC Council Members Gale Brewer").
  const stripped = parseLobbyTargets(target_display);
  for (const t of stripped) {
    if (hubKeys.has(t.key)) return { label: "same", reason: "lobby_stripped_key" };
    for (const k of personNameKeys(t.display)) {
      if (hubKeys.has(k)) return { label: "same", reason: "lobby_display_key" };
    }
  }
  for (const k of personNameKeys(target_display)) {
    if (hubKeys.has(k)) return { label: "same", reason: "shared_exact_key" };
  }
  return { label: "reject", reason: "no_shared_key" };
}

/**
 * Measure lobby target → person hub join on a fixed sample.
 * @param {Array<object>} lobbyRows
 * @param {object} personHubLookup
 */
export function measureLobbyTargetJoin(lobbyRows = [], personHubLookup = {}) {
  const index = personHubNameIndex(personHubLookup);
  let personMentions = 0;
  let joined = 0;
  let ambiguous = 0;
  let miss = 0;
  const reviewed = [];
  const byPerson = new Map();

  for (const row of Array.isArray(lobbyRows) ? lobbyRows : []) {
    const targets = parseLobbyTargets(row.lobbyist_targets);
    for (const t of targets) {
      if (!isPersonShapedLobbyTarget(t.display) && !isPersonShapedLobbyTarget(t.key)) {
        // Still try resolve — Council Member lines dominate; agency targets stay miss.
      }
      const personShaped = isPersonShapedLobbyTarget(t.display);
      if (!personShaped) continue;
      personMentions += 1;
      const hit = resolvePersonName(t.display, index)
        || resolvePersonName(t.key, index);
      if (!hit) {
        // Ambiguity: if any personNameKeys map to >1 id
        const keys = personNameKeys(t.display);
        let multi = false;
        for (const k of keys) {
          const ids = index.byKey.get(k);
          if (ids && ids.size > 1) {
            multi = true;
            break;
          }
        }
        if (multi) ambiguous += 1;
        else miss += 1;
        if (reviewed.length < 60) {
          reviewed.push({
            target_key: t.key,
            target_display: t.display,
            client_name: clean(row.client_name),
            report_year: clean(row.report_year),
            label: multi ? "ambiguous" : "miss",
          });
        }
        continue;
      }
      joined += 1;
      const hub = personHubLookup.by_person_id?.[hit.person_id];
      const review = reviewPersonNameJoin({
        target_display: t.display,
        hub_name: hub?.person_name || "",
        match_key: hit.match_key,
      });
      if (reviewed.filter((r) => r.label === "same" || r.label === "reject").length < 40) {
        reviewed.push({
          target_key: t.key,
          target_display: t.display,
          person_id: hit.person_id,
          hub_name: hub?.person_name || null,
          match_key: hit.match_key,
          client_name: clean(row.client_name),
          report_year: clean(row.report_year),
          label: review.label,
          review_reason: review.reason,
        });
      }
      if (!byPerson.has(hit.person_id)) {
        byPerson.set(hit.person_id, { person_id: hit.person_id, mention_count: 0 });
      }
      byPerson.get(hit.person_id).mention_count += 1;
    }
  }

  const same = reviewed.filter((r) => r.label === "same");
  const rejects = reviewed.filter((r) => r.label === "reject");
  const precisionDenom = same.length + rejects.length;
  const precision = precisionDenom
    ? Number((same.length / precisionDenom).toFixed(4))
    : null;
  const usefulness = personMentions
    ? Number((joined / personMentions).toFixed(4))
    : null;

  const gate = {
    usefulness_threshold: INFLUENCE_USEFULNESS_THRESHOLD,
    precision_floor: INFLUENCE_PRECISION_FLOOR,
    usefulness,
    precision,
    usefulness_pass: usefulness != null && usefulness >= INFLUENCE_USEFULNESS_THRESHOLD,
    precision_pass: precision != null && precision >= INFLUENCE_PRECISION_FLOOR,
    promoted: false,
  };
  gate.promoted = Boolean(gate.usefulness_pass && gate.precision_pass);

  return {
    source: LOBBY_SOURCE,
    sample_lobby_rows: lobbyRows.length,
    person_shaped_mentions: personMentions,
    joined_mentions: joined,
    ambiguous_mentions: ambiguous,
    miss_mentions: miss,
    usefulness,
    precision,
    reviewed_sample_size: precisionDenom,
    reviewed,
    distinct_officials_joined: byPerson.size,
    gate,
  };
}

// Run corpus joins, counts and ranking offline in SQLite. One filing can name
// several officials and the same official can appear under several exact names.
const LOBBY_FILING_SCHEMA = `
  CREATE TABLE filing (
    row_id INTEGER PRIMARY KEY, org_key TEXT NOT NULL, display_name TEXT, report_year TEXT,
    periodic_id TEXT, firm TEXT, targets TEXT NOT NULL, subjects TEXT NOT NULL
  );
`;

// Keep the same ordered name keys as the person hub, and retain only keys
// that identify exactly one official across all primary and alternate names.
const LOBBY_OFFICIAL_KEYS_SQL = `
  CREATE TABLE official_key AS
    WITH people AS (
      SELECT CAST(value ->> '$.person_id' AS TEXT) AS person_id, value AS person FROM json_each(:people)
    ), names AS (
      SELECT person_id, person ->> '$.person_name' AS name FROM people
      UNION ALL
      SELECT person_id, alias.value FROM people, json_each(person, '$.names') alias
    )
    SELECT k.value AS name_key, min(person_id) AS person_id, min(name) AS hub_name
    FROM names, json_each(person_keys(name)) k
    WHERE person_id <> '' AND person_id NOT GLOB '*[^0-9]*'
    GROUP BY name_key HAVING count(DISTINCT person_id) = 1
`;

const LOBBY_REPORTS_SQL = `
  CREATE TABLE target AS
    SELECT DISTINCT filing.row_id, part.value ->> '$.person' AS name
    FROM filing, json_each(filing.targets) part
    WHERE part.value ->> '$.kind' IN ('council_member', 'other_official')
      AND coalesce(part.value ->> '$.person', '') <> '';
  CREATE TABLE name_lookup AS
    WITH names AS (SELECT DISTINCT name FROM target), candidates AS (
      SELECT names.name, p.person_id, p.name_key AS match_key, p.hub_name,
        row_number() OVER (PARTITION BY names.name ORDER BY k.key) AS priority
      FROM names, json_each(person_keys(names.name)) k JOIN official_key p ON p.name_key = k.value
    )
    SELECT names.name, person_id, match_key, hub_name
    FROM names LEFT JOIN candidates ON names.name = candidates.name AND priority = 1;
  CREATE UNIQUE INDEX name_lookup_by_name ON name_lookup(name);

  CREATE TABLE report AS
    SELECT resolved.person_id, filing.*
    FROM (
      SELECT DISTINCT row_id, person_id
      FROM target JOIN name_lookup USING (name) WHERE person_id IS NOT NULL
    ) resolved JOIN filing USING (row_id);
  CREATE INDEX report_by_organization ON report(person_id, org_key);

  CREATE TABLE ranked AS
    SELECT *,
      sum(report_count) OVER (PARTITION BY person_id) AS total_reports,
      count(*) OVER (PARTITION BY person_id) AS total_organizations,
      row_number() OVER (PARTITION BY person_id ORDER BY report_count DESC,
        display_name COLLATE NOCASE, org_key) AS rank
    FROM (
      SELECT person_id, org_key, max(display_name) AS display_name, count(*) AS report_count
      FROM report GROUP BY person_id, org_key
    );
`;

const ADD_FILINGS_SQL = `
  INSERT INTO filing (org_key, display_name, report_year, periodic_id, firm, targets, subjects)
  SELECT :org_key, :display_name,
    CASE WHEN trim(value ->> '$.report_year') GLOB '[0-9][0-9][0-9][0-9]' THEN trim(value ->> '$.report_year') END,
    nullif(trim(value ->> '$.periodic_id'), ''), nullif(trim(value ->> '$.lobbyist_name'), ''),
    value -> '$.periodic_typed_targets', value -> '$.periodic_subjects'
  FROM json_each(:filings)
`;

// The member summary confirms sponsor and year. Award rows supply the exact
// organization key, award count and disclosed dollars for each of those years.
const SPONSOR_YEAR_SQL = `
  CREATE TABLE sponsor_year AS SELECT value ->> '$.official_id' AS official_id,
    value ->> '$.fiscal_year' AS year FROM json_each(:members);
`;

const SPONSORED_FUNDING_SQL = `
  CREATE TABLE funding AS
    WITH award AS (
      SELECT value ->> '$.sponsor_official_id' AS official_id, value ->> '$.org_key' AS org_key,
        value ->> '$.fiscal_year' AS year, value ->> '$.amount' AS amount FROM json_each(:awards)
    )
    SELECT official_id, org_key, year, count(*) AS awards,
      count(amount) AS awards_with_amount, sum(round(amount * 100)) / 100.0 AS dollars
    FROM award JOIN sponsor_year USING (official_id, year)
    WHERE org_key IS NOT NULL AND org_key <> '' GROUP BY official_id, org_key, year;
`;

const LOBBY_ORGANIZATIONS_SQL = `
  WITH vendor AS (
    SELECT value ->> '$.org_key' AS org_key,
      CASE WHEN max((value ->> '$.vendor_stem') = (value ->> '$.org_key'))
        THEN value ->> '$.org_key'
        WHEN count(DISTINCT value ->> '$.vendor_stem') = 1 THEN min(value ->> '$.vendor_stem')
      END AS vendor_stem
    FROM json_each(:links) GROUP BY org_key
  ), row_detail AS (
    SELECT r.*, vendor_stem,
      (SELECT json_group_array(DISTINCT f.report_year ORDER BY f.report_year)
        FILTER (WHERE f.report_year IS NOT NULL) FROM report f
        WHERE f.person_id = r.person_id AND f.org_key = r.org_key) AS years,
      (SELECT json_group_array(DISTINCT f.firm ORDER BY f.firm)
        FILTER (WHERE f.firm IS NOT NULL) FROM report f
        WHERE f.person_id = r.person_id AND f.org_key = r.org_key) AS firms,
      (SELECT json_group_array(DISTINCT subject.value ->> '$.key' ORDER BY subject.value ->> '$.key')
        FROM report f, json_each(f.subjects) subject
        WHERE f.person_id = r.person_id AND f.org_key = r.org_key) AS subjects,
      (SELECT json_group_array(json_object(
          'fiscal_year', year, 'awards', awards, 'awards_with_amount', awards_with_amount, 'dollars', dollars
        ) ORDER BY year DESC)
        FROM funding WHERE official_id = official_entity_id(r.person_id) AND org_key = r.org_key
        HAVING count(*) > 0) AS sponsored
    FROM ranked r LEFT JOIN vendor USING (org_key) WHERE r.rank <= :limit
  )
  SELECT person_id, total_organizations AS organization_count, total_reports AS report_count,
    json_group_array(json_patch(json_object(
      'org_key', org_key, 'display_name', display_name, 'report_count', report_count,
      'report_years', json(years), 'firms', json(firms), 'subjects', json(subjects)
    ), json_object('vendor_stem', vendor_stem, 'sponsored_funding', json(sponsored))) ORDER BY rank) AS organizations
  FROM row_detail GROUP BY person_id
`;

/**
 * Project periodic reports onto the officials named in their typed targets.
 * Registration targets describe planned lobbying.
 */
export function buildLobbyInfluenceLookup({
  lobbyRows = [],
  lobbyGroups = [],
  personHubLookup = {},
  fundingByMember = [],
  fundingRows = [],
  vendorLinks = [],
  retrievedAt = null,
  capPerOfficial = LOBBY_ORGANIZATION_LIMIT,
} = {}) {
  if (!Number.isInteger(capPerOfficial) || capPerOfficial < 1) throw new Error("invalid lobbying organization limit");
  const db = new DatabaseSync(":memory:");
  try {
    db.function("person_keys", { deterministic: true }, (name) => JSON.stringify(personNameKeys(name)));
    db.function("official_entity_id", { deterministic: true }, (personId) => officialEntityId({ personId }));
    db.prepare(LOBBY_OFFICIAL_KEYS_SQL).run({ people: JSON.stringify(personHubLookup.by_person_id || {}) });
    db.exec("CREATE UNIQUE INDEX official_key_by_name ON official_key(name_key)");
    db.exec(LOBBY_FILING_SCHEMA);
    const insert = db.prepare(ADD_FILINGS_SQL);
    db.exec("BEGIN");
    for (const row of lobbyRows) {
      insert.run({ org_key: row.org_key, display_name: clean(row.display_name) || null, filings: JSON.stringify([row]) });
    }
    for (const { org_key, display_name, filings } of lobbyGroups) {
      insert.run({ org_key, display_name: clean(display_name) || null, filings: JSON.stringify(filings) });
    }
    db.exec("COMMIT");
    db.exec(LOBBY_REPORTS_SQL);
    const { first, last } = db.prepare(`
      SELECT min(report_year) AS first, max(report_year) AS last FROM filing
      WHERE periodic_id IS NOT NULL OR json_array_length(targets) > 0
    `).get();
    const report_year_range = { first, last };
    const { retained_filings } = db.prepare("SELECT count(*) AS retained_filings FROM filing").get();
    const measurement = db.prepare(`
      SELECT count(*) AS person_shaped_mentions, count(person_id) AS joined_mentions,
        count(DISTINCT person_id) AS distinct_officials_joined FROM target JOIN name_lookup USING (name)
    `).get();
    const sample = db.prepare(`
      SELECT name, person_id, match_key, hub_name FROM target JOIN name_lookup USING (name)
      WHERE person_id IS NOT NULL ORDER BY row_id, name LIMIT 40
    `).all();
    const reviewed = sample.filter(({ name, hub_name, match_key }) => reviewPersonNameJoin({
      target_display: name, hub_name, match_key,
    }).label === "same").length;
    const usefulness = measurement.person_shaped_mentions
      ? Number((measurement.joined_mentions / measurement.person_shaped_mentions).toFixed(4)) : null;
    const precision = sample.length ? Number((reviewed / sample.length).toFixed(4)) : null;
    const gate = {
      usefulness_threshold: INFLUENCE_USEFULNESS_THRESHOLD,
      precision_floor: INFLUENCE_PRECISION_FLOOR,
      usefulness, precision,
      usefulness_pass: usefulness != null && usefulness >= INFLUENCE_USEFULNESS_THRESHOLD,
      precision_pass: precision != null && precision >= INFLUENCE_PRECISION_FLOOR,
    };
    gate.promoted = gate.usefulness_pass && gate.precision_pass;

    let edge_count = 0;
    let by_person_id = {};
    if (gate.promoted) {
      db.prepare(SPONSOR_YEAR_SQL).run({ members: JSON.stringify(fundingByMember) });
      db.exec("CREATE UNIQUE INDEX sponsor_year_key ON sponsor_year(official_id, year)");
      db.prepare(SPONSORED_FUNDING_SQL).run({ awards: JSON.stringify(fundingRows) });
      db.exec("CREATE INDEX funding_by_organization ON funding(official_id, org_key)");
      const profiles = db.prepare(LOBBY_ORGANIZATIONS_SQL).all({ links: JSON.stringify(vendorLinks), limit: capPerOfficial });
      by_person_id = Object.fromEntries(profiles.map(({ person_id, organizations, ...totals }) => {
        const rows = JSON.parse(organizations);
        edge_count += rows.length;
        return [person_id, {
          ...totals, person_id, person_name: personHubLookup.by_person_id[person_id].person_name,
          official_id: officialEntityId({ personId: person_id }), report_year_range, organizations: rows,
        }];
      }));
    }
    return {
      schema_version: LOBBY_SCHEMA_VERSION,
      title: "Lobbying reports that name officials",
      source_contract: LOBBY_SOURCE,
      retrieved_at: retrievedAt || new Date().toISOString(),
      report_year_range,
      gate,
      measurement: { ...measurement, usefulness, precision, retained_filings, reviewed_sample_size: sample.length },
      by_person_id,
      edge_count,
      person_count: Object.keys(by_person_id).length,
      provenance: {
        method: "typed_target_exact_unique_person_name_key",
        weak_joins_rendered: false,
        materialization: gate.promoted ? "public_edges" : "stopped_below_gate",
      },
    };
  } finally {
    db.close();
  }
}

/**
 * Measure CFB recipient → person hub join (unique name keys).
 */
export function measureCfbRecipientJoin(cfbRows = [], personHubLookup = {}) {
  const index = personHubNameIndex(personHubLookup);
  let eligible = 0;
  let joined = 0;
  let ambiguous = 0;
  let miss = 0;
  const reviewed = [];
  const byRecip = new Map();

  for (const row of Array.isArray(cfbRows) ? cfbRows : []) {
    const recipName = clean(row.recipname);
    const candFirst = clean(row.candfirst);
    const label = recipName
      || (candFirst ? `${candFirst}` : "");
    if (!label && !recipName) continue;
    // Prefer "Last, First" when CFB splits fields.
    const display = recipName.includes(",")
      ? recipName
      : (candFirst && recipName ? `${recipName}, ${candFirst}` : recipName || label);
    const recipId = clean(row.recipid);
    if (recipId && byRecip.has(recipId)) continue;
    if (recipId) byRecip.set(recipId, true);
    eligible += 1;
    const hit = resolvePersonName(display, index) || resolvePersonName(recipName, index);
    if (!hit) {
      const keys = personNameKeys(display);
      let multi = false;
      for (const k of keys) {
        const ids = index.byKey.get(k);
        if (ids && ids.size > 1) {
          multi = true;
          break;
        }
      }
      if (multi) ambiguous += 1;
      else miss += 1;
      continue;
    }
    joined += 1;
    const hub = personHubLookup.by_person_id?.[hit.person_id];
    const review = reviewPersonNameJoin({
      target_display: display,
      hub_name: hub?.person_name || "",
      match_key: hit.match_key,
    });
    if (reviewed.length < 40) {
      reviewed.push({
        recipid: recipId || null,
        recipname: display,
        person_id: hit.person_id,
        hub_name: hub?.person_name || null,
        match_key: hit.match_key,
        label: review.label,
        review_reason: review.reason,
      });
    }
  }

  const same = reviewed.filter((r) => r.label === "same");
  const rejects = reviewed.filter((r) => r.label === "reject");
  const precisionDenom = same.length + rejects.length;
  const precision = precisionDenom
    ? Number((same.length / precisionDenom).toFixed(4))
    : null;
  const usefulness = eligible ? Number((joined / eligible).toFixed(4)) : null;
  const gate = {
    usefulness_threshold: INFLUENCE_USEFULNESS_THRESHOLD,
    precision_floor: INFLUENCE_PRECISION_FLOOR,
    usefulness,
    precision,
    usefulness_pass: usefulness != null && usefulness >= INFLUENCE_USEFULNESS_THRESHOLD,
    precision_pass: precision != null && precision >= INFLUENCE_PRECISION_FLOOR,
    promoted: false,
  };
  gate.promoted = Boolean(gate.usefulness_pass && gate.precision_pass);

  return {
    source: CFB_SOURCE,
    sample_rows: cfbRows.length,
    distinct_recipients: eligible,
    joined_recipients: joined,
    ambiguous_recipients: ambiguous,
    miss_recipients: miss,
    usefulness,
    precision,
    reviewed_sample_size: precisionDenom,
    reviewed,
    gate,
  };
}

// Keep organization contributors separate from the recipient aggregates:
// donor labels there also represent people and can be collapsed by stem.
export function cfbBusinessDonors(rows) {
  const donors = new Map();
  for (const row of rows) {
    const name = clean(row.name);
    const code = row.c_code;
    if (name && ["CORP", "LLC", "PART"].includes(code)) {
      donors.set(JSON.stringify([name, code]), { name, contributor_code: code });
    }
  }
  return [...donors.values()].sort((a, b) => a.name.localeCompare(b.name)
    || a.contributor_code.localeCompare(b.contributor_code));
}

/**
 * Aggregate CFB contributions to officials (recipient side only).
 * Donor org identity is retained as display + org_key when present; no vendor invent.
 */
export function buildCfbInfluenceLookup({
  cfbRows = [],
  personHubLookup = {},
  measurement = null,
  retrievedAt = null,
  capPerOfficial = 30,
} = {}) {
  const measured = measurement || measureCfbRecipientJoin(cfbRows, personHubLookup);
  const index = personHubNameIndex(personHubLookup);

  if (!measured.gate?.promoted) {
    return {
      schema_version: INFLUENCE_SCHEMA_VERSION,
      title: "Campaign finance recipients (gated)",
      source_contract: CFB_SOURCE,
      retrieved_at: retrievedAt || new Date().toISOString(),
      gate: measured.gate,
      measurement: {
        distinct_recipients: measured.distinct_recipients,
        joined_recipients: measured.joined_recipients,
        usefulness: measured.usefulness,
        precision: measured.precision,
      },
      by_person_id: {},
      edge_count: 0,
      provenance: {
        method: "exact_unique_person_name_key",
        weak_joins_rendered: false,
        materialization: "stopped_below_gate",
      },
    };
  }

  const byPerson = new Map();
  for (const row of cfbRows) {
    const recipName = clean(row.recipname);
    const candFirst = clean(row.candfirst);
    const display = recipName.includes(",")
      ? recipName
      : (candFirst && recipName ? `${recipName}, ${candFirst}` : recipName);
    if (!display) continue;
    const hit = resolvePersonName(display, index) || resolvePersonName(recipName, index);
    if (!hit) continue;
    const hub = personHubLookup.by_person_id?.[hit.person_id];
    if (!hub) continue;
    if (!byPerson.has(hit.person_id)) {
      byPerson.set(hit.person_id, {
        person_id: hit.person_id,
        person_name: hub.person_name,
        official_id: officialEntityId({ personId: hit.person_id }),
        contribution_count: 0,
        contribution_total: 0,
        donors: new Map(),
      });
    }
    const bag = byPerson.get(hit.person_id);
    const amt = money(row.amnt) || 0;
    bag.contribution_count += 1;
    bag.contribution_total += amt;
    const donorName = clean(row.name) || null;
    if (donorName) {
      const dKey = orgKeyPreferringVendorStem(donorName) || donorName.toUpperCase();
      if (!bag.donors.has(dKey)) {
        bag.donors.set(dKey, {
          donor_display: donorName,
          donor_key: dKey,
          amount_total: 0,
          contribution_count: 0,
        });
      }
      const d = bag.donors.get(dKey);
      d.amount_total += amt;
      d.contribution_count += 1;
    }
  }

  let edgeCount = 0;
  const by_person_id = {};
  for (const [id, bag] of byPerson) {
    const donors = [...bag.donors.values()]
      .sort((a, b) => b.amount_total - a.amount_total)
      .slice(0, capPerOfficial)
      .map((d) => ({
        type: "campaign_contribution",
        donor_display: d.donor_display,
        donor_key: d.donor_key,
        amount_total: Number(d.amount_total.toFixed(2)),
        contribution_count: d.contribution_count,
        provenance: { source: CFB_SOURCE, join_method: "exact_unique_person_name_key" },
      }));
    edgeCount += donors.length;
    by_person_id[id] = {
      person_id: id,
      person_name: bag.person_name,
      official_id: bag.official_id,
      contribution_count: bag.contribution_count,
      contribution_total: Number(bag.contribution_total.toFixed(2)),
      donors,
    };
  }

  return {
    schema_version: INFLUENCE_SCHEMA_VERSION,
    title: "Campaign finance recipients bound to person hub",
    source_contract: CFB_SOURCE,
    retrieved_at: retrievedAt || new Date().toISOString(),
    gate: measured.gate,
    measurement: {
      distinct_recipients: measured.distinct_recipients,
      joined_recipients: measured.joined_recipients,
      usefulness: measured.usefulness,
      precision: measured.precision,
    },
    by_person_id,
    edge_count: edgeCount,
    person_count: Object.keys(by_person_id).length,
    provenance: {
      method: "exact_unique_person_name_key",
      weak_joins_rendered: false,
      materialization: "public_edges",
    },
  };
}

// Browser-safe UI re-exports (SPA must import official_influence_ui.mjs directly —
// this host module pulls entity_resolution and is not safe under a site/ document root).
export {
  renderPersonHubFactsHTML,
  renderLobbyInfluenceHTML,
  renderCfbInfluenceHTML,
  lobbyEdgesForId,
  cfbForId,
} from "./official_influence_ui.mjs";
