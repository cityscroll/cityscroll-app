"""Read the first Council expense funding worksheet without changing its printed labels."""

import json
import posixpath
import re
import sys
import xml.etree.ElementTree as ET
import zipfile
from decimal import Decimal

MAIN = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
DOC_REL = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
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
MAX_EXPANDED_BYTES = 64 * 1024 * 1024


def text_content(item):
    if item is None:
        return ""
    return "".join(
        node.text or ""
        for node in item.findall(MAIN + "t") + item.findall(f"{MAIN}r/{MAIN}t")
    )


def first_sheet(archive):
    workbook = ET.fromstring(archive.read("xl/workbook.xml"))
    sheet = workbook.find(f"{MAIN}sheets/{MAIN}sheet")
    rel_id = sheet.attrib[DOC_REL + "id"]
    rels = ET.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
    relationship = next(rel for rel in rels if rel.get("Id") == rel_id)
    if not relationship.get("Type", "").endswith("/worksheet"):
        raise ValueError("first sheet is not a worksheet")
    target = relationship.attrib["Target"]
    member = target.lstrip("/") if target.startswith("/") else posixpath.join("xl", target)
    return sheet.attrib["name"], ET.fromstring(archive.read(posixpath.normpath(member)))


def zero_masks(archive):
    if "xl/styles.xml" not in archive.namelist():
        return {}
    styles = ET.fromstring(archive.read("xl/styles.xml"))
    widths = {
        fmt.attrib["numFmtId"]: len(fmt.attrib["formatCode"])
        for fmt in styles.findall(f"{MAIN}numFmts/{MAIN}numFmt")
        if re.fullmatch(r"0{2,}", fmt.attrib["formatCode"])
    }
    return {
        str(i): widths[style.get("numFmtId")]
        for i, style in enumerate(styles.findall(f"{MAIN}cellXfs/{MAIN}xf"))
        if style.get("numFmtId") in widths
    }


def worksheet_rows(path):
    with zipfile.ZipFile(path) as archive:
        if sum(entry.file_size for entry in archive.infolist()) > MAX_EXPANDED_BYTES:
            raise ValueError("expanded workbook exceeds size limit")
        shared = []
        if "xl/sharedStrings.xml" in archive.namelist():
            shared = [
                text_content(item)
                for item in ET.fromstring(archive.read("xl/sharedStrings.xml"))
            ]
        masks = zero_masks(archive)
        title, sheet = first_sheet(archive)
    yield title
    for row in sheet.findall(f"{MAIN}sheetData/{MAIN}row"):
        values = {}
        for cell in row.findall(MAIN + "c"):
            column = re.sub(r"\d+$", "", cell.attrib["r"])
            value = cell.findtext(MAIN + "v")
            kind = cell.get("t")
            if kind == "s":
                value = shared[int(value)]
            elif kind == "inlineStr":
                value = text_content(cell.find(MAIN + "is"))
            elif kind in (None, "n") and value and value.isascii() and value.isdecimal():
                value = value.zfill(masks.get(cell.get("s"), 0))
            values[column] = value
        yield int(row.attrib["r"]), values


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
    except (ValueError, KeyError, TypeError, ArithmeticError, StopIteration, ET.ParseError, zipfile.BadZipFile) as error:
        sys.exit(str(error) or "invalid or empty XLSX worksheet")
