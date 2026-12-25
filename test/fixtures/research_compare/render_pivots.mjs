/**
 * Render pinned comparison populations into one HTML document for the
 * functional pivot browser check. Synthetic fixture only.
 */
import { readFileSync } from "node:fs";
import {
  comparisonPopulation,
  comparisonUnitHref,
  comparisonUnitSwitch,
  renderComparisonPopulationView,
} from "../../../site/research_compare.mjs";

const fixture = JSON.parse(readFileSync(new URL("./populations.json", import.meta.url), "utf8"));
const sections = [];
for (const id of [
  "two_bidder_solicitation",
  "two_bidder_solicitation_class",
  "source_bounded_award_rank",
  "facility_operator_turnover",
  "unsupported_small_cohort",
  "successor_absence_held",
]) {
  const population = comparisonPopulation(fixture.cases[id]);
  const switches = comparisonUnitSwitch(population, {
    hrefFor: (unit, subject) => comparisonUnitHref("/browse/contracts/", {
      unit,
      subject,
      filters: { ap_agency: "Parks", ap_fy: "2024" },
      as_of: "2024-06-01",
      release: population.observation?.release || "fixture",
    }),
  });
  const returnHref = "/browse/contracts/?ap_agency=Parks&ap_fy=2024&as_of=2024-06-01";
  sections.push(
    `<article data-case="${id}">`
    + renderComparisonPopulationView(population, { switches, return_href: returnHref })
    + `</article>`,
  );
}

const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Research compare pivots</title>
<style>
body{font-family:system-ui,sans-serif;margin:1.5rem;line-height:1.4}
.research-compare{border:1px solid #ccc;padding:1rem;margin:0 0 1.5rem;border-radius:8px}
.research-compare-heading{margin:0 0 .5rem;font-size:1.25rem}
.research-compare-counts,.research-compare-observation,.research-compare-metric{margin:.4rem 0}
.research-compare-exclusions,.research-compare-peers,.research-compare-sources{margin:.4rem 0;padding-left:1.2rem}
.research-compare-switch a{display:inline-block;margin:.25rem .5rem .25rem 0;padding:.5rem .75rem;min-height:44px}
</style></head><body>
<main id="research-compare-root">
<h1>Comparison populations</h1>
${sections.join("\n")}
</main></body></html>`;

process.stdout.write(html);
