// Read-only public sections for /leads/ rendered strictly from published
// read-model JSON:
//   1. Checked & Clean (data/leads/checked-and-clean.json, schema cityscroll.checked_and_clean.v1)
//   2. Official Data & Arithmetic Audits (data/leads/official-claim-audits.json, schema cityscroll.official_claim_audits.v1)
//
// No analytical computation runs here: every figure, denominator, source link,
// and limit sentence is printed verbatim from the published read-model files.

import { officialSourceLink } from "./affordance_grammar.mjs";

export const CHECKED_AND_CLEAN_SCHEMA = "cityscroll.checked_and_clean.v1";
export const CHECKED_AND_CLEAN_PATH = "/data/leads/checked-and-clean.json";
export const OFFICIAL_CLAIM_AUDITS_SCHEMA = "cityscroll.official_claim_audits.v1";
export const OFFICIAL_CLAIM_AUDITS_PATH = "/data/leads/official-claim-audits.json";

const FORMAT_NUMBER = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 21 });

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}[char]));

function formatFigure(value) {
  if (typeof value === "number" && Number.isFinite(value)) return FORMAT_NUMBER.format(value);
  return String(value ?? "");
}

function limitText(entry) {
  if (typeof entry === "string") return entry.trim();
  if (entry && typeof entry === "object" && typeof entry.text === "string") return entry.text.trim();
  return "";
}

