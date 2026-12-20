/**
 * Exact, source-owned identifier helpers shared by the search index producers
 * and the search query path.
 *
 * Index side: producers call `exactIdentifierVariants` to put the accepted
 * identifier (and punctuation-only display variants of planning and Council
 * numbers) into `search_text`. The canonical PASSPort/Checkbook contract key
 * is indexed in its compact form (`CT107120258801626`).
 *
 * Query side: `probePrintedContractIdentifier` recognizes the printed contract
 * form a source page shows (`CT1-071-20258801626`) only when the whole query is
 * that number, and reconstructs the compact key losslessly from its segments.
 * The probe never asserts that the key exists; a probed key is identity
 * evidence only when an admitted indexed document carries it.
 *
 * This module imports nothing from `site/` or `worker/`. The old path
 * `site/search_identifier_support.mjs` re-exports it unchanged. Parcel site
 * history is owned by `capabilities/facility_history.mjs`, not here.
 */

export const PRINTED_CONTRACT_IDENTIFIER_RECEIPT = "printed_contract_identifier_v1";

const printedIdentifierClean = (value, max = 240) => String(value ?? "")
  .normalize("NFKC")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

// CT1 + 3-digit agency code + 11-digit fiscal-year/serial segment. The printed
// form separates the three segments with one hyphen each; pasted text may carry
// a Unicode hyphen or en dash instead of ASCII "-". Nothing else is accepted.
const PRINTED_CONTRACT = /^CT1[-‐‑‒–](\d{3})[-‐‑‒–](\d{11})$/;
const COMPACT_CONTRACT = /^CT1(\d{3})(\d{11})$/;

export function normalizeSearchIdentifier(value) {
  const normalized = printedIdentifierClean(value, 240).toLocaleUpperCase("en-US").replace(/[^A-Z0-9]/g, "");
  return normalized || null;
}

function contractSegments(value) {
  const text = printedIdentifierClean(value, 64).toLocaleUpperCase("en-US");
  const printed = text.match(PRINTED_CONTRACT);
  if (printed) return { form: "printed", agency: printed[1], serial: printed[2] };
  const compact = text.match(COMPACT_CONTRACT);
  if (compact) return { form: "compact", agency: compact[1], serial: compact[2] };
  return null;
}

/** The printed `CT1-AAA-YYYYNNNNNNN` form of a well-formed CT1 contract key, else null. */
export function printedContractDisplayVariant(value) {
  const segments = contractSegments(value);
  return segments ? `CT1-${segments.agency}-${segments.serial}` : null;
}

/**
 * Exact-key probe for a whole query. Returns the compact key reconstructed from
 * a printed or compact CT1 contract number, retaining the original text, or
 * null for anything else (partial numbers, malformed segment lengths, other
 * prefixes, or a number embedded in a longer query).
 */
export function probePrintedContractIdentifier(value) {
  const input = printedIdentifierClean(value, 240);
  const segments = contractSegments(input);
  if (!segments) return null;
  const key = `CT1${segments.agency}${segments.serial}`;
  return Object.freeze({
    input,
    key,
    display: `CT1-${segments.agency}-${segments.serial}`,
    form: segments.form,
    receipt: PRINTED_CONTRACT_IDENTIFIER_RECEIPT,
  });
}

function displayVariant(value) {
  const text = printedIdentifierClean(value, 240).toLocaleUpperCase("en-US");
  const application = text.match(/^([CN])\s*(\d{6})\s*([A-Z]{3})$/);
  if (application) return `${application[1]} ${application[2]} ${application[3]}`;
  const matter = text.match(/^(LU|RES)\s*(\d{4})\s*[- ]\s*(\d{4})$/);
  if (matter) return `${matter[1]} ${matter[2]}-${matter[3]}`;
  return null;
}

/** Add only punctuation/spacing variants of an already accepted identifier. */
export function exactIdentifierVariants(values) {
  const output = [];
  const seen = new Set();
  const sourceValues = (Array.isArray(values) ? values : [values])
    .flatMap((value) => printedIdentifierClean(value, 240).split(/[;,]/));
  for (const value of sourceValues) {
    const raw = printedIdentifierClean(value, 240);
    if (!raw) continue;
    for (const variant of [raw, displayVariant(raw)]) {
      const item = printedIdentifierClean(variant, 240);
      const key = item.toLocaleUpperCase("en-US");
      if (item && !seen.has(key)) {
        seen.add(key);
        output.push(item);
      }
    }
  }
  return output;
}
