"""Read one local file through the shared document reader and return its JSON reading."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
READER = ROOT / "tools" / "read_document.mjs"


def read_local_document(path: Path, *, pdf_text_mode: str = "layout") -> dict:
    command = ["node", str(READER), str(path), "--text", "--pdf-text-mode", pdf_text_mode]
    result = subprocess.run(command, check=False, capture_output=True, text=True)
    if not result.stdout.strip():
        detail = (result.stderr or "").strip() or f"exit {result.returncode}"
        raise RuntimeError(f"document reader failed: {detail}")
    return json.loads(result.stdout)
