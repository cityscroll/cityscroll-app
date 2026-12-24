"""Prove a Git change affects only the procurement documents / listings pipeline."""

import re
import subprocess
import sys

ALLOWED_PATH_PATTERNS = (
    re.compile(r"^warehouse/lib/navigator_rfx_[a-z0-9_]+\.mjs$"),
    re.compile(r"^warehouse/lib/seqra_document_[a-z0-9_]+\.(?:mjs|py)$"),
    re.compile(r"^warehouse/lib/document_reader\.mjs$"),
    re.compile(r"^warehouse/lib/tier2_document_facts\.mjs$"),
    re.compile(r"^tools/refresh_open_procurement_documents\.mjs$"),
    re.compile(r"^tools/publish_procurement_documents\.mjs$"),
    re.compile(r"^tools/measure_open_notice_document_listings\.mjs$"),
    re.compile(r"^tools/lib/open_notice_document_listing\.mjs$"),
    re.compile(r"^site/data/procurement_documents\.json$"),
    re.compile(r"^site/data/procurement_documents/(?:rfx-\d+|cr-\d{11})\.json$"),
    re.compile(r"^site/data/open_notice_document_listings\.json$"),
    re.compile(r"^test/navigator_rfx_[a-z0-9_]+\.test\.mjs$"),
    re.compile(r"^test/procurement_documents_publication\.test\.mjs$"),
    re.compile(r"^test/refresh_open_procurement_documents\.test\.mjs$"),
    re.compile(r"^test/open_notice_document_listing\.test\.mjs$"),
    re.compile(r"^test/measure_open_notice_document_listings\.test\.mjs$"),
    re.compile(r"^test/warehouse_seqra_document_extraction\.test\.mjs$"),
    re.compile(r"^test/document_reader\.test\.mjs$"),
    re.compile(r"^test/tier2_document_facts\.test\.mjs$"),
    re.compile(r"^test/procurement_docs_scope\.test\.mjs$"),
)

ALLOWED_MODES = {b":000000", b":100644", b":100755"}
ALLOWED_NEW_MODES = {b"000000", b"100644", b"100755"}
ALLOWED_STATUSES = {b"A", b"M", b"D"}


def git(*args):
    return subprocess.check_output(["git", *args], stderr=subprocess.DEVNULL)


def is_allowed_path(path_str):
    return any(pattern.fullmatch(path_str) for pattern in ALLOWED_PATH_PATTERNS)


def is_procurement_docs_only(base, head):
    if not all(re.fullmatch(r"[0-9a-f]{40}", ref) for ref in (base, head)):
        return False
    git("merge-base", "--is-ancestor", base, head)
    raw = git("diff", "--raw", "-z", "--no-renames", base, head)
    if not raw:
        return False
    parts = raw.split(b"\0")
    if parts[-1] != b"" or len(parts) < 3 or (len(parts) - 1) % 2 != 0:
        return False
    meta_entries = parts[0:-1:2]
    path_entries = parts[1:-1:2]
    if not path_entries:
        return False
    for meta, path_bytes in zip(meta_entries, path_entries):
        tokens = meta.split()
        if len(tokens) != 5:
            return False
        old_mode, new_mode, _, _, status = tokens
        if (
            old_mode not in ALLOWED_MODES
            or new_mode not in ALLOWED_NEW_MODES
            or status not in ALLOWED_STATUSES
        ):
            return False
        try:
            path_str = path_bytes.decode("utf-8")
        except UnicodeDecodeError:
            return False
        if not is_allowed_path(path_str):
            return False
    return True


if __name__ == "__main__":
    try:
        eligible = len(sys.argv) == 3 and is_procurement_docs_only(*sys.argv[1:])
    except (ValueError, subprocess.CalledProcessError):
        eligible = False
    print("true" if eligible else "false")
