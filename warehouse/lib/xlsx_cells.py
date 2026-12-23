"""Read the stored cell values of an XLSX workbook, standard library only.

A value is the string the file stores: a shared or inline string, a number as
written, or the cached result of a formula. A date is therefore its serial
number, and a formula saved without a cached result is an empty cell. Merged
cells are not expanded. Hidden sheets are read and marked.
"""

from __future__ import annotations

import io
import json
import posixpath
import re
import zipfile
import zlib
from contextlib import contextmanager
from typing import Any, BinaryIO, Callable, Iterator, NamedTuple
from xml.etree import ElementTree as ET
from xml.parsers import expat

# A bid sheet is tens of kilobytes. These bound a hostile or exported file; a
# sheet that reaches one is marked truncated, and too large an archive is refused.
MAX_UNPACKED_BYTES = 256 * 1024 * 1024
MAX_ROWS_PER_SHEET = 50_000
MAX_CELLS_PER_ROW = 1_000
MAX_CELLS_PER_WORKBOOK = 2_000_000  # each row counts as one more

XLSX_ROWS = 1_048_576
XLSX_COLUMNS = 16_384
RELATIONSHIP_ID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
STRICT_RELATIONSHIP_ID = "{http://purl.oclc.org/ooxml/officeDocument/relationships}id"


class WorkbookError(ValueError):
    """A workbook this reader refuses; the message is the reason code."""


class Sheet(NamedTuple):
    name: str
    hidden: bool
    # Yields (row number, values by column position) for each row the file stores.
    stored_rows: Callable[[], Iterator[tuple[int, list[str]]]]


def _open_part(archive: zipfile.ZipFile, name: str) -> BinaryIO:
    """Open one XML part, refusing a document type declaration (where entities are defined)."""
    root_seen = False

    def refuse(*_: object) -> None:
        raise WorkbookError("document_type_declaration")

    def root(*_: object) -> None:
        nonlocal root_seen
        root_seen = True

    parser = expat.ParserCreate()
    parser.StartDoctypeDeclHandler = refuse
    parser.StartElementHandler = root
    with archive.open(name) as part:
        while not root_seen and (chunk := part.read(4096)):
            parser.Parse(chunk, False)
    return archive.open(name)


def _parse_part(archive: zipfile.ZipFile, name: str) -> ET.Element:
    with _open_part(archive, name) as part:
        return ET.parse(part).getroot()


def _rich_text(node: ET.Element | None) -> str:
    """Text of a string item or inline string, without phonetic guides."""
    if node is None:
        return ""
    return "".join(text.text or "" for text in (*node.findall("{*}t"), *node.findall("{*}r/{*}t")))


def _cell_value(cell: ET.Element, shared: list[str]) -> str:
    kind = cell.get("t")
    if kind == "inlineStr":
        return _rich_text(cell.find("{*}is"))
    value = cell.findtext("{*}v") or ""
    if kind != "s" or not value:
        return value
    if not value.isdigit():
        raise ValueError("shared string index")
    return shared[int(value)]


def _column(reference: str | None, previous: int) -> int:
    """1-based column of a cell; a cell without a reference follows the one before it."""
    if reference is None:
        return previous + 1
    letters = re.match(r"[A-Z]{1,3}(?=\d)", reference)
    if letters is None:
        raise ValueError("cell reference")
    column = 0
    for letter in letters.group():
        column = column * 26 + ord(letter) - 64
    if not previous < column <= XLSX_COLUMNS:
        raise ValueError("cell order")
    return column


def _stored_rows(archive: zipfile.ZipFile, target: str, shared: list[str]) -> Iterator[tuple[int, list[str]]]:
    number = 0
    with _open_part(archive, target) as part:
        for _, element in ET.iterparse(part):
            if not element.tag.endswith("}row"):
                continue
            stored = int(element.get("r") or number + 1)
            if not number < stored <= XLSX_ROWS:
                raise ValueError("row order")
            number = stored
            values: list[str] = []
            for cell in element.findall("{*}c"):
                column = _column(cell.get("r"), len(values))
                values.extend([""] * (column - 1 - len(values)))
                values.append(_cell_value(cell, shared))
            element.clear()
            yield number, values


