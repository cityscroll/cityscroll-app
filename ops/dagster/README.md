# CityScroll Dagster Data-Plane Orchestration

Self-hosted Dagster code location replacing the monolithic 1x/day `com.cityscroll.first-class-refresh` bash loop.

## Why Dagster
- **Per-cohort failure isolation:** `cohort_procurement` (`shared-procurement-read-model` + `money-award-links`) refreshes and promotes its immutable R2 release group independently of `cohort_meetings`, `cohort_land_use`, and `cohort_contracts_awards`.
- **Automatic exponential backoff retries:** The existing cohorts retry with exponential backoff. The data-store gap and Git delivery steps have no retries. Each fails on an expired window, as it does on any other gap, so the run is reported through the failure sensor. A structured refusal from the Checkbook fenced publisher fails the procurement step at once without retries, because a rerun reads the same ledger and each attempt first rebuilds the whole cohort.
- **High-cadence recovery windows:** `procurement_6h_schedule` runs every 6 hours (4 recovery windows inside the 36h data-plane SLO) and `full_civic_12h_schedule` runs twice daily.
- **Bid openings capture:** `bid_openings_daily_schedule` runs `bid_openings_capture_job` at 9:40 and 15:40 New York time. Its one step, `r2_bid_openings_publish`, runs the capture named by `CITYSCROLL_BID_OPENINGS_PUBLISHER_SCRIPT` with `CITYSCROLL_DATA_STATE_DIR` and publishes `data/bid-openings/dcas.json`. It is in no other job, so an outage at DCAS fails only this run. With the script unset the step reports `publisher_script_not_configured` and publishes nothing.
- **Unified R2 hydration:** `r2_pinned_inputs` invokes `tools/hydrate_r2_inputs.mjs --disposable-tree --include-procurement --allow-stale-procurement` on a clean worktree before any builder runs.
- **Consumer hydration, then producer rebuild:** hydration gives every reader in the tree the active procurement group and leaves a consumer receipt for it. `cohort_procurement` is the producer of the next group, so it runs `tools/rebuild_procurement_release_group.mjs`, which retires that receipt, reruns the fresh inputs the model seals (awards, the Checkbook spine, registered contracts, payments) together with the award links and the sealed model in one run of the shared refresh graph, and exits non-zero unless they are one new cohort. Staging and promotion run only after it succeeds and keep their own freshness, skew, identity and source-cohort checks. The same reviewed release-group switches as the shell runner control staging and activation. Receipts left in the reused worktree by an earlier run are removed before each run.
- **One writer at a time:** both jobs carry the `duckdb_write` run tag, so the instance limit serializes runs, and each job executes its steps one at a time. No two writers share the staging worktree, the retained catalog, or the spine a procurement model seals.
- **Parcel publication:** The full catalog skips the parcel directory. Its separate wave 3 step builds the complete parcel set, checks the shards and population floors, then publishes the directory under the current owner epoch. A failed acquisition leaves the prior release in place and fails that step without repeating the catalog.
- **Bounded host footprint:** `dagster.yaml` caps concurrent runs at `2` (`max_concurrent_runs: 2`) and serializes `duckdb_write` and `r2_publish` resource classes to `1`.

## Refresh parity

The [parity tables](refresh-parity.md) map the former daily refresh to the
current producers. The twice-daily job checks three data-store datasets after
publication. A gap there fails that step only, after the publications before
it, and the failure sensor notifies. The evening run then checks five
Git-tracked datasets for a dated data pull request. Git delivery uses the installed warehouse refresh automation
token for both the branch push and pull request.

The evening job holds only the delivery, in three steps.
`warehouse_data_pr_acquire` fetches what is due from the publishers.
`warehouse_data_pr_verify` rebuilds the committed read models and runs the
pull request test families. `warehouse_data_pr` publishes the pins, commits,
pushes and opens the pull request. A step that exits nonzero, is stopped at
its limit, or starts after its window fails, the steps after it do not run,
and the run is reported through the failure sensor. Each step has four hours,
or until the procurement margin if that comes first.

