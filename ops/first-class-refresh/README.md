# Warehouse-backed first-class refresh

Most first-class resident datasets are refreshed daily by the
`First-class dataset refresh` workflow, which runs the acquisition and owning
builder that `site/data/source_contracts.json#first_class_artifacts` declares
for each one. Whatever that workflow regenerates is published onto a dated
branch by `tools/open_first_class_refresh_pr.sh`, which can run more than once on
the same day: it reads the branch as the remote currently holds it before pushing
under a stated lease, and it opens a new pull request when the previous one on
that branch was closed. `test/first_class_refresh_pr_step.test.mjs` exercises that
script against a local remote.

## Open-notice document listings

`site/data/open_notice_document_listings.json` lists the public documents on
open City Record solicitations whose PIN, title and dates strictly bind one
PASSPort round with an observed Navigator page. It is an ordinary first-class
artifact (`open-notice-document-listings` in the registry), and its
acquisition — `tools/measure_open_notice_document_listings.mjs`, both
acquisition and owning builder — reads PASSPort Public's RFx dump and the
Navigator round pages live. Since late November 2026 that publisher returns
HTTP 403 to GitHub-hosted runner egress while returning 200 to this
organisation's own hosts, so a hosted runner can no longer complete a
measured refresh: the only artifact it could write from a refused read is an
unverified observation, and publishing that would replace the verified
listing with a fresh-stamped gap.

The registry therefore declares `hosted_refresh_required: false` for this
artifact, and that field is the rail switch: the hosted `First-class dataset
refresh` workflow (06:40 UTC, after the City's overnight publishing window,
plus `workflow_dispatch`) passes `--rail hosted`, so it skips the listings
acquisition and records the skip in the refresh and run receipts; the
warehouse-backed rail below — the same `tools/first_class_refresh.mjs
--run-due` with no rail, on the machine that holds the warehouse — runs the
measure from egress the publisher accepts and lands the artifact through its
own dated-branch pull request. The production build's refresh pass also uses
the hosted rail, so a deploy never rewrites the artifact from a refused read;
it deploys the committed artifact and the `--check-production` gate judges
that artifact's age. The artifact is served at
`/data/open_notice_document_listings.json`; the product application's
document-listing slice reads it, and nothing in this site does.

Staleness is the registry's per-dataset rule, not a separate gate, and moving
rails changes none of it: the artifact's own `observed_at` (falling back to
the open list's publisher day) must stay within `hard_maximum_age_hours: 36`,
with the warning at 24 hours. A stale artifact blocks the production build's
existing first-class freshness check; a failed acquisition on the warehouse
rail skips the builder, keeps the last verified artifact in place, and
records the gap in the refresh and run receipts.

Selection by cadence carries a small slack (the smaller of two hours and a
tenth of the cadence), checked by `test/first_class_refresh.test.mjs`. A daily
run starts at a fixed time of day while an artifact's vintage is stamped when its
builder finishes, a few minutes later, so a strict "age at least one cadence"
test skipped the artifact on alternate days and left it 48 hours old against the
36-hour hard maximum.

Reused engine parts: the registry contract and `--run-due` selection
(`tools/first_class_refresh.mjs`), `pdfinfo` for page counts (pinned
poppler on the hosted runner via `tools/install_pinned_poppler_utils.sh`;
provided by the host on the warehouse-rail machine), the refresh
pull-request script and retained run history, and the deploy-time
`--check-production` freshness gate. The measure tool's request pacing and
byte cap are unchanged, and its per-request summary stays out of the served
tree under `.artifacts/` via `--summary-out`.

## Open-solicitation procurement documents

`site/data/procurement_documents.json` and its per-solicitation shards under
`site/data/procurement_documents/` carry the read-only document summaries and
verbatim page-cited clauses read by WinCityWork Live's Plain language screen.
They are published to the data store and are not committed to Git, so a
checkout has no copy. The two builders that write a committed file from the
manifest (`tools/build_batch_precompute_snapshots.mjs --money-open-solicitations-only`
and `tools/enrich_vendor_product_space.mjs`) read the release production serves
and record its release id and manifest SHA-256 in what they write.
It is registered as `open-procurement-documents` with
`hosted_refresh_required: false` on the same warehouse-backed rail as
`open-notice-document-listings` (because downloading public PASSPort PDFs hits
the same publisher egress block on GitHub-hosted runners). Its builder —
`tools/refresh_open_procurement_documents.mjs` — reads the corroborated open
targets from `site/data/open_notice_document_listings.json`, preserves the
existing pinned reference shards, observes up to 10 corroborated open rounds per
run into a persistent staging cache, extracts deterministic clause facts via
`warehouse/lib/navigator_rfx_document_facts.mjs` (template-first, then verbatim
NYC solicitation clauses), and publishes the merged index and shards atomically
via `publishProcurementDocuments`.

Scanned pages are read by offline OCR (`pdftoppm` and `tesseract`) on the
warehouse-backed run, and results are cached per file hash in the staging
directory. Pages that fail or run past the time or page limit are retried on the
next run that keeps that directory, and a page that has failed three times is
given up and stays listed as unread. The scheduled run keeps the directory
between runs by pointing `CITYSCROLL_PROCUREMENT_DOCUMENTS_STAGING_DIR` outside
its rebuilt checkout. Drawings, plans, photos, sign-in and attendance sheets,
survey reports, vendor guides and presentations are deliberately not read. OCR
text only adds facts, each marked `text_source: "ocr"`; it never changes or
removes a fact read from the text layer in the same document. Between documents, precedence decides as it does
for typed text: a scanned addendum that moves a bid date supersedes the
booklet, and between documents of equal precedence the text-layer value is used.
The staging cache only grows, so the refresh reads it one file hash at a time and
never holds more than one document's page text from it in memory.

An optional model pass (`--tier2-ollama-url`) is a review aid for finding
sentences that a later fixed rule might cover. It never adds facts or dates to
published bid-document rows, and it is not part of the scheduled command. The
flag requires `--tier2-leads-out <file>`; without that path the command exits
with an error and writes nothing. `--tier2-model` names the offline model
(the default is `qwen2.5:7b`). `--tier2-max-existing-facts` skips a solicitation
whose rows already contain more than that many facts (the default is 4), and a
single document that already has four facts is skipped as well. Spreadsheet
cells are not sent to the model.

The leads file is one JSON object. `documents` lists every file the pass read.
Each entry has `notice_id`, `label`, `sha256`, and `candidates`. A candidate
has `kind` (`fact` or `event`), `id` or `type`, `proposed_value` or
`proposed_date`, `applicability`, `page`, `quote`, and `outcome` (`accepted`,
or the rejection reason). `context` is present only when the quote occurs on
that page: about 300 characters of page text on either side of the quote,
including the quote. `summary` counts `documents_read`, `model_calls`,
`candidates`, `accepted`, and `rejection_reasons`. Read `outcome` before
treating a candidate as something a fixed rule should copy.

