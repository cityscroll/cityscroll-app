"""Prove a Git change affects only the small homepage copy surface."""

import re
import subprocess
import sys

HTML_PATH = "site/start/index.html"
RESPONSE_PATH = "site/start/response.mjs"
RESPONSE_PREFIX = "export const START_HOMEPAGE_HTML = `"
MAIN = re.compile(r'(<main class="start-main" id="content">\n)(.*?)(  </main>)', re.DOTALL)
SECTION = re.compile(
    r'(^    *(?:<header class="start-hero">|<section class="start-[^"\n]+"'
    r' aria-labelledby="start-[a-z-]+">)\n)(.*?)(^    *</(?:section|header)>\n)',
    re.MULTILINE | re.DOTALL,
)
PARAGRAPH = re.compile(r"^ {6,8}<p>([^<>\n]{1,500})</p>\n", re.MULTILINE)
BROWSE_LIST = re.compile(
    r'^      <ul>\n((?:        <li><a href="(?:/browse/(?:exams|meetings)/|/following/)">'
    r'[^<>\n]{1,100}</a></li>\n){1,3})      </ul>\n',
    re.MULTILINE,
)


def git(*args):
    return subprocess.check_output(["git", *args], stderr=subprocess.DEVNULL)


def strip_content(html):
    def normalize_section(match):
        start, body, end = match.groups()
        if start.startswith('    <section class="start-records" '):
            body = BROWSE_LIST.sub("", body, count=1)
        return start + PARAGRAPH.sub("", body) + end

    return MAIN.sub(
        lambda match: match[1] + SECTION.sub(normalize_section, match[2]) + match[3],
        html,
        count=1,
    )


def response_shell(response, html):
    """Split out the exact static HTML without executing the Worker module."""
    if any(token in html for token in ("`", "\\", "${")):
        raise ValueError("JavaScript template syntax in homepage HTML")
    embedded = RESPONSE_PREFIX + html + "`;"
    if response.count(embedded) != 1:
        raise ValueError("Worker and static homepage disagree")
    return response.split(embedded, 1)


def is_homepage_content(base, head):
    if not all(re.fullmatch(r"[0-9a-f]{40}", ref) for ref in (base, head)):
        return False
    git("merge-base", "--is-ancestor", base, head)
    changes = git("diff", "--raw", "-z", "--no-renames", base, head).split(b"\0")
    if len(changes) != 5 or changes[-1]:
        return False
    entries = dict(zip(changes[1::2], changes[::2]))
    if entries.keys() != {HTML_PATH.encode(), RESPONSE_PATH.encode()}:
        return False
    for entry in entries.values():
        old_mode, new_mode, _, _, status = entry.split()
        if (old_mode, new_mode, status) != (b":100644", b"100644", b"M"):
            return False

    old_html = git("show", f"{base}:{HTML_PATH}").decode()
    new_html = git("show", f"{head}:{HTML_PATH}").decode()
    if len(new_html) > len(old_html) + 2048 or not MAIN.search(old_html):
        return False
    old_shell = response_shell(git("show", f"{base}:{RESPONSE_PATH}").decode(), old_html)
    new_shell = response_shell(git("show", f"{head}:{RESPONSE_PATH}").decode(), new_html)
    return old_shell == new_shell and strip_content(old_html) == strip_content(new_html)


if __name__ == "__main__":
    try:
        eligible = len(sys.argv) == 3 and is_homepage_content(*sys.argv[1:])
    except (ValueError, subprocess.CalledProcessError):
        eligible = False
    print("true" if eligible else "false")
