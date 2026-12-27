#!/usr/bin/env python3
"""Reader copy uses follow (verb) and alert (noun).

"Watch", "watch set", and "subscription" must not appear in resident English
strings, built hub pages, or rendered email fixtures. "Unsubscribe" stays,
because mail clients and readers expect that word. "Digest" stays as the name
of the email. WinCityWork keeps its own saved-list label and is not edited here.
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ALLOWLIST_FILE = Path(__file__).with_name("follow_alert_copy_allowlist.txt")

# Word boundaries, so "unsubscribe" is not "subscription" and identifiers such
# as watchFromScope are not reader copy.
BANNED = re.compile(
    r"\bwatch(?:es|ed|ing)?\b|\bsubscriptions?\b",
    re.IGNORECASE,
)

HUB_PAGES = [
    ROOT / "site" / "index.html",
    ROOT / "site" / "following" / "index.html",
]


def allowlist() -> list[str]:
    """Exact reader strings that may keep a banned word, one justified line each."""
    lines = []
    if not ALLOWLIST_FILE.exists():
        return lines
    for raw in ALLOWLIST_FILE.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        lines.append(line)
    return lines


def english_catalog() -> dict[str, str]:
    text = (ROOT / "site" / "i18n.js").read_text(encoding="utf-8")
    values = {}
    for match in re.finditer(
        r"^\s+([A-Za-z0-9_]+):\s*(\"(?:\\.|[^\"\\])*\")",
        text,
        re.MULTILINE,
    ):
        raw = match.group(2)
        try:
            values[match.group(1)] = json.loads(raw)
        except json.JSONDecodeError:
            values[match.group(1)] = raw[1:-1]
    return values


def visible_html(html: str) -> str:
    html = re.sub(r"<script\b[^>]*>.*?</script>", " ", html, flags=re.I | re.S)
    html = re.sub(r"<style\b[^>]*>.*?</style>", " ", html, flags=re.I | re.S)
    chunks = [html]
    chunks.extend(re.findall(r"(?:aria-label|alt|title|placeholder|content)=\"([^\"]*)\"", html, flags=re.I))
    text = []
    for chunk in chunks:
        chunk = re.sub(r"<[^>]+>", " ", chunk)
        text.append(chunk)
    return re.sub(r"\s+", " ", " ".join(text))


def guide_pages() -> list[Path]:
    pages = []
    root = ROOT / "site" / "guide"
    for path in root.rglob("index.html"):
        parts = set(path.relative_to(root).parts)
        if parts & {"es", "zh-Hans", "ru", "bn", "ht", "ko", "fr", "pl", "ar", "ur"}:
            continue
        pages.append(path)
    return pages


def email_fixtures() -> list[tuple[str, str]]:
    script = r"""
import { welcomeEmailHtml } from "./worker/src/lib/confirm_email.mjs";
import { rollupSubject } from "./worker/src/lib/rollup.mjs";
import { emailT } from "./worker/src/lib/i18n.mjs";
const welcome = welcomeEmailHtml({
  manageUrl: "https://cityscroll.org/prefs",
  unsubscribeUrl: "https://cityscroll.org/unsub",
  lens: "money",
  filter: { agency: "DCAS" },
  freq: "daily",
  lang: "en",
});
const quiet = [
  emailT("en", "quiet_still_subscribed", { label: "DCAS", date: "January 1, 2026" }),
  emailT("en", "quiet_subscribed"),
  emailT("en", "digest_unsubscribe"),
  emailT("en", "digest_manage"),
  emailT("en", "search_health_quiet", { weeks: "14" }),
].join(" ");
const subject = rollupSubject({ totalNew: 0, totalForecasts: 0, labels: ["DCAS", "HPD"], quiet: true, watchCount: 2 });
const single = rollupSubject({ totalNew: 0, totalForecasts: 0, labels: ["DCAS"], quiet: true, watchCount: 1 });
process.stdout.write(JSON.stringify({ welcome, quiet, subject, single }));
"""
    result = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=ROOT,
        check=False,
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        raise SystemExit(f"email fixture render failed:\n{result.stderr}")
    payload = json.loads(result.stdout)
    return [
        ("welcome email", visible_html(payload["welcome"])),
        ("quiet email", visible_html(payload["quiet"])),
        ("quiet subject, several alerts", payload["subject"]),
        ("quiet subject, one alert", payload["single"]),
    ]


def hits(label: str, text: str, allowed: set[str]) -> list[str]:
    if "WinCityWork" in text:
        return []
    found = []
    for match in BANNED.finditer(text):
        start = max(0, match.start() - 60)
        end = min(len(text), match.end() + 60)
        snippet = re.sub(r"\s+", " ", text[start:end]).strip()
        if snippet in allowed or any(item in snippet for item in allowed):
            continue
        found.append(f"{label}: {snippet}")
    return found


def main() -> int:
    allowed = set(allowlist())
    failures = []
    catalog_hits = 0
    for key, value in english_catalog().items():
        if not isinstance(value, str):
            continue
        found = hits(f"string {key}", value, allowed)
        catalog_hits += len(found)
        failures.extend(found)
    page_hits = 0
    for path in HUB_PAGES + guide_pages():
        if not path.exists():
            failures.append(f"missing page {path.relative_to(ROOT)}")
            continue
        found = hits(str(path.relative_to(ROOT)), visible_html(path.read_text(encoding="utf-8")), allowed)
        page_hits += len(found)
        failures.extend(found)
    email_hits = 0
    for label, text in email_fixtures():
        found = hits(label, text, allowed)
        email_hits += len(found)
        failures.extend(found)
    if failures:
        print(f"follow/alert copy FAILED — {len(failures)} reader-visible hit(s)")
        for failure in failures[:80]:
            print(f"  {failure}")
        if len(failures) > 80:
            print(f"  … {len(failures) - 80} more")
        return 1
    print(
        "follow/alert copy OK — "
        f"resident strings {catalog_hits}, hub pages {page_hits}, email fixtures {email_hits}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