function isSafeHttpsUrl(value) {
  if (typeof value !== "string") return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function denominatorsHtml(denominators) {
  if (!Array.isArray(denominators) || !denominators.length) return "";
  const items = denominators
    .filter((item) => item && item.value !== undefined && item.label)
    .map((item) => `<li><b>${esc(formatFigure(item.value))}</b> ${esc(item.label)}${item.unit ? ` <span class="leads-audit-unit">(${esc(String(item.unit).replaceAll("_", " "))})</span>` : ""}</li>`)
    .join("\n");
  if (!items) return "";
  return `<div class="leads-audit-block"><p class="leads-audit-label">Denominators checked</p><ul class="leads-audit-denoms" data-audit-denominators>\n${items}\n</ul></div>`;
}

function sourcesHtml(entry) {
  const collected = [];
  const seen = new Set();
  const pushSource = (url, label) => {
    if (!isSafeHttpsUrl(url) || seen.has(url)) return;
    seen.add(url);
    collected.push({ url, label: String(label || url) });
  };
  if (entry?.publication?.url) {
    pushSource(entry.publication.url, entry.publication.name || entry.publication.publisher || entry.publication.url);
  }
  if (Array.isArray(entry?.sources)) {
    for (const src of entry.sources) {
      pushSource(src?.url || src?.href, src?.label || src?.source || src?.name || src?.publisher);
    }
  }
  if (!collected.length) return "";
  const links = collected
    .map((src) => `<li>${officialSourceLink({ href: src.url, label: src.label, escape: esc, newTabLabel: "(opens in new tab)" })}</li>`)
    .join("\n");
  return `<div class="leads-audit-block"><p class="leads-audit-label">Primary sources</p><ul class="leads-audit-sources" data-audit-sources>\n${links}\n</ul></div>`;
}

function limitsHtml(entries) {
  const lines = (Array.isArray(entries) ? entries : []).map(limitText).filter(Boolean);
  if (!lines.length) return "";
  return `<div class="leads-audit-block"><p class="leads-audit-label">What this does not establish</p><ul class="leads-audit-limits" data-audit-limits>\n${lines.map((line) => `<li>${esc(line)}</li>`).join("\n")}\n</ul></div>`;
}

export const LEADS_AUDIT_SECTIONS_STYLE = `
.leads-audit-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;list-style:none;margin:18px 0 0;padding:0}
.leads-audit-card{background:var(--card);border:1px solid var(--rule);border-radius:12px;padding:18px 20px;display:flex;flex-direction:column;gap:10px}
.leads-audit-card h3{font-size:1.12rem;line-height:1.25}
.leads-audit-top{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.leads-audit-badge{font:600 .72rem/1.4 var(--ui);letter-spacing:.04em;border-radius:5px;padding:2px 8px;background:var(--cs-action-tint);color:var(--color-brand);border:1px solid var(--cs-action-tint-border)}
.leads-audit-rate{font:600 .82rem/1.3 var(--ui);color:var(--ink)}
.leads-audit-pub{font-size:.86rem;color:var(--muted)}
.leads-audit-finding{font-size:.92rem;color:var(--ink-soft)}
.leads-audit-block{margin-top:4px;padding-top:8px;border-top:1px solid var(--rule)}
.leads-audit-label{font:700 .72rem/1.3 var(--ui);letter-spacing:.06em;text-transform:uppercase;color:var(--muted);margin-bottom:4px!important}
.leads-audit-denoms,.leads-audit-limits,.leads-audit-sources{margin:4px 0 0;padding-left:18px;font-size:.86rem;line-height:1.45;color:var(--ink-soft)}
.leads-audit-denoms b{color:var(--ink);font-weight:600}
.leads-audit-unit{color:var(--muted)}
.leads-audit-scope-limits{margin-top:14px!important;font-size:.86rem;color:var(--muted);max-width:56em}
@media(max-width:900px){
.leads-audit-grid{grid-template-columns:1fr}
}
`;

export function isValidCheckedAndClean(document) {
  return Boolean(
    document
    && typeof document === "object"
    && !Array.isArray(document)
    && document.schema === CHECKED_AND_CLEAN_SCHEMA
    && Array.isArray(document.results)
  );
}

export function isValidOfficialClaimAudits(document) {
  return Boolean(
    document
    && typeof document === "object"
    && !Array.isArray(document)
    && document.schema === OFFICIAL_CLAIM_AUDITS_SCHEMA
    && Array.isArray(document.audits)
  );
}

function renderCheckedCard(entry) {
  const kindBadge = entry.kind === "null_result" ? "Null result" : "Closed negative";
  const figureLine = entry.result
    ? `<span class="leads-audit-rate" data-checked-value="${esc(entry.result.value)}">${esc(formatFigure(entry.result.value))} ${esc(entry.result.label || "")}${entry.rate ? ` (${esc(entry.rate)})` : ""}</span>`
    : "";
  return `<li class="leads-audit-card" data-checked-clean-id="${esc(entry.id)}">
<p class="leads-audit-top"><span class="leads-audit-badge">${esc(kindBadge)}</span>${figureLine ? ` ${figureLine}` : ""}</p>
<h3>${esc(entry.title)}</h3>
${entry.finding ? `<p class="leads-audit-finding">${esc(entry.finding)}</p>` : ""}
${denominatorsHtml(entry.denominators)}
${sourcesHtml(entry)}
${limitsHtml(entry.does_not_establish)}
</li>`;
}

/** Render the 'Checked & Clean' section from a published checked-and-clean read model. */
export function renderCheckedAndCleanSection(document) {
  if (!isValidCheckedAndClean(document)) return "";
  const items = [
    ...document.results,
    ...(Array.isArray(document.structural_checks) ? document.structural_checks : []),
  ].filter((entry) => entry && entry.id && entry.title);
  if (!items.length) return "";
  const scopeLimits = (Array.isArray(document.does_not_establish) ? document.does_not_establish : [])
    .map(limitText)
    .filter(Boolean);
  return `<section class="leads-section" id="checked-and-clean" aria-labelledby="checked-and-clean-title" data-leads-checked-and-clean>
<h2 id="checked-and-clean-title">Checked &amp; Clean</h2>
<p class="leads-sub">Full-population screens that ran over published records and came back clean. A clean screen states what was checked and its limits; it never proves an issue cannot exist outside the files read.</p>
<ul class="leads-audit-grid">
${items.map(renderCheckedCard).join("\n")}
</ul>
${scopeLimits.length ? `<p class="leads-audit-scope-limits">${esc(scopeLimits[0])}</p>` : ""}
</section>`;
}

function renderOfficialAuditCard(entry) {
  const pubText = entry.publication
    ? [entry.publication.publisher, entry.publication.name, entry.publication.form].filter(Boolean).join(" · ")
    : "";
  const figureLine = entry.result
    ? `<span class="leads-audit-rate" data-official-audit-value="${esc(entry.result.value)}">${esc(formatFigure(entry.result.value))} ${esc(entry.result.label || "")}${entry.rate ? ` (${esc(entry.rate)})` : ""}</span>`
    : "";
  return `<li class="leads-audit-card" data-official-audit-id="${esc(entry.id)}">
<p class="leads-audit-top"><span class="leads-audit-badge">Official publication audit</span>${figureLine ? ` ${figureLine}` : ""}</p>
<h3>${esc(entry.title)}</h3>
${pubText ? `<p class="leads-audit-pub">${esc(pubText)}</p>` : ""}
${entry.check ? `<p class="leads-audit-finding"><strong>Check:</strong> ${esc(entry.check)}</p>` : ""}
${entry.finding ? `<p class="leads-audit-finding">${esc(entry.finding)}</p>` : ""}
${denominatorsHtml(entry.denominators)}
${sourcesHtml(entry)}
${limitsHtml(entry.does_not_establish)}
</li>`;
}

/** Render the 'Official Data & Arithmetic Audits' section from a published audits read model. */
export function renderOfficialClaimAuditsSection(document) {
  if (!isValidOfficialClaimAudits(document)) return "";
  const items = document.audits.filter((entry) => entry && entry.id && entry.title);
  if (!items.length) return "";
  const scopeLimits = (Array.isArray(document.does_not_establish) ? document.does_not_establish : [])
    .map(limitText)
    .filter(Boolean);
  return `<section class="leads-section" id="official-claim-audits" aria-labelledby="official-claim-audits-title" data-leads-official-audits>
<h2 id="official-claim-audits-title">Official Data &amp; Arithmetic Audits</h2>
<p class="leads-sub">Internal consistency and arithmetic checks across official City tables and registries, reported in each publication&#39;s own units alongside primary-source links and explicit limits.</p>
<ul class="leads-audit-grid">
${items.map(renderOfficialAuditCard).join("\n")}
</ul>
${scopeLimits.length ? `<p class="leads-audit-scope-limits">${esc(scopeLimits[0])}</p>` : ""}
</section>`;
}