A failed download keeps the prior publication: the published shard stays as it
was when one of its documents cannot be fetched, or when the same file comes back
with more unread pages. The summary counts these as
`shards_kept_after_fetch_failure` and `shards_kept_after_ocr_regression`. If no
document can be fetched in the whole run, the command fails and publishes
nothing.

A notice that has left the open list is no longer observed, and its shard used
to be published again exactly as it was last read. After observing the open
notices, the refresh now reads a row of such a shard again when its fact-rules
version is not the current one, when it still lists pages waiting for OCR, or
when a Word or spreadsheet row names the PDF text library as its reader. Page
text comes from the staging cache (`extractions/`, and `extractions-unfinished/`
for the last read of a file whose scanned pages are still unread). With no
cached text the file is fetched from the address on the row and used only when
its SHA-256 is the row's. `--reread-fetch-seconds` (default 900) bounds those
fetches in one run; the rest are read on later runs. With no cached text, a row
with pages read by OCR or still waiting for OCR is fetched only while the run
still has OCR time; otherwise it is left as `ocr_not_run`. The summary reports
`rows_reread_from_cache`, `rows_reread_from_fetch`, `rows_left_unread` and
`rows_left_unread_reasons` (`<why it was due>:<why it was left>`, for example
`rules_version:changed_at_source`), and the summary line carries
`reread_cache=`, `reread_fetch=` and `left_unread=`. A row whose fetch has
failed in three runs is left as `given_up` and is not fetched again until the
rules or the reader change; the counts are in `reread-tries.json` in the
staging directory. The two reviewed reference shards are not read again.

To replay a published release offline, put its manifest and shards in one
directory and its files in another, each named by its SHA-256, and run:

```bash
CITYSCROLL_DOCUMENT_READER=/path/to/reader.mjs node tools/replay_procurement_document_reread.mjs \
  --release-dir <release> --documents-dir <files> --receipt-out <receipt.json>
```

It reads every due row from the files, reads them once more from the cache with
every download refused, and exits non-zero unless both passes publish the same
reread rows, the cache-only pass fetches nothing, and every row left unread was
left only because OCR did not run. A row outside the reviewed shards left below
the current rules, or still naming the PDF text library for a Word or
spreadsheet file, must be one of those OCR-not-run rows.
`--ocr-runs N --ocr-run-seconds S` then runs the refresh N more times with OCR
on, each from the publication the last run left, and records the pages each run
read and the pages still waiting.

## Why the refresh pull request needs its own token

GitHub deliberately does not start workflows for pushes or pull requests made
with a job's own `GITHUB_TOKEN`. When the scheduled refresh used that token, the
pull request it opened sat with no check runs at all: the required checks never
reported, so the merge queue could not admit it and someone had to close and
reopen the pull request by hand to make the checks start.

Both the branch push and the `gh pr create` call therefore use the repository's
`REFRESH_PR_TOKEN` secret — the same automation token the geocoder address-index
and Doing Business lookup refreshes already use. Events made with that token do
start the required checks, so a pull request opened by the schedule arrives with
its checks running and needs no manual nudge. `open_first_class_refresh_pr.sh`
exits non-zero when the token is empty rather than pushing unauthenticated, so a
missing or expired secret fails the run visibly instead of producing another
checkless pull request.

Confirming the behaviour: the next scheduled run (or a manual
`workflow_dispatch` of `First-class dataset refresh` from the default branch)
should open a pull request whose author is the automation account rather than
`github-actions[bot]`, with the required checks queued against its head commit
within a minute. A pull request that still shows zero checks means the secret is
missing, expired, or lacks permission to push a branch and open a pull request
in this repository.

The OCP awards producer requires the retained DuckDB catalog and its WH-02
ingest receipt. Its source policy assigns it to the warehouse rail. Hosted
refreshes hydrate the independently published awards lookup through the
contracts and awards pin, then build the resident contract snapshot from it
and the City Record projections. When a warehouse run selects both producers,
the snapshot waits for the awards producer and retains its last verified
output if that producer fails.

The registry assigns both the Legistar office-record sample and the upcoming
Council calendar acquisition to the warehouse rail after repeated refusals
on hosted runs. Both commands use the configured `LEGISTAR_API_TOKEN_FILE`
or `LEGISTAR_API_TOKEN`. Hosted refreshes use the published committee graph
and the retained Council calendar, and can still acquire City Record meeting
notices. The same `hosted_refresh_required: false` switch routes the open-notice
document listings. The hosted receipt records which acquisitions are assigned to
the warehouse rail, and warehouse receipts still report acquisition failures.

These datasets refresh on the machine that holds the warehouse:

| dataset | owning builder |
| --- | --- |
| `site/data/ocp_awards_warehouse_lookup.json` | `tools/build_ocp_warehouse_lookup.mjs` |
| `site/data/committee_graph_lookup.json` | `tools/build_committee_graph.mjs` |
| `site/data/upcoming_council_meetings.json` | `tools/build_upcoming_council_meetings_snapshot.mjs` (after `tools/acquire_upcoming_council_meetings.mjs`) |
| `site/data/procurement_browse_rows.json` | `tools/build_shared_procurement_read_model.mjs` (rematerializes from retained spine + OCP awards; warehouse half refreshes those inputs) |
| `site/data/procurement_browse_query.json` | `tools/build_shared_procurement_read_model.mjs` (rematerializes from retained spine + OCP awards; warehouse half refreshes those inputs) |
| `site/data/analytics_registered_contracts.json` | `tools/build_analytical_registered_contracts.mjs` |
| `site/data/analytics_payments.json` | `tools/build_analytical_payments.mjs` |
| `site/data/analytics_first_payment_timing.json` | `tools/build_first_payment_timing.mjs` (reads the same payment population after `tools/build_analytical_payments.mjs`) |
| `site/data/analytics_performance_evidence.json` | `tools/build_analytical_performance_evidence.mjs` |
| `site/data/zap_projects_warehouse_lookup.json` | `tools/build_zap_warehouse_lookup.mjs` |
| `site/data/zap_bbl_warehouse_lookup.json` | `tools/build_zap_bbl_warehouse_lookup.mjs` |
| `site/data/doing_business_warehouse_lookup.json` | `tools/build_doing_business_warehouse_lookup.mjs` |
| `site/data/city_record_pin_chain_warehouse_lookup.json` | `tools/build_city_record_pin_chain_lookup.mjs` |
| `site/data/irs_eo_bmf_ny/manifest.json` | `tools/build_register_shards.mjs` (after `tools/acquire_irs_eo_bmf.mjs`) |
| `site/data/nys_dol_contractor_registry/manifest.json` | `tools/build_register_shards.mjs` |
| `site/data/nyc_sca_prequalified_firms/manifest.json` | `tools/build_register_shards.mjs` |
| `site/data/dos_entities_vendor_lookup.json` | `tools/build_dos_entities_vendor_lookup.mjs` |
| `site/data/e_designation_project_digest.json` | `tools/build_e_designation_digest.mjs` |
| `site/data/later_housing_activity.json` | `tools/build_later_housing_activity.mjs` |

