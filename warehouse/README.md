# CityScroll data warehouse (WH-01…WH-06 + RC-1 + entity-intelligence index)

DuckDB + parquet lake **inside this repo**, for offline ownership of NYC bulk
sources and batch joins. Public browser routes stay **precompute-first** — the
warehouse is the factory; the Worker is the shop window.

Design authority: estate vision report
`cityscroll-data-warehouse-vision` (cards WH-01…WH-05). Project constraints:

1. **Inside CityScroll** — `warehouse/` (not a sibling repo).
2. **Incremental** — WH-01 scaffold; WH-02 packs **one** full Socrata export at
   a time (never parallel City Record + payroll + ZAP).
3. **CPU-disciplined** — never repeat the OpenL3 full-blast CPU hog. Ingest is
   single-job, headroom-gated, `taskpolicy -b` / `nice` wrapped. Tiny `$limit`
   by default; a complete export only via `--bulk --ack-large`.

## Layout

```
warehouse/
  datasets.v0.json     # parameterized dataset registry + wh02_pack plan
  manifests/           # committed load manifests (checksums, queue status)
  fixtures/            # tiny samples (fixture + bulk_sample slices)
  raw/                 # downloaded source files   (gitignored bulk)
  parquet/             # columnar tables           (gitignored)
  duckdb/              # cityscroll.duckdb catalog (gitignored)
  receipts/            # run receipts; proof/ is committed
  sql/examples/        # example queries for the seam
  scripts/             # CPU-capped ingest + query CLI (Python + DuckDB)
  lib/                 # Node query seam (spawns Python DuckDB)
  requirements.txt     # duckdb for warehouse/.venv only
```

Override the data root (Mini volume / external disk):

```bash
export CITYSCROLL_WAREHOUSE_ROOT=/path/to/cityscroll-warehouse
```

Code and fixtures stay in-repo; large raw/parquet always gitignored (or live
only under `CITYSCROLL_WAREHOUSE_ROOT`).

## Setup (once)

```bash
python3 -m venv warehouse/.venv
warehouse/.venv/bin/pip install -r warehouse/requirements.txt
```

## WH-01 proof (tiny, offline)

```bash
warehouse/.venv/bin/python warehouse/scripts/ingest.py \
  --dataset ocp-recent-contract-awards \
  --from-fixture \
  --limit 5
```

Then query:

```bash
warehouse/.venv/bin/python warehouse/scripts/query.py \
  --sql "SELECT COUNT(*) AS n FROM ocp_recent_contract_awards"

warehouse/.venv/bin/python warehouse/scripts/query.py \
  --sql-file warehouse/sql/examples/ocp_awards_by_agency.sql

node warehouse/lib/query.mjs \
  --sql "SELECT agency_name, COUNT(*) AS n FROM ocp_recent_contract_awards GROUP BY 1"
```

## RC-4 ABO residual measurement

The ABO collector is a measured join pipeline, separate from the existing
authority-wide recent-award cache. It refreshes a fixed City Record residual
sample and each mapped ABO authority with a named User-Agent, checkpoints every
page, waits at least 250 ms between live requests, and stops without retry on
HTTP 403. Fixture proof is offline:

```bash
warehouse/.venv/bin/python warehouse/scripts/abo_awards_run.py \
  --from-fixture --force-headroom
warehouse/.venv/bin/python warehouse/scripts/query.py \
  --sql-file warehouse/sql/examples/abo_residual_verify.sql
```

Tables: `abo_residual_notice`, `abo_procurement_award`,
`abo_residual_candidate`, `abo_residual_match`, and
`abo_residual_measurement`. The committed proof records 1/50 joined (2%), 50%
fuzzy precision, and zero materialized matches. The site/Worker payload twins
therefore contain an explicit stopped bridge and an empty match map; they do not
authorize a reader surface.

Optional tiny **live** SODA slice (still capped; not full bulk):

```bash
# headroom first (estate headroom.py — set HEADROOM_BIN if not on the default path)
python3 "$HEADROOM_BIN"   # or: python3 path/to/headroom.py

warehouse/.venv/bin/python warehouse/scripts/ingest.py \
  --dataset ocp-recent-contract-awards \
  --limit 50
```

## WH-02 first bulk pack (full export, still capped)

**One dataset at a time.** Primary queue (smallest/most-valuable first among the
card sources): OCP awards `qyyg-4tf5` → ZAP projects `hgx4-8ukb` → ZAP BBL
`2iga-a6mk` → City Record `dg92-zbpx` (largest last). Committed plan + checksums:
`warehouse/manifests/wh02_load_manifest.json`.

```bash
python3 "$HEADROOM_BIN"   # CONSTRAINED → defer

warehouse/.venv/bin/python warehouse/scripts/ingest.py \
  --dataset ocp-recent-contract-awards \
  --bulk --ack-large \
  --write-sample 25

warehouse/.venv/bin/python warehouse/scripts/query.py \
  --sql-file warehouse/sql/examples/ocp_bulk_verify.sql

warehouse/.venv/bin/python warehouse/scripts/write_load_manifest.py \
  --headroom-line "$(python3 \"$HEADROOM_BIN\" 2>&1 | tail -1)"
```

