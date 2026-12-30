import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { vendorContractKey, vendorContractSlug } from "../../capabilities/vendor_contract_record.mjs";
import { vendorStemMatchKey } from "../../site/vendor_stem.mjs";
import { CHANNEL_SCHEMA } from "../src/lib/data_plane_manifest.mjs";
import { vendorPaymentsDataPlane } from "./vendor_payments_fixture.mjs";

const SLICE = JSON.parse(readFileSync(new URL("./fixtures/vendor_contract_record_slice.json", import.meta.url), "utf8"));
const COLUMNS = [
  "contract_id", "document_code", "stratum", "agency", "purpose", "award_method", "start_date", "end_date",
  "registration_date", "original_usd", "current_usd", "version",
];
const sha = (value) => createHash("sha256").update(value).digest("hex");

/** The largest invented record in the fixture: long enough that an unpaged answer exceeds the research budget. */
export function largestContractVendor() {
  const purpose = "Bulkhead inspection and repair along the invented north pier. ".repeat(24);
  const contract_list = Array.from({ length: 50 }, (_, index) => [
    `CT-LARGE-${String(index).padStart(3, "0")}`, "CTR", "standard", "Department of Transportation",
    `${purpose}${index}`, "Competitive Sealed Bid", "2014-07-01", "2026-06-30", "2014-08-01", "1000.00", "1000.00", "1",
  ]);
  return {
    name: "LARGE RECORD COMPANY",
    names: [{ name: "LARGE RECORD COMPANY", contracts: 50, sub_vendor_rows: 0 }],
    contracts: 50,
    first_fiscal_year: 2014,
    last_fiscal_year: 2026,
    by_stratum: [{ stratum: "standard", document_code: "CTR", contracts: 50, current_usd: "50000.00" }],
    by_agency: [{ agency: "Department of Transportation", contracts: 50, standard_contracts: 50, standard_usd: "50000.00", standard_child_order_usd: "0.00" }],
    by_award_method: [{ award_method: "Competitive Sealed Bid", contracts: 50 }],
    by_fiscal_year: [{ fiscal_year: 2026, contracts: 50, standard_contracts: 50, standard_usd: "50000.00", standard_child_order_usd: "0.00" }],
    current_above_original: [],
    registration_timing: { contracts: 50, with_both_dates: 50, over_30_days: 0, over_90_days: 0, over_365_days: 0, after_end_date: 0, pool_contracts_not_read: 0 },
    as_subcontractor: null,
    contracts_list_cut: false,
    contract_list: contract_list,
  };
}

function vendorRecord(vendor, header) {
  return {
    slug: vendorContractSlug(vendor.name),
    ...vendor,
    contracts_listed: vendor.contract_list.length,
  };
}

/** Files of the published vendor contract record, including a withheld name that must not be served. */
export function vendorContractRecordFiles({ large = false } = {}) {
  const vendors = [...SLICE.vendors];
  if (large) vendors.push(largestContractVendor());
  vendors.push({
    name: "N/A (PRIVACY/SECURITY)",
    name_withheld: true,
    names: [{ name: "N/A (PRIVACY/SECURITY)", contracts: 1, sub_vendor_rows: 0 }],
    contracts: 1,
    first_fiscal_year: 2012,
    last_fiscal_year: 2012,
    by_stratum: [],
    by_agency: [],
    by_award_method: [],
    by_fiscal_year: [],
    current_above_original: [],
    registration_timing: { contracts: 0, with_both_dates: 0, over_30_days: 0, over_90_days: 0, over_365_days: 0, after_end_date: 0, pool_contracts_not_read: 0 },
    as_subcontractor: null,
    contracts_list_cut: false,
    contract_list: [],
  });
  const header = {
    schema: "cityscroll.vendor_contract_record_shard.v1",
    build_commit: "c".repeat(40),
    measure: "registered_contract_amount",
    source: { name: "Checkbook NYC", url: "https://www.checkbooknyc.com/" },
    read_at: SLICE.read_at,
    fiscal_years: SLICE.fiscal_years,
    does_not_show: SLICE.does_not_show,
    contract_columns: COLUMNS,
  };
  const compiled = {};
  for (const vendor of vendors) compiled[vendorContractKey(vendor.name)] = { ...header, ...vendorRecord(vendor) };
  // Header fields live on the shard, not repeated inside each vendor, matching the published layout.
  const shards = {};
  for (const [key, vendor] of Object.entries(compiled)) {
    const { schema, build_commit, measure, source, read_at, fiscal_years, does_not_show, contract_columns, ...body } = vendor;
    const id = sha(key).slice(0, 2);
    shards[id] = shards[id] || { ...header, vendors: {} };
    shards[id].vendors[key] = body;
  }
  const findable = vendors.filter((vendor) => !vendor.name_withheld);
  const names = {
    schema: "cityscroll.vendor_contract_record_names.v1",
    build_commit: header.build_commit,
    source: header.source,
    read_at: SLICE.read_at,
    columns: ["name", "contracts", "first_fiscal_year", "last_fiscal_year", "sub_vendor_rows"],
    vendors: findable
      .sort((left, right) => right.contracts - left.contracts || left.name.localeCompare(right.name))
      .map((vendor) => [vendor.name, vendor.contracts, vendor.first_fiscal_year, vendor.last_fiscal_year, vendor.as_subcontractor?.rows ?? 0]),
  };
  const stems = {};
  for (const vendor of findable) {
    const stem = vendorStemMatchKey(vendor.name);
    if (stem.length < 3) continue;
    const id = sha(stem)[0];
    stems[id] = stems[id] || { schema: "cityscroll.vendor_contract_record_stems.v1", build_commit: header.build_commit, stems: {} };
    stems[id].stems[stem] = stems[id].stems[stem] || [];
    stems[id].stems[stem].push(vendorContractSlug(vendor.name));
  }
  const index = {
    schema: "cityscroll.vendor_contract_record_index.v1",
    build_commit: header.build_commit,
    measure: "registered_contract_amount",
    source: header.source,
    read_at: SLICE.read_at,
    fiscal_years: SLICE.fiscal_years,
    does_not_show: SLICE.does_not_show,
    capture: { fiscal_years: SLICE.fiscal_years, read_at: SLICE.read_at },
    contracts: findable.reduce((total, vendor) => total + vendor.contracts, 0),
    vendors: { vendors: vendors.length },
  };
  const files = {
    "vendor-contract-record/index.json": index,
    "vendor-contract-record/names.json": names,
  };
  for (const [id, document] of Object.entries(shards)) files[`vendor-contract-record/shards/${id}.json`] = document;
  for (const id of "0123456789abcdef") {
    files[`vendor-contract-record/stems/${id}.json`] = stems[id] || { schema: "cityscroll.vendor_contract_record_stems.v1", build_commit: header.build_commit, stems: {} };
  }
  return files;
}

/** A data store that holds the payment slice and, when asked, the contract record slice. */
export function vendorContractDataPlane(options = {}) {
  const { contractRecords = true, large = false, ...rest } = options;
  const files = { ...(rest.files || {}) };
  if (contractRecords) Object.assign(files, vendorContractRecordFiles({ large }));
  return vendorPaymentsDataPlane({ ...rest, files });
}

export { CHANNEL_SCHEMA };
