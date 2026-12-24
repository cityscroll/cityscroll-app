#!/usr/bin/env python3
"""Write the synthetic documents the document reader conformance kit reads.

Standard library only, and the same bytes on every run and machine: nothing is
compressed, because compressed output depends on the zlib build, and no file
carries a date. The scanned page is block letters drawn into a one-bit image.

Usage: make_document_reader_conformance_fixtures.py [output directory]
"""

from __future__ import annotations

import io
import sys
import zipfile
from pathlib import Path

DEFAULT_OUTPUT = Path(__file__).resolve().parent.parent / "test/fixtures/document-reader-conformance"

# Seven rows of five pixels per letter; only the letters the scanned page uses.
# These words are ones an OCR engine reads reliably at this coarse resolution.
GLYPHS = {
    " ": "00000 00000 00000 00000 00000 00000 00000",
    "A": "01110 10001 10001 11111 10001 10001 10001",
    "C": "01111 10000 10000 10000 10000 10000 01111",
    "E": "11111 10000 10000 11110 10000 10000 11111",
    "G": "01111 10000 10000 10011 10001 10001 01111",
    "I": "11111 00100 00100 00100 00100 00100 11111",
    "L": "10000 10000 10000 10000 10000 10000 11111",
    "O": "01110 10001 10001 10001 10001 10001 01110",
    "P": "11110 10001 10001 11110 10000 10000 10000",
    "R": "11110 10001 10001 11110 10100 10010 10001",
    "S": "01111 10000 10000 01110 00001 00001 11110",
    "T": "11111 00100 00100 00100 00100 00100 00100",
    "U": "10001 10001 10001 10001 10001 10001 01110",
}
GLYPH_ROWS = range(7)
SCALE = 6
MARGIN = 8  # blank glyph pixels around the text
SCAN_COLUMNS = 128  # glyph pixels across the image; a multiple of 8 keeps rows byte-aligned
SCAN_LINES = ("PICTURE TITLE", "TIGER LETTER", "TOTAL REPLIES")


