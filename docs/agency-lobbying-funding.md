# Agency lobbying filings and Council funding

`site/data/agency_lobbying_funding_by_agency.json` is one file, keyed by agency slug. `tools/build_agency_lobbying_funding.mjs` writes it from City Clerk lobbying filings, the client-to-vendor links, City Council expense funding, and award notices. The file stays under 1 MiB. An agency with no organization naming it in the lobbying window and no Council funding rows is omitted.

Top-level fields:

- `schema_version` is `1`.
- `schema` is `cityscroll.agency_lobbying_funding.v1`.
- `agencies` maps each agency slug to the record below.

Each agency record:

```json
{
  "lobbying": {
    "window": { "from_year": 2024, "to_year": 2026 },
    "organizations_naming_agency": 0,
    "of_those_with_award_from_agency": 0,
    "award_recipients": 0,
    "award_recipients_filing_lobbying_reports": 0,
    "subjects": { "budget": 0, "procurement": 0 }
  },
  "council_funding": [
    {
      "fiscal_year": 2026,
      "awards": 0,
      "amount": 0,
      "organizations": 0,
      "median_amount": 0,
      "top_programs": [{ "name": "", "awards": 0, "amount": 0 }]
    }
  ],
  "as_of": { "lobbying": "YYYY-MM-DD", "council_funding": "YYYY-MM-DD", "awards": "YYYY-MM-DD" }
}
```

The lobbying window is the three newest report years in the filings. `organizations_naming_agency` counts organizations whose filings in that window name the agency. `of_those_with_award_from_agency` counts how many of those organizations are linked to a vendor that holds an award from the agency. `award_recipients` counts distinct award recipients of the agency. `award_recipients_filing_lobbying_reports` counts how many of those recipients are linked to a lobbying client. Subject counts are organizations in the naming set whose filings in the window name budget or procurement.

Council funding keeps the three newest fiscal years and five largest programs in each year. `lobbying` is omitted when no organization names the agency. `council_funding` is omitted when the agency has no Council rows.

A filing says an organization reported lobbying a target. The agency page shows the two records side by side, with the as-of date and a link to the City source for each.

## Publication and serving

`agency-lobbying-funding` is registered in `ops/first-class-refresh/r2-data-plane-datasets.json` (`tier: "wave3"`, `git_commit: false`) so `site/data/agency_lobbying_funding_by_agency.json` stays generated (not committed to Git or bundled into Pages) and is served from the R2 data plane at `/data/agency_lobbying_funding_by_agency.json` on both `https://cityscroll.org` and `https://api.cityscroll.org`. The tier is `wave3`, the same tier as the other civic-catalog exclusion. `wave4` is the verified lookup-tail release pin, and this summary joins that pin only after a release is published. The Worker resolves it through `worker/src/lib/data_plane_production_head.mjs` (`group: "agency_lobbying_funding"`, member `agency-lobbying-funding`) when a production head exists and falls back to `channels/production.json` otherwise.

The other three lobbying and Council funding datasets (`lobbying-filings`, `council-expense-funding`, `lobbying-awards-index`) hold organization or vendor names and remain `tier: "staged"`, `publish: false`. Only this counts-and-totals summary file is promoted for public R2 serving.

Because its upstream inputs (`site/data/lobbying_filings` and `site/data/council_expense_funding`) are produced by separate weekly workflows rather than the scheduled civic catalog job, `agency-lobbying-funding` is excluded from the Dagster catalog pass (`CIVIC_UNBUILT_DATASET_IDS`) and is uploaded from the warehouse writer host after building those inputs and running `node tools/build_agency_lobbying_funding.mjs` followed by `node tools/publish_data_release.mjs --dataset agency-lobbying-funding --path site/data/agency_lobbying_funding_by_agency.json --r2-api-bucket cityscroll-data --channel production`.
