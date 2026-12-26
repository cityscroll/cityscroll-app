/**
 * Markup for the five-stage procurement lifecycle spine.
 *
 * The spine is a horizontal tab list: each stage is a tab, and the panel under
 * it names the exact source records, match key and any figures two sources
 * state differently. A stage with no retained record is shown, never hidden,
 * and says so. Without scripting every panel stays readable (see the boot).
 */

import { constellationLink, officialSourceLink } from "./affordance_grammar.mjs";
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
import { humanDateText } from "./human_date.mjs";

export const LIFECYCLE_SPINE_ATTRIBUTE = "data-lifecycle-spine";
export const LIFECYCLE_SPINE_READY_ATTRIBUTE = "data-lifecycle-spine-ready";
export const LIFECYCLE_SPINE_HEADING = "Procurement lifecycle";
export const LIFECYCLE_NOT_OBSERVED_COPY = "Not observed in retained official records.";
export const LIFECYCLE_PROVENANCE_HEADING = "Provenance & match keys";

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
  const day = String(value ?? "").match(/^\d{4}-\d{2}-\d{2}/)?.[0];
  return day ? humanDateText(day) : null;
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

function sourceRecordLink(ref, evidence) {
  const system = lifecycleSystemLabel(systemOfRef(ref));
  const link = evidence.get(ref);
  if (!link) return esc(system);
  // A path on this site is navigation (same tab, arrow); only a publisher
  // address is a hand-off (new tab, outbound glyph).
  return link.href.startsWith("/")
    ? constellationLink({ href: link.href, label: link.label, signify: true, escape: esc })
    : officialSourceLink({ href: link.href, label: link.label, escape: esc });
}

function sourceRecordItem(ref, evidence) {
  return `<li data-lifecycle-source-ref="${esc(ref)}">${sourceRecordLink(ref, evidence)}</li>`;
}