After `--run-due`, `run-warehouse-refresh.sh` also runs
`refresh-warehouse-serve-lookups.mjs`. That step rematerializes every warehouse
serve lookup once its committed stamp passes half of its CI max age, and
rebuilds the E-Designation and later-housing digests when their ZAP inputs
moved. The half-age threshold keeps the wall-clock serve-publish gates green
between warehouse refreshes without raising those limits.

The same warehouse rail builds the exact-BBL parcel spines at
`site/data/parcel-spines/manifest.json`. The data-plane publisher ships that
directory, the manifest and its shards, in one release. A manifest that is
missing or not JSON fails the builder check, so a release never advertises
shards it does not contain. Resident pages read only the published files.

## Owner epoch

`owner-manifest.v1.json` names the current writer for each refresh member and
the schedules those writers already use. The hosted all-tier workflow, a
manual Actions dispatch, the warehouse job, and this legacy hook each ask
`tools/refresh_owner_epoch.mjs` before acquisition and again before the final
publication. A ticket is only an epoch and a digest. A credential does not
renew it. A job that is already running cannot publish after the epoch of one
of its members moves. Transferring one member of a shared builder leaves the
other members with the writer they already have. The manifest keeps today's
writers, leaves every schedule unchanged, and does not turn a switch on.

```sh
node --test test/refresh_owner_epoch.test.mjs
node tools/refresh_owner_epoch.mjs --entry hosted-all-tier --phase acquire --scope owned
```

Reversal is reverting the commit that added the manifest check. The revert
does not change producers, credentials, schedules, or incidents.

## Schedule retirement

`tools/schedule_retirement.mjs` reads a verified retirement decision. It
removes the hosted all-tier trigger and the warehouse data pull-request
trigger only when that decision is resumed, every applicable clock and group
has one installed scheduled execution, and the deployed production receipt
shows a single fire. A manual chain, a pending first tick, a missed interval,
or a stale authorization leaves the schedules unchanged even if delivery is
healthy. Hooks and generated data pull-request paths are recorded only for
proven cohorts. Other jobs and the operational readback stay. The rollback
entry is version 1 and inert until a deployed writer holds the fence.

```sh
node --test test/schedule_retirement.test.mjs
node tools/schedule_retirement.mjs --verify
node tools/schedule_retirement.mjs reversal
git revert HEAD
```

The reversal prints those commands. It does not change producers, credentials,
schedules, or incidents. A pull-request checkout never deactivates a trigger.
A missing or unreadable decision keeps the hosted refresh scheduled and records
a warning. Only a verified decision sets deactivate to true.

### Assemble on the installed service

