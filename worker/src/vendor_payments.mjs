// Provider and HTTP adapter for vendor.payments.get@1. Every read is of the
// published payment totals in the data store; Checkbook NYC is never asked
// while a reader waits.

import {
  VENDOR_PAYMENTS_CAPABILITY_REFERENCE,
  VENDOR_PAYMENTS_LIMITS,
  VENDOR_PAYMENTS_PROVIDER_ID,
  VENDOR_PAYMENTS_REPRESENTATIONS,
  executeVendorPayments,
  finishedYearsFirst,
  formatVendorPaymentsText,
  newestPaymentRead,
  normalizeVendorPaymentsInput,
  vendorPaymentsAnswer,
  vendorPaymentsView,
} from "../../capabilities/vendor_payments.mjs";
import { vendorStemMatchKey } from "../../site/vendor_stem.mjs";
import { fetchPayeeNames, fetchPayeesByStem, fetchVendorPaymentRecord } from "./lib/vendor_payments.mjs";

export const VENDOR_PAYMENTS_HTTP_ADAPTER = Object.freeze({
  id: "worker-http.vendor-payments@1",
  capabilityReference: VENDOR_PAYMENTS_CAPABILITY_REFERENCE,
  providerId: VENDOR_PAYMENTS_PROVIDER_ID,
  route: "GET /vendor-payments",
  surface: "City payments to one company",
  representations: VENDOR_PAYMENTS_REPRESENTATIONS,
});

const CACHE_CONTROL = "public, max-age=60, s-maxage=300, stale-while-revalidate=3600";
const VENDOR_ID = /^vendor:stem:(.+)$/;
const DOSSIER_AGENCIES = 12;

/** The company name inside a vendor id, or the text itself. */
export function vendorNameFromId(value) {
  const encoded = VENDOR_ID.exec(String(value ?? "").trim())?.[1];
  if (!encoded) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

async function byCompanyName(env, name) {
  const [slug] = await fetchPayeesByStem(env, vendorStemMatchKey(name));
  const record = slug ? await fetchVendorPaymentRecord(env, slug) : null;
  return record && { record, matched_by: "company_name" };
}

async function byExactName(env, name) {
  const record = await fetchVendorPaymentRecord(env, name);
  return record && { record, matched_by: "exact_name" };
}

/** The payee a reader named: that spelling first, then the largest payee with the same name apart from a legal suffix. */
export async function findNamedPayee(env, name) {
  return await byExactName(env, name) || byCompanyName(env, name);
}

/** The payee behind a vendor page or id, which carries the name without its legal suffix. */
export async function findVendorPayee(env, vendorName) {
  return await byCompanyName(env, vendorName) || byExactName(env, vendorName);
}

function viewOf({ document, url, sha256 }, agencies) {
  return vendorPaymentsView(document, { record: { url, sha256 }, agencies });
}

/** The payment block a vendor dossier carries, or null when no payment is held under the name. */
export async function vendorDossierPayments(env, entityId) {
  const name = vendorNameFromId(entityId);
  const found = name && await findVendorPayee(env, name);
  return found ? viewOf(found.record, DOSSIER_AGENCIES) : null;
}

const words = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);

/** Whether a name has a word starting with every word asked for. */
export function nameMatches(name, wanted) {
  const held = ` ${words(name).join(" ")}`;
  return wanted.length > 0 && wanted.every((word) => held.includes(` ${word}`));
}

export function workerVendorPayments(env) {
  return Object.freeze({
    capabilityReference: VENDOR_PAYMENTS_CAPABILITY_REFERENCE,
    providerId: VENDOR_PAYMENTS_PROVIDER_ID,
    async execute({ company }) {
      try {
        const idName = vendorNameFromId(company);
        const name = idName || company;
        let found = await (idName ? findVendorPayee : findNamedPayee)(env, name);
        if (!found) {
          const { years, rows, payee } = await fetchPayeeNames(env);
          const wanted = words(name);
          // The published list is in order of the newest year's payments, largest first.
          const matches = rows.filter(([held]) => nameMatches(held, wanted));
          const coverage = { matching_payees: matches.length, fiscal_years: years.map(({ fiscal_year, complete, read_at }) => ({ fiscal_year, complete, read_at })) };
          if (!matches.length) return vendorPaymentsAnswer(company, { availability: "not_found", coverage, freshness: { as_of: years[0].read_at }, error: "not-found" });
          if (matches.length > 1) {
            return vendorPaymentsAnswer(company, {
              availability: "several_matches",
              matches: matches.slice(0, VENDOR_PAYMENTS_LIMITS.maximumMatches).map(payee)
                .map((match) => ({ ...match, by_year: finishedYearsFirst(match.by_year) })),
              coverage,
              freshness: { as_of: years[0].read_at },
            });
          }
          found = { record: await fetchVendorPaymentRecord(env, payee(matches[0]).slug), matched_by: "only_match" };
        }
        const payments = viewOf(found.record);
        return vendorPaymentsAnswer(company, {
          availability: "available",
          matched_by: found.matched_by,
          payments,
          coverage: {
            matching_payees: 1,
            fiscal_years: payments.by_year.map(({ fiscal_year, complete, read_at }) => ({ fiscal_year, complete, read_at })),
          },
          freshness: { as_of: newestPaymentRead(payments.by_year) },
        });
      } catch (error) {
        console.error("vendor payment totals unavailable:", String(error?.message || error));
        return vendorPaymentsAnswer(company, { availability: "unavailable", error: "unavailable" });
      }
    },
  });
}

export function mcpVendorPaymentsInput(args = {}) {
  return { company: String(args?.company ?? "") };
}

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Allow-Headers": "Accept, Content-Type" };

function reply(body, { status = 200, type = "application/json; charset=utf-8", cache = "no-store" } = {}) {
  return new Response(type.startsWith("application/json") ? JSON.stringify(body) : body, {
    status,
    headers: { ...CORS, "Content-Type": type, "Cache-Control": cache, "X-Content-Type-Options": "nosniff" },
  });
}

export async function handleVendorPayments(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "GET") return reply({ ok: false, reason: "method" }, { status: 405 });
  const url = new URL(request.url);
  let input;
  try {
    input = normalizeVendorPaymentsInput({ company: url.searchParams.get("company") || "" });
  } catch (error) {
    return reply({ ok: false, reason: "invalid-request", message: error.message }, { status: 400 });
  }
  const result = await executeVendorPayments(workerVendorPayments(env), input);
  const status = { not_found: 404, unavailable: 503 }[result.availability] || 200;
  const cache = status === 200 ? CACHE_CONTROL : "no-store";
  const wantsText = url.searchParams.get("format") === "text" || (request.headers.get("accept") || "").includes("text/plain");
  return wantsText
    ? reply(formatVendorPaymentsText(result), { status, cache, type: "text/plain; charset=utf-8" })
    : reply(result, { status, cache });
}
