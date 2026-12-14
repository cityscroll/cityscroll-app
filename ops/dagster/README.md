# CityScroll Dagster Data-Plane Orchestration

Self-hosted Dagster code location replacing the monolithic 1x/day `com.cityscroll.first-class-refresh` bash loop.

## Why Dagster
- **Per-cohort failure isolation:** `cohort_procurement` (`shared-procurement-read-model` + `money-award-links`) refreshes and promotes its immutable R2 release group independently of `cohort_meetings`, `cohort_land_use`, and `cohort_contracts_awards`.
- **Automatic exponential backoff retries:** Every asset carries `RetryPolicy(max_retries=3, delay=60, backoff=EXPONENTIAL, jitter=PLUS_MINUS)`.
- **High-cadence recovery windows:** `procurement_6h_schedule` runs every 6 hours (4 recovery windows inside the 36h data-plane SLO) and `full_civic_12h_schedule` runs twice daily.
- **Unified R2 hydration:** `r2_pinned_inputs` invokes `tools/hydrate_r2_inputs.mjs --disposable-tree --include-procurement --allow-stale-procurement` on a clean worktree before any builder runs.
- **Bounded host footprint:** `dagster.yaml` caps concurrent runs at `2` (`max_concurrent_runs: 2`) and serializes `duckdb_write` and `r2_publish` resource classes to `1`.

## Local / Operator Setup

```bash
export DAGSTER_HOME="${DAGSTER_HOME:-/var/lib/cityscroll-dagster/home}"
export DAGSTER_STORAGE_DIR="${DAGSTER_STORAGE_DIR:-/var/lib/cityscroll-dagster/storage}"
mkdir -p "$DAGSTER_HOME" "$DAGSTER_STORAGE_DIR"
cp ops/dagster/dagster.yaml "$DAGSTER_HOME/dagster.yaml"

uv venv "$DAGSTER_HOME/../venv" --python 3.12
uv pip install --python "$DAGSTER_HOME/../venv/bin/python" -e ops/dagster

# Run tests
"$DAGSTER_HOME/../venv/bin/python" -m unittest discover -s ops/dagster/tests

# Start webserver + daemon
"$DAGSTER_HOME/../venv/bin/dagster-webserver" -m cityscroll_dagster.definitions -h 0.0.0.0 -p 3170
"$DAGSTER_HOME/../venv/bin/dagster-daemon" run -m cityscroll_dagster.definitions
```