Raw CSV / parquet / DuckDB stay **gitignored**. Git gets: registry, runner,
proof receipt (`receipts/proof/*_bulk_latest.json`), small `bulk_sample.csv`,
and the load manifest (sha256 + row counts + remaining queue). Re-run the
commands above on Mini or a green MacBook to materialize bulk data.

Verify the durable manifest and receipts from a normal checkout with:

```bash
python3 warehouse/scripts/verify_bulk_receipts.py --check
```

The check validates source URL/clock/checksum, raw and Parquet counts, the
recorded schema, catalog table, CPU policy, and Git tracking policy. If the
ignored raw/Parquet files are not retained on the current machine, it reports
that fact as a warning; it never presents receipt metadata as a local snapshot.
On `--resume`, raw and Parquet metadata are revalidated before a stage is
skipped, and a failed capped conversion stops rather than falling back to an
uncapped conversion.

**Do not** start the next dataset until headroom is still green after the
previous pack. Loaded: OCP + `zap-projects` + `zap-bbl`. Next: `city-record`.

## DOF Tax Lien Sale Lists

Dataset `dof-tax-lien-sale-lists` (`9rz4-mjek`) uses the resumable 50,000-row
SODA paging path because the publisher exposes notice-stage rows rather than a
single downloadable snapshot. Materialize and verify it one dataset at a time:

```bash
python3 "$HEADROOM_BIN"
warehouse/.venv/bin/python warehouse/scripts/ingest.py \
  --dataset dof-tax-lien-sale-lists --bulk --ack-large --resume
warehouse/.venv/bin/python warehouse/scripts/query.py \
  --sql-file warehouse/sql/examples/tax_lien_sale_bulk_verify.sql
```

The raw CSV, parquet, and DuckDB table remain gitignored. The committed proof
receipt records the full row count and checksum. Prediction snapshots are built
from this table by `tools/build_tax_lien_sale_predictions.mjs`; the builder
requires at least three completed historical cycles before the held-out cycle.

## CPU discipline (baked into the runner)

| Guard | Behavior |
|---|---|
| **Single-job lock** | `warehouse/.ingest.lock` — second concurrent ingest exits |
| **Headroom gate** | Calls estate `headroom.py --json`; CONSTRAINED refuses (override only with `--force-headroom` for tiny proof) |
| **Row caps** | Default ≤50; soft ack above 1000 (`--ack-large`); hard cap 10k on SODA `$limit` without ack |
| **Bulk export** | `--bulk --ack-large` → complete export (still one job + headroom + wrap). A dataset declaring `bulk_export` uses verified resource-API pages; the rest still name `rows.csv?accessType=DOWNLOAD` |
| **taskpolicy / nice** | Live/bulk convert path runs under `headroom.py wrap` → `taskpolicy -b` |
| **DuckDB threads** | `PRAGMA threads=1` on convert + catalog |
| **One dataset per invocation** | No fan-out multi-source bulk download in this CLI |

Heavy work should prefer an overnight batch host, or a capped local batch when
headroom is OK. Never launch parallel full City Record + payroll downloads on
a developer laptop.

## Procurement plans (RC-1)

`procurement_plans_run.py` is the host-side collector for the official FY2027
MOCS LL63 and LL1 XLSX indexes plus Capital Projects Dashboard `fb86-vt7u`.
It uses conditional checkpoints, a minimum 1.2-second source cadence, content
hashes, and the shared single-job/headroom guards. Each City Record/PASSPort
bridge is measured independently on a fixed sample; a path emits no edge below
30% or while an agency+title+time candidate lacks a review label.

```bash
warehouse/.venv/bin/python warehouse/scripts/procurement_plans_run.py \
  --from-fixture --force-headroom --output-dir warehouse/raw/procurement-plans-fixture

# Stage two only: live/publish with green headroom. Re-runs resume checkpoints.
warehouse/.venv/bin/python warehouse/scripts/procurement_plans_run.py --publish
```

Tables: `mocs_procurement_plan_files`, `mocs_procurement_plans`,
`capital_projects_dashboard`, and `procurement_plan_bridge_edges`. Stage one
commits the fixture receipt and `site/data/procurement_planning_payload.schema.json`;
it enables no production rows or edges. The dependent Money reader is a later
delivery unit after the production measurement lands.

The public materialization uses `site/data/procurement_planning_payload.json`
as a checksum manifest over deterministic 10,000-row JSON shards in
`site/data/procurement_planning_payload/`. The collector rejects any shard over
20 MiB, leaving deployment headroom below the static-host asset limit while the
raw warehouse payload remains a single resumable build artifact.

## Checkbook Contracts population

`checkbook_contracts.mjs` collects explicit fiscal-year partitions from the
official Checkbook Contracts XML API. Pages are resumable from a gitignored
checkpoint and carry per-page SHA-256 hashes. A pull stops without publishing
if `record_count` changes or parsed rows do not equal the API denominator.
Prime-vendor and subvendor slices collapse to one exact `prime_contract_id`;
names never become contract identity keys.

