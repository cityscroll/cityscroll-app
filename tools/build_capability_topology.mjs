#!/usr/bin/env node
import { RESEARCH_RESPONSE_MAX_BYTES, RESEARCH_IDENTIFIER_SAMPLE_DEFAULT, RESEARCH_IDENTIFIER_SAMPLE_MAXIMUM } from "../capabilities/research_response_limits.mjs";

import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CAPABILITY_REGISTRY,
  validateCapabilityRegistry,
} from "../capabilities/registry.mjs";
import {
  MCP_CONTRACT_GET_ADAPTER,
  MCP_CONTRACTS_ANALYSIS_ADAPTER,
  MCP_CONTRACTS_BROWSE_ADAPTER,
  MCP_ENTITY_DOSSIER_ADAPTER,
  MCP_ENTITY_RELATIONSHIPS_ADAPTER,
  MCP_FEDERATED_SEARCH_ADAPTER,
  MCP_NOTICE_GET_ADAPTER,
  MCP_NOTICE_SEARCH_ADAPTER,
  MCP_ORGANIZATIONS_BROWSE_ADAPTER,
  MCP_PEOPLE_GET_ADAPTER,
  MCP_MEETING_GET_ADAPTER,
  MCP_MEETINGS_BROWSE_ADAPTER,
  MCP_TOOL_BINDINGS,
  MCP_TOOLS,
} from "../capabilities/mcp_tool_declarations.mjs";
import { SEARCH_FEDERATED_ADAPTER, SEARCH_NOTICE_ADAPTER } from "../worker/src/search.mjs";
import { ENTITY_DOSSIER_HTTP_ADAPTER } from "../worker/src/entity_dossier.mjs";
import { ENTITY_RELATIONSHIPS_HTTP_ADAPTER } from "../worker/src/public_relationship_graph.mjs";
import { NOTICE_GET_HTTP_ADAPTER } from "../worker/src/notice.mjs";
import { CONTRACT_GET_HTTP_ADAPTER, CONTRACTS_ANALYSIS_HTTP_ADAPTER, CONTRACTS_BROWSE_HTTP_ADAPTER } from "../worker/src/contracts.mjs";
import { PEOPLE_GET_HTTP_ADAPTER, ORGANIZATIONS_BROWSE_HTTP_ADAPTER } from "../worker/src/people_organizations.mjs";
import { MEETING_GET_HTTP_ADAPTER, MEETINGS_BROWSE_HTTP_ADAPTER } from "../worker/src/hearings.mjs";
import {
  CAPABILITY_TASK_BINDINGS,
  PAGE_FAMILY_DISCOVERY,
} from "../site/capability_discovery_contract.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TOPOLOGY_PATH = join(ROOT, "architecture/generated/capability-topology.json");
const MCP_CATALOG_PATH = join(ROOT, "site/data/mcp_tool_catalog.json");
const API_CATALOG_PATH = join(ROOT, "site/data/api_capability_catalog.json");
const API_HTML_PATH = join(ROOT, "site/api.html");
const I18N_PATH = join(ROOT, "site/i18n.js");
const ARCHITECTURE_PATH = join(ROOT, "docs/architecture.md");
export const MCP_CATALOG_MARKER_START = "<!-- BEGIN GENERATED MCP TOOL CATALOG -->";
export const MCP_CATALOG_MARKER_END = "<!-- END GENERATED MCP TOOL CATALOG -->";
export const API_CATALOG_MARKER_START = "<!-- BEGIN GENERATED API CAPABILITY CATALOG -->";
export const API_CATALOG_MARKER_END = "<!-- END GENERATED API CAPABILITY CATALOG -->";

