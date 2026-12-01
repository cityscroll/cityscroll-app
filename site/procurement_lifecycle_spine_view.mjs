/**
 * Markup for the five-stage procurement lifecycle spine.
 *
 * The spine is a horizontal tab list: each stage is a tab, and the panel under
 * it names the exact source records, match key and any figures two sources
 * state differently. A stage with no retained record is shown, never hidden,
 * and says so. Without scripting every panel stays readable (see the boot).
 */

import { officialSourceLink } from "./affordance_grammar.mjs";
import {
  LIFECYCLE_STAGE_IDS,
  LIFECYCLE_STAGE_LABELS,
  defaultLifecycleStage,
  formatLifecycleAmount,
  formatLifecycleCompactAmount,
  formatLifecyclePercent,
  isLifecycleStageList,
  lifecycleSystemLabel,
} from "./procurement_lifecycle_spine.mjs";

export const LIFECYCLE_SPINE_ATTRIBUTE = "data-lifecycle-spine";
export const LIFECYCLE_SPINE_READY_ATTRIBUTE = "data-lifecycle-spine-ready";
export const LIFECYCLE_SPINE_HEADING = "Procurement lifecycle";

const STATUS_LABELS = Object.freeze({
  observed: "Observed",
  not_observed: "Not observed",
  discrepancy: "Sources differ",
});

