// Narrow schema-only renderer for the precomputed connected-history coverage
// artifact served to the operator data-source graph.

export const CONNECTED_HISTORY_COVERAGE_SCHEMA = "cityscroll.connected_history_coverage.v1";
export const CONNECTED_HISTORY_COVERAGE_EXTENSION_VERSION = 1;
export const CONNECTED_HISTORY_COVERAGE_STAGES = Object.freeze([
  "registered",
  "acquired",
  "extractable",
  "admitted",
  "discoverable",
]);

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function stageCell(value) {
  const span = value.date_span?.earliest
    ? `${value.date_span.earliest}–${value.date_span.latest}`
    : "dates unknown";
  return `<td data-stage-state="${esc(value.state)}"><strong>${value.unique_subjects}</strong><small>${esc(value.state)} · ${value.unknown_subjects} unknown · ${esc(span)}</small></td>`;
}

function renderBoardRow(row) {
  const cells = CONNECTED_HISTORY_COVERAGE_STAGES.map((name) => stageCell(row.stages[name])).join("");
  return `<tr data-coverage-board="${esc(row.board_id)}"><th scope="row">${esc(row.board_id)}</th>${cells}<td><strong>${row.sample.selected_subjects_local}</strong><small>${row.sample.unresolved_source_judgments} unresolved · ${row.sample.contaminated_subjects} contaminated</small></td></tr>`;
}

export function renderConnectedHistoryCoverageSection(coverage) {
  if (coverage?.schema !== CONNECTED_HISTORY_COVERAGE_SCHEMA) {
    return '<section id="historyCoverageView" hidden><h2>History coverage unavailable</h2><p data-coverage-status="unavailable">The retained census could not be read; this is not an all-clear.</p></section>';
  }
  const post = coverage.snapshots.post_change;
  const rows = post.boards.map(renderBoardRow).join("");
  const score = coverage.evaluation.post_change;
  const summary = CONNECTED_HISTORY_COVERAGE_STAGES.map((name) => {
    const value = post.citywide.stages[name];
    return `<span class="pill" data-coverage-total="${esc(name)}">${esc(name)} ${value.unique_subjects} unique / ${value.local_scope_subjects} local</span>`;
  }).join("");
  const headers = CONNECTED_HISTORY_COVERAGE_STAGES.map((name) => `<th>${esc(name)}</th>`).join("");
  return `<section class="history-coverage-view" id="historyCoverageView" hidden aria-labelledby="historyCoverageHeading">
<h2 id="historyCoverageHeading">Connected-history coverage</h2>
<p class="queue-lede">All ${post.board_count} community boards are enumerated. These are source and product coverage measurements, not measures of civic activity.</p>
<div class="meta">${summary}</div>
<p><strong>Held-out precision:</strong> ${esc(score.precision.status)} (${score.precision.numerator}/${score.precision.denominator}). <strong>Recall:</strong> ${esc(score.recall.status)} (${score.recall.numerator}/${score.recall.denominator}).</p>
<p><small>${esc(coverage.interpretation.missingness)} ${esc(coverage.interpretation.insufficient_evidence)}</small></p>
<div class="history-coverage-table"><table><thead><tr><th>Board</th>${headers}<th>Held-out sample</th></tr></thead><tbody>${rows}</tbody></table></div>
</section>`;
}
