# Procurement analytical projection evidence

Population statement: **26,270 unique registered expense contracts, registration FY2025–FY2027; $104,947,948,439 current registered contract value.** Snapshot observed 2026-08-26T03:04:48Z. The population is the normalized Checkbook Contracts expense population, one row per exact `prime_contract_id`; the graph publication slice is not used for these rankings.

## Before / after captures

- Before, existing Contracts record list: `artifacts/procurement-analytical-projection/before-390.png` and `before-1440.png`.
- After, Contracts Compare / Overview with the population statement and ranked groups: `artifacts/procurement-analytical-projection/after-390.png` and `after-1440.png`.
- Agency-scope before/after: the DHS contract list is in `before-agency-390.png` and `before-agency-1440.png`; the ranked vendor projection is in `after-agency-390.png` and `after-agency-1440.png`.
- The after view is grouped by Agency and measured by Current registered contract value. Vendor grouping is available from the same control; an agency scope adds the vendor projection with top-5/top-10 shares and exact contract links.
- After, Registration timing view with the date-coverage headline and timing measures: `artifacts/procurement-analytical-projection/after-timing-390.png` and `after-timing-1440.png`.
- The after view is grouped by Agency and measured by Current registered contract value. Vendor grouping is available from the same control.

## Registration timing

The timing view defines `lag_days` as the published registration date minus the published contract start date. A positive lag is retroactive; zero or negative is early/on time. The rate denominator includes only contracts with both dates, while missing-date count and share remain visible beside it. In this committed snapshot, the source population publishes registration dates but no contract start dates, so the honest result is 0 eligible contracts and 26,270 missing-date contracts (100.0% missing coverage); no citywide rate is inferred from that gap.

The fixture proof covers before-start (−2 days), same-day (0), after-start (+11), and missing-start rows. Its independently computed SQL result matches the reader aggregation: 1 of 3 eligible contracts retroactive, with median lag 0 days, p75 11 days, and p90 11 days. Timing group links append `retroactive=true` to the ordinary Contracts route.

## AP-06 — City Record match coverage

The coverage view uses the existing exact normalized Checkbook PIN ↔ City Record award-PIN join. It reports whether CityScroll found or did not find an exact award notice. Contracts without a PIN remain a separately visible `cannot_evaluate_missing_pin` denominator. Historical agency/vendor exploration leads the Recent Awards path; the matrix is reached through the Data coverage/methodology disclosure at `#contracts-analytics-coverage`.

- First paint (closed disclosure): `artifacts/procurement-city-record-coverage/after-390.png` and `after-1440.png`.
- Opened coverage matrix: `artifacts/procurement-city-record-coverage/after-open-390.png` and `after-open-1440.png`.
- Empty intersection (threshold $100,000 and over with amount band Under $100,000): `artifacts/procurement-city-record-coverage/after-empty-390.png` and `after-empty-1440.png`.
- Default threshold: registered value of $100,000 and over; the view can switch to all registered values and filter by registration FY and amount band.
- Coverage receipt: `artifacts/procurement-city-record-coverage/capture-receipt.json`.
- The current materialized population contains 12,382 eligible contracts over $100,000: 3,413 exact matches, 1,724 with no exact match, and 7,245 missing PINs. These are registered values, not actual spending.
- Every award notice with a PIN counts toward a match, whatever its publication date. An earlier rule counted only notices published from 2025-01-01, although the registered population starts at fiscal year 2025 (1 July 2024), so a contract whose award notice was published in 2024 read as "No exact notice found". The pinned replay `node tools/replay_registered_contract_award_match.mjs` runs both rules over one published registered-contract file (30,450 contracts) and one award lookup (54,236 notices): exact matches go from 5,371 to 6,641 and no exact match from 11,926 to 10,656, with 13,153 missing PINs under both. All 1,270 differences are contracts that gain a match; 1,169 of them have an award notice published between 1 July and 31 December 2024. The receipt is `test/pinned-replay/registered-contract-award-match-receipt.json`. The counts in the bullet above are from an earlier snapshot under the earlier rule.
- Every agency bucket links to the contributing Contracts rows; the no-match link carries the exact `ap_city_record_match=none` filter. The Department of Homeless Services path is covered by the functional browser test.

## Drill-through paths

These links open the ordinary Contracts route with exact analytical group filters; the list is filtered from the same precomputed population artifact.

- Department of Design and Construction — 904 contracts, $16,604,935,454 current registered contract value: `/browse/contracts/?mode=award&ap_agency=Department+of+Design+and+Construction`
- Department of Homeless Services — 373 contracts, $15,978,562,684 current registered contract value: `/browse/contracts/?mode=award&ap_agency=Department+of+Homeless+Services`
- Department of Environmental Protection — 575 contracts, $7,190,831,192 current registered contract value: `/browse/contracts/?mode=award&ap_agency=Department+of+Environmental+Protection`
- New York City Economic Development Corporation — 543 contracts, $4,679,887,526 current registered contract value: `/browse/contracts/?mode=award&ap_vendor=NEW+YORK+CITY+ECONOMIC+DEVELOPMENT+CORPORATION`

All amounts above are registered contract values, not actual spending or payment totals.

## AP-07 agency-scope proof

Department of Homeless Services: 373 contracts and **$15,978,562,684 current registered contract value** in the explicit selected-scope denominator. The top five named vendors account for **42.6%** ($6,807,021,842); the top ten account for **60.7%** ($9,700,344,493). Each named-vendor row exposes the vendor entity page and an exact agency+vendor Contracts link. Unclassified vendor value is shown as its own bucket when present; DHS has $0 unclassified value in this snapshot.

## Scope

This delivery extends AP-01 through AP-09 and AP-12: the versioned projection contract, Checkbook source-native dimension profile, population materialization, the Contracts Compare / Overview reader view, Registration timing, City Record coverage, vendor concentration, independent payments, and agency fiscal context. AP-10 remains a deferred future wave.

## AP-12 — Agency fiscal context

The agency profile now includes a static **Agency fiscal context** section. It joins the existing registered-contract and payment projections to AP-11's IBO materialization only through the shared canonical agency identifier. The committed adapter is `site/agency_fiscal_context.mjs`; its bounded materialization is `site/data/agency_fiscal_context.json`, generated by `node tools/build_agency_fiscal_context.mjs`.

The section keeps IBO actual expenditures, Personal Services, Other Than Personal Services, fiscal-year-end actual full-time positions, current/original registered contract value, and actual payments as separate measures. It shows source vintage, publisher units, fiscal-year convention, snapshot/population definitions, missing/non-overlapping years, independent agency ranks, and links to contributing Contracts/payment scopes. It does not publish an outsourcing or efficiency ratio, staffing-replacement claim, or causal interpretation.

- Exact-join coverage: 57 of 61 agency identities have IBO fiscal history; four recognized agency identities explicitly render `Fiscal context: Unknown`.
- Source coverage: IBO fiscal history is FY1980–FY2022 with FY2022 publisher vintage; the current registered-contract snapshot covers FY2025–FY2027 and the payment projection covers FY2026, so the current committed snapshots have no overlapping fiscal years. The table renders those non-overlaps as `Unknown`, never as zero.
- Independent rank proof: the context records separate latest available snapshots for IBO actual expenditures (FY2022), IBO staffing (FY2022), current registered contract value (AP-03 snapshot), and actual payments (FY2026).
- Before/after captures for Parks and Recreation: `artifacts/agency-fiscal-context/before-390.png`, `before-1440.png`, `after-390.png`, and `after-1440.png`; receipt: `artifacts/agency-fiscal-context/capture-receipt.json`.
