# Warehouse refresh parity

The former [daily runner](../first-class-refresh/run-warehouse-refresh.sh) used
both tiers and no rail filter. All 60 [first-class artifacts](../../site/data/source_contracts.json)
were eligible. [Selection](../../tools/first_class_refresh.mjs) uses the artifact's
vintage, with slack of the smaller of two hours and 10% of its cadence. Missing
vintages are due. A shared command runs once in the registry graph.

**Git delivery.** The Council snapshot and the NAICS and NYC
commodity catalogs are tracked, warehouse-only inputs. The hosted run skips
their acquisitions. The evening orchestration run delivers them and their
associated receipts in the warehouse data PR. It also delivers
warehouse-specific changes to the [City Record PIN chain](../../tools/build_city_record_pin_chain_lookup.mjs)
and [agency history](../../tools/build_agency_procurement_history.mjs). Hosted
builds can use the verified seed for the former. The latter is built from the
registered-contract projection in the checkout and is dated by the time
Checkbook was read for it.

The two open-document datasets and performance evidence are published to the
data store. All three set `git_commit: false` in their
[release entries](../first-class-refresh/r2-data-plane-datasets.json).
[Scheduled gap refresh](#scheduled-gap-refresh) publishes the listings and
performance evidence. Procurement documents stay on the last served release;
their offline refresh is retired. Both the
former runner and the [hosted PR script](../../tools/open_first_class_refresh_pr.sh)
exclude a dataset from Git delivery only when its entry sets `git_commit: false`,
through [the same exclusions](../first-class-refresh/rebuild-committed-read-models.mjs).
[Pages](../../tools/build_cloudflare_pages.mjs) checks the
[verified served vintage](../../tools/procurement_group_vintage.mjs) for all
three. Publishing one needs no Git update.

Procurement documents were committed to Git again from 2026-12-19 to
2026-12-22, because a builder that writes a committed file had started to read
them from the checkout (the open solicitation population; the vendor product
space reads them too). Nothing refreshed that tracked copy, so those
builders read a manifest dated 2026-12-10 while the refresh went on publishing
newer ones. Both builders now read the manifest of the release production
serves through [one reader](../../tools/lib/served_procurement_documents.mjs)
and write the release id and the manifest's SHA-256 into the file they build.
The same bytes stay readable by that digest, so the file can be rebuilt from
the input it records. The catalog lists such builders under
`release_recording_reader_files`.

## Scheduled gap refresh

The twice-daily job checks two due artifact IDs after procurement promotion
and the existing catalog publish: open notice document listings and contract
performance evidence. It uses the first-class runner's `--datasets` selector
with `--run-due`. The offline procurement-document refresh is retired, so that
dataset is not selected here and its last served release stays in place.
Each rebuilt slot still carries the last verified documents generation forward
from the previous slot, because the fenced procurement publisher reads the
documents from the active slot beside the listings and the worktree has no copy.
Performance evidence uses its existing Checkbook acquisition and builder. The
original cadences and hard ages still apply.

The latest safe cutoff is 15 minutes before the next scheduled six-hour
procurement start, computed from the twice-daily run's original schedule tick.
The nominal window between those ticks is 5 hours and 45 minutes. The new step
uses at most 120 minutes, or the remaining time before cutoff if shorter. A
run started by hand carries no cutoff tag and returns status
`not_scheduled`. A catch-up run carries one, described below. Workspace preparation is limited to 10 minutes, copying
verified inputs to 5, the refresh command to 105, each child inside
the refresh to 75, and publication to 15. All outer commands share the same
deadline and the step has no retries.

The runner writes its standard receipt in an isolated workspace. A partial
receipt, a refresh deadline, a window that has already passed, a dataset
with no release contract, or one the catalog still commits to Git is a gap.
A gap leaves the published releases in place and fails this step. No asset
depends on the step, so the publications before it have finished, the run is
reported as failed, and the failure sensor notifies the operator.

The step is the only publisher of both datasets, and each run starts from
its last verified generation. A dataset Git also
commits would have a second copy, the tracked one in the staging worktree,
which only a merged pull request advances and which the catalog pass would
publish back over the release this step verified. The step therefore refuses
to run, before any command, when the catalog commits one of the two to Git,
and [a repository test](../../test/procurement_documents_git_retirement.test.mjs)
fails the same catalog edit in continuous integration. The existing
publisher receives only the two catalog entries after a successful refresh.
If publication is interrupted, only complete releases whose objects passed the
publisher's checks can have advanced. The last fully published workspace
supplies artifact vintages on the next run. The graph's dependent builders can
run in scratch without delivering Git-tracked outputs or adding a scheduled
read-model rebuild.

## Catch-up after a failed full run

When the latest twice-daily run failed, a sensor repeats it before the next
tick. It starts 10 minutes after the last try when the code has changed, or 45 minutes after it otherwise. It
runs `catalog_publish_refresh_job` when only the gap refresh failed and
`full_civic_refresh_job` otherwise. The full catch-up run is offered to the
fenced cohort publishers as the schedule it repeats; the publication-only one
is not, because it rebuilds no cohort.

The catch-up run gets its own cutoff, 15 minutes before the next procurement
start, so the gap refresh above runs in it. The sensor makes at most three
tries. It never starts one while another single-writer run is queued or in
progress, or without 30 minutes (90 for the full job) left before that cutoff.
It ignores a failure older than the latest full tick. It starts nothing when
the only failures are cohort publications refused with `missed_tick`, because
the same tick would be refused again; the skip reason names the groups and the
failed run.

`CITYSCROLL_CATCH_UP_SENSOR=off` turns it off. Look for the run tags
`cityscroll/catch_up_for` and `cityscroll/code_revision`. The
[operations notes](README.md#catch-up-run-after-a-failed-full-refresh) list
every condition.

## Reading the tables

The producer column describes scheduled commands before this change. An arrow
shows the added warehouse step. These are execution paths, not
claims about the age or success of any deployed release.

- **H** is the [hosted workflow](../../.github/workflows/first-class-refresh.yml)
  at 06:40 UTC daily. It skips eight explicit warehouse acquisitions and three
  group policies. It can build R2 files locally but cannot publish them.
- **P** is `cohort_procurement` in both `procurement_fast_refresh_job` (6 h) and
  `full_civic_refresh_job` (12 h). Its [producer](../../tools/rebuild_procurement_release_group.mjs)
  selects seven policies through `releaseGroupProducerArtifactIds`, including
  OCP awards. Only the shared model and award links promote as a group.
- Other letters denote [full job assets](cityscroll_dagster/assets.py) on the
  [12 h schedule](cityscroll_dagster/definitions.py). **C** is `cohort_contracts_awards`,
  **M** is `cohort_meetings`, **L** is `cohort_land_use`, **E** is
  `cohort_entity_geo_lookup` and **D** is `r2_gap_refresh`. **S** is the
  serve-lookup pass inside E. **X** is `r2_parcel_spines`. **G** is the
  evening-only warehouse data PR.
- **R2** means the full job's `r2_full_catalog_publish` using
  [the catalog publisher](../../tools/publish_data_release.mjs) with group members,
  the parcel directory, the worktree-owned `person-votes-lookup`, and registered
  datasets this job does not build (`agency-mwbe-contract-share`, `agency-lobbying-funding`) excluded.
  X builds and verifies the parcel directory, then uses the same publisher for
  that dataset alone; D uses it for its two catalog entries. **Git**
  means a tracked output delivered by a data PR. A hosted build cannot carry changes from a separate
  warehouse worktree. **Group** includes projections derived at build time
  from the activated procurement model.

## First-class artifacts

Hours are normal refresh cadence and hard maximum age from the source contract.
Schedule frequency is the opportunity to run, not a replacement for cadence.

| Artifact | Producer | Cadence / max (h) | Production |
| --- | --- | ---: | --- |
| `pdc-calendar` | H | 24 / 168 | Git |
| `oath-trial-calendar` | H | 24 / 168 | R2 |
| `agency-constellation` | H | 720 / 2880 | R2 |
| `agency-obligations` | H, C | 720 / 1440 | R2 |
| `contracts-registered` | H, P | 24 / 1080 | R2 |
| `contracts-payments` | H, P | 24 / 1080 | R2 |
| `contracts-performance-evidence` | P materializes before the catalog offer (rebuild from registered contracts, or the served release); H dependent → D | 24 / 1080 | R2 |
| `committee-graph` | M | 24 / 168 | R2 |
| `community-board-geography` | H; the `cohort_civic_publish` step before its offer | 720 / 17520 | R2 |
| `address-geography-refresh` | H | 24 / 336 | R2 |
| `community-board-meetings` | H, M | 24 / 168 | R2 |
| `community-board-people` | H (withheld), G | 168 / 1080 | Git |
| `community-board-committees` | H (withheld), G | 168 / 1080 | Git |
| `land-default` | L, G | 24 / 168 | Git + pin |
| `land-upcoming-hearings` | H | 24 / 168 | Git |
| `meeting-notices` | H | 24 / 168 | Git |
| `upcoming-council-meetings` | M acquisition, G | 24 / 168 | Git |
| `meeting-outcomes` | H, M | 24 / 168 | Git |
| `meetings-domain` | H (withheld), G | 24 / 168 | Git |
| `contracts-open` | H (withheld), G | 24 / 36 | Git |
| `contracts-open-population` | H | 24 / 36 | Git |
| `open-notice-document-listings` | None → D | 24 / 36 | R2 |
| `open-procurement-documents` | retired offline refresh; last served release | 24 / 72 | R2 |
| `contracts-nycha-awarded-contracts` | H, P | 24 / 720 | R2 |
| `contracts-award-links` | P | 24 / 36 | Group |
| `contracts-agency-filter` | H | 24 / 36 | Git |
| `contracts-resident-snapshot` | H (withheld), G | 24 / 720 | Git |
| `contracts-procurement-rows` | P | 24 / 720 | Group |
| `contracts-procurement-query` | P | 24 / 720 | Group |
| `ocp-awards` | P, S | 24 / 720 | R2 |
| `people-organizations` | H | 24 / 2160 | R2 |
| `person-hub` | H | 24 / 2160 | R2 |
| `official-roll-call-session` | G | 24 / 168 | R2 + Git |
| `property-domain` | H | 24 / 168 | Git |
| `property-resident` | H | 24 / 168 | R2 |
| `rules-domain` | H, G | 24 / 168 | Git |
| `rules-semantic-lane` | H | 24 / 168 | Git |
| `bsa-calendar` | G | 24 / 168 | Git |
| `shared-meetings` | H | 24 / 168 | R2 |
| `staffing-hires` | H (withheld), G | 24 / 168 | Git |
| `staffing-exams` | H | 24 / 168 | R2 |
| `zap-projects` | H, L, S | 24 / 168 | R2 |
| `zap-bbl` | H, L, S | 24 / 720 | R2 |
| `doing-business` | H, E, S | 168 / 4320 | R2 |
| `sbs-certified-businesses` | H | 336 / 1440 | R2 |
| `city-record-pin-chain` | H (seed), S, G | 168 / 4320 | Git |
| `community-board-budget-register` | H | 720 / 5040 | R2 |
| `official-cfb-influence` | H | 168 / 720 | R2 |
| `public-consultations` | H | 24 / 168 | Git |
| `agency-program-sites` | H | 168 / 9600 | Git |
| `agency-procurement-history` | H, P (builder), G | 24 / 1080 | Git |
| `agency-procurement-history-by-agency` | H, P (builder) | 24 / 36 | Git |
| `procurement-evidence-capabilities` | H, P (builder) | 24 / 1080 | Git |
| `procurement-codes-naics-2022` | G | 168 / 720 | Git |
| `procurement-codes-nyc-commodity-directory` | G | 168 / 720 | Git |
| `irs-eo-bmf-ny` | H, S (retained input) | 168 / 4320 | R2 |
| `nys-dol-contractor-registry` | H, S | 168 / 4320 | R2 |
| `nyc-sca-prequalified-firms` | H, S | 168 / 4320 | R2 |
| `dos-entities` | H, S | 168 / 4320 | Git |

## Other daily work

[Bounded acquisition](../../tools/priority_source_warehouse_acquire.mjs) precedes
both jobs. The [serve pass](../first-class-refresh/refresh-warehouse-serve-lookups.mjs)
has independent [age limits](../../warehouse/lib/serve_publish_contract.mjs).
Its half-age thresholds are in days. A dash means no separate hard maximum.

| Step | Producer | Trigger / max | Production |
| --- | --- | --- | --- |
| Input hydration | `r2_pinned_inputs` | Both jobs / — | Staging |
| Legistar observation | `warehouse_priority_acquire` | Both jobs / — | Warehouse receipt |
| Rules RSS observation | `warehouse_priority_acquire` | Both jobs / — | Warehouse receipt |
| Bounded ZAP ingest | `warehouse_priority_acquire` | Both jobs / — | Warehouse |
| Board minutes sample | `warehouse_priority_acquire` | Both jobs / — | Warehouse |
| OCP awards lookup | S | 15 / 30 d | R2 |
| ZAP projects | S | 90 / 180 d | R2 |
| ZAP tax lots | S | 15 / 30 d | R2 |
| Doing Business | S | 90 / 180 d | R2 |
| City Record PIN chain | S, G | 90 / 180 d | Git |
| IRS exempt organizations | S | 90 / 180 d | R2 |
| State contractor registry | S | 90 / 180 d | R2 |
| School construction firms | S | 90 / 180 d | R2 |
| State entities | S | 90 / 180 d | Git |
| E-designation digest | S | ZAP changes / — | Git |
| Later housing activity | S | ZAP changes / — | Git |
| Stage and activate procurement | P | Both jobs / member limits | Group |
| Non-group catalog | `r2_full_catalog_publish` | Full job / source limits | R2 |
| Exact-BBL parcel spines | X, after the non-group catalog | Full job / schedule margin | R2 |
| Three data-store gaps | D, after the non-group catalog | Full job / source limits | R2 |
| DOE acceptance replay | P | Production stage / — | Non-blocking check |
| Dated warehouse data PR | None | Previously daily on change / — | Git pending |

## Dependent materializers

The first-class graph calls these when a successful due owner requests them.
They have no independent age limit. The next table also covers unconditional
rebuilds. The hosted rail excludes procurement group commands even here.

| Materializer | Producer | Production |
| --- | --- | --- |
| `build_primary_documents.mjs` | H, D (scratch) | Git + R2 |
| `build_keyword_search_index.mjs` | H | Git |
| `build_agency_source_identity_snapshot.mjs` | H, E | Git |
| `build_process_conformance.mjs` | H, G | R2 |
| `build_analytical_performance_evidence.mjs` | H via registered contracts, D | R2 |
| `build_shared_procurement_read_model.mjs` | P | Group |
| `build_procurement_evidence.mjs` | H, P | Git + R2 |
| `build_first_payment_timing.mjs` | H, C | R2 |
| `build_district_activity.mjs` | H, G | Git + R2 |
| `build_worker_route_read_models.mjs` | H | [Worker deployment](../../.github/workflows/deploy-worker.yml) |
| `build_near_you_pages.mjs` | H | Git |
| `build_community_board_constellation_documents.mjs` | H, G | Git + R2 |
| `build_land_project_map_points.mjs` | H, L | Git |
| `build_remote_mcp_evidence.mjs` | H | Git |
| `build_land_authority_summary.mjs` | H, L | Git |
| `build_rules_meetings_domain_observations.mjs` | H, G | Git |
| `build_entity_intelligence.mjs` | H, E, G | R2 |
| `build_project_agency_vendor_evidence.mjs` | H, E | Git + R2 |
| `build_money_resident_snapshot.mjs` | H, G | Git |
| `build_source_health_observations.mjs` | H, D (scratch) | Git |
| `build_money_award_links.mjs` | P | Group |
| `build_notice_context_lookup.mjs` | H, G | R2 |
| `build_property_resident_snapshot.mjs` | H | R2 |
| `build_rules_semantic_lane.mjs` | H | Git |
| `build_exam_documents.mjs` | H | Git |
| `build_e_designation_digest.mjs` | H, S | Git |
| `build_later_housing_activity.mjs` | H, S | Git |
| `build_procurement_code_manifest.mjs` | H via rebuild | Git pending for warehouse inputs |

## Committed read-model sequence

Every row comes from [the rebuild registry](../first-class-refresh/committed-read-models.json).
H runs the sequence daily. None has a
separate first-class hard age. The [derived JSON manifest](../../warehouse/derived_json_build_manifest.json)
includes agency constellation documents, community-board geography, primary
documents, address geography, district activity and keyword search. Live boundary
and address acquisition remain subject to the first-class due list.

| Step | Producer | Output or delivery |
| --- | --- | --- |
| `publication-guard` | H | Validation only |
| `procurement-code-manifest` | H | Git |
| `list-depth-closed-exams` | H | Git |
| `staffing-exams` | H | R2 |
| `ceqr-milestone-reconciliation` | H | Git |
| `procurement-crosswalk` | H | R2 |
| `pin-family-review` | H | Git |
| `entity-intelligence` | H, E, G | R2 |
| `rules-semantic` | H | Git |
| `legislative-matters` | H | Git + R2 |
| `board-land-positions` | H | Git |
| `board-budget-requests-lookup` | H | R2 |
| `board-graph-census` | H | Git |
| `council-land-bridge` | H | Git |
| `council-land-links` | H | Git |
| `property-cohort` | H | Git |
| `derived-json-build-boundary` | H | Git + R2 |
| `agency-entity-records` | H, G | Git + R2 |
| `full-board-meetings` | H | Git |
| `procurement-evidence` | H, P | Git + R2 |
| `source-health-observations` | H | Git |
| `source-vintage-observations` | H | Git |
| `source-health-public` | H | Git |
| `refresh-report` | H | Git |
| `source-contract-docs` | H | Git |
| `data-source-graph` | H | Build output |
| `served-coverage-snapshot` | H | Git |
| `data-health-page` | H | Git |
| `agency-identity-snapshot` | H, E | Git |
| `cross-spine-census` | H | Git |
| `constellation-accuracy` | H | Git |
| `land-mapability` | H | Git |
| `land-project-map-points` | H, L | Git |
| `land-filter-parity` | H | Git |
| `comparative-evaluation` | H | Git |
| `story-signal-projection` | H | Git |
| `procurement-backtest` | H | Git |
| `institution-census-review` | H | Validation only |
| `capability-topology` | H | Git |
| `integration-client` | H | Git |
| `remote-mcp-receipt` | H | Git |
| `depot-registry` | H | Git |
| `capture-site` | H | Build output |
| `assistant-setup-capture` | H | Git |
| `official-colleagues-capture` | H | Git |
| `committee-capture-fixtures` | H | Build output |
| `committee-members-capture` | H | Git |
| `board-position-capture-fixtures` | H | Build output |
| `board-position-capture` | H | Git |

The hosted workflow also runs the registry's site and Worker verification
families before its PR. They are checks, not warehouse publications. The
no-argument census review validates the existing fixture. Only P replays a
staged release.

## Families inside the derived JSON rebuild

These [manifest entries](../../warehouse/derived_json_build_manifest.json)
run with the enclosing rebuild, with no separate age limit. The procurement
family can reuse the producer's verified current result. The address step here
uses local inputs. Its due acquisition uses the live metadata option. District
boundaries are the acquisition for `community-board-geography` (720 / 17520 h),
with tracked boundary files and a separate R2 overlay.

| Family | Producer | Delivery |
| --- | --- | --- |
| procurement | P, H derivations | Group + R2 projections |
| money | H | Git |
| notice-context | H, G | R2 |
| property | H | R2 |
| following | H | Git |
| following-page | H | Git |
| data-health-page | H | Git |
| exam-documents | H | Git |
| process-conformance | H, G | R2 |
| agency-lifecycle | H | Git |
| agency-constellation | H | Git + R2 |
| agency-documents | H | Git + site build |
| community-board-geography | H | Git + R2 |
| board-neighborhood-refresh | H | Git |
| community-board-constellation | H, G | Git + R2 |
| community-board-activity-lookup | H | R2 |
| community-board-district-projects | H | Git |
| primary-documents | H | Git + R2 |
| address-geography-refresh | H | R2 |
| land-project-catalog | H, L | R2 |
| land-place-refresh | H | Git + R2 |
| geography | H | Git + R2 |
| near-you-pages | H | Git |
| keyword-search | H | Git |
| community-board-payroll-staff-count | H | Git |
| organization-index | H | R2 |

## Daily warehouse data pull request

The 19:15 Eastern job checks these outputs after the 18:30 run has given
procurement, the full data-store catalog, and the scheduled gap refresh their
publication opportunity.

- Council calendar snapshot, public Legistar receipt, and keyword search shards.
- NAICS 2022 and NYC commodity directory catalogs, including the commodity
  categories, shared catalog manifest, and Worker category index.
- City Record PIN-chain lookup twins for the site and Worker.
- Agency procurement history, its Checkbook acquisition receipt, procurement
  evidence capabilities, and source-health observations.
- The inputs the hosted rail withholds because a pinned release is built from
  them: open contracts with the resident money snapshot, the meetings and
  rules snapshots, staffing hires, and the community board rosters and
  committees.

The existing due runner owns acquisition and build order. Council's dependent
builders preserve the pinned shared meeting model used by the required search
check. Council runs before the agency history acquisition writes a fresh
Checkbook input. Data-store artifacts stay in scratch. The warehouse ledger
uses the existing run-history format and retains earlier dated branch receipts
separately from the hosted refresh's ledger.

The hosted rail also retains every artifact whose bytes are in a release pin, plus any artifact that shares that command. The catalog step acquires `oath-trial-calendar` and individually served SBS releases. The organization and geography cohort acquires SBS while its head serves the list. The evening warehouse delivery verifies and adopts the newer SBS release in the build pin. The evening warehouse step publishes the other retained generations from the checkout, and it does not add a network read: `address-geography-refresh`, `agency-constellation`, `community-board-budget-register`, `community-board-geography`, `meeting-notices`, `official-cfb-influence`, `people-organizations`, `person-hub`, `property-domain`, `property-resident`, `shared-meetings`, and `staffing-exams`. Staffing exams, the property pair, and meeting notices are the 168-hour cases. A moved dependency, an upload failure, or a mismatched digest keeps that dataset's prior generation and leaves every other pin row in place. The release age is the vintage already stored on the artifact. Land defaults are not in that list.

**H (withheld)** marks an input the hosted rail acquires and puts back on every run: a pinned release is built from it, and that rail cannot publish one. This step acquires each of them instead, before the committed read-model rebuild. One acquisition that does not complete puts its own files back and leaves the others staged. The rebuild then rebuilds every release from the staged inputs. The retained pin step publishes the people and organizations model, the shared meeting model and the agency constellation. A second owner command, `tools/release_held_inputs.mjs --propose`, publishes the releases that step does not own: the board constellation, the board activity lookup, district activity, the notice context, process conformance, the entity intelligence lookup, its passport graph and the agency entity publication. It uses the same publisher under the same rules, and reads each release's recorded age from the rebuilt file. The last three are not built from a withheld input alone: the rebuild's entity intelligence step reads the domain snapshots and rewrites the tracked `worker/src/data/passport_ei_graph.json` whenever the procurement vintage moves, and agency pages, the search index and the agency entity publication are rebuilt from them. The board activity lookup is built from two tracked files the rebuild also commits, the board land positions and the board decisions. The same command with `--check` then refuses the commit while any staged held input, that tracked graph, or either of those two files has a release whose pin does not name the rebuilt bytes. The meetings acquisition reads City Record once and writes the rules snapshot beside the meetings one, so both travel together.

The checks after the rebuild read the whole tree and do not say which input failed them. When they fail on a night that staged any of these inputs, the verify step puts every one of them back to the committed bytes, with the files acquired beside them, rebuilds every read model and runs the checks once more. A pass delivers the other datasets and still ends the run as failed, naming the inputs held back and the checks that failed with them; a second failure delivers nothing. District activity is published with the rules snapshot before the rebuild, so `tools/release_held_inputs.mjs --put-back` rolls the store back to the release the committed pin names and restores that pin row before the second rebuild. If the store cannot be rolled back the night is refused, because the tree and the store would be two generations. [`test/warehouse_publisher_held_input_fallback.test.mjs`](../../test/warehouse_publisher_held_input_fallback.test.mjs) runs each of those nights.

`official-roll-call-session` is acquired earlier on the warehouse credential path. A rejected `LEGISTAR_API_TOKEN` records that credential unavailable and leaves the previous tranche in place. The pin step runs after the committed read-model rebuild and publishes the person-votes lookup that acquisition or the rebuild wrote, preferring the refreshed worktree copy over any prior hydrated copy in the shared checkout. It does not open its own network read. A missing lookup keeps the prior release.

The same step proposes the Land generation. The cohort builds tracked defaults
with `--land-only` before either ZAP input and the catalog. The catalog pass
does not activate those three datasets. This step publishes them with the
existing release publisher and, only when the defaults digest matches the
catalog and both ZAP inputs, stages the defaults with the two release pins.
Map, search, and evidence checks run after a clean rehydrate. A moved
dependency, upload failure, mismatched digest, or failed check rolls the set
back and leaves every other pin row and Git dataset staged. The hosted rail
still retains that pair; this evening schedule is what advances it.

The delivery requires a change to a declared data path before it writes
history or opens a pull request. It keeps earlier pull requests open when
only part of the refresh succeeds. The existing exact-head checks govern
queue admission. The job runs once a day, with no retries, and holds three
steps: `warehouse_data_pr_acquire`, `warehouse_data_pr_verify`, and
`warehouse_data_pr`. Each step has a four-hour wall-clock limit bounded by
the run's cutoff, including setup, refresh, and publication. The same
15-minute procurement margin can shorten that budget. A step that exits
nonzero, is stopped at its limit, or starts after its window has closed fails
the step and its run, and the failure sensor notifies. That includes a
delivery that opened a pull request and left one dataset on its prior
generation. On 2026-12-22 the delivery took 73 minutes to acquire (66 of them
the Council session roll call), 7 to rebuild and 34 to verify.

Before it starts, each step checks that the shared browser Python environment
can open Chromium, and fails at once when it cannot. The read-model rebuild
and its verification run with that environment first on `PATH`, because the
capture steps and the site test family start `python3`.
