---
summary: >-
  CityScroll-owned materialized read models are the required delivery path for
  resident and required-CI reads; the exact departures that remain are registered
  with owners and expiries in `architecture/no-live-external-debt.json`, and
  scheduled source acquisition and durable
  snapshots provide graceful degradation and reproducibility. The site is served by three
  seams: the compiled application runtime loaded from `site/index.html`, a
  Cloudflare Pages edge handler (`site/_worker.js` re-exporting `site/pages_edge.mjs`)
  that server-renders a bounded set of canonical document routes, and a Cloudflare
  Worker backend. Together they make NYC's City Record searchable by interest: seven
  lenses (Money/People/Land/Property/Rules/Meetings plus an alert system) over
  scheduled materialized projections over Socrata open-data sources, with a Wave-5 forecasting layer that estimates
  contract renewals from Checkbook NYC durations,
  and labels separately sourced public-authority awards on agency profiles.
  The static shell remains deployable without the worker and the reader surface degrades
  rather than disappearing, but it is not complete without it: Near You, Following and
  preferences are Worker zone routes, and edge documents lose whichever Worker projection
  they hydrate from. Ordinary reads use
  CityScroll-owned projections; the worker adds scheduled Checkbook acquisition and projection reads,
  email alerts, feeds, plain-English search, forecasting, precomputed vendor
  identity headers, resilient public coverage stats, private aggregate first-party usage
  analytics, private bounded search-execution receipts, and a Wave-4 process-spine layer (`process_id` / `project_id` /
  `event_id`) for contract-lifecycle joins with confidence checks.
  A D1 mirror of
  recent notices (daily ingest; Socrata stays the source of truth) backs alert
  matching and server-side search. Daily KV materialized views join rules
  hearings with public meetings while keeping affected geography separate from
  venue, and add extracted property-site geography plus resolved map geometry to
  Property Disposition notices.
  Daily, versioned KV buckets let a complete
  vendor profile paint from one edge read; a spend-metered MCP endpoint serves
  AI assistants, alongside a public
  data.html page of scheduled dataset aggregates. Digest delivery fans out through
  a Cloudflare Queue (per-subscriber retries, DLQ; daily send caps unchanged).
  The source-vault custody seam is designed but not bound: its R2 declaration is
  commented out and its flag is off, so no source document is retained.
updated: 2026-11-09
sources:
  - README.md
  - site/index.html
  - /wincitywork/assets/application-runtime/chunks/main-2FB44EVX.mjs
  - docs/module-map.md
  - docs/evidence/index-module-split.json
  - site/external_awards.js
  - site/staffing.js
  - site/i18n.js
  - site/action_outcome_prompt.mjs
  - site/location_extract.mjs
  - site/property_location.mjs
  - site/rule_location.mjs
  - site/beta_flags.js
  - site/beta-flags.json
  - site/CNAME
  - site/robots.txt
  - site/sitemap.xml
  - site/_config.yml
  - tools/build_staffing_exams.mjs
  - site/data/source_contracts.json
  - docs/data-sources.md
  - tools/source_contracts.mjs
  - tools/desk_health_overview.mjs
  - tools/priority_source_health_closure.mjs
  - tools/generate_source_docs.mjs
  - tools/verify_source_contracts.mjs
  - architecture/resident-read-policy.json
  - architecture/no-live-external-debt.json
  - tools/no_live_external_reads.mjs
  - test/functional/29_snapshot_only_resident_reads.py
  - test/fixtures/source_contracts/source-shapes.json
  - tools/stamp_i18n_assets.py
  - .github/actions/build-site/action.yml
  - .github/workflows/deploy-cloudflare-pages.yml
  - .github/workflows/deploy-worker.yml
  - .github/workflows/ci.yml
  - .github/workflows/source-contracts-live.yml
  - tools/live_url_smoke.mjs
  - test/live_url_smoke.test.mjs
  - worker/wrangler.toml
  - worker/src/events.mjs
  - worker/src/search_activity.mjs
  - worker/src/lib/search_activity.mjs
  - capabilities/search_activity.mjs
  - site/search_recent_history.mjs
  - site/search_recent_history_view.mjs
  - test/functional/42_search_recent_history.py
  - worker/src/worker.mjs
  - worker/src/alerts.mjs
  - worker/src/ingest.mjs
  - worker/src/lib/notices.mjs
  - worker/migrations/0016_notice_fts.sql
  - worker/src/digest_shadow_hold.mjs
  - worker/src/checkbook.mjs
  - worker/src/lib/analytics.mjs
  - worker/src/inv.mjs
  - worker/src/mocs_plan.mjs
  - worker/src/property.mjs
  - worker/src/suggest.mjs
  - worker/src/lib/process_spine.mjs
  - worker/src/lib/forecast_score.mjs
  - worker/src/vendor_profile.mjs
  - docs/analytics-event-taxonomy.md
  - worker/src/lib/hearings.mjs
  - worker/src/lib/civic_scope.mjs
  - worker/src/lib/cafe_consent.mjs
  - docs/civic-scope-schema.md
  - test/contract/fixtures/dining_out_nyc.json
  - worker/src/mirror.mjs
  - worker/src/lib/cors.mjs
  - test/process-spine.test.mjs
  - test/fixtures/wave4/generated/process_spine.json
  - test/fixtures/wave4/generated/unresolved-joins.json
  - test/fixtures/wave4/generated/ocds-gap-table.json
sources_hash: 4c3dc932a1b8f390b9790f1161dacccd03145ee3b04fdf41b7592ed8d8aefae7
---

# CityScroll — architecture

## What & why