```bash
# Offline proof (two pages, including one prime/subvendor pair).
node warehouse/scripts/checkbook_contracts.mjs --from-fixture \
  --fiscal-years 2026 --page-size 2 --graph-cap 2 \
  --stage-dir .generated/checkbook-contracts-fixture \
  --receipt .generated/checkbook-contracts-fixture/receipt.json \
  --snapshot .generated/checkbook-contracts-fixture/normalized.json

# Population refresh. Graph publication uses the City Record Award window
# (valid amount, last 365 days) rather than a separate numeric cap.
node warehouse/scripts/checkbook_contracts.mjs --publish \
  --refresh --fiscal-years 2025,2026,2027 --page-size 999
node warehouse/scripts/checkbook_contracts.mjs --check
```

## AP-08: independent Checkbook payment population

`checkbook_payment_population.mjs` is a separate acquisition contract from the
bounded `checkbook_spending.mjs` graph-enrichment collector. It requests the
citywide Checkbook Spending `c` (contract spending) category as complete
fiscal-year partitions, retains the publisher fields and every transaction,
and records negative check amounts as reversals. The receipt's publisher
`record_count`, XML row count, normalized row count, and net amount must all
reconcile before the run is complete. Its `source.acquisition_mode` distinguishes
live publisher acquisition, retained pages, and fixture proof. `source.pulled_at`
is the oldest dated page observation in the complete population; if any reused
page is undated, the population remains honestly undated. The source population
is not a contract ID sample and must not be used to imply coverage for other
fiscal years or spending categories.

Offline proof:

```bash
node warehouse/scripts/checkbook_payment_population.mjs \
  --from-fixture --fiscal-years 2026 --page-size 2 \
  --stage-dir .generated/checkbook-payment-population-fixture \
  --receipt .generated/checkbook-payment-population-fixture/receipt.json \
  --output .generated/checkbook-payment-population-fixture/payments.csv
```

Convert a collected CSV with the warehouse's single-threaded DuckDB/Parquet
path and retain its conversion receipt:

```bash
warehouse/.venv/bin/python warehouse/scripts/convert_checkbook_payment_population.py \
  --csv warehouse/raw/checkbook-payment-population/payments.csv \
  --parquet warehouse/parquet/checkbook-payment-population/payments.parquet \
  --source-receipt warehouse/receipts/proof/checkbook_payment_population_latest.json \
  --receipt warehouse/receipts/checkbook-payment-population-conversion.json
```

The agency query proof is
`warehouse/sql/examples/checkbook_payment_population_by_agency.sql`.

`tools/build_analytical_payments.mjs` replaces the public analytical projection
only from a dated, complete, reconciled live-publisher receipt whose normalized
row counts and CSV checksum match the input. Fixture receipts remain usable with
an explicitly isolated output path, but cannot replace the public default.

The committed denominator and overlap receipt is
`warehouse/receipts/proof/checkbook_contracts_population_latest.json`.
Live Checkbook/PASSPort objects are admitted by
`site/crol_notice_publication_policy.mjs` — the same valid-amount and 365-day
rule that already publishes City Record Award notices — and stored in
`site/data/procurement_spine_sources.json`. That window is not citywide
coverage. `--graph-cap` remains a tests-only bound.


## Checkbook Spending payment retention

`checkbook_spending.mjs` seeds the population-backed Checkbook Contracts graph,
pulls Spending by exact `contract_id` (PIN is rejected on the Spending domain),
and retains **individual payment rows** as `source_records`-shaped snapshots —
not spent-to-date summaries alone. A stratified kill sample must clear
usefulness ≥30% and precision ≥95% before the graph slice publishes.

```bash
node warehouse/scripts/checkbook_spending.mjs --from-fixture --kill-sample 5
node warehouse/scripts/checkbook_spending.mjs --kill-sample 50 --publish
node warehouse/scripts/checkbook_spending.mjs --check
```

The public receipt is
`warehouse/receipts/proof/checkbook_spending_population_latest.json`; the dated
verification receipt lives under
`site/data/checkbook_spending_sources/verification_receipts/`.


## ZAP milestone and disposition statistics

The ZAP bulk receipt profiles milestone/status-date coverage used by the land
prediction models. The full re-materialization must retain non-null min/max
milestone dates and certification-to-final-action pair counts:

```bash
warehouse/.venv/bin/python warehouse/scripts/ingest.py \
  --dataset zap-projects --bulk --ack-large --write-sample 25
warehouse/.venv/bin/python warehouse/scripts/query.py \
  --sql-file warehouse/sql/examples/zap_bulk_verify.sql
node warehouse/scripts/fetch_zap_action_outcomes.mjs
node tools/build_zoning_statistics.mjs
node tools/build_zoning_statistics.mjs --check
```

The bounded action-outcome pass is resumable under the gitignored
`warehouse/raw/zap-action-outcomes/` cache. Committed outputs are the site and
Worker cohort twins plus
`warehouse/receipts/proof/zap-zoning-statistics_latest.json`. The model uses an
unconditioned action-type/borough cohort with an n>=20 back-off; applicant
conditioning belongs in a separate model.

