#!/usr/bin/env bash
# Stage the paths a refresh declared, including its negative pathspecs.
#
# git add exits 1 when a :(exclude) path is also ignored, and it does that
# after the eligible files are already in the index. The refresh then stops
# before it can commit. Enumerate with the same specs first. Stage only the
# literal names that remain, so an ignored untracked file is not forced in
# and an excluded path stays out even when it is not ignored. An empty
# enumeration is a no-op. If enumeration fails, stage nothing.
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "refresh path staging needs the declared pathspecs." >&2
  exit 1
fi

positive=0
for spec in "$@"; do
  if [[ "$spec" != :\(exclude\)* ]]; then
    positive=1
    break
  fi
done
if [ "$positive" -eq 0 ]; then
  echo "refresh path staging needs a positive declared path." >&2
  exit 1
fi

listed="$(mktemp)"
trap 'rm -f "$listed"' EXIT

# A rebuild writes its evidence documents whether or not main still keeps them.
# One that main holds is updated. One that main retired is not added back.
if ! { git ls-files -m -z -- "$@" && git ls-files -o --exclude-standard -z -- "$@" ":(exclude)docs"; } >"$listed"; then
  echo "refresh path enumeration failed; nothing was staged." >&2
  exit 1
fi

# An empty pathspec file makes git add report that nothing was specified.
# That is not a request to stage the tree.
if [ ! -s "$listed" ]; then
  exit 0
fi

git --literal-pathspecs add --pathspec-from-file="$listed" --pathspec-file-nul
