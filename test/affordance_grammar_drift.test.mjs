import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { buildBrowseView, browseCardEntityKind, renderBrowseView } from "../site/browse_view.mjs";
import { renderEntityPivotLink } from "../site/edge_summary.mjs";
import { buildOpenNoticeDocumentListings } from "../tools/lib/open_notice_document_listing.mjs";

import {
  AFFORDANCE_ENTITY_KINDS,
  affordanceActionRole,
  copyObjectCardCanonicalUrl,
  constellationLink,
  entityKindChip,
  externalActionLink,
  filterChip,
  handoffChip,
  hoistBasisLegends,
  inspectPill,
  installObjectCardCopyLinks,
  objectCardInteractionProjection,
  officialSourceLink,
  renderObjectCardActionRail,
  renderObjectCardPrimitives,
  staticFact,
} from "../site/affordance_grammar.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");

test("shared primitives emit the complete four-class grammar", () => {
  const constellation = constellationLink({ href: "/agencies/example/", label: "Example" });
  assert.match(constellation, /^<a class="ui-constellation-link"/);
  assert.match(constellation, /<span aria-hidden="true">◆<\/span>/);
  assert.doesNotMatch(constellation, /target=/);

  const source = officialSourceLink({ href: "https://example.gov/record", label: "Official record" });
  assert.match(source, /target="_blank" rel="noopener noreferrer"/);
  assert.match(source, /<span aria-hidden="true">↗<\/span>/);

  const chip = filterChip({ label: "Open", count: 3, pressed: true, attributes: { "data-filter-href": "#money" } });
  assert.match(chip, /^<button type="button" class="ui-filter-chip" aria-pressed="true"/);
  assert.match(chip, /data-filter-href="#money"/);
  assert.match(chip, /<span class="ct">3<\/span>/);
  assert.doesNotMatch(chip, /\shref=/);
  assert.doesNotMatch(chip, /aria-current=/);

  const fact = staticFact({ label: "Unresolved agency" });
  assert.match(fact, /^<span class="ui-static-fact">/);
  assert.doesNotMatch(fact, /href=|cursor:pointer|text-decoration/);
});

test("filter chips keep a non-collapsible gap between label and count", () => {
  // Render-only bug: label text and .ct were adjacent inside display:flex with no gap,
  // so "Vehicles" + "1" painted as "Vehicles1". Spacing must come from CSS flex gap /
  // margin on .ct — not a collapsible whitespace text node between them.
  const brand = read("site/brand.css");
  assert.match(brand, /\.ui-filter-chip\.ui-filter-chip\{[^}]*\bgap\s*:\s*[^;}]+/, "ui-filter-chip declares flex gap");
  const chip = filterChip({ label: "Vehicles", count: 1 });
  assert.match(chip, /Vehicles<span class="ct">1<\/span>/);
  assert.doesNotMatch(chip, /Vehicles\s+<span class="ct">/, "spacing is CSS-owned, not a fragile text node");
});

test("scope rails do not regress into navigational links styled as chips", () => {
  const files = [
    "site/index.html",
    "site/following/index.html",
    "site/borough_scope_links.mjs",
    "site/following_view.mjs",
    "site/property_disposition_facets_ui.mjs",
    "site/app/property.mjs",
    "site/app/entities.mjs",
    "site/app/staffing.mjs",
  ];
  for (const file of files) {
    const source = read(file);
    assert.doesNotMatch(source, /<a\b[^>]*class="[^"]*\bchip\b[^\"]*"[^>]*href=/, `${file}: chip links are not filter controls`);
    assert.doesNotMatch(source, /href=[^>]+class="[^"]*\bchip\b/, `${file}: chip links are not filter controls`);
  }
});

test("static fallback scope controls are buttons with pressed state and destinations", () => {
  const index = read("site/index.html");
  for (const marker of ["data-money-mode", "data-money-location-basis", "data-money-temporal"]) {
    assert.match(index, new RegExp(`[^>]*${marker}[^>]*aria-pressed="(?:true|false)"`), `${marker} has aria-pressed`);
  }
  assert.match(index, /id="land-attendance-rail"><button[^>]*aria-pressed="true"/);
  assert.match(index, /id="rules-agency-rail"><button[^>]*aria-pressed="true"/);
  assert.doesNotMatch(index, /<a\b[^>]*(?:data-money-mode|data-money-location-basis|data-money-temporal)/);
});

