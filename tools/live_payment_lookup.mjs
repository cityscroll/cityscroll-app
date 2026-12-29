/**
 * Compare a live payment lookup with the public record it was read from.
 *
 * The figures are never written down here: a refresh may correct them, and the
 * published record is what the answer has to agree with.
 */
import { createRequire } from "node:module";

const ENDPOINT = "https://api.cityscroll.org";
const TOOL = "get_vendor_payments";
/** Three companies the City pays every year, with the record each answer is read from. */
export const PAYMENT_LOOKUPS = [
  { company: "AECOM USA Inc", slug: "aecom-usa-inc" },
  { company: "WSP USA INC", slug: "wsp-usa-inc" },
  { company: "STV INC", slug: "stv-inc" },
];

/** The fields that must agree, taken from the newest finished year in a published payment record. */
export function leadingYearOf(record) {
  const year = record?.by_year?.find((row) => row.complete) || record?.by_year?.[0];
  return year ? { fiscal_year: year.fiscal_year, complete: year.complete, payments: year.payments, amount_usd: year.amount_usd } : null;
}

/** One receipt row for one company: what the lookup said, what the record holds, and whether they agree. */
export function comparePaymentLookup(company, answer, record) {
  const { fiscal_year, complete, payments, amount_usd } = answer?.payments?.lead_year || {};
  const answered = fiscal_year === undefined ? null : { fiscal_year, complete, payments, amount_usd };
  const published = leadingYearOf(record);
  return {
    company,
    availability: answer?.availability ?? null,
    measure: answer?.measure?.id ?? null,
    answered,
    published,
    matches_record: answered !== null && JSON.stringify(answered) === JSON.stringify(published),
  };
}

/** Ask the deployed connector about each company, over its real transport, beside the live public record. */
export async function readLivePaymentLookups({ endpoint = ENDPOINT } = {}) {
  const worker = createRequire(new URL("../worker/package.json", import.meta.url));
  const { Client } = worker("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = worker("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const client = new Client({ name: "cityscroll-live-payment-lookup", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", endpoint)));
  try {
    const reads = [];
    for (const { company, slug } of PAYMENT_LOOKUPS) {
      const answer = await client.callTool({ name: TOOL, arguments: { company } });
      const record = await fetch(`${endpoint}/data/vendor-payments/${slug}.json`);
      reads.push(comparePaymentLookup(company, answer.structuredContent, record.ok ? await record.json() : null));
    }
    return reads;
  } finally {
    await client.close().catch(() => {});
  }
}
