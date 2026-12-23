# Continuous integration

## Merge-queue check trim

The site owner approved trimming the merge-queue (`merge_group`) build to the
checks that depend on the merge base, so a queue entry finishes in roughly
15–20 minutes instead of 45+. Every `pull_request` run and every post-merge
`push` to `main` keeps the full check set apart from the changelog-only,
docs-only, and focused homepage content paths, which retain the required check
contexts while running their bounded checks.

Only the slow browser-driven classes are trimmed on `merge_group`: accessibility
shards and their aggregator, plus the performance serial baseline and raw-sample shards.
The fixture-backed functional gap shards and their required aggregate run on both pull
requests and `merge_group`. The performance budgets aggregate is also
skipped on `merge_group` because it has no inputs once those pilots are absent
and would otherwise fail red. Reading-level stays on `merge_group` and remains
ruleset-required: it is cheap and guards copy that other merges can change.
Trimmed jobs use `if: always() && github.event_name != 'merge_group'` so their
check names are absent for queue builds rather than reported as skipped-failures.

### Ruleset required-status-check lists

The repository ruleset `main merge queue` lists required status checks by name.
A required check that never reports on a `merge_group` build blocks the queue
forever. After this trim lands, apply these exact lists to that ruleset (via
`tools/merge_queue_policy.json` / `tools/apply_merge_queue_policy.mjs`):

**Remove from the ruleset required list**

- `Accessibility + language gate (axe on every PR)`

**Remain in the ruleset required list**

- `Unit tests (site + worker)`
- `Reading-level ratchet gate (readable-or-else)`
- `Functional browser tests`

### Still run on `merge_group` (not all are ruleset-required)

These jobs must still run and report on merge-group builds even when they are
not ruleset-required contexts:

- the `Unit tests (site + worker)` aggregator on every build; its Unit families
  run unless the diff takes the changelog-only, docs-only, or focused homepage
  content fast path described in
  [`docs/release/cloudflare-native-builds.md`](release/cloudflare-native-builds.md#homepage-copy-changes)
- every Time-travel shifted family (`Time-travel (…)` matrix)
- `Merge-group inventory preflight`
- `Scheduler tests (ops/dagster)` when the scheduler paths changed (see
  [Scheduler tests](#scheduler-tests))
- `Shared browser site artifact`
- every required Functional browser shard and the `Functional browser tests` aggregator
- Architecture reconciliation (`Reconcile architecture evidence`)
- Home path leak guard (`Reject absolute home paths`)
- Pages-bundle no-Node-built-ins gate (inside Unit family `site-node`, via
  `tools/check_pages_bundle_node_builtins.mjs` and
  `test/pages_bundle_node_builtins.test.mjs`)

### Risk

Combination-only regressions in the trimmed accessibility and performance classes
surface on the post-merge `push` to `main` run, which still executes the full set.
The functional checks that previously existed only in the local full preflight now
block the merge queue through their dedicated required aggregate.

## Merge-queue throughput

The repository shares a free-plan runner pool (20 concurrent jobs) across every
workflow. Measured over one week of run history: one merge-group build needs a
median 14 concurrent runners, the 12-shard Time-travel matrix re-ran in full on
every `pull_request` push (the single largest runner consumer during load
spikes), and the previous 5-minute batching window almost never batched (0.88
lands per merge-group build), so bursts starved the queue and evicted entries.
Four changes, approved by the site owner, address this:

- **Ruleset stays at the declared policy.** `tools/merge_queue_policy.json`
  remains the source of truth: three required checks (Unit, Reading-level,
  Functional browser tests) and a 60-minute check response timeout. The
  scheduled merge-pipeline-guard workflow now runs
  `node tools/apply_merge_queue_policy.mjs --check`, so live ruleset drift from
  the file fails visibly instead of persisting silently.
- **Time-travel no longer runs on `pull_request`.** The matrix runs on
  `merge_group` (informational — its contexts are not ruleset-required), on
  `push` to `main`, on manual dispatch, and on a daily off-peak schedule
  (05:17 UTC). Time-shift regression signal on an individual PR is traded for
  roughly a quarter of peak runner demand; a shifted-clock failure still
  surfaces the same day through the post-merge full suite or the scheduled
  sweep.
- **Batching window is 15 minutes.** `min_entries_to_merge_wait_minutes` is 15
  so near-simultaneous green PRs share one merge-group build (2–4 entries per
  train at observed arrival rates) instead of each occupying a singleton train.
- **Home path leak guard pushes are main-only.** Its `push` trigger is scoped
  to `main`, so branch churn from automation and merge-queue bookkeeping
  branches no longer spawns single-job runs.

## Scheduler tests

`Scheduler tests (ops/dagster)` runs the unittest suite in `ops/dagster/tests`
on Python 3.12 with the dagster version pinned in
[`ops/dagster/tests/requirements.txt`](../ops/dagster/tests/requirements.txt).
That pin is the version the scheduler host runs; `ops/dagster/pyproject.toml`
only sets a lower bound, so change the pin when the host is upgraded.

The job runs on `pull_request` and `merge_group` when the `scheduler` path
filter in `ci.yml` matches, and on every daily scheduled run. The filter covers
`ops/dagster/**`, the release catalog under `ops/first-class-refresh/`, the
refresh tools and fixtures the tests execute, and the tool and warehouse
libraries those tools import. The browser modules those tools import are not in
the filter; a break that arrives only through one of them shows on the next
scheduled run. When the filter does not match, the job is skipped and starts no
runner.

It is not a ruleset-required context. The required `Unit tests (site + worker)`
aggregate fails when the job ran and did not succeed, so a failing scheduler
test blocks the pull request and the merge queue without a ruleset change. A
skipped test also fails the job: several tests skip themselves when Node or
rsync is missing, and a runner image change must not drop them silently.

To run the suite locally, from `ops/dagster` with that runtime installed:

```bash
python -m unittest $(ls tests/test_*.py | sed -e 's#/#.#' -e 's#\.py$##')
```

## Invariant-driven verification

For changes that introduce or affect universal correctness rules, see
[`docs/invariant-verification.md`](invariant-verification.md) for the pre-edit
eligibility rule, method ladder, disposable-worktree mutation control, and
independent reviewer rubric. Validate `cityscroll.invariant_check.v1` receipts
offline with `node tools/validate_invariant_check.mjs <receipt.json>` (covered
by `test/invariant_check_receipt.test.mjs` inside the `site-node` unit family).
Do not commit a growing per-PR receipt log into public Git.

## Real-route paint

The pull-request performance job loads a local static server without network
throttling, covers three journeys, and is skipped on `merge_group`. A lab
first paint from that job is not what a phone on a slow network records.

`Real route paint` (`.github/workflows/real-route-paint.yml`) is a separate
workflow. It runs on a daily schedule at 06:43 UTC, on manual dispatch, and
after a successful production Pages or Worker deploy. It does not run on
`pull_request` or `merge_group`, and it is not a ruleset-required check, so
the report does not block merges.

Each run loads these deployed routes three times:

- `/now/`
- `/meetings/`
- `/near-you/`
- `/search/?q=housing`
- `/browse/contracts/`
- `/wincitywork/live`

The browser is 390 CSS pixels wide, the network is 1.6 Mbps with 150 ms
latency, and the CPU is slowed to 4x. Requests to the product telemetry
endpoint and to third-party analytics hosts are blocked. The report records
the median time to first byte, first contentful paint, largest contentful
paint, cumulative layout shift, and transfer size.

The goals are first contentful paint 1000 ms, largest contentful paint
2500 ms, and cumulative layout shift 0.1. Routes that miss a goal on the
2026-12-22 production sample are stored as the named baseline
`real-route-paint-2026-12-22` in `tools/real_route_paint.mjs`. A later run
fails when a median is slower than that baseline. Edits to the baseline may
only lower a ceiling. The headroom above each measured median is 10 percent,
and at least 50 ms or 0.02 cumulative layout shift, rounded upward to 50 ms
or 0.01.

| Route | Median that missed | Ceiling |
| --- | --- | --- |
| `/now/` | first paint 2716 ms, largest paint 2716 ms | 3000 ms, 3000 ms |
| `/meetings/` | first paint 2684 ms, largest paint 2684 ms | 3000 ms, 3000 ms |
| `/near-you/` | first paint 1128 ms, layout shift 0.258 | 1250 ms, 0.29 |
| `/search/?q=housing` | first paint 1084 ms | 1200 ms |
| `/browse/contracts/` | first paint 1064 ms | 1200 ms |
| `/wincitywork/live` | layout shift 0.218 | 0.24 |