@contextmanager
def open_workbook(source: Any, *, max_unpacked_bytes: int = MAX_UNPACKED_BYTES) -> Iterator[list[Sheet]]:
    """The sheets of one workbook, in workbook order. `source` is a path or a binary file."""
    with zipfile.ZipFile(source) as archive:
        if sum(entry.file_size for entry in archive.infolist()) > max_unpacked_bytes:
            raise WorkbookError("unpacked_size_exceeded")
        shared: list[str] = []
        if "xl/sharedStrings.xml" in archive.namelist():
            shared = [_rich_text(item) for item in _parse_part(archive, "xl/sharedStrings.xml").findall("{*}si")]
        targets = {item.get("Id"): item.get("Target", "") for item in _parse_part(archive, "xl/_rels/workbook.xml.rels")}
        sheets = []
        for sheet in _parse_part(archive, "xl/workbook.xml").findall("{*}sheets/{*}sheet"):
            target = targets[sheet.get(RELATIONSHIP_ID) or sheet.get(STRICT_RELATIONSHIP_ID)].lstrip("/")
            if not target.startswith("xl/"):
                target = f"xl/{target}"
            sheets.append(Sheet(
                name=sheet.get("name", ""),
                hidden=sheet.get("state") in ("hidden", "veryHidden"),
                stored_rows=lambda target=target: _stored_rows(archive, target, shared),
            ))
        yield sheets


def _sheet_grid(sheet: Sheet, max_rows: int, max_cells_per_row: int, max_cells: int) -> tuple[list[list[str]], bool, int]:
    """Rows and columns by position up to the last value, whether a value was cut, and cells kept."""
    grid: list[list[str]] = []
    truncated = False
    used = 0
    for number, values in sheet.stored_rows():
        while values and not values[-1]:
            values.pop()
        if not values:
            continue
        if len(values) > max_cells_per_row:
            truncated = True
            del values[max_cells_per_row:]
        cost = number - len(grid) + len(values)
        if number > max_rows or used + cost > max_cells:
            truncated = True
            break
        used += cost
        grid.extend([] for _ in range(number - 1 - len(grid)))
        grid.append(values)
    return grid, truncated, used


def read_workbook(
    data: bytes,
    *,
    max_unpacked_bytes: int = MAX_UNPACKED_BYTES,
    max_rows: int = MAX_ROWS_PER_SHEET,
    max_cells_per_row: int = MAX_CELLS_PER_ROW,
    max_cells: int = MAX_CELLS_PER_WORKBOOK,
) -> dict[str, Any]:
    """Every sheet as a grid of strings, or the reason the workbook could not be read."""
    sheets: list[dict[str, Any]] = []
    try:
        with open_workbook(io.BytesIO(data), max_unpacked_bytes=max_unpacked_bytes) as workbook:
            for index, sheet in enumerate(workbook, 1):
                rows, truncated, used = _sheet_grid(sheet, max_rows, max_cells_per_row, max_cells)
                max_cells -= used
                sheets.append({
                    "index": index,
                    "name": sheet.name,
                    "hidden": sheet.hidden,
                    "row_count": len(rows),
                    "column_count": max(map(len, rows), default=0),
                    "rows": rows,
                    "truncated": truncated,
                })
    except WorkbookError as error:
        return {"status": "extract_failed", "reason": str(error), "sheets": []}
    except (
        zipfile.BadZipFile, zlib.error, ET.ParseError, expat.ExpatError, EOFError,
        LookupError, NotImplementedError, RuntimeError, ValueError,
    ) as error:
        return {"status": "extract_failed", "reason": f"workbook_unreadable:{type(error).__name__}", "sheets": []}
    if not any(sheet["rows"] or sheet["truncated"] for sheet in sheets):
        return {"status": "extract_failed", "reason": "workbook_has_no_cells", "sheets": []}
    return {"status": "ok", "reason": None, "sheets": sheets}


