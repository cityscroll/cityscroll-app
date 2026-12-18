# CityScroll Dagster Data-Plane Orchestration

Self-hosted Dagster code location replacing the monolithic 1x/day `com.cityscroll.first-class-refresh` bash loop.

## Why Dagster
- **Per-cohort failure isolation:** `cohort_procurement` (`shared-procurement-read-model` + `money-award-links`) refreshes and promotes its immutable R2 release group independently of `cohort_meetings`, `cohort_land_use`, and `cohort_contracts_awards`.
- **Automatic exponential backoff retries:** The existing cohorts retry with exponential backoff. The data-store gap and Git delivery steps skip expired windows and have no retries. A structured refusal from the Checkbook fenced publisher fails the procurement step at once without retries, because a rerun reads the same ledger and each attempt first rebuilds the whole cohort.
- **High-cadence recovery windows:** `procurement_6h_schedule` runs every 6 hours (4 recovery windows inside the 36h data-plane SLO) and `full_civic_12h_schedule` runs twice daily.
- **Unified R2 hydration:** `r2_pinned_inputs` invokes `tools/hydrate_r2_inputs.mjs --disposable-tree --include-procurement --allow-stale-procurement` on a clean worktree before any builder runs.
- **Consumer hydration, then producer rebuild:** hydration gives every reader in the tree the active procurement group and leaves a consumer receipt for it. `cohort_procurement` is the producer of the next group, so it runs `tools/rebuild_procurement_release_group.mjs`, which retires that receipt, reruns the fresh inputs the model seals (awards, the Checkbook spine, registered contracts, payments) together with the award links and the sealed model in one run of the shared refresh graph, and exits non-zero unless they are one new cohort. Staging and promotion run only after it succeeds and keep their own freshness, skew, identity and source-cohort checks. The same reviewed release-group switches as the shell runner control staging and activation. Receipts left in the reused worktree by an earlier run are removed before each run.
- **One writer at a time:** both jobs carry the `duckdb_write` run tag, so the instance limit serializes runs, and each job executes its steps one at a time. No two writers share the staging worktree, the retained catalog, or the spine a procurement model seals.
- **Parcel publication:** The full catalog skips the parcel directory. Its separate wave 3 step builds the complete parcel set, checks the shards and population floors, then publishes the directory under the current owner epoch. A failed acquisition leaves the prior release in place and fails that step without repeating the catalog.
- **Bounded host footprint:** `dagster.yaml` caps concurrent runs at `2` (`max_concurrent_runs: 2`) and serializes `duckdb_write` and `r2_publish` resource classes to `1`.

## Refresh parity

The [parity tables](refresh-parity.md) map the former daily refresh to the
current producers. The twice-daily job checks three data-store datasets after
publication. The evening run then checks five Git-tracked datasets for a dated
data pull request. Git delivery uses the installed warehouse refresh automation
token for both the branch push and pull request.

After merge, re-sync the installed orchestration copy on the warehouse machine
and reload the code location so the full schedule picks up the Git delivery
asset and daily date tag.

The first step of every refresh (`r2_pinned_inputs`) compares the loaded
`cityscroll_dagster` sources with the checkout it has just synced and fails the
run before any writer starts when they differ, naming the files. A daemon that
was not reloaded after a merge therefore cannot run with steps missing. The same
check runs by hand with `python -m cityscroll_dagster.runner <checkout>`.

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