The NYC City Record publishes every agency contract, hearing, rule change, rezoning, and property disposition — by City Charter §1066 — but the raw record is hard to follow by interest. CityScroll re-stitches it into seven navigable lenses, adds cross-references to Checkbook NYC (contract payments and NYCHA contracts), official NYS Authorities Budget Office award filings, ZAP (rezoning detail), and BBL lookups, delivers standing watches as email digests, and estimates contract-renewal timing from historical Checkbook terms. Current first-party visitor state (opt-in email identity, the first-party `cs_visitor` cookie, and 30-day search-execution receipts), first-party aggregate collection, and the two search counts published on `/stats` are inventoried in [Collection and publication boundary](collection-and-publication-boundary.md). CityScroll-owned materialized read models are the required delivery path for resident and required-CI reads; scheduled public-source acquisition and durable snapshots provide graceful degradation and reproducibility. Where a surface has not finished that migration, the departure is registered exactly and with an expiry rather than described as complete — see [Current recorded exceptions](#current-recorded-exceptions).

### Resident-read invariant

Resident and required-CI reads use CityScroll-owned materializations and never fetch publisher data at request time.

The bare-record scorecard is one of those required gates. It reads committed and CI-hydrated materializations only. A lookup that exists only in object storage stays caller-supplied and is reported unavailable when it is not supplied. The committed scorecard page lists every public record family with each measure marked measured, unavailable, or not yet joined. A missing measure is not zero. `/data-health/` is a different page: it is rendered at the edge from the dates the connector tools return.

Resident and required-CI read paths cross a hard acquisition/serving boundary. A browser route, Pages request handler, public read endpoint, production build, or required pull-request/merge gate MUST read only CityScroll-owned materializations (`site/data`, D1, KV, R2, or a generated build artifact) and MUST NOT fetch a publisher or other external data API at request or gate time. Freshness is produced by scheduled, manual-admin, or host-side acquisition jobs. If acquisition fails, a reader serves the latest-known-good materialization with its vintage/staleness state, or returns a deterministic unavailable/not-found result; it never repairs a miss synchronously from upstream. An edge cache is an optimization over a materialized source, not the materialization itself. First-party endpoints are compliant only when their handlers obey this same rule.

The narrow exceptions are not civic-data reads: (1) navigation to an official source-attribution URL; (2) an explicitly invoked user transaction such as plain-English parsing, translation, subscription, or email delivery, provided the baseline civic record already came from a materialization and the transaction can fail without invalidating that record; and (3) scheduled source acquisition, manually authenticated refreshes, and scheduled production/source-contract monitors that are not required pull-request or merge gates. No exception permits request-time Socrata, NYC GeoSearch, MapPLUTO/ArcGIS, ZAP, NYC Rules, Legistar, Checkbook, or equivalent publisher-data retrieval for a resident read. Any temporary migration exception is exact, owner-approved, time-bounded, and recorded in the fitness-function debt manifest; wildcards and permanent exceptions are forbidden.

Community-board rosters and land-use positions stay on that schedule. The weekly roster pass discovers each board's members page from the Open Data board directory and publishes dated, board-scoped role and committee facts from the page itself. A page that is missing, uses a different layout, or fails TLS is recorded unavailable with that reason; the directory's chair and district manager are not copied in as members. The land-hearing pass, which already fetches each retained Zoning Application Portal project, also records that project's dispositions. A board position is published only when the disposition says it represents that board and a recommendation was recorded. A borough-president row is not a board position, and a disposition document that no longer carries the representing field is refused and counted as schema drift. Resident routes and required CI checks read the committed artifacts and do not call those publishers. The roster population check is `test/community_board_roster_population.test.mjs`; the disposition adapter check is `test/community_board_roster_adapters.test.mjs`.

The [weekly lobbying filing build](../tools/lib/lobbying_filings.mjs) retains all sixteen published fields. It adds typed targets and subjects to the registration and periodic columns separately so each classification can be traced to its source text. The organization index lists distinct resolved agency IDs, whether a Council member was named, and distinct subject keys by report year. The manifest measures agency resolution over mentions in both target fields of retained filings. Unresolved agency-shaped mentions count in that denominator and in the overall unresolved count. A run with no agency-shaped mentions reports a null share. The [filing classification checks](../test/lobbying_targets.test.mjs) exercise the published target and activity formats and the organization rollup.

The [lobbying vendor link build](../tools/build_lobbying_vendor_links.mjs) binds a separate link file to the same weekly artifact manifest. Each link retains both printed names and its versioned method. Exact vendor stems or ordered normalized names provide automatic evidence. The reviewed alias list admits individual spelling corrections and can refuse a pair even when an automatic key agrees. Near-spelling proposals go to a separate review file. The source contract records award coverage and the fixed-seed precision review. The owner approved publication below the 30% usefulness threshold for this relation, with links shown only where present and the 95% precision floor still in force. The [link checks](../test/lobbying_vendor_links.test.mjs) exercise the publication and refusal paths.

The [City Council expense funding build](../tools/build_council_expense_funding.mjs) retains every award row from the first worksheet of each fiscal year. Its manifest names the source workbooks, their hashes, fiscal totals and resolution gaps. The MOCS ID column first appears in the fiscal 2024 workbook. The manifest counts accounting footers separately from awards. The sponsor link requires a unique name or surname match among Council terms that overlap the fiscal year. Blank labels and non-person sponsors such as delegations stay as printed. Agency rollups use the shared agency identity when it resolves and the published label otherwise. Their ten largest programs are ordered by dollars, and the median uses awards with a recorded amount.

The [expense funding checks](../test/council_expense_funding.test.mjs) cover complete row retention, a failed refresh, and recipient tax ID lookup. The organization index can read a verified local funding artifact alongside its other retained sources. Each published tax ID points to the matching name entries and can return several organizations. Funding remains a separate source in the index from City contract awards. The [weekly refresh](../.github/workflows/council-expense-funding-refresh.yml) runs Tuesdays at 08:37 UTC and retains the verified build and a source-health observation as workflow artifacts.

A vendor page reads the published client-to-vendor links, the linked organization's lobbying filings, and the Council expense-funding shard for that vendor stem. A missing file or shard leaves that section off the page. Lobbying rows give the report year, reported compensation and firms, the agencies named in the filings, whether Council members were named, the subjects, and the first and last report year, with a link to the City Clerk filing. Council rows give the three newest fiscal years, with the fiscal year, the sponsor as printed, the amount, the managing agency and the program, plus a total for each of those years. Older fiscal years remain a count and a link to the Council workbook page. A link that is not the vendor stem is labeled with the lobbying client's printed name.

The [official profile lookup build](../tools/build_official_influence.mjs) reads the verified lobbying filing and Council expense-funding files offline. Its SQLite projection counts each periodic report once per official whose exact, unique name appears among its typed targets. Registration targets describe planned lobbying. The lookup records the report window across the retained files and computes each official's organization and report totals before ranking and keeping up to 200 organizations. Funding is a separate disclosure joined by the published sponsor ID and organization key. The sponsor summary lists fiscal years, and the award rows supply each organization's award counts and dollars. The profile links to a vendor through a published client link and keeps the City Clerk and Council source links beside the table. The [profile checks](../test/official_influence.test.mjs) cover the display limit, funding filter and totals. The [filing checks](../test/lobbying_filings.test.mjs) replay verified inputs offline.

#### Current recorded exceptions

The invariant above is the target and the direction of travel. It is not a description of a finished migration, and this document does not claim one. At revision `4e4cacf891099f88d308430a87beaf08c6fc6569`, twenty-one departures are open in [`architecture/no-live-external-debt.json`](../architecture/no-live-external-debt.json) — each with an exact path, line, call signature, origin, owner, migration record, and expiry — and [`architecture/resident-read-policy.json`](../architecture/resident-read-policy.json) lists the first-party routes that still carry one under `first_party_routes.temporary_debt`.

| Entry | Surface | Runtime owner | Origin | Expires |
|---|---|---|---|---|
| `no-live-20` | Notice documents | `site/notice-read.mjs:47` — `read()` fallback | `data.cityofnewyork.us` | 2026-09-14 |
| `no-live-21` | Notice documents | `site/notice-read.mjs:48` — `read()` primary call to `GET /notice` | first-party temporary debt | 2026-09-14 |
| `no-live-22` | Notice documents | `site/pages_edge.mjs:922` — `noticeRow()` degradation path | `data.cityofnewyork.us` | 2026-09-14 |
| `no-live-01` · `no-live-03` · `no-live-14` · `no-live-15` · `no-live-18` · `no-live-19` | Batch cross-reference, agency and vendor profiles, notice detail enrichment, notice translation | `/batch`, `/agencies`, `/priorcycle`, `/externalaward`, `/translate`, `/subsidy-lifecycle` callers | first-party temporary debt | 2026-09-14 |
| `no-live-02` · `no-live-04`–`no-live-12` · `no-live-16` · `no-live-17` | Shared browser data helper, agency and vendor profiles, address and place lookup | `/wincitywork/assets/application-runtime/chunks/chunk-core-F7PVLZ5J.mjs`, `/wincitywork/assets/application-runtime/chunks/chunk-entities-TY7CS4Q6.mjs`, `/wincitywork/assets/application-runtime/chunks/chunk-rules-3T7F3WI4.mjs` | `data.cityofnewyork.us` | 2026-09-14 |

`node tools/no_live_external_reads.mjs --check` re-derives that manifest against the tree, refuses an entry whose expiry exceeds the manifest expiry, refuses a manifest window longer than `temporary_debt_max_days`, and fails outright once the manifest expiry passes. An expiry is advanced only by the owner of the migration it belongs to; reading this document is not authority to move one. The claim-by-claim audit behind this section, with the before and after wording and the handler branch each claim rests on, is [`docs/evidence/serving-boundary-documentation/claim-to-source-matrix.md`](evidence/serving-boundary-documentation/claim-to-source-matrix.md).

##### The notice read, branch by branch

The notice path is the exception a reader is most likely to meet, so its real sequence is written out rather than implied. `GET /notice?id=<RequestID>` is served by [`worker/src/notice.mjs`](../worker/src/notice.mjs) `handleNotice()` over the `notice.get@1` contract in [`capabilities/notice_get.mjs`](../capabilities/notice_get.mjs):

1. **Edge-cache hit** — `caches.default.match()` on the canonical key returns the stored response unchanged. `prewarmNotices()` bypasses it with `skipCache: true`.
2. **Materialized D1 row, stale rows included** — `readMaterialized()` reads the `notices` row for the exact `request_id` and returns it even when it is old. `generated_at` is when the City Record was last read in full (`ingest_last_success_at`), not when that one row was written, and `stale` is `true` when that read is missing or older than `MATERIALIZED_MAX_AGE_MS` (two days); the response still carries `source: "materialized"`, that `generated_at`, and the `civic_time_events` history. Staleness is labelled, not withheld.
3. **City Record fallback** — reached only when there is no `DB` binding, no matching row, or the D1 read throws. `readUpstream()` issues one Socrata query against `dg92-zbpx` with `$limit=1`; a hit answers `source: "public-source-fallback"`, `generated_at: null`, and no `civic_time` block. This is the `no-live-21` departure.
4. **Explicit terminals** — no matching upstream row is `availability: "not_yet_public"` → HTTP 404 `{ok:false, reason:"not-found"}`; a throwing or non-2xx upstream read is `availability: "unavailable"` → HTTP 503 `{ok:false, reason:"unavailable"}`. Neither is cached as an empty notice, and `validateNoticeGetOutput()` refuses to let either carry a notice body.

The two callers diverge on those terminals. [`site/pages_edge.mjs`](../site/pages_edge.mjs) `noticeRow()` treats a Worker 404 as a genuine absence and `handleNotice()` renders a 404 document; any other non-OK status, or a rejected subrequest, falls through to the edge's own City Record read (`no-live-22`), and only when that also fails does the document render with HTTP 503. [`site/notice-read.mjs`](../site/notice-read.mjs) `read()` falls back to a direct browser Socrata query (`no-live-20`) whenever the Worker response carries no `row` or the request rejects. A Worker outage therefore degrades the notice document to a publisher-resolved record rather than blanking it; only a simultaneous publisher failure produces the unavailable document.

The generated `/api` capability metadata for this route is derived from `capabilities/notice_get.mjs` and already states the same freshness owner (`materialized notice mirror with public-source fallback`). It is not edited to agree with prose; prose is corrected to agree with it.

### Search runtime standards

Federated D1 search lanes in [`worker/src/search.mjs`](../worker/src/search.mjs) run their independent queries concurrently with `Promise.all`. Each lane keeps its own error boundary: an OCP or procurement read failure logs and returns an empty lane without failing City Record notices, and an alias-resolved query skips those lanes entirely. Slow table-wide metadata reads such as `SELECT MAX(ingested_at) AS as_of FROM notices` are cached briefly in-isolate (60 seconds, keyed by the D1 binding), so every search does not rescan the mirror. The keyword families' metadata is one statement per search, shared by its lenses and issued alongside their FTS5 queries rather than before them; if that shared read fails, each lens reads its own row, so lenses still fail separately. The Administrative Code has its own FTS5 table, read by [`worker/src/lib/legal_code_search.mjs`](../worker/src/lib/legal_code_search.mjs): the database picks the candidates and the exact rule in [`site/admin_code_search.mjs`](../site/admin_code_search.mjs) decides. If that table is unpublished the lens reports itself unavailable. The two procurement lookups are read through [`worker/src/lib/search_data_files.mjs`](../worker/src/lib/search_data_files.mjs), which reuses the isolate's parsed copy for 60 seconds and then confirms it by ETag, so an unchanged release is not downloaded or parsed again. It holds finished values only, never a pending read another request could wait on. D1 read-model keyword lookups use indexed equality or FTS5 `MATCH` rather than leading-wildcard `LIKE '%...%'` full-table scans: [`worker/src/lib/ocp_warehouse_lookup.mjs`](../worker/src/lib/ocp_warehouse_lookup.mjs) queries exact `request_id`/`pin` index matches plus `ocp_awards_warehouse_fts MATCH ?` ordered by `start_date DESC, request_id ASC`, keeping the legacy `LIKE` query only as a missing-table fallback for older databases. Migration [`0046_ocp_awards_warehouse_fts.sql`](../worker/migrations/0046_ocp_awards_warehouse_fts.sql) creates that FTS5 table and its content-sync triggers so the index stays populated on read-model sync and rebuild. Check with `node --test worker/test/upstream_search_performance.test.mjs worker/test/search_request_reuse.test.mjs worker/test/legal_code_search.test.mjs`.

## System map

```
Reader on cityscroll.org / www.cityscroll.org
  │
  ├─ `/` with no query · /near-you* · /following* · /prefs*
  │      └──►  cityscroll-worker on bounded zone routes (worker/wrangler.toml `routes`)
  │            The bare `cityscroll.org` pattern matches only `https://cityscroll.org/`
  │            with no query string. `/near-you*` ends in `*`, so it matches a query.
  │
  └─ every other path, including a root URL with a query string ──► Cloudflare Pages
       site/_routes.json includes `/`, so that query invokes the Pages function.
       site/_worker.js  →  site/pages_edge.mjs   (advanced-mode edge handler; default export `fetch`)
         · GET/HEAD only (405 otherwise); 503 without an ASSETS binding
         · A root query stays on the promoted homepage unless it carries a recognized
         · Near You parameter, which forwards to `/near-you/` with the query preserved.
         · On hosts without the Worker apex route, bare `/` serves the static shell.
         │
         ├─ bounded canonical document routes rendered at the edge:
         │    /notices/<id> · /meetings/<id> · /meeting.ics · /procurements/<id>
         │    /rules/rulemaking:<id> · /rules/agenda/<item> · /mandates/<id> · /matters/<n>
         │    /exams/<nnnn> · /committees/<n> · /administrative-code/<id> · /parcels/<bbl>
         │    /assertions/<id> · /browse[/<facet>] · /agencies|vendors|officials/<id>
         │    /following/packs/<pack> · /districts/council/<n>/digest
         │      ├──►  env.ASSETS         committed + built read models under site/data
         │      └──►  api.cityscroll.org D1/KV projections (e.g. GET /notice)
         │
         └─ anything else ──► env.ASSETS: static artifact (site/index.html plus
              about/api/data/stats/standards/changelog, and the generated
              /browse, /now, /agencies/*, guide and constellation documents)

Browser (site/index.html: inline CSS + static markup)
  /wincitywork/assets/application-runtime/chunks/main-2FB44EVX.mjs → compiled application runtime
        ├──►  site/data/* + page-specific materialized read models (resident reads)
        ├──►  api.cityscroll.org (D1/KV projections; snapshot-only public GET handlers)
        │
        │  secret / server-side routes only
        ▼
  api.cityscroll.org  (Cloudflare Worker "cityscroll-worker" — worker/ in this repo;
                      the retired product domain remains a custom-domain compatibility alias;
                      workers.dev and Version/Preview URLs are disabled so zone protections cannot be bypassed)
        ├──  /nl                plain-English → lens filters (Claude Haiku, NL_METER-capped)
        ├──  /search            ranked public notice search over the D1 FTS5 mirror
        ├──  /mcp               MCP for AI assistants; inventories generated at site/data/mcp_tool_catalog.json and site/data/api_capability_catalog.json
        ├──  /checkbook         typed materialized Checkbook projection reads
        ├──  /forecast          Checkbook contract-expiration estimate timeline
        ├──  /subscribe /unsubscribe            immediate watch signup + management links (rate-limited)
        ├──  /feedback          operator feedback form (rate-limited, fails closed without Resend + FEEDBACK KV)
        ├──  /feed.xml /feed.json /feed.ics     standing feeds from any saved search
        ├──  /batch             watchlist cross-reference
        ├──  /agencies          public raw-name → canonical-name crosswalk (JSON/CSV)
        ├──  /vendor-profile    versioned complete vendor-profile projection (KV; latest-known on stale)
        ├──  /hearings          daily rules/meetings view with affected area + venue
        ├──  /property-locations daily Property view with site evidence + resolved geometry
        ├──  /source-vault/*    eligible public documents (R2; manifest gated — the
        │                       R2 binding is commented out and the flag is off, so no
        │                       document is retained: see the release reference)
        ├──  /inv[/<id>]        investigation snapshots + entity forecast metadata
        ├──  /notice?id=<id>   one City Record notice: D1 row incl. stale, else one City Record
        │                     query, else explicit 404 not-found / 503 unavailable (no-live-21 debt)
        ├──  /priorcycle/<id>   prior-cycle + near-match sets (D1; legacy miss path is ratcheted debt)
        ├──  /translate/<id>    informal notice translation (on-demand, D1+edge cached, invariant-checked)
        ├──  /stats             public corpus and coverage aggregates, plus two
        │                       period-bounded counts of searches run and searches
        │                       returning records (closed allowlist; nothing else)
        ├──  /admin/stats /usage authenticated product activity (incl. receipt-backed Search activity on ?view=html) / keyed model-spend report
        ├──  /events            bounded aggregate usage events (no visitor identifiers)
        ├──  /search-activity   private bounded search-execution receipts (first-party cs_visitor cookie; 30-day KV retention)
        ├──  /search-history    a recognized account's own recent searches (existing email session; credentialed, no-store, Vary: Origin, Cookie)
        ├──  /r/<kind>/<id>     count-only digest click-through → 302
        └──  /admin/subs /admin/feedback /admin/search-activity   keyed operator views
             (/admin/search-activity is the JSON representation of the Product Activity Search activity section; filters are limited to retained receipt fields)

Inbound mail can never enroll a watch. Only a message for the configured probe
mailbox with an outstanding ID issued within 48 hours is parsed. The Worker
records a retired receipt for all other inbound mail.
Outbound worker email to users comes from `alerts@cityscroll.org` (set by `ALERTS_FROM`),
with subscriber Reply-To retaining the compatibility default declared by `ALERTS_REPLY_TO`,
independently of operator-notification routing. The recipient-separation contract is documented
in the [Worker guide](../worker/README.md). See also `worker/wrangler.toml` and
`docs/mail-leg-health.md`.

Cron (four daily UTC triggers — 08:00, 10:00, 12:00 and 13:00; the 12:00 trigger is the PASSPort import alone; responsibilities and the
  authoritative schedule list are in `docs/release/cloudflare-native-builds.md`).
  The five 08:00 and 12:00 acquisition sources each run in the Worker unless `DATA_PLANE_ACQUIRERS` hands that source to the data plane.
  The same `council-calendar` name also skips the 10:00 meeting-outcomes re-attempt and the 13:00 meeting-outcomes refresh. The rest of those digest windows still runs, and the hearings view keeps reading the shared snapshot.
  At 13:00 an independent delivery check sends two fixed examples through the
  shared transport when `ALERTS_LIVE` is `true` and `MAIL_PROBE_ADDRESS` is set
  to an owned address. D1 claims each kind once per UTC day. The check never
  accesses subscriber records or participates in the cost rehearsal.
  The 13:00 chain: (1) Socrata→D1 ingest refresh: new notices by start date, then
  changed ones by the publisher's update time (fail-soft), (2) prior-cycle
  pre-warm for the freshly-ingested Award notices (bounded, fail-soft), (3) rebuild
  the location-aware hearings view, (4) rebuild the location-aware Property view,
  (5) rebuild versioned vendor-profile KV buckets (identity, agency rollup, 15
  recent notices, and forecasts), then (6) digest
  fan-out — QUEUE_DIGESTS=true enqueues one job per subscription to
  Queue crol-digests (consumer sends with retries, poison → crol-digests-dlq);
  authenticated post-repair shadow rebuilds use separate Queue crol-digest-shadow-rebuild
  messages, one digest per invocation, with D1 run/item checkpoints and a final
  reliability receipt;
  send caps unchanged: MAX_PER_RUN=25 / MAX_SENDS_PER_DAY=50 via Resend
KV: SUBS · NL_METER · ALERT_STATE (incl. fc: renewal-estimate cache) · FEEDBACK
D1: crol-notices — mirror of recent City Record notices + ingest cursor
     + prior_cycle_matches (precomputed prior-cycle/near-match cache)
R2: DATA_PLANE — bucket cityscroll-data; a /data/* path is served from R2
  only when DATA_PLANE_ENABLED="true" and the production channel lists it;
  every other /data/* path stays on Pages
R2: SOURCE_VAULT — reserved, not bound (declaration commented out,
  SOURCE_VAULT_ENABLED="false"); no source document is retained
Analytics Engine: crol_usage_events_v1 — versioned aggregate page/click/search
  and optional post-action prompt events; enumerated dimensions only, with no
  matter ids, free text, cookies, or visitor identifiers
```

Bottom-up, the way it's built: public Socrata feeds and Checkbook are the ground truth, and scheduled acquisition jobs copy the supported corpus into CityScroll-owned projections. Browser modules under `site/app/` read committed artifacts or snapshot-only Worker endpoints; they never query publisher data APIs. The worker holds secrets (Claude, Resend), shared state (subscriptions, counters), scheduled acquisition and delivery jobs, and typed resident read models. The Wave-5 forecasting layer sits inside the worker because it needs both a retained projection and the cron.

## Data stores & schemas

- **KV `SUBS`** — confirmed subscriptions: `sub:<token>` → `{email, lens, filters, frequency}`, plus per-IP/per-address rate-limit counters for `/subscribe`, and `search-history:<subscriber_id>` → at most 25 canonical Search paths a recognized reader ran, under a bounded expiration. The subscriber id is derived server-side from the session email and never leaves the Worker; the browser receives only query, place, canonical URL, and time. Anonymous searches are never written here and a later recognition never adopts them. Prefix registry: `worker/src/lib/ops_contract.mjs`; contract: `capabilities/search_history.mjs`.
- **KV `NL_METER`** — daily spend metering for `/nl` (the denial-of-wallet ceiling on the only Claude-billed route).
- **KV `ALERT_STATE`** — digest/cron bookkeeping plus read models: `hearings:location:v1` → rules hearings and public meetings normalized into separate affected-area and venue fields (subject addresses may carry coordinates/BBL for place mapping), `property:location:v1` → Property Disposition notices with extracted site addresses/tax lots/BBLs and scheduled-acquisition geometry, `fc:<stem>` → estimated contract expirations from retained Checkbook contract terms, versioned `vp:v1:*` whole-profile buckets behind `/vendor-profile`, and `search:exec:` / `search:exec-dev:` private search-execution receipts (disjoint production/developer prefixes, 30-day TTL; the machine-readable prefix registry is `worker/src/lib/ops_contract.mjs`, the receipt contract `capabilities/search_activity.mjs`). Stale views remain readable with their vintage; a missing view returns a deterministic unavailable response and never starts source acquisition. The daily cleanup removes retired `plan:` keys so disabled MOCS rows cannot reappear.
- **KV `FEEDBACK`** — stored feedback rows (`fb:<ts>:<rand>`) + rate-limit counters.
- **Browser localStorage** — client-side only, never synchronized and never sent: the compiled application runtime's investigation workspace (pinned notices + notes), query cache, saved searches and plain/rigor toggle, plus the canonical Search document's bounded recent-search list (`crol_search_recent_v1`: at most ten deduplicated canonical `/search/` paths with their place context, execution time, and the opaque execution id the private intake accepted). It holds navigation metadata only — no result rows, coverage, or identity — is validated on every read, and a blocked, full, or malformed store degrades to no history without changing Search.
- **Public beta flag localStorage** — one registered, default-off experiment slug selected by `?beta=<slug>`; `?beta=0` clears it. The registry enforces a removal date and on/off tests. It is presentation state only, never access control.
- **Wave-4 process-spine contracts** — required process-spine fixtures and matching code live in `test/fixtures/wave4/generated/` and `worker/src/lib/process_spine.mjs`; PR and CI tests validate confidence gates and required fields via `test/process-spine.test.mjs`.
- **D1 read-model publication is owned by the data plane.** `publisher.owner` in `worker/d1-release-policy.json` is `data`, so D1 read-model publication runs in the data plane independently of `.github/workflows/deploy-worker.yml`. The Worker deploy workflow applies D1 schema migrations unconditionally and keeps Worker route KV publication intact. Check with `node --test test/d1_migrations_apply.test.mjs test/worker_deploy_safety.test.mjs`.
- **D1 `crol-notices`** — mirror of recent notices (`notices` table: parsed columns + honest-data fields `contract_amount_valid`, `due_year`, plus the raw source row for schema-drift recovery), `ingest_state` (start-date and update-time ingest cursors, and the last complete read), rebuildable external-content `notices_fts` (FTS5/BM25 over `notices.haystack`, shared by public `GET /search?q=` and MCP notice search, with structured filters before rank/limit and the prior `LIKE` query as a missing-index fallback), `prior_cycle_matches` (per-notice precomputed `{strict, near, eligibleCount}` prior-cycle match sets, pre-warmed by cron for freshly ingested Award notices), and `notice_translations` (informal per-`(request_id, lang)` translations generated only by an explicit translation transaction, edge-cached, and invariant-checked so amounts/dates/PINs/agencies/addresses survive verbatim or the translation is not shown). Refreshed by the daily cron (`worker/src/ingest.mjs`); Socrata remains the source of truth. Exact legacy miss/fallback paths are temporary ratcheted debt, not the serving contract. D1 export drops the virtual index and its triggers, exports ordinary tables, then replays migration `0016_notice_fts.sql` on live and restored databases. English notice text remains the official record.
- **R2 `DATA_PLANE`** — public content-addressed dataset releases in bucket `cityscroll-data`. `worker/src/lib/data_plane_origin.mjs` serves a `/data/*` path only when `DATA_PLANE_ENABLED` is `"true"` and the production channel manifest lists that path; otherwise the apex handler falls through to the Pages mirror. Setting the flag to `"false"` returns every `/data/*` path to Pages on the next request. The cutover record is `docs/runbooks/r2-data-plane-cutover.md`.
- **R2 `SOURCE_VAULT`** — the content-addressed custody design for approved public documents, where each object would carry provenance, eligibility, and its official source URL. It is **not an active store**: the `[[r2_buckets]]` declaration is commented out and `SOURCE_VAULT_ENABLED` is `"false"` in `worker/wrangler.toml`, so no source document is retained in that bucket and the presence of `worker/src/source_vault.mjs` is not evidence of custody. This seam is separate from `DATA_PLANE`. The configured-binding inventory is `docs/release/cloudflare-native-builds.md`; the decision is [`docs/adr/source-vault.md`](adr/source-vault.md).
- **Analytics Engine `crol_usage_events_v1`** — first-party aggregate page, lens, search, deep-link, export, alert, feed, investigation, and optional post-action prompt events. The prompt records shown/dismissed/completed counts separately from official receipt-backed outcomes and carries no matter id or free text. The versioned schema in `docs/analytics-event-taxonomy.md` permits only bounded enumerations; it stores no query text, email, IP address, cookie, fingerprint, or visitor identifier. Authenticated `/admin/stats` reads sampling-aware 7/30-day aggregates through Cloudflare's SQL API. Public `/stats` reads nothing from this dataset; the only product-use figures it publishes are two period-bounded counts projected from search-execution receipts through a closed allowlist (`worker/src/lib/public_search_usage.mjs`). The one inventory of what is collected and what is published is [Collection and publication boundary](collection-and-publication-boundary.md).
- **`site/data/`** — committed product data, including Staffing role chips and `staffing_exams.json`,
  a build-time view of current DCAS exam schedules, notices, and active-list totals. Wave 4
  transforms use deterministic test datasets under `test/fixtures/wave4/`; joined production
  records feed their product views. The Rules related-language pilot is a precomputed,
  partial-coverage projection over the versioned semantic corpus manifest and reviewed source
  passages; it adds no request-time embedding or vector index, keeps rule identity and hard
  Rules filters, and yields duplicate ownership to the lexical lane.

## Serving & deploy

- The public tree under `site/` is built and deployed to Cloudflare Pages through the provider-neutral build contract in `docs/release/cloudflare-native-builds.json`. The canonical public site is `cityscroll.org`; every page's canonical and Open Graph URL points there. The Pages release derives one cache stamp from `site/i18n.js` plus every shipping dictionary, writes it only into the deployment artifact, verifies the result, and then publishes it.
- Worker deployed via `wrangler deploy` from `worker/` to two custom domains: `api.cityscroll.org` and a compatibility alias on the retired product domain (already dual-homed; this is not a pending rename). Both hostnames are spelled out in the `routes` table of `worker/wrangler.toml` and in the system map above. That retired domain also carries a GitHub Pages CNAME to `jimdc.github.io`, which is not a Worker route. The account-subdomain alias and Version/Preview URLs are disabled so public requests stay on custom domains covered by zone security rules. Bounded zone routes serve the site root `/` (Near You shell as the default entry), `/near-you*`, `/following*`, and `/prefs*` on canonical `cityscroll.org`; API-host versions of the `/near-you` reader document permanently redirect to the canonical host. `.github/workflows/deploy-worker.yml` deploys the Worker automatically on every `main` push that matches its path filter, and keeps `workflow_dispatch` for a re-run without a new commit; a native Workers Builds connection is declared in the JSON contract but is unverified from this repository. The release triggers, the three cron schedules and the configured binding inventory are owned by [`docs/release/cloudflare-native-builds.md`](release/cloudflare-native-builds.md) rather than restated here. The 13:00 UTC advisory chain also refreshes the payroll title mart into `ALERT_STATE`. The versioned D1 shadow-hold lease gates only redlined `affected_digest_ids` from 12:45–14:00 UTC and fails open when no digest-specific scope exists. D1 schema is versioned in `worker/migrations/`, applied with `wrangler d1 migrations apply crol-notices --remote`.
- `cityscroll.org` / `www.cityscroll.org` are the canonical site hosts served by Cloudflare Pages, with bounded Worker routes layered where needed. The mirror retains `crol-list.org` as a compatibility origin; if it redirects back to CityScroll, the stamped `cityscroll.pages.dev` artifact is the full-site failover, while raw repository content is used only for `/docs/*` and `/README.md`.
- Direct visitors to `crol-list.org` / `www.crol-list.org` receive a 301 to the matching CityScroll path and query. The mirror's independent redirect-loop failover keeps the canonical site available if an origin fetch is redirected back at the Worker. Fragments remain client-side and are retained by conforming browsers.
- New feed, confirmation, redirect, and API URLs mint on CityScroll. Existing calendar UIDs and Atom entry identifiers retain their legacy namespaces so clients do not create duplicates. Outbound alerts use `alerts@cityscroll.org`; Reply-To keeps the still-routable legacy digest address declared in [Worker configuration](../worker/wrangler.toml). Public feedback notifies `feedback@cityscroll.org` (`FEEDBACK_TO`). Subscribe-by-email was retired on 2026-09-08; residual routing deliveries are recorded without parsing or enrollment.
- Secrets are stored outside the repository (Wrangler secret bindings). Bindings referenced by code include `ANTHROPIC_API_KEY`, `RESEND_API_KEY`, `TURNSTILE_SECRET`, `TOKEN_SECRET`, `USAGE_KEY`, `ANALYTICS_READ_TOKEN`, `ANALYTICS_DEV_KEY`, and `MCP_DEVELOPER_KEY`. The production analytics write gate `ANALYTICS_ENVIRONMENT=production` is a non-secret var in `wrangler.toml`; a missing or non-production value drops Analytics Engine writes. The developer key authenticates short-lived HMAC exclusions. Spend guards are vars in `wrangler.toml`: `MAX_PER_RUN=25`, `MAX_SENDS_PER_DAY=50` (under Resend's free 100/day). Browser signup on `/subscribe` and `/subscribe-pack` requires JavaScript to obtain a managed Turnstile proof; the Worker verifies that proof before rate-limit mutation, enrollment, or mail, and both routes fail closed (503) without `TOKEN_SECRET` + `RESEND_API_KEY` + `SUBS` + `TURNSTILE_SECRET`. `/feedback` remains rate-limited without Turnstile and fails closed without `RESEND_API_KEY` + `FEEDBACK`.
- GitHub Actions is path-filtered in `CI` using `dorny/paths-filter`; worker/docs/frontend jobs run only when their lanes changed.
  PR and merge tests include source-contract verification against committed fixtures:
  `tools/verify_source_contracts.mjs`, plus a blocking 20-sample p95 browser-performance
  contract against hermetic data fixtures.
  A separate daily workflow (`source-contracts-live.yml`) probes live sources and opens/updates an issue on drift.
  Actions also builds and deploys the stable site after merge, publishes explicitly labeled draft
  previews, promotes exact commits to beta only on manual dispatch, and deploys Worker changes
  when `worker/**` changes.
  After every site or worker deploy on `main`, `tools/live_url_smoke.mjs` probes the live public
  apex hosts (`cityscroll.org`, `crol-list.org`) plus a deep route for HTTP 200 with real page
  content (cache-busted; bounded retry for Pages/Fastly redirect-cache lag). A redirect loop,
  non-200, empty body, or error shell fails the deploy workflow with URL and status-chain
  diagnostics instead of reporting a green deploy. A published meeting that answers HTTP 500 on
  two attempts in a row ends the retry window early, and a spent request budget reports the
  failures observed before it ran out rather than the budget message alone.

### Changing the app's scripts

The public pages load the app's compiled scripts from
`/wincitywork/assets/application-runtime/chunks/`. A separate build publishes them. Each file name
carries a hash of its contents, so a name always means the same bytes. The pages name the entry
scripts directly, and `ops/application-runtime-release-pin.json` records all 35 scripts by name, size
and digest. The build also writes a `manifest.json` that lists its current files. Every newer build
rewrites it, so the pin does not cover it.

A change to the scripts goes live in this order:

1. The script build deploys. It adds the new files and keeps serving the earlier ones. The public
   pages still name the earlier files, so they keep working. Checks on open pull requests keep
   passing, because every pinned file is still served.
2. One pull request here moves the pin and every entry script name in the pages to the new files.
   Its checks read each new file from the live site, so it cannot merge before step 1 is done.
3. That pull request merges and the site deploys. New page loads use the new files. Pages already
   open, or held in a cache, still name the earlier files, so the script build must go on serving
   those for a while.

The pages work at every step only while the earlier files stay up. If a script build drops a file the
pin names, the app stops starting. `node tools/hydrate_application_runtime_release.mjs --check-served`
reads every pinned file from the live site and names each one that is missing or different. CI runs it
on every pull request and in the merge queue, even when it holds a cached copy of the files.

## Surface

- **Seven lenses:** Money (RFP→Award pipeline + forecast timeline), Staffing (plain-language civil-service guide + open/upcoming exam explorer + title decoder/payroll), Land (rezonings + map), Property (asset lifecycle), Rules, Meetings, Alerts (subscriptions + watchlist).
- **Location-aware hearings:** Meetings joins public-meeting notices with dated rules hearings, offers rolling week/month filters plus affected borough and neighborhood controls, and groups unlocated notices visibly instead of dropping them. Hearing cards render affected area and venue as independent facts; location-aware meeting watches replay the same distinction in digest matching.
- **Location-aware Property and Rules:** Property notices share the hearing extractor's geography primitives but use property-specific evidence scoping so agency/contact addresses cannot become site addresses. The lens offers borough, neighborhood, and coarse near-me filters; cards show addresses, tax lots, BBLs, and map links only when supported, with an explicit fallback for notices that state no location. Rules remain citywide by default, while explicitly borough/district-scoped rules and dated rule hearings display their supported affected-area chips.
- **Civic scope (topic vs place):** `worker/src/lib/civic_scope.mjs` models the distinction the separate Rules and Meetings pipelines cannot express alone—topic-scoped citywide rules versus place-scoped cafe consent hearings—using Dining Out NYC as the characterization case (`docs/civic-scope-schema.md`). Place pins carry coordinates/BBL/community and council districts when geocoded; each record links official action routes and an explicit outcome (or the absence of one).
- **Forecasting UI:** vertical timeline widget on vendor/agency profile panels for Checkbook-based contract-expiration estimates, labeled separately from active solicitations.
- **Vendor profiles:** in response to user feedback, identity, top-agency chips, 15 recent notices, and forecasts now paint together from one daily precomputed KV projection. Full-text mentions stay behind an explicit disclosure because joining every vendor stem against the recent text corpus is disproportionate; missing projections render unavailable and stale records retain their explicit vintage.
- **External awards:** 13 City Record agency aliases map to 12 distinct ABO authorities across local-authority, local-development-corporation, and state-authority filings (`8w5p-k45m`, `d84c-dk28`, `ehig-g5x3`). Profiles show up to eight recent awards with source and lag labels. NYCHA solicitation details use exact-PIN Checkbook `Contracts_NYCHA` candidates only when the contract date is later than the solicitation date; matches remain separate from City Record rows.
- **API:** `api.html` documents all worker routes and hosts the batch cross-reference tool; its capability operation contracts are generated from `capabilities/registry.mjs` into `site/data/api_capability_catalog.json` and checked in CI. Its publisher-backed legacy implementation is exact temporary debt until the public-API projection migration lands. `GET /agencies` publishes the City Record agency-name reconciliation as CORS-open JSON or CSV and is likewise registered migration debt until it reads the scheduled crosswalk. `/api` on the worker 302s to the documentation.
- **MCP:** `POST /mcp` — the generated inventory at `site/data/mcp_tool_catalog.json` is authoritative. Optional bearer token; per-IP daily ceiling; read and mutation classes remain distinct. Named machine-client profiles (`capabilities/machine_client_profile.mjs`) add a scoped identity on top: a profile credential resolves to a stable profile id whose exact allowlist filters both `tools/list` and `tools/call`, and whose quota meters by profile id rather than connecting address, so a gateway collapsing many users onto one address no longer shares one bucket. Filtering discovery is part of the grant, not a convenience — a tool an integration can see is a tool it will eventually try — and an ungranted call is refused indistinguishably from an unknown tool so the withheld inventory stays private. Profiles name deployment-secret bindings, never values; each accepts a current and a previous binding so rotation and revocation change which credential authenticates without moving the profile id, its allowlist, or its meter key. Anonymous callers and the endpoint-wide bearer keep the full inventory and the per-address meter unchanged. The endpoint also publishes what it does NOT answer: the declared capability gaps in `capabilities/declared_gaps.mjs` are the single source for the generated client's unsupported-question recipe, the server `instructions` returned at `initialize`, and the read-only `list_capability_gaps` tool, so a caller reading only the tool listing can name a declared gap and its nearest capabilities instead of inferring one from a silence. The first profile grants registered public reads only: no watch preview, watch creation, mutation, administrative route, or raw source, database, key-value or object-store access.
- **Capability discovery contract:** `site/capability_discovery_contract.mjs` is the maintained projection for public capability entrances. A new or changed public capability must declare task, eligibility, placement, exact context, recovery, and evidence requirements there (or inherit them through an existing task binding). Every published page family from the performance-classification surface registry has a declared inherited Ask-with-AI entry, a standalone introduction link, or a specific justified omission; the generic introduction remains `/use-with-ai/`. The contract reuses affordance action roles and refuses private Desk tools, research text, and personal identifiers in analytics. Topology `--check` and `test/capability_discovery.test.mjs` reject unknown MCP bindings, dangling guide topics, absent render owners, and unsupported task mappings; negative mutations must fail behaviorally. Live assistant proof reuses `tools/verify_live_remote_mcp_canary.mjs` for unauthenticated initialize, tools/list, contract/land reads, and cited links, with network errors, Cloudflare denial, and HTTP 429 recorded as distinct classes. Hosted-client one-click compatibility is labeled separately in `docs/evidence/assistant-discovery-live-proof/` and is never inferred from protocol fixtures alone.
- **Browse inspection continuity:** `docs/adr/browse-inspection-continuity.md` and `site/browse_inspection_contract.mjs` own the default resident collection contract: overview, useful in-place inspection, explicit navigation and actions, coherent restoration, identity, failure, and accessibility. Every audited browsing family and all eight shared compact-calendar hosts declare primary intent, domain adapter, canonical destination policy, detail host, restoration adapter, and journey ownership. Ordinary navigation remains a documented `directory_navigation` classification with a semantic reason and positive fixture. Legacy violations live in a fingerprinted baseline that can only shrink; `test/browse_inspection_contract.test.mjs` rejects undeclared surfaces and baseline growth. The resident-surface catalog projection is `test/standards/browse_inspection_catalog.json`. Private delivery sequencing stays outside these public documents.
- **Printed contract identifiers:** `capabilities/printed_identifiers.mjs` owns the exact identifier helpers shared by the keyword search producers and the Worker query path; `site/search_identifier_support.mjs` only re-exports it. A whole query in the printed PASSPort form `CT1-AAA-NNNNNNNNNNN` is rebuilt from its segments into the compact key the index already carries, before tokenization in `worker/src/search.mjs`. The response keeps the original text and reports the key once under `resolved_term.printed_identifier`. Partial numbers, wrong segment lengths, other prefixes and embedded numbers are not probed. A probed key is identity evidence only when an admitted indexed procurement carries it. The index bytes, shard and request budgets, and D1 statement count are unchanged. Contract and release evidence: `docs/printed-identifiers.md`; check: `test/printed-identifiers.test.mjs`.
- **Latin diacritic name recall:** `capabilities/name_recall.mjs` owns the Latin-only diacritic fold, secondary keyword-index keys, exact-then-folded document matching and object-reference union shared by the Worker query path and the award producer; `site/keyword_search_index_shards.mjs` re-exports the reusable helpers and holds no duplicate fold logic. Exact matches keep their evidence and priority; only a miss runs the folded query and folded document fields, and fallback evidence is re-anchored on the original published passage with the `latin_diacritic_fold_v1` receipt. Non-Latin scripts, stored labels, colliding names, canonical identities and facility links are never rewritten or merged. The fold runs on the already-loaded candidate batch, adding no D1 statement, shard read, fetch or round trip and leaving committed keyword-index bytes unchanged. Contract and release evidence: `docs/name-recall.md`; check: `test/name-recall.test.mjs`.
- **Facility search enrichment:** `capabilities/facility_search.mjs` owns the versioned additive projection (`cityscroll.facility_search.v1`, coverage defaults to `unknown`) of accepted dated exact facility-history edges into source-keyed rows. The parcel and land search producers delegate alias and provenance enrichment to it; only facility identity, address, BBL and planning-key aliases are appended to a native document's `search_text`, while `provenance.site_history.facility_refs` carries the accepted handoff. Operator and vendor names, candidate links, stale or mixed-vintage edges and orphan keys are rejected. A parcel or land document is never synthesized, and its object reference, route, title and coverage stay unchanged. `tools/build_keyword_search_index.mjs` reads `site/data/facility_history_lookup.json` (or `FACILITY_SEARCH_INPUT`) only when present; without that input the index output is unchanged. No query-time fetch, new shard, family or round trip is added. Contract and release evidence: `docs/architecture.md#facility-search-handoff`; check: `test/facility-search-handoff.test.mjs`.
- **Subscribe-by-email retired (2026-09-08):** the Worker's `email()` handler records residual deliveries without parsing, creating watches, or sending replies. The inbound canary and its admin action are retired; existing watches, Following, and outbound delivery are unchanged. See [Mail-leg health](mail-leg-health.md).
- **The Data:** `site/data.html` — scheduled dataset aggregates (sections, monthly volume, procurement mix, top agencies/vendors by cleaned dollars) from a committed build artifact with honesty rules applied.
- **Feeds:** `/feed.xml`, `/feed.json`, `/feed.ics` — any saved search as a standing feed.
- **CLI:** none; the worker is deployed via `wrangler deploy`.

<a id="issue-portability"></a>
### Issue portability

One tracked-issue history and one source-qualified board document classifier
serve every monitored issue and Community Board. The shared operation is
`capabilities/issue_portability.mjs`.

#### Contract

- **Explicit inputs.** `buildTrackedIssue` takes the issue (slug, title,
  summary), the board (`board_id`, route), exact anchors, alias sets, events,
  watches, source links, location evidence, coverage statements and
  presentation. A missing issue slug, invalid board id, or empty alias set
  throws. `normalizeBoardDocumentIssueConfig` returns `configured: false` with
  named reasons when `issue_id` or `board_id` is absent, and the classifier then
  admits nothing. No input falls back to the Emmons issue or Community Board 15.
- **Board membership before text.** A document is considered only when its own
  `board_id` equals the configured board. A passage naming another issue's
  alias, or this issue's alias on another board, is not admitted.
- **Authority from the source kind.** `formal_vote`, `resolution` and
  `official_board_statement` give `formal_board_action`. `testimony` gives
  public testimony, `chair_statement` gives an individual chair action, and
  any other matched document is a mention. Words in a passage never upgrade
  it. A `board_document_hit` event that claims a formal board action must carry
  a formal `source_kind`, or the builder throws.
- **One alias source.** An issue's alias sets drive both its registry aliases
  and its classifier config (`trackedIssueBoardDocumentConfig`).
- **No cross-issue state.** Board document events must point at the issue's own
  board route, `community-board:` watch filters must name the issue's board,
  watch child ids are namespaced by issue, and `trackedIssueCollisions`
  reports a duplicate issue, child id, alias term or foreign board event among
  concurrently configured issues.
- **Board copy comes from configuration.** Slice headings and empty-state copy
  use the configured `board_label` or the board's own name. The tracked-issue
  page renderer (`renderTrackedIssuePageHTML` in `site/tracked_issue_location.mjs`)
  takes every issue-specific word from the built issue.

#### Compatibility adapters

`site/board_document_issue_slice.mjs` re-exports the classifier and keeps
`EMMONS_BOARD_DOCUMENT_ISSUE_CONFIG`. `site/emmons_shelter_monitor_pack.mjs`
supplies the Emmons inputs to `buildTrackedIssue` and keeps its export names,
error wording and enumerable output shape. The builder's additional fields
(`board`, `alias_sets`, `presentation`) are non-enumerable on the Emmons pack,
so serialized readers see the same JSON as before. The capability imports
nothing from `site/`.

#### Release evidence

Input revision for the baseline: `4fa35f0b6cb5a98f48e5e8ec1a54cb20b4b81924`.
All rows below are fixtures under
`test/fixtures/issue-portability/`, not
live observations.

| Check | Result |
|---|---|
| Old failure (`legacy-failure.json`) | Before: an unconfigured CB1 daycare config normalized to `emmons-shelter` / `brooklyn-cb-15` and rendered "What CB15 material says". After: `configured: false`, zero hits, no Emmons or CB15 copy. |
| Emmons compatibility (`emmons-baseline.json`) | Slice JSON, slice HTML, monitor pack JSON and monitor pack HTML SHA-256 match the pre-change output; the page hash equals the committed resident capture manifest. |
| Emmons replay | 4 CB15 rows: 3 hits (mention, chair action, public testimony), 1 unrelated row excluded. |
| CB1 daycare replay | 6 rows: 3 hits (mention, public testimony, formal board action from a resolution). Excluded: 1 CB1 row naming only Emmons hotel aliases, 1 CB15 row naming the daycare alias, 1 row without an https source. The testimony saying "the board approved" stays public testimony. |
| Empty third issue (Queens CB3) | 0 documents and 0 events; heading and empty state name Community Board 3. |
| Concurrent configurations | Emmons, CB1 and Queens CB3 together: no collisions; 6 watch children, all distinct. |
| Search budget | The classifier is one in-memory pass over rows already loaded for the board: no fetch, no added shard or round trip. |
| p95, identical query | 2,000 runs over the 10 combined fixture rows: 0.041 ms before, 0.043 ms after. The test holds both entry points under 5 ms p95 and fails if `fetch` is called. |

Check: `node --test test/issue-portability.test.mjs`.

<a id="facility-history"></a>
### Facility history

One operation links site, parcel and operator records to a physical facility
without merging them: `capabilities/facility_history.mjs`, schema
`cityscroll.facility_history.v1`.

#### Contract

- **Typed edges.** Every edge names its ID namespace (`doe_site_id`,
  `curated_site_anchor`, `cpc_key`, `address`, `bbl`, `procurement_id`,
  `operator`), source identifier, effective interval, role, source URL, page,
  observed date and relationship evidence (method and matched keys). A record
  with a missing or non-https source URL, a bad date, an invalid interval or no
  `page` field is reported as `invalid_record`.
- **Facilities come from site records.** A `site` record carrying exactly one
  facility identifier seeds a facility and its dated address, parcel and
  operator edges. Several site records with the same identifier give one
  facility whose address can change over time.
- **Exact joins only.** A record joins a facility by an exact facility
  identifier (`exact_source_identifier`), or by an exact address and parcel
  that were both in effect for one facility on the record's dates
  (`exact_address_and_parcel`). A parcel alone (`parcel_only`), an address
  without a parcel, a name, or an address after it changed does not join.
- **Amounts stay where the source put them.** An operator-scoped service amount
  or payment is never transferred to a building. It is listed on the operator
  history (`operator_scoped_record_ids`). A name-only amount joins nothing. An
  amount row joins a facility only when it carries that facility's exact
  identifier.
- **Several facilities per parcel, conflicts unjoined.** Parcel histories list
  every facility on the parcel. A record that matches two facilities is
  `ambiguous_multiple_facilities`. A facility key that contradicts the
  facility's dated address or parcel is `conflicting_evidence`. Both stay
  unjoined and name their candidates.
- **Retrieval and native links.** `acceptedFacilityLinks` admits only accepted
  links whose method is exact. The procurement search producer adds those
  facility identifiers to the document's exact identifiers and to
  `provenance.site_history.facility_refs`. A candidate or name-only link is
  ignored. With no accepted link, the document is unchanged.

#### Compatibility adapter

`siteHistoryForParcelIds` moved into the capability. `site/search_identifier_support.mjs`
re-exports the same function, so the procurement, land and Council matter
producers return the same parcel history through either path. The capability
imports nothing from `site/`. The Emmons monitor pack keeps its anchors; the
independent shelter fixture replays the same facility through the new
operation.

#### Release evidence

Input revision: `c18e0d9c480d20013fb66318e3acc69f1f54a2a1`. All rows below are
fixtures under `test/fixtures/facility-history/`, not live observations. The
childcare and ambiguous fixtures are synthetic. The shelter fixture restates the
reviewed 3218 Emmons anchors and adds synthetic rows.

| Check | Result |
|---|---|
| Old failure (`legacy-failure.json`) | Before: one provider's two parcels produced one site history pointing at the first parcel, and the shelter builder threw `Emmons anchor mismatch: address` for a second facility. After: two separate facility histories, one per parcel. |
| Childcare replay | 11 records: 2 facilities (`K901`, `K902`), 16 accepted edges, 4 unjoined. The CPC key `N270101PXK` joins `K902` only, by exact address and parcel. Unjoined: 1 operator-wide payment, 1 name-only service amount, 1 contract at an address no longer in effect, 1 contract whose `K901` key contradicts its parcel. |
| Shelter replay | 5 records: 1 facility, 5 accepted edges, 3 unjoined. Both 3206 Emmons Avenue rows stay unjoined (no parcel; parcel with a different address). The operator payment stays on the operator history. |
| Ambiguous parcel | 4 records: 2 facilities on one parcel, 6 accepted edges. The lease is `ambiguous_multiple_facilities`; a parcel-only contract is `parcel_only`. |
| Empty input | 0 facilities, 0 edges, 0 unjoined. |
| Old readers | A procurement with no facility links gives the same document as before; `site_history` keeps its three fields. |
| Search budget | Facility links ride on the procurement object already in the shard. No fetch, no added shard, no added round trip. |
| p95, identical query | 2,500 runs of produce plus match for `K902` on the fixture procurement: 0.102 ms before, 0.118 ms after without links, 0.126 ms after with one accepted link. The test fails if `fetch` is called and holds each p95 under 10 ms. |

Check: `node --test test/facility-history.test.mjs`.

<a id="facility-search-handoff"></a>
### Facility search handoff

Accepted facility histories enrich ordinary property and planning search
without renaming their native records. The shared operation is
`capabilities/facility_search.mjs`.

#### Contract

- **Versioned additive projection.** `buildFacilitySearchProjection` emits
  schema `cityscroll.facility_search.v1`, version `1`, receipt
  `facility_search_v1`, `coverage.state: "unknown"` and sorted source-keyed
  rows. Each row names its source key, namespace, accepted facility references,
  accepted links and query aliases. Inputs may be facility-history records
  (`cityscroll.facility_history.v1` input) or an already built facility-history
  result; malformed input is refused rather than silently indexed.
- **Only dated exact edges.** A row exists only for an accepted facility-history
  edge from an accepted site record whose method is `site_record`,
  `exact_source_identifier` or `exact_address_and_parcel` and whose record,
  HTTPS source URL, page, observed date and effective interval are valid.
  Candidate, name-only, stale or timestamp-mixed edges and edges from a
  mismatched facility reference are rejected and counted.
- **Aliases never establish identity.** Facility identity,
  identity-display variants, site addresses, BBLs and CPC planning keys can
  become query aliases; operator and vendor names, payment
  and service-amount roles and operator keys are excluded. A facility with a
  shared operator name therefore never attaches to another site.
- **Native references and coverage are preserved.** The parcel producer
  enriches only its existing `bbl:` document and the land producer only its
  existing `land_use_project:` document. Object reference, object type, domain,
  canonical href, title, summary, source family, source observation refs,
  document count and producer coverage stay unchanged. A facility without a
  native parcel or land row creates no synthetic document and no parcel.
- **One capability, compatibility preserved.** Both producers import
  `enrichFacilitySearchDocument` and their source-key collectors from
  `capabilities/facility_search.mjs`; neither carries a second enrichment or
  alias implementation. Without a facility projection, or with a missing or
  unsupported release, their output is byte-identical to the previous path and
  land keeps its three-field parcel site history.
- **Bounded index build.** `tools/build_keyword_search_index.mjs` reads the
  exact verified `site/data/facility_history_lookup.json` release bytes
  whenever that build input is present (explicit `--facility-release <path>`
  requires it, and a missing, corrupt, unknown-schema or zero-row input fails)
  and passes the projection to the existing parcel and land producers. There is
  no `FACILITY_SEARCH_INPUT` local override; Data owns acquisition and
  publication of the release bytes. No query-time fetch, extra shard, extra D1
  statement or extra round trip is introduced.
- **Verified public consumer.** `buildFacilitySearchConsumerBytes` hashes the
  exact producer response bytes to lowercase SHA-256, checks the
  `cityscroll.facility_history.v1` schema, full lowercase `build_commit`,
  verified non-fixture provenance and the content seal, rejects a cross-site
  BBL or contradiction, and refuses a zero-row projection. Its output carries
  `build_commit` (the supplying app revision passed at build time),
  `producer_build_commit`, `input_sha256`, the accepted source-keyed rows and
  `lookups` with `query`, `site_code` and the absolute cited-brief `href`.
  `tools/hydrate_facility_history_release.mjs` fetches the public producer at
  build time, keeps exact bytes and preserves the last verified copy on a
  failed read; `tools/build_facility_search_consumer.mjs` writes
  `site/data/facility_search.json` only from that verified input and keeps the
  last good artifact when asked. Search reads the resident consumer only to
  resolve an exact accepted lookup to its cited brief; unrelated and vendor
  results are unchanged, and KBME never receives the KBVC parcel or brief.

#### Release evidence

Input revision: `832e42871d0555a1cb6bf4c6b72ec95da19ef140`. All fixture rows
below live under `test/fixtures/facility-search-handoff/` and are not live
observations. The admitted sample restates public Department of Education, City
Planning Commission, City Record and Panel for Educational Policy values; the
native parcel and ZAP rows and boundary records are synthetic fixtures. The
live production probe is recorded separately and read only the public
`https://api.cityscroll.org/search` endpoint.

| Check | Result |
|---|---|
| Old failure (`legacy-failure.json`) | At the captured revision, parcel and land producers ignored facility edges over the native fixture corpus: `KBVC` and `384 South 4th Street` returned 0 docs, `C 160133 PQK` returned only the native land doc, and `3024510008` returned the two native docs. On live production at `2026-12-20T08:26:51Z`, `KBVC`, `384 South 4th Street`, `3024510008`, `C 160133 PQK` and `KBME` each returned 0 results. |
| Admitted sample replay (`admitted-sample.json`) | 6 records produce 2 facilities (`doe_site_id:KBVC`, `doe_site_id:KBME`), 11 accepted edges, 9 indexed edges, 2 ignored operator edges, 6 source-keyed rows, 0 rejected records and 0 unjoined records. The fixture replay at `2026-12-20T08:39:25Z` produced the two distinct native refs `bbl:3024510008` and `land_use_project:FIXTURE-160133`: all four queries returned both under the JS matcher, the Wasm matcher and the D1 FTS reader. New live refs are held because the pinned facility-history input is absent from this checkout; no production result is claimed. |
| Boundary controls (`rejected-cases.json`) | Orphan and stale input: 1 facility, 3 indexed edges, 3 rows, 3 rejected edges with unjoined reasons `no_exact_facility`, `name_only`, `operator_wide_amount`; no `bbl:3999999999` parcel is synthesized and existing `3017910019` property/land matches stay. Mixed-vintage prebuilt history: 1 valid facility, 4 rejected edges; candidate, name-only, timestamp-mixed and mismatched keys add no row or alias. `KBME`, its address, operator name, partial site codes and the rejected keys return 0 enriched matches. |
| Native and old-reader parity | Parcel documents stay 2 before and after; land documents stay 2 before and after. For unrelated property and land queries (`3017910019`, `123 Fulton Street`, `C 210239 ZMK`, `Unrelated waterfront rezoning`), base and enriched JS, Wasm and D1 readers return identical refs. With a missing or unsupported facility input, parcel and land outputs match the baseline exactly; land's `site_history` keeps `parcel_ids`, `href` and `relation`. |
| Search budget and p95 | The query path is unchanged and enrichment happens at index build. Each family query keeps 2 D1 statements for every admitted and baseline query; the test fails if `fetch` is called and asserts no added document or family. 200 identical `3024510008` query runs at `2026-12-20T08:39:25Z` measured p95 0.270 ms before and 0.302 ms after, within the test's 50 ms bound. |

| Verified release consumer (`test/facility-release-consumer.test.mjs`) | The reviewed Data candidate release bytes (candidate `build_commit`, not a live publication claim) hash to their exact lowercase SHA-256 and project accepted rows and lookups for `KBVC`, `3024510008`, `C 160133 PQK`, `384 South 4th Street` and `KBME`. KBME stays separate: no BBL, no KBVC CPC key and no KBVC brief. Missing bytes, non-JSON, unknown schema, a bad `build_commit`, a fixture or mislabeled release, a broken content seal, zero projected rows, a shared BBL and a subject/site BBL contradiction all fail closed; the builder and hydrator preserve the last good artifact on a failed rebuild. |
| Resident search consumer | `worker/src/search.mjs` reads the bounded `data/facility_search.json` resident asset once per isolate, adds only the matching cited-brief result and `cited_brief` link to the parcel/land cards, and leaves vendor and unrelated results unchanged. The `/search/` UI renders the cited-brief link. |

Check: `node --test test/facility-search-handoff.test.mjs test/facility-release-consumer.test.mjs`.

## Seams

- **Consumes:** Scheduled/manual acquisition consumes NYC Open Data Socrata SODA (City Record `dg92-zbpx`, payroll `k397-673e`, annual exam schedule `4ptz-hmtc`, active civil-service lists `vx8i-nprf`, ZAP `hgx4-8ukb`), current DCAS exam schedules and NOEs, NYS Open Data Socrata SODA (Authorities Budget Office local-authority awards `8w5p-k45m`, local-development-corporation awards `d84c-dk28`, state-authority awards `ehig-g5x3`), Checkbook NYC API (`Contracts`, `Contracts_NYCHA`), NYC GeoSearch / MapPLUTO, and DOB job filings. Resident use of those interfaces is forbidden except for exact, expiring entries in `architecture/no-live-external-debt.json`. Explicit transactions consume Anthropic Claude Haiku (`/nl`), Resend (email), and Cloudflare Turnstile; the platform also consumes Cloudflare D1 + KV + Queues + Analytics Engine + Cron Triggers (R2 is a declared but unbound seam; the configured inventory is `docs/release/cloudflare-native-builds.md`). MOCS Local Law 63 spreadsheets are documented but disabled until they have a stable machine contract.
- **Feeds:** subscriber inboxes (daily/weekly digests + forecast early warnings); public stats at `cityscroll.org/stats.html`; RSS/Atom/JSON Feed/iCal consumers.
- **Backstage (derived, never served):** `tools/data_source_graph.mjs` derives the maintainer data-source topology for the authenticated desk into gitignored `docs/data-source-graph.{json,html}`, versioned for its consumer by `data/data-source-graph-desk-contract.v1.json`. That artifact also carries the private repair-observation projection (`tools/repair_observations.mjs`): an allowlisted record of source and join conditions — source, scope, condition, owner, first and last observation, source and code revision, evidence locator, and a fingerprint digesting source, scope and condition alone — derived from committed receipts and materialized source states, never from rendered resident copy. Only the `repair` disposition is engineering work; expected absence and source-policy limitation are recorded so that a missing record never becomes a defect or a claim against a publisher. No field of that record may reach a public response; `site/source_health_public_projection.mjs` remains the strict public counterpart. That artifact's third view is the repair QUEUE (`tools/repair_queue.mjs`): the same observations at the grain of work rather than the grain of evidence, folded into one issue per source contract, condition and adapter, with the affected-scope count, recency, the evidence that first recorded the condition, the owner, any existing engineering record and any resolution receipt. The issue key digests that identity alone, so a reworded detail, a newer sighting, another affected scope or a fresh code revision folds into the issue that already exists. Only `repair-candidate` and `regressed` are engineering work. Nothing in the build can promote a finding past `candidate` or declare one resolved: the reviewed register at `data/repair-queue-register.v1.json` is the only input that records a verified deduplication, a linked record, or a resolution receipt, and it refuses any reference that is not a stable public URL. A failed read of the observation inputs renders as an explicit unavailable state with null counts, never as an empty queue. The default view is the operator exception overview (`tools/desk_health_overview.mjs`): monitoring and publication status plus a filterable table of source, declared product uses, interval, last success, served vintage, condition, and repair state. It reports three separate denominators — actionable-condition count, affected-source count, and insufficient-monitoring count — and never treats a missing input as zero exceptions or an all-clear. Product uses join only declared first-class artifacts and their primary routes; unknown dependency edges stay unverified rather than being inferred from labels. Cadence compliance is independent of a tolerated served age. Repair links reuse the existing queue identity, affected-scope count, owner, and resolution evidence. The additive connected-history coverage view (`tools/connected_history_coverage.mjs`) enumerates the frozen 59-board population through registered, acquired, extractable, admitted, and discoverable stages, deduplicates citywide subjects while retaining multiboard local scopes, and keeps unknown, partial, and measured-zero states distinct without opening repair work. Collecting-body topology remains a secondary view. Priority-source observation closure (`tools/priority_source_health_closure.mjs`) classifies every canonical source as observed, legitimately historical or manual, disabled or candidate, or still needing a producer, and keeps acquisition input vintage distinct from later materialization so a rebuild of an old snapshot cannot clear ingestion staleness.
- **Sister repo (archived):** `crol-worker` — pre-move history of the worker before it was open-sourced into this monorepo (2026-07-02).

## TL;DR

1 static site (`site/index.html` + the compiled application runtime + `site/data.html`) + 1 Cloudflare Worker, 7 lenses, public and operator API routes plus an inbound-email handler and queue consumer, 4 daily cron triggers (the 13:00 UTC chain is ingest → normalization/materialization → edge prewarm → queue fan-out), 4 KV namespaces + 1 D1 database (notices mirror + prior-cycle cache) + 2 Analytics Engine datasets + 2 queues, 6 secrets, 2 hard send caps; current visitor-state and collection paths are inventoried in [Collection and publication boundary](collection-and-publication-boundary.md). CityScroll-owned materialized read models serve ordinary views, while public-source access and durable snapshots provide graceful degradation and reproducibility.

1. A visitor's request to canonical `cityscroll.org` is matched first against Worker zone routes: the site root `/` and `/near-you*` serve the Near You local discovery shell from the Worker; `/following*` and `/prefs*` are the other bounded reader documents. Remaining paths enter the Pages edge handler (`site/_worker.js` → `site/pages_edge.mjs`). A bounded set of canonical document routes is rendered there from static assets plus Worker projections; every other path is passed to `env.ASSETS`, which serves static artifacts including `site/index.html` (inline CSS + markup) and the compiled application runtime from `/wincitywork/assets/application-runtime/chunks/main-2FB44EVX.mjs` for hash and Browse surfaces. The deployed tree is a build output: the Pages release runs the build contract in `docs/release/cloudflare-native-builds.json` and generates `/browse`, `/now`, per-agency and per-community-board documents, and the i18n cache stamp.
2. Picking a lens consumes page-specific materialized read models and snapshot-only Worker projections. Publisher APIs are confined to scheduled/manual acquisition and non-required source-contract monitors; request-dependent search executes over retained indexes.
3. Server-only features route to `api.cityscroll.org`: `/nl` (plain English → filters via Claude Haiku, metered by `NL_METER`), `/subscribe`→`/unsubscribe` (immediate enrollment with welcome/manage links; rate-limited and fail-closed without token/send secrets), feeds, `/batch`, `/agencies`, `/inv`, `/stats`, `/feedback` (rate-limited; notifies `feedback@cityscroll.org`), keyed `/admin/*` and `/usage`.
4. The forecasting layer (`/checkbook` + `/forecast`) parses historical Checkbook NYC contract terms into estimated expirations (`fc:<stem>` in `ALERT_STATE`) and renders them in the profile timeline. Official procurement-plan rows are disabled; the cleanup job removes stale `plan:` keys.
5. Subscriptions land immediately in KV `SUBS`; legacy aggregate integers accrue in stats counters, while bounded page and interaction events accrue in Analytics Engine without visitor identifiers, and each completed Universal Search leaves one bounded private receipt in KV (first-party `cs_visitor` id, 30-day TTL, read only via keyed `/admin/search-activity`). A Search run while the existing email session recognizes the reader also appends to that account's own bounded recent-search list, which only that account can read through credentialed `/search-history`. The only durable personal data is the subscription email.
6. Of the four configured cron triggers, the 12:00 UTC trigger imports PASSPort Public and returns before the shared refresh. The 13:00 UTC trigger first refreshes the D1 notices mirror from Socrata (cursored, fail-soft — a failed ingest never blocks alerts), pre-warms prior-cycle match sets for freshly-ingested Award notices, rebuilds the hearings, Property, and versioned whole-profile vendor projections in KV, then replays active subscriptions and forecast milestones, sending digests and early-warning emails via Resend — hard-capped at 25/run, 50/day. Each cache job is fail-soft; Money digests exclude data-entry-error amounts (≥ $10B) and label rolling year-2090 deadlines honestly.
7. Cloudflare Pages serves the built site and its edge handler from the `main` production branch, and the `deploy-worker` GitHub Actions workflow deploys Worker changes on a matching `main` push (`docs/release/cloudflare-native-builds.md`). The Worker mirror's Cloudflare Pages fallback covers the full site; its raw-repository fallback is intentionally limited to `/docs/*` and `/README.md` and may contain unsubstituted build tokens.

## Check yourself

**Q:** Where does the renewal-estimate data live, and what is its source?
**A:** In KV `ALERT_STATE` under `fc:<stem>`, calculated from historical Checkbook NYC contract terms. `/forecast` serves only those labeled estimates; MOCS plan rows remain disabled until a stable machine source passes the source-contract verifier.

**Q:** The Cloudflare Worker is down or never deployed — what still works for a visitor?
**A:** Static reader documents and their committed artifacts still work, including bounded lens search and the local workspace. Worker-backed snapshot reads and explicit transactions go unavailable; no browser path falls through to a publisher API.

**Q:** What stops a hostile script from running up the bill on the paid routes?
**A:** Layered ceilings that fail closed: `/nl` is metered per-day in KV `NL_METER`; email sends are hard-capped by `MAX_PER_RUN=25` / `MAX_SENDS_PER_DAY=50` (under Resend's free tier); immediate `/subscribe` and `/subscribe-pack` enrollment requires a server-verified managed Turnstile proof before rate-limit mutation, enrollment, or mail, in addition to per-IP/per-address limits, so browser signup requires JavaScript. `/feedback` remains rate-limited without Turnstile, and each route returns 503 when its required bindings are missing. Subscribe-by-email is retired; residual inbound deliveries are recorded without enrollment or replies.
