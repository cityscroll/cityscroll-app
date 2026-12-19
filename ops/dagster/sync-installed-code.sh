#!/usr/bin/env bash
# Short-interval trigger for the installed Dagster code sync.
#
# Runs outside a refresh run: it refreshes the staging checkout, compares its
# ops/dagster copy with the installed copy, and defers whenever a refresh run is
# queued or in flight. See README.md in this directory.
set -euo pipefail

: "${CITYSCROLL_REPO:?set CITYSCROLL_REPO to the source checkout}"
: "${CITYSCROLL_DAGSTER_WORKSPACE:?set CITYSCROLL_DAGSTER_WORKSPACE to the synced checkout worktree}"
: "${CITYSCROLL_DAGSTER_PYTHON:?set CITYSCROLL_DAGSTER_PYTHON to the Dagster venv python}"

exec "$CITYSCROLL_DAGSTER_PYTHON" -m cityscroll_dagster.installed_sync \
  --sync-checkout \
  --workspace "$CITYSCROLL_DAGSTER_WORKSPACE" \
  "$@"