Use the persisted Data audit decision (directly or under `decision`) and the
installed delivery record for the same rollout. The delivery JSON supplies
`workspace: "deployed"`, positive integer `attempt`, `executions`, `cohorts`
and `production` in the [planner's format](../../tools/schedule_retirement.mjs).
Include one completed scheduled execution per manifest pair with an installed
source, warehouse writer and unexpired UTC authorization. Each proven cohort
names its public repository hook and data PR path. Production must record
workflow presence, installation, a single fire, `dataOnlyAppDeploy: false`
and the merged revision. The command derives `receiptsVerified` from the
Pages and Worker deployment-health artifacts for that revision.

```sh
node tools/schedule_retirement.mjs --installed --assemble \
  --audit "$AUDIT" --delivery "$DELIVERY" --pages "$PAGES" --worker "$WORKER" \
  --output ops/first-class-refresh/retirement.v1.json
```

The command creates a new file only after validation. Review the projected
fields for publication and commit only that file through an owner-approved
pull request. It contains the decision and the manifest with explicit
`warehouse-job` transfers for `contracts-payments` and `resident-datasets`.
Keep the baseline manifest for fallback. Never commit the source receipts.

After the reviewed revision is installed, set `CITYSCROLL_RETIREMENT_DECISION`
to `ops/first-class-refresh/retirement.v1.json` in the hosted repository
variables and the installed warehouse and legacy hook environments. Each
checkout resolves the path from its own root. Acquisition and publication
recheck the transfers against the baseline. Clear the settings together to
restore defaults. Expired authorization also retains defaults, so renew through
review before the earliest expiry.

## Installing the scheduled job

`com.cityscroll.first-class-refresh.plist` and `run-warehouse-refresh.sh` are a
job definition, not an installed job. Nothing in this repository installs them.

On the machine that holds the warehouse:

1. Confirm the catalog is present. `warehouse/lib/catalog.mjs` resolves it from
   `CITYSCROLL_WAREHOUSE_ROOT`, falling back to the repository's `warehouse/`
   directory, and expects `duckdb/cityscroll.duckdb` plus a `receipts/`
   directory under that root.
2. Copy `run-warehouse-refresh.sh` and `preflight.sh` (which it sources from
   the same directory) somewhere stable and make `run-warehouse-refresh.sh`
   executable. An installed copy predating `preflight.sh` needs both files
   re-copied together, or the script will fail to find it.
3. Edit the plist: set `CITYSCROLL_REPO` to the checkout, `CITYSCROLL_WAREHOUSE_ROOT`
   to the warehouse root, and `GH_TOKEN` to a token that can open a pull request
   and dispatch the repository's reliability workflow.
   As above, this must not be a workflow's own `GITHUB_TOKEN`, or the resulting
   pull request will never run its checks.
4. Copy the plist into the per-user `Library/LaunchAgents` directory of the
   account that will run it, then load it with
   `launchctl bootstrap gui/$(id -u) "$AGENT_DIR/com.cityscroll.first-class-refresh.plist"`,
   where `AGENT_DIR` is that directory.
5. Rehearse once by hand before relying on the schedule:
   `CITYSCROLL_REPO=… CITYSCROLL_WAREHOUSE_ROOT=… ./run-warehouse-refresh.sh --dry-run`.
   The rehearsal is read-only: it confirms the catalog is present, prints the
   datasets a run would consider due (`node tools/first_class_refresh.mjs
   --list-due`), and stops. It creates no branch, contacts no publisher, and
   rewrites no artifact.

The script refreshes only the datasets that are due, rebuilds every committed
read model derived from them, writes the freshness report, and opens a pull
request when something changed. It never pushes to the default branch and never
merges.

`tools/open_warehouse_refresh_pr.sh` owns that pull request once the branch is
pushed: it opens one or updates the existing one on the dated branch, arms
automatic merge once every required check on that exact head passes (the same
`tools/queue_automation_pr_after_checks.sh` gate the first-class refresh uses),
and then closes older open warehouse refresh pull requests as superseded. Every
run starts from a fast-forwarded default branch (the invariant below), so a
superseded branch's single commit carries nothing the newer one lacks. A
predecessor that has a comment, a review, or a commit this job did not make
itself is left open rather than closed, since that is no longer purely this
job's own output. `test/open_warehouse_refresh_pr.test.mjs` exercises this
against a local remote.

PDC and OATH are required hosted refreshes. Their acquisition commands first
capture the live publisher response and a receipt in ignored `.artifacts/`
scratch space; their owning builders then parse those exact bytes and replace
the committed artifact only when every publisher row is accounted for. An
acquisition or validation failure retains the last-known-good artifact and
fails the hosted workflow instead of restamping an old snapshot. The scheduled
reliability watchdog opens an issue after two consecutive failed runs or 36
hours without a successful run, then closes it after the refresh returns to its
healthy window.

The existing warehouse refresh rail also runs bounded source-health observations
for the Council Events API and NYC Rules RSS feed before rematerialization. The
Council probe reads the already-installed `LEGISTAR_API_TOKEN_FILE` credential
when configured, limits itself to one Events page, and records a failed receipt
when that machine identity is unavailable. The Rules probe uses the source's
identifying User-Agent and a bounded response size. Both write acquisition
receipts beside the warehouse populations, so source-health rebuilding can
distinguish a successful no-change check from an absent producer.

`--run-due` stops after each owning builder, so the rebuild is what keeps the
served read models and the keyword search index coherent with the refreshed
data.

## A publisher that is quiet by design

Not every publisher files on a calendar. The Campaign Finance Board declares an
"as needed" update frequency and can go months between filings, so a daily
refresh that re-read its rows and restamped the artifact would open a pull
request every morning to say nothing had happened.

`site/data/official_cfb_influence_lookup.json` is refreshed the other way
round. `tools/acquire_official_cfb_influence.mjs` asks the publisher for its own
row clock first — Socrata reports `rowsUpdatedAt` for a dataset without
transferring a row — and reads the rows only when that clock has moved past the
one the retained artifact records. Repeated runs inside the declared cadence
window rewrite nothing at all, so the artifact is byte-identical and there is
nothing to commit.

That makes the artifact's gating vintage a check clock rather than a
publication clock. `checked_at` says when the publisher was last confirmed;
`publisher_updated_at` says when the publisher last filed, and is carried for
disclosure rather than for the gate. A dataset nobody is watching and a dataset
whose publisher is simply quiet look identical from the publication clock
alone, and only the first is a failure this repository can fix. The separate
source-contract drift check still reports the publisher's silence against the
contract's own 30-day limit.

Adapt the same shape for any other "as needed" publisher: a cheap clock probe,
a content fingerprint that excludes the stamps, and a cadence long enough that
recording the check costs one small commit rather than a daily one.

## Committed read models are refreshed with their inputs

The refresh publishes datasets and every committed derivative together. The
registry in `committed-read-models.json` owns the ordered commands, their runtime
and prerequisites, the paths eligible for publication, and the final test families.

The publication guard runs first. A board disappearing from the meeting index or
a meeting-population loss above 20% retains the previous verified index with its
original vintage. HTTP failures and an unexplained successful-but-empty extraction
are separate findings; neither is described as a publisher deleting its events.
New Council roll calls without exact event and agenda-item provenance likewise
retain the verified outcome snapshot. Rules that lost previously observed PDF
attachment proof receive a live attachment acquisition before materialization;
if that fails, the verified Rules snapshot is retained. No fixture text is used
as production attachment evidence.

Baseline geography is a coordinated generation rather than an independently
publishable daily dataset. The scheduled acquisition observes publisher clocks
with `--retain-unreviewed-generation`; when a source vintage advances, it exits
without writing the new layer set. Exit 3 is reserved for a hold after the
committed layers, hashes and Worker twins pass verification. The refresh receipt
records a skip for this acquisition and its unneeded builders. Shared builders
still run for successful inputs. Missing or damaged layers and failed source
reads remain failures. The hold does not advance the geography freshness clock. An explicit `node tools/build_district_boundaries.mjs` run remains
the update path when its crosswalks, joins, and resident disclosures can move
together.

The generated freshness report is published with the Data health page that reads
it; it must not be ignored or the page cannot reproduce in a fresh checkout.

The attempt, retained population, source clocks and causes are recorded in
`.artifacts/first-class-publication-findings.json` and the workflow summary.
This guard protects publication without changing the underlying acquisitions or
asserting that retained data is newly fetched. The guard reads its baseline from
`HEAD`, so acquisition and rebuilding must run before the refresh commit.

The rebuild then settles procurement joins, Rules, legislative matters, board
positions, source-health observations, and their downstream documents and receipts.
`after` dependencies are checked before any command runs. The derived JSON boundary
still owns its generated families and their cold-build checks. Browser capture
builders run against the built site; their manifests contain fresh measured
read-back evidence rather than manually updated dates. Worker dependencies must
be installed from the lockfile, the root `npm ci` lockfile (pinned Acorn for the
engine/app boundary inventory) and `tools/source_verification_requirements.txt`
must be installed for the site-node publication gate, and Python Playwright,
Chromium and PDF text extraction must be available before running the sequence.
A verification failure is rewritten into
`.artifacts/first-class-rebuild-receipt.json` beside the per-step accounting so
the rebuild step's exit status and the receipt always name the same cause.

The committed institution census check validates the frozen review. The separate
warehouse census step replays changes against that review using the staged
procurement candidate.

Finally, the complete site and Worker CI test families run before a PR can be
opened. This includes in-process freshness comparisons that never invoke a builder
with `--check`. The registry test verifies the same site glob and Worker discovery
command as CI, so a newly added freshness test is executed automatically and can
stop an incomplete refresh. Static-standards builder parity remains checked too.
The test families start without `CITYSCROLL_WAREHOUSE_ROOT`, as pull request CI
does, so a fixture run on a host with a retained warehouse neither reads that
warehouse's caches nor writes fixture rows into them.

```sh
node ops/first-class-refresh/rebuild-committed-read-models.mjs
node ops/first-class-refresh/rebuild-committed-read-models.mjs --list
node ops/first-class-refresh/rebuild-committed-read-models.mjs --check-registry
```

`--rebuild-only` and `--verify-only` are diagnostic modes. The scheduled workflow
uses the full command. Both refresh entry points run the same registry before
committing; neither may publish a snapshot that failed its own freshness tests.

### One failed rebuild step no longer skips every dataset's publication

The sequence never aborts partway through. Each step's `after` list is the
only thing that can stop a later one from running: a step is skipped only when
something it actually depends on failed or was skipped, and that skip
propagates to its own dependents in turn. A leaf step with nothing downstream —
an evidence capture, say — can fail entirely on its own without taking any
other dataset's rebuild down with it. Every step's outcome, including
`skipped` ones and why, is written to
`.artifacts/first-class-rebuild-receipt.json` (`REBUILD_RECEIPT_SCHEMA`).

The scheduled workflow runs this step with `continue-on-error: true` and marks
every step after it `if: always()`, so whatever did rebuild cleanly still
reaches the commit and the pull request even when something else did not; the
job still ends red for visibility, in a step that runs last, after
publication. `test/first_class_refresh_committed_read_models.test.mjs`
exercises the isolation directly against a small synthetic registry, including
the positive control of every step failing (nothing publishes, and the run
says so) and of one independent step failing (its siblings still run).

`tools/first_class_refresh_run_receipt.mjs` then combines that receipt with the
acquisition/builder receipt (`tools/first_class_refresh.mjs --run-due`) and the
working tree's pending changes into one per-dataset accounting — naming, per
first-class artifact, whether it was due, whether its acquisition and builder
succeeded, whether the rebuild steps that feed it succeeded, and whether it is
about to be published. Neither receipt alone can tell an idempotent run that
refreshed nothing apart from a run that refreshed something it could not
publish; this one can.

The same tool writes the retained run history at
`site/data/first_class_refresh_run_history.json`, which the refresh pull
request commits. That history names the run identifier, the trigger that
started the job (`schedule` for the cron, `workflow_dispatch` for a manual
dispatch), and the run's start and finish times, and keeps prior runs
append-only so two consecutive scheduled receipts stay readable from the
repository after merge without consulting workflow history. A later same-day
force-update of `data/first-class-refresh-YYYYMMDD` still sees any unmerged tip
receipt (`--pending-receipt`); a publish that would drop a retained run fails
instead. The workflow also mirrors the history under
`.artifacts/first-class-refresh-run-receipt.json` and uploads the acquisition,
rebuild, and run receipts plus the freshness report as a workflow artifact.

### A release group of another input vintage blocks publication

The hosted refresh derives committed read models from the activated procurement
release group. Pull request checks do not read that group: they rebuild the
model from the spine, awards and MTA inputs the checkout pins. When the group
was produced from a later input vintage than those pins, every read model
derived from it is committed stale, while the refresh's own test gate still
passes because a hydrated group is trusted as one sealed cohort.

`rebuild-committed-read-models.mjs --isolate-publication` therefore compares the
group's sealed source cohort with the checkout's inputs before it rebuilds
anything. A mismatch names each differing input, fails the rebuild step and
leaves `publishable` unset, so no pull request is opened. The workflow's
procurement hydration selects the newest promoted group whose sealed cohort is
those pinned inputs (using the bounded public group history), so a group
produced from fresher warehouse sources does not block a Git refresh; when no
promoted group matches, hydration stops with a clean `no_matching_group` data
condition before acquisition. `test/first_class_refresh_group_reproducibility.test.mjs`
and `test/procurement_release_reads.test.mjs` cover the gate, the selection, and
the rebuild set it protects.

A matching group exists only if the pin advances with the groups. The producer
seals every group from a newly observed spine and awards lookup, so a pin that
stands still matches no promoted group. `tools/refresh_procurement_input_pins.mjs`
owns the spine and awards rows of `contracts-awards-release-pin.json`. Both
producer rails run it between staging and promotion: `--propose` publishes the
sealed bytes as immutable releases and writes their rows, then `--check` refuses
the promotion unless the pin rows and the committed MTA file name exactly the
sealed cohort. The failure is reported where the group is made, not at the next
hosted refresh. The warehouse pull request carries the advanced rows together
with the read models rebuilt from the same inputs (`--adopt` in the dated
delivery tail), and until it merges the previous pin still names an earlier
promoted group that the selection above finds. `test/procurement_input_pins.test.mjs`
covers the builder, the gate and the wiring.

The notice-subject buckets (`notice-procurement-subject-buckets` in
`lookup-tail-release-pin.json`) are derived from the same sealed model. The
catalog publication serves them and writes no pin row, so that row stayed on
its first release from 2026-12-13 while the spine and awards rows advanced on
2026-12-19: production served current buckets, and the pin named buckets no
build from the pinned inputs produces. `--adopt` now carries the bucket row
with the cohort. It derives the 64 buckets from the producer's sealed model,
requires the producer tree to hold those bytes, and asks the publisher in a dry
run which release production serves. The row is written only when that release
holds exactly those buckets. Nothing is uploaded and the channel does not move.
If production serves other buckets (the catalog publication has not yet
published the buckets of the producer's latest model) the row keeps its prior
release, the receipt's `derived_datasets` entry says why, and
the next delivery tries again. `test/notice_subject_bucket_pin_adoption.test.mjs`
covers the row, the refusals and the wiring.

### Warning before the hard maximum, not after

A healthy refresh loop can still leave one artifact aging past its warning
window without ever failing a run — a slow publisher, a paused acquisition, a
dataset that was not due on the day its window opened.
`tools/first_class_freshness_warning_alert.mjs` re-derives, from the current
freshness report and the registry's own `warning_age_hours`, every artifact
that has passed its warning age but not yet its hard maximum, and the
`first-class-freshness-warning-age` job in `reliability-watchdogs.yml` delivers
those findings through the same owner-alert rail `served-artifact-freshness.yml`
already uses (`tools/deliver_ops_alert.mjs`, the `ADMIN_KEY` secret). Before
this job, the first thing anyone saw about an aging artifact was a failed
Pages deploy once it reached its hard maximum.

An open dated refresh pull request is a separate early signal. The
`unmerged-refresh-pull-request` job names one that is still open after 24
hours, which is before the same 36-hour production freshness gate.

## Repairing an installed warehouse runner

An installed copy of `run-warehouse-refresh.sh` that predates the current
`published_paths` registry can stage only `site` and `worker` and then refuse
to run when generated docs or receipts are dirty. Repair that drift through the
repository entrypoint rather than inventing a second scheduler or reading
credential files:

1. Preserve the dirty generated paths that the installed copy left behind. Do
   not reset or stash them. Typical leftovers are evidence documents under
   `docs/`, vendor-footprint coverage receipts, and warehouse proof receipts.
2. Reconcile those paths with the current default-branch tip on a bounded
   recovery branch and open an ordinary pull request when they still differ
   after a fast-forward. Keep the three dirty paths and their content hashes in
   the recovery note so the next operator can verify nothing was discarded.
3. Re-copy `run-warehouse-refresh.sh` and `preflight.sh` together from this
   repository into the installed location, then execute the configured checkout
   through the existing secret-loading wrapper:
   `CITYSCROLL_REPO=… CITYSCROLL_WAREHOUSE_ROOT=… ./run-warehouse-refresh.sh --dry-run`
   followed by one bounded due cycle under the ordinary supervisor lease.
4. Staging must read `published_paths` from
   `ops/first-class-refresh/committed-read-models.json` via
   `rebuild-committed-read-models.mjs --published-paths`. Credential file
   contents stay unread and never appear in receipts, dry-run output, or pull
   request text.

The procurement evidence projection is one of the rebuild steps that registry
covers (`procurement-evidence`). It runs after the derived JSON boundary and
before source-health observations, so a repaired runner that uses the current
script publishes evidence pages whenever their source families refresh.

## Verifying a proposed generation

The hosted Git refresh consumes pinned releases. It checks the input digests
before acquisition, before rebuild and after verification. Pinned outputs stay
at those release bytes for the whole rebuild: the derived-JSON step holds the
families that emit them, and a Git-tracked file that is an input of a pinned
output is held at the bytes the run started with. The acquisition step holds
those inputs for its whole run as well, because its due builders can rewrite
one before the rebuild starts (the entity-intelligence builder restamps the
PASSPort graph the pinned agency entity publication reads), and both receipts
name what they put back. A rebuild step's
`keeps_release_outputs` declaration does not apply on this path: the
checkpoint restores those release bytes too, so later builders and the gates
read the release that pull request checks hydrate. Verification then runs on
that restored tree, after the derivations pull request CI runs between
hydrating the releases and its unit families (`verification_preparation` in
`committed-read-models.json`, kept in step with `ci.yml` by
`test/first_class_refresh_committed_read_models.test.mjs`). The first of those
builds the shared procurement read model from the checkout's pinned inputs, as
the `ensure-procurement-read-model` action does, with the hydrated group's input
receipt set aside: a promoted group can seal the same spine, awards and MTA
digests while carrying a newer Checkbook vintage than the contracts and awards
pin. A rebuild step whose committed output depends on that exact model
declares `prepared_like_pull_request_ci` and runs on the same prepared tree
(the comparative signal evaluation fingerprints the whole model). Verification
then runs every check-mode gate of the static-standards family as `ci.yml`
states it, followed by the site-node and Worker test families. Those derived
bytes exist only for the checks; the release and group bytes are restored
before publication.
A producer shared
with a pinned dataset belongs to the warehouse, even when only its tracked
sibling is due. The acquisition receipt records retained generations as
partial. The Land catalog also binds its Git defaults by digest. Updating
those defaults requires a matching catalog release. A retained generation
keeps its old vintage and remains subject to its hard maximum age. After each
successful command, the publication checkpoint restores incidental writes
to the pinned inputs before dependent commands run. Failed commands still
roll back their whole publication footprint.

The warehouse producer retains its acquisition role. Its full rebuild must
supply a fresh verification receipt before either release publication or a
data pull request. The daily Git job separately checks the agency receipt
and capabilities after hydrating the pinned releases again. A mismatch
retains the previous agency output, records a failure and leaves independent
successful datasets eligible for publication.

## A held input needs an installed schedule

The hosted refresh withholds a Git input whenever a pinned release is built
from it. It acquires the input, puts the previous bytes back and reports it as
withheld, every day. That is correct only if an installed schedule delivers
the input with its release. Open contracts had none: the hosted run acquired
them daily and the evening warehouse publisher never selected them, so the
committed file stopped on 2026-12-16 against a 36-hour limit while every run
reported success.

The evening publisher (`ops/dagster/warehouse-data-pr.sh`) selects every such
input: open contracts and the resident money snapshot built from them, the
meetings and rules snapshots, staffing hires, and the community board rosters
and committees. It acquires each before the read-model rebuild, which rebuilds
every pinned release from them. An acquisition that does not complete puts its
own files back, so nothing is rebuilt and published from a refused input, and
the others still travel. The open contracts acquisition also rewrites three
files the hosted refresh delivers; the publisher puts those back and leaves
them with that rail. The meetings acquisition writes the rules snapshot beside
the meetings one, and both are staged together.

Two owner commands publish the rebuilt releases after the rebuild verifies.
`tools/release_held_inputs.mjs --propose` runs first and publishes the ones
that had no installed publisher: the board constellation, the board activity
lookup, district activity, the notice context, process conformance, the entity
intelligence lookup, its passport graph and the agency entity publication.
`HELD_RELEASE_DATASETS` in
`tools/lib/held_input_release.mjs` lists them, with the field each release's
recorded age is read from. A release that cannot be published keeps its prior
generation and leaves the other pin rows alone.

The last three move on a night that acquires nothing held. The rebuild's
entity intelligence step reads the rules, meetings and people snapshots, and
it rewrites the tracked `worker/src/data/passport_ei_graph.json` whenever the
procurement vintage moves. Agency pages, the search index and the agency
entity publication are rebuilt from those releases, and pull request checks
compare them. The hosted refresh withholds that graph for the same reason.
`REBUILT_INPUT_RELEASES` in the same module names these tracked files and the
releases each one owes.

The board activity lookup is the same kind of release with a quieter failure.
It is built from two tracked files, the board land positions and the board
decisions, and the rebuild rewrites the land positions whenever a board
position is observed. Pull request checks and the deploy rebuild the lookup
before they read it, so a pin left behind those files failed nothing: the pin
stayed on the 2026-12-13 bytes while the land positions moved three times, and
only a checkout restored from its pins showed the difference (5,024 board
actions pinned, 5,080 rebuilt, 30 of 59 boards with a different count). Both
files are in `REBUILT_INPUT_RELEASES`, so staging either owes the lookup at
the commit check.

A derived lookup is published only from pinned inputs. The agency
constellation is built from the entity intelligence lookup and its passport
graph, so after the held release step the publisher restores both from their
pins and rebuilds the constellation from those bytes. When the step published
them, those are the bytes the rebuild wrote and nothing changes. When it did
not, the prior bytes come back, so a lookup that was never published cannot
travel inside the constellation. The retained pin step then publishes the
releases it already owned (the people and organizations model, the shared
meeting model and the agency constellation) and refuses to upload a derived
lookup whose pinned inputs still drift.

`tools/release_held_inputs.mjs --check` guards the commit, whenever a held
input or one of those tracked files is staged. It refuses the whole refresh
unless every release built from a staged path is pinned at the bytes in the
tree, because a pull request that carried a newer input than its pins would
fail its own checks and deliver nothing. It runs twice. Straight after the
held release step, `--check --held-releases` reads that step's releases while
the tree still holds what the rebuild wrote: once the entity intelligence
inputs are restored from their pins, the tree agrees with those pins whether
or not the release was published. Before the commit it reads every release,
the retained pin step's too. `HELD_INPUT_RELEASES` in the same module names
the releases each held input owes.

An upload from these steps replaces the release the channel has active, not the
release its pin names. A pin records what the repository last proposed. The
scheduler's catalog publication uploads some of the same releases and writes no
pin, and a night whose pull request does not merge leaves its upload active
with the old pin on `main`; either way the pinned release stops being the
active one. A step that told the publisher to expect the pinned release was
then refused on every later night, and with the commit check above that
stopped the whole refresh. `tools/lib/active_release_baseline.mjs` wraps the
publisher call of the retained pin, held release and land generation commands:
before the first upload it runs `tools/read_active_releases.mjs` once against
the channel document, and each upload goes out expecting that release. The
publisher still refuses an upload when the channel changes after the read.
When the channel cannot be read, an upload expects the pinned release as
before.

`test/held_input_release.test.mjs` lists the withheld inputs that have no
installed schedule. The list is empty and may only stay that way: an input
added to the hold, or a schedule that stops acquiring one, has to name its
installed owner first. A new held input needs a row in `HELD_INPUT_RELEASES`, a
selection in the publisher, and, when the retained pin step does not publish
one of its releases, a row in `HELD_RELEASE_DATASETS`. That module must then be
listed in the release's `owner_files` in `r2-data-plane-datasets.json`.

The same test lists every pinned release built from a tracked file and names
the installed step that publishes it: the retained pin step, the held release
step or the land generation step, each counted only when a schedule runs it
with `--propose` for all its releases. `classifyRebuiltReleases` in
`tools/lib/held_input_release.mjs` does the comparison. Sixteen releases are
built from a tracked file and fifteen have a publisher. The known gap is
`legislative-matter-lookup`: the only command that advances its pin,
`tools/refresh_gated_output_pins.mjs`, is run by
`ops/first-class-refresh/run-warehouse-refresh.sh`, which nothing installs.
That list may only shrink too. A newly pinned release whose builder reads a
tracked file fails the test until a step lists it.

Each of those steps is the only publisher of its releases. A step publishes
a release and advances its pin row in one pull request; no other job writes a
pin. The scheduler's catalog pass used to publish the same releases from its
own tree, which holds the generation `main` pins. Until the evening pull
request merged it put the earlier generation back over the one the step had
just published, and after the merge it published the new one again under an id
no pin names. So the publisher's registry pass (`--registry`, which the
catalog pass runs) leaves out every release in `PIN_PUBLISHING_STEPS` and
names each in its receipt as `skipped: pin_owned` with its owner. A step
publishes by name (`--dataset`), which the rule does not touch, and a release
moves only when its step publishes it. `--include-pin-owned-datasets` restores
the old registry pass for filling a store that has never held these releases;
no installed job passes it.

Replay two evenings with the catalog pass between them, with the registry pass
as it was and as it is, offline against a local object store:

```sh
node test/helpers/pin_owner_publication_replay.mjs
```

It takes under a minute and compares its result with
`test/fixtures/pin-owner-publication/replay-receipt.json`. The receipt also
lists each owned release's pin id beside the release the channel had active on
2026-12-26.

Replay the rebuild alone, the delivery of every held input and the movement of
a tracked file the rebuild writes offline, from the pinned releases, one
recorded acquisition of each input, one recorded generation of the board
land positions and the releases production had active on 2026-12-26, with
nothing uploaded:

```sh
node tools/hydrate_r2_inputs.mjs --disposable-tree
node tools/build_shared_procurement_read_model.mjs
node test/helpers/held_input_release_replay.mjs --disposable-tree
```

It takes about eleven minutes, compares its result with
`test/fixtures/held-input-release/replay-receipt.json`, and puts back every
tracked file and pinned release it rebuilt. For each rebuild it runs the pull
request checks twice: with the old pins, and with the pins the two owner
commands advanced, after putting every release they did not publish back to
the bytes its pin names. The second run must fail nothing. It also records
which inputs of a derived lookup are off their pins before the held release
step and after it; none may be after. Its stand-in publisher refuses an upload
as the real one does, so each rebuild is also replayed with the uploads
expecting the pinned releases: those are refused for the three releases the
channel no longer has at their pins, and the commit stays refused.

A test that expects a particular row of a refreshed snapshot holds back every
held input on this rail the day that row rolls off. Bind such an expectation
to the committed artifact instead, as `test/helpers/parks_rules_window.mjs`
and `test/helpers/parks_meetings_window.mjs` do.

A test like that can still be written, and a publisher can still change a
snapshot in a way a check refuses. When the publisher's checks fail on a night
that staged a held input, it puts every held input back, rebuilds and checks
once more, and delivers the rest of the night without them
([`ops/dagster/README.md`](../dagster/README.md)). Replay that night offline,
from the same pinned releases and recordings:

```sh
node test/helpers/held_input_put_back_replay.mjs --disposable-tree
```

It rebuilds from the committed inputs alone, then with every recording in
place, then with the held inputs put back, and runs the checks on the last
two. The third rebuild must leave the tracked files and pinned releases the
first one left, apart from the releases that carry the time they were built.
It times each command and takes most of an hour on a laptop;
`test/fixtures/held-input-release/put-back-replay-receipt.json` is its last
recorded result.

## Running a builder is not publishing it

Both halves of the refresh commit a fixed list of pathspecs rather than the
whole tree. Several rebuild steps write a committed evidence document rather
than a served artifact — the served-coverage census, the geography located-in
audit, the data-source graph, the gap taxonomy — and a document rebuilt outside
that list was regenerated and then dropped at commit time. The pull request then
published the refreshed input without the read model derived from it and failed
the very gate the rebuild was meant to satisfy.

`published_paths` in the same registry is that list, and both commit scripts
read it from there (`rebuild-committed-read-models.mjs --published-paths`)
instead of restating it. The rebuild also compares the working tree before and
after the sequence and exits non-zero, naming the files, when it wrote anything
the list does not cover — so a builder that starts writing somewhere new stops
the refresh loudly rather than opening a pull request that fails its own gate.

## Invariant: every run starts from the default branch's tip

The hosted and warehouse refreshes build from a freshly fetched default
branch. At publication, `tools/publish_refresh_data_commit.sh` replays the
generated commit onto the default branch as it exists then. When that branch
has moved, generated paths keep the regenerated bytes instead of a textual
merge, the replay stops after two attempts, and
`.artifacts/refresh-publish-receipt.json` records the outcome. The warehouse
runner's `--publish-only` repeats that publication without another rebuild.
An already-open pull request on the dated branch is updated in place, and
automatic merge is requested only after required checks pass on the new head.
If the base still conflicts after the bounded replay, the job leaves
predecessor pull requests open. The merge queue remains authoritative if the
base moves again after admission.

`tools/check_unmerged_refresh_pr.mjs` names an open
`data/warehouse-refresh-*` or `data/first-class-refresh-*` pull request that
is still unmerged after 24 hours, before the 36-hour production freshness
gate. The `unmerged-refresh-pull-request` job in `reliability-watchdogs.yml`
delivers that line. A successful publish does not fail because an older
pull request is still open.

This guard covers the Git publication path. The [R2 cutover
runbook](../../docs/runbooks/r2-data-plane-cutover.md) covers retiring datasets
from that path once their consumers can read a verified release.

Before touching anything, the script (via `preflight.sh`) fetches `origin`
and resets the checkout to the current tip of the default branch, then opens
that day's `data/warehouse-refresh-YYYYMMDD` branch from there. This holds on
every run, scheduled or by hand, regardless of what branch the checkout was
left on by a previous run:

- A dirty tree on a `data/warehouse-refresh-*` branch is treated as this
  job's own leftovers from an interrupted run and is discarded — that
  branch's committed history, if any, already lives on `origin`.
- A dirty tree on any other branch (including the default branch itself) is
  an operator's in-progress work. The script refuses to run and exits
  non-zero rather than guess what to do with it.
- When the run finishes, successfully or not, the checkout is left back on
  the default branch. Before switching, it restores any uncommitted tracked
  side effects that were not included in the data-branch commit, so generated
  audits and latest receipts cannot dirty the default branch between runs. It
  never idles on a data branch between runs.
- A refusal on a dirty non-data branch dispatches the repository's reliability
  workflow, which sends the finding through the existing owner-alert rail and
  retains its delivery receipt. The checkout is still left untouched.

The only force-push the job ever makes is to its own dated data branch when
regenerating it; it never force-pushes anything else.

### Recovering a checkout the job refused to touch

If a scheduled run reports the refusal above, the owner alert identifies that
the operator checkout needs attention. On the machine that runs the job:

1. `cd` into the checkout named by `CITYSCROLL_REPO` and run `git status` to
   see what's pending.
2. Commit, stash, or discard those changes as appropriate, then rerun the
   job by hand (or wait for the next scheduled run).

### Testing the preflight logic

`test-preflight.sh` drives `preflight.sh` against a scratch git repository
(clean checkout, stale data branch, dirty default branch, and the
post-run state) and needs no warehouse catalog or network access:

```bash
ops/first-class-refresh/test-preflight.sh
```

## Refreshing the warehouse snapshot itself

The scheduled job first runs a bounded acquisition for warehouse-dependent
priority sources (`node tools/priority_source_warehouse_acquire.mjs --bounded`),
then rematerialises public artifacts. Before a full OCP serve write, the
builder compares the retained catalog with the publisher. When the publisher's
maximum start date, row count, or rows-updated day is ahead, it runs the
existing bulk ingest (`--bulk --ack-large`). That ingest stays headroom-gated
and does not pass `--force-headroom`. `--check` and `--fixture` do not
download. The 720-hour hard maximum is unchanged.

Rebuilding an unchanged old catalog is not freshness proof: acquisition input
vintage stays distinct from the later serve clock. `site/data/ocp_awards_warehouse_lookup.json`
takes its vintage from `source_snapshot.snapshot_date`, which is the ingest
date, so the artifact cannot become fresher than the catalog behind it. If the
catalog that would be written has an older snapshot day than the committed
full catalog, the builder keeps the committed file and does not restamp its
receipt. The same bulk command remains the operator path:

```bash
export CITYSCROLL_WAREHOUSE_ROOT=…
warehouse/.venv/bin/python warehouse/scripts/ingest.py \
  --dataset ocp-recent-contract-awards --bulk --ack-large
warehouse/.venv/bin/python warehouse/scripts/write_load_manifest.py \
  --headroom-line "$(python3 "$HEADROOM_BIN" 2>&1 | tail -1)"
```

A new ingest rewrites `warehouse/receipts/proof/ocp-recent-contract-awards_bulk_latest.json`
and `warehouse/manifests/wh02_load_manifest.json`, so the pinned checksums in
`warehouse/derived_json_build_manifest.json#source_snapshot` must be restamped
in the same change or the derived-JSON build boundary rejects the tree.

### Department of Education contract census

The warehouse stages and activates procurement according to the release switches.
The DOE census runs separately using the staging receipt and the sealed model
bytes. It reads the exact reviewed contract sets from the pinned published model,
even in a checkout without historical Browse shards. CI checks the frozen review
without reading a publisher.

The replay writes its decision to `.artifacts/first-class-doe-census-receipt.json`.
A failed replay exits nonzero and records pending review. When only the census
fails, the warehouse runner reports “DOE census acceptance step failed (exit 1).
Procurement data was staged, activated and published for release group
`<GROUP_ID>`. The non-zero exit reflects census review only.” With activation off
it says “staged, not activated”. A failed promotion is reported separately,
without claiming publication. Dagster makes the same distinction in its
non-blocking `doe_census_acceptance` check. The standalone replay can confirm
only staging from its receipt.

The Checkbook collector retains the first traversal by SHA-256 in
`warehouse/raw/checkbook-contracts/census`, or under `CITYSCROLL_DOE_CENSUS_EVIDENCE_DIR`
when set. The post-staging census replay repeats the traversal, checks coverage and
source keys, and retains the verified acquisition by its own digest. Keep this
warehouse evidence across checkout replacement. A new reviewed baseline must
pin the group and model release, the model manifest SHA-256 and the matching
`re_review.checkbook_acquisition_sha256` from the reviewed acquisition. The December
14 review predates retained page coverage. The census will report pending review
until a reviewed acquisition with complete coverage is available for the pinned
baseline.