The delivery worktree has its own bare repository beside it, named after it
with `.git` added. The acquire step makes it when it is missing, from the
prepared checkout's origin, author and hooks directory, and moves an older
worktree to it. The prepared checkout's repository is shared with other tools
on the host. A fetch with a depth limit there truncates the history of every
worktree it has, and the publication gate then cannot see that retained
evidence names commits on the base branch. Pushes from the night's repository
run the prepared checkout's hooks, so they are scanned as before.

Each step records what the night has reached in the delivery worktree
(`.artifacts/warehouse-data-pr-night`), and a run launched on the later steps
alone continues from that record. When the checks fail, merge the fix and
launch a run on `warehouse_data_pr_verify` and `warehouse_data_pr` with the
night's date tag and a new cutoff tag. When only the push or the pull request
failed, launch `warehouse_data_pr` alone: it continues from the commit it
already made. Neither asks the publishers again, which is most of the night.
The verify step first carries the night onto the current base branch, so the
checks run on the fix. Where another refresh merged meanwhile and both changed
a file, what the night acquired is kept, a file it only rewrote is taken from
the base, and the rebuild writes the read models again from both. When the
base has moved a release pin the night cannot be carried: the step checks it on
the commit it was acquired on and says so, and the deliver step replays the
night's commit onto the base, as it does for a night run in one process and
for a base that moves after the checks. That replay keeps the night's copy of
every file it changed, so a read model both refreshes rebuilt can fail the pull
request's freshness checks. A fix for the checks of a night that cannot be
carried has to land before the next acquisition, not this one. The step
refuses, and the night has to be acquired again, when the record is more than
12 hours old. The next acquisition resets the worktree and the record with it.
The deliver step names every dataset, release or pin that any step left on its
prior generation.

The checks read the whole tree, so one input can fail a night's worth of
others. When they fail on a night that staged a held input (an input the
hosted refresh withholds and only this job delivers), the verify step puts
every held input back to the committed bytes, rebuilds and checks once more.
If that passes, the rest of the night is delivered and the run still fails:
its last line names the inputs held back and the checks that failed with
them. If it fails again, or the night staged no held input, nothing is
delivered, as before; after a second failure the held inputs are staged
again as acquired, so the verify step launched again after a fix checks
the whole night. District activity is the one release published before
the rebuild, with the rules snapshot; it goes back with that snapshot, in the
store and in its pin row, and a store that cannot be rolled back refuses the
night. Nothing is acquired again. The second pass is one more rebuild and
one more run of the checks, about 41 minutes on the 2026-12-22 figures
below, inside the same step limit.

The delivery rebuilds the committed read models and runs the pull request
test families, which start `python3` and open Chromium. Before it starts,
each step checks that the shared browser Python environment
(`make setup-a11y`, at `CROL_A11Y_VENV` or
`~/.local/share/cityscroll/a11y-python`) can open the browser, and fails at
once when it cannot. The rebuild and its verification then run with that
environment first on `PATH`.

The same test families need two more things from the host, and the delivery
supplies both. It installs the root lockfile's packages in its own tree with
`npm ci`, again only when the lockfile moves, and stops before acquiring
anything when that install fails. It completes the source checkout's history
when the checkout was provisioned with a truncated one, because the gate asks
whether retained evidence names commits on `main`. An agency history that is
refused against the pinned procurement inputs is put back in the delivery tree
as well as left out of the commit, so the tests read the generation that is
kept.

## Catch-up run after a failed full refresh

The sensor `catch_up_after_failed_full_refresh` looks at the latest run of
`full_civic_12h_schedule` every minute. When that run failed, the sensor starts
a catch-up run in the same window instead of leaving the gap until the next
tick. It is on by default.

