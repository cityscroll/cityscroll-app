# IBO fiscal-history source contract

This warehouse source retains the two Excel files linked from the Independent Budget Office fiscal-history tables. The office now publishes those tables from its [data center](https://www.ibo.nyc.gov/content/data-center). The direct files are checkpointed under `warehouse/sources/ibo-fiscal-history/`; their hashes, retrieval timestamp, and source metadata are in `source_manifest.json`. The daily background read asks whether either file changed. When one has, it reads both again, describes them with `--read-at`, and publishes the agency fiscal files. The checkpoint here is the edition read on 2026-12-30 and is moved by hand.

## Publisher artifacts

| Workbook | Canonical download | Vintage and coverage | Selected sheet | Publisher unit / definition |
| --- | --- | --- | --- | --- |
| Agency Expenditures | `https://www.ibo.nyc.gov/assets/ibo/downloads/pdf/fiscal-history/data-fiscal-history/agency-expenditures.xlsx` | FY1980–FY2024; changed by the publisher on 2025-09-30 | `In $000's` (the workbook also contains `DETAIL`) | Thousands of US dollars; Personal Services, Other Than Personal Services, intra-city deduction, prior-year adjustments, and total department expenditures |
| Actual Full-Time Positions | `https://www.ibo.nyc.gov/assets/ibo/downloads/pdf/fiscal-history/data-fiscal-history/actual-full-time-positions.xlsx` | FY1980–FY2024; changed by the publisher on 2025-03-26 | `ALL FUNDS` | Actual full-time positions reported as of June 30 for each year |

On 2026-12-10 the previous page `https://ns2.ibo.nyc.ny.us/fiscalhistory.html` returned 403, and the previous workbook paths on that host returned 404. The same paths on `www.ibo.nyc.ny.us` redirected to the office homepage. The data center lists the two workbooks at the URLs above.

New York City's fiscal year begins July 1 and ends June 30; the year label is the calendar year in which it ends. The current workbook files stop at FY2024. No later number is inferred.

## Expenditure semantics

The selected expenditure sheet is explicitly named `In $000's`, so `value` in the materialization is in `USD_thousands`. `value_in_usd` is a derived convenience value and carries an explicit factor of 1,000 plus a `derived_explicit_conversion` status. The raw cell spelling is retained for auditability.

Each ordinary agency block has five publisher rows: `Personal Services`, `Other Than Personal Services`, `less: intra-city`, `prior year adjustments`, and `TOTAL DEPT.`. The office's fiscal-history methodology note describes Personal Services as wages and salaries of agency employees and OTPS as other expenses, including contractual labor. It also explains that agency totals net intra-city funds and prior-year adjustments. The materialization retains all five rows; it does not recompute the publisher's total from PS and OTPS. The previous methodology-note URL now redirects to the office homepage, so this description follows the checkpointed workbook notes rather than a live download.

The final `Citywide` block is retained as `citywide_reconciliation` records, including `Total Citywide Expenditures`, `Interfund Agreements`, and `Total Citywide Expenditures, less Interfund Agreements`. The receipt compares the sum of ordinary `TOTAL DEPT.` rows with the publisher citywide total. Citywide records are not assigned a canonical agency.

## Staffing semantics

The staffing workbook's title is `Actual Full-Time Positions`, its cell A2 says `(reported as of June 30th for each year)`, and its source note names the Office of Management and Budget. This is a point-in-time fiscal-year-end positions measure, not an annual average. It is not relabeled as active employees or authorized positions: the workbook does not establish either of those meanings. The same methodology note says part-time and seasonal workers are not shown, and warns that Personal Services expenditures can include them, so staffing and PS are not treated as interchangeable denominators.

The staffing rows include components such as DOE pedagogical/non-pedagogical, Police uniform/civilian/transit/housing, Fire uniform/civilian/EMS, Correction uniform/civilian, and Sanitation uniform/civilian. Those source rows remain separate. The ingestion does not silently merge them into a parent agency or sum overlapping components. The publisher's `Total` row is retained as the staffing reconciliation measure.

Blank cells are null observations, while numeric zero is preserved as zero. For example, the Veterans' Services row has values only for its published later-year span. The parser recognizes publisher missing/suppressed markers and numeric cells with currency, comma, parentheses, or footnote formatting without discarding the original spelling; a spreadsheet error such as `#VALUE!` becomes a null with the status `publisher_formula_error`; any other non-empty non-numeric cell fails the run. The FY2024 edition has one such cell, the Mayoralty's FY2019 prior-year adjustment.

## Identity and execution

Source labels are resolved by `site/agency_identity.mjs`, the same shared agency identity surface used by the product. A label is classified as `exact`, `alias`, or `unresolved`; unmatched labels preserve the source spelling and do not receive a guessed ID. Existing alias/successor surfaces remain explicit in that shared module. Historical component, defunct, and aggregate labels remain unresolved or aggregate unless the shared identity contract explicitly establishes continuity.

Run the ingestion from the repository root with the checkpointed manifest:

```sh
warehouse/.venv/bin/python warehouse/scripts/ibo_fiscal_history.py \
  --manifest warehouse/sources/ibo-fiscal-history/source_manifest.json \
  --output-dir warehouse/sources/ibo-fiscal-history/materialized \
  --duckdb warehouse/duckdb/cityscroll.duckdb
```

The run writes deterministic `observations.jsonl`, `observations.csv`, and `receipt.json`. It validates workbook hashes, selected sheets, label anchors, and the exact expected year headers before writing. The DuckDB table is `ibo_fiscal_history`; the committed CSV/JSONL remain the inspectable materialization, while the catalog is local warehouse state.

## Source-vintage proving case

The read-only source-vintage audit recomputes coverage from the committed JSONL rather than trusting a declared count:

```sh
node tools/audit_source_vintage.mjs --source ibo-fiscal-history
```

Its tracked receipt at `warehouse/sources/ibo-fiscal-history/audit/source_vintage_audit.json` records the measured FY1980–FY2024 frontier, 28,125 observations, the FY2024 publisher vintage, retrieval health, and the verified Comptroller ACFR FY2025 context pointer. Successful retrieval and newer publisher context are separate facts: this audit classifies the IBO artifact as `source-vintage-stale` with `ingestion_stale=false`. It never writes the observation corpus; extending the IBO series is a separate follow-on.
