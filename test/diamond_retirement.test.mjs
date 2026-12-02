import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { buildBrowseView, renderBrowseView } from "../site/browse_view.mjs";
import { renderEntityPivotLink } from "../site/edge_summary.mjs";
import {
  AFFORDANCE_ENTITY_KINDS,
  constellationLink,
  officialSourceDisclosure,
  officialSourceLink,
  renderObjectCardCopy,
  retireLegacyDiamondLinks,
  renderObjectCardPrimitives,
  objectCardInteractionProjection,
} from "../site/affordance_grammar.mjs";
import { buildLocalConstellation, renderLocalConstellationHTML } from "../site/local_constellation.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIAMOND = /◆|&#9670;|&#x25c6;|\\u25c6/i;

// Public output and the code that writes it, as tracked: a local build leaves
// ignored generated pages that are not part of what ships from source.
// Data payloads, captured media and evidence records are the publisher's or
// history's, not output of this code.
const OUTPUT_ROOTS = ["site", "worker/src", "capabilities", "tools/lib"];
const OUTPUT_EXTENSIONS = /\.(?:html|mjs|js|css|json)$/;
const SKIPPED = /^site\/(?:data|media)\//;

function trackedOutputFiles() {
  const listed = execFileSync("git", ["ls-files", "-z", "--", ...OUTPUT_ROOTS], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return listed.split("\0").filter((file) => file && OUTPUT_EXTENSIONS.test(file) && !SKIPPED.test(file));
}

test("no shared link primitive can render the diamond, whatever options it is given", () => {
  const variants = [
    constellationLink({ href: "/a/", label: "A" }),
    constellationLink({ href: "/a/", label: "A", entityKind: "agency", count: 3, current: true, className: "x" }),
    constellationLink({ href: "/a/", label: "A", signify: false }),
    renderEntityPivotLink({ relation_label: "r", target_kind: "agency", target_id: "x", target_name: "X", canonical_href: "/agencies/x/", source: { kind: "notice", id: "1", name: "N" } }),
    renderEntityPivotLink({ relation_label: "r", target_kind: "agency", target_id: "x", target_name: "X", canonical_href: "/agencies/x/", source: { kind: "notice", id: "1", name: "N" } }, { showKind: true, showRelation: false }),
    officialSourceLink({ href: "https://example.gov/x", label: "Source" }),
    officialSourceDisclosure({ items: [{ href: "https://example.gov/x", label: "Source" }] }),
    renderObjectCardCopy(objectCardInteractionProjection({ target: { href: "/a/", label: "A" } })),
    renderObjectCardPrimitives(objectCardInteractionProjection({
      target: { href: "/a/", label: "A" },
      relations: [{ label: "R", href: "/r/", verified: true }],
    })),
  ];
  for (const kind of Object.keys(AFFORDANCE_ENTITY_KINDS)) variants.push(constellationLink({ href: "/k/", label: kind, entityKind: kind }));
  for (const html of variants) assert.doesNotMatch(html, DIAMOND, html.slice(0, 120));
  for (const html of variants.filter((value) => /^<a\b/.test(value) && !/target="_blank"/.test(value))) {
    assert.match(html, /data-affordance-role="navigate"/, "an internal link declares its role");
  }
});

test("every link names its role and ends in an arrow, so there is no unmarked default to fall back to", () => {
  const html = constellationLink({ href: "/agencies/x/", label: "Parks" });
  assert.match(html, /data-affordance-role="navigate"/);
  assert.match(html, /<span class="ui-link-label">Parks<\/span><span class="ui-navigate-scent" aria-hidden="true">→<\/span><\/a>$/);
  assert.match(officialSourceLink({ href: "https://example.gov/x", label: "Source" }), /data-affordance-role="handoff"/);
});

test("the local constellation lists nodes without a glyph", () => {
  const view = buildLocalConstellation({
    kind: "record",
    subject_ref: "notice:root",
    source: null,
    neighbors: [{ edge_type: "related_record", target_kind: "record", target_id: "n1", target_name: "Record 1", href: "/notices/1", state: "matched" }],
  });
  const html = renderLocalConstellationHTML(view);
  assert.match(html, /local-constellation-node-link/);
  assert.doesNotMatch(html, DIAMOND);
  assert.doesNotMatch(html, /local-constellation-node-dot/);
});

test("no tracked file that writes or holds public output contains the diamond", () => {
  const files = trackedOutputFiles();
  assert.ok(files.length > 1500, `${files.length} output files listed`);
  const offenders = files.filter((file) => existsSync(join(ROOT, file)) && DIAMOND.test(readFileSync(join(ROOT, file), "utf8")));
  assert.deepEqual(offenders.slice(0, 20), [], `${offenders.length} tracked output files still carry the diamond`);
});

test("a retained document with the old prefix is rewritten to the current link grammar", () => {
  const legacy = '<a class="ui-constellation-link exam-title-family-link" href="/exams/7031/" data-title-code-family-member="7031"><span aria-hidden="true">\u25c6</span>Exam 7031</a>';
  const current = retireLegacyDiamondLinks(legacy);
  assert.equal(
    current,
    '<a class="ui-constellation-link exam-title-family-link" href="/exams/7031/" data-affordance-role="navigate" data-title-code-family-member="7031"><span class="ui-link-label">Exam 7031</span><span class="ui-navigate-scent" aria-hidden="true">\u2192</span></a>',
  );
  assert.equal(retireLegacyDiamondLinks(current), current, "a rewritten link is left alone");
  assert.equal(retireLegacyDiamondLinks("<p>Plain text</p>"), "<p>Plain text</p>");
});

test("the server-rendered Browse lists of every facet carry no diamond, over the real read models", () => {
  const facets = ["rules", "meetings", "property", "zoning"];
  let rendered = 0;
  for (const facet of facets) {
    const path = join(ROOT, "site", "data", `${facet === "zoning" ? "land_use" : facet}_domain_observations.json`);
    if (!existsSync(path)) continue;
    const payload = JSON.parse(readFileSync(path, "utf8"));
    const view = buildBrowseView(facet, payload);
    if (!view) continue;
    const html = renderBrowseView(view);
    assert.doesNotMatch(html, DIAMOND, `${facet} list`);
    assert.match(html, /data-affordance-role="navigate"/, `${facet} list links declare their role`);
    rendered += 1;
  }
  assert.ok(rendered >= 2, `${rendered} facets rendered from real read models`);
});
