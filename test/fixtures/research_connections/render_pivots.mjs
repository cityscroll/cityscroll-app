/**
 * Render the pinned connection cases into one HTML document for the functional
 * pivot browser check. Published records come from the pinned extract; every
 * other case is the synthetic fixture.
 */
import { readFileSync } from "node:fs";
import { buildBrowseView, renderBrowseView } from "../../../site/browse_view.mjs";
import {
  compareTextSpans,
  connectionGraph,
  connectionHref,
  expectedActionCoverage,
  followConnections,
  recurringLanguageGroups,
  renderConnectionTrace,
  renderExpectedActionCoverage,
  renderRecurringLanguage,
  renderTextSpanComparison,
  requestProjectConnections,
} from "../../../site/research_connections.mjs";

const read = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));
const source = requestProjectConnections(read("./request_project_links.pinned.json"));
const fixture = read("./connections.json");
const published = connectionGraph(source);
const synthetic = connectionGraph({ links: fixture.links });
const scope = "/browse/contracts/?agency=transportation";
const follow = (ref) => connectionHref(scope, { from: ref, return_to: scope });
const trace = (graph, from, direction = "both") => renderConnectionTrace(
  followConnections(graph, { from, direction }),
  { hrefFor: follow, return_href: scope },
);
const browse = (search, payload) => renderBrowseView(
  buildBrowseView("contracts", { notices: [], ...payload }, new URLSearchParams(search)),
);

const cases = {
  project_to_requests: browse("agency=transportation&cx_from=project:HWK876&cx_dir=in", { connections: source }),
  request_back_to_project: trace(published, "request:405202716C", "out"),
  reused_wording: trace(published, "project:HWK614D", "in")
    + renderRecurringLanguage(recurringLanguageGroups(source.wording.filter((item) => item.project === "project:HWK614D")), { hrefFor: follow }),
  dated_role: trace(synthetic, "site:example-shelter-12", "out"),
  clause_diff: renderTextSpanComparison(compareTextSpans(fixture.clause_diff.before, fixture.clause_diff.after), fixture.clause_diff),
  duty_incomplete_coverage: trace(synthetic, "agency:example-agency", "out")
    + renderExpectedActionCoverage(expectedActionCoverage(fixture.expected_action)),
  absent_links: `<div data-absent-render="${browse("agency=transportation&cx_from=project:HWK876&cx_dir=in", {}).includes("research-connections") ? "shown" : "omitted"}">`
    + trace(connectionGraph(null), "project:HWK876") + `</div>`,
};

const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Research connection pivots</title>
<style>
body{font-family:system-ui,sans-serif;margin:1.5rem;line-height:1.4}
article{margin:0 0 1.5rem}
.research-connections,.research-connections-wording,.research-connections-diff,.research-connections-duty{border:1px solid #ccc;padding:1rem;margin:0 0 1rem;border-radius:8px;overflow-wrap:anywhere}
.research-connections ul{padding-left:1.2rem}
.research-connections li span,.research-connections li q{display:block}
.research-connections a,.research-connections-wording a{display:inline-block;padding:.5rem 0;min-height:44px}
ins{text-decoration:none;font-weight:600}
</style></head><body>
<main id="research-connections-root">
<h1>Documented connections</h1>
${Object.entries(cases).map(([id, body]) => `<article data-case="${id}">${body}</article>`).join("\n")}
</main></body></html>`;

process.stdout.write(html);