def pixel_row(text: str, row: int) -> bytes:
    """One glyph row of a line of text, widened by SCALE; a set bit is black."""
    dots = "0" * MARGIN + "0".join(GLYPHS[letter].split()[row] for letter in text)
    wide = "".join(dot * SCALE for dot in dots.ljust(SCAN_COLUMNS, "0"))
    return int(wide, 2).to_bytes(len(wide) // 8, "big")


def scan_line(text: str) -> bytes:
    blank = bytes(SCAN_COLUMNS * SCALE // 8) * SCALE * 5
    return b"".join(pixel_row(text, row) * SCALE for row in GLYPH_ROWS) + blank


def scan_image() -> tuple[int, int, bytes]:
    width = SCAN_COLUMNS * SCALE
    top = bytes(width // 8) * SCALE * MARGIN
    pixels = top + b"".join(scan_line(text) for text in SCAN_LINES)
    return width, len(pixels) * 8 // width, pixels


def stream(dictionary: str, body: bytes) -> bytes:
    return f"<< {dictionary} /Length {len(body)} >>\nstream\n".encode() + body + b"\nendstream"


def text_page(lines: list[str]) -> tuple[bytes, bytes | None]:
    shown = "".join(f"({line}) Tj 0 -24 Td " for line in lines)
    return f"BT /F1 14 Tf 72 700 Td {shown}ET".encode(), None


def scanned_page() -> tuple[bytes, bytes | None]:
    width, height, pixels = scan_image()
    image = stream(
        f"/Type /XObject /Subtype /Image /Width {width} /Height {height}"
        " /ColorSpace /DeviceGray /BitsPerComponent 1 /Decode [1 0]",
        pixels,
    )
    return f"q 468 0 0 {468 * height // width} 72 400 cm /Im1 Do Q".encode(), image


def page_objects(first: int, content: bytes, image: bytes | None) -> list[bytes]:
    """The content stream, image (null for a text page) and page object of one page."""
    resources = f"/XObject << /Im1 {first + 1} 0 R >>" if image else "/Font << /F1 1 0 R >>"
    page = (
        f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {first} 0 R"
        f" /Resources << {resources} >> >>"
    )
    return [stream("", content), image or b"null", page.encode()]


def pdf(pages: list[tuple[bytes, bytes | None]]) -> bytes:
    """One PDF. Object 1 is the font, 2 the page tree, 3 the catalog, then three per page."""
    kids = " ".join(f"{6 + 3 * index} 0 R" for index in range(len(pages)))
    objects = [
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        f"<< /Type /Pages /Kids [{kids}] /Count {len(pages)} >>".encode(),
        b"<< /Type /Catalog /Pages 2 0 R >>",
        *sum((page_objects(4 + 3 * index, *page) for index, page in enumerate(pages)), []),
    ]
    blocks = [b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n"]
    blocks += [f"{number} 0 obj\n".encode() + body + b"\nendobj\n" for number, body in enumerate(objects, 1)]
    offsets = [sum(map(len, blocks[:number])) for number in range(1, len(blocks))]
    xref = "".join(f"{offset:010d} 00000 n \n" for offset in offsets)
    trailer = (
        f"xref\n0 {len(blocks)}\n0000000000 65535 f \n{xref}"
        f"trailer\n<< /Size {len(blocks)} /Root 3 0 R >>\nstartxref\n{sum(map(len, blocks))}\n%%EOF\n"
    )
    return b"".join(blocks) + trailer.encode()


def package(parts: dict[str, str]) -> bytes:
    """A stored (uncompressed) ZIP with fixed entry dates."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_STORED) as archive:
        for name, text in parts.items():
            entry = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            entry.create_system = 0
            archive.writestr(entry, '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' + text)
    return buffer.getvalue()


OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PACKAGE = "http://schemas.openxmlformats.org/package/2006"
MIME = "application/vnd.openxmlformats-officedocument"


def content_types(overrides: dict[str, str]) -> str:
    listed = "".join(f'<Override PartName="{part}" ContentType="{MIME}.{kind}+xml"/>' for part, kind in overrides.items())
    return (
        f'<Types xmlns="{PACKAGE}/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        f'<Default Extension="xml" ContentType="application/xml"/>{listed}</Types>'
    )


def relationships(targets: list[tuple[str, str]]) -> str:
    listed = "".join(
        f'<Relationship Id="rId{number}" Type="{OFFICE}/{kind}" Target="{target}"/>'
        for number, (kind, target) in enumerate(targets, 1)
    )
    return f'<Relationships xmlns="{PACKAGE}/relationships">{listed}</Relationships>'


def paragraph(text: str) -> str:
    return f"<w:p><w:r><w:t>{text}</w:t></w:r></w:p>"


def word_table(rows: list[list[str]]) -> str:
    return "<w:tbl>" + "".join(
        "<w:tr>" + "".join(f"<w:tc>{paragraph(text)}</w:tc>" for text in row) + "</w:tr>" for row in rows
    ) + "</w:tbl>"


def docx(paragraphs: list[str], table: list[list[str]] | None = None) -> bytes:
    body = "".join(map(paragraph, paragraphs)) + (word_table(table) if table else "")
    return package({
        "[Content_Types].xml": content_types({"/word/document.xml": "wordprocessingml.document.main"}),
        "_rels/.rels": relationships([("officeDocument", "word/document.xml")]),
        "word/document.xml": (
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            f"<w:body>{body}</w:body></w:document>"
        ),
    })


def cell(reference: str, value: str | int) -> str:
    if isinstance(value, int):
        return f'<c r="{reference}"><v>{value}</v></c>'
    return f'<c r="{reference}" t="inlineStr"><is><t>{value}</t></is></c>'


def sheet_row(number: int, values: list[str | int]) -> str:
    return f'<row r="{number}">' + "".join(cell(f"{'ABC'[at]}{number}", value) for at, value in enumerate(values)) + "</row>"


SHEET = '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'


def worksheet(rows: list[list[str | int]]) -> str:
    return SHEET + "".join(sheet_row(number, values) for number, values in enumerate(rows, 1)) + "</sheetData></worksheet>"


def xlsx(first: list[list[str | int]], second: list[list[str | int]]) -> bytes:
    """A workbook with a visible sheet named Items and a hidden sheet named Notes."""
    return package({
        "[Content_Types].xml": content_types({
            "/xl/workbook.xml": "spreadsheetml.sheet.main",
            "/xl/worksheets/sheet1.xml": "spreadsheetml.worksheet",
            "/xl/worksheets/sheet2.xml": "spreadsheetml.worksheet",
        }),
        "_rels/.rels": relationships([("officeDocument", "xl/workbook.xml")]),
        "xl/workbook.xml": (
            f'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="{OFFICE}"><sheets>'
            '<sheet name="Items" sheetId="1" r:id="rId1"/>'
            '<sheet name="Notes" sheetId="2" state="hidden" r:id="rId2"/></sheets></workbook>'
        ),
        "xl/_rels/workbook.xml.rels": relationships([
            ("worksheet", "worksheets/sheet1.xml"), ("worksheet", "worksheets/sheet2.xml"),
        ]),
        "xl/worksheets/sheet1.xml": worksheet(first),
        "xl/worksheets/sheet2.xml": worksheet(second),
    })


def documents() -> dict[str, bytes]:
    page_one = text_page(["CONFORMANCE PAGE ONE ALPHA", "This page has a text layer."])
    page_two = text_page(["CONFORMANCE PAGE TWO OMEGA", "This page has a text layer too."])
    text_pdf = pdf([page_one, page_two])
    return {
        "text-two-pages.pdf": text_pdf,
        "scanned-page.pdf": pdf([scanned_page()]),
        "mixed-text-and-scan.pdf": pdf([page_one, scanned_page()]),
        # Cut inside the font object: no page survives for any parser to recover.
        "truncated.pdf": text_pdf[:60],
        "document.docx": docx(["CONFORMANCE WORD DELTA", "Second paragraph ECHO."]),
        "document-with-table.docx": docx(["CONFORMANCE WORD TABLE"], [["Item", "Quantity"], ["KILO", "42"], ["LIMA", "7"]]),
        "workbook.xlsx": xlsx(
            [["Item", "Quantity"], ["FOXTROT", 42], ["GOLF", 7]],
            [["Remark"], ["HOTEL"]],
        ),
        "plain-text.txt": b"CONFORMANCE PLAIN TEXT INDIA\n",
        # The signature of a legacy Office file, with nothing behind it.
        "legacy-office.doc": bytes.fromhex("d0cf11e0a1b11ae1") + bytes(504),
    }


def main() -> None:
    output = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_OUTPUT
    output.mkdir(parents=True, exist_ok=True)
    for name, data in documents().items():
        (output / name).write_bytes(data)


if __name__ == "__main__":
    main()
