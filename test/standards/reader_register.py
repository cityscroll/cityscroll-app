#!/usr/bin/env python3
"""Positive-register lint for reader-facing gaps and methodology copy."""
from __future__ import annotations

import re
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
I18N = (ROOT / "site" / "i18n.js").read_text(encoding="utf-8")
PARCEL_UI = (ROOT / "site" / "parcel_biography_ui.mjs").read_text(encoding="utf-8")
EXPECTED = {
    "property_xd_tax_lien_empty": "Not on the published lien list we have for this cycle.",
    "property_xd_date_unknown": "Date not published in this catalog",
}

# Implementation details answer an engineer's debugging question, not a
# reader's question about source, freshness, or coverage. Keep these patterns
# narrow: "Join online" and the public API reference are legitimate copy.
DEVELOPER_REGISTER_PATTERNS = [
    ("API/cache narration", re.compile(r"\b(?:worker\s+cache|cached\s+portal|portal\s+project\s+API|live\s+portal\s+call)\b", re.I)),
    ("join mechanics", re.compile(r"\b(?:join(?:ed|s|able|ing)?|graph\s+slice|linked\s+corpus|join\s+window)\b", re.I)),
    ("identifier mechanics", re.compile(r"\b(?:exact[- ]?(?:project[_ -]?id|BBL)|current\s+exact[- ]?BBL|by\s+exact\s+BBL|source\s+vintage|contract\s+id)\b", re.I)),
    ("debugger note", re.compile(r"\b(?:cannot\s+be\s+measured|rate\s+not\s+measured)\b", re.I)),
]

PUBLIC_ACTION_OR_REFERENCE_KEYS = {
    "rule_guide_join_step_html",
    "land_guide_join_step_html",
    "hearing_guide_join_step_html",
    "join_online",
    "meeting_action_join_online",
    "property_commercial_join_hearing_html",
    "career_step4_title",
    "award_guide_contract_label",
    # The same "Contract ID" field label on the buyer-history inspector.
    "buyer_history_inspect_contract_id",
    # "join by Microsoft Teams": how to attend a public meeting.
    "guide_text_f4fd1726678b2abd",
    "api_p_upstream_html",
}

# Strings that already tripped a pattern when this lint was first run as a
# gate. They are reader-facing copy awaiting an editorial pass, most of them
# guide sentences that say "joined" for record linkage. The set may only
# shrink: a key listed here that no longer trips a pattern, or no longer
# exists, fails the check until it is removed. Guide keys are a hash of their
# English text, so rewriting a sentence retires its entry and the new text is
# checked like any other string.
KNOWN_DEVELOPER_REGISTER_KEYS = {
    "buyer_history_inspect_unavailable",
    "guide_text_12dbfd1e8dcd484f",
    "guide_text_12f4e7154f5724a1",
    "guide_text_30c508b7518cd89d",
    "guide_text_409f2dcb4ac6f8d7",
    "guide_text_4c6be716ade46f8f",
    "guide_text_88fca929a75091af",
    "guide_text_8b5342f71c23397b",
    "guide_text_91b50dc87f834b5a",
    "guide_text_920ddb6ec9856b5f",
    "guide_text_9ab7435ec2939939",
    "guide_text_9fe520297f706517",
    "guide_text_a4ecf08122deb7a9",
    "guide_text_b05c4c196c17fc1f",
    "guide_text_c2f3058772175a58",
    "guide_text_cca82be8cd14055f",
    "outcome_prompt_self_report",
}


def english_strings() -> dict[str, str]:
    """Read the English catalog without importing the browser bundle."""
    values = dict()
    for match in re.finditer(r'^\s+([A-Za-z0-9_]+):\s*("(?:\\.|[^"\\])*")', I18N, re.MULTILINE):
        raw = match.group(2)
        try:
            values[match.group(1)] = bytes(raw[1:-1], "utf-8").decode("unicode_escape")
        except UnicodeDecodeError:
            values[match.group(1)] = raw[1:-1]
    return values


def main() -> int:
    failures = []  # source: EXPECTED mirrors the English dictionary entries under test
    for key, expected in EXPECTED.items():
        match = re.search(rf"^\s+{re.escape(key)}:\s*\"([^\"]*)\"", I18N, re.MULTILINE)
        if not match:
            failures.append(f"missing English dictionary key: {key}")
            continue
        value = match.group(1)
        if value != expected:
            failures.append(f"{key} is not positive gap copy: {value!r}")
        if re.search(r"not\s+(?:observed|proof)|\bnot\s+[^.]+\bbut\b", value, re.I):
            failures.append(f"{key} uses hedging register: {value!r}")
    if "property_xd_tax_lien_empty" not in PARCEL_UI or "property_xd_date_unknown" not in PARCEL_UI:
        failures.append("parcel biography renderer is not included in reader-register coverage")
    still_known = set()
    for key, value in english_strings().items():
        if key in PUBLIC_ACTION_OR_REFERENCE_KEYS:
            continue
        for label, pattern in DEVELOPER_REGISTER_PATTERNS:
            if not pattern.search(value):
                continue
            if key in KNOWN_DEVELOPER_REGISTER_KEYS:
                still_known.add(key)
            else:
                failures.append(f"{key} uses developer-register {label}: {value!r}")
    for key in sorted(KNOWN_DEVELOPER_REGISTER_KEYS - still_known):
        failures.append(f"{key} no longer trips this lint; remove it from KNOWN_DEVELOPER_REGISTER_KEYS")
    if failures:
        for failure in failures:
            print(f"FAIL: {failure}")
        return 1
    print(
        "reader-register OK — parcel biography gap copy is positive and covered; "
        f"{len(still_known)} known developer-register strings await an editorial pass"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
