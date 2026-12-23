"""The shared document reader's DOCX tier: binary → plain text + native tables.

docx: stdlib zipfile + XML (no third-party dependency). The single
      word/document.xml read yields the page text and, through
      attachment_tables_extract.tables_from_docx_xml, the native tables, so
      T1 text and T2 tables share one read of the Word file.
doc:  legacy OLE — unsupported by the reader; the caller stamps the skip.
Images / OCR are out of scope for this tier.

The reader spawns this script with --kind docx. Its standalone PDF and kind
dispatch paths are retired: PDFs are read by the reader's PDF tier
(seqra_document_page_extract.py).
"""

from __future__ import annotations

import io
import re
import zipfile
from typing import Any
from xml.etree import ElementTree as ET

from attachment_tables_extract import tables_from_docx_xml

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
MAX_CHARS = 50_000
# A few kilobytes of archive can unpack to gigabytes, so the stated size is checked first.
MAX_DOCX_XML_BYTES = 64 * 1024 * 1024


def _clean(text: str, max_chars: int = MAX_CHARS) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    text = re.sub(r"[^\S\n]+", " ", text).strip()
    if len(text) <= max_chars:
        return text
    return text[:max_chars].rstrip() + "…"


def extract_docx_bytes(data: bytes) -> dict[str, Any]:
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            try:
                if archive.getinfo("word/document.xml").file_size > MAX_DOCX_XML_BYTES:
                    return {"status": "extract_failed", "reason": "docx_unpacked_size_exceeded", "text": ""}
                xml = archive.read("word/document.xml")
            except KeyError:
                return {"status": "extract_failed", "reason": "docx_missing_document_xml", "text": ""}
    except zipfile.BadZipFile:
        return {"status": "extract_failed", "reason": "docx_not_zip", "text": ""}

    try:
        root = ET.fromstring(xml)
    except ET.ParseError:
        return {"status": "extract_failed", "reason": "docx_xml_parse_error", "text": ""}

    paragraphs: list[str] = []
    for para in root.iter(f"{{{W_NS}}}p"):
        parts = [node.text or "" for node in para.iter(f"{{{W_NS}}}t")]
        line = "".join(parts).strip()
        if line:
            paragraphs.append(line)
    text = _clean("\n".join(paragraphs))
    tables = tables_from_docx_xml(root)
    if not text and not tables:
        return {"status": "extract_failed", "reason": "docx_empty_text", "text": ""}
    # A tables-only Word file is an ok read with empty page text: T1 still
    # stamps docx_empty_text while T2 recovers the tables, as before.
    return {"status": "ok", "reason": None, "text": text, "method": "docx_xml", "tables": tables}


def extract_bytes(data: bytes, kind: str | None = "docx") -> dict[str, Any]:
    """The reader's DOCX tier only; other kinds retired to the reader's own tiers."""
    if not data:
        return {"status": "extract_failed", "reason": "empty_body", "text": ""}
    if len(data) > 5_000_000:
        return {"status": "skipped", "reason": "too_large", "text": ""}
    if (kind or "").lower() != "docx":
        return {"status": "skipped", "reason": "not_text_class", "text": ""}
    return extract_docx_bytes(data)


if __name__ == "__main__":
    import argparse
    import json
    import sys

    parser = argparse.ArgumentParser(description="Extract plain text and native tables from one DOCX attachment")
    parser.add_argument("path", nargs="?", help="Path to binary; reads stdin when omitted")
    parser.add_argument("--kind", default="docx", help="docx")
    args = parser.parse_args()
    if args.path:
        with open(args.path, "rb") as handle:
            payload = handle.read()
    else:
        payload = sys.stdin.buffer.read()
    print(json.dumps(extract_bytes(payload, args.kind or None)))
