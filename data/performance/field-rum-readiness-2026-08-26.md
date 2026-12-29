# Field RUM readiness

Grouped production read-back procedure and results for field readiness
metrics. Each surface keeps its own section below.

## Shared procedure

The read-back queries production RUM through the same bounded grammar the
private `/admin/performance` read model uses (`worker/src/lib/performance_query.mjs`,
`worker/src/admin_performance.mjs`): filter on `metric_id`, `surface_id`, and
`component_id`, request one of the fixed windows (`24h`/`7d`/`30d`/`90d`), and
read `sampled_count`, window completeness, and the weighted `p50`/`p75`/`p95`
percentiles Cloudflare Analytics Engine computes server-side. Analytics Engine
never returns raw per-request rows for this dataset — only the aggregate — so a
read-back can only ever report the aggregate, never reconstructed individual
observations.

The repository entry point used for these measurements is:

```bash
ANALYTICS_ACCOUNT_ID=<from worker/wrangler.toml> \
ANALYTICS_READ_TOKEN=<from the logged-in wrangler OAuth session> \
RUM_ANALYTICS_DATASET=crol_rum_observations_v1 \
RUM_MEASURED_SINCE=2026-08-19 \
RUM_MIN_SAMPLED_ROWS=30 \
node tools/read_rum_drift.mjs --out <output-dir>
```

The snappiness read-backs are produced by the read-only producer below. It
reads the deployed Worker's authenticated `/admin/performance` model for the
three existing gate identities and writes only local scratch files — under the
operating system's temporary directory by default, or the directory given with
`--out` — which are not tracked in this repository; the dated results are
recorded in this document. It does not post to the Worker or alter production
data. The credential is
accepted only through a mode-0600 `CITYSCROLL_ADMIN_KEY_FILE` path. Each output
carries `production field` provenance, the served route, deployed code revision,
retained dataset vintage, exact observation window, and the true retained row
count. Analytics Engine returns aggregates rather than raw rows, so no rows are
reconstructed or padded.

```bash
CITYSCROLL_ADMIN_KEY_FILE=<mode-0600-key-file> \
node tools/capture_field_rum_evidence.mjs --out <output-dir>
```

A read-back is retained as evidence only when the window is complete and at
least 30 observations are retained; otherwise it is recorded as
`insufficient_sample`, never rounded up to a pass. Measured values are labeled
measured; estimates stay estimates.

### Amendment: two measurement groups, read separately

The retained dataset now holds two populations that can answer a Notice
performance question, and they are never mixed.

| | Resident | Synthetic |
| --- | --- | --- |
| Retained as | `traffic_class = production` | `traffic_class = synthetic` |
| Population | People using the deployed site | A scheduled probe on a fixed page list |
| Sample floor | 30 | 30 |
| Window anchor | The delivery merge that opened the read-back | The first probe slot after the job is installed |
| Label in every output | `resident` | `synthetic` |

**Why the second group exists.** The Notice surface retains roughly a third of an
observation per day for the primary content-readiness group, so a 30-observation
floor takes about ninety days to fill. That is real traffic volume, not a
sampling setting and not a collector defect: there is nothing to loosen. The site
owner approved a labelled second group so the engineering question — did the
delivered change shorten readiness on the deployed surface — can be answered in
about a week. The resident group keeps its own floor, its own anchor, and its own
declared date; nothing about it changes.

**What synthetic measures.** What the deployed production surface does for the
committed page list in `data/performance/notice-synthetic-probe-pages.json`,
visited with a cold cache, one visit per page per slot, under one fixed mobile
device profile and one fixed network throttle.

**What synthetic cannot claim.** It is not resident experience. It carries no
device or network distribution, because the profile is fixed. It carries no
page-popularity weighting, because every listed page is visited equally often. A
synthetic percentile is never presented as what residents experienced, and a
synthetic and a resident percentile are never combined into one distribution —
`compareMeasurementGroups` in `tools/lib/rum_measurement_groups.mjs` refuses a
cross-group comparison by name rather than producing one with a caveat.

