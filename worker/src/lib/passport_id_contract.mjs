// Narrow schema-only PASSPort public ID and status vocabulary contract.
//
// Normalizes alphanumeric identifiers and checks literal PASSPort contract
// status labels. Exact-key matching only; reconciliation heuristics (suffix
// stripping, prefix inference, crosswalk scoring) are not part of this contract.

/** Alphanumeric uppercase form used as an exact lookup key. */
export function normId(value) {
  return String(value || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

/** Build an exact normalized EPIN set from a list of EPIN strings. */
export function buildExactEpinSet(epins) {
  const exact = new Set();
  if (Array.isArray(epins)) {
    const normalized = epins.map(normId).filter(Boolean);
    return { exact: new Set(normalized) };
  }
  return { exact };
}

/** Exact normalized PIN-to-EPIN lookup only. */
export function matchExactPinToEpin(pin, index) {
  if (!index?.exact) return null;
  const p = normId(pin);
  if (!p) return null;
  if (index.exact.has(p)) return { method: "exact", epin: p };
  return null;
}

export { buildExactEpinSet as buildEpinIndex, matchExactPinToEpin as joinPinToEpin };

/** PASSPort contract statuses that fill the lifecycle "pending" stage. */
export const PASSPORT_PENDING_STATUSES = new Set([
  "In Progress",
  "Pending  Comptroller Approval",
  "Pending Registration Package Compilation",
  "Pending Oversight Approval",
  "Pending ACCO Approval",
  "Pending MOCS Approval",
  "Pending OMB Approval",
  "Draft",
]);

export function isPassportPendingStatus(status) {
  return PASSPORT_PENDING_STATUSES.has(String(status || "").trim());
}

export function isPassportRegisteredStatus(status) {
  return String(status || "").trim() === "Registered";
}