**When it starts.** Ten minutes after the last try ended when the code differs
from what that try recorded, otherwise 45 minutes after it ended. The code revision
covers the installed `cityscroll_dagster` sources and the commit of the staging
checkout, so any merge the host has synced counts as a change. The checkout is
also synced by the refresh itself, so a failed run that moved it to a newer
commit counts as well.

**What it runs.** `catalog_publish_refresh_job` when only the optional refresh
step (`r2_gap_refresh`) failed. `full_civic_refresh_job` when any other step
failed, or when the failed steps cannot be read.

**What stops it.**

- Three catch-up runs for one failed refresh, or one that succeeded.
- Any `duckdb_write` run that is queued or in progress.
- Too little time before the procurement margin (15 minutes before the next
  procurement tick): 30 minutes for the publication job, 90 for the full job.
- Less than 60 minutes before the next full tick.
- A failure older than the latest full tick, or a run an operator canceled.
- A failed refresh whose only failures are cohort publish steps that their
  fenced publisher refused with `missed_tick`. The publisher's ledger refuses a
  scheduled tick that starts after the group's recorded horizon, and it refuses
  the same tick again however often it is offered, so no catch-up run starts.
  The skip reason names the refused groups and the failed run, and the failure
  sensor reports the failed run as it does any other. The horizon is corrected
  at the ledger. A `missed_tick` refusal beside any other failed or unfinished
  step, and a refusal with any other code, are repeated like every other
  failure.

The sensor reads the refusal from the failed step's metadata
(`refusal_code`, beside `fenced_publication`), which every refused fenced
publication records. It does not read the ledger.

**Cohort groups.** A full catch-up run stands in for the scheduled run it
repeats: it carries `cityscroll/catch_up_schedule`, and the fenced publishers
are offered each group as that schedule's current tick. Their ledger still
publishes a tick once, so a group the failed run already published is a no-op.
The publication-only catch-up run carries no schedule and is skipped by the
cohort publishers as a manual run. It rebuilds no cohort, some cohort files are
tracked in Git, and the staging checkout is reset to the default branch between
runs, so offering a group from it could publish an older copy.

To turn it off, set `CITYSCROLL_CATCH_UP_SENSOR=off` for the Dagster processes
and restart them, or stop the sensor in the Dagster UI. Each skipped evaluation
gives its reason there.

| Run tag | Meaning |
| --- | --- |
| `cityscroll/catch_up_for` | The failed run this catch-up run repeats |
| `cityscroll/catch_up_schedule` | The schedule a full catch-up run stands in for at the fenced publishers |
| `cityscroll/code_revision` | The code when the run was requested, on full scheduled runs and catch-up runs |
| `cityscroll/optional_refresh_cutoff` | The procurement margin that ends the optional refresh |

## Installed code sync

The code location runs an installed copy of `ops/dagster` (by default
`$DAGSTER_HOME/../ops/dagster`, editable-installed into the Dagster venv), not
the disposable checkout a refresh run syncs. A short-interval job
(`sync-installed-code.sh`, with the launchd template
`com.cityscroll.dagster-installed-code-sync.plist.template`) refreshes the
staging checkout and compares it with the installed copy every five minutes.
It does nothing while `code_drift` and the dependency metadata match.

When the trees differ and no refresh run is in flight or queued, the job backs
up the installed copy with a timestamp, copies `ops/dagster` into place
(excluding caches and egg-info), and reinstalls the package only when its
dependency metadata changed. It then restarts the Dagster daemon and webserver,
waits for every configured code location to report `LOADED`, and confirms
`code_drift` is empty. Any failure restores the backup and reloads it before
exiting non-zero. Backups beyond the last three are pruned. Because the job
defers while a run is active or queued, it never changes code in the middle of
a refresh.

The manual fallback is the same command against the synced checkout:

```bash
"$DAGSTER_HOME/../venv/bin/python" -m cityscroll_dagster.installed_sync \
  --workspace "${CITYSCROLL_DAGSTER_WORKSPACE:-${TMPDIR:-/tmp}/cityscroll-dagster-workspace}"
```

