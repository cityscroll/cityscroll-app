"""Compare a repository's architecture folio with its cited evidence in Git."""
import json
import os
import re
import subprocess
from pathlib import Path
from urllib.parse import unquote, urlsplit
from urllib.request import Request, urlopen

FOLIO = "ARCHITECTURE.md"
LINK = re.compile(r"\[[^\]\n]*\]\(([^()\s]+)\)")
CODE = re.compile(r"`([\w.][\w./-]*)`")
# Stop rather than walk an unrelated history. A main push is a short
# first-parent sequence; the Actions checkout only has the last two commits.
MAX_FIRST_PARENT = 40


def git(*args, stderr=None):
    # Sparse checkouts can lazily fetch an older folio blob. Use the read-only
    # workflow credential for that fetch without persisting it in the checkout.
    server = os.environ.get("GITHUB_SERVER_URL", "https://github.com").rstrip("/")
    helper = (
        '!f() { if [ "$1" = get ] && [ -n "$GH_TOKEN" ]; then '
        'printf "username=x-access-token\\npassword=%s\\n" "$GH_TOKEN"; fi; }; f'
    )
    return subprocess.check_output(
        ["git", "-c", "credential.helper=", "-c", f"credential.{server}.helper={helper}", *args],
        env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
        stderr=stderr,
    ).decode("utf-8", "surrogateescape")


def has_commit(revision):
    try:
        git("cat-file", "-e", f"{revision}^{{commit}}", stderr=subprocess.DEVNULL)
    except subprocess.CalledProcessError:
        return False
    return True


def full_sha(revision):
    return git("rev-parse", "--verify", f"{revision}^{{commit}}").strip()


def fetch_commit(revision):
    # Depth 2 is all the workflow checkout has. Ask only for this commit,
    # not the rest of the branch.
    try:
        git("fetch", "--quiet", "--filter=blob:none", "--depth=1", "origin", revision)
    except subprocess.CalledProcessError:
        return False
    return has_commit(revision)


def recorded_parent(revision):
    # The shallow boundary hides a missing parent from rev-parse, but the
    # commit object still records that parent.
    for line in git("cat-file", "-p", revision).splitlines():
        if line.startswith("parent "):
            return line.split(" ", 1)[1]
        if not line:
            break
    return None


def push_commits(before):
    """First-parent commits after `before`, oldest first, as (commit, parent)."""
    if not has_commit(before) and not fetch_commit(before):
        return "unreachable"
    if not has_commit(before):
        return "unreachable"
    before_sha = full_sha(before)
    current = full_sha("HEAD")
    span = []
    seen = set()
    while current != before_sha:
        if current in seen or len(span) >= MAX_FIRST_PARENT:
            return "ambiguous"
        seen.add(current)
        if not has_commit(current) and not fetch_commit(current):
            return "ambiguous"
        parent = recorded_parent(current)
        if not parent or (not has_commit(parent) and not fetch_commit(parent)):
            return "ambiguous"
        span.append((current, parent))
        current = parent
    span.reverse()
    return span


def local_link(url, repository):
    link = urlsplit(url)
    if link.scheme or link.netloc:
        prefix = f"/{repository}/blob/main/"
        if link.hostname != "github.com" or not link.path.startswith(prefix):
            return None
        path = link.path[len(prefix):]
    else:
        path = link.path.removeprefix("./")
    return unquote(path).rstrip("/") if path and not path.startswith("/") else None


def inventory(revision, repository, previous_paths=()):
    files = set(git("ls-tree", "-rz", "--name-only", revision).split("\0"))
    document = git("show", f"{revision}:{FOLIO}")
    if not document.strip():
        raise ValueError(f"{FOLIO} is empty")
    sections, evidence, broken = {}, {}, set()
    title = "Introduction"
    for line in document.splitlines():
        if line.startswith("## "):
            title = line[3:].strip()
        sections.setdefault(title, []).append(line.strip())
        for url in LINK.findall(line):
            path = local_link(url, repository)
            if not path or path == FOLIO:
                continue
            if path in files:
                evidence.setdefault(path, set()).add(title)
            elif not any(name.startswith(path + "/") for name in files):
                broken.add(path)
        for path in CODE.findall(line):
            if path in files and path != FOLIO:
                evidence.setdefault(path, set()).add(title)
            elif path in previous_paths:
                broken.add(path)
    return sections, evidence, broken