function esc(value) {
  return String(value ?? "").replace(/[<>&"']/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

function dayLabel(value) {
  return /^\d{4}-\d{2}-\d{2}/.test(String(value ?? "")) ? String(value).slice(0, 10) : null;
}

export function lifecycleSpineAssetTags(assetPrefix = "/") {
  const prefix = assetPrefix.endsWith("/") ? assetPrefix : `${assetPrefix}/`;
  return [
    `<link rel="stylesheet" href="${esc(`${prefix}procurement_lifecycle_spine.css`)}" data-route-style="procurement_lifecycle_spine.css">`,
    `<script type="module" src="${esc(`${prefix}procurement_lifecycle_spine_boot.mjs`)}"></script>`,
  ].join("");
}

/** Evidence link per observation ref, read from the object's own process events. */
function evidenceByRef(events) {
  const byRef = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    const ref = event?.source_observation_ref;
    const href = event?.metadata?.evidence_href;
    // Only a same-site path or an https address is ever linked.
    if (!ref || !href || byRef.has(ref) || !/^(\/(?!\/)|https:\/\/)/.test(String(href))) continue;
    byRef.set(ref, {
      href: String(href),
      label: event.metadata.evidence_label || lifecycleSystemLabel(event.source_system),
    });
  }
  return byRef;
}

function systemOfRef(ref) {
  return String(ref || "").split(":", 1)[0] || null;
}

function sourceRecordItem(ref, evidence) {
  const system = lifecycleSystemLabel(systemOfRef(ref));
  const link = evidence.get(ref);
  if (!link) return `<li data-lifecycle-source-ref="${esc(ref)}">${esc(system)} <code>${esc(ref)}</code></li>`;
  const anchor = link.href.startsWith("/")
    ? `<a href="${esc(link.href)}">${esc(link.label)}</a>`
    : officialSourceLink({ href: link.href, label: link.label, escape: esc });
  return `<li data-lifecycle-source-ref="${esc(ref)}">${anchor} <code>${esc(ref)}</code></li>`;
}

function provenanceLine(entry) {
  if (!entry) return "";
  const bits = [
    entry.source_system ? lifecycleSystemLabel(entry.source_system) : null,
    entry.source_field ? `field ${entry.source_field}` : null,
    entry.observed_at ? `observed ${String(entry.observed_at).slice(0, 10)}` : null,
  ].filter(Boolean);
  return bits.length ? ` <span class="lifecycle-provenance">(${esc(bits.join(" · "))})</span>` : "";
}

function comparisonTable(stage, panelId) {
  return (stage.comparisons || []).map((item) => {
    const rows = item.values.map((value) => `<tr>
      <th scope="row">${esc(lifecycleSystemLabel(value.source_system))}</th>
      <td data-lifecycle-compare-value="${esc(String(value.value))}">${esc(formatLifecycleAmount(value.value))}</td>
      <td><code>${esc(value.source_id)}</code></td>
    </tr>`).join("");
    return `<table class="lifecycle-compare" data-lifecycle-compare="${esc(item.measure)}" aria-labelledby="${esc(panelId)}-compare-${esc(item.measure)}">
      <caption id="${esc(panelId)}-compare-${esc(item.measure)}">${esc(item.label)} as each source states it</caption>
      <thead><tr><th scope="col">Source</th><th scope="col">Figure</th><th scope="col">Record</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
  }).join("");
}

function deltaDetail(valueDelta) {
  if (!valueDelta) return "";
  const percent = formatLifecyclePercent(valueDelta.change_percent);
  return `<div class="lifecycle-delta-detail" data-lifecycle-delta-detail="1">
    <dl class="lifecycle-detail">
      <div><dt>Original amount</dt><dd data-lifecycle-original="${esc(String(valueDelta.original_amount))}">${esc(formatLifecycleAmount(valueDelta.original_amount))}${provenanceLine(valueDelta.original)}</dd></div>
      <div><dt>Current amount</dt><dd data-lifecycle-current="${esc(String(valueDelta.current_amount))}">${esc(formatLifecycleAmount(valueDelta.current_amount))}${provenanceLine(valueDelta.current)}</dd></div>
      <div><dt>Change</dt><dd>${esc(`${valueDelta.change_amount > 0 ? "+" : "−"}${formatLifecycleAmount(Math.abs(valueDelta.change_amount))}`)}${percent ? ` (${esc(percent)})` : ""}</dd></div>
    </dl>
  </div>`;
}

function panelBody(stage, { panelId, evidence, valueDelta }) {
  if (stage.status === "not_observed") {
    return `<p class="lifecycle-not-observed">Not observed. CityScroll has no retained official record that places this contract at this stage. This does not show whether the stage took place.</p>`;
  }
  const rows = [
    stage.date ? `<div><dt>Date</dt><dd data-lifecycle-date="${esc(stage.date)}">${esc(dayLabel(stage.date))}</dd></div>` : "",
    stage.amount != null ? `<div><dt>Amount</dt><dd data-lifecycle-amount="${esc(String(stage.amount))}">${esc(formatLifecycleAmount(stage.amount))}</dd></div>` : "",
    stage.match_key ? `<div><dt>Match key</dt><dd><code data-lifecycle-match-key="1">${esc(stage.match_key)}</code></dd></div>` : "",
    stage.observed_at ? `<div><dt>Retained as of</dt><dd data-lifecycle-observed-at="${esc(stage.observed_at)}">${esc(String(stage.observed_at).slice(0, 10))}</dd></div>` : "",
  ].filter(Boolean).join("");
  const sources = (stage.source_ids || []).length
    ? `<h4>Source records</h4><ul class="lifecycle-sources">${stage.source_ids.map((ref) => sourceRecordItem(ref, evidence)).join("")}</ul>`
    : "";
  const delta = stage.stage === "registered_contract" ? deltaDetail(valueDelta) : "";
  return `<p class="lifecycle-summary">${esc(stage.summary)}</p>
    ${rows ? `<dl class="lifecycle-detail">${rows}</dl>` : ""}
    ${comparisonTable(stage, panelId)}
    ${delta}
    ${sources}`;
}

function nodeMeta(stage, valueDelta) {
  const bits = [];
  if (stage.status !== "not_observed" && stage.amount != null) {
    bits.push(`<span class="lifecycle-node-amount">${esc(formatLifecycleCompactAmount(stage.amount))}</span>`);
  }
  if (stage.status !== "not_observed" && stage.date) {
    bits.push(`<span class="lifecycle-node-date">${esc(dayLabel(stage.date))}</span>`);
  }
  if (stage.stage === "registered_contract" && valueDelta) {
    const percent = formatLifecyclePercent(valueDelta.change_percent);
    if (percent) bits.push(`<span class="lifecycle-badge lifecycle-badge-delta" data-lifecycle-node-delta="${esc(valueDelta.direction)}">${esc(percent)}</span>`);
  }
  return bits.join("");
}

/** The amber header badge: change from the original to the current registered amount. */
export function renderLifecycleValueDeltaBadge(valueDelta) {
  if (!valueDelta) return "";
  const percent = formatLifecyclePercent(valueDelta.change_percent);
  const original = formatLifecycleCompactAmount(valueDelta.original_amount);
  const current = formatLifecycleCompactAmount(valueDelta.current_amount);
  return `<p class="lifecycle-delta" data-lifecycle-value-delta="${esc(valueDelta.direction)}">
    <span class="lifecycle-badge lifecycle-badge-delta">${esc(percent ? `Value ${percent}` : "Value changed")}</span>
    <span class="lifecycle-delta-text">Original ${esc(original)} → current ${esc(current)} (registered contract)</span>
  </p>`;
}

/**
 * Render the spine. Returns "" when the stored stages are not a well-formed
 * five-stage list, so a reader of an older model sees nothing rather than a
 * partial spine.
 */
export function renderProcurementLifecycleSpineHtml({
  stages,
  valueDelta = null,
  events = [],
  entities = [],
  idPrefix = "lifecycle",
  heading = LIFECYCLE_SPINE_HEADING,
} = {}) {
  if (!isLifecycleStageList(stages)) return "";
  const evidence = evidenceByRef(events);
  const selected = defaultLifecycleStage(stages);
  const prefix = esc(idPrefix);
  const chips = (Array.isArray(entities) ? entities : []).filter((entity) => entity?.html)
    .map((entity) => `<span class="lifecycle-entity" data-lifecycle-entity="${esc(entity.type.toLowerCase())}"><span class="lifecycle-entity-type">${esc(entity.type)}</span> ${entity.html}</span>`)
    .join("");
  const tabs = stages.map((stage, index) => {
    const id = `${prefix}-tab-${stage.stage}`;
    const panelId = `${prefix}-panel-${stage.stage}`;
    const isSelected = stage.stage === selected;
    return `<button type="button" role="tab" class="lifecycle-node" id="${id}" aria-selected="${isSelected ? "true" : "false"}" aria-controls="${panelId}" data-lifecycle-stage="${stage.stage}" data-lifecycle-status="${stage.status}">
      <span class="lifecycle-node-index" aria-hidden="true">${index + 1}</span>
      <span class="lifecycle-node-label">${esc(LIFECYCLE_STAGE_LABELS[stage.stage])}</span>
      <span class="lifecycle-node-status">${esc(STATUS_LABELS[stage.status])}</span>
      ${nodeMeta(stage, valueDelta)}
    </button>`;
  }).join("");
  const panels = stages.map((stage) => {
    const id = `${prefix}-tab-${stage.stage}`;
    const panelId = `${prefix}-panel-${stage.stage}`;
    const isSelected = stage.stage === selected;
    return `<div role="tabpanel" class="lifecycle-panel" id="${panelId}" aria-labelledby="${id}" tabindex="0" data-lifecycle-panel="${stage.stage}" data-lifecycle-status="${stage.status}"${isSelected ? "" : " hidden"}>
      <h3 class="lifecycle-panel-title">${esc(LIFECYCLE_STAGE_LABELS[stage.stage])} <span class="lifecycle-panel-status">${esc(STATUS_LABELS[stage.status])}</span></h3>
      ${panelBody(stage, { panelId, evidence, valueDelta })}
    </div>`;
  }).join("");
  return `<section class="lifecycle-spine" ${LIFECYCLE_SPINE_ATTRIBUTE}="1" aria-labelledby="${prefix}-heading">
  <h2 id="${prefix}-heading" class="lifecycle-spine-heading">${esc(heading)}</h2>
  ${chips ? `<p class="lifecycle-entities">${chips}</p>` : ""}
  ${renderLifecycleValueDeltaBadge(valueDelta)}
  <div class="lifecycle-track" role="tablist" aria-label="${esc(`${heading} stages`)}" aria-orientation="horizontal">${tabs}</div>
  ${panels}
  <noscript><style>.lifecycle-spine .lifecycle-panel[hidden]{display:block}</style></noscript>
</section>`;
}

export { LIFECYCLE_STAGE_IDS };