## Incremental / resumable pattern

- Snapshots are **immutable**: `raw/<dataset>/snapshot_date=YYYY-MM-DD/…` and
  matching `parquet/…`.
- Receipts record sha256, row counts, source mode (`fixture` | `soda_limit` |
  `soda_bulk`), headroom snapshots, and catalog registration.
- `--resume` skips stages whose outputs already exist for that snapshot.
- Full `rows.csv?accessType=DOWNLOAD` was the WH-02 path (`--bulk --ack-large`).
  The publisher now answers that export with HTTP 410, and the runner reports
  it as a failure rather than keeping an older snapshot quietly.
- A dataset that declares `bulk_export` in `datasets.v0.json` (Recent Contract
  Awards) acquires the complete set from the supported resource API instead,
  in key-ordered pages (`scripts/soda_verified_export.py`). The export is
  accepted only when the publisher's schema lists every required field and
  every page carries that header; the rows acquired equal the publisher's
  count and sit inside the declared floor and ceiling; the key is present,
  unique and ascending across pages; the newest record is the publisher's
  newest and not older than the last accepted export; and the publisher's
  census and update stamp are the same before and after paging. Row, byte and
  wall-clock bounds apply to the whole run. Pages are staged privately and the
  snapshot file is replaced by one rename after every check passes, so a
  refused or interrupted run leaves the last accepted raw file, parquet and
  catalog as they were. The receipt records the SHA-256 and whether it equals
  the last accepted export. The contract runs against a loopback fake
  publisher:

  ```bash
  node --test test/warehouse_verified_export.test.mjs
  ```
- The one-source delta proof is City Record only. It uses the source-specific
  exclusive `(start_date, request_id)` cursor and writes deterministic UTF-8 CSV
  under `raw/city-record/delta_date=YYYY-MM-DD/`, with a
  checkpoint and receipt beside `rows.csv`. A fixture proof, including an
  interrupted resume and an independent final-snapshot equivalence check, runs as:

  ```bash
  node --test test/warehouse_delta_export.test.mjs
  ```

  Live bounded runs use `warehouse/scripts/city_record_delta.py` with an immutable
  `--snapshot`, UTC `--export-date`, `--output-root warehouse/raw`,
  and a deliberate `--max-rows`; re-run incomplete or completed partitions with
  `--resume`. Other sources retain their existing snapshot/collector behavior until
  their cursor semantics are proved separately.
- City Record uses checkpointed 50,000-row SODA pages with a stable
  `start_date, request_id` order. An interrupted pull resumes at the first
  unfinished offset:

  ```bash
  warehouse/.venv/bin/python warehouse/scripts/ingest.py \
    --dataset city-record --bulk --ack-large --resume
  ```

## Query seam

- **Python:** `warehouse/scripts/query.py`
- **Node:** `warehouse/lib/query.mjs` → `queryWarehouse(sql)` / `exampleOcpAwardCount()`
- **OCP lookup:** `warehouse/lib/ocp_lookup.mjs` → `lookupOcpAwardRowsFromWarehouse`
- **ZAP lookup:** `warehouse/lib/zap_lookup.mjs` → `lookupZapProjectFromWarehouse`
- **ZAP BBL lookup:** `warehouse/lib/zap_bbl_lookup.mjs` → `lookupZapBblsFromWarehouse`
- **Entity intelligence index:** `warehouse/lib/entity_intelligence_index.mjs` →
  root + edge rows for cross-domain object links (PIN / contract / payment / BBL)
- **Doing Business lookup (WH-05):** `warehouse/lib/doing_business_lookup.mjs`
- **SQL examples:** `warehouse/sql/examples/`

This is **not** edge ad-hoc SQL. Worker routes keep serving precomputed read
models; warehouse SQL feeds materialization jobs and batch ER.

## Public-records release capture

The acquisition boundary for a record obtained through a public-records request
(FOIL) is a small JSON manifest. Its versioned contract is
`warehouse/schemas/public_records_release_manifest.v1.schema.json`; the artifact
path is relative to the manifest file. A capture writes the immutable artifact
under `warehouse/raw/public-records/<release_id>/`, a provenance receipt under
`warehouse/receipts/public-records/<release_id>.json`, and a closure receipt on
the matching `site/data/gap_taxonomy.json` row. The generated
`docs/gap-taxonomy.md` table then links to that receipt.

The `public-records` namespaces are tracked so a released artifact and its
receipt can travel together in the public repository. Other raw source
downloads remain ignored as described above.

```bash
node warehouse/scripts/release_capture.mjs \
  --manifest path/to/public-records-release.json
```

The receipt records the source body, request identifier, received date, format,
artifact SHA-256, and gap transition. Re-delivering the same release is
idempotent; a changed artifact hash or provenance is refused before any new
artifact is written. A class-B gap becomes class A with `disposition: landed`
only when the manifest names an existing gap and the receipt is written.