def merged_review(repository, revision):
    # Several PRs can contain a commit. Only its merged PR on this branch
    # carries the disposition for this exact change.
    api = os.environ.get("GITHUB_API_URL", "https://api.github.com").rstrip("/")
    request = Request(f"{api}/repos/{repository}/commits/{revision}/pulls",
                      headers={"Accept": "application/vnd.github+json"})
    request.add_unredirected_header("Authorization", f"Bearer {os.environ['GH_TOKEN']}")
    with urlopen(request) as response:
        pulls = json.load(response)
    for pr in pulls:
        if (pr["merged_at"] and pr["merge_commit_sha"] == revision
                and pr["base"]["ref"] == "main"):
            return pr.get("body") or ""
    return ""


def live_pr_body(repository, number):
    """Fetch the current PR body so reruns after description edits see it."""
    token = os.environ.get("GH_TOKEN")
    if not token or not number:
        return None
    api = os.environ.get("GITHUB_API_URL", "https://api.github.com").rstrip("/")
    request = Request(f"{api}/repos/{repository}/pulls/{int(number)}",
                      headers={"Accept": "application/vnd.github+json"})
    request.add_unredirected_header("Authorization", f"Bearer {token}")
    try:
        with urlopen(request, timeout=10) as response:
            payload = json.load(response)
            return payload.get("body") or ""
    except (OSError, ValueError):
        return None


def judge(base, head, repository, body, merged, pr_number=None):
    old_sections, evidence, _ = inventory(base, repository)
    sections, _, broken = inventory(head, repository, evidence)
    if broken:
        for path in sorted(broken):
            print(f"Missing folio evidence: {path!r}")
        return 1
    changed = git("diff", "--name-only", "--no-renames", "-z", base, head).split("\0")
    affected = {}
    for path in changed:
        for title in evidence.get(path, ()):
            if sections.get(title) == old_sections[title]:
                affected.setdefault(title, []).append(path)
    # New persistence boundaries can arrive before any passage cites the file.
    # Both repositories keep SQL migrations in a migrations directory and use
    # the same C4 model path.
    boundaries = sorted(path for path in changed
                        if path == "architecture/workspace.dsl"
                        or ("migrations" in Path(path).parts[:-1] and path.endswith(".sql")))
    if not affected and (not boundaries or FOLIO in changed):
        return 0
    if boundaries and FOLIO not in changed:
        print("Review the folio for a new or changed system boundary: "
              + ", ".join(map(repr, boundaries)))
    for title, paths in sorted(affected.items()):
        print(f"Review {title!r} for {', '.join(map(repr, paths))}")
    # A later merge's review does not cover an earlier commit in the same push.
    if merged:
        body = merged_review(repository, full_sha(head))
    body = re.sub(r"<!--.*?-->", "", body or "", flags=re.S)
    if re.search(r"^Folio review:[ \t]+\S[^\n]*", body, re.I | re.M):
        print("The PR description records why the current decision still holds.")
        return 0
    if not merged and pr_number:
        fresh = live_pr_body(repository, pr_number)
        fresh = re.sub(r"<!--.*?-->", "", fresh or "", flags=re.S)
        if re.search(r"^Folio review:[ \t]+\S[^\n]*", fresh, re.I | re.M):
            print("The PR description records why the current decision still holds.")
            return 0
    if merged:
        print("The merged change touched evidence for these passages without a recorded "
              "folio review. Reconcile the affected decisions against main.")
        return 1
    print("Update each affected decision that changed in ARCHITECTURE.md. "
          "For passages that still hold, add a line to the PR description beginning "
          "with 'Folio review:' explaining why. Editing the description reruns this check.")
    return 1


def tip_only(repository):
    _, _, broken = inventory("HEAD", repository)
    if not broken:
        return 0
    for path in sorted(broken):
        print(f"Missing folio evidence: {path!r}")
    return 1


def review(event, repository):
    pr = event.get("pull_request")
    # Actions checks out the proposed merge. Its first parent is the exact
    # base, including any changes made since the contributor branched.
    if pr:
        return judge("HEAD^1", "HEAD", repository, pr.get("body") or "", False, pr_number=pr.get("number"))
    push = event.get("before")
    if not push or not push.strip("0"):
        return tip_only(repository)
    span = push_commits(push)
    if span == "unreachable":
        print(f"Unreachable folio comparison commit {push}. Reviewing current HEAD only.")
        return tip_only(repository)
    if span == "ambiguous":
        print(f"Ambiguous folio history from {push} to HEAD. "
              "Each merge needs its own prior tree and its own merged review.")
        return 1
    if not span:
        head = full_sha("HEAD")
        return judge(head, head, repository, "", True)
    status = 0
    for commit, parent in span:
        status = max(status, judge(parent, commit, repository, "", True))
    return status


if __name__ == "__main__":
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    raise SystemExit(review(event, os.environ["GITHUB_REPOSITORY"]))
