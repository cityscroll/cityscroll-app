# Cloudflare release and infrastructure reference

This document is the owned reference for two things: how a merge reaches
production, and what runtime resources the Worker is configured with. Other
architecture summaries link here instead of restating a schedule or a binding
list, so a trigger or a binding has exactly one place to drift from.

Every fact below is derived from a committed configuration file — the deploy
workflows, [`worker/wrangler.toml`](../../worker/wrangler.toml), and the
machine-readable contract in
[`cloudflare-native-builds.json`](./cloudflare-native-builds.json).
`node tools/release_infrastructure_facts.mjs --check` re-derives them and fails
if this page disagrees with any of those files.

## Two registers, kept apart

- **Repository-configured.** A trigger, schedule, or binding declared in a file
  in this repository. It is verifiable here, and it is what the tables below
  record.
- **Externally observed.** A setting that lives only in a Cloudflare account —
  a Workers Builds Git connection, a Pages Git integration, a dashboard-set
  variable. Nothing in this repository can read one. Such a setting stays
  **unverified** until a read-only configuration read or a deployment receipt
  is committed as evidence; documentation is never evidence for it.

## Release pipelines

| Pipeline | Automatic trigger | Manual trigger | Boundary |
|---|---|---|---|
| `deploy-cloudflare-pages` | `push` to `main`, plus a daily `schedule` | `workflow_dispatch` | `cloudflare-pages` |
| `deploy-worker` | `push` to `main`, filtered by the workflow's `paths` list | `workflow_dispatch` | `cloudflare-worker` |

GitHub Actions is the release control plane for both production boundaries. The
Worker workflow is not a recovery path: an ordinary merge that touches any path
in its filter attempts to promote a previously measured version. The manual
`workflow_dispatch` `stage` mode is the only path that uploads and assigns a
bounded 5 percent canary; it does not run D1/KV publication or trigger updates.
The default manual `promote` mode supports a re-run without a new commit and the
two D1 publication inputs (`force_d1_publication`,
`disable_incremental_publication`).
Both stage and promotion re-read provider deployment and version state directly
before changing traffic and refuse the mutation if candidate or rollback
identity changed after the initial plan.

The all-meter ratchet is deliberately activated only when the
`WORKER_COST_ENFORCEMENT` repository variable is the literal `enabled`. Until
then, ordinary deployments continue and report that cost protection and the CPU
optimization remain incomplete. Once active, missing or mismatched evidence
fails closed before promotion. Its evidence variables, normalization contract,
and failure conditions are owned by
[`docs/worker-cost-controls.md`](../worker-cost-controls.md).

The Worker path filter is wide — `worker/**`, `capabilities/**`,
`entity_resolution/**`, `ontology/**`, `site/**`, `tools/**`, `warehouse/**`,
the shared Following renderer and its data, several named builders, and the
workflow file itself. `node tools/worker_trigger_coverage.mjs --check` proves the
filter still covers every path the Worker bundle imports;
`node tools/audit_deploy_control_plane.mjs --check` proves both workflows still
deploy on a `main` push and keep a manual trigger.

Each production pipeline writes its own deployment-health receipt
(`cloudflare-pages` or `cloudflare-worker`). Cross-boundary health is 2/2 only
when both independently verifiable receipts match the merged source SHA; runtime
digest or scheduler receipts are not substitutes.

`deploy-worker` uses the `worker-deploy` concurrency group with
`cancel-in-progress: false`. A newer push cancels a still-pending run in that
group. That cancellation, a still-queued job, a failing canary, a partial
publication, a stale receipt, or an unchanged older healthy commit is not a new
live release. `tools/release_catchup_proof.mjs` records the terminal state as
stopped, superseded, incomplete, or recovered. Recovery requires a descendant
proven by ancestry, successful worker deploy, Pages deploy, and live smoke, and
live health — including the exact identifier probes named by the public
Checkbook anchor — correlated to that same production commit. The standing
deploy workflows remain the production checks.

## Configured Worker cron triggers

Wrangler rewrites cron configuration on every deploy, so these four schedules
are part of the release surface rather than a separate operational setting.

The 08:00, 10:00, and 13:00 windows each start the receipt-only public search-use
refresh through `ctx.waitUntil()` before dispatching their other jobs. Publication
does not wait for delivery or publisher acquisition, and those three windows
cannot skip it by returning early. The 12:00 window returns before that refresh
and before shared digest reconciliation. Repeated windows leave an already stored
daily aggregate unchanged.