**The marker.** The probe client sets the marker itself: it installs
`CROL_RUM_TRAFFIC_CLASS = "synthetic"` in the page context before any document
script runs, the shipped bootstrap records it, and the delivery leg carries it to
the collector as an explicit `traffic_class=synthetic` query flag which the
collector retains. Nothing infers a class from a user agent, an address, or any
other request property, so an observation with no marker is resident traffic by
construction. The marker is deliberately not carried on the page URL: the Notice
route rewrites an unrecognised hash and a query string changes the edge cache
key, either of which would alter the response being measured.

**How a verdict cites a group.** A verdict names the group, its floor, its
anchor, and its window, in that order — for example, "synthetic group, floor 30,
anchor 2026-09-14T02:07Z, complete 7d window". A verdict that cites the synthetic
group states in the same breath that it is a probe measurement of the deployed
surface and not a resident-experience result. A verdict about resident experience
can only cite the resident group.

**Reading one group.** The single-group entry point applies that group's own
floor and anchor and labels every row:

```bash
ANALYTICS_ACCOUNT_ID=<from worker/wrangler.toml> \
ANALYTICS_READ_TOKEN=<from the logged-in wrangler OAuth session> \
RUM_ANALYTICS_DATASET=crol_rum_observations_v1 \
node tools/read_rum_measurement_group.mjs \
  --group synthetic --metric content_ready_ms --surface notice --component none \
  --window 7d
```

Substituting `--group resident` reads the resident group under the same
procedure. There is no argument that reads both at once. A window that begins
before the group's anchor is recorded as `window_precedes_anchor` and its
percentiles are withheld, so the synthetic group cannot borrow a window it was
not measuring in. `tools/read_rum_drift.mjs` reads each group on its own query
and reports them as separate labelled sections of the daily overlay.

**Where synthetic observations come from.** The `notice-synthetic-probe` job in
`tools/external_schedule_jobs.json` runs four slots a day on the operator's
independent scheduler. It records what it visited, how many observations it
emitted, and what it could not reach, and files an issue only when the probe
itself has failed on three consecutive slots. A slow page is the measurement, not
a fault.

## Notice-context

Primary metric: `component_ready_ms`, surface `notice`, component
`notice-context`. Cited by `docs/evidence/notice-context-readiness/README.md`
and `docs/evidence/notice-context-readiness/read-back.json`.

### 2026-08-19 – 2026-08-26 baseline

- Window: `2026-08-20T01:50:43Z` – `2026-08-26T13:10:50Z`
- Retained observations: 49
- p50 / p75 / p95: 5469.2 ms / 12601.6 ms / 21722.2 ms
- Predates the owner-readiness boundary change delivered in the pull request that
  made primary Notice-context readiness independent of optional enrichment work.
  Recorded as historical context only — not a pass for the p75 ≤ 2500 ms /
  p95 ≤ 5000 ms budget.

### 2026-09-06 production read-back (post-delivery)

- Window: `2026-08-31T03:51:05Z` (delivery merge) – `2026-09-06T12:46:28Z` (latest
  retained observation), a complete window per the same coverage check the private
  read model uses.
- Retained observations: 79 (≥ the 30-observation floor)
- p50 / p75 / p95: 2754.8 ms / 3620.0 ms / 8484.3 ms
- Result: `needs-work`. The delivered change materially shortened the tail relative
  to the August baseline (p75 −71%, p95 −61%), but production has not yet reached the
  p75 ≤ 2500 ms / p95 ≤ 5000 ms budget.
- This is the first production window with a sufficient, complete sample since
  delivery; prior windows checked immediately after delivery were below the
  30-observation floor.

The deterministic fixture comparison remains available through
`node tools/build_notice_context_readiness_evidence.mjs --fixture`; the field
read-back is produced on demand by `tools/capture_field_rum_evidence.mjs`.

### 2026-09-14 bounded production field capture

