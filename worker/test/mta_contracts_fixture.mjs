import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { vendorPaymentsDataPlane } from "./vendor_payments_fixture.mjs";

// The published list made from 44 of the State's rows, as read December 29, 2026.
export const MTA_CONTRACTS_SLICE = JSON.parse(readFileSync(new URL("./fixtures/mta_contracts_slice.json", import.meta.url), "utf8"));
const shardOf = (id) => createHash("sha256").update(id).digest("hex").slice(0, 2);

/** The published files that hold the slice, by path under `data/`. */
export function mtaContractFiles() {
  const { header, index, companies, list, entries } = MTA_CONTRACTS_SLICE;
  const built = { build_commit: "c".repeat(40) };
  const shards = Object.groupBy(Object.entries(entries), ([id]) => shardOf(id));
  return {
    "mta-yearly-contracts/index.json": { ...index, ...built },
    "mta-yearly-contracts/companies.json": { ...companies, ...built },
    "mta-yearly-contracts/list.json": { ...list, ...built },
    ...Object.fromEntries(Object.entries(shards).map(([id, held]) => [`mta-yearly-contracts/shards/${id}.json`, { ...header, ...built, entries: Object.fromEntries(held) }])),
  };
}

export const mtaContractsDataPlane = ({ published = true } = {}) => (
  vendorPaymentsDataPlane({ payments: false, files: published ? mtaContractFiles() : {} })
);