## Entity-intelligence edge index (join layer)

Cross-domain object links live in `entity_resolution/cross_domain/`. The warehouse
index flattens them for faster root lookup and a DuckDB-shaped query:

```bash
node warehouse/lib/entity_intelligence_index.mjs --from-fixture --limit 400
node warehouse/lib/entity_intelligence_index.mjs --check
# proof: warehouse/receipts/proof/wh_entity_intelligence_index_latest.json
# SQL shape: warehouse/sql/examples/entity_intelligence_index.sql
```

Join keys only when present: PIN, contract_id, payee/payment, BBL↔project.
Product materialization remains `tools/build_entity_intelligence.mjs` (site +
Worker lookup).

## WH-03: serve OCP awards from the warehouse (own-the-data payoff)

**Replaced live fetch:** `fetchOcpAwardRows` in
`worker/src/checkbook_lifecycle.mjs` — previously every cold
`/contract-lifecycle` compute hit SODA `qyyg-4tf5` by `request_id` / `pin`.

**Path now:**

1. **Build/ops** queries the retained WH-02 DuckDB catalog → materializes the canonical
   `site/data/ocp_awards_warehouse_lookup.json`. Worker D1 deployment SQL reads
   that same file; no duplicate is committed under `worker/src/data/`.
2. **Edge** looks up the materialization **first** (in-process, sub-ms).
3. **Live SODA** only when the materialization lacks that row.

```bash
# Offline / CI (fixture catalog + product_seed demos)
node tools/build_ocp_warehouse_lookup.mjs --fixture --bench

# After WH-02 bulk is available (full corpus snapshot; still no download here)
export CITYSCROLL_WAREHOUSE_ROOT=/path/to/retained/warehouse
node tools/build_ocp_warehouse_lookup.mjs --bench

# Drift gate for the committed bulk materialization
node tools/build_ocp_warehouse_lookup.mjs --check
```

The default build fails when the retained catalog or its WH-02 OCP receipt is
missing; it never substitutes product seeds or fixture rows. The explicit
`--fixture` mode remains an offline characterization path. The committed speed
receipt (`warehouse/receipts/proof/wh03_ocp_lookup_speed.json`) records the
warehouse query, source snapshot checksum, source/materialized row counts, and
p50/p95 timings.
Product seed demos (public field cases):
`warehouse/fixtures/ocp-recent-contract-awards/product_seed.csv`.

## WH-05: second bulk + serve ZAP Open Data (own-the-data momentum)

**Bulk pack:** `zap-projects` (`hgx4-8ukb`, ~33k rows) via the same capped
runner (`--bulk --ack-large`). Proof + checksums:
`warehouse/receipts/proof/zap-projects_bulk_latest.json` and
`warehouse/manifests/wh02_load_manifest.json`.

**Replaced live fetch:** `fetchOpenDataRow` in `worker/src/zap_outcomes.mjs` —
every cold `/zap-outcomes` build previously hit SODA `hgx4-8ukb` by
`project_id`.

**Path now:** same WH-03 shape:

1. **Build/ops** queries DuckDB sell-facing slice (+ demos) → materializes
   `site/data/zap_projects_warehouse_lookup.json` + Worker twin.
2. **Edge** looks up the materialization **first** (in-process, sub-ms).
3. **Live SODA** only on miss.

```bash
python3 "$HEADROOM_BIN"   # CONSTRAINED → defer
warehouse/.venv/bin/python warehouse/scripts/ingest.py \
  --dataset zap-projects --bulk --ack-large --write-sample 25
warehouse/.venv/bin/python warehouse/scripts/query.py \
  --sql-file warehouse/sql/examples/zap_bulk_verify.sql
warehouse/.venv/bin/python warehouse/scripts/write_load_manifest.py

# Materialize edge lookup (sell-facing + demos; not full 33k in git)
node tools/build_zap_warehouse_lookup.mjs --bench
node tools/build_zap_warehouse_lookup.mjs --fixture --check
```

Speed receipt: `warehouse/receipts/proof/wh05_zap_lookup_speed.json`.
Product seed: `warehouse/fixtures/zap-projects/product_seed.csv`.

## WH-06: third bulk + serve ZAP BBL (tax-lot join)

**Bulk pack:** `zap-bbl` (`2iga-a6mk`, ~132k rows) via the same capped runner
(`--bulk --ack-large`). Proof + checksums:
`warehouse/receipts/proof/zap-bbl_bulk_latest.json` and
`warehouse/manifests/wh02_load_manifest.json`.

**Replaced live fetch:** `fetchBbls` in `worker/src/zap_outcomes.mjs` — every
cold `/zap-outcomes` DOB tax-lot side-car previously hit SODA `2iga-a6mk` by
`project_id`.

**Path now:** same WH-03/WH-05 shape:

1. **Build/ops** queries DuckDB sell-facing projects' BBLs (+ demos) →
   materializes `site/data/zap_bbl_warehouse_lookup.json` + Worker twin.
2. **Edge** looks up the materialization **first** (in-process, sub-ms).
3. **Live SODA** only on miss.

