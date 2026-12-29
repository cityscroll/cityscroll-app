/**
 * Every company the City has paid or that holds a published contract record,
 * as People and organizations vendor rows.
 *
 * The committed read model names only the vendors with the most awards at each
 * agency. A company outside that list still has a vendor page, so it is found
 * here from the payment totals and the contract index. One row stands for one
 * company name with its legal suffix set aside, the same rule as the vendor
 * page's address.
 */
import { matchesOrganizationQuery } from "../../../capabilities/people_organizations_provider.mjs";
import { vendorStem, vendorStemMatchKey } from "../../../site/vendor_stem.mjs";
import { fetchPayeeNames } from "./vendor_payments.mjs";

const PREFIX = "vendor:stem:";
const CONTRACTS_TTL_MS = 10 * 60_000;

const usd = (amount) => {
  const [whole, cents] = amount.replace("-", "").split(".");
  return `${amount.startsWith("-") ? "-" : ""}$${BigInt(whole).toLocaleString("en-US")}.${cents}`;
};
const searchable = (name) => `${name} ${name.replace(/[^\p{L}\p{N}\s]+/gu, "")} ${name.replace(/[^\p{L}\p{N}]+/gu, " ")} vendor`.toLocaleLowerCase();

export function vendorKeyOfRef(ref) {
  const stem = String(ref || "").startsWith(PREFIX) ? String(ref).slice(PREFIX.length) : "";
  try {
    return vendorStemMatchKey(decodeURIComponent(stem));
  } catch {
    return vendorStemMatchKey(stem);
  }
}

let heldContracts = null;
let heldPayees = null;

async function contractCounts(env, read) {
  if (heldContracts?.read === read && heldContracts.expires > Date.now()) return heldContracts.byKey;
  const byKey = new Map();
  for (const { vendor } of await read(env)) {
    const key = vendorStemMatchKey(vendor);
    const held = byKey.get(key);
    if (held) held.count += 1;
    else if (key) byKey.set(key, { name: vendor.toUpperCase(), count: 1 });
  }
  heldContracts = { read, byKey, expires: Date.now() + CONTRACTS_TTL_MS };
  return byKey;
}

function payeesByKey(names) {
  if (heldPayees?.rows === names.rows) return heldPayees.byKey;
  const byKey = new Map();
  for (const row of names.rows) {
    const key = vendorStemMatchKey(row[0]);
    if (!key) continue;
    const held = byKey.get(key);
    if (held) held.push(row);
    else byKey.set(key, [row]);
  }
  heldPayees = { rows: names.rows, byKey };
  return byKey;
}

async function settle(read, label) {
  try {
    return await read();
  } catch (error) {
    console.error(`vendor rows without ${label}:`, String(error?.message || error));
    return null;
  }
}

/** What is known of each company: `find(key)`, `rows(query, known)` and a coverage note. */
export async function readVendorDirectorySources(env, readContractEntries) {
  const [names, contracts] = await Promise.all([
    settle(() => fetchPayeeNames(env), "payments"),
    settle(() => contractCounts(env, readContractEntries), "contracts"),
  ]);
  const payees = names ? payeesByKey(names) : new Map();
  const held = contracts || new Map();

  function facts(key) {
    const rows = payees.get(key);
    const contract = held.get(key);
    if (!rows && !contract) return null;
    const payee = rows && names.payee(rows[0]);
    const year = payee && (payee.by_year.find((candidate) => candidate.complete) || payee.by_year[0]);
    return {
      name: payee?.name || contract.name,
      fields: {
        ...(year ? { payments: { measure: "money_paid", payee: payee.name, ...year, ...(rows.length > 1 ? { other_payee_names: rows.length - 1 } : {}) } } : {}),
        ...(contract ? { contract_record_count: contract.count } : {}),
      },
      detail: [
        year && `City paid ${usd(year.amount_usd)} in fiscal ${year.fiscal_year}${year.complete ? "" : " so far"}`,
        contract && `${contract.count.toLocaleString("en-US")} contract ${contract.count === 1 ? "record" : "records"}`,
      ].filter(Boolean).join(" · "),
    };
  }

  return {
    /** Adds what is known of the company to a row the read model already holds. */
    describe(row) {
      const known = row?.kind === "vendor" && !row.payments && !row.contract_record_count ? facts(vendorKeyOfRef(row.entity_ref || row.id)) : null;
      return known ? { ...row, ...known.fields, detail: [row.detail, known.detail].filter(Boolean).join(" · ") } : row;
    },
    /** Companies the read model leaves out: paid companies by amount, then companies with contract records only. */
    rows(query, listed) {
      const found = [];
      for (const key of [...payees.keys(), ...[...held.keys()].filter((candidate) => !payees.has(candidate)).sort()]) {
        if (listed.has(key)) continue;
        const text = [...(payees.get(key) || []).map((row) => row[0]), held.get(key)?.name].filter(Boolean).map(searchable).join(" ");
        if (!matchesOrganizationQuery(text, query)) continue;
        found.push(vendorRow(facts(key), text));
      }
      return found;
    },
    get(key) {
      const known = facts(key);
      return known && vendorRow(known, "");
    },
    coverage: {
      payments: names ? { state: "published", payee_names: names.rows.length, fiscal_years: names.years.map(({ fiscal_year, complete, read_at }) => ({ fiscal_year, complete, read_at })) } : { state: "unknown" },
      contracts: contracts ? { state: "published", vendor_names: contracts.size } : { state: "unknown" },
      amounts: "payments is money the City paid in the fiscal year named. It is not contract value.",
    },
  };
}

function vendorRow({ name, fields, detail }, searchText) {
  const id = `${PREFIX}${encodeURIComponent(vendorStem(name))}`;
  return {
    kind: "vendor",
    id,
    label: name,
    href: `/vendors/${id.slice(PREFIX.length)}/`,
    entity_ref: id,
    relation_state: "published",
    detail,
    institution: "vendor",
    institution_label: "Vendor",
    institution_context: "Paid by the City or named on a contract record",
    agency_ids: [],
    ...fields,
    search_text: searchText,
  };
}
