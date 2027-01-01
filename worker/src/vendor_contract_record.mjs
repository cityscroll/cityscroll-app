// Provider and HTTP adapter for vendor.contract_record.get@1. Every read is of
// the published vendor contract record; Checkbook NYC is never asked while a
// reader waits.

import { vendorStemMatchKey } from "../../site/vendor_stem.mjs";
import { foldLatinDiacritics } from "../../capabilities/name_recall.mjs";
import {
  VENDOR_CONTRACT_RECORD_CAPABILITY_REFERENCE,
  VENDOR_CONTRACT_RECORD_LIMITS,
  VENDOR_CONTRACT_RECORD_PROVIDER_ID,
  VENDOR_CONTRACT_RECORD_REPRESENTATIONS,
  executeVendorContractRecord,
  fitContractRecordAnswer,
  formatVendorContractRecordText,
  isWithheldVendorName,
  normalizeVendorContractRecordInput,
  vendorContractRecordAnswer,
  vendorContractRecordView,
} from "../../capabilities/vendor_contract_record.mjs";
import { readPublished, sha256Hex } from "./lib/vendor_payments.mjs";
import { vendorNameFromId } from "./vendor_payments.mjs";

export const VENDOR_CONTRACT_RECORD_HTTP_ADAPTER = Object.freeze({
  id: "worker-http.vendor-contract-record@1",
  capabilityReference: VENDOR_CONTRACT_RECORD_CAPABILITY_REFERENCE,
  providerId: VENDOR_CONTRACT_RECORD_PROVIDER_ID,
  route: "GET /vendor-contract-record",
  surface: "A company's registered contract record with the City",
  representations: VENDOR_CONTRACT_RECORD_REPRESENTATIONS,
});

const CACHE_CONTROL = "public, max-age=60, s-maxage=300, stale-while-revalidate=3600";
const PREFIX = "data/vendor-contract-record/";