**Entity links:** land objects in the cross-domain layer gain `sited_on_parcel`
edges (`project:` → `parcel:` + 10-digit BBL) when ZAP BBL join keys exist.
Rebuild entity intelligence after BBL materialization.

```bash
python3 "$HEADROOM_BIN"   # CONSTRAINED → defer
warehouse/.venv/bin/python warehouse/scripts/ingest.py \
  --dataset zap-bbl --bulk --ack-large --write-sample 25
warehouse/.venv/bin/python warehouse/scripts/query.py \
  --sql-file warehouse/sql/examples/zap_bbl_bulk_verify.sql
warehouse/.venv/bin/python warehouse/scripts/write_load_manifest.py

node tools/build_zap_bbl_warehouse_lookup.mjs --bench
node tools/build_zap_bbl_warehouse_lookup.mjs --fixture --check
node tools/build_entity_intelligence.mjs
```

When `zap_bbl` is bulk-loaded independently and the catalog does not also have
the full `zap_projects` table, pass `--all` to materialize the complete
project-to-BBL index instead of the bounded sell-facing/demo set:

```bash
node tools/build_zap_bbl_warehouse_lookup.mjs --all --bench
```

Speed receipt: `warehouse/receipts/proof/wh06_zap_bbl_lookup_speed.json`.
Product seed: `warehouse/fixtures/zap-bbl/product_seed.csv`.

## entity_resolution/ (WH-04 batch)

Reuse the existing package for identity (`vendorStem`, `token_v0`,
`scorePair` / conventional matcher, `canonicalAgency`). **Do not** reimplement
matchers in SQL. DuckDB owns set joins once keys exist.

### Capped batch run

```bash
python3 "$HEADROOM_BIN"   # CONSTRAINED → defer

# Offline proof (fixture OCP sample + stem variants + tiny Doing Business sample)
warehouse/.venv/bin/python warehouse/scripts/er_batch_run.py \
  --from-fixture --limit 25 --force-headroom

# Incremental warehouse slice (after WH-01/02 OCP load; hard limit 200)
# Pins to the committed WH-02 OCP bulk snapshot, not a live API fetch.
warehouse/.venv/bin/python warehouse/scripts/er_batch_run.py --limit 200

# Resume an interrupted snapshot-pinned stage after hash revalidation
warehouse/.venv/bin/python warehouse/scripts/er_batch_run.py --limit 200 --resume

warehouse/.venv/bin/python warehouse/scripts/query.py \
  --sql-file warehouse/sql/examples/er_entity_links_verify.sql
```

| Guard | Behavior |
|---|---|
| **Single-job lock** | Same `warehouse/.ingest.lock` as ingest |
| **Headroom gate** | Refuses when CONSTRAINED unless `--force-headroom` (fixture only) |
| **taskpolicy / nice** | Warehouse slices go through `headroom.py wrap`; tiny fixture may skip wrap |
| **Live OCP hard limit** | 200 rows; neither headroom override nor another flag widens it |
| **Snapshot pin** | Warehouse mode binds `source_snapshot_hash` to the WH-02 OCP bulk receipt |
| **Resume** | `--resume` reuses stage JSONL only when checkpoint hash, version, and limit match |
| **Identity publication** | Unresolved / rejected pairs stay in `er_pair_receipt`; they never become identity |
| **DuckDB threads** | 1 on materialize |

### Materialized views

| View | Grain |
|---|---|
| `er_entity_link` | source_record → canonical_entity (auto_link) |
| `er_canonical_entity` | vendor:stem:… / agency:id:… |
| `er_resolution_run` | batch run + metrics_json |
| `er_pair_receipt` | token_v0 candidate pair scores |
| `er_ocp_vendor_resolved` | OCP awards LEFT JOIN vendor links (when OCP view present) |

Parquet under `warehouse/parquet/er_*/` (gitignored). The proof receipt at
`warehouse/receipts/proof/wh04_er_batch_latest.json` copies the snapshot pin,
runtime, candidate/accepted/unresolved/rejected counts, identity publication
gate, and an optional source-hash-gated quality review. Promotion past the
200-row proof stays blocked. Verify with
`python3 warehouse/scripts/verify_er_batch_receipt.py --check`. The 200-row
evidence is not a full-corpus precision or resource-safety claim.

Pure lib: `warehouse/lib/er_batch.mjs` (imports `entity_resolution/` +
`worker/src/lib/entity_link.mjs` exact-stem builder). Identity is never
reimplemented in SQL.

## NYCEDC project documents (RC-2)

The host-side collector reads the annual NYCEDC project workbook plus NYCIDA and
Build NYC board minutes. It checkpoints downloads, records content hashes and
source locators, and writes `nycedc_documents`, `nycedc_projects`,
`nycedc_project_notice_edges`, plus the `nycedc_project_feed` view. Publisher
index pages receive one polite request; an HTTP 403 is recorded without retry.

