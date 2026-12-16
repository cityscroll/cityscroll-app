/**
 * Dark compatibility read for the remaining public procurement group.
 *
 * Packet money stays in two fields: a cited positive solicitation_budget
 * amount_usd, and a separate packet_estimate range with a one-based page and
 * source_ref. An estimate is never copied into an award, a bound, a personal
 * budget, or a published solicitation value. The bytes returned are the
 * incumbent files. PROCUREMENT_GROUP_READS stays off in the committed
 * configuration, and this module does not publish, lock, edit a cron, or
 * advance a selector.
 *
 * Verify:
 *   node --test test/packet_release_compatibility.test.mjs
 *   node tools/audit-test-clocks.mjs
 *
 * Reversal: leave PROCUREMENT_GROUP_READS unset. The incumbent files keep
 * serving. Revert this module and its test to remove the comparison.
 */
import { inventoryDigest } from "./public_release_manifest.mjs";
import {
  ProcurementGroupError,
  procurementGroupReadsEnabled,
  resolveGroupCandidates,
} from "../../site/procurement_release_reader.mjs";

export const PACKET_MONEY_SCHEMA = "cityscroll.packet_money_compatibility.v1";
export const OBSERVATION_SCHEMA = "cityscroll.remaining_release_dark_read.v1";
export const INSTALL_SCHEMA = "cityscroll.remaining_release_dark_install.v1";

const COMMIT_RE = /^[0-9a-f]{40}$/;
const PHYSICAL_GROUP = "procurement";
const REQUIRED_DATASETS = Object.freeze([
  "shared-procurement-read-model",
  "money-award-links",
]);
const POLICY_BY_DATASET = Object.freeze({
  "shared-procurement-read-model": "contracts-procurement-rows",
  "money-award-links": "contracts-award-links",
});
export const DOMAIN_DEPENDENCIES = Object.freeze(
  [...new Set(Object.values(POLICY_BY_DATASET))].sort(),
);

const positiveUsd = (value) => typeof value === "number" && Number.isFinite(value) && value > 0;
const oneBasedPage = (value) => Number.isInteger(value) && value >= 1;
const sourceRef = (value) => typeof value === "string" && value.trim().length > 0;

export function projectPacketMoney(citation) {
  const budget = citation?.solicitation_budget;
  const estimate = citation?.packet_estimate;
  const solicitation = budget && positiveUsd(budget.amount_usd) && oneBasedPage(budget.page) && sourceRef(budget.source_ref)
    ? {
      amount_usd: budget.amount_usd,
      page: budget.page,
      source_ref: budget.source_ref,
      meaning: "solicitation_budget",
    }
    : null;
  const packetEstimate = estimate && positiveUsd(estimate.low_usd) && positiveUsd(estimate.high_usd)
    && estimate.low_usd <= estimate.high_usd && oneBasedPage(estimate.page) && sourceRef(estimate.source_ref)
    ? {
      low_usd: estimate.low_usd,
      high_usd: estimate.high_usd,
      page: estimate.page,
      source_ref: estimate.source_ref,
      meaning: "packet_estimate",
    }
    : null;
  return {
    schema: PACKET_MONEY_SCHEMA,
    solicitation_budget: solicitation,
    packet_estimate: packetEstimate,
    award_amount_usd: null,
    bound_usd: null,
    personal_budget_usd: citation?.personal_budget_usd ?? null,
    published_solicitation_value_usd: solicitation ? solicitation.amount_usd : null,
  };
}

export function comparePacketPublishers(packet) {
  const rows = Array.isArray(packet?.publishers) ? packet.publishers : [];
  const refused = (outcome) => ({ schema: PACKET_MONEY_SCHEMA, outcome, projected: null });
  if (rows.length !== 2) return refused("refused");
  for (const row of rows) {
    const controls = Array.isArray(row?.controls) ? row.controls : [];
    if (!controls.includes("document") || !controls.includes("lot")) return refused("missing_controls");
    if (!sourceRef(row?.provenance?.publisher) || !sourceRef(row?.provenance?.source_ref)) return refused("provenance");
    if (typeof row?.lot !== "string" || !row.lot.trim()) return refused("ambiguous_lots");
  }
  if (rows[0].lot !== rows[1].lot) return refused("ambiguous_lots");
  const projected = rows.map((row) => projectPacketMoney(row));
  const sameBudget = JSON.stringify(projected[0].solicitation_budget) === JSON.stringify(projected[1].solicitation_budget);
  const sameEstimate = JSON.stringify(projected[0].packet_estimate) === JSON.stringify(projected[1].packet_estimate);
  if (!sameBudget || !sameEstimate || !projected[0].solicitation_budget || !projected[0].packet_estimate) {
    return refused("mismatch");
  }
  return { schema: PACKET_MONEY_SCHEMA, outcome: "match", projected: projected[0] };
}

