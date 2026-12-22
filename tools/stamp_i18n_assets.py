#!/usr/bin/env python3
"""Stamp built-site i18n URLs from the content that will be deployed.

Source files keep one merge-stable token. The GitHub Pages build replaces that
token in its private artifact; no generated stamp is committed to a feature
branch.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

PAGES = (
    "index.html",
    "about.html",
    "data.html",
    "stats.html",
    "api.html",
    "changelog.html",
    "standards.html",
)
VERSION_MARKER = "__I18N_ASSET_VERSION__"
VERSION_LENGTH = 12
SCRIPT_RE = re.compile(r'(src="(?:/)?i18n\.js\?v=)([^"]+)(")')
SHIPPING_RE = re.compile(r"SHIPPING_LANGS\s*=\s*\[(.*?)\]", re.S)
ATTR_RE = re.compile(
    r'data-i18n(?:-html|-placeholder|-aria|-alt|-title)?="([A-Za-z0-9_]+)"'
)
SHELL_COMPLETE = "window.EN_CATALOG_COMPLETE = true; /* shell-complete */"
SHELL_DEFERRED = "window.EN_CATALOG_COMPLETE = false; /* shell-complete */"
# Gzipped parser-blocking i18n.js. Headroom under the 25 KiB transfer cap.
BLOCKING_GZIP_BUDGET = 24 * 1024
RUNTIME_SHELL_KEYS = ("mt_disclaimer", "notices_in_english_note")


class StampError(RuntimeError):
    """Raised when the source or built artifact cannot preserve cache safety."""


def shipping_languages(root: Path) -> list[str]:
    source = (root / "i18n.js").read_text()
    match = SHIPPING_RE.search(source)
    if not match:
        raise StampError("could not parse SHIPPING_LANGS in i18n.js")
    return sorted(set(re.findall(r'"([^"]+)"', match.group(1))))


def i18n_asset_paths(root: Path) -> list[Path]:
    paths = list((root / "i18n.js",))
    paths.extend(root / "i18n" / "lang" / f"{lang}.js" for lang in shipping_languages(root))
    deferred = root / "i18n" / "en" / "deferred.js"
    if deferred.is_file():
        paths.append(deferred)
    missing = tuple(path.relative_to(root).as_posix() for path in paths if not path.is_file())
    if missing:
        raise StampError(f"missing shipping i18n asset(s): {missing}")
    return paths


def i18n_asset_version(root: Path) -> str:
    """Return one content address for the core and every shipping dictionary."""

    digest = hashlib.sha256()
    for path in i18n_asset_paths(root):
        relative = path.relative_to(root).as_posix().encode()
        digest.update(relative)
        digest.update(b"\0")
        digest.update(path.read_bytes())
        digest.update(b"\0")
    return digest.hexdigest()[:VERSION_LENGTH]


def pages_with_i18n(root: Path) -> list[Path]:
    """Return every HTML artifact that loads the shared i18n runtime.

    Primary documents are generated below the site root after the static source
    pages are validated. They inherit the shell's marker and must receive the
    same content-derived stamp as the root pages.
    """

    return sorted(
        path
        for path in root.rglob("*.html")
        if path.is_file() and SCRIPT_RE.search(path.read_text())
    )


def pages_to_stamp(root: Path) -> list[Path]:
    """Include required root pages even if a built artifact omitted their script."""

    return sorted({root / page for page in PAGES} | set(pages_with_i18n(root)))


def verify_source(root: Path) -> str:
    """Require every source page to carry the merge-stable build token."""

    ensure_source_tokens(root)
    return i18n_asset_version(root)


def ensure_source_tokens(root: Path) -> None:
    for page in PAGES:
        source = (root / page).read_text()
        matches = SCRIPT_RE.findall(source)
        if len(matches) != 1:
            raise StampError(f"{page} must load i18n.js exactly once with ?v=<version>")
        if matches[0][1] != VERSION_MARKER:
            raise StampError(
                f"{page} must keep the build-time i18n token {VERSION_MARKER!r}; "
                f"found {matches[0][1]!r}"
            )


def _find_en_span(src: str) -> tuple[int, int]:
    """Return the brace span of the inline English object, skipping strings."""

    marker = src.find("const STRINGS = {")
    if marker < 0:
        raise StampError("could not find const STRINGS in i18n.js")
    rel = src.find("en:", marker)
    if rel < 0:
        raise StampError("could not find the English dictionary in i18n.js")
    brace = src.index("{", rel)
    depth = 0
    state = ""
    quote = ""
    i = brace
    limit = len(src)
    while i < limit:
        char = src[i]
        if state == "line":
            if char == "\n":
                state = ""
            i += 1
            continue
        if state == "block":
            if char == "*" and i + 1 < limit and src[i + 1] == "/":
                state = ""
                i += 2
                continue
            i += 1
            continue
        if state == "str":
            if char == "\\":
                i += 2
                continue
            if char == quote:
                state = ""
            i += 1
            continue
        if char == "/" and i + 1 < limit and src[i + 1] == "/":
            state = "line"
            i += 2
            continue
        if char == "/" and i + 1 < limit and src[i + 1] == "*":
            state = "block"
            i += 2
            continue
        if char in "'\"":
            state = "str"
            quote = char
            i += 1
            continue
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return brace, i
        i += 1
    raise StampError("English dictionary is missing its closing brace")


def _html_keys(root: Path, chrome_only: bool) -> set[str]:
    keys: set[str] = set()
    for path in root.rglob("*.html"):
        if not path.is_file():
            continue
        relative = path.relative_to(root).as_posix()
        if relative.startswith("guide/") or "/guide/" in relative:
            continue
        if chrome_only:
            head = relative.split("/", 1)[0]
            if head not in PAGES and not relative.startswith(("now/", "meetings/")):
                continue
        keys.update(ATTR_RE.findall(path.read_text(encoding="utf-8", errors="replace")))
    keys.update(RUNTIME_SHELL_KEYS)
    return keys


def _load_english(root: Path) -> dict[str, str]:
    script = (
        "global.window={};require(process.argv[1]);"
        "process.stdout.write(JSON.stringify(window.STRINGS.en));"
    )
    try:
        raw = subprocess.check_output(
            ["node", "--disable-warning=ExperimentalWarning", "-e", script, str(root / "i18n.js")],
            text=True,
        )
    except (OSError, subprocess.CalledProcessError) as error:
        raise StampError(f"could not read the English catalog: {error}") from error
    data = json.loads(raw)
    if not isinstance(data, dict) or not data:
        raise StampError("English catalog did not load from i18n.js")
    return {str(key): value for key, value in data.items()}


def _emit_object(entries: dict[str, str]) -> str:
    lines = ["{"]
    for key in sorted(entries):
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key):
            raise StampError(f"English key cannot be emitted as an identifier: {key}")
        lines.append(f"    {key}: {json.dumps(entries[key], ensure_ascii=False)},")
    lines.append("  }")
    return "\n".join(lines)


def _blocking_gzip(source: str) -> int:
    return len(gzip.compress(source.encode("utf-8"), compresslevel=6))


def split_english_catalog(root: Path) -> None:
    """Keep a first-screen English shell in the parser-blocking script.

    The full table stays in source. This runs only on the built artifact. The
    remainder is a deferred classic script so it does not block first paint,
    and a saved non-English language is still inserted before first paint.
    """

    path = root / "i18n.js"
    source = path.read_text(encoding="utf-8")
    if SHELL_DEFERRED in source:
        return
    if SHELL_COMPLETE not in source:
        raise StampError("i18n.js is missing the English shell marker")
    english = _load_english(root)
    preferred = _html_keys(root, chrome_only=False)
    chrome = _html_keys(root, chrome_only=True)
    shell_keys = {key for key in preferred if key in english}
    shell_keys.update(key for key in chrome if key in english)
    open_brace, close_brace = _find_en_span(source)
    prefix = source[: source.rfind("en:", 0, open_brace)]
    suffix = source[close_brace + 1 :]

    def assemble(keys: set[str]) -> str:
        shell = {key: english[key] for key in keys}
        body = prefix + "en: " + _emit_object(shell) + suffix
        return body.replace(SHELL_COMPLETE, SHELL_DEFERRED, 1)

    built = assemble(shell_keys)
    if _blocking_gzip(built) > BLOCKING_GZIP_BUDGET:
        shell_keys = {key for key in chrome if key in english}
        built = assemble(shell_keys)
    if _blocking_gzip(built) > BLOCKING_GZIP_BUDGET:
        raise StampError(
            f"parser-blocking i18n.js gzips to {_blocking_gzip(built)} bytes, "
            f"over the {BLOCKING_GZIP_BUDGET}-byte budget"
        )
    deferred_keys = {key: value for key, value in english.items() if key not in shell_keys}
    deferred_path = root / "i18n" / "en" / "deferred.js"
    deferred_path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(deferred_keys, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    deferred_path.write_text(
        "(function() {\n"
        "  var W = (typeof window !== \"undefined\") ? window : global.window;\n"
        "  W.STRINGS = W.STRINGS || {};\n"
        "  W.STRINGS.en = W.STRINGS.en || {};\n"
        f"  var catalog = {payload};\n"
        "  Object.assign(W.STRINGS.en, catalog);\n"
        "  W.EN_CATALOG_COMPLETE = true;\n"
        "  if (typeof W.applyStrings === \"function\") W.applyStrings();\n"
        "})();\n",
        encoding="utf-8",
    )
    path.write_text(built, encoding="utf-8")


def stamp_site(root: Path) -> str:
    """Replace source tokens in a built artifact, leaving the source tree alone."""

    ensure_source_tokens(root)
    split_english_catalog(root)
    version = i18n_asset_version(root)
    for path in pages_to_stamp(root):
        source = path.read_text()
        stamped = SCRIPT_RE.sub(rf"\g<1>{version}\g<3>", source, count=1)
        path.write_text(stamped)
    return version


def verify_built(root: Path) -> str:
    """Fail if built pages and the deployed i18n content are out of sync."""

    version = i18n_asset_version(root)
    stale: list[tuple[str, str]] = list()
    for path in pages_to_stamp(root):
        page = path.relative_to(root).as_posix()
        source = path.read_text()
        matches = SCRIPT_RE.findall(source)
        if len(matches) != 1:
            raise StampError(f"{page} must load i18n.js exactly once with ?v=<version>")
        got = matches[0][1]
        if got != version:
            stale.append((page, got))
    if stale:
        details = ", ".join(f"{page} has v={got}" for page, got in stale)
        raise StampError(
            f"built i18n cache skew: {details}; deployed assets hash to {version}"
        )
    return version


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--site-root", type=Path, default=Path("."))
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--check-source", action="store_true")
    action.add_argument("--stamp", action="store_true")
    action.add_argument("--verify-built", action="store_true")
    args = parser.parse_args()
    root = args.site_root.resolve()

    try:
        if args.check_source:
            version = verify_source(root)
            print(f"i18n source is derivable (next content version: {version})")
        elif args.stamp:
            version = stamp_site(root)
            print(f"stamped built i18n assets with v={version}")
        else:
            version = verify_built(root)
            print(f"built i18n cache-skew gate green (v={version})")
    except (OSError, StampError) as error:
        sys.exit(f"i18n stamp gate: {error}")


if __name__ == "__main__":
    main()