```bash
# Deterministic parser, join, and DuckDB proof
warehouse/.venv/bin/python warehouse/scripts/nycedc_project_documents_run.py \
  --from-fixture --limit 25 --force-headroom

# Capped live refresh; requires a green headroom gate
warehouse/.venv/bin/python warehouse/scripts/nycedc_project_documents_run.py \
  --limit 25

# Materialize accepted receipt-backed joins for the Worker notice panel
node tools/build_subsidy_project_lookup.mjs --bench

node tools/build_subsidy_project_lookup.mjs --check
node --test test/nycedc_project_documents.test.mjs \
  test/subsidy_project_panel.test.mjs worker/test/subsidy_project_lookup.test.mjs
```

The versioned payload is
`warehouse/schemas/nycedc_project_feed.v1.schema.json`. City Record edges are
materialized only when the committed fixed-sample receipt clears the 30% join
threshold with every candidate reviewed and no false positives. Missing facts
and unmatched projects remain null/unmatched. A public hearing is never treated
as a board approval without explicit motion and vote language in the minutes.
`site/data/subsidy_project_lookup.json` and its Worker twin contain only accepted
edges; unmatched notice IDs are absent, so the notice page stays unchanged.

## Roadmap

| Card | Scope |
|---|---|
| **WH-01** | Scaffold, CPU-capped skeleton, tiny OCP proof |
| **WH-02** | First bulk export(s) via capped runner — OCP first; ZAP / City Record sequential next |
| **WH-03** | Materialize warehouse OCP → replace live SODA in `fetchOcpAwardRows` (+ live miss fallback) |
| **WH-04** | Batch ER over warehouse → `er_entity_link` parquet + SQL views |
| **WH-05** | ZAP sell-facing materialization (`fetchOpenDataRow`) + Doing Business stem index (`attachDoingBusiness`) |
| **WH-06** | ZAP BBL materialization (`fetchBbls`) + parcel cross-domain edges |
| **WH-07 serve (first)** | City Record **PIN-chain** history lookup → `fetchRelatedProcurementNotices` precompute-first |
| **Payroll title mart** | FY `k397-673e` **group-by** → title/{count, min/max/avg base}; not a 6.8M employee pack |
| **Next** | City Record 90d/365d Money-archive index + agency rollups; keep WH-05 Doing Business on the weekly refresh→publish loop. Sell-facing ZAP lookup freshness is Worker cron `land:zap-lookup:v1`, not a daily git PR |

## Payroll title mart (bounded optional-pack projection)

Title search was the remaining live `k397-673e` RTT (~6.8M employee rows). The
first serve is a **FY group-by**: 1 557 titles covering 550 219 FY2025 rows
(8.1% of the publisher file). Public JSON has only
`title_description` / `n` / `mn` / `mx` / `avg`. Agency × title, median bands,
multi-FY history, and a raw optional pack are follow-ons.

```bash
node tools/build_payroll_title_warehouse_lookup.mjs --from-soda --bench
node tools/build_payroll_title_warehouse_lookup.mjs --check
node --test test/payroll_title_mart.test.mjs worker/test/suggestions.test.mjs
# receipt: warehouse/receipts/proof/payroll_title_lookup_speed.json
```

The Worker 13:00 cron refreshes `ALERT_STATE` `payroll:title-mart:v1` from the
same SODA group-by. A failed KV write keeps yesterday's key or the committed
twin. Rebuild the floor with `--from-soda` only when the committed snapshot
itself should move.

## WH-05: Doing Business + ZAP live fetches → warehouse materialization

| Live fetch replaced | Path now |
|---|---|
| `attachDoingBusiness` multi-page SODA `72mk-a8z7` | Committed full-catalog stem index first (`bulk_warehouse` / `bulk_soda`); live SODA only when the serve lookup is empty or partial |
| `fetchOpenDataRow` SODA `hgx4-8ukb` | Materialization by `project_id` first; live SODA on miss |
| Land default Active ULURP rebuild | `fetchLandDefaultProjects` prefers DuckDB when `zap_projects` is packed |

Doing Business serve gate (`doingBusinessServeGateFindings`): row_count within
±250 of the row count the City reported in the same read, mode full-catalog, canary `CAMBA  INC` present, and
`materialized_at` younger than 180 days. `--check` fails closed so the lookup
cannot re-freeze as `live_fallback`. Weekly workflow
`.github/workflows/doing-business-warehouse-lookup.yml` republishes via
`--from-soda` when the catalog drifts.

```bash
# Offline / CI fixture path (does not satisfy the serve gate)
node tools/build_doing_business_warehouse_lookup.mjs --fixture --bench
node tools/build_zap_warehouse_lookup.mjs --fixture --bench

# Preferred: WH-02 optional pack → committed serve twins
warehouse/.venv/bin/python warehouse/scripts/ingest.py \
  --dataset doing-business-entities --bulk --ack-large
node tools/build_doing_business_warehouse_lookup.mjs --bench
node tools/build_doing_business_warehouse_lookup.mjs --check

# Refresh loop without a local DuckDB catalog (build-time SODA only)
node tools/build_doing_business_warehouse_lookup.mjs --from-soda --bench
node tools/build_doing_business_warehouse_lookup.mjs --check

warehouse/.venv/bin/python warehouse/scripts/ingest.py \
  --dataset zap-projects --bulk --ack-large
node tools/build_zap_warehouse_lookup.mjs --bench
```

