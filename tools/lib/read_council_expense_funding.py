"""Read the first Council expense funding worksheet without changing its printed labels."""

import json
import sys
from decimal import Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "warehouse" / "lib"))
from xlsx_cells import worksheet_rows  # noqa: E402

FIELDS = {
    "MOCS ID#": "mocs_id",
    "Fiscal Year": "fiscal_year",
    "Source": "source",
    "Council Member": "council_member",
    "Legal Name": "legal_name",
    "Tax ID": "tax_id",
    "Status": "status",
    "Amount": "amount",
    "Agency": "agency",
    "Program Name": "program_name",
    "Purpose of Funds": "purpose",
    "Fiscal Conduit": "fiscal_conduit",
    "Fiscal Conduit EIN": "fiscal_conduit_tax_id",
}

def read_workbook(path, fiscal_year):
    worksheet = worksheet_rows(path)
    title = next(worksheet)
    _, headers = next(worksheet)
    columns = {}
    for col, header in headers.items():
        if header not in FIELDS:
            continue
        if header in columns:
            raise ValueError(f"duplicate column {header}")
        columns[header] = col
    missing = set(FIELDS) - set(columns)
    legacy_missing_mocs = missing == {"MOCS ID#"} and fiscal_year in {2022, 2023}
    if missing and not legacy_missing_mocs:
        raise ValueError(f"missing header(s): {', '.join(sorted(missing))}")

    rows = []
    footer_rows = 0
    for source_row, values in worksheet:
        row = {field: values.get(columns.get(header)) for header, field in FIELDS.items()}
        if not any(value not in (None, "") for value in values.values()):
            continue
        if not row["fiscal_year"] and not any(row[field] for field in ("mocs_id", "source", "legal_name", "tax_id", "status", "agency", "council_member")):
            # The publisher's accounting notes sit below the award table.
            footer_rows += 1
            continue
        if row["fiscal_year"] != str(fiscal_year):
            raise ValueError(f"worksheet row {source_row} has an unexpected fiscal year")
        if footer_rows:
            raise ValueError(f"worksheet row {source_row} follows the accounting footer")
        amount = row.pop("amount")
        cents = None
        if amount is not None and amount.strip():
            scaled = Decimal(amount) * 100
            if not scaled.is_finite() or scaled != scaled.to_integral_value() or abs(scaled) > 2**53 - 1:
                raise ValueError(f"worksheet row {source_row} has an invalid dollar amount")
            cents = int(scaled)
        rows.append({**row, "fiscal_year": fiscal_year, "source_row": source_row, "amount_cents": cents})
    if not rows:
        raise ValueError("worksheet contains no awards")
    return {"worksheet": title, "rows": rows, "footer_rows": footer_rows, "missing_mocs_id_column": legacy_missing_mocs}


if __name__ == "__main__":
    try:
        json.dump(read_workbook(sys.argv[1], int(sys.argv[2])), sys.stdout, ensure_ascii=True)
    except (ValueError, KeyError, TypeError, ArithmeticError, StopIteration, OSError) as error:
        sys.exit(str(error) or "invalid or empty XLSX worksheet")
