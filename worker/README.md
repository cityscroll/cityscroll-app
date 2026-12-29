# cityscroll-worker

The server boundary for **[CityScroll](https://cityscroll.org)** — a single **Cloudflare Worker**
at `https://api.cityscroll.org` (custom domain; the `workers.dev` alias and Version/Preview URLs are disabled).
Everything that needs a held secret, a CORS shim, a schedule, D1/KV state, or a
server-rendered document lives here or in the Pages edge handler described below.

Cloudflare Pages remains the origin for the canonical `cityscroll.org` / `www.cityscroll.org`
site hostnames. Bounded Worker zone routes serve the dynamic `/near-you*`, `/following*`,
and `/prefs*` documents on `cityscroll.org`, plus `/data/*` and each enrolled
`/agencies/<slug>/relationships-data.json` view. Those agency views are exact routes:
a wildcard in the middle of a path is not a valid Workers route, and `/agencies/*`
would take agency HTML off Pages. Every other site path reaches the Pages project
first. The Worker is already dual-homed on `api.cityscroll.org` and a compatibility
alias on the retired product domain (declared in `worker/wrangler.toml`). CORS
allowlists retain old browser origins for compatibility, including a GitHub
Pages CNAME to `jimdc.github.io` that is not a Worker route.

> Maintenance rule: this README is updated with every significant feature change — if a
> route, cron behavior, or defense changes, its description lands here in the same session.
> (It previously went stale enough to still describe the retired Netlify deployment, and later
> enough to still call the site one static `index.html` served straight from Pages; don't let
> that happen again.)

## How it all plugs together

A reader request crosses up to three seams that fail independently. The Pages project is not a
plain static-asset host: [`site/_worker.js`](../site/_worker.js) re-exports the default handler
in [`site/pages_edge.mjs`](../site/pages_edge.mjs), so every request to a canonical site hostname
enters that handler before any asset is served.

```
Reader on cityscroll.org
   │
   ├─ /near-you* · /following* · /prefs* · /data/*  ──►  cityscroll-worker
   │     and exact /agencies/<slug>/relationships-data.json routes
   │     (`routes` in worker/wrangler.toml)
   │
   └─ every other path  ──►  Cloudflare Pages project (site/)
        site/_worker.js → site/pages_edge.mjs  (default export `fetch`)
          · GET/HEAD only — any other method is 405; a missing ASSETS binding is 503
          │
          ├─ bounded canonical document routes rendered at the edge:
          │    /notices/<id> · /meetings/<id> · /meeting.ics · /procurements/<id>
          │    /rules/rulemaking:<id> · /rules/agenda/<item> · /mandates/<id> · /matters/<n>
          │    /exams/<nnnn> · /committees/<n> · /administrative-code/<id> · /parcels/<bbl>
          │    /assertions/<id> · /browse[/<facet>] · /agencies|vendors|officials/<id>
          │    /following/packs/<pack> · /districts/council/<n>/digest
          │      ├──►  env.ASSETS            committed and built read models under site/data
          │      └──►  api.cityscroll.org    D1/KV projections (for example GET /notice)
          │
          └─ anything else  ──►  env.ASSETS: the static artifact
               (site/index.html plus about/api/data/stats/standards/changelog, and the
                generated /browse, /now, /agencies/*, guide and constellation documents)

Browser modules (site/app/*.mjs, loaded by site/index.html)
   ├──►  committed site/data/* materializations
   └──►  window.CROL_API_ORIGIN, default https://api.cityscroll.org
```

### What stops working when the Worker is unavailable

The static artifact and every edge-rendered document that reads only `env.ASSETS` keep serving, so
the reader surface degrades instead of disappearing. It does **not** keep working fully:

- `/near-you*`, `/following*` and `/prefs*` are Worker zone routes with no Pages asset behind
  them, so a Worker outage takes those documents with it.
- Alerts, the standing feeds (`/feed.xml` · `/feed.json` · `/feed.ics`), subscribe / confirm /
  unsubscribe, `/feedback`, `/nl`, `/search`, `/mcp`, `/batch`, `/translate`, forecasting,
  `/vendor-profile`, `/stats` and every `/admin/*` route are Worker-only and answer nothing.
- Edge-rendered documents lose whichever Worker projection they hydrate from. The notice document
  is the one place that still has a publisher fallback behind it; the exact order is below.

### One notice read, end to end

`GET /notice?id=<RequestID>` is the read model behind both the edge notice document and the
browser notice tab. [`src/notice.mjs`](src/notice.mjs) `handleNotice()` →
`workerNoticeGet().execute()` resolves in this order:

1. **Edge cache.** A `caches.default.match()` hit on the canonical key is returned unchanged
   (skipped by `prewarmNotices`, which passes `skipCache: true`).
2. **Materialized D1 row.** `readMaterialized()` selects the `notices` row for the exact
   `request_id`. **A stale row is still served.** `stale` is `true` when `ingested_at` is missing
   or older than `MATERIALIZED_MAX_AGE_MS` (two days), and the response still carries
   `source: "materialized"`, that `generated_at`, and the `civic_time_events` history. A stale
   snapshot is deliberately preferred to an upstream round trip or a blank notice.
3. **City Record fallback.** Only when there is no `DB` binding, no matching row, or the D1 read
   throws does `readUpstream()` issue one Socrata query (`dg92-zbpx`, `$limit=1`,
   `cf.cacheTtl` 300). A hit answers `source: "public-source-fallback"` with `generated_at: null`
   and no `civic_time` block.
4. **Explicit terminals.** No matching upstream row → `availability: "not_yet_public"` → HTTP
   **404** `{ok:false, reason:"not-found"}`. A throwing or non-2xx upstream read →
   `availability: "unavailable"` → HTTP **503** `{ok:false, reason:"unavailable"}`. Neither is
   cached as an empty notice, and neither is reported as an available record.

The two callers treat those terminals differently:

- [`site/pages_edge.mjs`](../site/pages_edge.mjs) `noticeRow()` reads a Worker **404** as "no such
  notice" and `handleNotice()` renders a 404 document. Any other non-OK status, or a rejected
  subrequest, falls through to the edge's own City Record read; if that also fails, the document
  is rendered with HTTP **503** rather than an empty record.
- [`site/notice-read.mjs`](../site/notice-read.mjs) `read()` falls back to a direct browser
  Socrata query whenever the Worker response carries no `row` or the request rejects.

A Worker outage therefore does not blank a notice page — the Pages edge still resolves the record
from the publisher. Only a simultaneous publisher failure produces the 503 document.

### The retained publisher fallback is recorded debt, not the target

The target invariant is that resident reads never fetch publisher data at request time; the
canonical statement is
[`docs/architecture.md#resident-read-invariant`](../docs/architecture.md#resident-read-invariant).
The notice path above does not yet meet it. The gap is recorded exactly rather than described as
finished:

| Entry | Path | Call | Expires |
|---|---|---|---|
| `no-live-20` | `site/notice-read.mjs:47` | browser `soda(...)` fallback | 2026-09-14 |
| `no-live-21` | `site/notice-read.mjs:48` | `workerFetch("/notice?id=…")` | 2026-09-14 |
| `no-live-22` | `site/pages_edge.mjs:922` | edge City Record `fetch(...)` | 2026-09-14 |

All three sit under `migration_card: "read-core-01"` with the reason "Notice fallback resolution
still needs a complete retained notice index", in
[`architecture/no-live-external-debt.json`](../architecture/no-live-external-debt.json).
[`architecture/resident-read-policy.json`](../architecture/resident-read-policy.json) classifies
`/notice` under `first_party_routes.temporary_debt`, and
`node tools/no_live_external_reads.mjs --check` fails once the manifest expiry passes, so the
exception cannot quietly become permanent. This README neither extends that expiry nor claims the
migration is complete. The claim-by-claim audit behind this section — before and after wording,
immutable revisions, and the handler branch each claim rests on — is
[`docs/evidence/serving-boundary-documentation/claim-to-source-matrix.md`](../docs/evidence/serving-boundary-documentation/claim-to-source-matrix.md).

The frontend defaults to `https://api.cityscroll.org` through `window.CROL_API_ORIGIN`.

## Routes

Reader-facing HTML uses canonical `cityscroll.org` paths. Existing API-host links for
`/near-you`, `/following`, and `/prefs` permanently redirect to their canonical equivalents.

| Route | Method | Purpose | Gating / secret |
|---|---|---|---|
| `/nl` | POST | Claude Haiku decodes English → lens filters | `ANTHROPIC_API_KEY`; degrades to `{degraded:true}` |
| `/checkbook` | POST | CORS proxy to checkbooknyc.com/api | none |
| `/feed.xml` `/feed.json` `/feed.ics` | GET | **Any saved search as a standing feed** — Atom / JSON Feed 1.1 / subscribable calendar. Params: `lens=money\|land\|property\|rules\|meetings`, `q=`, `agency=`, `min=`. Same `compileSub()` queries the cron replays; entry links land on `cityscroll.org/#notice/<id>` permalinks; edge-cached 15 min; no paid key on the path. Standing-feed calendar UIDs retain the historical product namespace so existing subscribers do not receive duplicate events (see `docs/calendar-contract.md`) | none |
| `/subscribe` | POST | Single-opt-in signup with per-IP/per-address rate limits; stores the watch immediately and sends a substantive welcome with signed manage and one-click unsubscribe links. The Worker verifies a managed Turnstile proof before rate-limit mutation, enrollment, or mail, so browser signup requires JavaScript. Normally requires a previewed lens; the only topicless shape accepted is the disclosed homepage default (`no_topic:true` + `source:"contracts-intro"`), which stores or refreshes the one citywide weekly Contracts watch, answers with `created` plus a safe watch projection, and retains form-encoded parsing and HTML responses as protocol compatibility. Any other topicless request is refused `400 bad-intent` | fails closed 503 until `TOKEN_SECRET` + `RESEND_API_KEY` + `SUBS` + `TURNSTILE_SECRET` |
| `/subscribe-pack` | POST/OPTIONS | Creates a reviewed monitor pack of at most 20 validated children in one single-opt-in action. Browser signup requires JavaScript, and the Worker verifies a managed Turnstile proof before receipt creation, enrollment, or mail. An exact-payload progress receipt makes retries skip completed children; `OPTIONS` serves the origin-allowlisted CORS preflight without enrollment side effects | fails closed 503 until `TOKEN_SECRET` + `RESEND_API_KEY` + `SUBS` + `TURNSTILE_SECRET` |
| `/confirm` | GET | Compatibility path for signed links already in flight; existing immediate enrollments are an idempotent success | `TOKEN_SECRET` + `SUBS` |
| `/unsubscribe` | GET/POST | Removes one watch (`{k}`) or all watches for an email (`{all:1,e}`); POST = RFC 8058 one-click | `TOKEN_SECRET` + `SUBS` |
| `/prefs` | GET/POST | **Preference center** — magic-link list/edit/pause/delete watches for one email; changes take effect next daily cron (~9am ET) | `TOKEN_SECRET` + `SUBS` |
| `/feedback` | POST | Stores + emails operator feedback (rate-limited; rows keep IP+UA; notifies `FEEDBACK_TO`, default `feedback@cityscroll.org`) | fails closed 503 without `RESEND_API_KEY` + `FEEDBACK` |
| `/batch` | POST | Watchlist cross-reference: `{names:[…]}` (≤10) → per-name award/mention counts + vendor-profile links; 30/day/IP | none |
| `/agencies` | GET | Public City Record agency-name crosswalk: one row per distinct source string → site id, preferred name, and full variant group. JSON by default; `?format=csv` for CSV; CORS-open and edge-cached one day | none |
| `/property-locations` | GET | Daily Property Disposition projection with extracted site addresses, boroughs, tax lots, BBLs, and resolved map geometry; CORS-open and edge-cached 30 minutes | none |
| `/land-steps` | GET | The step each land use project has reached, for the project list, from `ALERT_STATE` `land:steps:v1` (08:00 UTC cron, derived from `zap-outcome:v1:{id}`). A missing or old record is worked out from the same stored projects. The 08:00 UTC cron also uses it to read once more each stored project that has left the City's list of open projects | none |
| `/land-upcoming-hearings` | GET | Land → Upcoming hearings snapshot from `ALERT_STATE` `land:upcoming-hearings:v1` (08:00 UTC cron, derived from `zap-outcome:v1:{id}` plus the SODA sell-facing id list). Cold, empty, or failed KV falls back to the committed `land_upcoming_hearings.json` floor | none |
| `/zap-projects-lookup` | GET | Sell-facing WH-05 ZAP project table from `ALERT_STATE` `land:zap-lookup:v1` (08:00 UTC cron, SODA `hgx4-8ukb`). Cold, empty, or failed KV falls back to the committed `zap_projects_warehouse_lookup.json` floor. Does not rewrite the keyword index | none |
| `/staffing-exams` | GET | Civil-service exams JSON from `ALERT_STATE` `staffing:exams:v1` (08:00 UTC cron, SODA schedule + exam-level list group-by + OASys GetActiveExams). Cold, empty, or failed KV falls back to committed `staffing_exams.json`. Exam HTML stays committed | none |
| `/meeting.ics?id=<request_id>` | GET | One meeting calendar event served from the daily `/hearings` materialization; includes the published New York venue, remote join URL, dial-in details, and timezone-aware event time when available | none |
| `/entity-dossier?id=` | GET | **Foundation surface (not yet live for demo subject ids):** read-only dossier when a published `canonical_entity` exists; otherwise **404** with `public_status: "not_yet_public"` (subject-registry on lifecycles remains live). Linked assertions, disagreement/missingness, link-confidence bands when resolved; HTML default / JSON via `Accept` or `?format=json`; edge-cached 5 minutes on 200 | none; `DB` |
| `/inv` · `/inv/<id>` | POST/GET | Share an investigation snapshot (clamped, ≤32KB, 90-day TTL, 10/day/IP; SUBS KV `inv:` prefix) | none |
| `/notice?id=<request_id>` | GET | **One public City Record notice.** Serves the materialized D1 `notices` row — including a stale one, labelled `stale:true` past two days — with its `generated_at` and `civic_time` history; only a missing binding, missing row, or failed D1 read reaches the single City Record SODA query (`source:"public-source-fallback"`). No upstream row is `404 not-found`; a failed upstream read is `503 unavailable`. Retained migration debt, not the target state: see [One notice read, end to end](#one-notice-read-end-to-end) | none; `DB` |
| `/priorcycle/<request_id>` | GET | **Precomputed prior-cycle + near-match sets** for an Award notice (Phase 1a — the server side of moving index.html's two live SODA panels off the client; Phase 1b swaps the client to this). Ranked by `src/lib/prior_cycle.mjs`, a hand-synced dual implementation of index.html's matchers (cross-check test fails on divergence); cached in D1 `prior_cycle_matches`, compute-on-miss, cron pre-warms fresh Award notices; validated id, edge-cached 5 min | none |
| `/translate/<request_id>?lang=` | GET | **Informal notice translation** — original English remains the official record on the client; this returns an optional unofficial title+description aid. Glossary-pinned Haiku call on first miss only; D1 `notice_translations` + edge cache thereafter (no per-pageview upstream). Amounts, dates, PINs, Request IDs, agency names, and addresses must appear verbatim or the response is `{ok:false}` and nothing is cached. Daily ceiling `TRANSLATE_MAX_CALLS_PER_DAY` (default 150) on NEW translations only; cache hits never spend the meter | `ANTHROPIC_API_KEY` for first compute; degrades to `{ok:false}` |
| `/stats` | GET | **Served-product coverage facts and a narrow search-usage summary** (`public-stats.v4`): the materialised coverage snapshot — per served record set, its record unit, counting rule, count and own evidence date — plus language coverage, plus `search_usage`: searches run and searches returning records, per named period, projected from a scheduled snapshot. Built from `site/data/served_coverage_snapshot.json` and one key read, so the route never fetches a publisher and never scans the receipt store; queries, results, readers, subscriptions, sends, and daily series are intentionally absent; edge-cached 15 min. | none |
| `/source-health` | GET | **Public source-health facts** (`cityscroll.public_source_health.v1`): allowlisted source identity, publisher link, expected cadence, three separately labeled clocks, health, and separate relationship coverage. Operator receipts, errors, environment names, fingerprints, and internal gates are absent; unavailable data returns explicit nulls; edge-cached 15 min. | none |
| `/passport-discovery` | GET | **Released PASSPort requests** (`cityscroll.passport_discovery.v1`). Defaults to requests outside the City Record notice list. Use [`include=rounds`](#passport-discovery) to include possible notice overlaps. Reads the completed daily RFx materialization and retained notice PINs. Stable paging, a five-minute cache, and no publisher read on the request. | none; `DB` |
| `/events` | POST | Bounded first-party event intake. Accepts only the enumerations in `../docs/analytics-event-taxonomy.md`, caps payloads at 1 KiB, and writes one aggregate Analytics Engine point with no visitor identifier. | allowed site origin + production runtime binding + `USAGE_ANALYTICS` |
| `/r/<kind>/<id>` | GET | **Count-only digest click-through** (R·B tier 3, team-approved 2026-07-02): bumps a per-day counter (`stats:click`, `stats:click.<kind>`) and 302s to the route-contract permalink on `cityscroll.org` (`/notices/<id>` for notice kinds, `/meetings/<id>` for meetings). Composite meeting ids are accepted after percent-decoding, bounded, and re-encoded into the fixed origin; the path never carries a redirect URL. No per-recipient tracking; digests disclose this in the footer. Contract: `src/lib/digest_routes.mjs` | none |
| `/api` | GET | 302 → cityscroll.org/api.html (the API docs) | none |
| `/admin/subs` `/admin/feedback` | GET | Operator reads. Subscriptions include status, source, creation time, and recovery provenance when present. Feedback projects stored report target, evidence, provenance, canonical URL, and target identity with explicit missing/malformed context; reporter email, IP, user-agent, and adjudication notes are omitted. Feedback is GET-only. | `ADMIN_KEY` → 404 if unset |
| `/admin/delivery-holds` | GET | Read-only send-boundary hold facts for the live roster: provider suppression, operator hold, combined, unavailable, stale, or ambiguous. Unknown or stale authority is not eligible. `view=summary` is counts only. Does not write, release a hold, or send mail. | `ADMIN_KEY` → 404 if unset; `SUBS` + `DB` |
| `/admin/watch-seen-membership` | GET/POST | Read-only per-watch seen-set size and membership for a supplied id list. Does not dump stored ids, subscriber addresses, or watch filters; never writes KV or D1. | `ADMIN_KEY` → 404 if unset; `ALERT_STATE` |
| `/admin/report-adjudication` | GET/POST | Private report adjudication. POST records a bounded verdict with actor, time, evidence, and scope; a named source change plus explicit reprojection is required before any civic result changes. GET returns private records only. | `ADMIN_KEY` → 404 if unset; `FEEDBACK` |
| `/admin/recover-deprecated-opt-in` | POST | Idempotently enrolls the private, vetted four-row recovery manifest (three weekly broad-contract watches plus one excluded developer account), stamps the next-send boundary, and emits ops receipts without sending email | `ADMIN_KEY` + `SUBS` + `ALERT_STATE` + `DEPRECATED_OPT_IN_RECOVERY_MANIFEST_JSON` |
| `/admin/ops-contract` | GET | **Versioned ops contract** (`ops-contract.v1`) — digest modes, daylog actions/fields, stats metrics (incl. developer-traffic exclusion), admin routes + auth classes, KV key prefixes, feature flags. Contains no secrets; built by `worker/src/lib/ops_contract.mjs` and excluded from public `/stats` | `ADMIN_KEY` → 404 if unset |
| `/admin/cost-control-probe` | POST | Bounded production cost measurement over allowlisted HTTP, scheduled, queue, and collector-overhead cohorts. The caller supplies a canonical workload hash; observations report confirmed operations separately from attempted writes and are emitted only after validation. Read-only cohorts suppress binding writes, and the Events cohort runs the real `/events` handler with a short-lived developer exclusion while suppressing writes. | Bearer-only `ADMIN_KEY` → 404 when absent or invalid; Events also requires `ANALYTICS_DEV_KEY` |
| `/admin/stats` | GET | **Private product activity and delivery operations** formerly returned by public `/stats`: subscriptions, sends, searches, visits, interaction breakdowns, and daily history. JSON by default; `?view=html` renders the responsive desk panel, which also carries the receipt-backed **Search activity** section (recent executions, their stored result lists, and the backed filters below). The JSON body is unchanged by that section. | `ADMIN_KEY` → 404 if unset |
| `/admin/search-activity` | GET | Private search-execution receipts, newest first and bounded by `limit`. Filterable only by retained receipt fields — `since`, `until`, `query`, `visitor`, `subscriber`, `outcome`, `family` — and any other query parameter is refused with `400 unsupported-filter` rather than ignored. This is the same read the Product Activity Search activity section renders, so Desk and JSON describe the same executions. Production and developer receipts read from disjoint prefixes; never served publicly or on `/stats`. | `ADMIN_KEY` → 404 if unset; `ALERT_STATE` |
| `/admin/owed-backlog` | GET | Read-only owed digest items grouped by subscriber, with redacted labels, delivery state, and next schedule. | `ADMIN_KEY` → 404 if unset |
| `/admin/owed-cancel` | POST | Guarded reversal of an over-scoped owed set: cancels owed items for explicitly named subscribers at or after a required `firstOwedAtFrom` floor (optional `firstOwedAtTo` and `lens` narrowing). Dry run unless `dryRun:false`; a missing or empty subscriber list, or a missing floor, is refused with 400, and delivered rows are never touched. | `ADMIN_KEY` → 404 if unset; `DB` |
| `/admin/next-digest-preview` | GET | Read-only exact next scheduled digest body for one subscriber or an all-subscriber index; no send or delivery-state advancement. | `ADMIN_KEY` → 404 if unset |
| `/admin/digest-backfill` | POST | Guarded no-send enqueue of the exact first carry-forward payload after explicit land-delivery coverage reconciliation; writes D1 outbox rows only. | `ADMIN_KEY` → 404 if unset; `DB`, `SUBS` |
| `/admin/possibly-same` | GET | Read-only desk review of candidates blocked from recent `source_records`, excluding pairs already joined to one canonical entity; `Accept: application/json` returns the shaped cards | `ADMIN_KEY` → 404 if unset; `DB` |
| `/admin/digest-rollup` | GET | Dry-run account digest for `?email=` (no Resend); shows rollup vs single and day-log preview | `ADMIN_KEY` → 404 if unset |
| `/admin/digest-shadow` | GET/POST | **06:00 ET digest rehearsal**. GET returns the latest/dated machine-readable run summary, scoped hold state, optional `?digest=` preview, or `?run_id=` checkpoint progress and its resulting receipt. GET also accepts the read-only `SHADOW_STATUS_KEY` (constant-time, scoped to this one route) so an ops proxy can read the status without `ADMIN_KEY` custody. `NEEDS_ATTENTION` returns HTTP 503 with structured redlines. POST validates and queues the delivery-free rebuild, returns `202` with `run_id`, and accepts optional `{ "affected_digest_ids":[…] }` scope; `{ "action":"override-hold", "digest_ids":[…], "reason":"…" }` remains synchronous and releases only named affected digests | GET: `ADMIN_KEY` or `SHADOW_STATUS_KEY` → 404 if neither is set; POST: `ADMIN_KEY`; `DB`, `DIGEST_SHADOW_QUEUE` |
| `/admin/ops-alert` | POST | Private relay for operational alarms; sends only to the operations mailbox through Resend and deduplicates by guard fingerprint | `ADMIN_KEY` → 404 if unset |
| `/admin/reliability/digest` | GET | Daily digest dead-man check for the shadow READY receipt, terminal delivery receipt, queue reconciliation, dead-letter count, consecutive-delivery watermark staleness, and mail-leg receipts; returns 503 when unhealthy. Operations email is skipped when the mail rail itself is the finding so a dead alert path alarms through GitHub-red | `ADMIN_KEY` → 404 if unset; `ALERT_STATE` |
| `/admin/reliability/scheduler` | POST/GET | Retired with the reliability watchdog: answers `410 {"error":"retired"}` to an authenticated request. Nothing writes to it; the external scheduler keeps its liveness in a local receipt | `ADMIN_KEY` → 404 if unset, 401 on a bad key |
| `/admin/reliability/mail` | GET | Mail-leg receipt health. Inbound subscriptions and their canary retired on 2026-09-08; residual deliveries are receipt-only. Rejected operations sends and [delivery probe](../docs/mail-leg-health.md#delivery-probes) findings return 503. Gmail forwarding remains `unprobed` | `ADMIN_KEY` → 404 if unset, `ALERT_STATE`, D1 |
| `/admin/mail-probe` | GET | Newest 30 received probes, including subject, HTML, transit time and sender checks, as private JSON | `ADMIN_KEY` → 404 if unset, D1 |
| `/admin/digest-send-test` | POST | Evaluate one allowlisted address through the normal digest path without delivering; `advanceState` defaults false. `live: true` is refused with `owner-authorization-required` | operator probe key (`ADMIN_KEY` or `ANALYTICS_DEV_KEY`) → 404 if neither is set; recipient allowlist |
| `/admin/desk/release/review`, `/test`, `/confirm` | POST | Owner-only review, owner-inbox test and confirmed release of one edition. Refused as `not-activated`: the Worker wires no edition reader, transport or release operation. See [owner decisions](../docs/recipient-delivery-trust.md#owner-decisions-for-a-reviewed-edition) | signed Desk owner assertion; 404 until `DESK_OWNER_POLICY` is set; `DB` |
| `/admin/desk/release/audit` | GET | Owner-only private decision log with hash-chain verification | signed Desk owner assertion; `DB` |
| `/admin/desk/release/summary` | GET | Team read-only counts of owner decisions, review states and chain integrity; no actor, request id or receipt | `ADMIN_KEY` → 404 if unset; `DB` |
| `/admin/suggest-refresh` | POST | Runs the suggestion-chip validation (`/suggestions`' cron pipeline) on demand instead of waiting for the 13:00 UTC cron; returns the same summary JSON, fail-soft identical to the cron path | `ADMIN_KEY` → 404 if unset |
| `/usage` | GET | Read-only Haiku spend report | `USAGE_KEY` → 404 if unset |
| `/` `/health` | GET | liveness JSON (`status` remains `cityscroll-worker ok`) plus deploy `commit` SHA and wrangler `environment` | none |

## PASSPort discovery

Use `GET /passport-discovery?limit=25` for the default unmatched-only response.
`GET /passport-discovery?include=rounds&limit=25` also returns otherwise admissible public RFx whose EPIN overlaps a retained City Record notice PIN. Every opt-in item adds one boolean, `notice_pin_match`. A value of `true` marks possible overlap under the existing PIN matcher. Consumers must corroborate round identity separately before reconciling the request with a notice. The flag carries no eligibility determination or notice record ID. A value of `false` means the retained PINs produced no match under the matcher. The default response omits this field.

This example shows one item in `requests`.

```json
{
  "id": "rfx:EDU26Y1001:41001",
  "type": "information_request",
  "source": "passport_public_rfx",
  "rfp_id": "41001",
  "epin": "EDU26Y1001",
  "name": "Training services information request",
  "agency": "Department of Education",
  "category": "Educational Services",
  "method": "RFI",
  "state": "Released",
  "release": "2026-12-01",
  "due": "2026-12-20",
  "official_handoff": {
    "href": "https://passport.cityofnewyork.us/page.aspx/en/bpm/process_manage_extranet/41001",
    "label": "PASSPort solicitation"
  },
  "notice_pin_match": true
}
```

Use `id` to identify the round. It includes the normalized EPIN and RFx ID, so multiple rounds can share one EPIN. Requests sort by due instant, release instant, EPIN, then RFx ID. Pass the opaque `page.next_cursor` as `cursor` on the next request and keep the same mode, including `include=rounds` on every opt-in page. A null cursor ends traversal. The default limit is 25 and the maximum is 50. A cross-mode cursor returns HTTP 400 with `{"schema":"cityscroll.passport_discovery.v1","error":"invalid_cursor"}`. An empty, repeated, or unsupported `include` returns HTTP 400 with `{"schema":"cityscroll.passport_discovery.v1","error":"invalid_include"}`.

Both modes classify up to 2,000 rows whose status trims and case-folds to `released`. The candidate scan orders by normalized EPIN and RFx ID. Rows with other statuses stay outside the scan. Future releases, expired deadlines, invalid dates, restricted requests, incomplete rows, and unclassified methods remain excluded. Counts describe the selected mode across the scanned window. In round mode `coverage.excluded.matched_notice` is zero because PIN overlap alone never excludes a row. `coverage.excluded.budget` counts the unscanned released remainder. A nonzero remainder or a page trimmed to the 48 KiB cap makes coverage `bounded`. Missing materializations and stale, interrupted, or partial imports return empty requests with the applicable coverage status.

## The daily digest (ZAP lookup + hearings + exams `0 8 * * *`; shadow `0 10 * * *` ≈ 6am ET; send `0 13 * * *` ≈ 9am ET)

The rehearsal reads already materialized forecast caches and does not run forecast acquisition.
Legacy static Socrata watch reads have one 60-second cancellation deadline spanning response
headers, body consumption, and retry waits. This allowance covers slow source-wide searches;
other subscription read budgets are unchanged. Exhaustion is reported as upstream unavailability, not a successful
empty result. In-flight summaries checkpoint the phase, completed evaluation count, and progress
time without subscriber identifiers; completed summaries cannot be overwritten by late progress.
An unfinished `STARTED` row still consults the last `READY` day for the existing dark-period rule.
Checkpointed repair retries also retry aggregate finalization after an item result is durable.

The 06:00 ET shadow run forces the real account digest builders inline against live data with
delivery, queue fan-out, watermarks, send counters, and search-health state advancement disabled.
Every email that would be eligible under the production queue/day-cap semantics is fully rendered
and stored in D1. The private `/admin/digest-shadow` contract reports digest/item/watch counts,
deltas from the prior send, rendered-preview metadata, and structured redlines (`code`, masked
digest/watch id, reason, evidence). Render failures, historically-active evaluated watches going to zero,
aggregate collapse/explosion, count/list mismatch, and malformed unsubscribe/context links all
produce `NEEDS_ATTENTION` and HTTP 503.
Schedule-skipped sections remain visible in watch counts through `evaluation_state` and
`skip_reason`, but do not masquerade as source or query recall drops.

The scheduled `digest-shadow-monitor.yml` polls after both rehearsal and delivery, and opens or
updates a repair issue when the run is redlined, missing, stale, or has an open degraded-path
receipt. A degraded delivery decision also sends one deduplicated operator signal through the
dedicated `alerts@cityscroll.org`/Resend notification route (`OPS_ALERT_TO`); it never
addresses a subscriber. `FEEDBACK_TO` remains exclusively for user-submitted feedback,
including the submitter Reply-To. Both technical notification helpers share `OPS_ALERT_TO`.
The authenticated admin endpoint remains the canonical machine-readable status surface.
The repair protocol is to diagnose the listed `affected_digest_ids`, apply the repair, then use
authenticated `POST /admin/digest-shadow` to queue a checkpointed rebuild before 09:00. The POST
returns immediately; `GET /admin/digest-shadow?run_id=…` reports expansion, per-digest progress,
and the final receipt. Recovery status/expansion read metadata only; item claims select one
checkpoint and progress uses SQL counts. Terminal validation pages raw results by digest ID,
runs the same rendered-content detector as inline validation, and retains compact facts for
history, aggregate, and ontology checks. Private HTML stays in D1 and is promoted by SQL under
the summary ownership fence. Existing raw checkpoints remain readable; a preview identity
mismatch fails validation instead of copying another digest's content. Rehearsal rendering
suppresses personalized dry-run logs and never sends or advances delivery state.

The dedicated `crol-digest-shadow-rebuild-dlq` consumer records exhausted work separately from
subscriber delivery failures. It preserves completed checkpoints, retries failed durable
finalization, and refuses to cancel a claim started within the last 20 minutes. Dead-letter
retries wait ten minutes so the fourth delivery can outlive that guard. Each scheduled
window also reconciles at most two runs inactive for two hours, provided no recent item claim
exists. This D1 backstop survives exhaustion of the dead-letter consumer itself. Expansion has
separate discovery and dispatch states; exhaustion before dispatch completion records an
incomplete manifest, never READY. These timers bound eligibility for reconciliation, not a
promise of completion while D1 or scheduled execution is unavailable.

Memory remains bounded by one rendered result plus aggregate metadata, history, and the
Worker's imports for recovery; it is not independent of a single digest's size or the number
of metadata records. Cloudflare's isolate memory is shared across concurrent requests, so
these query and validation checks do not prove production headroom. The scheduled inline
rehearsal still retains its full preview population; converting it to checkpointed execution
must also preserve freshness degradation and global simulated delivery-cap semantics.

At 12:45 UTC
(15 minutes before the
configured 13:00 UTC delivery cron), any digest IDs still named by a redlined run receive a
`digest-shadow-hold.v1` delivery lease. The producer and queue consumer both enforce that lease;
unrelated digests remain eligible. A `READY` rerun releases all leases and clears overrides.

The failure boundary is deliberately narrow: a redline is fail-closed only for its
`affected_digest_ids`. Hold-store reads get three bounded attempts (250 ms then 1 s backoff), then
use that day's D1 hold only when its immutable result revision still matches the current run.
Mutable KV projections are never treated as current delivery authority when D1 cannot verify their
revision. Without verified current state, a missing or unavailable run stays fail-open with a loud
`digest-shadow-degraded-decision.v1` receipt while readable D1 history places the latest `READY`
rehearsal less than `DIGEST_SHADOW_DARK_DAYS` calendar days in the past (default 3, chosen to allow
a bounded repair window without allowing stale validation to run indefinitely). At the dark-period
boundary the policy holds every digest; if D1 cannot establish that history, the decision remains
explicitly degraded rather than inventing readiness or a hold. Recovery and current-attention
projection are defined by `digest_shadow.hold.recovery_policy` in the versioned
[`src/lib/ops_contract.mjs`](src/lib/ops_contract.mjs). `/admin/digest-shadow` returns HTTP 503 while
attention is open or the absence of pending catch-up cannot be verified; the daylog carries the
same collapsed decision for the operations line.
Run-level redlines without named digest scope remain fail-open. Named holds expire at 14:00 UTC; a
queue message found held is acknowledged as `skipped:shadow-hold`, never retried into an accidental
later send. The authenticated override body above requires a reason and can release only IDs named
by that day's run.

Delivery receipts also carry `delivery_observation` values that separate a missing cron receipt,
a run that recorded no sends, and positive send evidence without a usable per-subscription daylog.
Queue consumers retain the fail-soft send behavior, but a failed daylog append now leaves the
diagnosis on the independent run receipt and sends the same operator signal.

Before the digest run, the same cron refreshes the D1 notices mirror from Socrata
(`ingest.mjs`, cursored, fail-soft) and pre-warms prior-cycle match sets for the
freshly-ingested Award notices (`prior_cycle.mjs`, bounded — never a full-corpus backfill;
anything unwarmed fills lazily on its first `/priorcycle/<id>` request).

`scheduled` → `runAlerts()`: replays every confirmed subscription from `SUBS` KV via
`lib/compile.mjs` `compileSub()` — a **deterministic** SODA/ZAP query per `{lens, filter}`,
no model call at cron time — diffs against per-watch seen-IDs in `ALERT_STATE`, and emails
only NEW notices via Resend.

**Account-level rollup:** when an email has more than one active (non-paused) watch, the run
sends **one consolidated email** with a section per watch that has content (or a quiet
summary). One rollup email counts as **one send unit** toward `MAX_PER_RUN` /
`MAX_SENDS_PER_DAY`. Single-watch addresses keep the per-watch email shape. Queue mode
enqueues one job per account (`type: rollup|sub`), not one job per watch for multi-watch
accounts. Footers link to the **preference center** (`/prefs`) and support per-watch or
all-watches unsubscribe. A recognized `cs_session` cookie is shared across the API and
canonical `cityscroll.org` document routes; `/following/#your-following` mints narrower
purpose tokens into its inline management forms without exposing them in URLs. Preference
edits take effect on the **next daily cron** (~9am ET).
Design notes: [`docs/digest-rollup-prefs.md`](../docs/digest-rollup-prefs.md). Operator
dry-run: `GET /admin/digest-rollup?key=…&email=…`.
Test-send evaluation (no Resend):
`curl -X POST 'https://api.cityscroll.org/admin/digest-send-test?key=…' -H 'content-type: application/json' --data '{"email":"allowlisted-address@example.com"}'`.
`"live":true` is refused: an operator key cannot authorize an inbox test. `"advanceState":true` is required to update seen/last-sent watermarks.
The route accepts an **operator probe key** from either `ADMIN_KEY` or `ANALYTICS_DEV_KEY` via
`?key=` or `Authorization: Bearer`. `ANALYTICS_DEV_KEY` is the same developer-exclusion class
used for analytics testing, not a Cloudflare product credential; configure it with
`wrangler secret put ANALYTICS_DEV_KEY`. Live sends with the default `advanceState:false` do not
update seen/last-sent watermarks or private digest statistics.

Cron-replayable lenses: **money** (awards ≥ threshold / RFP
keywords), **land** (rezonings), **property / rules / meetings** (City Record section
queries; meetings = upcoming events only), and **entity** (follow a vendor — name-stem
resolved via a postFilter — or an agency across all sections). `people` compiles to `null` and is
skipped. Weekly subs fire Mondays. The **confidence layer** (`lib/digest.mjs`) breaks silence
deliberately — weekly empty check-ins and a "still watching" heartbeat after
`HEARTBEAT_DAYS=14` quiet days — so a quiet inbox never looks broken. Digest items link to
the site's `#notice/<id>` permalinks.

**Email identity:** From is always the app's own (`ALERTS_FROM` =
`CityScroll <alerts@cityscroll.org>`, domain verified in Resend); Reply-To is
`ALERTS_REPLY_TO` (the compatibility address on the retired product domain; see
`worker/wrangler.toml`). Subscriber Reply-To retains that compatibility default
independently of the dedicated operator-notification recipient. To is only ever the
subscriber's own opted-in address. Never sends as a person. The sending domain is
managed separately from the public website hostnames.

## Defense in depth (denial-of-wallet & abuse)

`/nl` is the only endpoint that spends money, so it's layered: a centralized CORS allowlist
(stable sites + legacy origins + localhost; review origins only in beta), 600-char input cap, a **hard daily ceiling**
(`MAX_CALLS_PER_DAY=300`, KV counter in `NL_METER`), tiny `max_tokens`, and
`{degraded:true}` on every failure path — worst case a few tens of cents/day by
construction. Alert sending is bounded by `MAX_PER_RUN=25` and `MAX_SENDS_PER_DAY=50`
(under Resend's free 100/day) via the [`sendcap`](https://github.com/jimdc/sendcap) spend
guard; capped watches **defer** to the next run rather than dropping notices. `/subscribe` requires
a server-verified managed Turnstile proof in addition to per-IP/per-address daily rate limits.
`/subscribe-pack` requires the same proof, caps each pack at 20 validated children, and persists an
exact-payload progress receipt so retries skip completed children. Both routes fail closed when the
proof service or required bindings are unavailable.
`/feedback` remains rate-limited without Turnstile. Subscribe-by-email is retired; residual inbound
deliveries are receipt-only and never enroll a watch. Feeds hold no key and are edge-cached.

## Storage — Cloudflare KV + D1 + Analytics Engine (no R2)

`NL_METER` (NL daily counters) · `ALERT_STATE` (seen-IDs, send counters — 40-day TTL so `/admin/stats` can window them, last-sent dates, `stats:<metric>:<day>` outcome counters,
`stats:catday:<metric>:<category>:<day>` windowed per-category counters (e.g. NL calls by lens, last 7 days), and the
permanent `hist:<metric>:<day>` / `hist:era:<metric>` counters behind `/admin/stats` day-by-day history — including `hist:watches_active:<day>`, a once-daily gauge SNAPSHOT of active-subscription
count rather than an event count, written by the cron job, not incremented — see `scripts/backfill-history.mjs`) ·
`SUBS` (confirmed subs + subscribe rate limits) · `FEEDBACK` (feedback rows + rate limits).

D1 (`crol-notices`, schema versioned in `migrations/`): the `notices` mirror + ingest cursor
(daily cron, `ingest.mjs`; Socrata stays the source of truth) and `prior_cycle_matches` (the
`/priorcycle` precompute cache), plus private `digest_shadow_runs` summaries and
`digest_shadow_previews` rendered email buffers. `notices_fts` is an external-content FTS5 index
over `notices.haystack`; triggers keep it current and migration `0016_notice_fts.sql` can rebuild
it deterministically. Schema detail lives in `../docs/architecture.md`.

### Ranked notice search and D1 export

`search_notices` on `/mcp` is the first and only FTS5/BM25 route. Its section, agency, category,
notice-type, honest amount, deadline, and date predicates remain inside the ranked SQL query and
therefore apply before `ORDER BY bm25(...)` and `LIMIT`. A missing FTS5 table/module activates the
existing `haystack LIKE` query; unrelated database errors still surface. Each route call emits one
`notice-search:` JSON log with only route, method, fallback reason, duration, rows read, and result
count—never query text, IP, or notice identifiers. Before another route adopts ranked search,
retain a dated production sample and report p95 `duration_ms` plus the rows-read distribution.

`search_notices` returns `total_matches`, the exact count for its filters, with every page, and
`count_by` groups that count by month, agency or type. Its rows leave attachment text and extracted
facts to `get_notice`. The site's own search asks for no total and runs no count.

A list tool never answers with a size error. `fitResearchToolPage` in
`capabilities/research_response_limits.mjs` returns the most rows that fit in one response with a
cursor for the next, and `worker/test/list_tool_page_fit.test.mjs` calls every list tool at every
limit it accepts. A new list tool belongs in that test.

D1 cannot export a database containing virtual tables. The recovery rehearsal is:

```bash
cd worker
npx wrangler d1 execute crol-notices --remote --file=sql/notice_fts_export_prepare.sql
npx wrangler d1 export crol-notices --remote --output=./crol-notices.sql
npx wrangler d1 execute crol-notices --remote --file=migrations/0016_notice_fts.sql
# Import crol-notices.sql into the recovery database, then execute 0016 there too.
```

The prepare step deliberately removes only the FTS table and its three triggers. Replay `0016`
immediately on the live database after export; ranked requests use the controlled legacy fallback
while the index is absent. `node --test test/notices_search.test.mjs` rehearses ordinary-table
export/import plus index recreation and checks equivalent ranked results.

Analytics Engine (`crol_usage_events_v1`) holds the rolling 90-day interaction taxonomy described
in `../docs/analytics-event-taxonomy.md`. Writes use the `USAGE_ANALYTICS` binding. Authenticated
`/admin/stats` queries the SQL API with `ANALYTICS_READ_TOKEN` and returns a private no-store
response. Writes also require
`ANALYTICS_ENVIRONMENT` to equal `production` — set in production `[vars]` in `wrangler.toml`;
the beta environment overrides it to `preview`. Local `wrangler dev` drops events when the
Analytics Engine binding is absent. `page_view` events also bump a KV fallback so page-view
totals remain visible when SQL read credentials are missing. `ANALYTICS_DEV_KEY` authenticates
short-lived HMAC exclusion tokens for live-site testing; invalid or missing tokens count
normally and receive the same response.

## Dependencies — two libraries extracted from this worker

This worker is otherwise dependency-free; its only runtime deps are small, general-purpose
libraries that were **extracted out of it** so anyone can reuse them, then pulled back in — so
each piece of logic now lives (and is exhaustively unit-tested) in its own package instead of
inline here:

- **[`optin-token`](https://github.com/jimdc/optin-token)** — signed lifecycle tokens
  (`signToken`/`verifyToken` behind manage, legacy `/confirm`, and `/unsubscribe`) and the
  `List-Unsubscribe` / RFC 8058 one-click headers on every digest. Web Crypto only, which is why
  it bundles for Workers with no `nodejs_compat`.
- **[`sendcap`](https://github.com/jimdc/sendcap)** — the alert-mailer spend guard (`MAX_PER_RUN`
  + `MAX_SENDS_PER_DAY`). A pure "may I make one more paid send?" decision.
`optin-token` and `sendcap` are published on npm — [`optin-token`](https://www.npmjs.com/package/optin-token)
and [`@jimdc/sendcap`](https://www.npmjs.com/package/@jimdc/sendcap) (scoped because npm's
name-similarity filter reserves the bare `sendcap`) — pulled in as `^1.0.0` deps. The tests
under `test/token.*`, `test/unsub.*`, and `test/caps.*` are
**integration regression guards** over these packages — they fail here if a swap ever regresses
crol's contract, not reimplementations of the packages' own unit suites.

## Develop, test, deploy

```sh
npm install               # pulls wrangler + optin-token + sendcap
npm test                  # node --test — 323 unit tests, no network
npm run dev               # wrangler dev → http://localhost:8787; analytics drops by default
npx wrangler deploy       # deploy (free); cron + KV bindings come from wrangler.toml
CROL_WORKER_URL=https://api.cityscroll.org npm run test:live   # live e2e over every public route
#   (defaults to the canonical custom domain when CROL_WORKER_URL is unset)
```

Secrets (set outside the repository via Wrangler): `ANTHROPIC_API_KEY`, `RESEND_API_KEY`,
`TOKEN_SECRET`, `TURNSTILE_SECRET`, `USAGE_KEY`, `ADMIN_KEY`, `SHADOW_STATUS_KEY`,
`ANALYTICS_READ_TOKEN`, `ANALYTICS_DEV_KEY`, `MCP_DEVELOPER_KEY`, and
`DEPRECATED_OPT_IN_RECOVERY_MANIFEST_JSON`. `MCP_DEVELOPER_KEY` signs tokens for
[internal testing of `/mcp`](../docs/machine-client-profiles.md#internal-testing) and grants nothing else.
`SHADOW_STATUS_KEY`
is an optional read-only secret accepted **only** on `GET /admin/digest-shadow`; when absent, that
route falls back to `ADMIN_KEY` as before.
`DEPRECATED_OPT_IN_RECOVERY_MANIFEST_JSON` is the private input for
`POST /admin/recover-deprecated-opt-in` — a JSON array of exactly the three real recovered rows
(`{ email, lens, filter, freq, original_signup_at }`); the fourth, developer/test row stays
committed in `src/lib/deprecated_opt_in_recovery_manifest.mjs` since it carries no subscriber PII.
Set it once with `wrangler secret put DEPRECATED_OPT_IN_RECOVERY_MANIFEST_JSON` (paste the JSON
array as the prompted value); the route 500s until it's set. Vars (in `wrangler.toml`):
`ANALYTICS_ENVIRONMENT` (`production` on the live Worker; beta overrides to `preview`),
`ALERTS_LIVE` (master switch — anything but `"true"` = dry-run: still **renders** each
digest and logs the full HTML + headers, but never calls Resend and never bumps send
counters / last-sent clocks), `ALERTS_FROM`, `ALERTS_REPLY_TO`, `MAX_PER_RUN`,
`MAX_SENDS_PER_DAY`, `HEARTBEAT_DAYS`, and `FEEDBACK_TO`. Four cron triggers are configured
(`0 8 * * *`, `0 10 * * *`, `0 12 * * *`, `0 13 * * *`, UTC authoritative); their responsibilities are in
[`docs/release/cloudflare-native-builds.md`](../docs/release/cloudflare-native-builds.md). Fire one
locally by hitting `/__scheduled?cron=0+8+*+*+*`, `/__scheduled?cron=0+10+*+*+*`,
`/__scheduled?cron=0+12+*+*+*`, or `/__scheduled?cron=0+13+*+*+*` under `wrangler dev`.

### Automatic deploys

`.github/workflows/deploy-worker.yml` deploys the Worker automatically on every push to `main`
that matches its path filter — `worker/**`, `capabilities/**`, `entity_resolution/**`,
`ontology/**`, `site/**`, `tools/**`, `warehouse/**`, the shared Following renderer
(`site/following_view.mjs` / `site/data/watch_templates.json`) and several named builders — and
also runs by hand via `workflow_dispatch`. Its explicit `stage` mode uploads the exact
revision as a tagged Worker Version and assigns a bounded 5 percent canary without D1/KV
publication or trigger updates; the default `promote` mode and `main` pushes only promote a
previously staged and measured revision only after `WORKER_COST_ENFORCEMENT` is explicitly set to
`enabled`. Until activation, the default mode and `main` pushes retain the ordinary direct
`wrangler deploy` path and report cost protection and CPU measurement as incomplete. Activated
promotion binds evidence to both versions in the current split. Both traffic changes recheck
authenticated provider state immediately before mutation and fail if candidate or rollback identity moved. The trigger,
schedule and binding inventory this section summarizes is owned by
[`docs/release/cloudflare-native-builds.md`](../docs/release/cloudflare-native-builds.md); read
the exact `paths:` list there or in the workflow rather than from prose. Its post-deploy smoke includes the
Following create-first contract on the canonical site route. Before an activated promotion mutates
production, the workflow enforces the provider-native, all-meter release gate documented in
[`docs/worker-cost-controls.md`](../docs/worker-cost-controls.md); that document also owns the
content-addressed route-publication and evidence-variable contracts. Each default deploy **applies pending D1
migrations** (`wrangler d1 migrations apply
crol-notices --remote`) before direct deployment or promotion, so schema changes under `migrations/` land
with the code that needs them. Skipping that step left the PASSPort tables uncreated and every
lifecycle PASSPort lookup returning `lookup_status=error`. The deploy is still **code-only**
for secrets — no `secrets:` or bulk `vars:` inputs — because Cloudflare will silently
overwrite a live secret with a `[vars]` entry of the same name on deploy; keep secrets going
through `wrangler secret put` by hand (above) and never add one to `wrangler.toml`'s `[vars]`
block or to a workflow bulk `vars:` input. Identity for `GET /health` is the exception:
the staging upload injects `GIT_COMMIT_SHA:<sha>` and `WRANGLER_ENV:production` while retaining
the other provider vars. The Workers Builds commands declared in the release contract use `WORKERS_CI_COMMIT_SHA`
the same way; whether that dashboard connection exists is not verifiable from this repository and
is recorded as unverified in the release reference. A `concurrency: worker-deploy` group (no cancel-in-progress) makes
two quick merges deploy in order rather than racing. `npm run deploy` from a laptop
remains the escape hatch for an emergency deploy outside the merge flow and stamps
the same health identity pair (pair it with
`npx wrangler d1 migrations apply crol-notices --remote` when schema changed).

Requires a `CLOUDFLARE_API_TOKEN` repository secret for GitHub Actions. Prefer a
least-privilege token limited to Workers deploys on this account. `wrangler.toml` does not set
`account_id`, so wrangler resolves the account from the token itself.

## History

Originally Netlify Functions + Blobs; migrated to Cloudflare Workers + KV for free deploys
(Netlify production deploys drew from a shared credit pool). The `netlify/` directory is legacy.