- Window: `2026-09-07T09:14:26Z` – `2026-09-14T09:14:26Z` (complete seven-day window)
- Retained observations: 127 (≥ the 30-observation floor)
- p50 / p75 / p95: 430.0 ms / 1,039.1 ms / 3,119.8 ms
- Result: `pass` for p75 ≤ 2500 ms and p95 ≤ 5000 ms.

Evidence and provenance: `docs/evidence/notice-context-readiness/read-back.json`.

### Read-back status: Notice cold module path

Opened by the change that moved the five lens module groups off the Notice
route's cold module chain. That change claims no latency improvement; this
read-back is where the effect on the budget is measured.

- Status: **evaluated** in the bounded 2026-09-14 production field capture above.
- Delivered for review: `2026-09-06`. The measurement window opens at the
  delivery merge commit, not at this date.
- Metrics to read, exactly as identified in production:
  - `component_ready_ms`, surface `notice`, component `notice-context` — the
    primary Notice-context readiness group.
  - `content_ready_ms`, surface `notice`, component `none` — the Notice
    primary content-ready group.
- Window length: one complete `7d` window measured from the delivery merge,
  using the shared procedure above.
- Sufficiency: the 30-observation floor applies. A window below the floor is
  recorded as `insufficient_sample` and the percentiles are withheld.
- Budget to evaluate against: p75 ≤ 2500 ms and p95 ≤ 5000 ms, unchanged.
- Comparison point: the `2026-09-06` post-delivery read-back above
  (`component_ready_ms`: p50 2754.8 ms / p75 3620.0 ms / p95 8484.3 ms over 79
  retained observations).
- Delivery-time module measurements for the same change are in
  `docs/evidence/notice-cold-path/README.md`. They are a static measurement of
  the module graph, not a latency claim.

The evaluation belongs to this read-back rather than to the change that opened it.

## Notice first byte

Response-phase metric: `ttfb_ms`, surface `notice`. Cited by
`docs/evidence/notice-edge-response/README.md` and
`docs/evidence/notice-edge-response/read-back.json`.

### 2026-09-06 production read-back

- Window: `2026-08-30T13:38:21Z` – `2026-09-06T13:38:21Z` (complete seven-day
  window), production traffic, from the same lattice read-back the coverage
  report uses.
- Retained observations: 100 (≥ the 30-observation floor)
- p50 / p75 / p95: 250.7 ms / 683.0 ms / 2012.1 ms
- Home over the same window, same collector and population: 61.5 ms /
  184.3 ms / 544.5 ms over 150 retained observations.
- Tail support: the 95th percentile rests on about 5 retained observations for
  Notice and about 8 for Home. The 30-observation floor applies to the
  distribution, not to the tail.
- Devices: not retained. The observation contract carries a coarse device class
  and no device or session identifier, and the read-back builds its device
  dimension for the readiness metrics only, so this metric has no breakdown even
  by class. Neither figure is estimated.

Evidence: `docs/evidence/field-coverage-lattice-read-back/read-back.json`,
projected into `docs/evidence/notice-edge-response/read-back.json` by
`node tools/build_notice_edge_response_evidence.mjs`.

### Open read-back: Notice first byte (pending)

Opened by the change that removed a serial round trip from the Notice response
path and made the record read's cache outcome observable on the response. That
change claims no latency improvement; this read-back is where any effect is
measured.

- Status: **pending**. Not yet evaluated, and not a pass or a failure.
- Delivered for review: `2026-09-06`. The measurement window opens at the
  delivery merge commit, not at this date.
- Metrics to read, exactly as identified in production:
  - `ttfb_ms`, surface `notice` — the Notice first-byte distribution.
  - `ttfb_ms`, surface `home` — the same-window comparison population.
- Window length: one complete `7d` window measured from the delivery merge,
  using the shared procedure above.
- Sufficiency: the 30-observation floor applies. A window below the floor is
  recorded as `insufficient_sample` and the percentiles are withheld. The
  retained observations behind the 95th percentile are reported alongside it.