# Council expense workbooks store tax identifiers as numbers with a printed
# zero mask. The shared cell reader returns the stored number; this helper
# restores the mask for the first worksheet only.
_COUNCIL_MAIN = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
_COUNCIL_REL = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"


def _council_text(item):
    if item is None:
        return ""
    return "".join(
        node.text or ""
        for node in item.findall(_COUNCIL_MAIN + "t") + item.findall(f"{_COUNCIL_MAIN}r/{_COUNCIL_MAIN}t")
    )


def _council_first_sheet(archive):
    workbook = ET.fromstring(archive.read("xl/workbook.xml"))
    sheet = workbook.find(f"{_COUNCIL_MAIN}sheets/{_COUNCIL_MAIN}sheet")
    rel_id = sheet.attrib[_COUNCIL_REL + "id"]
    rels = ET.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
    relationship = next(rel for rel in rels if rel.get("Id") == rel_id)
    if not relationship.get("Type", "").endswith("/worksheet"):
        raise ValueError("first sheet is not a worksheet")
    target = relationship.attrib["Target"]
    member = target.lstrip("/") if target.startswith("/") else posixpath.join("xl", target)
    return sheet.attrib["name"], ET.fromstring(archive.read(posixpath.normpath(member)))


def _council_zero_masks(archive):
    if "xl/styles.xml" not in archive.namelist():
        return {}
    styles = ET.fromstring(archive.read("xl/styles.xml"))
    widths = {
        fmt.attrib["numFmtId"]: len(fmt.attrib["formatCode"])
        for fmt in styles.findall(f"{_COUNCIL_MAIN}numFmts/{_COUNCIL_MAIN}numFmt")
        if re.fullmatch(r"0{2,}", fmt.attrib["formatCode"])
    }
    return {
        str(i): widths[style.get("numFmtId")]
        for i, style in enumerate(styles.findall(f"{_COUNCIL_MAIN}cellXfs/{_COUNCIL_MAIN}xf"))
        if style.get("numFmtId") in widths
    }


def worksheet_rows(path, max_expanded_bytes=64 * 1024 * 1024):
    """Yield the first sheet title, then (row number, column letter to text)."""
    with zipfile.ZipFile(path) as archive:
        if sum(entry.file_size for entry in archive.infolist()) > max_expanded_bytes:
            raise ValueError("expanded workbook exceeds size limit")
        shared = []
        if "xl/sharedStrings.xml" in archive.namelist():
            shared = [
                _council_text(item)
                for item in ET.fromstring(archive.read("xl/sharedStrings.xml"))
            ]
        masks = _council_zero_masks(archive)
        title, sheet = _council_first_sheet(archive)
    yield title
    for row in sheet.findall(f"{_COUNCIL_MAIN}sheetData/{_COUNCIL_MAIN}row"):
        values = {}
        for cell in row.findall(_COUNCIL_MAIN + "c"):
            column = re.sub(r"\d+$", "", cell.attrib["r"])
            value = cell.findtext(_COUNCIL_MAIN + "v")
            kind = cell.get("t")
            if kind == "s":
                value = shared[int(value)]
            elif kind == "inlineStr":
                value = _council_text(cell.find(_COUNCIL_MAIN + "is"))
            elif kind in (None, "n") and value and value.isascii() and value.isdecimal():
                value = value.zfill(masks.get(cell.get("s"), 0))
            values[column] = value
        yield int(row.attrib["r"]), values


if __name__ == "__main__":
    import argparse
    import sys

    cli = argparse.ArgumentParser(description="Read the cells of one XLSX workbook from stdin as JSON")
    cli.add_argument("--max-unpacked-bytes", type=int, default=MAX_UNPACKED_BYTES)
    cli.add_argument("--max-rows", type=int, default=MAX_ROWS_PER_SHEET)
    cli.add_argument("--max-cells-per-row", type=int, default=MAX_CELLS_PER_ROW)
    cli.add_argument("--max-cells", type=int, default=MAX_CELLS_PER_WORKBOOK)
    json.dump(read_workbook(sys.stdin.buffer.read(), **vars(cli.parse_args())), sys.stdout)