Set `CITYSCROLL_DAGSTER_INSTALL_DIR` when the installed copy lives elsewhere,
`CITYSCROLL_DAGSTER_GRAPHQL_URL` when the webserver is not at
`http://127.0.0.1:3170`, and `CITYSCROLL_DAGSTER_RELOAD_COMMAND` or
`CITYSCROLL_DAGSTER_REINSTALL_COMMAND` to use a service manager or package
manager wrapper.

The first step of every refresh (`r2_pinned_inputs`) compares the loaded
`cityscroll_dagster` sources with the checkout it has just synced and fails the
run before any writer starts when they differ, naming the files. A daemon that
was not reloaded after a merge therefore cannot run with steps missing. The same
check runs by hand with `python -m cityscroll_dagster.runner <checkout>`.

## Fenced procurement publisher (opt-in)

`cohort_procurement` runs on both clocks. After it has rebuilt, staged and
promoted the procurement group as before, it can offer the same run to an
installed fenced publisher that keeps its own group head. That call never
writes the promoted group or its keys, so the promoted group keeps serving in
every state below.

The call is made only when both settings are present:

| Setting | Meaning |
| --- | --- |
| `CITYSCROLL_PROCUREMENT_PUBLISHER_SCRIPT` | Path of the installed publisher entry point |
| `CITYSCROLL_DATA_STATE_DIR` | Directory outside any checkout that holds `ledger.sqlite` |

