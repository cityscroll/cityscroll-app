# Lobbying filings, awards and Council funding index

`site/data/lobbying_awards_index/` is a directory containing `manifest.json` and one or more JSON part files (`part-00.json`, ...). `tools/build_lobbying_awards_index.mjs` builds it from City Clerk lobbying filings, the verified client-to-vendor links, City Record Online award notices, and City Council expense funding. Every written file stays under the 24 MiB Pages file size limit, splitting into additional parts when needed.

Top-level manifest fields (`manifest.json`):

- `schema_version` is `1`.
- `schema` is `cityscroll.lobbying_awards_index_manifest.v1`.
- `row_schema` is `cityscroll.lobbying_awards_index.v1`.
- `as_of` carries the `YYYY-MM-DD` dates for `lobbying`, `awards`, and `council_funding`.
- `sources` names each City source, its official URL, and its as-of date.
- `organization_count` is the number of rows across all parts.
- `outlier_threshold_dollars` is `20000000000`.
- `excluded_award_outliers` lists award notices whose `contract_amount` exceeds `$20,000,000,000`; those notices are excluded from dollar totals.
- `facets` lists available `report_years`, `award_categories`, `agencies`, and `subjects`.
- `parts` lists each `part-NN.json` with its `sha256`, `bytes`, and `rows`.

Each row represents one organization with a lobbying record:

- `org_key`, `display_name`, `industry`, `industries`
- `report_years`, `compensation_by_year`, `firms`, `agencies`, `subjects`
- `vendor_stems`, `link_method`, `link_methods`
- `awards`: `{ notices, dollars, by_year, by_category, by_year_category, agencies }`
- `council_funding`: `{ awards, dollars, by_fiscal_year, agencies }`

The browse view at `/browse/lobbying-awards/` renders this index with report-year range, award category, managing agency, and subject filters, sortable columns, address-bar URL state, copy-link, and CSV download using `excelSafeCsv`. A filing states that an organization reported lobbying a target; the view places the three City records side by side with dates and links to each City source.