export function packetCompatibilityInstallation({ appCommit, committedFlag = "false" } = {}) {
  if (!COMMIT_RE.test(String(appCommit || ""))) {
    throw new Error("app commit is not a commit");
  }
  if (committedFlag !== "false") {
    throw new Error("remaining release reads stay off in the committed configuration");
  }
  return Object.freeze({
    schema: INSTALL_SCHEMA,
    app_commit: appCommit,
    physical_group: PHYSICAL_GROUP,
    committed_flag: committedFlag,
    selector_advanced: false,
    writes: false,
    cron_changed: false,
    route_defaults_changed: false,
    authoritative: "incumbent",
    domain_dependencies: DOMAIN_DEPENDENCIES,
    reversal: "Leave PROCUREMENT_GROUP_READS unset. The incumbent files keep serving. Revert the packet compatibility module and its test to remove the comparison.",
  });
}

function bindTransport(transport, cache) {
  const store = cache instanceof Map ? cache : new Map();
  let retried = false;
  let immutableMiss = false;
  let immutableHit = false;
  const call = async (path, options = {}) => {
    const immutable = options.immutable === true;
    if (immutable && store.has(path)) {
      immutableHit = true;
      return store.get(path);
    }
    let response;
    try {
      response = await transport(path, options);
    } catch (error) {
      retried = true;
      response = await transport(path, options);
      if (!response) throw error;
    }
    if (response && (response.status === 429 || response.status >= 500)) {
      retried = true;
      const again = await transport(path, options);
      if (again) response = again;
    }
    if (immutable && response?.ok) {
      immutableMiss = true;
      store.set(path, response);
    }
    return response;
  };
  return {
    call,
    retried: () => retried,
    cache: () => (immutableHit && !immutableMiss ? "warm" : "cold"),
  };
}

function policiesHold(view) {
  for (const dataset of REQUIRED_DATASETS) {
    const member = (view.members || []).find((item) => item.dataset_id === dataset);
    if (!member || member.source_policy_id !== POLICY_BY_DATASET[dataset]) return false;
  }
  return true;
}

/**
 * Compare one incumbent procurement generation with the sealed group.
 * `selector` is read-only. The function never writes it or a channel head.
 */
export async function observeProcurementCompatibility({
  incumbentFiles,
  transport,
  now,
  appCommit,
  env = null,
  packet = null,
  cache = null,
  selector = null,
} = {}) {
  packetCompatibilityInstallation({ appCommit });
  if (selector != null && (typeof selector !== "object" || Array.isArray(selector))) {
    throw new Error("selector is not a record");
  }
  const incumbentDigest = await inventoryDigest(await Promise.all((incumbentFiles || []).map(async (file) => {
    const bytes = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes);
    const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((byte) => byte.toString(16).padStart(2, "0")).join("");
    return { path: file.path, bytes: bytes.byteLength, sha256 };
  })));
  const base = {
    schema: OBSERVATION_SCHEMA,
    physical_group: PHYSICAL_GROUP,
    app_commit: appCommit,
    served: "incumbent",
    selector_advanced: false,
    response: incumbentFiles,
    incumbent_digest: incumbentDigest,
    mismatch: false,
    rolled_back: false,
    fetched: false,
    retried: false,
    cache: "cold",
    domain_dependencies: DOMAIN_DEPENDENCIES,
    money: packet ? comparePacketPublishers(packet) : null,
    group_id: null,
    refusal: null,
  };
  if (!procurementGroupReadsEnabled(env)) {
    return { ...base, outcome: "incumbent" };
  }
  const bound = bindTransport(transport, cache);
  let opened = null;
  let rolledBack = false;
  let refusal = "no_eligible_group";
  try {
    const candidates = await resolveGroupCandidates({
      transport: bound.call,
      now,
      requiredMembers: REQUIRED_DATASETS,
    });
    for (const [index, candidate] of candidates.entries()) {
      try {
        const group = await candidate.open();
        if (!policiesHold(group.view)) {
          refusal = "domain_dependency";
          continue;
        }
        opened = group;
        rolledBack = index > 0;
        break;
      } catch (error) {
        if (!(error instanceof ProcurementGroupError)) throw error;
        refusal = error.code === "member_missing" ? "domain_dependency" : error.code;
      }
    }
  } catch (error) {
    if (!(error instanceof ProcurementGroupError)) throw error;
    refusal = error.code === "member_missing" ? "domain_dependency" : error.code;
  }
  if (!opened) {
    return {
      ...base,
      outcome: "refused",
      fetched: true,
      retried: bound.retried(),
      cache: bound.cache(),
      refusal,
    };
  }
  const sealedDigest = opened.view.input_digest;
  const mismatch = sealedDigest !== incumbentDigest;
  const staleFallback = rolledBack && opened.staleMembers?.length === 0;
  let outcome = "match";
  if (rolledBack) outcome = staleFallback ? "stale_fallback" : "rollback";
  else if (mismatch) outcome = "mismatch";
  return {
    ...base,
    outcome,
    fetched: true,
    retried: bound.retried(),
    cache: bound.cache(),
    mismatch,
    rolled_back: rolledBack,
    group_id: opened.groupId,
    sealed_digest: sealedDigest,
  };
}