Speed receipts: `warehouse/receipts/proof/wh05_*_lookup_speed.json`.

All committed warehouse serve lookups share the age-and-canary contract in
`warehouse/lib/serve_publish_contract.mjs` (OCP, ZAP project, ZAP BBL, Doing
Business, and City Record PIN-chain). CI runs plain `--check` on each builder;
these checks read the committed site/Worker twins without requiring a local
DuckDB catalog and fail when a named field case disappears or the lookup exceeds
its declared age.

## WH-07: City Record PIN-chain history serve

Highest-value first history projection from the WH-07 `city_record` bulk pack:
exact **PIN → procurement notice siblings** for notice-context
`/contract-lifecycle` recovery (`fetchRelatedProcurementNotices`). Warehouse
materialization first, then D1, then live SODA on miss. Rebuild:

```bash
# Offline / CI verified seed (field-case PIN chains)
node tools/build_city_record_pin_chain_lookup.mjs --fixture --bench
node tools/build_city_record_pin_chain_lookup.mjs --check

# Preferred when WH-07 DuckDB catalog is present
node tools/build_city_record_pin_chain_lookup.mjs --bench
node tools/build_city_record_pin_chain_lookup.mjs --check
```

Serve gate: age ≤180d + canaries `pin=07219P0148001R004` /
`request_id=20260723031` + non-empty pin/row floors; `bulk_warehouse` mode also
requires ≥10k rows. A rebuild that fails the gate retains the last-known-good
committed twins. Speed receipt:
`warehouse/receipts/proof/wh07_city_record_pin_chain_lookup_speed.json`.

**Follow-ons (not this PR):** 90d/365d Money-archive row index for Browse archive
filters; agency rollup index for `/agencies` + profile aggregates; daily/weekly
refresh→publish workflow once DuckDB export is the committed mode.

## Characterization

```bash
node --test test/warehouse_scaffold.test.mjs test/warehouse_bulk.test.mjs \
  test/warehouse_ocp_lookup.test.mjs test/warehouse_zap_lookup.test.mjs \
  worker/test/ocp_warehouse_lookup.test.mjs worker/test/zap_warehouse_lookup.test.mjs \
  test/warehouse_er_batch.test.mjs test/warehouse_wh05_lookups.test.mjs \
  worker/test/wh05_warehouse_lookups.test.mjs
```

Optional: re-run the fixture ingest before the query assertions if the local
catalog was wiped. Bulk verification needs a prior `--bulk` run (local/Mini only;
CI does not download multi-MB packs).

### Shared payment inputs across development workers

Set `CITYSCROLL_WAREHOUSE_CACHE` to an existing host-local directory to share the
Checkbook payment population. The two payment materializers resolve the current
published CSV **and its matching receipt** once at process start. They read an
immutable version directly; provisioning must not copy `warehouse/raw` into each
worker or symlink a writable raw directory. Explicit `--input` or `--receipt`
arguments keep using caller-owned files. Routine tests use `--from-fixture`, which
never publishes to the shared cache or acquires live data.

Before enabling the variable for readers, seed a completed live-publisher
population:

```sh
node warehouse/scripts/publish_payment_input.mjs "$CITYSCROLL_WAREHOUSE_CACHE" \
  warehouse/raw/checkbook-payment-population/payments.csv \
  warehouse/receipts/proof/checkbook_payment_population_latest.json
```

The importer copies only the normalized CSV and matching receipt, then verifies
its live-publisher provenance, checksum, and successful reconciliation before
publication. Fixture and retained-page receipts cannot enter the shared
production cache. It never moves or edits the source, so existing workers retain
their own inputs. Source XML pages are acquisition evidence rather than required
reader inputs.

With this variable set, the default collector reuses the current complete version
when its fiscal-year selection matches. It makes no publisher request. A different
selection fails with an explicit refresh instruction. Pass `--refresh` to acquire
a new source vintage; a first acquisition with an empty cache also acquires in a private
staging directory under the cache. A single-writer directory lock prevents
simultaneous refreshes. Completed CSVs, source pages and receipts become
content-addressed read-only versions; an atomic pointer switch exposes them only
after checksum and reconciliation verification. Existing readers stay on their
original version. Explicit stage/output/receipt or `--reuse-pages` requests keep
the legacy caller-owned acquisition behavior.

The dataset has a 10 GiB byte ceiling covering versions and staging, checked
before page/CSV writes and publication. Capacity exhaustion fails the refresh;
it does not fall back to a worker's internal disk. Failed staging is retained for
inspection within that ceiling. After a crashed writer, inspect `refresh.lock`
and confirm its process is gone before removing the lock. Retiring old versions
requires proving no readers still reference them; there is deliberately no
age-only deletion of an input a long-running worker may have pinned. Finishing a
worker never deletes the shared cache. A fleet can reclaim unreferenced versions
at a drained maintenance boundary.