export async function fetchVendorContractRecord(env, name) {
  const slug = foldLatinDiacritics(String(name ?? "")).toLowerCase().replaceAll("&", " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (!slug || isWithheldVendorName(name)) return null;
  const response = await readPublished(env, `/${PREFIX}${slug}.json`);
  if (!response) return null;
  const text = await response.text();
  const document = JSON.parse(text);
  return { document, url: `https://api.cityscroll.org/${PREFIX}${document.slug}.json`, sha256: await sha256Hex(text) };
}

export async function fetchContractVendorsByStem(env, stemKey) {
  if (!stemKey) return [];
  const response = await readPublished(env, `/${PREFIX}stems/${(await sha256Hex(stemKey))[0]}.json`);
  const stems = response ? (await response.json()).stems : {};
  return Object.hasOwn(stems, stemKey) ? stems[stemKey] : [];
}

let heldNames = null;

export async function fetchContractVendorNames(env) {
  const store = env?.DATA_PLANE;
  const known = heldNames?.store === store ? heldNames : null;
  const response = await readPublished(env, `/${PREFIX}names.json`, known ? { "if-none-match": known.etag } : {});
  if (!response) throw new Error("published vendor contract record holds no names");
  if (response.status === 304) return known.names;
  const body = await response.json();
  const names = {
    read_at: body.read_at,
    fiscal_years: null,
    rows: body.vendors,
    vendor: (row) => ({
      name: row[0],
      slug: foldLatinDiacritics(String(row[0])).toLowerCase().replaceAll("&", " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
      contracts: row[1],
      first_fiscal_year: row[2],
      last_fiscal_year: row[3],
      sub_vendor_rows: row[4],
    }),
  };
  heldNames = { store, etag: response.headers.get("etag"), names };
  return names;
}

async function indexCoverage(env) {
  const response = await readPublished(env, `/${PREFIX}index.json`);
  if (!response) throw new Error("published vendor contract record holds no index");
  const index = await response.json();
  return { fiscal_years: index.fiscal_years, read_at: index.read_at || index.capture?.read_at };
}

async function byCompanyName(env, name) {
  let [slug] = await fetchContractVendorsByStem(env, vendorStemMatchKey(name));
  if (!slug) {
    const folded = foldLatinDiacritics(String(name ?? ""));
    if (folded !== String(name ?? "")) {
      [slug] = await fetchContractVendorsByStem(env, vendorStemMatchKey(folded));
    }
  }
  const record = slug ? await fetchVendorContractRecord(env, slug) : null;
  return record && { record, matched_by: "company_name" };
}

async function byExactName(env, name) {
  const record = await fetchVendorContractRecord(env, name);
  return record && { record, matched_by: "exact_name" };
}

export async function findNamedContractVendor(env, name) {
  return await byExactName(env, name) || byCompanyName(env, name);
}

export async function findVendorContractRecord(env, vendorName) {
  return await byCompanyName(env, vendorName) || byExactName(env, vendorName);
}

const words = (value) => foldLatinDiacritics(String(value ?? "")).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);

export function contractNameMatches(name, wanted) {
  const held = ` ${words(name).join(" ")}`;
  const normalizedWanted = wanted.flatMap((w) => words(w));
  return normalizedWanted.length > 0 && normalizedWanted.every((word) => held.includes(` ${word}`));
}

/** The contract record a vendor page carries, or null when none is held or the release cannot be read. */
export async function vendorDossierContractRecord(env, entityId) {
  const name = vendorNameFromId(entityId);
  const found = name && await findVendorContractRecord(env, name);
  if (!found) return null;
  return vendorContractRecordView(found.record.document, { record: { url: found.record.url, sha256: found.record.sha256 }, includeContracts: false });
}

export function workerVendorContractRecord(env) {
  return Object.freeze({
    capabilityReference: VENDOR_CONTRACT_RECORD_CAPABILITY_REFERENCE,
    providerId: VENDOR_CONTRACT_RECORD_PROVIDER_ID,
    async execute({ company, contract_offset: contractOffset, contract_limit: contractLimit }) {
      try {
        if (isWithheldVendorName(company)) {
          const coverage = await indexCoverage(env);
          return vendorContractRecordAnswer(company, { availability: "not_found", coverage, freshness: { as_of: coverage.read_at }, error: "not-found" });
        }
        const idName = vendorNameFromId(company);
        const name = idName || company;
        let found = await (idName ? findVendorContractRecord : findNamedContractVendor)(env, name);
        const coverageBase = await indexCoverage(env);
        if (!found) {
          const { rows, vendor } = await fetchContractVendorNames(env);
          const wanted = words(name);
          const matches = rows.filter((row) => contractNameMatches(row[0], wanted));
          const coverage = { ...coverageBase, matching_vendors: matches.length };
          if (!matches.length) return vendorContractRecordAnswer(company, { availability: "not_found", coverage, freshness: { as_of: coverageBase.read_at }, error: "not-found" });
          if (matches.length > 1) {
            return vendorContractRecordAnswer(company, {
              availability: "several_matches",
              matches: matches.slice(0, VENDOR_CONTRACT_RECORD_LIMITS.maximumMatches).map(vendor),
              coverage,
              freshness: { as_of: coverageBase.read_at },
            });
          }
          found = { record: await fetchVendorContractRecord(env, vendor(matches[0]).slug), matched_by: "only_match" };
        }
        const options = {
          record: { url: found.record.url, sha256: found.record.sha256 },
          contractOffset,
          contractLimit,
        };
        const view = vendorContractRecordView(found.record.document, options);
        return fitContractRecordAnswer(vendorContractRecordAnswer(company, {
          availability: "available",
          matched_by: found.matched_by,
          record: view,
          coverage: { ...coverageBase, matching_vendors: 1 },
          freshness: { as_of: view.read_at || coverageBase.read_at },
        }), found.record.document, options);
      } catch (error) {
        console.error("vendor contract record unavailable:", String(error?.message || error));
        return vendorContractRecordAnswer(company, { availability: "unavailable", error: "unavailable" });
      }
    },
  });
}

export function mcpVendorContractRecordInput(args = {}) {
  const input = { company: String(args?.company ?? "") };
  if (args?.contract_offset != null) input.contract_offset = args.contract_offset;
  if (args?.contract_limit != null) input.contract_limit = args.contract_limit;
  return input;
}

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Allow-Headers": "Accept, Content-Type" };

function reply(body, { status = 200, type = "application/json; charset=utf-8", cache = "no-store" } = {}) {
  return new Response(type.startsWith("application/json") ? JSON.stringify(body) : body, {
    status,
    headers: { ...CORS, "Content-Type": type, "Cache-Control": cache, "X-Content-Type-Options": "nosniff" },
  });
}

function integerParam(value) {
  if (value == null || value === "") return undefined;
  if (!/^\d+$/.test(value)) throw new TypeError("paging parameters must be whole numbers");
  return Number(value);
}

export async function handleVendorContractRecord(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "GET") return reply({ ok: false, reason: "method" }, { status: 405 });
  const url = new URL(request.url);
  let input;
  try {
    input = normalizeVendorContractRecordInput({
      company: url.searchParams.get("company") || "",
      contract_offset: integerParam(url.searchParams.get("contract_offset")),
      contract_limit: integerParam(url.searchParams.get("contract_limit")),
    });
  } catch (error) {
    return reply({ ok: false, reason: "invalid-request", message: error.message }, { status: 400 });
  }
  const result = await executeVendorContractRecord(workerVendorContractRecord(env), input);
  const status = { not_found: 404, unavailable: 503 }[result.availability] || 200;
  const cache = status === 200 ? CACHE_CONTROL : "no-store";
  const wantsText = url.searchParams.get("format") === "text" || (request.headers.get("accept") || "").includes("text/plain");
  return wantsText
    ? reply(formatVendorContractRecordText(result), { status, cache, type: "text/plain; charset=utf-8" })
    : reply(result, { status, cache });
}
