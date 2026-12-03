# Next-institution procurement source census

This is a backstage evidence deliverable for the School Construction Authority (SCA), the Port Authority of New York and New Jersey (PA), and the Department of Education (DOE) missing-record control. It does not add a source adapter, change a production read model, or create a public coverage promise.

The machine-checkable evidence is [institution_source_census.v1.json](../../warehouse/fixtures/authority-native-procurement/institution_source_census.v1.json). Run `node tools/check_institution_source_census.mjs --check` from the repository root to verify its frozen snapshot fingerprints, fixture stages, and DOE counts.

Overlap is exact-only: frozen solicitation, bid, request, and PIN identifiers were compared with the committed served artifacts; the City Record control uses an exact `request_id`/PIN query. Names, titles, amounts, and fuzzy identifier similarity do not count as overlap. The JSON also records successful-fetch SHA-256 receipts for the two Port Authority model endpoints, both linked PDFs, and the City Record control query. SCA's server-rendered report is mutable and did not expose a byte-stable export, so its fixture is frozen at field level and carries that limitation rather than an invented response hash.

## Finding

PA has two demonstrated public, identifier-bearing corpora: the official AEM opportunity tables and the official preliminary bid-result tables/PDFs. They are bounded to the currently published tables; the census does not claim historical completeness. The opportunity and result fixtures are intentionally separate, and the preliminary result is not an award.

SCA exposes official RFP and advertised-bid views, but the observed public surfaces are mutable and do not provide a stable public historical/result corpus. City Record remains the measurable official overlap/control source for SCA. The native SCA opportunity fixture and City Record intent-to-award control fixture are retained without claiming that the latter identifies a winning vendor.

The reviewed November 29 snapshot serves 4,677 DOE canonical rows through City Record, PASSPort, and Checkbook. The census found zero records demonstrating a distinct missing DOE corpus.

## Source register

“Production-usable” means that a public, identifier-bearing source surface was demonstrated for a bounded future adapter review. It does not authorize an adapter in this change. “Validation-only” means useful for corroboration or discovery but not a demonstrated production corpus. “Authenticated-only” means an official workflow requires a vendor account or authenticated access. “Rejected” means the surface is not the procurement observation type required here.

| Institution / source | Publication stages | Endpoint and identifier | Access | Cadence / historical depth | Measured overlap | Disposition | Reason |
| --- | --- | --- | --- | --- | --- | --- | --- |
| SCA RFP reports | opportunity, anticipated opportunity | SCA Reports; SCA solicitation number, title, later contract number | Public mutable list; RFP document requested by email | Data-as-of page, no fixed interval; current list, no archive observed | City Record exact-agency rows: 2,350, 2003-01-10–2026-08-06; local served exact-agency rows: 0 | validation-only | No stable public historical/result corpus demonstrated |
| SCA advertised bids | opportunity, bid opening | Advertised-bids page; SCA solicitation/docs locator | Public interactive Blazor/Telerik table | Live page; current view, no archive observed | City Record 2,350; local served 0; captured server table said no records available | validation-only | No stable export or award-result linkage demonstrated |
| SCA BidSet/VAS | opportunity, bid opening | Construction-process workflow; SCA solicitation/bidset identifier | Vendor workflow; credentials or registration may be required | Per solicitation; history unknown | City Record 2,350; local served 0 | authenticated-only | Official vendor workflow, not a public corpus |
| SCA contract payment report | payment | Contract Payment Report; SCA contract number | Public contract-keyed lookup | Schedule and depth unknown | City Record 2,350; local served 0 | rejected | Payment lookup cannot establish opportunity, bid result, or award |
| City Record SCA control | solicitation, intent to award, notice and other City Record stages | Public Socrata API; `request_id`, PIN | Public API | City Record publication cadence; 2003-01-10–2026-08-06 for exact SCA label | 2,350 raw rows; local served exact-agency rows: 0 | production-usable | Existing official source family; retained as overlap/control, not a second adapter |
| PA AEM opportunities | solicitation, opportunity | Public `solicitations-advertisements.model.json`; bid/RFP/solicitation number and linked PDF | Public JSON, HTML tables, and official PDFs; submission may route elsewhere | Current mutable tables, observed 2026-08-28; no complete archive demonstrated | City Record exact-agency rows: 460, 2003-01-07–2005-06-09; local served 0; frozen IDs absent from City Record/PASSPort/Checkbook | production-usable | Structured public endpoint with exact IDs and official documents |
| PA AEM preliminary results | bid-opening result | Public `preliminary-bid-results.model.json`; bid number and result PDF | Public JSON and PDFs | Posted after due dates; current result pages, no complete archive demonstrated | City Record 460; local served 0; frozen ID absent from existing sources | production-usable | Public result evidence; award remains unknown until separately established |
| PA Bonfire | solicitation document, submission | Official procurement portal guidance; Bonfire project ID | Vendor account/login for documents/submission when routed there | Per solicitation; history unknown | City Record 460; local served 0 | authenticated-only | Submission/document workflow, not unauthenticated corpus |
| PA Procure | vendor registration | Official procurement portal guidance; vendor profile ID | Vendor registration/profile | Vendor lifecycle; not a publication cadence | City Record 460; local served 0 | authenticated-only | Registration is not an opportunity or result source |
| NYS Contract Reporter PA control | solicitation | State publication; NYSCR ad ID | Public secondary publication | Publisher schedule; PA cadence/depth not measured | City Record 460; local served 0 | validation-only | Secondary ad cannot establish PA-native completeness or award status |
| PA diversity/certification directory | vendor certification | Official procurement portal guidance; vendor/certification ID | Vendor-facing workflow | Vendor lifecycle | City Record 460; local served 0 | rejected | Certification directory is not a procurement opportunity or result corpus |