| UTC schedule | Responsibility |
|---|---|
| `0 8 * * *` | Publishes the Council meeting-outcomes view first, retrying a transient failure of its first publisher reads a bounded number of times. It then independently refreshes the sell-facing ZAP project lookup and then force-rematerializes Land outcomes from that lookup; it also refreshes Land upcoming hearings and staffing exams into `ALERT_STATE`, so those reads do not wait behind the digest chain. |
| `0 10 * * *` | Delivery-free digest shadow rehearsal. It renders and validates without sending; three calendar days without a `READY` rehearsal holds delivery. After the rehearsal hand-off it re-attempts the Council meeting-outcomes refresh once, as a fresh acquisition, only when the stored view was not generated at or after that day's `0 8 * * *` window. That re-attempt does not run when `DATA_PLANE_ACQUIRERS` names `council-calendar`. |
| `0 12 * * *` | PASSPort Public contracts and RFx only. One dump is staged at a time, and the run returns before search-use refresh, notice ingest, prewarm, digest delivery, and shared rehearsal reconciliation. |
| `0 13 * * *` | The delivery chain: Socrata to D1 ingest refresh, prior-cycle pre-warm, the Council meeting-outcomes refresh unless `DATA_PLANE_ACQUIRERS` names `council-calendar`, hearings, Property and vendor projection rebuilds, payroll title mart refresh, then digest fan-out under the send caps. In parallel, the [mail delivery check](../mail-leg-health.md#delivery-probes) sends one welcome and one sample digest to the configured probe mailbox when live. |

**Sources moving to the data plane.** The `0 8 * * *` and `0 12 * * *` windows
stay configured. `DATA_PLANE_ACQUIRERS` in `worker/wrangler.toml` is a
comma-separated list of the sources the data plane has taken over:
`council-calendar`, `zap-lookup`, `land-upcoming-hearings`, `staffing-exams`
(08:00) and `passport-public` (12:00). The Worker skips a named source and runs
every other step of the window as before, so each source has one acquirer. The
checked-in list names `council-calendar`, `land-upcoming-hearings` and `passport-public`; `zap-lookup` and `staffing-exams` stay with the Worker. Name a source only after its data-plane schedule is
running; clear the name and redeploy to return it to the Worker. A name the
Worker does not know is ignored and logged. Naming `council-calendar` also skips
the 10:00 re-attempt and the 13:00 meeting-outcomes refresh, so that source has
one acquirer. The shared hearings view, the Land outcomes prewarm, and the rest
of the `0 10 * * *` and `0 13 * * *` digest windows are not affected by the list.

**One D1 read-model publisher.** `publisher.owner` in
`worker/d1-release-policy.json` is `data`: the data plane publishes
`keyword_search`, `ocp_awards`, and `entity_intelligence`, so this workflow's
publication gate records `data_plane_owned` and writes no read-model rows, and
only `force_d1_publication` overrides it. To return, set the owner to `app` and
run the explicit rebuild so the snapshot baseline matches the tables again.

**UTC is authoritative.** These are the expressions Cloudflare schedules, and
they do not shift with New York's daylight-saving changes; the local clock a
subscriber sees a `0 13 * * *` digest arrive on moves by an hour twice a year.
Treat any fixed local-time rendering elsewhere in the tree as an approximation
of one part of the year, not as configuration.

## Configured Worker bindings

"Active" means the declaration is present and uncommented in
`worker/wrangler.toml` and no `<BINDING>_ENABLED` variable turns it off. A
commented-out declaration is a reserved seam, not custody.

| Binding | Resource | State |
|---|---|---|
| `DB` | D1 database `crol-notices` | active |
| `NL_METER` | KV namespace | active |
| `ALERT_STATE` | KV namespace | active |
| `SUBS` | KV namespace | active |
| `FEEDBACK` | KV namespace | active |
| `USAGE_ANALYTICS` | Analytics Engine dataset `crol_usage_events_v1` | active |
| `RUM_ANALYTICS` | Analytics Engine dataset `crol_rum_observations_v1` | active |
| `WATCH_ROW_JUDGE` | Worker service binding to the `RowJudge` entrypoint | active |
| `DIGEST_QUEUE` | Queue producer for `crol-digests` | active |
| `DIGEST_SHADOW_QUEUE` | Queue producer for `crol-digest-shadow-rebuild` | active |
| `queues.consumers:crol-digest-shadow-rebuild` | Queue consumer for `crol-digest-shadow-rebuild` | active |
| `queues.consumers:crol-digest-shadow-rebuild-dlq` | Queue consumer for exhausted shadow rebuilds | active |
| `queues.consumers:crol-digests` | Queue consumer for `crol-digests` | active |
| `queues.consumers:crol-digests-dlq` | Queue consumer for the dead-letter queue | active |
| `DATA_PLANE` | R2 bucket `cityscroll-data` | active |
| `SOURCE_VAULT` | R2 bucket | inactive — the `[[r2_buckets]]` declaration is commented out and `SOURCE_VAULT_ENABLED` is `"false"` |

`DATA_PLANE` binds the public `cityscroll-data` R2 bucket for content-addressed
`/data/*` dataset releases (`worker/src/lib/data_plane_origin.mjs`), falling
back transparently to Cloudflare Pages for any path not yet migrated. Enrolled
`/agencies/<slug>/relationships-data.json` views use the same bucket through
exact apex zone routes, one per enrolled path.
`DATA_PLANE_GROUP_READS` (route) and `PROCUREMENT_GROUP_READS` (contracts API
reader) are both `"true"`: they switch on immutable release-group reads
under `/data/releases/procurement/`, and the Pages project carries its own
`PROCUREMENT_GROUP_READS` variable for the procurement document. The order in
which the three are switched on is in
[`docs/runbooks/r2-data-plane-cutover.md`](../runbooks/r2-data-plane-cutover.md).
`SOURCE_VAULT` remains inactive: the source-vault code path in
`worker/src/source_vault.mjs` exists and is covered by tests, but no source
document is retained in object storage by this configuration, and the presence
of that code is not evidence of custody. The accepted decision and its
conditions are [`docs/adr/source-vault.md`](../adr/source-vault.md).

## Organization front-door routes

Organization front-door routes (such as the apex `/` landing page, `/start`, outreach redirects, and intake forms) are mounted outside this repository via edge path-based routing rather than inside `cityscroll-worker` or the public Pages build. Root URLs with recognized Near You query parameters still reach the Pages edge and forward to `/near-you/` with their query string preserved.

## Externally observed settings

| Setting | Repository declaration | Verification state |
|---|---|---|
| Workers Builds Git connection for `cityscroll-worker` | `worker.native_builds_connection`, `worker.root_directory`, `worker.build_command`, `worker.deploy_command`, `worker.preview_deploy_command`, `worker.path_includes` in the JSON contract | **unverified** — no read-only configuration read or Workers Builds deployment receipt is committed. The Worker deploy workflow records its `worker_release` stage as `UNKNOWN` for exactly this reason. |
| Cloudflare Pages Git integration | `pages.native_git_integration_required: false` | Not required. If it is connected, disable its production-branch builds so a merge does not deploy twice. |

Because the Workers Builds connection is unverified, the observable production
Worker deploy path is the Actions workflow above. The JSON contract's Worker
commands remain the declared configuration for that dashboard integration; they
say what should be set there, not what is set there.

## Activation checklist

The repository must retain the `CLOUDFLARE_API_TOKEN` Actions secret. Prefer a
least-privilege token limited to Workers and Pages deploys on this account;
`worker/wrangler.toml` sets no `account_id`, so Wrangler resolves the account
from the token. `LEGISTAR_API_TOKEN` is a separately managed repository secret
that the Worker workflow re-syncs, non-fatally, to one Wrangler secret.

`CARTO_BASEMAP_API_KEY` is a required repository Actions secret for Pages.
The build injects it into both emitted `carto_basemap.mjs` layouts before hashing
the artifact manifest; it never edits tracked source. Use the CARTO browser key
restricted to the production and Pages preview origins. Browser tile requests
necessarily expose this key to visitors; do not use an unrestricted server key.
Production builds reject missing or malformed values, and the post-deploy browser
canary verifies keyed renderer requests and compares a real tile with CARTO's
unkeyed watermark response. For rotation, replace the Actions secret and redeploy.

The `Deploy Cloudflare Pages` workflow resolves its single authorized account,
builds `_site`, deploys branch `main`, and smokes the immutable deployment before
checking route parity.

To connect Workers Builds, set the project root directory to `worker` and use the
production and preview commands from the JSON contract. Those commands stamp
`GIT_COMMIT_SHA` and `WRANGLER_ENV` onto `GET /health` from
`WORKERS_CI_COMMIT_SHA`, the same identity the Actions deploy stamps from
`github.sha`, so a route-parity probe can tell which deployment answered. Run one
preview build and compare its version with the current public release before
enabling a production branch, then capture a configuration or deployment receipt
so the row above can move off **unverified**.

## Legacy hosting retirement

The independent GitHub Pages copy is retired. Cloudflare Pages is the production
static origin and the Worker keeps its existing two-tier failover: the stamped
`cityscroll.pages.dev` artifact covers the full site, while the raw repository is
used only for `/docs/*` and `/README.md`. The raw-repository tier is not a full-site
disaster-recovery substitute because it can contain unsubstituted build tokens.

## Verification

| Check | Command |
|---|---|
| This page against the workflows, Wrangler config and JSON contract | `node tools/release_infrastructure_facts.mjs --check` |
| Deploy control plane | `node tools/audit_deploy_control_plane.mjs --check` |
| Worker trigger coverage | `node tools/worker_trigger_coverage.mjs --check` |
| Release and infrastructure reconciliation tests | `node --test test/release_infrastructure_facts.test.mjs` |
| Architecture reconciliation | `node --test test/reconcile_architecture.test.mjs` |