- Budget to evaluate against: the shared tiers `tools/lib/performance_drift.mjs`
  applies — p75 ≤ 2500 ms and p95 ≤ 5000 ms for the `good` tier. The
  `2026-09-06` distribution above already sits inside that tier, so this
  read-back is a non-regression check against it, not an attempt to reach a
  budget. No first-byte-specific budget is set by the change that opened this
  read-back.
- Comparison point: the `2026-09-06` read-back above (p50 250.7 ms / p75 683.0 ms
  / p95 2012.1 ms over 100 retained observations).
- Also pending in the same window: the record subrequest's cache outcome
  distribution, newly carried on the response as `cs-record` and not yet read
  back from production. It is pending, not zero.

Kept separable from the Notice cold module path read-back above by metric and by
window: that one reads `component_ready_ms` and `content_ready_ms`, this one
reads `ttfb_ms`, and each window opens at its own delivery merge. A change in one
is not evidence about the other.

Delivery-time response-path measurements for the same change are in
`docs/evidence/notice-edge-response/README.md`. They are a structural
measurement of the response path, not a latency claim.

Due once the change has been live in production for one complete window. The
evaluation belongs to this read-back rather than to the change that opened it.

## Notice primary

Primary metric: `content_ready_ms`, surface `notice`, component `none`. Cited by
`docs/evidence/notice-primary-readiness/read-back.json`.

### 2026-09-14 bounded production field capture

- Current window: `2026-09-07T09:14:27Z` – `2026-09-14T09:14:27Z`, complete.
- Retained observations: 127; p50 / p75 / p95: 357.4 / 577.8 / 1,677.9 ms.
- Previous complete window: 102 retained observations; p50 / p75 / p95:
  2,403.6 / 3,389.2 / 6,552.1 ms.
- Result: measured field comparison; the current distribution is within the
  p75 ≤ 2500 ms and p95 ≤ 5000 ms budgets, with p75/p95 deltas of 2,811.4 /
  4,874.2 ms (before minus after).

The aggregate read model does not expose per-row release or device dimensions;
the evidence records that limitation and never reconstructs individual rows.
Evidence and provenance: `docs/evidence/notice-primary-readiness/read-back.json`.

## Browse Contracts

Page-level content readiness: `content_ready_ms`, surface `browse-contracts`,
component `none`. The machine-readable read-back snapshot formerly kept under
`docs/evidence/` is retired; the dated results below are the record, and
`tools/capture_field_rum_evidence.mjs` reproduces a current read-back on demand.

### Pre-intervention field snapshot

- Retained observations: 68
- p50 / p75 / p95: 1809.5 ms / 3264.1 ms / 9622.0 ms
- Cited as the Browse Contracts field distribution before the bounded
  first-page delivery. Historical context only — not a pass for the
  p75 ≤ 2500 ms / p95 ≤ 5000 ms budget.

### 2026-09-06 production read-back (post-delivery)

- Queried at: `2026-09-06T14:10:07.421Z`
- Window: `2026-08-30T14:10:07.000Z` – `2026-09-06T14:10:07.000Z` (complete
  seven-day window)
- Retained observations: 48 (≥ the 30-observation floor)
- p50 / p75 / p95: 2241.4 ms / 3039.3 ms / 7615.4 ms
- Result: `needs-work`. The sample floor is met, but production has not yet
  reached the p75 ≤ 2500 ms / p95 ≤ 5000 ms budget.
- Post-delivery-only window since the delivery merge
  (`2026-09-05T21:09:25Z` – `2026-09-06T14:10:07Z`): 4 retained observations —
  `insufficient_sample`; percentiles withheld.

### 2026-09-14 bounded production field capture

- Window: `2026-09-07T09:14:24Z` – `2026-09-14T09:14:24Z` (complete seven-day window)
- Retained observations: 29 — one below the 30-row floor, so p50/p75/p95 are
  withheld and the gate is not evaluable from this window.
- Result: `insufficient_sample`; the capture records 29, never pads to 30.
- Read endpoint revision: `4736ae3ed1ff`.