function provenanceText(entry) {
  if (!entry) return "";
  return [
    entry.source_system ? lifecycleSystemLabel(entry.source_system) : null,
    entry.source_field ? `field ${entry.source_field}` : null,
    entry.observed_at ? `observed ${humanDateText(String(entry.observed_at).slice(0, 10))}` : null,
  ].filter(Boolean).join(" · ");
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
      <div><dt>Original amount</dt><dd data-lifecycle-original="${esc(String(valueDelta.original_amount))}">${esc(formatLifecycleAmount(valueDelta.original_amount))}</dd></div>
      <div><dt>Current amount</dt><dd data-lifecycle-current="${esc(String(valueDelta.current_amount))}">${esc(formatLifecycleAmount(valueDelta.current_amount))}</dd></div>
      <div><dt>Change</dt><dd>${esc(`${valueDelta.change_amount > 0 ? "+" : "−"}${formatLifecycleAmount(Math.abs(valueDelta.change_amount))}`)}${percent ? ` (${esc(percent)})` : ""}</dd></div>
    </dl>
  </div>`;
}

function panelBody(stage, { panelId, evidence, valueDelta, notApplicable }) {
  if (stage.status === "not_observed") {
    return notApplicable
      ? `<p class="lifecycle-not-observed" data-lifecycle-not-applicable="1">${esc(notApplicable)}</p>`
      : `<p class="lifecycle-not-observed">${esc(LIFECYCLE_NOT_OBSERVED_COPY)}</p>`;
  }
  const delta = stage.stage === "registered_contract" ? deltaDetail(valueDelta) : "";
  const rows = [
    stage.date ? `<div><dt>Date</dt><dd data-lifecycle-date="${esc(stage.date)}">${esc(dayLabel(stage.date))}</dd></div>` : "",
    // The delta block already states the original and current amounts once.
    stage.amount != null && !delta ? `<div><dt>Amount</dt><dd data-lifecycle-amount="${esc(String(stage.amount))}">${esc(formatLifecycleAmount(stage.amount))}</dd></div>` : "",
  ].filter(Boolean).join("");
  const sources = (stage.source_ids || []).length
    ? `<h4>Source records</h4><ul class="lifecycle-sources">${stage.source_ids.map((ref) => sourceRecordItem(ref, evidence)).join("")}</ul>`
    : "";
  return `<p class="lifecycle-summary">${esc(stage.summary)}</p>
    ${rows ? `<dl class="lifecycle-detail">${rows}</dl>` : ""}
    ${comparisonTable(stage, panelId)}
    ${delta}
    ${sources}`;
}

/** One quiet drawer for the identifiers a reader rarely needs: match keys, record ids, source fields. */
function provenanceDrawer(stages, valueDelta, idPrefix) {
  const rows = stages.filter((stage) => stage.status !== "not_observed").map((stage) => {
    const bits = [
      stage.match_key ? `<div><dt>Match key</dt><dd><code data-lifecycle-match-key="1">${esc(stage.match_key)}</code></dd></div>` : "",
      (stage.source_ids || []).length
        ? `<div><dt>Records</dt><dd>${stage.source_ids.map((ref) => `<code>${esc(ref)}</code>`).join(" ")}</dd></div>` : "",
      stage.observed_at ? `<div><dt>Retained as of</dt><dd data-lifecycle-observed-at="${esc(stage.observed_at)}">${esc(humanDateText(String(stage.observed_at).slice(0, 10)))}</dd></div>` : "",
      stage.stage === "registered_contract" && valueDelta?.original
        ? `<div><dt>Original amount from</dt><dd>${esc(provenanceText(valueDelta.original))}</dd></div>` : "",
      stage.stage === "registered_contract" && valueDelta?.current
        ? `<div><dt>Current amount from</dt><dd>${esc(provenanceText(valueDelta.current))}</dd></div>` : "",
    ].filter(Boolean).join("");
    return bits ? `<div class="lifecycle-provenance-stage" data-lifecycle-provenance-stage="${esc(stage.stage)}"><h4>${esc(LIFECYCLE_STAGE_LABELS[stage.stage])}</h4><dl class="lifecycle-detail">${bits}</dl></div>` : "";
  }).filter(Boolean).join("");
  return rows
    ? `<details class="lifecycle-provenance-drawer" id="${esc(idPrefix)}-provenance"><summary>${esc(LIFECYCLE_PROVENANCE_HEADING)}</summary>${rows}</details>`
    : "";
}

function nodeMeta(stage, valueDelta, { stripCarriesDelta = false } = {}) {
  const bits = [];
  if (stage.status !== "not_observed" && stage.amount != null) {
    bits.push(`<span class="lifecycle-node-amount">${esc(formatLifecycleCompactAmount(stage.amount))}</span>`);
  }
  if (stage.status !== "not_observed" && stage.date) {
    bits.push(`<span class="lifecycle-node-date">${esc(dayLabel(stage.date))}</span>`);
  }
  if (stage.stage === "registered_contract" && valueDelta && !stripCarriesDelta) {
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

/** The one-row executive signal strip: the facts a reader would otherwise dig for. */
export function renderLifecycleSignalStrip(signals, valueDelta = null) {
  const list = (Array.isArray(signals) ? signals : []).filter((signal) => signal?.id && signal?.label);
  if (!list.length) return "";
  const items = list.map((signal) => {
    const detail = signal.id === "value_change" && valueDelta
      ? `vs award · ${formatLifecycleCompactAmount(valueDelta.original_amount)} → ${formatLifecycleCompactAmount(valueDelta.current_amount)}`
      : signal.detail;
    return `<li class="lifecycle-signal" data-lifecycle-signal="${esc(signal.id)}"><span class="lifecycle-signal-label">${esc(signal.label)}</span>${detail ? ` <span class="lifecycle-signal-detail">${esc(detail)}</span>` : ""}</li>`;
  }).join("");
  return `<ul class="lifecycle-signals" data-lifecycle-signals="1" aria-label="Contract signals">${items}</ul>`;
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
  signals = null,
  idPrefix = "lifecycle",
  heading = LIFECYCLE_SPINE_HEADING,
} = {}) {
  if (!isLifecycleStageList(stages)) return "";
  const evidence = evidenceByRef(events);
  // `signals: null` is a caller that predates the strip and keeps its header badge.
  const hasStrip = Array.isArray(signals);
  const stripCarriesDelta = hasStrip && signals.some((signal) => signal?.id === "value_change");
  const soleSource = hasStrip && signals.some((signal) => signal?.id === "procurement_method" && signal.value === "sole_source");
  // A sole-source award has no competitive solicitation to observe.
  const notApplicableFor = (stage) => (soleSource && stage.stage === "solicitation" && stage.status === "not_observed"
    ? "Not applicable · Sole Source" : null);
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
      <span class="lifecycle-node-status">${esc(notApplicableFor(stage) ? "Not applicable" : STATUS_LABELS[stage.status])}</span>
      ${nodeMeta(stage, valueDelta, { stripCarriesDelta })}
    </button>`;
  }).join("");
  const panels = stages.map((stage) => {
    const id = `${prefix}-tab-${stage.stage}`;
    const panelId = `${prefix}-panel-${stage.stage}`;
    const isSelected = stage.stage === selected;
    return `<div role="tabpanel" class="lifecycle-panel" id="${panelId}" aria-labelledby="${id}" tabindex="0" data-lifecycle-panel="${stage.stage}" data-lifecycle-status="${stage.status}"${isSelected ? "" : " hidden"}>
      <h3 class="lifecycle-panel-title">${esc(LIFECYCLE_STAGE_LABELS[stage.stage])} <span class="lifecycle-panel-status">${esc(notApplicableFor(stage) ? "Not applicable" : STATUS_LABELS[stage.status])}</span></h3>
      ${panelBody(stage, { panelId, evidence, valueDelta, notApplicable: notApplicableFor(stage) })}
    </div>`;
  }).join("");
  return `<section class="lifecycle-spine" ${LIFECYCLE_SPINE_ATTRIBUTE}="1" aria-labelledby="${prefix}-heading">
  <h2 id="${prefix}-heading" class="lifecycle-spine-heading">${esc(heading)}</h2>
  ${chips ? `<p class="lifecycle-entities">${chips}</p>` : ""}
  ${hasStrip ? renderLifecycleSignalStrip(signals, valueDelta) : renderLifecycleValueDeltaBadge(valueDelta)}
  <div class="lifecycle-track" role="tablist" aria-label="${esc(`${heading} stages`)}" aria-orientation="horizontal">${tabs}</div>
  ${panels}
  ${provenanceDrawer(stages, valueDelta, idPrefix)}
  <noscript><style>.lifecycle-spine .lifecycle-panel[hidden]{display:block}</style></noscript>
</section>`;
}

export { LIFECYCLE_STAGE_IDS };