The producer commit passed as `--revision` is read from the script's own
checkout; see [Producer commit](#producer-commit).

| State | What the step does |
| --- | --- |
| A setting is unset | Logs `not configured` and makes no call |
| The script or the ledger file is absent | Logs it and makes no call |
| The script's producer commit cannot be established | Logs a warning, records `producer_commit_unknown`, makes no call |
| `CITYSCROLL_DATA_REVISION` is set and names another commit | The step fails with `producer_commit_mismatch` and is not retried |
| No verified notice listings and documents generation exists yet | Logs a warning, records `documents_generation_absent`, makes no call |
| Scheduled run | Calls the publisher with `--admission scheduled` and `--schedule` set to the run's own schedule name |
| Manual run | Calls it with `--admission manual` and no schedule |
| Publisher reports nothing due | Records the no-op; the step succeeds |
| Publisher refuses | The step fails and is not retried |
| Publisher exits non-zero without a refusal | The step fails with the ordinary retries |

The award links, read model and Browse query come from the staging worktree
this run rebuilt. The notice listings and procurement documents come from the
optional refresh's last verified generation beside the worktree, because that
refresh never writes them into the worktree. The App revision that built the
inputs is passed as `--app-revision`, separately from the publisher's revision.
[The hook tests](tests/test_procurement_publisher.py) cover each state on both
schedules.

The optional refresh step records which document reader the bid-document refresh used
as `document_reader` in its results. This repository ships no reader. A run with
`CITYSCROLL_DOCUMENT_READER` unset stops with an error that names that variable
([contract](../../docs/document-reader-contract.md)).

The same record carries what the bid-document refresh read again and what it
left: `documents_reread_from_cache`, `documents_reread_from_fetch`,
`documents_left_unread` with `documents_left_unread_reasons`, each row left
unread by notice and document as `documents_left_unread_rows` (the first 40,
then a final `and N more` line), the OCR page counts and pending documents as
`document_ocr_pages`, and `document_failures`. They are copied from that
refresh's own summary, which stays on the scheduler's work volume. A count the
summary does not give is left out of the record, and a step that fails on
another dataset after the documents finished records them in its failure.

## When a run fails

Every failed run, in every code location this scheduler loads, sends one alert
and writes one JSON record. So does a run that finished although one of its
builders failed, because the builder's last output keeps being served. The alert names the job, the step, the time and the
error the step raised. The record adds when each step started and ended, earlier
attempts, the last output of the failed command, what had finished and what never
ran. Values that look like credentials are removed. Records are kept in
`$DAGSTER_HOME/failure-records` (or `CITYSCROLL_FAILURE_RECORD_DIR`), the newest 500.

```sh
python -m cityscroll_dagster.failure_records           # the latest 20, one line each
python -m cityscroll_dagster.failure_records RUN_ID    # one record in full
```

A retry continues from the command that failed:

- **Cohort steps.** Each finished command's output files are copied to
  `<worktree>-run-progress/<run>/`. A retry or re-execution of that run, or the
  catch-up run started for it, puts them back until it reaches a command that has to
  run. They are dropped once another run has built in the worktree or 12 hours have
  passed. A scheduled or forced run never reads them. The log says why a saved
  command was not used.
- **Rerun or new run.** Running a failed run again continues it, even if the
  checkout has moved to newer code since, and the release names the commit that made
  the reused data. To start over on new code, launch a new run. A catch-up run
  continues only on the same commit.
- **Optional refresh and nightly delivery.** `tools/first_class_refresh.mjs
  --progress-dir` keeps each command's log, a `run.json` that is rewritten before and
  after every command, and the files of each finished dataset. A killed run still
  names the command it was in. The next attempt puts finished datasets back for up
  to 12 hours, unless the commit, their commands or their committed copy changed. The
  optional refresh follows the same rules about reruns and other runs as the cohort steps.
- **Partial publication.** The optional refresh publishes the datasets that finished
  and leaves the others on their verified release, then fails and names them. The
  notice listings and the documents read from them publish together or not at all. A
  refresh stopped at its time limit publishes nothing; its retry starts from what
  had finished.

## Fenced cohort publisher (opt-in)

The remaining five cohort release groups (`meetings`, `entity_geo`, `land_use`,
`civic`, and `procurement_catalog`) share one opt-in hook
(`_maybe_publish_cohort_head`). Each group is offered from its own leaf step.
`cohort_procurement` materializes `site/data/analytics_performance_evidence.json`
and records whether that document is usable. The file is not in Git. When the
registered-contract projection is already in the workspace, the analytical
performance-evidence builder writes a fresh document. Otherwise the builder
copies the release the public data plane is serving and keeps it only when the
response digest matches the body. If that document is not materialized, the
`procurement_catalog` leaf skips its offer. The checkbook publisher, the
procurement publisher, and `cohort_procurement` still complete, so a catalog
refusal cannot fail that asset or skip the full catalog publication that
depends on it. The procurement fast clock and the full civic clock both run
the leaf. The other four groups are offered from their own leaf steps in
`full_civic_refresh_job`, each after the asset whose output it publishes:

| Step | Runs after | Offers the group only when |
| --- | --- | --- |
| `cohort_meetings_publish` | `cohort_meetings` | its builders reported no failure in this run |
| `cohort_entity_geo_publish` | `cohort_entity_geo_lookup` | its builders reported no failure in this run |
| `cohort_civic_publish` | `r2_full_catalog_publish` | the catalog publication materialized in this run |
| `cohort_land_use_publish` | `r2_parcel_spines` | the parcel directory was published in this run |
| `cohort_procurement_catalog_publish` | `cohort_procurement` | this run's builders reported no failure and performance evidence was materialized |

Before the `civic` offer, `cohort_civic_publish` runs
`tools/build_community_board_geography.mjs`, because hydration restores a pinned
release that can predate the boundaries reviewed in the checkout. It then runs
`tools/check_community_board_geography_source.mjs`, which asks NYC Open Data
whether either boundary dataset has changed since that review and writes the
answer to `.artifacts/source-checks/community-board-geography.json`. The answer
names the lookup by its SHA-256. The lookup keeps its own build date. If either
command fails, the step records `board_geography` as `build_failed` or
`check_failed` and still offers the group.

When a publisher receipt lists `members_past_limit`, the step logs each one as a
warning and keeps the list in its metadata. The group is still published, so one
old member does not hold back the others.

No asset depends on these steps. A refusal fails only that step, so the catalog,
parcel and optional refresh publications still run, the run is reported as
failed through the failure sensor, and the refused group's head is left as it
was. A step whose upstream did not materialize in the same run (for example a
re-execution of the publish step alone) skips instead of publishing a worktree
another run may have rewritten.

| Setting | Meaning |
| --- | --- |
| `CITYSCROLL_COHORT_PUBLISHER_SCRIPT` | Path of the installed `cohort-publish.mjs` entry point |
| `CITYSCROLL_COHORT_PUBLISHER_GROUPS` | Comma-separated allowlist of enabled groups (default empty) |
| `CITYSCROLL_DATA_STATE_DIR` | Directory outside any checkout that holds `ledger.sqlite` |

When unset, absent, or when the group is not listed in
`CITYSCROLL_COHORT_PUBLISHER_GROUPS`, the asset skips without invoking the
publisher and leaves the incumbent untouched. A run that has no `dagster/schedule_name` tag is a manual run: the step reports
`skipped` with reason `manual run` and does not call the publisher, including
from the unscheduled civic subgroup jobs. An explicit operator cutover run may
set `cityscroll/admission=operator_verified` to offer a functional cutover
publication with a non-scheduled run key without consuming any due slot. A
scheduled run passes admission `scheduled` and the schedule name. Refusals raise a non-retryable
`Failure`; `no_due_slot` no-ops succeed cleanly. [The cohort hook tests](tests/test_cohort_publisher.py)
cover every group and refusal path, and [the isolation tests](tests/test_cohort_publish_isolation.py)
run the full job with each of the four civic groups refusing in turn, and run
both clocks with `procurement_catalog` armed and refusing.

## Producer commit

Every fenced publisher hook (Checkbook, Land, procurement and the cohort groups)
stamps its call with the commit of the code that will run. The hook reads it
from the Git checkout the configured publisher script lives in, so publishers
installed from different snapshots each name their own commit as producer. The
script must be tracked there and the checkout's tracked files must match its
`HEAD`; otherwise the hook logs a warning, records `producer_commit_unknown` and
makes no call, and the incumbent keeps serving.

`CITYSCROLL_DATA_REVISION` is optional. When it is set, it is an expectation:
a snapshot whose commit differs fails the step with `producer_commit_mismatch`
and no retries, before the publisher is called.
[The producer-commit tests](tests/test_producer_commit.py) cover the derivation,
the mismatch refusal and each unestablishable case against real fixture
checkouts.

## Local / Operator Setup

```bash
export DAGSTER_HOME="${DAGSTER_HOME:-/var/lib/cityscroll-dagster/home}"
export DAGSTER_STORAGE_DIR="${DAGSTER_STORAGE_DIR:-/var/lib/cityscroll-dagster/storage}"
mkdir -p "$DAGSTER_HOME" "$DAGSTER_STORAGE_DIR"
cp ops/dagster/dagster.yaml "$DAGSTER_HOME/dagster.yaml"

export CITYSCROLL_DAGSTER_INSTALL_DIR="${CITYSCROLL_DAGSTER_INSTALL_DIR:-$DAGSTER_HOME/../ops/dagster}"
mkdir -p "$CITYSCROLL_DAGSTER_INSTALL_DIR"
cp -R ops/dagster/. "$CITYSCROLL_DAGSTER_INSTALL_DIR/"
uv venv "$DAGSTER_HOME/../venv" --python 3.12
uv pip install --python "$DAGSTER_HOME/../venv/bin/python" -e "$CITYSCROLL_DAGSTER_INSTALL_DIR"

# Run tests (CI runs the same suite; see docs/ci.md#scheduler-tests)
"$DAGSTER_HOME/../venv/bin/python" -m unittest discover -s ops/dagster/tests

# Start webserver + daemon
"$DAGSTER_HOME/../venv/bin/dagster-webserver" -m cityscroll_dagster.definitions -h 0.0.0.0 -p 3170
"$DAGSTER_HOME/../venv/bin/dagster-daemon" run -m cityscroll_dagster.definitions
```