## Frozen fixtures

The JSON fixture file stores four exact records and their source provenance:

- SCA native opportunity `26-00107R`: Contingent & Temporary Staffing, five contracts, not-to-exceed $6,000,000, due 2026-08-28.
- Official City Record SCA control `request_id=20260414001`, PIN `26-00080R`: Intent to Award. The vendor is explicitly null because this record does not establish the winning vendor.
- PA opportunity `6000003451`: Cover Stock and Specialty Paper, three-year requirements contract, due 2026-09-08. The linked official PDF is hash-frozen.
- PA preliminary bid result `6000003424`: four bidder totals. Its stage is `bid_opening_result`, and `award_status` is `not_established`.

The PA official [solicitation and advertisement tables](https://www.panynj.gov/port-authority/en/business-opportunities/solicitations-advertisements.html), [preliminary bid results](https://www.panynj.gov/port-authority/en/business-opportunities/preliminary-bid-results.html), and linked PDFs are the publisher evidence. The SCA [RFP reports](https://www.nycsca.org/Doing-Business/Contracting-with-Us/Reports), [contracting page](https://www.nycsca.org/Doing-Business/Contracting-with-Us), and [construction process](https://www.nycsca.org/Vendor/Construction-Process) are the publisher evidence for SCA. The SCA control fixture uses the official [City Record API](https://data.cityofnewyork.us/resource/dg92-zbpx.json).

## DOE missing-record census

The census counts served canonical rows in the committed `procurement_browse_rows.json` snapshot whose `agency_name` matches `/department of education|^education$|education admin|^doe$/i`. The snapshot generated at 2026-11-29T02:23:37.471Z contains 4,677 DOE rows. City Record appears on 431 rows, PASSPort on 438, and Checkbook on 4,239. Source memberships can overlap.

| Existing source combination | Rows | Interpretation |
| --- | ---: | --- |
| City Record + PASSPort | 431 | Existing cross-source coverage |
| PASSPort only | 7 | Already served by PASSPort |
| City Record + PASSPort + Checkbook | 0 | Existing three-source coverage |
| Checkbook only | 4,239 | Already served by Checkbook |
| Demonstrated missing rows | 0 | No DOE production card |

The checker fails if source artifact fingerprints or these combinations drift. A fingerprint refresh rewrites the mechanical snapshot when the served DOE contract ids are unchanged. It may apply one reviewed addition: the served contract-id difference is exactly `CT104020279762496` and `CT104020279762526`, with no removals. It may also apply those two additions together with the removal of `CT104020263051489`. Any other count change is refused.

`doe_missing_record_census.re_review` records delegated approval of 4,677 DOE rows as a verified routine refresh under the site owner's standing direction. The prior review recorded 4,679 rows on November 27, 2026.

The Checkbook registered expense contract population is unchanged. Both pulls record 41,196 API transaction rows, 30,154 normalized unique contracts, and population SHA-256 `96f451dd867b7c75e9ba8e74cae86deec0ec01dcb0b4dbbeae20264abfbaf13c`. The pull clock moved from 2026-11-28T15:52:28.007Z to 2026-11-29T02:23:37.471Z, so the inclusive 365-day floor moved from 2025-11-28 to 2025-11-29. No Department of Education contract was added. Two Checkbook-only contracts, `CT104020263057280` and `CT104020263057674`, have start and registration dates of 2025-11-28. They remain in the normalized population and leave the served graph because that day is now before the floor. City Record stays at 431 rows and PASSPort stays at 438. The [2-contract evidence CSV](authority-native-procurement/doe-census-2026-11-29/contracts.csv) records each contract id, its dates, and the window result.

A Checkbook pull completed at 2026-11-29T16:31:15.616Z returned 41,211 API transaction rows, 30,169 normalized unique contracts, and 10,732 graph rows. Eleven contracts entered the 365-day graph and none left. Two of the additions are Department of Education: `CT104020279762496` (Friends of Crown Heights Educational Centers Inc., start 2026-07-01, registered 2026-11-27, current amount 6,199,884, purpose UPK-BTF) and `CT104020279762526` (Tiny Tunes Daycare Evergreen Inc., start 2026-07-01, registered 2026-11-27, current amount 1,814,836, purpose UPK-CIN). Both use the agency name Department of Education. The award-window floor for that pull is 2025-11-29, and both start dates are inside it. `CT104020263057280` and `CT104020263057674` remain in the normalized population with start and registration dates of 2025-11-28, which is before that floor, so they stay out of the served graph. The committed browse snapshot above is still the 02:23 population of 4,677 DOE rows. The census rebuild applies 4,679 only when the served difference is exactly the two additions in the [addition evidence CSV](authority-native-procurement/doe-census-2026-11-29/additions.csv).

A served graph measured at 2026-11-30T08:18:55.859Z uses award-window floor 2025-11-30. Checkbook NYC still lists `CT104020279762496` and `CT104020279762526` as registered Department of Education expense contracts, with the same vendors, start date 2026-07-01, registration date 2026-11-27, end date 2028-06-30, and current amounts 6,199,884 and 1,814,836. `CT104020263051489` (Banfield Services, purpose 3 BIDS-SERVICES-20251001, current amount 25,000, start and registration 2025-11-29, end 2026-06-30) is also still registered. Its award day is 2025-11-29, which is before the floor, so it leaves the served 365-day graph. The census rebuild records 4,678 only when the served difference is exactly those two additions and that one expiration. The [movement evidence CSV](authority-native-procurement/doe-census-2026-11-30/movement.csv) records each contract id, vendor, dates, amount, purpose, the floor, and the result. The committed browse snapshot remains the 4,677-row population until a refresh applies that reviewed difference.

A served graph generated at 2026-12-03T14:14:22.720Z uses award-window floor 2025-12-03. Against the 2026-12-02 baseline of 4,668 Department of Education rows, 15 contracts registered on 2025-12-02 left the 365-day window and 26 newly observed Checkbook contracts (registered 2026-12-01) entered it, taking the count from 4,668 to 4,679. Every row remains a registered Checkbook contract; none was removed from the source. The [per-contract evidence CSV](authority-native-procurement/doe-census-2026-12-03/movement.csv) lists each id with its vendor, dates, amount, and the 2025-12-03 floor. The census still found zero demonstrated missing DOE records.

A served graph generated at 2026-12-02T12:14:34.554Z uses award-window floor 2025-12-02. Against the 2026-11-30 baseline of 4,678 Department of Education rows, 25 contracts that start on 2025-12-01 (or later award days still before the floor) left the 365-day window and 15 newly observed Checkbook contracts entered it, taking the count from 4,678 to 4,668. Every row remains a registered Checkbook contract; none was removed from the source. The [per-contract evidence CSV](authority-native-procurement/doe-census-2026-12-02/movement.csv) lists each id with its vendor, dates, amount, and the 2025-12-02 floor. The census still found zero demonstrated missing DOE records.

The November 27 review remains the previous baseline. Those Checkbook collections completed at 2026-11-25T10:20:15.926Z and 2026-11-27T13:09:25.421Z. That review found 71 newly observed Checkbook-only contracts with start dates eligible in both 365-day windows, and 20 expirations when the lower cutoff advanced to November 27, 2025, taking the count from 4,628 to 4,679. The [91-contract evidence CSV](authority-native-procurement/doe-census-2026-11-27/contracts.csv) records that earlier change.

## Boundary

No production adapter, public route, public UI copy, source admission, or production card is included. Any later PA adapter proposal must preserve opportunity, bid-opening result, award, contract, amendment, and payment as distinct observation types; it must not turn a preliminary result into an award or treat the bounded current tables as a historical inventory.