test("object-card projection keeps title, copy, relation, and handoff semantics behind one contract", () => {
  const projection = objectCardInteractionProjection({
    target: { href: "/notices/20260815001", label: "School food services" },
    relations: [
      { label: "Department of Education", href: "/agencies/education/", verified: true },
      { label: "Unresolved vendor", href: "/vendors/guess/", verified: false },
    ],
    external_handoffs: [
      { label: "Official record", href: "https://example.gov/record", kind: "official_source" },
    ],
    kinetic_actions: [
      { label: "Respond", href: "https://example.gov/respond", kind: "respond", context_ready: true },
      { label: "Open notice", href: "/notices/20260815001", kind: "navigation", context_ready: true },
      { label: "Apply", href: "https://example.gov/apply", kind: "apply", context_ready: false },
    ],
  });

  assert.equal(projection.target.href, "/notices/20260815001");
  assert.equal(projection.copy_target, "https://cityscroll.org/notices/20260815001");
  assert.deepEqual(projection.kinetic_actions.map((action) => action.label), ["Respond"]);

  const html = renderObjectCardPrimitives(projection);
  assert.match(html, /^<div class="ui-object-card-interactions"/);
  assert.match(html, /class="ui-constellation-link ui-object-card-title"[^>]*href="\/notices\/20260815001"[^>]*><span aria-hidden="true">◆<\/span>School food services/);
  assert.match(html, /<button type="button" class="ui-object-card-copy"[^>]*data-object-card-copy="https:\/\/cityscroll\.org\/notices\/20260815001"[^>]*aria-live="polite"[^>]*>Copy link<\/button>/);
  assert.match(html, /◆<\/span>Department of Education/);
  assert.match(html, /class="ui-static-fact ui-object-card-relation-unresolved">Unresolved vendor<\/span>/);
  assert.doesNotMatch(html, /href="\/vendors\/guess\/"/);
  assert.match(html, /Official record<span aria-hidden="true">↗<\/span>/);
  assert.doesNotMatch(html, /<a[^>]*class="ui-object-card-interactions"/, "the card interaction wrapper is never a whole-row anchor");
});

test("external actions show the visible handoff glyph and preserve protocol-appropriate navigation", () => {
  const http = externalActionLink({
    href: "https://example.gov/apply",
    label: "Apply in OASys",
    primary: true,
    ariaLabel: "Apply in OASys — OASys",
    title: "OASys",
  });
  assert.match(http, /class="ui-external-action primary"/);
  assert.match(http, /aria-label="Apply in OASys — OASys" title="OASys"/);
  assert.match(http, /target="_blank" rel="noopener noreferrer"/);
  assert.match(http, /Apply in OASys<span aria-hidden="true">↗<\/span><span class="sr-only"> \(opens in new tab\)<\/span>/);

  const email = externalActionLink({ href: "mailto:help@example.gov", label: "Email the contact" });
  assert.match(email, /Email the contact<span aria-hidden="true">↗<\/span>/);
  assert.doesNotMatch(email, /target="_blank"/);

  const internal = externalActionLink({ href: "/notices/1", label: "Open notice" });
  assert.doesNotMatch(internal, /↗|target="_blank"/);
});

test("action rail heading is gated by context-ready kinetic actions or a source-backed guide", () => {
  const navigationOnly = objectCardInteractionProjection({
    target: { href: "/notices/1", label: "Notice" },
    kinetic_actions: [{ label: "Open notice", href: "/notices/1", kind: "navigation", context_ready: true }],
  });
  assert.equal(renderObjectCardActionRail(navigationOnly), "");

  const guided = objectCardInteractionProjection({
    target: { href: "/meetings/meeting%3Aboard%3A1", label: "Board meeting" },
    guide: { html: "<p>Join by the published meeting link.</p>", context_ready: true, source_backed: true },
  });
  assert.match(renderObjectCardActionRail(guided), /<h3>What can I do now\?<\/h3>/);
  assert.match(renderObjectCardActionRail(guided), /Join by the published meeting link/);
});

