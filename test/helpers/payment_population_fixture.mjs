import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  CHECKBOOK_CONTRACT_SPENDING_CATEGORY,
  PAYMENT_POPULATION_CONTRACT,
  PAYMENT_POPULATION_SOURCE_SYSTEM,
  SOURCE_FIELDS,
  groupPaymentsByAgency,
  normalizeCheckbookPaymentRows,
  parseCheckbookPaymentTransactions,
  reconcilePaymentPartition,
  sha256Json,
} from "../../warehouse/lib/checkbook_payment_population.mjs";

const CSV_FIELDS = [
  "transaction_id",
  "source_system",
  "fiscal_year",
  "issue_date",
  "agency",
  "payee_name",
  "contract_id",
  "spending_category",
  "check_amount",
  "document_id",
  "expense_category",
  "department",
  "budget_code",
  "capital_project",
  "industry",
  "mwbe_category",
  "sub_vendor",
  "associated_prime_vendor",
  "sub_contract_reference_id",
  "mocs_registered",
  "woman_owned_business",
  "emerging_business",
  "is_reversal",
  "source_fields_json",
];

function csvCell(value) {
  const text = value == null ? "" : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** Materialize a Checkbook payment fixture (collector.json) into normalized CSV + receipt without spawning a collector CLI. */
export function stagePaymentPopulationFixture({
  fixturePath,
  fiscalYears = [2026],
  pageSize = 1000,
  outputPath,
  receiptPath,
  acquisitionMode = "fixture",
  pulledAt = null,
}) {
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
  const observedAt = pulledAt || fixture.observed_at || "2026-08-26T00:00:00.000Z";
  const allNormalized = [];
  const partitions = [];
  const pageManifest = [];
  let sourceXmlRows = 0;
  let sourceNetCheckAmount = 0;

  for (const year of fiscalYears) {
    const matchingKeys = Object.keys(fixture.pages || {})
      .filter((key) => key.startsWith(`fy${year}:`))
      .sort((a, b) => Number(a.split(":")[1]) - Number(b.split(":")[1]));
    const yearSourceRows = [];
    let recordCount = 0;
    for (const key of matchingKeys) {
      const xml = fixture.pages[key];
      const countMatch = /<record_count>\s*(\d+)\s*<\/record_count>/i.exec(xml);
      if (countMatch) recordCount = Number(countMatch[1]);
      const parsed = parseCheckbookPaymentTransactions(xml);
      yearSourceRows.push(...parsed);
      pageManifest.push({ key, fiscal_year: year, rows: parsed.length, fetched_at: observedAt });
    }
    const normalized = normalizeCheckbookPaymentRows(yearSourceRows, { fiscalYear: year });
    const rec = reconcilePaymentPartition({
      sourceRecordCount: recordCount || yearSourceRows.length,
      sourceRows: yearSourceRows,
      normalizedRows: normalized.rows,
    });
    allNormalized.push(...normalized.rows);
    sourceXmlRows += yearSourceRows.length;
    sourceNetCheckAmount = Math.round((sourceNetCheckAmount + rec.source_net_check_amount) * 100) / 100;
    partitions.push({
      fiscal_year: year,
      source_record_count: rec.source_record_count,
      source_xml_rows: rec.source_xml_rows,
      normalized_rows: rec.normalized_rows,
      source_net_check_amount: rec.source_net_check_amount,
      normalized_net_check_amount: rec.normalized_net_check_amount,
      reconciled: rec.reconciled,
    });
  }

  const lines = [CSV_FIELDS.join(",")];
  for (const row of allNormalized) {
    lines.push(CSV_FIELDS.map((field) => csvCell(row[field])).join(","));
  }
  const csvText = `${lines.join("\n")}\n`;
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, csvText);
  const csvSha = createHash("sha256").update(csvText).digest("hex");

  const normalizedNet = Math.round(
    allNormalized.reduce((sum, row) => sum + (Number.isFinite(row.check_amount) ? row.check_amount : 0), 0) * 100,
  ) / 100;
  const uniqueIds = new Set(allNormalized.map((row) => row.transaction_id)).size;
  const reversalRows = allNormalized.filter((row) => row.is_reversal).length;
  const nullAmountRows = allNormalized.filter((row) => !Number.isFinite(row.check_amount)).length;

  const reconciliation = {
    partitions,
    source_xml_rows: sourceXmlRows,
    normalized_rows: allNormalized.length,
    source_net_check_amount: sourceNetCheckAmount,
    normalized_net_check_amount: normalizedNet,
    reconciled: partitions.every((part) => part.reconciled)
      && sourceXmlRows === allNormalized.length
      && sourceNetCheckAmount === normalizedNet,
  };

  const receipt = {
    schema: "cityscroll.checkbook_payment_population_receipt.v1",
    status: reconciliation.reconciled ? "complete" : "failed_reconciliation",
    failure_state: reconciliation.reconciled ? null : { message: "source and normalized payment totals did not reconcile" },
    population_contract: {
      id: PAYMENT_POPULATION_CONTRACT,
      name: "Checkbook citywide contract-spending payments by fiscal year",
      source_system: PAYMENT_POPULATION_SOURCE_SYSTEM,
      source_population: "Checkbook Spending API rows filtered by fiscal_year and spending_category=c",
      fiscal_years: fiscalYears,
      scope: "Citywide agencies; contract-spending category only; not a contract-ID sample",
    },
    source: {
      publisher: "Office of the New York City Comptroller",
      acquisition_mode: acquisitionMode,
      pulled_at: observedAt,
      landing_page: "https://www.checkbooknyc.com/data-feeds/api",
      endpoint: "https://www.checkbooknyc.com/api",
      type_of_data: "Spending",
      spending_category_code: CHECKBOOK_CONTRACT_SPENDING_CATEGORY,
      spending_category_label: "Contracts",
    },
    paging: {
      strategy: "complete fiscal-year partitions; 1-based records_from; fixed page size; record_count stable per partition",
      page_size: pageSize,
      pages: pageManifest.length,
      count_drift_policy: "fail without publishing",
      page_manifest_sha256: sha256Json(pageManifest),
    },
    population: {
      publisher_record_count: partitions.reduce((sum, part) => sum + part.source_record_count, 0),
      source_xml_rows: sourceXmlRows,
      normalized_rows: allNormalized.length,
      unique_transaction_ids: uniqueIds,
      duplicate_transaction_rows: allNormalized.length - uniqueIds,
      reversal_rows: reversalRows,
      null_amount_rows: nullAmountRows,
      agency_grouping: groupPaymentsByAgency(allNormalized),
      by_fiscal_year: partitions,
    },
    reconciliation,
    conversion: {
      csv: { path: outputPath, row_count: allNormalized.length, sha256: csvSha },
      receipt: "warehouse/receipts/proof/checkbook_payment_population_conversion_latest.json",
      source_fields_preserved: SOURCE_FIELDS,
    },
    checksums: { normalized_csv_sha256: csvSha },
  };
  mkdirSync(dirname(receiptPath), { recursive: true });
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  return { receipt, csvSha, rows: allNormalized };
}
