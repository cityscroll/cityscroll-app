// Query normalization and matching for registered-contract browse refinements.
// Reuses the shared Latin diacritic fold and printed CT1 contract-number probe
// so accented vendor queries and hyphenated City Record contract numbers match
// ASCII / compact Checkbook NYC rows without altering stored labels.

import { foldLatinDiacritics } from "../../../capabilities/name_recall.mjs";
import { probePrintedContractIdentifier } from "../../../capabilities/printed_identifiers.mjs";

function cleanQuery(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

/** Parse a contract-browse query string into normalized lowercase terms. */
export function compileRegisteredContractQuery(query) {
  const rawTerms = cleanQuery(query).split(" ").filter(Boolean);
  return rawTerms.map((raw) => {
    const probe = probePrintedContractIdentifier(raw);
    return probe ? probe.key.toLowerCase() : foldLatinDiacritics(raw).toLowerCase();
  });
}

/** Return true when a registered-contract row satisfies all compiled terms. */
export function matchesRegisteredContractQuery(row, compiledTerms) {
  if (!compiledTerms.length) return true;
  const contractId = String(row?.prime_contract_id || "");
  const contractProbe = probePrintedContractIdentifier(contractId);
  const idAlias = contractProbe ? ` ${contractProbe.key} ${contractProbe.display}` : "";
  const rawText = `${row?.contract_purpose || ""} ${row?.prime_vendor || ""} ${row?.agency || ""} ${row?.pin || ""} ${contractId}${idAlias}`;
  const foldedText = foldLatinDiacritics(rawText).toLowerCase();
  return compiledTerms.every((term) => foldedText.includes(term));
}
