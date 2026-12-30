// Closed "Continue with an assistant" prompt generator for lead and case pages.
//
// Builds two copyable prompts strictly from the published lead/case data:
//   1. "Go deeper" — MCP connector address, starting tool calls, what-would-
//      settle-it questions, and four fixed rules.
//   2. "Test the opposite story" — takes each ordinary explanation in turn and
//      asks what record would confirm it and to look for it with the tools
//      before concluding anything.
//
// Throws when required explanations are missing so a lead or case with no
// explanation can never emit an empty prompt.

export const ASSISTANT_MCP_URL = "https://api.cityscroll.org/mcp";
export const ASSISTANT_GUIDE_HREF = "/use-with-ai/";

export const ASSISTANT_PROMPT_RULES = Object.freeze([
  "Quote every count with its 'out of' whole.",
  "Keep the labels accepted, candidate, contradicted and shared name exactly.",
  "Say what the lead does not show.",
  "Cite the dated address for every figure.",
]);

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));

function clean(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function cleanList(items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (const item of items) {
    const text = clean(item);
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

function crossingParam(recordKinds) {
  if (!Array.isArray(recordKinds) || recordKinds.length !== 2) return "";
  return `${clean(recordKinds[0])},${clean(recordKinds[1])}`;
}

function formatBullets(lines) {
  return lines.map((line) => `- ${line}`).join("\n");
}

/** Build the two assistant prompts for one lead from its published lead record. */
export function buildLeadAssistantPrompts({ lead, datedUrl }) {
  const slug = clean(lead?.slug);
  const title = clean(lead?.title);
  const url = clean(datedUrl);
  const settle = cleanList(lead?.would_settle_it);
  const explanations = cleanList(lead?.ordinary_explanations);
  const crossing = crossingParam(lead?.record_kinds);

  if (!slug || !title || !url) {
    throw new Error("Lead assistant prompts require slug, title, and datedUrl");
  }
  if (!settle.length) {
    throw new Error(`Lead ${slug} has no 'what would settle it' entries; refusing to emit an empty Go deeper prompt`);
  }
  if (!explanations.length) {
    throw new Error(`Lead ${slug} has no ordinary explanations; refusing to emit an empty opposite-story prompt`);
  }

  const startTools = crossing
    ? `Start by calling get_lead with slug "${slug}", then list_leads with cross "${crossing}".`
    : `Start by calling get_lead with slug "${slug}", then list_leads for the same crossing.`;

  const goDeeper = [
    `Use the CityScroll connector at ${ASSISTANT_MCP_URL}.`,
    startTools,
    `Lead: ${title}`,
    `Dated address: ${url}`,
    "",
    "Questions to pursue:",
    formatBullets(settle),
    "",
    "Rules:",
    formatBullets(ASSISTANT_PROMPT_RULES),
  ].join("\n");

  const oppositeStory = [
    `Use the CityScroll connector at ${ASSISTANT_MCP_URL}.`,
    startTools,
    `Lead: ${title}`,
    `Dated address: ${url}`,
    "",
    "Test the opposite story. Take each ordinary explanation below in turn, say what record would confirm it, and look for that record with the CityScroll tools before concluding anything:",
    formatBullets(explanations),
    "",
    "Rules:",
    formatBullets(ASSISTANT_PROMPT_RULES),
  ].join("\n");

  return { go_deeper: goDeeper, opposite_story: oppositeStory };
}

/** Build the two assistant prompts for one case from its published case record. */
export function buildCaseAssistantPrompts({ item, lead = null, datedUrl }) {
  const id = clean(item?.id);
  const leadSlug = clean(item?.lead || lead?.slug);
  const url = clean(datedUrl);
  const settle = cleanList([item?.would_settle_it, ...(Array.isArray(lead?.would_settle_it) ? lead.would_settle_it : [])]);
  const explanations = cleanList([item?.ordinary_explanation, ...(Array.isArray(lead?.ordinary_explanations) ? lead.ordinary_explanations : [])]);
  const crossing = crossingParam(lead?.record_kinds);

  if (!id || !leadSlug || !url) {
    throw new Error("Case assistant prompts require id, lead slug, and datedUrl");
  }
  if (!settle.length) {
    throw new Error(`Case ${id} has no 'what would settle it' text; refusing to emit an empty Go deeper prompt`);
  }
  if (!explanations.length) {
    throw new Error(`Case ${id} has no ordinary explanation; refusing to emit an empty opposite-story prompt`);
  }

  const startTools = crossing
    ? `Start by calling get_case with id "${id}", then get_lead with slug "${leadSlug}", then list_leads with cross "${crossing}".`
    : `Start by calling get_case with id "${id}", then get_lead with slug "${leadSlug}", then list_leads for the same crossing.`;

  const goDeeper = [
    `Use the CityScroll connector at ${ASSISTANT_MCP_URL}.`,
    startTools,
    `Case: ${id} (lead: ${leadSlug})`,
    `Dated address: ${url}`,
    "",
    "Questions to pursue:",
    formatBullets(settle),
    "",
    "Rules:",
    formatBullets(ASSISTANT_PROMPT_RULES),
  ].join("\n");

  const oppositeStory = [
    `Use the CityScroll connector at ${ASSISTANT_MCP_URL}.`,
    startTools,
    `Case: ${id} (lead: ${leadSlug})`,
    `Dated address: ${url}`,
    "",
    "Test the opposite story. Take each ordinary explanation below in turn, say what record would confirm it, and look for that record with the CityScroll tools before concluding anything:",
    formatBullets(explanations),
    "",
    "Rules:",
    formatBullets(ASSISTANT_PROMPT_RULES),
  ].join("\n");

  return { go_deeper: goDeeper, opposite_story: oppositeStory };
}

/** Render the closed <details> section "Continue with an assistant". */
export function renderAssistantPromptsSection({ prompts, id = "continue-with-assistant" }) {
  if (!prompts?.go_deeper || !prompts?.opposite_story) return "";
  return `<details class="assistant-prompts" id="${esc(id)}" data-assistant-prompts="1">
<summary class="assistant-prompts-summary">Continue with an assistant</summary>
<div class="assistant-prompts-body">
<p class="assistant-prompts-guide">Add the CityScroll connector at <code>${ASSISTANT_MCP_URL}</code> — <a href="${ASSISTANT_GUIDE_HREF}">how to connect an assistant</a>.</p>
<div class="assistant-prompt-grid">
<div class="assistant-prompt-card">
<h3>Go deeper</h3>
<pre class="assistant-prompt-text" data-assistant-prompt="go-deeper">${esc(prompts.go_deeper)}</pre>
<button type="button" class="act cite-reproduce-control" data-cite-control="assistant-prompt" data-prompt-kind="go-deeper" data-copy-text="${esc(prompts.go_deeper)}" data-cite-copied="Go deeper prompt copied">Copy Go deeper prompt</button>
</div>
<div class="assistant-prompt-card">
<h3>Test the opposite story</h3>
<pre class="assistant-prompt-text" data-assistant-prompt="opposite-story">${esc(prompts.opposite_story)}</pre>
<button type="button" class="act cite-reproduce-control" data-cite-control="assistant-prompt" data-prompt-kind="opposite-story" data-copy-text="${esc(prompts.opposite_story)}" data-cite-copied="Opposite story prompt copied">Copy opposite story prompt</button>
</div>
</div>
<p class="cite-reproduce-status" role="status" aria-live="polite" data-cite-status="1"></p>
</div>
</details>`;
}