function serialize(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function bindingByName() {
  return new Map(MCP_TOOL_BINDINGS.map((binding) => [binding.name, binding]));
}

export function validateRuntimeTopology() {
  validateCapabilityRegistry(CAPABILITY_REGISTRY);
  const capabilityReferences = new Set(CAPABILITY_REGISTRY.map(({ reference }) => reference));
  const registeredAdapters = new Map(CAPABILITY_REGISTRY.flatMap((capability) => (
    capability.adapters.map((adapter) => [adapter.id, { capability, adapter }])
  )));
  const runtimeAdapters = [
    SEARCH_FEDERATED_ADAPTER,
    SEARCH_NOTICE_ADAPTER,
    MCP_NOTICE_SEARCH_ADAPTER,
    MCP_FEDERATED_SEARCH_ADAPTER,
    NOTICE_GET_HTTP_ADAPTER,
    MCP_NOTICE_GET_ADAPTER,
    ENTITY_DOSSIER_HTTP_ADAPTER,
    MCP_ENTITY_DOSSIER_ADAPTER,
    ENTITY_RELATIONSHIPS_HTTP_ADAPTER,
    MCP_ENTITY_RELATIONSHIPS_ADAPTER,
    CONTRACT_GET_HTTP_ADAPTER,
    CONTRACTS_BROWSE_HTTP_ADAPTER,
    CONTRACTS_ANALYSIS_HTTP_ADAPTER,
    MCP_CONTRACT_GET_ADAPTER,
    MCP_CONTRACTS_BROWSE_ADAPTER,
    MCP_CONTRACTS_ANALYSIS_ADAPTER,
    PEOPLE_GET_HTTP_ADAPTER,
    ORGANIZATIONS_BROWSE_HTTP_ADAPTER,
    MCP_PEOPLE_GET_ADAPTER,
    MCP_ORGANIZATIONS_BROWSE_ADAPTER,
    MEETING_GET_HTTP_ADAPTER,
    MCP_MEETING_GET_ADAPTER,
    MEETINGS_BROWSE_HTTP_ADAPTER,
    MCP_MEETINGS_BROWSE_ADAPTER,
  ];
  for (const runtimeAdapter of runtimeAdapters) {
    const registered = registeredAdapters.get(runtimeAdapter.id);
    if (!registered) throw new Error(`runtime adapter is not registered: ${runtimeAdapter.id}`);
    if (runtimeAdapter.capabilityReference !== registered.capability.reference) {
      throw new Error(`runtime adapter capability drift: ${runtimeAdapter.id}`);
    }
    if (runtimeAdapter.providerId !== registered.capability.provider.id) {
      throw new Error(`runtime adapter provider drift: ${runtimeAdapter.id}`);
    }
  }

  for (const capability of CAPABILITY_REGISTRY) {
    const adapters = capability.adapters;
    if (!adapters.some(({ kind }) => kind.startsWith("http"))
        || !adapters.some(({ kind }) => kind === "mcp-tool")) {
      throw new Error(`capability lacks authoritative HTTP and MCP adapters: ${capability.reference}`);
    }
    if (!Array.isArray(capability.examples) || capability.examples.length < 2) {
      throw new Error(`capability examples are required: ${capability.reference}`);
    }
    if (!capability.bounds || typeof capability.bounds !== "object") {
      throw new Error(`capability bounds are required: ${capability.reference}`);
    }
  }

  const toolNames = MCP_TOOLS.map(({ name }) => name);
  if (new Set(toolNames).size !== toolNames.length) throw new Error("MCP tool names must be unique");
  const bindings = bindingByName();
  if (bindings.size !== MCP_TOOL_BINDINGS.length) throw new Error("MCP tool bindings must be unique");
  if (toolNames.length !== bindings.size || toolNames.some((name) => !bindings.has(name))) {
    throw new Error("every MCP tool must have exactly one capability, contract, or scoped pilot binding");
  }
  for (const binding of MCP_TOOL_BINDINGS) {
    if (!["read", "mutation"].includes(binding.operationClass)) {
      throw new Error(`invalid MCP operation class: ${binding.name}`);
    }
    if (!binding.schemaReference) throw new Error(`MCP schema reference is required: ${binding.name}`);
    if (binding.capabilityReference) {
      if (!capabilityReferences.has(binding.capabilityReference)) {
        throw new Error(`MCP tool references an unknown capability: ${binding.name}`);
      }
      if (!binding.adapterId || !registeredAdapters.has(binding.adapterId)) {
        throw new Error(`MCP capability tool references an unknown adapter: ${binding.name}`);
      }
    } else if (!binding.contractReference && !binding.pilotException) {
      throw new Error(`MCP tool lacks a contract or scoped pilot exception: ${binding.name}`);
    }
    if (binding.pilotException && binding.operationClass === "read"
        && /^(?:search|get|retrieve)_/.test(binding.name)) {
      throw new Error(`equivalent read operation retains an inline pilot exception: ${binding.name}`);
    }
  }
  return true;
}

/** Capability examples use camelCase; MCP input_schema uses snake_case wire names. */
export function camelToSnakeCaseKey(key) {
  return String(key).replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

/**
 * Project a capability-layer example input onto the published MCP wire schema.
 * Keeps only keys that exist on the tool input_schema (including flattened
 * `filters` fields). Callers must send these wire names, not capability names.
 */
export function projectCapabilityExampleInputToMcpWire(input, inputSchema) {
  const properties = inputSchema?.properties && typeof inputSchema.properties === "object"
    ? inputSchema.properties
    : {};
  const out = {};
  const consider = (key, value) => {
    if (value === undefined) return;
    const wireKey = Object.hasOwn(properties, key) ? key : camelToSnakeCaseKey(key);
    if (Object.hasOwn(properties, wireKey)) out[wireKey] = value;
  };
  for (const [key, value] of Object.entries(input || {})) {
    if (key === "filters" && value && typeof value === "object" && !Array.isArray(value)) {
      for (const [filterKey, filterValue] of Object.entries(value)) {
        consider(filterKey, filterValue);
      }
      continue;
    }
    consider(key, value);
  }
  return out;
}

export function projectCapabilityExamplesToMcpWire(examples, inputSchema) {
  if (!Array.isArray(examples)) return null;
  return examples.map((example) => ({
    ...example,
    input: projectCapabilityExampleInputToMcpWire(example?.input, inputSchema),
  }));
}

export function buildMcpToolCatalog() {
  validateRuntimeTopology();
  const bindings = bindingByName();
  const capabilities = new Map(CAPABILITY_REGISTRY.map((capability) => [capability.reference, capability]));
  return {
    schema: "cityscroll.mcp_tool_catalog.v1",
    generated_from: "worker/src/mcp.mjs + capabilities/registry.mjs",
    endpoint: "POST https://api.cityscroll.org/mcp",
    registered_capability_references: CAPABILITY_REGISTRY.map(({ reference }) => reference),
    tools: MCP_TOOLS.map((tool) => {
      const binding = bindings.get(tool.name);
      const capabilityExamples = capabilities.get(binding.capabilityReference)?.examples || null;
      return {
        name: tool.name,
        operation_class: binding.operationClass,
        ...((binding.authorityClass === "public_read" || binding.name === "list_capability_gaps") ? { research_response: {
          maximum_bytes: RESEARCH_RESPONSE_MAX_BYTES,
          byte_basis: "UTF-8 JSON tool result, including content and structuredContent",
          identifier_default: RESEARCH_IDENTIFIER_SAMPLE_DEFAULT,
          identifier_maximum: RESEARCH_IDENTIFIER_SAMPLE_MAXIMUM,
          continuation: "Analysis: group.browse and filters.pagination. Other identifier arrays: counts and replay arguments in content, with identifier_offset/identifier_limit.",
          overflow: "An explicit tool error asks for a smaller page or narrower filters; civic facts are never silently removed.",
        } } : {}),
        authority_class: binding.authorityClass || null,
        description: tool.description,
        schema_reference: binding.schemaReference,
        capability_reference: binding.capabilityReference || null,
        input_schema: tool.inputSchema || null,
        output_schema: tool.outputSchema || null,
        bounds: capabilities.get(binding.capabilityReference)?.bounds || binding.bounds || null,
        examples: projectCapabilityExamplesToMcpWire(capabilityExamples, tool.inputSchema),
        annotations: tool.annotations || null,
        store_access: binding.storeAccess || null,
      };
    }),
  };
}

function operationTitle(capability) {
  return capability.id
    .split(".")
    .map((part) => part.replaceAll("_", " "))
    .join(" ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function capabilityDescription(capability, toolsByCapability) {
  const tool = toolsByCapability.get(capability.reference);
  return tool?.description || `${operationTitle(capability)} public capability.`;
}

export function buildApiCapabilityCatalog(registry = CAPABILITY_REGISTRY) {
  validateCapabilityRegistry(registry);
  const toolsByCapability = new Map(
    MCP_TOOL_BINDINGS
      .filter(({ capabilityReference }) => capabilityReference)
      .map((binding) => [binding.capabilityReference, MCP_TOOLS.find(({ name }) => name === binding.name)])
      .filter(([, tool]) => tool),
  );
  return {
    schema: "cityscroll.api_capability_catalog.v1",
    generated_from: "capabilities/registry.mjs + capabilities/mcp_tool_declarations.mjs",
    endpoint: "https://api.cityscroll.org",
    operations: registry.map((capability) => ({
      reference: capability.reference,
      id: capability.id,
      version: capability.version,
      title: operationTitle(capability),
      description: capabilityDescription(capability, toolsByCapability),
      owner: capability.owner,
      operation: capability.operation,
      authority: capability.authority,
      cost: capability.cost,
      input_schema: capability.input.schema,
      input_contract: capability.input,
      output_schema: capability.output.schema,
      output_contract: capability.output,
      bounds: capability.bounds,
      examples: capability.examples,
      provenance: capability.provenance,
      freshness: capability.freshness,
      provider: capability.provider,
      transports: capability.adapters,
    })),
  };
}

export function buildCapabilityTopology() {
  validateRuntimeTopology();
  const capabilities = new Map(CAPABILITY_REGISTRY.map((capability) => [capability.reference, capability]));
  return {
    schema: "cityscroll.capability_topology.v1",
    generated_from: "capabilities/registry.mjs",
    capabilities: CAPABILITY_REGISTRY.map((capability) => ({
      reference: capability.reference,
      id: capability.id,
      version: capability.version,
      owner: capability.owner,
      operation: capability.operation,
      authority: capability.authority,
      cost: capability.cost,
      input_schema: capability.input.schema,
      output_schema: capability.output.schema,
      bounds: capability.bounds,
      examples: capability.examples,
      availability: capability.output.availability,
      provenance: capability.provenance,
      freshness: capability.freshness,
      provider: capability.provider,
      adapters: capability.adapters,
    })),
    mcp: {
      route: "POST /mcp",
      catalog: relative(ROOT, MCP_CATALOG_PATH),
      tools: MCP_TOOL_BINDINGS.map((binding) => ({
        name: binding.name,
        operation_class: binding.operationClass,
        authority_class: binding.authorityClass || null,
        schema_reference: binding.schemaReference,
        capability_reference: binding.capabilityReference || null,
        adapter_id: binding.adapterId || null,
        contract_reference: binding.contractReference || null,
        pilot_exception: binding.pilotException || null,
        bounds: capabilities.get(binding.capabilityReference)?.bounds || binding.bounds || null,
        examples: capabilities.get(binding.capabilityReference)?.examples || null,
        annotations: binding.annotations || null,
        store_access: binding.storeAccess || null,
      })),
    },
    discovery: {
      contract: "cityscroll.public_entrance_contract.v1",
      capabilities: CAPABILITY_TASK_BINDINGS,
      page_families: PAGE_FAMILY_DISCOVERY,
    },
  };
}

// Human reference copy stays separate from the exact machine contract in the JSON catalog.
const MCP_READER_DESCRIPTIONS = Object.freeze({
  browse_contracts: "List contracts in bounded pages. Each row keeps its exact identity, even when records share a PIN. Follow an analysis group to page through every registration, including those with no individual detail record.",
  get_entity_relationships: "Explore the public links for one exact CityScroll entity. Agency leaders link to the same person's published leadership record when held. The result states if a separate dossier exists, gives the source date and confidence, and explains the source's limits.",
  analyze_contracts: "Rank agencies, vendors, fiscal years, or amount bands by registered contract value or count. Each group links to its contracts when held. Start with no agency filter to get the accepted labels. An unknown label gets suggestions. The fiscal year uses the registration date, from July 1 through June 30. These totals do not measure payments or spending.",
  get_vendor_payments: "See how much the City paid one company. Give the company's name in any spelling. You get the total for the latest finished fiscal year, each year held, the split by agency, the number of payments, and the date we read them. Joint ventures and similar names are listed on their own, with their own totals. These figures are money paid. They are not contract value.",
  get_vendor_contract_record: "See one company's contract record with the City. Give the company's name in any spelling. You get its printed spellings, fiscal years, contracts and current registered dollars by stratum and document code, by agency, by award method and by fiscal year, contracts above their original amount, registration timing, a separate subcontractor block, and a page of the contract list. A registered amount is a ceiling, not money paid. Strata are not added together. A spelling is not an identity.",
  browse_bid_openings: "See who bid on a City solicitation and what each bidder asked, from the bid sheets DOT, DEP and DCAS publish. Search by contract number, PIN or e-PIN, by company, by agency, or by opening date. A company search also gives its record: how many openings it was in, how often it was lowest, and how many of the sheets were read only in part. Each opening links to the agency's own file. The lowest bid is not an award.",
  browse_contracts_ending: "List registered City contracts by their end date. Choose how many months ahead to look, from 1 to 12, and an agency or an industry. Each line gives the end date, agency, vendor, title, contract amount and contract number. It also says when a contract was registered as a renewal, and how many registered contracts the vendor has with that agency. The list comes from PASSPort Public, which holds contracts from about late 2020 on. An end date is not a bid opportunity. It does not say whether the City will renew, extend or bid the work again.",
  get_capital_project: "Look up a City construction or capital project. Give its budget number, project id, or words from its name. You get every total budget and completion date the City has reported since May 2023, the change since the first report, the project's other budgets, and the date we read them. If several projects fit, you get each one. A budget is what the City plans to spend, not what it has paid.",
  get_mta_contracts: "Look up MTA contracts since 2018. Give a company, words from the description, or a contract number. For a company, you get what the MTA reported spending with it each year, and its contracts. For a contract number, you get each year's amount, spending and bids received, and how it was awarded. The State's list lost the contract number on most rows. Those rows are yearly records, counted apart from contracts. These are past awards, not open bids.",
  list_leads: "See where the City's public records disagree with each other or with a rule. Each lead is a count, such as contract notices that left less than seven days to comment. A lead is a reason to look. It is not a finding about anyone. You get the count, the whole it is part of, what it usually turns out to be, what it does not show, and the day each source was read. Narrow the list by the two kinds of record read together, or by the kind of mismatch.",
  get_lead: "Read one lead in full. A lead is a reason to look. It is not a finding about anyone. You get the count and the parts of the whole it belongs to, the rule when there is one, what it usually turns out to be, what the count does not show, what would settle it, and the sources with the day each was read.",
  get_case: "Read the public records behind a lead. A lead is a reason to look, and a case is one record it counted. It is not a finding about anyone. Ask for a lead's cases, newest first, or for one case in full, with what each record says and a link to the record. Rows that rest on a contradicted or shared name are never shown. A lead with no published cases says so and gives the reason.",
  get_procurement_oversight: "Read twenty-eight procurement oversight indicators, each measured over a whole published population. They cover purchase orders at the micropurchase ceiling, sub-vendor reporting, renewal chains, capital project budgets and schedules, vendor names on exclusion registers, audit recommendations, City Record notice deadlines, solicitation changes and M/WBE goal tables, bid openings, owners of lots the City leases, vendor names on corporate registers, contracts registered after work began, contracts awarded without sealed competition, how concentrated contract value is among vendors, lobbying clients whose names match vendors, government grants in nonprofit revenue, growth in registered contract value, days from registration to the first payment, solicitations with no recorded resolution, procurement plan rows and recorded solicitations or awards, payments after a recorded end date, large increases in registered value, awards from prequalified lists, technology and consulting contracts, the printed length of emergency contracts, the M/WBE share of payments, payments by month, and capital projects and spending categories. Headline figures come twelve at a time. Each answer names the ones it leaves out and how to ask for them. Each one states its scope and its source. A match that rests on a name is a candidate, and says so. Renewal chains are a lower bound. Names are shown as printed. Name one agency to read that agency across four findings, or page one finding's full agency table.",
  get_meeting: "Read one exact source meeting, with its ID, board, source date, and documents intact. The record states whether the meeting is held, whether minutes were published, and whether a City Record notice is linked. A missing notice link does not mean the source meeting is absent.",
});

export function renderMcpCatalogHtml(catalog = buildMcpToolCatalog()) {
  const items = catalog.tools.map((tool) => (
    `  <li><code>${escapeHtml(tool.name)}</code> <span aria-hidden="true">·</span> ${escapeHtml(tool.operation_class)} — ${escapeHtml((MCP_READER_DESCRIPTIONS[tool.name] || tool.description).replace(/; ([a-z])/g, (_, letter) => `. ${letter.toUpperCase()}`))}</li>`
  )).join("\n");
  return `${MCP_CATALOG_MARKER_START}
<div class="src" aria-label="MCP tool catalog">
<p><strong>Available tools</strong> (generated from the runtime declarations):</p>
<ul>
${items}
</ul>
<p>Machine-readable inventory: <a href="data/mcp_tool_catalog.json"><code>JSON catalog</code></a> · <a href="/use-with-ai/">Set up an assistant (Ask with AI)</a>.</p>
</div>
${MCP_CATALOG_MARKER_END}`;
}

export function renderApiCapabilityCatalogHtml(catalog = buildApiCapabilityCatalog()) {
  const catalogJson = JSON.stringify(catalog, null, 2).replaceAll("<", "\\u003c");
  return `${API_CATALOG_MARKER_START}
<section aria-labelledby="generated-capability-catalog">
<h2 id="generated-capability-catalog">Capability API contracts</h2>
<p class="src">This list uses the runtime registry. The JSON catalog has schemas, limits, examples, source, freshness, and delivery details.</p>
<p class="src">See the <a href="data/api_capability_catalog.json"><code>JSON catalog</code></a> for contracts. HTTP, feeds, bulk exports, and model tools use separate paths.</p>
<script type="application/json" id="api-capability-catalog">${catalogJson}</script>
</section>
${API_CATALOG_MARKER_END}`;
}

export function replaceGeneratedMcpCatalog(html, rendered = renderMcpCatalogHtml()) {
  const start = html.indexOf(MCP_CATALOG_MARKER_START);
  const end = html.indexOf(MCP_CATALOG_MARKER_END);
  if (start === -1 || end === -1 || end < start) {
    throw new Error("site/api.html is missing the generated MCP catalog markers");
  }
  const suffix = end + MCP_CATALOG_MARKER_END.length;
  return `${html.slice(0, start)}${rendered}${html.slice(suffix)}`;
}

export function replaceGeneratedApiCatalog(html, rendered = renderApiCapabilityCatalogHtml()) {
  const start = html.indexOf(API_CATALOG_MARKER_START);
  const end = html.indexOf(API_CATALOG_MARKER_END);
  if (start === -1 || end === -1 || end < start) {
    throw new Error("site/api.html is missing the generated API capability catalog markers");
  }
  const suffix = end + API_CATALOG_MARKER_END.length;
  return `${html.slice(0, start)}${rendered}${html.slice(suffix)}`;
}

export function validateApiDocumentation(apiHtml, catalog = buildApiCapabilityCatalog()) {
  const start = apiHtml.indexOf(API_CATALOG_MARKER_START);
  const end = apiHtml.indexOf(API_CATALOG_MARKER_END);
  if (start === -1 || end === -1 || end < start) {
    throw new Error("site/api.html is missing the generated API capability catalog markers");
  }
  const suffix = end + API_CATALOG_MARKER_END.length;
  const actual = apiHtml.slice(start, suffix);
  const expected = renderApiCapabilityCatalogHtml(catalog);
  if (actual !== expected) {
    throw new Error("site/api.html capability catalog is undocumented or stale");
  }
  return true;
}

export function checkGeneratedFile(path, expected) {
  if (!existsSync(path)) throw new Error(`${relative(ROOT, path)} is missing; rebuild capability topology`);
  const actual = readFileSync(path, "utf8");
  if (actual !== expected) throw new Error(`${relative(ROOT, path)} is stale; rebuild capability topology`);
}

function validateDocumentationReferences(apiHtml, i18n, architecture) {
  const englishMcpStart = i18n.indexOf("api_p_mcp_html:");
  const englishMcpEnd = i18n.indexOf("api_h_upstream:", englishMcpStart);
  const englishMcp = i18n.slice(englishMcpStart, englishMcpEnd);
  if (!englishMcp.includes("generated catalog")) {
    throw new Error("site/i18n.js must use catalog-independent generated-inventory prose");
  }
  for (const { name } of MCP_TOOLS) {
    if (englishMcp.includes(name)) throw new Error(`site/i18n.js hand-copies MCP tool name: ${name}`);
  }
  if (!apiHtml.includes("data/mcp_tool_catalog.json")) {
    throw new Error("site/api.html must link the generated MCP catalog");
  }
  if (!apiHtml.includes('href="/use-with-ai/"') || !apiHtml.includes("Set up an assistant (Ask with AI)")) {
    throw new Error("site/api.html MCP catalog must link Set up an assistant (Ask with AI)");
  }
  if (!apiHtml.includes("data/api_capability_catalog.json")) {
    throw new Error("site/api.html must link the generated API capability catalog");
  }
  if (!architecture.includes("site/data/mcp_tool_catalog.json")) {
    throw new Error("docs/architecture.md must reference the generated MCP catalog");
  }
  if (!architecture.includes("site/data/api_capability_catalog.json")) {
    throw new Error("docs/architecture.md must reference the generated API capability catalog");
  }
  if (/double[- ]opt[- ]in/i.test(architecture)) {
    throw new Error("docs/architecture.md still describes the retired double-opt-in flow");
  }
}

export function buildOutputs() {
  const topology = serialize(buildCapabilityTopology());
  const catalog = serialize(buildMcpToolCatalog());
  const apiCapabilityCatalog = serialize(buildApiCapabilityCatalog());
  const apiHtml = readFileSync(API_HTML_PATH, "utf8");
  const renderedMcpHtml = replaceGeneratedMcpCatalog(apiHtml);
  const renderedApiHtml = replaceGeneratedApiCatalog(renderedMcpHtml);
  validateApiDocumentation(renderedApiHtml, JSON.parse(apiCapabilityCatalog));
  return { topology, catalog, apiCapabilityCatalog, renderedApiHtml };
}

export async function validateDiscoveryProjection({
  mcpToolNames = MCP_TOOLS.map(({ name }) => name),
} = {}) {
  const [{ validateDiscoveryContract, pageFamilySurfaceIds }, performanceManifest] = await Promise.all([
    import("../site/capability_discovery_contract.mjs"),
    Promise.resolve(JSON.parse(readFileSync(join(ROOT, "site/data/performance-classification-manifest.v1.json"), "utf8"))),
  ]);
  const publishedSurfaceIds = performanceManifest.surfaces.map((surface) => surface.surface_id);
  const renderOwnerPaths = new Set([
    ...PAGE_FAMILY_DISCOVERY.map((row) => row.render_owner),
    ...CAPABILITY_TASK_BINDINGS.map((row) => row.render_owner),
  ]);
  const renderOwnerSources = Object.fromEntries(
    [...renderOwnerPaths].map((path) => [path, readFileSync(join(ROOT, path), "utf8")]),
  );
  const result = validateDiscoveryContract({
    publishedSurfaceIds,
    mcpToolNames,
    chromeSource: readFileSync(join(ROOT, "site/civic_document_chrome.mjs"), "utf8"),
    analyticsSource: readFileSync(join(ROOT, "site/analytics.js"), "utf8"),
    renderOwnerSources,
  });
  if (!result.ok) {
    throw new Error(`capability discovery contract failed: ${result.problems.join("; ")}`);
  }
  if (pageFamilySurfaceIds().length !== publishedSurfaceIds.length) {
    throw new Error("capability discovery census size drifted from the published surface registry");
  }
  return result;
}

export function writeOrCheckCapabilityTopology({ check = false } = {}) {
  const outputs = buildOutputs();
  const i18n = readFileSync(I18N_PATH, "utf8");
  const architecture = readFileSync(ARCHITECTURE_PATH, "utf8");
  validateDocumentationReferences(outputs.renderedApiHtml, i18n, architecture);
  if (check) {
    checkGeneratedFile(TOPOLOGY_PATH, outputs.topology);
    checkGeneratedFile(MCP_CATALOG_PATH, outputs.catalog);
    checkGeneratedFile(API_CATALOG_PATH, outputs.apiCapabilityCatalog);
    checkGeneratedFile(API_HTML_PATH, outputs.renderedApiHtml);
  }
  if (!check) {
    mkdirSync(dirname(TOPOLOGY_PATH), { recursive: true });
    mkdirSync(dirname(MCP_CATALOG_PATH), { recursive: true });
    mkdirSync(dirname(API_CATALOG_PATH), { recursive: true });
    writeFileSync(TOPOLOGY_PATH, outputs.topology, "utf8");
    writeFileSync(MCP_CATALOG_PATH, outputs.catalog, "utf8");
    writeFileSync(API_CATALOG_PATH, outputs.apiCapabilityCatalog, "utf8");
    writeFileSync(API_HTML_PATH, outputs.renderedApiHtml, "utf8");
  }
  return outputs;
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes("--check");
  const stdout = process.argv.includes("--stdout");
  try {
    if (stdout) process.stdout.write(serialize(buildCapabilityTopology()));
    if (check) {
      writeOrCheckCapabilityTopology({ check: true });
      await validateDiscoveryProjection();
      if (!stdout) process.stdout.write("capability topology, API catalog, MCP catalog, and discovery contract are current\n");
    } else if (!stdout) {
      writeOrCheckCapabilityTopology();
      await validateDiscoveryProjection();
      process.stdout.write("wrote capability topology, API catalog, and MCP catalog\n");
    }
  } catch (error) {
    console.error(String(error?.message || error));
    process.exitCode = 1;
  }
}
