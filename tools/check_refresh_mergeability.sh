#!/usr/bin/env bash
# Check the generated commit against the base as it exists now, without
# merging, rewriting the checkout, or choosing a side for generated files.
set -euo pipefail

base_branch="${1:?a base branch is required}"
refresh_head="$(git rev-parse --verify --end-of-options "${2:-HEAD}^{commit}")"
git fetch --quiet --no-tags --refmap= origin "refs/heads/$base_branch"
base_head="$(git rev-parse --verify "FETCH_HEAD^{commit}")"

if git merge-base --is-ancestor "$base_head" "$refresh_head"; then
  exit 0
fi

if result="$(git merge-tree --write-tree --name-only --no-messages "$base_head" "$refresh_head")"; then
  exit 0
else
  status=$?
fi

if [ "$status" -ne 1 ]; then
  echo "Could not check refresh $refresh_head against $base_branch at $base_head." >&2
  exit "$status"
fi

echo "Refresh $refresh_head conflicts with $base_branch at $base_head. Regenerate from the current base." >&2
# The first line is Git's synthetic merge tree ID.
printf '%s\n' "$result" | awk '
  NR > 1 && NF {
    count++
    if (count <= 20) print "  " $0
  }
  END { if (count > 20) printf "  ... and %d more conflicting paths\n", count - 20 }
' >&2
exit 1
