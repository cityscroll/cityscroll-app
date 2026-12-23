"""Structured table extraction for T2 attachment tables. No document reading.

The shared document reader (warehouse/lib/document_reader.mjs) reads every
attachment; this module keeps only what the reader does not do — table
extraction:

docx: native Word table XML (w:tbl / w:tr / w:tc) parsed from the
      parsed XML that the reader already uses for Word text.
pdf:  text-layer row recovery only, over text lines the reader produced.
      No OCR, no layout model. PDF "tables" are recovered only when
      consecutive lines share a multi-column whitespace pattern; otherwise
      stamp an honest miss.
"""

from __future__ import annotations

import re
from typing import Any, Dict, List
from xml.etree import ElementTree as ET

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
MAX_TABLES = 25
MAX_ROWS = 200
MAX_COLS = 40
MAX_CELL_CHARS = 500


def _cell_text(node: ET.Element) -> str:
    parts = [t.text or "" for t in node.iter(f"{{{W_NS}}}t")]  # source: runtime accumulator (extractor state; not a published dataset)
    text = re.sub(r"\s+", " ", "".join(parts)).strip()
    if len(text) > MAX_CELL_CHARS:
        return text[: MAX_CELL_CHARS - 1].rstrip() + "…"
    return text


def tables_from_docx_xml(root: ET.Element) -> List[Dict[str, Any]]:
    """Recover w:tbl tables from the reader’s parsed document XML."""
    tables: List[Dict[str, Any]] = []  # source: runtime accumulator (extractor state; not a published dataset)
    for index, tbl in enumerate(root.iter(f"{{{W_NS}}}tbl")):
        if index >= MAX_TABLES:
            break
        rows: List[List[str]] = []  # source: runtime accumulator (extractor state; not a published dataset)
        for tr in tbl.findall(f"{{{W_NS}}}tr"):
            cells = [_cell_text(tc) for tc in tr.findall(f"{{{W_NS}}}tc")]  # source: runtime accumulator (extractor state; not a published dataset)
            if not cells:
                continue
            if len(cells) > MAX_COLS:
                cells = cells[:MAX_COLS]
            rows.append(cells)
            if len(rows) >= MAX_ROWS:
                break
        if not rows:
            continue
        # Normalize ragged rows to the modal column count (header-led).
        col_count = max(len(row) for row in rows)
        if col_count < 2:
            # Single-column "tables" are almost always layout noise.
            continue
        normalized = [row + [""] * (col_count - len(row)) for row in rows]
        header = normalized[0]
        body = normalized[1:] if len(normalized) > 1 else []
        # Require at least one non-empty header cell or body row with content.
        if not any(header) and not any(any(cell) for cell in body):
            continue
        tables.append(
            {
                "index": len(tables),
                "caption": None,
                "headers": header,
                "rows": body,
                "n_rows": len(body),
                "n_cols": col_count,
                "method": "docx_tbl",
            }
        )
    return tables


def _split_columns(line: str) -> List[str] | None:
    """Split a text-layer line into columns when a multi-column pattern is present.

    Accepts tab-separated cells or runs of 2+ spaces. Rejects single-column prose.
    """
    raw = line.rstrip()
    if not raw or len(raw) < 3:
        return None
    if "\t" in raw:
        cells = [re.sub(r"\s+", " ", part).strip() for part in raw.split("\t")]  # source: runtime accumulator (extractor state; not a published dataset)
    else:
        cells = [part.strip() for part in re.split(r" {2,}", raw) if part.strip()]  # source: runtime accumulator (extractor state; not a published dataset)
    if len(cells) < 2:
        return None
    if len(cells) > MAX_COLS:
        cells = cells[:MAX_COLS]
    return [c[:MAX_CELL_CHARS] for c in cells]


def pdf_tables_from_lines(lines: List[str]) -> Dict[str, Any]:
    """Recover table-like row groups from reader-supplied text-layer lines.

    Limits (honest):
    - No OCR: OCR text is not fed here; image-only pages yield no lines.
    - Floating layouts, merged cells, and multi-line cells often fail.
    - Recovery requires consecutive lines that share the same column count.
    """
    lines = [line.strip() for line in lines if line and line.strip()]
    if not lines:
        return {
            "status": "ok",
            "reason": "pdf_empty_text_or_image_only",
            "tables": [],
            "method": "pdf_text_layer_rows",
        }

    # Group consecutive multi-column lines that share a column count into tables.
    tables: List[Dict[str, Any]] = []  # source: runtime accumulator (extractor state; not a published dataset)
    current: List[List[str]] = []  # source: runtime accumulator (extractor state; not a published dataset)
    current_cols = 0

    def flush() -> None:
        nonlocal current, current_cols
        if len(current) >= 2 and current_cols >= 2 and len(tables) < MAX_TABLES:
            header = current[0]
            body = current[1:MAX_ROWS]
            tables.append(
                {
                    "index": len(tables),
                    "caption": None,
                    "headers": header,
                    "rows": body,
                    "n_rows": len(body),
                    "n_cols": current_cols,
                    "method": "pdf_text_layer_rows",
                }
            )
        current = []  # source: runtime accumulator (extractor state; not a published dataset)
        current_cols = 0

    for line in lines:
        cells = _split_columns(line)
        if not cells:
            flush()
            continue
        if current and len(cells) != current_cols:
            flush()
        if not current:
            current_cols = len(cells)
        current.append(cells)
        if len(current) >= MAX_ROWS:
            flush()
    flush()

    if not tables:
        return {
            "status": "ok",
            "reason": "pdf_table_structure_unrecoverable",
            "tables": [],
            "method": "pdf_text_layer_rows",
        }
    return {
        "status": "ok",
        "reason": None,
        "tables": tables,
        "method": "pdf_text_layer_rows",
    }


if __name__ == "__main__":
    import argparse
    import json
    import sys

    parser = argparse.ArgumentParser(
        description="Extract tables from reader-supplied input (never reads a document itself)",
    )
    parser.add_argument("--kind", required=True, choices=["pdf-lines"])
    parser.parse_args()
    text = sys.stdin.buffer.read().decode("utf-8", errors="replace")
    print(json.dumps(pdf_tables_from_lines(re.split(r"\r\n|\r|\n", text))))