test("Copy link writes the canonical target and announces the exact success state", async () => {
  const writes = [];
  const button = {
    dataset: { objectCardCopy: "https://cityscroll.org/notices/20260815001" },
    textContent: "Copy link",
    setAttribute(name, value) { this[name] = value; },
  };
  const copied = await copyObjectCardCanonicalUrl(button, {
    writeText: async (value) => writes.push(value),
  });
  assert.equal(copied, true);
  assert.deepEqual(writes, ["https://cityscroll.org/notices/20260815001"]);
  assert.equal(button.textContent, "Copied ✓");
  assert.equal(button["aria-live"], "polite");

  const delegatedWrites = [];
  const delegatedButton = {
    dataset: { objectCardCopy: "https://cityscroll.org/notices/20260815002" },
    textContent: "Copy link",
    setAttribute() {},
  };
  let click;
  const root = {
    addEventListener(type, listener) { if (type === "click") click = listener; },
    contains(candidate) { return candidate === delegatedButton; },
  };
  installObjectCardCopyLinks(root, { writeText: async (value) => delegatedWrites.push(value) });
  click({ target: { closest: () => delegatedButton } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(delegatedWrites, ["https://cityscroll.org/notices/20260815002"]);
  assert.equal(delegatedButton.textContent, "Copied ✓");
});

test("shared external-action colors clear WCAG AA normal-text contrast", () => {
  const brand = read("site/brand.css");
  assert.match(brand, /--cs-brand-navy:\s*#1b3a8f/);
  assert.match(brand, /--cs-white:\s*#ffffff/);
  assert.match(brand, /--ui-external-action-bg:\s*var\(--cs-brand-navy\)/);
  assert.match(brand, /--ui-external-action-fg:\s*var\(--cs-white\)/);
  assert.match(brand, /\.ui-external-action\.ui-external-action[^}]*background:\s*var\(--ui-external-action-bg\)[^}]*color:\s*var\(--ui-external-action-fg\)/s);

  const channel = (hex) => {
    const value = Number.parseInt(hex, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance = (hex) => {
    const value = hex.replace("#", "").padEnd(6, hex.replace("#", ""));
    return 0.2126 * channel(value.slice(0, 2)) + 0.7152 * channel(value.slice(2, 4)) + 0.0722 * channel(value.slice(4, 6));
  };
  const ratio = (luminance("#fff") + 0.05) / (luminance("#1b3a8f") + 0.05);
  assert.ok(ratio >= 4.5, `expected at least 4.5:1, received ${ratio.toFixed(2)}:1`);
});

test("core installs the shared copy behavior and publishes the external-action renderer", () => {
  const core = read("site/app/core.mjs");
  assert.match(core, /installObjectCardCopyLinks\(document/);
  assert.match(core, /globalThis\.externalActionLink\s*=/);
});

/* ---------- three-role signifiers ---------- */

/** The text of every call to `name(` in a source, balanced to its closing paren. */
function callsTo(source, name) {
  const calls = [];
  const needle = new RegExp(`(?<![\\w.])${name}\\(`, "g");
  for (const match of source.matchAll(needle)) {
    let depth = 0;
    let end = match.index + match[0].length - 1;
    for (; end < source.length; end += 1) {
      if (source[end] === "(") depth += 1;
      else if (source[end] === ")" && --depth === 0) break;
    }
    calls.push(source.slice(match.index, end + 1));
  }
  return calls;
}

test("each role renders with its own control, glyph and data attribute", () => {
  const inspect = inspectPill({ label: "Quote p. 5", controls: "quote-5" });
  assert.match(inspect, /^<button type="button" class="ui-inspect-pill" data-affordance-role="inspect" aria-expanded="false" aria-controls="quote-5">Quote p\. 5<span class="ui-inspect-caret" aria-hidden="true">▾<\/span><\/button>$/);
  assert.doesNotMatch(inspect, /href=|target=/, "inspect answers in place and never navigates");

  const navigate = constellationLink({ href: "/agencies/example/", label: "Example", entityKind: "agency" });
  assert.match(navigate, /data-affordance-role="navigate"/);
  assert.match(navigate, /<span class="ui-entity-chip" data-entity-kind="agency">Agency<\/span><span class="ui-link-label">Example<\/span><span class="ui-navigate-scent" aria-hidden="true">→<\/span>/);
  assert.doesNotMatch(navigate, /◆|target=/);

  const handoff = handoffChip({ href: "https://www.example.gov/rfp/1", label: "Open on PASSPort" });
  assert.match(handoff, /data-affordance-role="handoff"/);
  assert.match(handoff, /<span class="ui-handoff-domain">example\.gov<\/span><span aria-hidden="true">↗<\/span>/);
  assert.match(handoff, /target="_blank" rel="noopener noreferrer"/);
  assert.equal(handoffChip({ href: "/notices/1", label: "Same site" }), "", "an owned destination is never dressed as a handoff");
  assert.equal(inspectPill({ label: " " }), "");
});

test("the role attribute always agrees with affordanceActionRole for the destination", () => {
  const external = "https://example.gov/apply";
  const internal = "/notices/20260815001";
  assert.equal(affordanceActionRole({ href: external }), "handoff");
  assert.equal(affordanceActionRole({ href: internal }), "navigate");
  assert.match(externalActionLink({ href: external, label: "Apply" }), /data-affordance-role="handoff"[^>]*>Apply<span aria-hidden="true">↗/);
  assert.match(externalActionLink({ href: internal, label: "Open notice" }), /data-affordance-role="navigate"/);
  assert.match(officialSourceLink({ href: external, label: "Record", signify: true }), /data-affordance-role="handoff"[^>]*>Record<span aria-hidden="true">↗/);
  assert.doesNotMatch(officialSourceLink({ href: external, label: "Record" }), /data-affordance-role/, "a surface that has not opted in stays byte-stable");
  assert.doesNotMatch(constellationLink({ href: internal, label: "Notice" }).replace(/<span aria-hidden="true">◆<\/span>/, ""), /data-affordance-role/);
});

test("an entity chip only names a kind the table declares", () => {
  assert.equal(entityKindChip("contract"), '<span class="ui-entity-chip" data-entity-kind="contract">Registered Contract</span>');
  assert.match(entityKindChip("open_rfp"), />Open RFP</);
  for (const bad of ["constructor", "__proto__", "toString", "gift_card", "", null, undefined]) {
    assert.equal(entityKindChip(bad), "", `${String(bad)} is not a declared kind`);
  }
  for (const kind of ["agency", "vendor", "open_rfp", "contract"]) assert.ok(AFFORDANCE_ENTITY_KINDS[kind]);
});

test("brand.css gives each role a visibly distinct treatment", () => {
  const brand = read("site/brand.css");
  const rule = (selector) => brand.match(new RegExp(`${selector.replace(/[.\\[\\]"=-]/g, "\\$&")}[^{]*\\{([^}]*)\\}`))?.[1] || "";
  const inspect = rule(".ui-inspect-pill.ui-inspect-pill");
  const handoff = rule(".ui-handoff-chip.ui-handoff-chip");
  assert.match(inspect, /border-radius:var\(--radius-pill/, "inspect is a pill");
  assert.match(inspect, /text-decoration:none/, "inspect is never underlined");
  assert.match(handoff, /border:2px solid/, "handoff is a bordered chip");
  assert.match(handoff, /border-radius:7px/, "handoff is squarer than the inspect pill");
  assert.notEqual(inspect.match(/border-radius:[^;]+/)?.[0], handoff.match(/border-radius:[^;]+/)?.[0]);
  assert.match(brand, /\.ui-navigate-scent/);
  assert.match(brand, /\.ui-entity-chip\{/);
  for (const control of [".ui-inspect-pill", ".ui-handoff-chip"]) {
    assert.match(brand, new RegExp(`${control.replace(".", "\\.")}\\.${control.slice(1)}\\{[^}]*min-height:44px`), `${control} keeps a 44px target`);
  }
  assert.match(brand, /\[data-affordance-role\]:focus-visible\{outline:2px solid/, "every role shows a focus outline");
});

test("Data Hub renderers pass the signify opt-in at every link they emit", () => {
  const surfaces = {
    "site/browse_view.mjs": ["renderEntityPivotLink", "officialSourceLink", "renderObjectCardTitle", "renderObjectCardCopy"],
    "site/pages_edge.mjs": ["renderEntityPivotLink", "constellationLink", "officialSourceLink"],
    "site/agency_constellation_sections/category_section.mjs": ["renderEntityPivotLink", "officialSourceDisclosure"],
    "site/agency_obligations.mjs": ["constellationLink", "officialSourceLink"],
  };
  let checked = 0;
  for (const [file, names] of Object.entries(surfaces)) {
    const source = read(file);
    for (const name of names) {
      for (const call of callsTo(source, name)) {
        checked += 1;
        assert.match(call, /\bsignify\b/, `${file}: ${name}(...) must opt into the role grammar`);
      }
    }
  }
  assert.ok(checked >= 15, `scanned ${checked} calls`);
});

test("signified pivot links and Browse cards never carry the diamond prefix", () => {
  const pivot = renderEntityPivotLink({
    relation_label: "published by agency",
    target_kind: "agency",
    target_id: "education",
    target_name: "Department of Education",
    canonical_href: "/agencies/education/",
    source: { kind: "notice", id: "1", name: "Notice" },
  }, { signify: true });
  assert.match(pivot, /data-affordance-role="navigate"/);
  assert.match(pivot, /ui-entity-chip" data-entity-kind="agency">Agency</);
  assert.doesNotMatch(pivot, /◆/);

  const unnamed = renderEntityPivotLink({
    relation_label: "related", target_kind: "mystery", target_id: "x", target_name: "Thing", canonical_href: "/x/",
    source: { kind: "notice", id: "1", name: "Notice" },
  }, { signify: true });
  assert.doesNotMatch(unnamed, /ui-entity-chip|◆/, "an undeclared kind gets no chip and no diamond");

  const legacy = renderEntityPivotLink({
    relation_label: "published by agency", target_kind: "agency", target_id: "education", target_name: "Department of Education", canonical_href: "/agencies/education/",
    source: { kind: "notice", id: "1", name: "Notice" },
  });
  assert.match(legacy, /◆/, "surfaces that have not opted in are unchanged");

  const rows = [
    { request_id: "a", short_title: "Open solicitation", procurement_stages: ["solicitation"], agency_name: "Department of Education" },
    { request_id: "b", short_title: "Registered contract", procurement_stages: ["registered"] },
    { request_id: "c", short_title: "Unstaged record" },
  ];
  assert.equal(browseCardEntityKind("contracts", rows[0]), "open_rfp");
  assert.equal(browseCardEntityKind("contracts", rows[1]), "contract");
  assert.equal(browseCardEntityKind("contracts", rows[2]), null, "no stage evidence, no kind");
  const html = renderBrowseView(buildBrowseView("contracts", { notices: rows }));
  assert.doesNotMatch(html, /◆/);
  assert.match(html, /data-entity-kind="open_rfp">Open RFP</);
  assert.match(html, /data-entity-kind="contract">Registered Contract</);
  assert.equal((html.match(/data-affordance-role="navigate"/g) || []).length >= 3, true);
});

test("identical basis legends are stated once and never repeat on consecutive sibling rows", () => {
  const listing = buildOpenNoticeDocumentListings({
    notices: ["1", "2", "3", "4", "5"].map((request_id) => ({ request_id, pin: `NOPE${request_id}`, short_title: "T", start_date: "2026-09-01T00:00:00.000", due_date: "2026-11-20T14:00:00.000" })),
    rfxRows: [{ rfp_id: "1", bpm_id: "10", epin: "REALPIN", procurement_name: "T", release_date: "9/1/2026", due_date: "11/20/2026 2:00:00 PM" }],
    asOf: "2026-11-16",
  });
  const rows = listing.notices.map((entry) => ({ id: entry.request_id, ...entry.coverage.documents_listed.data }));
  assert.ok(rows.length >= 5 && rows.every((row) => row.basis_legend), "the raw rows each carry the legend");
  assert.ok(rows.some((row, index) => index && row.basis_legend === rows[index - 1].basis_legend), "the raw rows do repeat it");

  const hoisted = hoistBasisLegends(rows);
  for (const [index, row] of hoisted.rows.entries()) {
    assert.equal("basis_legend" in row, false, `row ${row.id} keeps no repeated legend`);
    assert.equal(row.basis_group_id, rows[index].basis_group_id, "the row keeps its group id");
  }
  const legends = hoisted.groups.map((group) => group.basis_legend);
  assert.equal(new Set(legends).size, legends.length, "each legend appears once in the section header");
  assert.equal(hoisted.groups.reduce((sum, group) => sum + group.row_ids.length, 0), rows.length);

  const untouched = hoistBasisLegends([{ id: "x" }, { id: "y", basis_legend: "Only a legend" }]);
  assert.equal(untouched.groups.length, 0, "absence of a group id is not a shared basis");
});
